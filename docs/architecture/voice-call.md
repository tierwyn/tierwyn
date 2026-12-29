# Voice call (hands-free)

A **Call** button next to the composer starts a hands-free loop: you talk, a short front-tier reply is spoken, and instructions you meant for the conversation's agent are forwarded as a normal prompt or steer.

Call talk is **not** dictation. Dictation still fills the composer; a call never writes into the box. See [Dictation](dictation.md).

**Code:** `apps/server/src/voiceCall/`, `apps/server/src/routes/voiceCall.ts`, `apps/web/src/voiceCall/`, `apps/web/src/useVoiceCall.ts`, `apps/web/src/components/VoiceCallBar.tsx`, `packages/shared/src/voiceSentences.ts`

---

## How a turn runs

1. The browser keeps the mic open. An AudioWorklet posts ~20 ms RMS frames. In **hands-free** (`inputMode: auto`, default) energy VAD (adaptive noise floor, 1400 ms silence by default) decides when an utterance ends. A pause resumes when energy stays above the offset for 80 ms. Hitting the max-utterance cap emits a `capped` end, posts `hold=1`, and keeps capturing without a new onset. In **push to talk**, VAD only drives the level meter. Holding Space (when focus is not in an input or on a button) or press-and-holding the call chip captures from press − 300 ms pre-roll until release; that slice is posted as a normal utterance. A recording longer than 60 s is posted in 60 s segments with `hold=1` while it continues, so each clip fits the sample ring and the upload limit; their text is held in the browser and joined to the last clip, so the whole recording is one turn. On touch, sliding up 48 px while holding **locks** the recording: capture continues after the finger lifts, the bar shows the elapsed time, ✓ sends it through the same speech check, and ✕ discards all of it, including segments already transcribed (held segments reach neither the front model nor the agent). With a mouse, or Space while the talk button has focus, a quick click or tap (under 250 ms) locks the same way; a longer press still sends on release. ✓ then sits where the talk button was and takes focus, so a second click or Space sends and Escape discards. A locked recording is sent automatically at `lockRecordLimitSec` (default 3:00). The front model still decides F/N. A toggle on the call bar switches Auto/Push for the live call and persists the setting.
2. The client encodes a 16 kHz mono WAV and `POST`s it to `/voice-call/:id/turn`.
3. The server transcribes with local whisper.cpp (`-l` from settings, default English, plus a conversation vocabulary `--prompt`), drops hallucinations, and streams a **front-tier** reply as NDJSON. For hub-local, non-isolated, non-system, non-Coordinator projects, `utterance` and `hello` turns also collect a deterministic `server facts:` block (current git branch and short status, built-in agent quota, and pending approval tool names) in parallel with Whisper so it adds minimal latency. Git probes are each time-boxed to 300 ms and dropped on timeout or error; quota is fetched asynchronously per call and cached for 60 s — a turn uses the last known snapshot without waiting, and a slow or failed refresh never blocks the turn. The block is redacted, stripped of tag-like text, capped at 400 characters, and placed inside the untrusted `<agent_updates>` framing so the front model can answer repo/quota lookups directly with **N**.
4. The front model starts every reply with a tag:
   - **F** — forward the operator's **verbatim** words to the back-tier agent (never the front model's text). When the utterance is referential or elliptical, an optional second line `R: <one sentence>` is a labelled reading of what they want the agent to do. The stored prompt is still the verbatim words first, then `(Voice assistant's reading, may be wrong; …: <R>)`. `R` is dropped unless the tag is F, Q, or B, the transcript is non-empty, and the conversation is not an Assistant or Coordinator inbox. If Settings → Voice → Confirm unclear transcripts is on (default) and Whisper's per-token confidence is low, or the phrase is a short referential-only “yes / go ahead / that one” with no reading, the server holds the F/Q and asks “I heard: … Should I send this for you?” instead of forwarding. A following yes/yeah/send/go/correct sends the held words; no/cancel/scratch that drops them; anything else is treated as a correction.
   - **Q** — a read-only lookup about the project or the agent's work that `<agent_updates>` cannot answer. Forwarded automatically like **F** (the `R:` rules and the low-confidence confirm gate still apply), with `readOnly: true` on the decision and `voiceCall: 'readonly'` on the prompt or steer so the adapter receives a hidden read-only side-question note alongside the voice frame. Anything that executes, installs, edits, commits, or takes time is **F**, not **Q**.
   - **B** — a question about what was said or done earlier in this conversation that `<agent_updates>` does not cover. Starts a background **BTW** side query (`startBtw`) and returns `{ forward: false, btwId }` without forwarding anything to the main agent. When `btw_updated` arrives for that `btwId`, the client posts `{ kind: 'btw', btwId }` and the front model speaks the stored answer in at most two short sentences (a failed BTW speaks a fixed apology without calling the front model). If BTW is disabled or not configured, **B** falls back seamlessly to **Q** (read-only forward).
   - **N** — speak only; nothing is sent to the agent.
   - **W** — wait; keep listening and prepend this transcript to the next utterance. A capped-utterance hold, or a transcript that ends on a trailing conjunction/filler ("and", "so", "I want you to", …), uses the same wait path **without** calling the front model. W and hold turns are not stored as separate front-session history entries. If the operator stays silent after a wait (`max(4000, 3 × silence)` ms), the client posts `{kind:'flush', prefix}` so the held words are judged. Flush skips Whisper and the hold checks; a front-model `W` is treated as `N`.
   - **X** — ignore; the text is noise Whisper invented, or the agent's own voice picked up by the mic. Nothing is spoken (a spoken reply would trigger the mic again), nothing is sent, and the caption shows **Ignored as noise**. Held words and a pending “Should I send this for you?” are kept. Only valid for spoken turns; on a report or greeting it is treated as `N`.

   Leading blank lines before a tag are stripped. Every non-priming prompt ends with a one-line reply-format reminder, and operator turns include a server-written `LAST REQUEST:` line recording the verified outcome of the previous request (delivered to the agent, about to be sent, handed over without confirmed delivery, side lookup started, or not sent) so the front model answers "did you send that?" from server state rather than guessing. If an operator turn's reply has no leading tag, it is held silently (never spoken) and retried once with a tag reminder; if still untagged or the retry fails, the server falls back to the “Should I send this for you?” confirmation prompt (even when low-confidence confirmations are off). Untagged non-operator turns (`report`, `hello`, `progress`, `btw`) still stream as `N`. Session rotation seeds preserve the original tags (`Voice: <tag>\n<spoken>`) so rotated sessions do not drift into tagless replies.
5. Spoken sentences go through the existing TTS path (`POST /tts/synthesize`, or browser speech as fallback). A forward is held on screen as **Sending: … ✕** for `sendDelayMs` (default 1.5 s; 0 disables). ✕ cancels locally. If the operator starts speaking while the window is open, the countdown stops and the send waits for that utterance (10 s safety net). If it is “scratch that”, “cancel”, “no wait”, or “stop that”, the client posts `pendingSend=1` and the server returns `cancelSend` without calling the front model; any other utterance releases the held send first. After the message is sent, the same words go to the front model (steer if the agent is running, otherwise “Already sent.”) — there is no unsend.
6. When the back-tier agent finishes a turn (voice-forwarded **or** typed during the call), the client posts `{kind:'report'}` so the front model can summarise.
7. While the agent is still running and the line has been quiet for 90 s, the client may post `{kind:'progress'}` (checked every 15 s). The front model speaks only when something notable happened since the last update (an error, a finished helper, three or more changed files, or a final message of 80+ characters); otherwise the turn answers `dropped`. Settings → Voice → Voice call → **Mid-turn progress updates** (default on) turns this off.

The Call button is hidden when `getUserMedia` or AudioWorklet is missing. It is disabled until a composer profile is selected.

---

## Front tier

The front is the model that talks. It is separate from the conversation's own agent, which does the work. By default it is a held-open, tool-free `textOnly` agent session in an empty cwd under the data dir, with no MCP, no project instructions and no saved native session. No spawn token is minted.

Settings → Voice → Voice call picks the session profile (first enabled Claude Haiku by default):

| Agent | Profiles offered | How tools are removed |
|---|---|---|
| Claude Code | Any enabled Claude model | `tools: []`, no setting sources |
| Pi | Any enabled Pi model | `--no-tools --no-mcp --no-extensions`, plus `--no-session` and no skills, templates or context files |
| DeepSeek | Any enabled DeepSeek Harness model | A `--patch` with an empty tool allow-list, plus `DSH_PERMISSION_MODE=read-only` |

Claude models other than Haiku run at low effort to keep replies quick. They are still slower and use more of the plan's allowance.

Pi uses its own login or API key, one process per call and one prompt per turn. A provider that exists only through a Pi extension cannot be the voice. A Pi turn that goes 30 s without reply text, a provider error, or a signed-out provider ends the turn with that error, even after the voice has started speaking. The next turn starts a fresh process and replays the recent call turns to it, so the voice keeps its memory. Pi has no equivalent of the DeepSeek pre-start check below: an unknown flag makes `pi` exit, so a removed `--no-tools` fails the call. Interrupting a reply keeps the process and its memory of the call.

DeepSeek works the same way, at its lowest reasoning effort. `dsh` silently ignores patch rows it does not know, so before each call Tierwyn runs `dsh --dump-config` with the same patches and refuses to start the call (502) unless the tool list is empty, every row in `VOICE_DISABLED_ROWS` is off (tools, session-log upload, telemetry), the session log points at the private folder and the voice prompt is in place. After a `dsh` upgrade that renames any of those rows, the call fails instead of running with tools or leaving call text behind. `dsh` replies arrive as one chunk, not streamed, so speech starts only when the whole reply is ready. The session log lives in a private temp folder that is deleted when the call ends or the server exits. The SDK protocol has no cancel request, so interrupts go through a `/cancel` command in Tierwyn's in-tree `dsh` plugin.

If the chosen Pi or DeepSeek profile is disabled or gone, the call does not start (400) instead of quietly switching to Claude. A chosen Claude model that is disabled or gone falls back to Haiku. A call keeps the front it started with; a settings change applies to the next call.

`backend: 'direct'` uses a Direct LLM profile instead, one stateless request per turn. It falls back to the session front when the profile is not configured.

Assistant and Coordinator inbox conversations never use Pi, DeepSeek or Direct LLM: they stay on Claude Code, with the chosen Claude model or else Haiku.

The caller's transcribed words and the redacted activity digest go to whichever provider runs the front, even when the conversation's agent uses another provider or a local model.

If any front answers the call greeting with no words, Tierwyn says "Go ahead." so the line does not sound dead.

Each turn carries the current project and conversation name, so the voice can answer "which project is this?" itself.

---

## What is stored

Call captions and front-tier chat are **ephemeral**. Only a forwarded prompt or steer is persisted, with `voiceCall: true` (or `'readonly'` for **Q**) and a 📞 badge on the transcript card. The stored text is the operator's verbatim words, optionally followed by a labelled voice reading (`R:`) when the front model supplied one. The adapter also receives a short server prefix explaining that the turn came from speech-to-text (names and terms may be misheard; "the agent" means the coding agent), plus a read-only side-question note when `voiceCall` is `'readonly'`. Those prefixes are not stored on the event. Side questions routed through **B** are stored in `btw_queries` (visible in the BTW panel) and never added to the main conversation transcript.

Each turn also prints a **content-free** journal line (`kind`, STT model/language, timings, F/Q/B/N/W/X/hold/dropped/confirm tag, prefix and vocabulary lengths, plus `tagMiss=N` when any front reply on that turn omitted its leading tag). When Settings → Voice → Call-turn log is on (default), the same turn is appended as JSONL under the data directory (`voice-call-log/<callId>.jsonl`, directory mode 0700, file 0600). Hands-free utterances also carry `mic`: `clipRms`, `endFloor`, and one entry in `onsets` per speech start since the last posted clip (`rms`, `peak`, `floor`, `threshold`, `tts` = the agent was speaking, `ttsMs` = time since it started or stopped). Extra entries are starts that were too short to post. Transcript, prefix, Whisper prompt, and the front-model reply are stored after the same redaction used elsewhere. Files older than 48 hours are deleted on the next call start and by the nightly retention sweep.

---

## Routes (cookie only)

Bearer tokens are rejected (`403 { error: 'operator only' }`). Agents cannot start or drive a call.

| Method | Path | Body | Response |
|---|---|---|---|
| `POST` | `/voice-call/start` | `{ conversationId, resume?: callId, keep?: callId[] }` | `{ callId, resumed }`. `resume` re-keys a live call for this conversation (old id then 404s). `keep` lists held calls to preserve; any live call not listed is ended. Cap is 3 (one live + two held); over the cap answers `409 { error, code: 'call_limit' }` and ends nothing. A start with neither field still ends every other call, as before. |
| `POST` | `/voice-call/:id/turn` | JSON `{kind:'hello'\|'report'\|'progress'}` **or** `{kind:'report', ifFresh?: true, heardTs?: number, replay?: true}` **or** `{kind:'flush', prefix}` **or** `{kind:'btw', btwId}` **or** multipart `audio` + optional `prefix` + optional `durationSec` + optional `hold=1` + optional `pendingSend=1` + optional `guard=1` | NDJSON (`heard` → `decision` → `say*` → `done`, or `dropped` / `error`). `decision` may include `readOnly`, `btwId`, `confirm`, or `cancelSend`. `guard=1` on an utterance or flush holds a forward until the operator confirms the target by name. A `report` with `ifFresh` answers `dropped` when there is no new final message, error, or unresolved approval since the later of `lastReportTs` and `heardTs`. `replay` ignores the cursor and re-digests the last 60 events. |
| `POST` | `/voice-call/:id/send` | `{ text, readOnly? }` | `{ forwarded, queued?, note? }`. Forwards into the **call's** conversation (steers a live turn, else starts a turn from the last session profile). |
| `POST` | `/voice-call/:id/heard` | `{ ts }` | `204`. The browser read a short reply aloud itself; records it as heard. |
| `POST` | `/voice-call/:id/end` | — | `204`. Ends that call only. |

**Replies are read once.** `conversations.voice_heard_ts` stores the newest event read aloud, so a new call, or one after a server restart, starts from there instead of re-reading. It only moves forward, on the first spoken sentence of a report (or of a greeting that mentions a question or result), so a turn cut off partway is not read again. A greeting that mentions nothing leaves it alone. Replies already read stay available to the front model, marked as read, so asking to hear one again works. A turn that ends with nothing new since then says nothing. If a progress update or an answer was already spoken after a reply arrived, the report for that reply is told so and says only what was left out, or stays silent. Putting a call on hold, even mid-sentence, never causes a re-read; `replay` is sent only when a report finished while its call was held and was never spoken.

The client keeps one **line** (the call that owns the microphone and speaker) plus up to two **held** calls, cap 3. Pressing Call in another chat holds the line rather than ending it. The composer shows the line (with its title and a Return control when that chat is not on screen) and a row per held call: the title opens the chat, Resume picks the call up, Hang up ends it. Held calls do not start a model turn; when the line is quiet they speak a named announcement (`<name> needs your approval.` / `hit an error.` / `has an answer for you.` / `has an update for you.`). Quiet means the socket is synced, nothing is playing or queued, no turn is in flight, VAD and push-to-talk are idle, and there is no pending send, prefix, or confirmation, plus 2 s since the last sound (the 2 s wait is dropped after 60 s of waiting). An announcement never interrupts; cut off by the operator it retries once, then the badge only. Speech that starts during an announcement or within 10 s after it is confirmed by name (`Should I send that to X for you?`) before it is forwarded. Badge labels: Needs approval, Hit an error, Has an answer, Has an update, On hold. Resume names the pickup report, then speaks any side-question answers. A fourth Call is a toast ("Three calls are open…"); nothing is hung up. Refresh restores every call as a held row and auto-rejoins the line. Sidebar: 📞 on the line, ⏸ on held chats.

After start, the client posts `{kind:'hello'}` so the front session can greet (or `{kind:'report'}` when resuming a held call). One in-flight turn per call. A second device's Call with no `keep` ends the others (the first browser should hang up when a later turn returns 404). After an API restart the 404 carries `code: 'call_lost'` instead: the browser then starts the call again and resends the turn. While the API is unreachable (network error, 502 to 504, or the web proxy's empty 500) it shows "Reconnecting…" and retries every 2 s, 20 times. A reply that breaks off midway is never resent. After 10 minutes of no turns the front process hibernates **unless** the conversation's agent is still running or waiting; a later turn re-seeds history. A hibernated call is deleted after 12 hours. Audio ≤ 2 MB (about 60 s of 16 kHz PCM16). The sample ring is 65 s so a 60 s utterance still fits. `hold=1` transcribes, then emits `decision {wait:true}` with no front-tier call and no history entry. A trailing unfinished transcript is the same hold. The pending wait prefix is capped at 2500 characters; longer prefixes skip hold so the front model can decide. A flush turn reuses that prefix as `heard` (no audio) and asks the front model to decide F/N. The front session rotates after 12 F/N exchanges and seeds the next session with the last 6. Journal lines include `call=<first 8 of the stable log id>` so concurrent calls can be told apart.

---

## Send table (back tier)

Forwarding reuses the composer send path (`intent: 'auto'`). Voice never force-steers and never answers approval cards.

| Agent state | Action |
|---|---|
| No profile selected | Blocked |
| Pending approval card | Blocked (the client speaks a local note that it needs approval) |
| Running + live-inject | Steer |
| Running + queue / force-only | Steer queued |
| Idle / done / waiting with no card | Prompt |

---

## Settings → Voice → Voice call

Stored as `voice.call` in the existing `voice` settings row. No migration.

| Field | Default |
|---|---|
| End-of-turn silence | 1400 ms (400–2000) |
| Sensitivity | medium (onset 4.0 / 2.8 / 2.0 × noise floor) |
| Barge-in | on (speech during TTS interrupts; off waits) |
| Headphones mode | off (on: turns off echo cancellation and the raised onset during playback) |
| Whisper model | `base` (`small` / `medium` if downloaded) |
| Spoken language | `en` (`auto` allowed; other values must be a 2-letter code) |
| Names you say often | empty (comma/newline list, ≤ 1000 chars, merged into Whisper `--prompt`) |
| Call-turn log | on (48 h JSONL under the data dir; content is redacted) |
| Confirm unclear transcripts | on (Whisper `-ojf` token p; confirm before forwarding a low-confidence or referential-only F) |
| Send delay | 1500 ms (0–5000; 0 sends immediately) |
| Mid-turn progress updates | on |
| Talk mode | `auto` (hands-free VAD) or `push` (hold Space / the chip, or click the chip to lock) |
| Longest locked recording | 180 s (30–600; read when a call starts) |
| Session profile | first enabled Claude Haiku in Claude Code (any enabled Claude, Pi or DeepSeek model can be picked instead) |
| Max utterance | 30 s (clamped 5–60; 2 MB upload ≈ 60 s of 16 kHz PCM16) |

TTS voice and provider inherit Settings → Voice → Read aloud.

---

## Limits and safety

- Front session is tool-free; digest of agent activity is redacted (`redactAll`) and wrapped as untrusted.
- **Q** read-only forwarding uses a hidden adapter-only note (persisted prompt/steer text stays verbatim); the low-confidence confirm gate still applies, and misclassification is bounded by the read-only note plus the agent's own sandbox.
- **B** side-question answers are delivered over the operator-global `btw_updated` WebSocket frame so a call can hear them from any chat. The on-screen BTW panel still refetches only for the open conversation. An unfinished `{ kind: 'btw' }` turn is dropped and stays pending until the answer is ready. The server drops any `{ kind: 'btw', btwId }` turn whose `btwId` is not owned by that call.
- Assistant / Coordinator inbox conversations use the Claude Code session front only.
- `getUserMedia` constraints request echoCancellation, noiseSuppression, and autoGainControl. While TTS plays, onset is raised ×1.8 and barge-in needs ≥ 400 ms of voiced audio (Headphones mode turns off echo cancellation and the ×1.8 boost). The noise floor cannot fall for 600 ms after TTS ends.
- When the browser reports more than one microphone, the call bar shows a speaker icon that lists them. Choosing one reopens the mic mid-call. Chrome on Android names entries by audio route (for example Speakerphone and Bluetooth headset), and call playback follows the chosen route. On desktop it changes the microphone only. After any switch, speech detection measures the room again. If the microphone is unplugged, or the browser reports it muted by the system for 3 s, the call reopens it once (the chosen device if it is still listed, otherwise the default); if it stays muted, hands-free mode shows a message. Silence alone is never treated as a fault, because headset noise gates output it between words; a chosen device that reconnects is picked up again.

---

## Not in Phase 1

Speculative 300 ms start, semantic hold, Direct-LLM streaming backends, and Silero VAD.
