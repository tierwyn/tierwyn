import { isRemoteLoginAgent, REMOTE_LOGIN_AGENTS, type RemoteHostLoginState } from '@tierwyn/shared';
import type { LoginActions } from '../remoteHostAgents.js';
import { AgentLoginModal } from './AgentLoginModal.js';
import { ClaudeLoginModal } from './ClaudeLoginModal.js';
import { CodexLoginModal } from './CodexLoginModal.js';

interface Props {
  targetName: string;
  login: RemoteHostLoginState;
  actions: LoginActions;
  onClosed: () => void;
}

export function AgentLoginModalFor(p: Props) {
  const type = p.login.agentType;
  if (isRemoteLoginAgent(type) && REMOTE_LOGIN_AGENTS[type].flow === 'authorize') {
    return <ClaudeLoginModal {...p} />;
  }
  if (type === 'codex') return <CodexLoginModal {...p} />;
  return <AgentLoginModal {...p} />;
}
