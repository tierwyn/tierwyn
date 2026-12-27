import type { SuperLevel } from '@tierwyn/shared';
import { ACCESS_HINTS, ACCESS_LABELS, type AccessRow } from '../projectAccess.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { SelectDropdown } from './SelectDropdown.js';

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
            <td className={`exposure-table-level exposure-level-${row.level ?? 'none'}`}>
              <SelectDropdown
                ariaLabel={`Access: ${row.name}`}
                showDescriptions
                value={row.level ?? ''}
                disabled={busy || Boolean(row.disabledReason)}
                options={(['none', 'observe', 'request'] as const)
                  .filter((key) => key !== 'request' || row.canDelegate)
                  .map((key) => ({
                    value: key === 'none' ? '' : key,
                    label: ACCESS_LABELS[key],
                    description: ACCESS_HINTS[key],
                  }))}
                onChange={(value) => onChange(row.id, (value || null) as SuperLevel | null)}
              />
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
