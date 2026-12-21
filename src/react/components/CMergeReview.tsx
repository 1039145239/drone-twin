import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { MergeSuggestionItem } from '../../types/twin';

interface Props {
  item: MergeSuggestionItem;
  busy: boolean;
  stale: boolean;
  toD: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function CMergeReview({ item, busy, stale, toD, onClose, onConfirm }: Props) {
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, onClose]);
  const { metrics, corridor, checks } = item;
  const orders = [item.primaryOrder, item.secondaryOrder, ...(item.additionalOrders || [])];
  if (item.mergeType === 'pre_work_piggyback') orders.reverse();
  const passed = item.canMerge && !stale;
  return createPortal(
    <div className="wb-modal open c-match-modal-backdrop" role="dialog" aria-modal="true"
      aria-labelledby="merge-review-title" onClick={e => { if (!busy && e.currentTarget === e.target) onClose(); }}>
      <div className="wb-box c-match-modal-box c-review-box">
        <span className="c-match-laser-top" aria-hidden="true" />
        <div className="c-match-modal-head">
          <div className="c-match-modal-title-group">
            <div className="c-match-holo-badge" aria-hidden="true">
              <span className="c-match-holo-ring" /><span className="c-match-holo-core" />
            </div>
            <h3 id="merge-review-title" className="c-match-modal-title">五约束撮合 · 拼载单</h3>
          </div>
          <span className={`badge ${passed ? 'ok' : 'warn'}`} role="status">
            {busy ? '派单中' : stale ? '方案已变化' : passed ? '五项通过' : '校验未通过'}
          </span>
        </div>
        <div className="c-review-body">
          <div className="c-review-route">
            <strong>{item.sceneBadge} · {item.droneId} / {item.droneModel}</strong>
            {orders.map(o => o && <div key={o.id}>{o.displayId || o.id}　{o.serviceLabel}　{o.fromName} → {o.toName}　{o.weightKg} kg</div>)}
          </div>
          <div className="c-review-stats">
            <span>机型载荷 <b>{orders.map(o => o?.weightKg).filter(Boolean).join(' + ')} = {metrics.combinedWeightKg} / {metrics.maxPayloadKg} kg</b></span>
            <span>{item.mergeType === 'return_backhaul' ? '增量里程' : '载货航程'} <b>{item.mergeType === 'return_backhaul' ? corridor.incrementalKm : corridor.workloadKm} km</b></span>
            <span>预计余电 <b>{metrics.batteryReservePct}%</b></span>
          </div>
          {item.admission && <div className={`c-review-row ${item.admission.ok ? 'pass' : 'block'}`}>
            <b>{item.admission.ok ? '✓' : '×'}　合规闸门</b><span>{item.admission.detail}</span>
          </div>}
          {Object.entries(checks).map(([key, check]) => (
            <div className={`c-review-row ${check.ok ? 'pass' : 'block'}`} key={key}>
              <b>{check.ok ? '✓' : '×'}　{check.label}</b>
              <span>{check.detail}</span>
            </div>
          ))}
          <p className={passed ? 'muted' : 'gold'}>
            {stale ? '订单或运力状态已变化，请返回订单池重新校验。' : item.rejectReason || corridor.note}
          </p>
        </div>
        <div className="c-merge-actions">
          <button type="button" className="dv-glow-btn ok" disabled={!passed || busy} onClick={onConfirm}>
            {busy ? '派单中…' : toD ? '确认拼单并派给 D 岗' : '确认拼单并自动飞行'}
          </button>
          <button type="button" className="dv-glow-btn ghost" autoFocus disabled={busy} onClick={onClose}>返回订单池</button>
        </div>
      </div>
    </div>, document.body
  );
}
