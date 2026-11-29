import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import { createInterface } from 'readline';
import { buildChildEnv } from '../../childEnv.js';
import { termChildProcess } from '../../sandbox/bwrap.js';

export type AcpSpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

export interface AcpStdioClientOptions {
  /** Binary to spawn (e.g. 'opencode', 'kilo', 'agy', 'copilot'). */
  bin: string;
  /** Subcommand/flag tokens before per-start args (e.g. ['acp'] or ['--acp']). */
  subcommandArgs: readonly string[];
  /** Agent type passed to buildChildEnv (e.g. 'opencode', 'kilocode', 'antigravity', 'copilot'). */
  agentType: string;
  /** Spawn in its own process group (detached: true) and kill by group on stop. Required for opencode/kilo. */
  detached?: boolean;
  /** Injectable spawn (tests or bwrap wrapper). */
  spawn?: AcpSpawnFn;
  /** Inbound agent→client JSON-RPC request handler (e.g. session/request_permission).
   *  Call `reply(result)` for success or `fail(code, message)` for a JSON-RPC error.
   *  If omitted, unknown methods get -32601 Method not found. */
  onRequest?: (
    method: string,
    params: Record<string, unknown>,
    reply: (result: unknown) => void,
    fail: (code: number, message: string) => void,
  ) => void;
}

export interface AcpStartConfig {
  cwd?: string;
  args?: string[];
  prefixArgs?: string[];
  extraEnv?: NodeJS.ProcessEnv;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/**
 * Reusable Agent Client Protocol stdio transport: JSON-RPC 2.0 over the
 * child's stdin/stdout, one JSON message per line.
 *
 * Emits: 'notification' ({ method, params }), 'stderr' (string), 'error' (Error),
 * 'exit' (code: number | null).
 */
export class AcpStdioClient extends EventEmitter {
  private child: ChildProcess | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private exited = false;

  constructor(private readonly opts: AcpStdioClientOptions) {
    super();
  }

  start(cfg: AcpStartConfig = {}): void {
    this.exited = false;
    const spawnFn = this.opts.spawn ?? spawn;
    const args = [...(cfg.prefixArgs ?? []), ...this.opts.subcommandArgs, ...(cfg.args ?? [])];
    const spawnOpts: SpawnOptions = {
      cwd: cfg.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(cfg.extraEnv, cfg.cwd, this.opts.agentType),
      ...(this.opts.detached ? { detached: true } : {}),
    };

    const child = spawnFn(this.opts.bin, args, spawnOpts);
    this.child = child;
    child.stdin?.on('error', () => {}); // async EPIPE must not crash the server

    child.on('error', (err: Error) => {
      this.failAll(err);
      this.emit('error', err);
    });

    child.on('close', (code: number | null) => {
      this.exited = true;
      this.failAll(new Error(`${this.opts.bin} acp exited (code ${code})`));
      this.emit('exit', code);
      this.rl?.close();
      this.rl = null;
      this.child = null;
    });

    if (child.stdout) {
      this.rl = createInterface({ input: child.stdout });
      this.rl.on('line', (raw) => this.onLine(raw.replace(/\r$/, '')));
    }
    if (child.stderr) {
      child.stderr.on('data', (d: Buffer) => this.emit('stderr', d.toString()));
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const isResult = msg.result !== undefined || msg.error !== undefined;

    // Response to one of our outbound requests.
    if (hasId && isResult) {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
      if (msg.error) {
        const e = msg.error as { code?: number; message?: string };
        const err = new Error(e?.message ?? 'ACP error') as Error & { code?: number };
        if (typeof e?.code === 'number') err.code = e.code;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // Inbound request from the agent (id + method): answer via onRequest.
    if (hasId && typeof msg.method === 'string') {
      const reply = (result: unknown) => this.write({ jsonrpc: '2.0', id: msg.id, result });
      const fail = (code: number, message: string) => this.write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
      if (this.opts.onRequest) {
        this.opts.onRequest(msg.method, (msg.params ?? {}) as Record<string, unknown>, reply, fail);
      } else {
        fail(-32601, `method not supported: ${msg.method}`);
      }
      return;
    }

    // Notification (method, no id).
    if (typeof msg.method === 'string') {
      this.emit('notification', {
        method: msg.method,
        params: (msg.params ?? {}) as Record<string, unknown>,
      });
    }
  }

  /** Supports overlapping concurrent requests resolved out of order. */
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.exited) return Promise.reject(new Error(`${this.opts.bin} acp exited`));
    if (!this.child) return Promise.reject(new Error(`${this.opts.bin} acp not started`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.write({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.write({ jsonrpc: '2.0', method, params: params ?? {} });
  }

  private write(obj: Record<string, unknown>): void {
    this.child?.stdin?.write(JSON.stringify(obj) + '\n');
  }

  private failAll(err: Error): void {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  /** Cleanly terminates child (uses termChildProcess with { group: Boolean(opts.detached) }). */
  kill(): void {
    this.rl?.close();
    this.rl = null;
    termChildProcess(this.child, { group: Boolean(this.opts.detached) });
  }
}
