import { ACommandDialog } from './ACommandDialog';
import React, { useEffect, useState } from 'react';
import { useTwinSelector } from '../store/twinStore';

type Flight = {
  taskId: string; orderIds: string[]; droneId: string; originalDrone?: string;
  from: string; destinations: string[]; model: string; radius: number; capacity: number;
  battery: number; weightKg: number; km: number; durationMin: number;
  revenue: number; margin: number; result: string; verified: boolean; reviewed: boolean; aborted: boolean;
  breakdown: { electricity: number; pilot: number; handling: number; battery: number; floatingTotal: number; standardTotal: number };
};
const money = (n: number) => '¥' + n.toFixed(2);

export function CostReview({ replacement = false, onPick }: { replacement?: boolean; onPick: (id: string) => void }) {
  const ports = useTwinSelector(s => s.ports);
  const port = (id: string) => ports.find(p => p.id === id)?.name || id;
  const [rows, setRows] = useState<Flight[]>([]);
  const [selected, select] = useState('');
  const [checked, check] = useState('');
  const [terminal, openTerminal] = useState('');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [refresh, reload] = useState(0);
  const key = replacement ? 'reviewed' : 'verified';
  useEffect(() => {
    const controller = new AbortController();
    let timer = 0;
    async function poll() {
      try {
        const response = await fetch('/api/a/cost-reviews', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw Error();
        const { flights } = await response.json();
        if (!controller.signal.aborted) {
          setRows(flights.filter((f: Flight) => !replacement || f.originalDrone));
          report(old => old.startsWith('同步') ? '' : old);
        }
      } catch {
        if (!controller.signal.aborted) report('同步暂时中断，正在重试');
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 3000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [refresh, replacement]);

  const flight = rows.find(f => f.taskId === selected);
  const done = flight?.[key];
  const show = flight && (checked === flight.taskId || done);
  useEffect(() => {
    if (terminal && (!flight || terminal !== flight.taskId || flight.aborted || done)) openTerminal('');
  }, [terminal, flight, done]);
  const costs = flight?.breakdown;
  const blocked = replacement && !!flight && flight.margin <= 0;
  async function approve(taskId: string) {
    wait(true);
    try {
      const response = await fetch('/api/a/cost-reviews', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId, replacement }),
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.error || '确认失败，请重试');
      setRows(prev => prev.map(f => f.taskId === taskId ? { ...f, [key]: true } : f));
      reload(n => n + 1);
    } catch (e) { report(e instanceof Error ? e.message : '确认失败'); }
    finally { wait(false); }
  }

  return <div className={'a-review' + (replacement ? ' compact' : '')}>
    <div className="a-flight-list">
      {rows.length === 0 && <div className="a-placeholder">{replacement ? '等待 C 岗派出备选机' : '等待 C 岗派单'}</div>}
      {rows.map(f => <button key={f.taskId} type="button" aria-pressed={selected === f.taskId}
        onClick={() => { select(f.taskId); check(''); report(''); onPick(f.droneId); }}>
        <span>{f.orderIds.length > 1 ? '拼载 ' + f.orderIds.length + ' 单 · ' : ''}{f.orderIds[0]}</span>
        <b>{f.originalDrone ? f.originalDrone + ' → ' : ''}{f.droneId}</b>
        <small className={f.aborted ? 'muted' : f[key] ? 'ok' : 'gold'}>{f.aborted ? '已中止' : f[key] ? '已通过' : replacement ? '待复核' : '待校验'}</small>
      </button>)}
    </div>
    <div className="a-flight-info">
      {error && <div className="gold" role="alert">{error}</div>}
      {!flight ? <div className="a-placeholder">点选订单与机号，查看本架次参数</div> : <>
        <strong>{flight.droneId}　{flight.model}　{port(flight.from)} → {flight.destinations.map(port).join(' → ')}</strong>
        <div className="muted">{flight.orderIds.join(' + ')}</div>
        <div className="a-flight-spec">
          <span>作业半径 <b>{flight.radius} km</b></span><span>派单距离 <b>{flight.km} km</b></span>
          <span>载重 <b>{flight.weightKg} / {flight.capacity} kg</b></span>
          <span>预计飞行 <b>{flight.durationMin} 分钟</b></span><span>派单电量 <b>{flight.battery}%</b></span>
          <span>订单收入 <b>{money(flight.revenue)}</b></span>
        </div>
        {terminal === flight.taskId && !flight.aborted && !done && <ACommandDialog action="cost"
          target={flight.droneId + '　' + flight.orderIds.join(' + ')} onClose={() => openTerminal('')}
          onRun={() => { check(flight.taskId); openTerminal(''); }} />}
        {show && costs && <div className="a-flight-result" aria-live="polite">
          <div>电费 {money(costs.electricity)}　飞手 {money(costs.pilot)}　装卸 {money(costs.handling)}　电池 {money(costs.battery)}</div>
          <div>变动成本 <b>{money(costs.floatingTotal)}</b>　基准线 {money(costs.standardTotal)} / 架次</div>
          <b className={flight.margin < 0 ? 'gold' : 'ok'}>毛利 {money(flight.margin)}　{flight.result}</b>
        </div>}
        {flight.aborted ? <span className="gold">原架次已中止</span> : done ? <span className="badge ok">已通过</span> :
          !show ? <button type="button" className="dv-glow-btn" onClick={() => replacement ? check(flight.taskId) : openTerminal(flight.taskId)}>{replacement ? '成本复核' : '成本校验'}</button> :
          <button type="button" className="dv-glow-btn ok" disabled={busy || blocked} onClick={() => void approve(flight.taskId)}>
            {blocked ? '无正毛利，暂不可通过' : replacement ? '复核通过' : '确认通过'}
          </button>}
      </>}
    </div>
  </div>;
}
