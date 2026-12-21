import React, { useEffect, useMemo, useState } from 'react';
import { dailyHistory, forecastRate } from '../../../shared/order_rate.mjs';
import { ACommandDialog } from './ACommandDialog';
import { HoloWaveChart } from './HoloVisuals';

type Batch = { at: string; count: number; minutes: number; id: string };

export function useOrderRate(active: boolean) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [connection, connect] = useState<string | null>(null);
  const [accepted, accept] = useState('');
  const [now, setNow] = useState(Date.now);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer = 0;
    async function load() {
      try {
        const r = await fetch('/api/a/order-rate', { cache: 'no-store', signal: controller.signal });
        if (!r.ok) throw Error();
        const data = await r.json();
        if (!controller.signal.aborted) { setBatch(data.batch); connect(data.connection); setOffline(false); }
      } catch { if (!controller.signal.aborted) setOffline(true); }
      if (!controller.signal.aborted) { setNow(Date.now()); timer = window.setTimeout(load, 2000); }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active]);
  const day = Math.floor((now + 28800000) / 86400000);
  const history = useMemo(() => dailyHistory(now), [day]);
  const connected = !!connection && connection === accepted;
  const recent = connected && batch && now - Date.parse(batch.at) <= batch.minutes * 60000 ? batch.count : null;
  const forecast = forecastRate(history, recent, now);
  return { history, batch: connected ? batch : null, connection, connected, accept, offline, recent, ...forecast };
}
type Props = { rate: ReturnType<typeof useOrderRate> };

export function OrderRate({ rate }: Props) {
  const { recent, base, normal, peak, batch } = rate;
  const current = recent ?? base;
  return <div className="a-rate">
    <div className="a-rate-line">
      <span>{recent == null ? '同期基线' : '近 30 分钟'} <b>{current} 单</b></span>
      <span>{rate.offline ? '同步中断' : batch ? 'B 岗批次 ' + batch.id.slice(-6) + ' · ' + batch.count + ' 单' + (recent == null ? '（已过期）' : '') : rate.connected ? '等待 B 岗清洗' : rate.connection ? '请开启预测接口' : '等待 B 岗传输'}</span>
    </div>
    <div className="a-rate-chart">
      <HoloWaveChart labels={['当前', '未来 30 分', '未来 60 分']} unit="单" height={140} series={[
        { name: '日常累计新增', color: '#39dcff', colorEnd: '#4169ff', values: [0, ...normal] },
        { name: '直播洪峰累计新增', color: '#ffbf57', colorEnd: '#f97316', values: [0, ...peak] },
      ]} />
    </div>
    <div className="a-rate-line">{[30, 60].map((m, i) => <span key={m}>{m} 分钟新增　日常 <b>{normal[i]}</b> · 洪峰 <em>{peak[i]}</em> 单</span>)}</div>
    <small>同期趋势叠加最新批次，直播洪峰按同期新增 30 单估算</small>
  </div>;
}

export function DemandForecast({ rate }: Props) {
  const { history, normal, base, recent } = rate;
  const [terminal, open] = useState('');
  const available = !!rate.connection && !rate.offline;
  useEffect(() => { if (!available || terminal !== rate.connection) open(''); }, [available, rate.connection, terminal]);
  const [date, choose] = useState(history[59].date);
  const [hourly, setHourly] = useState(false);
  const [hour, setHour] = useState(8);
  const row = history.find(d => d.date === date) || history[59];
  const values = hourly ? row.hours : row.halves;
  const step = hourly ? 1 : 2;
  const labels = values.map((_, i) => String(Math.floor(i / step)).padStart(2, '0') + (i % step ? ':30' : ':00'));
  const start = hour * step;
  const stop = start + 8 * step;
  return <section className="dv-box a-rate-panel">
    <div className="dv-box-head">
      <div className="a-demand-heading">
        <h3 className="dv-box-title">订单需求预测</h3>
        <button type="button" className="a-forecast-open" disabled={!available}
          title={available ? '打开 A 岗预测终端' : '等待 B 岗开通预测速率接口'}
          onClick={() => open(rate.connection!)}>预测接口</button>
      </div>
      {terminal && terminal === rate.connection && available && <ACommandDialog action="forecast"
        target={'B 岗批次 ' + terminal + '　·　订单需求预测'} onClose={() => open('')}
        onRun={() => { rate.accept(terminal); open(''); }} />}
      <span className="badge ok">预计新增　30 分 {normal[0]} 单　60 分 {normal[1]} 单</span>
    </div>
    <div className="a-rate">
      <div className="a-rate-line">
        <span>近 60 天 · 日常模拟</span>
        <select aria-label="查询历史日期" value={row.date} onChange={e => choose(e.target.value)}>
          {history.slice().reverse().map(d => <option key={d.date}>{d.date}</option>)}
        </select>
        <select aria-label="查询历史时段" value={hour} onChange={e => setHour(Number(e.target.value))}>
          <option value={0}>00–08 时</option><option value={8}>08–16 时</option><option value={16}>16–24 时</option>
        </select>
        <div className="dv-card-pills">{[false, true].map(h => <button key={String(h)} type="button"
          className={'dv-pill-btn' + (h === hourly ? ' on' : '')} onClick={() => setHourly(h)}>{h ? '1 小时' : '30 分钟'}</button>)}</div>
      </div>
      <div className="a-rate-chart">
        <HoloWaveChart labels={labels.slice(start, stop)} unit="单" height={135} series={[
          { name: '日常单量', color: '#39dcff', colorEnd: '#2563eb', values: values.slice(start, stop) },
          { name: '同期均值', color: '#38dfa2', colorEnd: '#0d9488', values: values.slice(start, stop).map((_, i) =>
            Math.round(history.reduce((sum, d) => sum + (hourly ? d.hours : d.halves)[i + start], 0) / history.length)) },
        ]} />
      </div>
      <small>同档基线 {base} 单　{recent == null ? rate.connected && !rate.batch ? '预测接口已接入，等待 B 岗清洗' : rate.connection && !rate.connected ? 'B 岗已开通，请点击预测接口' : '按历史趋势预测' : 'B 岗有效 ' + recent + ' 单 / 30 分钟 · 较基线 ' + (recent >= base ? '+' : '') + (recent - base) + ' 单'}</small>
    </div>
  </section>;
}
