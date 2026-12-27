import { hasWebReach } from '@tierwyn/shared';
import { useCallback, useEffect, useState } from 'react';
import type { AssistantDto, Project, SuperExposureRow, SuperLevel } from '@tierwyn/shared';
import {
  deleteSuperGrant,
  getAssistants,
  getSuperExposure,
  listSuperAgents,
  putAssistantGrants,
  putSuperGrant,
} from '../api.js';
import { assistantRows, coordinatorRow, needsDelegateConfirm, type AccessRow } from '../projectAccess.js';
import { DelegateConfirm, ProjectAccessTable } from './ProjectAccessTable.js';
import { freshAssistant, withId } from '../assistantFresh.js';
import { TrifectaConfirm } from './TrifectaConfirm.js';

interface CoordinatorEntry {
  id: string;
  name: string;
  autoApprove: boolean;
  row: SuperExposureRow;
}

/** Edit Project: every Coordinator and Assistant, and what each can do with this project.
 *  Changes apply immediately. */
export function ProjectAgentAccess({ project }: { project: Project }) {
  const [coordinators, setCoordinators] = useState<CoordinatorEntry[]>([]);
  const [assistants, setAssistants] = useState<AssistantDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [delegate, setDelegate] = useState<CoordinatorEntry | null>(null);
  const [trifecta, setTrifecta] = useState<AssistantDto | null>(null);

  const load = useCallback(async () => {
    const [supers, list] = await Promise.all([
      listSuperAgents().then((r) => Promise.all(r.agents.map(async (a) => {
        const { rows } = await getSuperExposure(a.id);
        const row = rows.find((x) => x.projectId === project.id);
        return row
          ? { id: a.id, name: a.name, autoApprove: a.settings.autoApproveWorkRequests, row }
          : null;
      }))),
      getAssistants(),
    ]);
    setCoordinators(supers.filter((c): c is CoordinatorEntry => c !== null));
    setAssistants((list.assistants ?? []).filter((a) => !a.archived));
  }, [project.id]);

  useEffect(() => {
    load().catch(() => setError('Failed to load access'));
  }, [load]);

  const run = async (op: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await op();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update access');
    } finally {
      setBusy(false);
    }
  };

  const setCoordinator = (c: CoordinatorEntry, level: SuperLevel | null) =>
    run(() => (level ? putSuperGrant(project.id, level, c.id) : deleteSuperGrant(project.id, c.id)));

  const setAssistant = (a: AssistantDto, grant: boolean, confirm?: string) => {
    return run(async () => {
      const fresh = await freshAssistant(a.id);
      await putAssistantGrants(a.id, {
        targetProjectIds: withId(fresh.grants.map((g) => g.targetProjectId), project.id, grant),
        ...(confirm ? { confirm } : {}),
      });
    });
  };

  const rows: AccessRow[] = [
    ...coordinators.map((c) => ({ ...coordinatorRow(c.row), id: c.id, name: c.name, note: 'Coordinator' })),
    ...assistants.map((a) => {
      const granted = new Set(a.grants.map((g) => g.targetProjectId));
      const [row] = assistantRows([project], granted);
      return { ...row!, id: a.id, name: a.name, note: 'Assistant' };
    }),
  ];

  const handleChange = (id: string, level: SuperLevel | null) => {
    const c = coordinators.find((x) => x.id === id);
    if (c) {
      if (needsDelegateConfirm(level, c.row.level, c.autoApprove)) setDelegate(c);
      else void setCoordinator(c, level);
      return;
    }
    const a = assistants.find((x) => x.id === id);
    if (!a) return;
    if (level && hasWebReach(a.isolation.network)) setTrifecta(a);
    else void setAssistant(a, level !== null);
  };

  if (rows.length === 0 && !error) return null;

  return (
    <div className="modal-field" style={{ marginTop: 12 }}>
      <span className="modal-label">Agent access</span>
      {rows.length > 0 && (
        <ProjectAccessTable rows={rows} nameHeader="Agent" busy={busy} onChange={handleChange} />
      )}
      <span className="modal-hint">Changes apply immediately.</span>
      {error && <div className="error">{error}</div>}
      {delegate && (
        <DelegateConfirm
          name={delegate.name}
          onConfirm={() => { void setCoordinator(delegate, 'request'); setDelegate(null); }}
          onCancel={() => setDelegate(null)}
        />
      )}
      {trifecta && (
        <TrifectaConfirm
          projectName={project.name}
          onConfirm={(phrase) => { void setAssistant(trifecta, true, phrase); setTrifecta(null); }}
          onCancel={() => setTrifecta(null)}
        />
      )}
    </div>
  );
}
