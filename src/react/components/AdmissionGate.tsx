import { createPortal } from 'react-dom';
import type { OrderMatchPending } from '../../types/twin';

interface Props {
  pending: OrderMatchPending;
  from: string;
  to: string;
  open: boolean;
  scoring: boolean;
  showScores: boolean;
  onOpen: () => void;
  onClose: () => void;
  onProceed: () => void;
}

export function AdmissionGate({ pending, from, to, open, scoring, showScores, onOpen, onClose, onProceed }: Props) {
  const { order, complianceSummary: gate } = pending;
  if (!gate) return <p role="status">正在核验合规闸门…</p>;
  const { purpose, totalFleet, realnamePassCount, airspacePassCount, airspaceOk, ok } = gate;
  const reason = !purpose.ok ? purpose.reason : !airspaceOk ? gate.airspaceDetail :
    !realnamePassCount ? '没有同时满足 UOM 实名登记与操控员持证要求的机体' : '没有机体同时满足空域和实名持证要求';
  const extra = order.extra;
  const facts = [
    ['订单编号', order.id], ['用户', extra?.source === 'c_demo' && extra?.cargoName === '商业建筑砂石' ? '合作社顺带交来的建材单' : extra?.farmerName || '未登记'],
    ['物品', extra?.cargoName || extra?.crop || purpose.cargo || '未登记'], ['载荷', `${order.weight_kg} kg`],
    ['起运地点', from], ['送达地点', to],
  ];
  return <>
    <div className={`c-compliance-bar ${ok ? '' : 'is-blocked'}`} id="compliance-gate-bar">
      <div className="c-compliance-lead">
        <strong>00 合规闸门</strong>
        <span>{ok ? '通过合规核验' : '已拦截 · 禁止派单'}</span>
      </div>
      <button type="button" className={`c-compliance-pill ${purpose.ok ? 'pass' : 'fail'}`} onClick={onOpen}
        aria-haspopup="dialog" title="查看订单与用途清单">
        <span className="c-compliance-pill-head">① 用途清单 <em>{purpose.ok ? '✓ 符合' : '× 用途不符'}</em></span>
        <span className="c-compliance-pill-desc">点击查看订单与判定依据 ↗</span>
      </button>
      <div className={`c-compliance-pill ${airspaceOk ? 'pass' : 'fail'}`}>
        <div className="c-compliance-pill-head">② 适飞空域 <em>{airspacePassCount ?? 0}/{totalFleet} 适飞</em></div>
        <div className="c-compliance-pill-desc">{gate.airspaceDetail}</div>
      </div>
      <div className={`c-compliance-pill ${!realnamePassCount ? 'fail' : realnamePassCount < totalFleet ? 'warn' : 'pass'}`}>
        <div className="c-compliance-pill-head">③ UOM 实名及持证 <em>{realnamePassCount}/{totalFleet}</em></div>
        <div className="c-compliance-pill-desc">未实名或无证的机体不得参与撮合</div>
      </div>
    </div>
    {!showScores && <section className={`admit-result ${ok ? '' : 'blocked'}`} role="status">
      <small>第一步　合规核验</small>
      <h3>{ok ? '合规闸门通过' : '合规闸门已拦截'}</h3>
      <p>{ok ? `共 ${gate.compliancePassCount} 架机体满足合规要求` : reason}</p>
      {ok ? <button type="button" className="dv-glow-btn" disabled={scoring} onClick={onProceed}>
        {scoring ? '正在计算五约束…' : '按回车键开始五约束撮合 ↵'}
      </button> : <button type="button" className="dv-glow-btn ghost" onClick={onOpen}>查看用途清单与淘汰原因</button>}
    </section>}
    {open && createPortal(
      <div className="wb-modal open c-match-modal-backdrop purpose-backdrop" role="dialog" aria-modal="true"
        aria-labelledby="purpose-title" onClick={e => { if (e.currentTarget === e.target) onClose(); }}>
        <div className="wb-box c-match-modal-box purpose-sheet">
          <div className="c-match-modal-head">
            <h2 id="purpose-title">用途清单 · 订单核验</h2>
            <button type="button" autoFocus className="cmd" onClick={onClose}>返回指挥舱 ✕</button>
          </div>
          <dl>{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          <strong>允许用途</strong>
          <p>农林牧渔生产物资与农村生活必需品，含种子、肥料、农产品和急需药品等。</p>
          <div className={`purpose-verdict ${ok ? '' : 'blocked'}`}>
            <b>{purpose.ok ? '用途符合' : '用途不符'} · {ok ? '通过核验' : '已拦截'}</b>
            <p>{ok ? purpose.reason : `淘汰原因　${reason}`}</p>
          </div>
        </div>
      </div>, document.body)}
  </>;
}
