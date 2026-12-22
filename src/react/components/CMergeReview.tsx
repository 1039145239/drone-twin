import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { MergeSuggestionItem, OrderItem } from '../../types/twin';

// 已派单按真实航次聚合。撤回、故障补派或退回待派的订单仍需保留各自的操作入口。
export function groupFlights(orders: OrderItem[], selected: string[]) {
  const groups = new Map<string, OrderItem[]>();
  for (const order of orders) {
    const id = order.extra?.mergedFlightId;
    if (typeof id !== 'string' || !['assigned', 'in_flight', 'awaiting_b', 'delivered'].includes(order.status)) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(order);
  }
  for (const [id, members] of groups) if (members.length < 2) groups.delete(id);
  const draft = orders.filter(o => selected.includes(o.id) && o.status === 'pending');
  if (draft.length && draft.length === selected.length) groups.set('draft', draft);
  return groups;
}

export function PickSummary({ anchor, count, disabled, onJoin, onClear }: {
  anchor: string; count: number; disabled: boolean; onJoin: () => void; onClear: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    const panel = document.getElementById('panel-right');
    const orb = document.getElementById('yunyi-agent-orb');
    const place = () => {
      const target = document.querySelector('[data-pick-id="' + CSS.escape(anchor) + '"]');
      const rect = panel?.getBoundingClientRect();
      const row = target?.getBoundingClientRect();
      box.hidden = !row || !rect?.width || document.body.classList.contains('demo-hide-orders');
      if (box.hidden || !rect || !row) return;
      const width = box.offsetWidth;
      const outside = rect.left > width + 24;
      const left = Math.max(8, outside ? rect.left - width - 10 : rect.right - width - 14);
      const height = box.offsetHeight;
      const minTop = rect.top + 6;
      const maxTop = rect.bottom - height - 8;
      const y = outside ? row.top - 10 : row.bottom + 6;
      let top = Math.max(minTop, Math.min(y, maxTop));
      // AI 入口可自由拖动，选择离勾选行最近、且不会挡住入口的一侧。
      if (orb && !document.body.classList.contains('demo-hide-ai')) {
        const ai = orb.getBoundingClientRect();
        const above = ai.top - height - 12;
        const below = ai.bottom + 12;
        if (left < ai.right + 8 && left + width > ai.left - 8 && top > above && top < below) {
          if (above >= minTop && (below > maxTop || top - above <= below - top)) top = above;
          else if (below <= maxTop) top = below;
        }
      }
      box.style.left = left + 'px';
      box.style.top = top + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    if (panel) observer.observe(panel);
    if (orb) observer.observe(orb);
    const visibility = new MutationObserver(place);
    visibility.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    if (orb) visibility.observe(orb, { attributes: true, attributeFilter: ['style', 'class'] });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      visibility.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor, count]);
  return createPortal(<div ref={ref} className="c-pick-summary">
    <span>已选 {count} 单</span>
    <button type="button" className="cmd tiny" onClick={onClear}>清空</button>
    <button type="button" className="cmd tiny" disabled={disabled} onClick={onJoin}>确认合并</button>
  </div>, document.body);
}

const kg = (orders: OrderItem[]) => Number(orders.reduce((sum, o) => sum + Number(o.weight_kg), 0).toFixed(2));
const flightState = (orders: OrderItem[]) => orders.every(o => o.status === 'delivered') ? '已回单'
  : orders.some(o => o.status === 'awaiting_b') ? '待 D 岗核验' : '已派单';

function Members({ orders, checkStatus }: { orders: OrderItem[]; checkStatus?: string }) {
  return <span className="bundle-list">{orders.map((o, i) => {
    const ex = o.extra || {};
    const source = ex.source === 'ops_demo' ? 'B岗' : ex.source === 'miniapp' ? '小程序' : '调度';
    const parcel = ex.serviceType === 'downlink' || !!ex.isDownlinkParcel;
    const status = o.status === 'pending' ? checkStatus || '待撮合' : o.taskChainStage || flightState([o]);
    return <span className="bundle-member" key={o.id} style={{ animationDelay: i * 65 + 'ms' }}>
      <span className="bundle-line"><small>{source}</small>{parcel && <small>顺路下行</small>}
        <b>{o.displayId || o.id}</b><em>{status}</em></span>
      <span className="bundle-path">{o.fromName || o.from_port} <i>→</i> {o.toName || o.to_port}</span>
      <span className="bundle-line"><span>{String(ex.farmerName || ex.receiverName || '彭城坝农户')} {String(ex.farmerPhone || '')}</span>
        <strong>{String(ex.cargoName || ex.material || ex.crop || '农产品')} · {o.weight_kg} kg</strong></span>
    </span>;
  })}</span>;
}

interface Bundle { orders: OrderItem[]; draft: boolean }
export function MergeCard({ orders, draft, onOpen }: Bundle & { onOpen: () => void }) {
  return <button type="button" onClick={onOpen} className="c-bundle-card">
    <span className="bundle-line"><b>拼载单 · {orders.length} 单</b><strong>合计 {kg(orders)} kg</strong>
      <em>{draft ? '待撮合' : flightState(orders)}　›</em></span>
    <Members orders={orders} />
  </button>;
}

interface Props extends Bundle {
  item: MergeSuggestionItem | null;
  busy: boolean;
  stale: boolean;
  checking: boolean;
  error: string;
  toD: boolean;
  onClose: () => void;
  onSeparate: () => void;
  onCheck: () => void;
  onConfirm: () => void;
}

export function CMergeReview({ orders, draft, item: checked, busy, stale, checking, error, toD, onClose, onCheck, onSeparate, onConfirm }: Props) {
  // 订单已撤回或候选机变化时，不能继续展示上一轮通过的结果。
  const item = stale ? null : checked;
  const overlay = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body && !busy) back.current?.focus({ preventScroll: true });
  }, [checking, busy, item, stale]);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (item) results.current?.scrollIntoView({ block: 'nearest' });
  }, [item]);
  useEffect(() => {
    const keyDown = (e: KeyboardEvent) => {
      const root = overlay.current;
      if (!root || (e.target !== document.body && !root.contains(e.target as Node))) return;
      if (e.key === 'Escape' && !busy) onClose();
      if (e.key !== 'Tab') return;
      const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button:enabled'));
      const pos = buttons.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault();
      if (buttons.length) {
        const next = pos < 0 ? (e.shiftKey ? buttons.length - 1 : 0) : (pos + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next].focus();
      }
    };
    window.addEventListener('keydown', keyDown);
    return () => window.removeEventListener('keydown', keyDown);
  }, [busy, onClose]);
  const passed = item?.canMerge && !stale;
  const drone = item?.droneId ?? orders.find(o => o.assignedDrone)?.assignedDrone;
  const status = !orders.length ? '订单已更新' : !draft ? flightState(orders)
    : busy ? '派单中' : stale ? '方案已变化'
    : checking ? '撮合中' : passed ? '五项通过' : item || error ? '校验未通过' : '待撮合';
  return createPortal(
    <div ref={overlay} className="wb-modal open c-match-modal-backdrop c-bundle-overlay" role="dialog" aria-modal="true"
      aria-labelledby="merge-review-title" onClick={e => { if (!busy && e.currentTarget === e.target) onClose(); }}>
      <div className="wb-box c-match-modal-box c-review-box">
        <span className="c-match-laser-top" aria-hidden="true" />
        <div className="c-match-modal-head">
          <div className="c-match-modal-title-group">
            <div className="c-match-holo-badge" aria-hidden="true">
              <span className="c-match-holo-ring" /><span className="c-match-holo-core" />
            </div>
            <h3 id="merge-review-title" className="c-match-modal-title">拼载单</h3>
          </div>
          <span className={'badge ' + (passed || !draft ? 'ok' : 'warn')} role="status">{status}</span>
        </div>
        <div className={'c-review-body' + (item ? ' checked' : '')}>
          {orders.length ? <>
            <div className="c-review-route bundle-line">
              <strong>{item?.sceneBadge || '同机拼载'}{drone && ' · ' + drone}{item && ' / ' + item.droneModel}</strong>
              <span>{orders.length} 单　合计 <b>{kg(orders)} kg</b></span>
            </div>
            <Members orders={orders} checkStatus={status} />
          </> : <p>订单状态已更新，请返回订单池查看。</p>}
          {checking && <div className="bundle-scan" role="status">正在校验载荷、航线和可用运力…</div>}
          {error && <p className="gold" role="alert">{error}</p>}
          {item && <div ref={results}>
            <div className="c-review-stats">
              <span>机型载荷 <b>{item.metrics.combinedWeightKg} / {item.metrics.maxPayloadKg} kg</b></span>
              <span>{item.mergeType === 'return_backhaul' ? '增量里程' : '载货航程'} <b>{item.mergeType === 'return_backhaul' ? item.corridor.incrementalKm : item.corridor.workloadKm} km</b></span>
              <span>预计余电 <b>{item.metrics.batteryReservePct}%</b></span>
            </div>
            {item.admission && <div className={'c-review-row ' + (item.admission.ok ? 'pass' : 'block')}>
              <b>{item.admission.ok ? '✓' : '×'}　合规闸门</b><span>{item.admission.detail}</span>
            </div>}
            {Object.entries(item.checks).map(([key, check], i) => (
              <div className={'c-review-row ' + (check.ok ? 'pass' : 'block')} key={key} style={{animationDelay: i * 85 + 'ms'}}>
                <b>{check.ok ? '✓' : '×'}　{check.label}</b><span>{check.detail}</span>
              </div>
            ))}
            <p className={passed ? 'muted' : 'gold'}>{item.rejectReason || item.corridor.note}</p>
          </div>}
          {draft && stale && orders.length > 0 && <p className="gold">订单或运力状态已变化，请返回订单池重新校验。</p>}
        </div>
        <div className="c-merge-actions">
          {draft && <button type="button" className="dv-glow-btn ghost" disabled={busy} onClick={onSeparate}>解除合并</button>}
          <button ref={back} type="button" className="dv-glow-btn ghost" autoFocus disabled={busy} onClick={onClose}>返回订单池</button>
          {draft && (passed ?
            <button type="button" className="dv-glow-btn ok" disabled={busy} onClick={onConfirm}>
              {busy ? '派单中…' : toD ? '确认拼单并派给 D 岗' : '确认拼单并自动飞行'}
            </button> :
            <button type="button" className="dv-glow-btn ok" disabled={busy || checking || stale} onClick={onCheck}>
              {checking ? '撮合中…' : '五约束撮合'}
            </button>)}
        </div>
      </div>
    </div>, document.body
  );
}
