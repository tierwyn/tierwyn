import { useId, useState } from 'react';

/** Plain-text notes. Long text starts collapsed, and the size is always stated. */
export function SuperNotesField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  const long = value.length > 300 || value.split('\n').length > 3;
  const [open, setOpen] = useState(false);
  const collapsed = long && !open;
  return (
    <div className="modal-field">
      <label className="modal-label" htmlFor={id}>{label}</label>
      {collapsed ? (
        <p className="super-card-notes">{value.split('\n').slice(0, 3).join('\n').slice(0, 300)}…</p>
      ) : (
        <textarea
          id={id}
          rows={3}
          className="modal-input super-card-textarea"
          value={value}
          // Typing past the threshold must not collapse the box being typed in.
          onFocus={() => setOpen(true)}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {value && <span className="super-card-expiry">Includes {value.length} characters of notes</span>}
      {collapsed && (
        <button type="button" className="super-card-conv-link" onClick={() => setOpen(true)}>
          Show all and edit
        </button>
      )}
    </div>
  );
}
