import type { SuperLevel } from '@tierwyn/shared';
import { ACCESS_LABELS, type AccessRow } from '../projectAccess.js';
import { ConfirmDialog } from './ConfirmDialog.js';

export function ProjectAccessTable({
  rows,
  nameHeader = 'Project',
  busy = false,
  onChange,
}: {
  rows: readonly AccessRow[];
  nameHeader?: string;
  busy?: boolean;
  onChange: (id: string, level: SuperLevel | null) => void;
}) {
  return (
    <table className="exposure-table">
      <thead>
        <tr>
          <th>{nameHeader}</th>
          <th>Access</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className="exposure-table-project">
              {row.name}
              {row.note && <span className="modal-hint"> · {row.note}</span>}
            </td>
            <td className="exposure-table-level">
              <select
                className={`modal-input exposure-level-${row.level ?? 'none'}`}
                aria-label={`Access: ${row.name}`}
                value={row.level ?? ''}
                disabled={busy || Boolean(row.disabledReason)}
                onChange={(e) => onChange(row.id, (e.target.value || null) as SuperLevel | null)}
              >
                <option value="">{ACCESS_LABELS.none}</option>
                <option value="observe">{ACCESS_LABELS.observe}</option>
                {row.canDelegate && <option value="request">{ACCESS_LABELS.request}</option>}
              </select>
              {row.disabledReason && (
                <div className="modal-hint exposure-table-blocked-hint">{row.disabledReason}</div>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function DelegateConfirm({
  name,
  onConfirm,
  onCancel,
}: {
  name: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      title="Let work start without your approval?"
      body={`${name} will have Read + delegate access with automatic approval on. Work you ask for can then start in those projects without you checking it first.`}
      confirmLabel="Allow"
      danger
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
