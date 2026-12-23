import type { AgentProfile } from '@tierwyn/shared';
import { FallbackList } from './FallbackList.js';
import { ModelSelector } from './ModelSelector.js';
import { roleFallbackProblem } from './TemplateSettings.js';

/** Fallback profiles for a spawn_child schedule job (create + edit forms). */
export function ScheduleFallbackField({ items, onChange, primaryId, profiles, profilesLoaded }: {
  items: readonly string[];
  onChange: (items: string[]) => void;
  primaryId: string;
  profiles: AgentProfile[];
  profilesLoaded?: boolean;
}) {
  return (
    <div className="modal-field">
      <span className="modal-label">Fallback models</span>
      <span className="modal-hint" style={{ display: 'block' }}>
        Tried in order if the profile above cannot start.
      </span>
      <FallbackList
        items={items}
        newItem={() => ''}
        onChange={onChange}
        problem={(item, i) => roleFallbackProblem(item, i, items, primaryId, profiles)}
        renderItem={(item, _i, replace) => (
          <ModelSelector
            profiles={profiles.filter((p) => p.agentType !== 'grok-bot')}
            profilesLoaded={profilesLoaded}
            selectedProfileId={item}
            allowEmpty
            onChange={replace}
            placement="bottom"
          />
        )}
      />
    </div>
  );
}
