import React, { useEffect, useState } from 'react';
import type { DirectLlmProfile } from '@tierwyn/shared';
import { api } from '../api.js';
import { SelectDropdown, type SelectDropdownOption } from './SelectDropdown.js';

/** Model dropdown for a Direct LLM profile (options come from GET /models,
 *  fetched when the profile changes). In override mode (default), blank = the profile's own model. */
export function DirectModelInput({ profile, value, onSave, disabled, profileMode, refreshKey }: {
  profile: DirectLlmProfile | undefined;
  value: string | undefined;
  onSave: (model: string) => void;
  disabled?: boolean;
  profileMode?: boolean;
  refreshKey?: number;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [hint, setHint] = useState('');
  useEffect(() => {
    if (!profile?.id) {
      setModels([]);
      setHint('');
      return;
    }
    let cancelled = false;
    api.getDirectLlmModels(profile.id)
      .then((r) => {
        if (cancelled) return;
        setModels(r.models);
        setHint(r.error ? `Model list unavailable (${r.error}).` : '');
      })
      .catch(() => { if (!cancelled) setHint('Model list unavailable.'); });
    return () => { cancelled = true; };
  }, [profile?.id, refreshKey]);
  if (profileMode && models.length === 0) {
    return (
      <>
        <input
          type="text"
          className="modal-input"
          defaultValue={value ?? ''}
          onBlur={(e) => { if (e.target.value !== (value ?? '')) onSave(e.target.value); }}
          placeholder="e.g. gemma-3-4b-it"
          disabled={disabled || !profile}
        />
        {hint && <span className="modal-hint">{hint}</span>}
      </>
    );
  }
  const options: SelectDropdownOption<string>[] = profileMode
    ? [
        ...(value && !models.includes(value) ? [{ value, label: value }] : []),
        ...models.map((m) => ({ value: m, label: m })),
      ]
    : [
        { value: '', label: profile?.model ? `Profile default (${profile.model})` : 'Profile default' },
        ...(value && !models.includes(value) ? [{ value, label: value }] : []),
        ...models.map((m) => ({ value: m, label: m })),
      ];
  return (
    <>
      <SelectDropdown<string>
        value={value ?? ''}
        onChange={(v) => { if (v !== (value ?? '')) onSave(v); }}
        options={options}
        disabled={disabled || !profile}
        searchable={models.length > 8}
        placeholder={profileMode ? 'Select a model' : (profile?.model ? `Profile default (${profile.model})` : 'Profile default')}
      />
      {(hint || !profileMode) && (
        <span className="modal-hint">{hint || 'Override the profile model for this use only.'}</span>
      )}
    </>
  );
}
