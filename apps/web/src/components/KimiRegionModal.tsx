import { useState } from 'react';
import type { KimiLoginRegion } from '@tierwyn/shared';
import { Modal } from './Modal.js';

/** Pre-login popup: Kimi signs in on kimi.ai (global) or kimi.com (mainland China). */
export function KimiRegionModal({ onPick, onClose }: {
  onPick: (region: KimiLoginRegion) => void;
  onClose: () => void;
}) {
  const [region, setRegion] = useState<KimiLoginRegion>('global');
  return (
    <Modal
      title="Log in to Kimi — choose region"
      onClose={onClose}
      footer={(
        <div className="modal-footer">
          <button type="button" className="modal-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="modal-btn primary" onClick={() => onPick(region)}>Continue</button>
        </div>
      )}
    >
      <label style={{ display: 'block', marginBottom: 8 }}>
        <input type="radio" name="kimi-region" checked={region === 'global'} onChange={() => setRegion('global')} />
        {' '}Global (kimi.ai)
      </label>
      <label style={{ display: 'block' }}>
        <input type="radio" name="kimi-region" checked={region === 'mainland-cn'} onChange={() => setRegion('mainland-cn')} />
        {' '}Mainland China (kimi.com)
      </label>
    </Modal>
  );
}
