import { useState } from 'react';
import type { TwinSnapshot } from '../../types/twin';
import { twinStore } from '../store/twinStore';

export function WeatherWorkOrder({ weather, role }: { weather: TwinSnapshot['weatherMeltdown']; role: 'C' | 'D' }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!weather?.active || !weather.stage || (role === 'D' && weather.stage === 'alert')) return null;
  const { stage, incidentId, freightCount = 0, landRoutes = [] } = weather;
  const planned = stage === 'planned' || stage === 'published';
  async function advance(action: 'issue' | 'plan' | 'publish') {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/weather/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incidentId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '工单操作失败');
      const snap = await fetch('/api/snapshot', { cache: 'no-store' });
      if (snap.ok) twinStore.setSnapshot(await snap.json());
    } catch (e) { setError(e instanceof Error ? e.message : '工单操作失败'); }
    finally { setBusy(false); }
  }
  return <section className="weather-work" aria-label="气象降级工单">
    <strong>气象降级工单 · {freightCount} 单配送</strong>
    <span role="status">{!freightCount ? '暂无需要转陆运的任务' :
      ({alert:'待下发给 D 岗', issued:'已下发 · 待 D 岗规划路线', planned:'路线已规划 · 时效尚未同步', published:'时效承诺已同步至客户端'})[stage]}</span>
    {role === 'C' ? <button className="cmd tiny" disabled={busy || stage !== 'alert'}
      onClick={() => void advance('issue')}>{stage === 'alert' ? '下发降级工单' : '已下发至 D 岗'}</button> : <>
      <button className="cmd tiny" disabled={busy || planned || !freightCount} onClick={() => void advance('plan')}>
        ① 按班次规划路线{planned ? ' ✓' : ''}
      </button>
      {planned && <div className="weather-legs">{landRoutes.map(r => <div key={r.orderId}>
        <b>{r.batchNo} · {r.orderId}</b><br />{r.fromName} → {r.toName} · {r.etaMinutes} 分钟
      </div>)}</div>}
      <button className="cmd tiny" disabled={busy || stage !== 'planned'} onClick={() => void advance('publish')}>
        ② 时效承诺同步推给客户端{stage === 'published' ? ' ✓' : ''}
      </button>
    </>}
    {error && <span role="alert">{error}</span>}
  </section>;
}
