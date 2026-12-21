import { DigitalFlipCounter, HoloWaveChart, HoloRingGauges } from './HoloVisuals';
import React, { useEffect, useState } from 'react';
import { useTwinSelector } from '../store/twinStore';
import type { PortItem } from '../../types/twin';
import { showAlert } from '../utils/dialog';
import { canConsolidate, planBatch, waves, channels } from '../../../shared/operations.mjs';

const rules = ['手机号一致', '地块相同', '30 分钟内'];
const stamp = (v: string) =>
  new Date(v).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  });
const initial = () => ({
  seed: Date.now(),
  numbers: [] as string[],
  day: new Date(Date.now() + 28800000).toISOString().slice(0, 10),
  hour: Math.min(24, Math.max(18, new Date(Date.now() + 28800000).getUTCHours() + 2)),
  threshold: 10,
  cap: 50,
  sourceCap: 50,
  groups: [] as number[][],
  split: [] as number[],
  count: 0,
  running: false,
  rules: [] as string[],
  logs: 0,
  planned: [] as number[],
  generated: false,
  written: false,
  enabled: false,
  sent: false,
  forecastSent: false,
});
type State = ReturnType<typeof initial>;
type Batch = ReturnType<typeof planBatch>;
const key = 'ops-demo-v4';
function readState(ports: PortItem[]): State {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!stored) return initial();
    const value: State = { ...initial(), ...stored };
    if (
      ![value.cap, value.sourceCap].every((v) => Number.isFinite(v) && v >= 5 && v <= 1000) ||
      ![value.seed, value.count, value.logs, value.hour, value.threshold].every(Number.isSafeInteger) ||
      value.count < 0 ||
      value.count > 34 ||
      value.logs < 0 ||
      value.logs > 5 ||
      !Array.isArray(value.planned) ||
      !Array.isArray(value.rules) ||
      !value.rules.every((rule) => rules.includes(rule)) ||
      new Set(value.rules).size !== value.rules.length ||
      !Array.isArray(value.groups) ||
      !value.groups.every(Array.isArray) ||
      !Array.isArray(value.split)
    )
      return initial();
    // 重新验证缓存里的时间、拆单与合单，避免失效的浏览器草稿导致整页渲染中断。
    planBatch(value, ports);
    return value;
  } catch {
    return initial();
  }
}
function toggle<T>(arr: T[], v: T) {
  return arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v];
}

function BoxTitle({ children, tools }: { children: React.ReactNode; tools?: React.ReactNode }) {
  return (
    <div className="dv-box-head">
      <h3 className="dv-box-title">{children}</h3>
      {tools || <span className="dv-box-hatch" />}
    </div>
  );
}
function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="ops-empty">
      <svg
        width="44"
        height="40"
        viewBox="0 0 44 40"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M6 25 22 34 38 25 M6 19 22 28 38 19" opacity=".56" />
        <path d="m6 13 16-9 16 9-16 9z" fill="currentColor" fillOpacity=".1" />
        <path d="M16 13h12m-6-3v6" />
      </svg>
      {children}
    </div>
  );
}
interface OperationsProps {
  stage: 'intake' | 'waves';
  notify: (text: string, failed?: boolean) => void;
}
export function Operations(props: OperationsProps) {
  const ports = useTwinSelector((s) => s.ports);
  if (ports.length < 3) return <p>正在同步起降点…</p>;
  return <OperationsBatch {...props} ports={ports} />;
}
function OperationsBatch({ stage, notify: msg, ports }: OperationsProps & { ports: PortItem[] }) {
  const drones = useTwinSelector((s) => s.snapshot?.drones);
  const [s, set] = useState(() => readState(ports));
  const [checked, select] = useState<number[]>([]);

  const [busy, wait] = useState(false);
  const [crop, filterCrop] = useState('');
  const [tier, filterTier] = useState('');
  const update = (patch: Partial<State>) => set((prev) => ({ ...prev, ...patch }));
  const models = [
    ...new Map(
      (drones || []).filter((d) => d.reviewStatus === 'approved').map((d) => [d.maxPayloadKg, d.model]),
    ).entries(),
  ];
  const { rows, orders, logs, flights } = planBatch(s, ports);
  const ready = s.logs >= logs.length && s.logs > 0;
  const complete = ready && orders.every((o) => flights.some((f) => f.ids.includes(o.id)));
  const chosen = orders.filter(
    (o) => (!crop || o.crop === crop) && (!tier || (o.wave === 2 ? '次日达' : '当日达') === tier),
  );
  const first = orders[0];
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(s));
    } catch {
      // 浏览器禁用会话存储时仍可完成当前批次。
    }
    if (s.running && s.count < 34) {
      const timer = setTimeout(() => update({ count: s.count + 1, running: s.count < 33 }), 540);
      return () => clearTimeout(timer);
    }
    if (s.logs && s.logs < logs.length) {
      const timer = setTimeout(() => update({ logs: s.logs + 1 }), 520);
      return () => clearTimeout(timer);
    }
  }, [s, logs.length]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.shiftKey || e.key.toLowerCase() !== 'n') return;
      const isNewBatchHotkey = ((e.ctrlKey || e.metaKey) && !e.altKey) || (e.altKey && !e.ctrlKey && !e.metaKey);
      if (!isNewBatchHotkey) return;
      if (e.target instanceof Element && e.target.closest('dialog[open]')) {
        e.preventDefault();
        return;
      }
      if (busy) return;
      e.preventDefault();
      e.stopPropagation();
      set({ ...initial(), cap: s.cap, sourceCap: s.cap });
      select([]);
      filterCrop('');
      filterTier('');
      msg('已开启新批次（Ctrl+N），历史交接保留');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, s.cap]);
  useEffect(() => {
    if (models.length && !models.some(([cap]) => cap === s.cap) && !s.count) update({ cap: models[0][0] });
  }, [models.length]);
  async function send(action: 'receive' | 'prepare' | 'write' | 'transfer' | 'late' | 'forecast', patch: Partial<State> = {}) {
    if (busy) return;
    const config = { ...s, ...patch };
    wait(true);
    try {
      const res = await fetch('/api/operations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, config }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || data.message || '保存失败，请重试');
      if (action === 'receive') update({ numbers: data.numbers, running: true, sourceCap: s.cap });
      if (action === 'prepare') {
        update(patch);
        select([]);
      }
      msg(data.summary);
      if (action === 'forecast') update({ forecastSent: true });
      if (action === 'write') update({ written: true });
      if (action === 'transfer') update({ sent: true });
      if (action === 'late') update({ enabled: true });
    } catch (e) {
      msg(e instanceof Error ? e.message : '操作失败，请重试', true);
    } finally {
      wait(false);
    }
  }
  function processGroup(split: boolean) {
    const patch = split ? { split: [...s.split, ...checked] } : { groups: [...s.groups, checked] };
    try {
      planBatch({ ...s, ...patch }, ports);
      void send('prepare', { ...patch, planned: [] });
    } catch (e) {
      msg(e instanceof Error ? e.message : '操作失败，请重试', true);
    }
  }
  if (!first) return <p>正在同步起降点…</p>;
  const visible = rows.slice(0, s.count);
  const groups = waves.map((_, i) => orders.filter((o) => o.wave === i && s.planned?.includes(o.n)));
  const late = (id: string) => s.enabled && id === first.id;
  const actual = (o: typeof first) =>
    !s.enabled
      ? '—'
      : stamp(new Date(Date.parse(o.promise_time) + (late(o.id) ? s.threshold + 5 : -8) * 60000).toISOString());

  const intake = stage === 'intake';
  const counts = channels.map((v) => visible.filter((o) => o.channel === v).length);
  const recorded = logs.slice(0, s.logs);
  const returns = recorded.filter((l) => l.bad).length;
  const validCount = ready ? orders.length : 0;
  const splitCount = flights.filter((f) => s.split.includes(f.n)).length;
  const currentFlights = ready ? flights.length : 0;
  const waveCount = groups.filter((g) => g.length).length;
  const batch = String(s.seed).slice(-6);
  const selectedModelName = (models.find(([cap]) => cap === s.cap)?.[1] || 'DJI T100S').replace(/^DJI\s+/i, '');
  const groupedSet = new Set(s.groups.flat());
  const transfer = (
    <button
      className="dv-glow-btn"
      disabled={busy || !s.generated || !s.written || s.sent}
      onClick={() => send('transfer')}
    >
      {s.sent ? '已传输至 C 岗' : '一键传输到 C 岗订单池'}
    </button>
  );
  const urgent = orders.filter((o) => late(o.id)).length;
  let cumulativeLate = 0;
  const lateRates = orders.map((order, i) => {
    if (late(order.id)) cumulativeLate++;
    return Math.round((cumulativeLate * 1000) / (i + 1)) / 10;
  });
  const totals = intake
    ? ([
        ['订单池', s.count, '单', 'cyan', '四个渠道 · 共 34 单'],
        ['重复并单', recorded.length - returns, '单', 'amber', '同手机号、同地块、30 分钟内'],
        ['异常打回', returns, '单', 'bad', '重量缺失或用途违规'],
        ['有效订单', validCount, '单', 'green', ready ? '可执行 ' + currentFlights + ' 架次' : '等待清洗完成'],
      ] as const)
    : ([
        ['有效订单', validCount, '单', 'cyan', '接入批次 · ' + batch],
        [
          '预计架次',
          currentFlights,
          '架次',
          'violet',
          '已拆 ' + s.split.length + ' 单 · 已合 ' + s.groups.length + ' 组',
        ],
        ['已生成波次', waveCount, '批', 'green', '已分配 ' + s.planned.length + ' / ' + validCount + ' 单'],
        [
          '时效承诺',
          s.written ? orders.length : 0,
          '条',
          urgent ? 'bad' : 'amber',
          s.enabled
            ? '准时 ' + (orders.length - urgent) + ' 单 · 超时 ' + urgent + ' 单'
            : s.written
              ? '等待启用监控'
              : '等待写入承诺时间',
        ],
      ] as const);
  return (
    <div className="ops dv-judge-shell">
      <div className="dv-flip-grid dv-judge-flips">
        {totals.map(([label, value, unit, tone, sub]) => (
          <DigitalFlipCounter
            key={label}
            instant
            label={label}
            value={value}
            unit={unit}
            tone={tone}
            sub={sub}
            minDigits={2}
          />
        ))}
      </div>
      {intake ? (
        <div className="dv-judge-split ops-columns">
          <section className="dv-box ops-pane ops-intake-panel">
            <BoxTitle>
              多源接入
            </BoxTitle>
            <div className="ops-channels">
              {channels.map((v, i) => (
                <div className="ops-source" key={v}>
                  <div className="ops-source-head">
                    <i className="ops-source-dot" />
                    <span>{v}</span>
                  </div>
                  <strong>
                    {counts[i]} <small>单</small>
                  </strong>
                  <div className="dv-rank-track">
                    <i style={{ width: (100 * counts[i]) / rows.filter((o) => o.channel === v).length + '%' }} />
                  </div>
                </div>
              ))}
            </div>
            <div className="ops-tools ops-receive">
              <button
                className="dv-glow-btn ops-hero-btn"
                disabled={busy || !models.length || s.running || s.count === 34}
                onClick={() => send('receive', {sourceCap: s.cap})}
              >
                <span className="ops-play-ico" aria-hidden="true">{s.running ? '◉' : s.count === 34 ? '✓' : '▶'}</span>
                {s.running ? '正在接收实时订单…' : s.count === 34 ? '接收完成' : '开始接收订单'}
              </button>
              <div className="dv-rank-track ops-receive-track">
                <i style={{ width: (100 * s.count) / 34 + '%' }} />
              </div>
              <b>{s.count} / 34 单</b>
            </div>
            <div className="ops-scroll">
              <table className="wb-table wb-table-compact ops-live-table">
                <thead>
                  <tr>
                    {['订单号', '渠道', '重量 kg', '目的地', '时效档'].map((x) => (
                      <th key={x}>{x}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visible
                    .slice()
                    .reverse()
                    .map((o, idx) => (
                      <tr key={o.n} className={idx === 0 && s.running ? 'ops-row-enter ops-row-latest' : 'ops-row-enter'}>
                        <td className="ops-ord-id">{o.id}{o.extra.cargoName === '急需药品' &&
                          <small style={{ color: '#54bcff' }}> 公益档期 · 优先派单</small>}</td>
                        <td>
                          <span className="ops-ch-pill">{o.channel}</span>
                        </td>
                        <td>{o.kg != null ? `${o.kg} kg` : <span className="badge bad">缺失</span>}</td>
                        <td>{o.dest}{o.extra.priorityBatch && <small> · {o.extra.cargoName}{o.extra.operationRadiusKm ? ' · 半径 10 km' : ''}{o.extra.purposeBlocked ? ' · 用途拦截' : ''}</small>}</td>
                        <td>
                          <span className={o.wave === 2 ? 'ops-tier-next' : 'ops-tier-today'}>
                            {o.wave === 2 ? '次日达' : '当日达'}
                          </span>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>

              {!s.count && <Empty>点击「开始接收订单」查看实时订单</Empty>}
            </div>
          </section>
          <div className="dv-judge-col">
            <section className="dv-box ops-clean">
              <BoxTitle
                tools={<>
                  <button
                    className="dv-glow-btn"
                    disabled={busy}
                    aria-pressed={s.forecastSent}
                    onClick={() => void send('forecast')}
                  >
                    预测速率接口
                  </button>
                  {s.forecastSent && <span role="status" className="badge ok">{ready ? '已传 ' + orders.length + ' 单' : '已开通'}</span>}
                  <button
                    className="dv-glow-btn"
                    disabled={busy || s.rules.length !== 3 || s.count !== 34 || !!s.logs}
                    onClick={() => {
                      void send('prepare', { logs: 1 });
                    }}
                  >
                    {ready ? '清洗完成' : s.logs ? '正在清洗…' : '运行清洗'}
                  </button>
                </>}
              >
                验真去重
              </BoxTitle>
              <div className="ops-tools ops-rules">
                <span>判重规则</span>
                {rules.map((r) => (
                  <button
                    key={r}
                    draggable
                    disabled={busy || !!s.logs}
                    aria-pressed={s.rules.includes(r)}
                    className={'dv-subtab' + (s.rules.includes(r) ? ' on' : '')}
                    onDragStart={(e) => e.dataTransfer.setData('text/plain', r)}
                    onClick={() => update({ rules: toggle(s.rules, r) })}
                  >
                    {r}
                  </button>
                ))}
              </div>
              {!s.logs && (
                <div
                  className="ops-drop"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const r = e.dataTransfer.getData('text/plain');
                    if (!busy && rules.includes(r) && !s.rules.includes(r)) update({ rules: [...s.rules, r] });
                  }}
                >
                  <span>判重条件</span>
                  {s.rules.join(' ＋ ') || '拖入或点选上方三项规则'}
                  <b>{s.rules.length} / 3</b>
                </div>
              )}

              <details className="ops-log" open>
                <summary>
                  清洗日志 <span>{s.logs} 条</span>
                </summary>
                <div className="ops-log-list">
                  {!s.logs && (
                    <small>
                      {s.count < 34
                        ? '接收完 34 单并选齐规则后即可运行清洗'
                        : s.rules.length === 3
                          ? '点击「运行清洗」查看结果'
                          : '请先选齐三项规则'}
                    </small>
                  )}
                  {recorded.map((l) => (
                    <div key={l.text} className={l.bad ? 'red' : 'gold'}>
                      <i />
                      {l.text}
                    </div>
                  ))}
                </div>
              </details>
            </section>
            <section className="dv-box ops-pane">
              <BoxTitle
                tools={
                  <span className="dv-box-meta">
                    已拆 {s.split.length} 单/{splitCount}架 · 已合 {s.groups.length} 组
                  </span>
                }
              >
                拆单合单
              </BoxTitle>
              <div className="ops-tools">
                机型载荷
                <select
                  aria-label="机型载荷"
                  disabled={!!s.split.length || !!s.groups.length || s.generated || s.running || busy}
                  value={s.cap}
                  onChange={(e) =>
                    update({
                      cap: +e.target.value,
                      sourceCap: s.count ? s.sourceCap : +e.target.value,
                      planned: [],
                    })
                  }
                >
                  {models.map(([v, m]) => (
                    <option key={v} value={v}>
                      {m} · {v} kg
                    </option>
                  ))}
                </select>
                <button
                  className="dv-glow-btn"
                  disabled={
                    !ready ||
                    busy ||
                    s.sent ||
                    s.generated ||
                    !checked.length ||
                    checked.some((n) => rows[n - 1].kg <= s.cap)
                  }
                  onClick={() => processGroup(true)}
                >
                  拆分
                </button>
                <button
                  className="dv-glow-btn"
                  disabled={!ready || busy || s.sent || s.generated || checked.length < 2}
                  onClick={() => processGroup(false)}
                >
                  合并
                </button>
                <span className="ops-selection">已选 {checked.length} 单</span>
              </div>
              <div className="ops-scroll">
                {ready && (
                  <table className="wb-table wb-table-compact ops-split-table">
                    <thead>
                      <tr>
                        <th>选择订单</th>
                        <th>地块</th>
                        <th>时效</th>
                        <th>重量</th>
                        <th>架次 / 状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(() => {
                        const renderedGroups = new Set<number>();
                        const sortedOrders = [...orders].sort((a, b) => {
                          const rank = (o: typeof a) =>
                            s.split.includes(o.n)
                              ? 0
                              : o.kg > s.cap
                                ? 1
                                : groupedSet.has(o.n)
                                  ? 2
                                  : orders.some((p) => p.n !== o.n && p.plot === o.plot && o.wave === p.wave)
                                    ? 3
                                    : 4;
                          return rank(a) - rank(b) || a.n - b.n;
                        });
                        const tableRows: React.ReactNode[] = [];
                        for (const o of sortedOrders) {
                          // 1. 已合并订单组：整组聚合成直观的一行，显示绿色「已合并」框、NY001+NY002+NY003、15kg+15kg+20kg + 机型
                          const groupIdx = s.groups.findIndex((g) => g.includes(o.n));
                          if (groupIdx >= 0) {
                            if (renderedGroups.has(groupIdx)) continue;
                            renderedGroups.add(groupIdx);
                            const members = s.groups[groupIdx]
                              .map((id) => orders.find((x) => x.n === id))
                              .filter((x): x is typeof o => Boolean(x));
                            const mergedFlight = flights.find((f) => members.every((m) => f.ids.includes(m.id)));
                            const mergedIds = members.map((m) => m.id).join('+');
                            const mergedWeights = members.length > 3 && members.every(m => m.kg === o.kg)
                              ? `${o.kg}kg × ${members.length}`
                              : members.map((m) => `${m.kg}kg`).join('+');
                            tableRows.push(
                              <tr key={`merged-${groupIdx}`} className="ops-row-enter ops-row-merged">
                                <td>
                                  <span className="ops-ord-cell">
                                    <span className="ops-tag-merged">已合并</span>
                                    <b className="ops-merged-ids" title={mergedIds}>
                                      {members.map((m, i) => <React.Fragment key={m.id}>{i > 0 && <>+<wbr /></>}{m.id}</React.Fragment>)}
                                    </b>
                                  </span>
                                </td>
                                <td>{o.plot}</td>
                                <td>
                                  <span className={o.wave === 2 ? 'ops-tier-next' : 'ops-tier-today'}>
                                    {o.wave === 2 ? '次日达' : '当日达'}
                                  </span>
                                </td>
                                <td>
                                  <span className="ops-weight-combo">
                                    <b>{mergedWeights}</b>
                                    <span className="ops-model-chip">{selectedModelName}</span>
                                  </span>
                                </td>
                                <td className="green">
                                  {mergedFlight ? `${mergedFlight.task.slice(-2)}号 ${mergedFlight.kg}kg` : '已合并'}
                                </td>
                              </tr>
                            );
                            continue;
                          }

                          // 2. 已拆分超重订单：清晰展示拆成 x 个子单，每个子单前显示黄色「已拆分」框
                          if (s.split.includes(o.n)) {
                            const subFlights = flights.filter((f) => f.ids.includes(o.id));
                            tableRows.push(
                              <tr key={`split-head-${o.n}`} className="ops-row-enter ops-row-split-head">
                                <td colSpan={5}>
                                  <div className="ops-split-banner">
                                    <span className="ops-tag-split">已拆分</span>
                                    <b>{o.id}</b>
                                    <span>原重 {o.kg} kg（超 {s.cap} kg）</span>
                                    <strong className="ops-split-count">→ 已拆成 {subFlights.length} 个子单</strong>
                                    <span className="ops-model-chip">{selectedModelName}</span>
                                  </div>
                                </td>
                              </tr>
                            );
                            subFlights.forEach((sf, subIdx) => {
                              tableRows.push(
                                <tr key={`split-sub-${o.n}-${subIdx}`} className="ops-row-enter ops-row-split-sub">
                                  <td>
                                    <span className="ops-ord-cell ops-sub-indent">
                                      <span className="ops-tag-split">已拆分</span>
                                      <b>{o.id}-{subIdx + 1}</b>
                                    </span>
                                  </td>
                                  <td>{o.plot}</td>
                                  <td>
                                    <span className={o.wave === 2 ? 'ops-tier-next' : 'ops-tier-today'}>
                                      {o.wave === 2 ? '次日达' : '当日达'}
                                    </span>
                                  </td>
                                  <td>
                                    <span className="ops-weight-combo">
                                      <b>{sf.kg} kg</b>
                                      <span className="ops-model-chip">{selectedModelName}</span>
                                    </span>
                                  </td>
                                  <td className="gold">
                                    {sf.task.slice(-2)}号 {sf.kg}kg
                                  </td>
                                </tr>
                              );
                            });
                            continue;
                          }

                          // 3. 普通待处理 / 可执行订单
                          const ff = flights.filter((f) => f.ids.includes(o.id));
                          const canMergePeer = canConsolidate(o) && orders.some(
                            (p) => p.n !== o.n && canConsolidate(p) && !groupedSet.has(p.n) && p.plot === o.plot && o.wave === p.wave,
                          );
                          tableRows.push(
                            <tr key={o.n} className="ops-row-enter">
                              <td>
                                <label>
                                  <input
                                    aria-label={o.id}
                                    type="checkbox"
                                    disabled={busy || s.generated || (!canConsolidate(o) && o.kg <= s.cap)}
                                    checked={checked.includes(o.n)}
                                    onChange={() => select(toggle(checked, o.n))}
                                  />
                                  <span className="ops-ord-id">{o.id}{o.extra.cargoName === '急需药品' && <small style={{ color: '#54bcff' }}> 公益档期 · 优先派单</small>}</span>
                                </label>
                              </td>
                              <td>{o.plot}</td>
                              <td>
                                <span className={o.wave === 2 ? 'ops-tier-next' : 'ops-tier-today'}>
                                  {o.wave === 2 ? '次日达' : '当日达'}
                                </span>
                              </td>
                              <td>{o.kg} kg</td>
                              <td className={!ff.length ? 'gold' : canMergePeer ? 'ops-can-merge' : ''}>
                                {o.extra.purposeBlocked ? <span className="badge bad">用途拦截</span> : !ff.length ? '超重待拆' : canMergePeer ? '可合并' : '可执行'}
                              </td>
                            </tr>
                          );
                        }
                        return tableRows;
                      })()}
                    </tbody>
                  </table>
                )}

                {!ready && <Empty>清洗后的有效订单将在这里显示</Empty>}
              </div>
            </section>
          </div>
        </div>
      ) : (
        <div className="dv-judge-split ops-columns ops-waves">
          <section className="dv-box ops-pane ops-waves-panel">
            <BoxTitle>分仓波次</BoxTitle>
            <div className="ops-tools">
              <select aria-label="分仓规则" value={crop} onChange={(e) => filterCrop(e.target.value)}>
                <option value="">全部分仓规则</option>
                <option value="柑橘">柑橘产地直发</option>
                <option value="蜂蜜">蜂蜜分仓调拨</option>
              </select>
              <select aria-label="时效档" value={tier} onChange={(e) => filterTier(e.target.value)}>
                <option value="">全部时效档</option>
                <option>当日达</option>
                <option>次日达</option>
              </select>
              已选 {ready ? chosen.length : 0} 单
              <button
                disabled={busy || !complete || s.sent || !chosen.some((order) => !s.planned.includes(order.n))}
                className="dv-glow-btn"
                onClick={() => {
                  const planned = [...new Set([...(s.planned || []), ...chosen.map((o) => o.n)])];
                  update({ planned, generated: planned.length === orders.length });
                  msg(
                    planned.length === orders.length
                      ? '全部波次已生成'
                      : '已分配 ' + planned.length + ' 单，请继续选择剩余订单',
                  );
                }}
              >
                {s.generated ? '波次已生成' : '生成波次'}
              </button>
            </div>
            {!complete && <p className="gold">请先完成订单接入、清洗及超重订单拆分。</p>}
            <div className="wave-cards">
              {waves.map((v, i) => {
                const subtitles = ['产地直发 · 当日必达', '分仓调拨 · 高效周转', '预约配送 · 次日必达'];
                return (
                  <article key={v} className={`wave-card-holo wave-card-${i}`}>
                    <h4>
                      <span className="wave-card-title">
                        <i className="wave-card-dot" />
                        <span>
                          {v}
                          <em className="wave-card-sub">{subtitles[i]}</em>
                        </span>
                      </span>
                      <b>
                        {groups[i].length} <small>单</small>
                      </b>
                    </h4>
                    <div className="ops-wave-scroll">
                      {!groups[i].length && <small className="wave-empty">暂无订单</small>}
                      {groups[i].map((o, rowIdx) => (
                        <div key={o.n} className="ops-row-enter" style={{ animationDelay: `${Math.min(rowIdx * 30, 240)}ms` }}>
                          <strong>{o.id}</strong>
                          <span>{o.dest}</span>
                          <small className={i === 2 ? 'ops-tier-next' : 'ops-tier-today'}>
                            {i === 0 ? o.crop + ' · 当日达' : i === 1 ? '中心仓 · 当日达' : '次日 ' + (s.hour === 24 ? '23:59' : s.hour + ':00')}
                          </small>
                        </div>
                      ))}
                    </div>
                    <footer className="wave-card-foot">
                      <span>{v.slice(0, 2)}合计</span>
                      <strong>{groups[i].length} 单</strong>
                    </footer>
                  </article>
                );
              })}
            </div>
            <div className="ops-wave-total ops-wave-formula">
              {waves.map((v, i) => (
                <React.Fragment key={v}>
                  {i > 0 && <em className="ops-wave-plus">+</em>}
                  <span>
                    {v} <b>{groups[i].length} 单</b>
                  </span>
                </React.Fragment>
              ))}
              <strong>合计 {s.planned.length} 单</strong>
            </div>
            <div className="ops-wave-track">
              {groups.map((g, i) => (
                <i key={i} style={{ width: (100 * g.length) / orders.length + '%' }} />
              ))}
            </div>
            <div className="ops-wave-3d" aria-label="波次类型 3D 条形图">
              <div className="ops-wave-3d-head">
                <span>波次类型 · 3D 能量条形图</span>
                <span className="ops-wave-3d-legend">
                  <i className="lg-orders" />订单数
                  <i className="lg-sorties" />预计架次
                </span>
              </div>
              <div className="ops-wave-3d-stage">
                {(() => {
                  const waveStats = waves.map((v, i) => ({
                    name: v,
                    orders: groups[i].length,
                    sorties: flights.filter((f) => f.wave === i && s.planned?.includes(f.n)).length,
                    statusText: !groups[i].length ? '待生成' : s.sent ? '已交接' : '待交接',
                    statusCls: !groups[i].length ? 'info' : s.sent ? 'ok' : 'warn',
                  }));
                  const maxVal = Math.max(1, ...waveStats.map((w) => Math.max(w.orders, w.sorties)));
                  return waveStats.map((w, i) => {
                    const orderPct = w.orders ? Math.max(18, Math.round((w.orders / maxVal) * 100)) : 8;
                    const sortiePct = w.sorties ? Math.max(16, Math.round((w.sorties / maxVal) * 100)) : 8;
                    return (
                      <div key={w.name} className={`ops-3d-group wave-tone-${i}`}>
                        <div className="ops-3d-bars">
                          <div className="ops-3d-col" title={`${w.name} 订单数：${w.orders} 单`}>
                            <b className="ops-3d-num">{w.orders}</b>
                            <div className="ops-3d-track">
                              <div className="ops-3d-prism primary" style={{ height: `${orderPct}%` }}>
                                <span className="ops-3d-top" />
                                <span className="ops-3d-side" />
                                <span className="ops-3d-front" />
                              </div>
                            </div>
                            <small>订单</small>
                          </div>
                          <div className="ops-3d-col" title={`${w.name} 预计架次：${w.sorties} 架次`}>
                            <b className="ops-3d-num sec">{w.sorties}</b>
                            <div className="ops-3d-track">
                              <div className="ops-3d-prism secondary" style={{ height: `${sortiePct}%` }}>
                                <span className="ops-3d-top" />
                                <span className="ops-3d-side" />
                                <span className="ops-3d-front" />
                              </div>
                            </div>
                            <small>架次</small>
                          </div>
                        </div>
                        <div className="ops-3d-meta">
                          <strong>{w.name}</strong>
                          <span className={`badge ${w.statusCls}`}>{w.statusText}</span>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          </section>
          <div className="dv-judge-col">
            <section className="dv-box ops-pane">
              <BoxTitle tools={transfer}>时效承诺</BoxTitle>
              <div className="ops-tools">
                <select
                  aria-label="承诺时间模板"
                  disabled={busy || s.sent || s.enabled}
                  value={s.hour}
                  onChange={(e) => update({ hour: +e.target.value, written: false })}
                >
                  {Array.from({ length: 25 }, (_, i) => (
                    <option key={i} value={i}>
                      当日 {i === 24 ? '23:59' : i + ' 点'}前送达
                    </option>
                  ))}
                </select>
                超时阈值
                <input
                  aria-label="超时阈值"
                  type="number"
                  min="0"
                  max="1440"
                  disabled={busy || s.enabled}
                  value={s.threshold}
                  onChange={(e) => update({ threshold: Math.max(0, Math.min(1440, Math.floor(+e.target.value))) })}
                />{' '}
                分钟
                <button
                  className="dv-glow-btn ok"
                  disabled={!s.generated || s.sent || s.written || busy}
                  onClick={() => send('write')}
                >
                  写入
                </button>
                <button
                  className="dv-glow-btn"
                  disabled={!s.written || s.enabled || busy}
                  onClick={() => send('late')}
                >
                  启用
                </button>
              </div>
              <aside className={s.enabled ? 'alarm' : ''}>
                <b>
                  {s.enabled
                    ? '超时告警 · ' +
                      first.id +
                      ' ' +
                      first.dest +
                      ' · 超时 ' +
                      (s.threshold + 5) +
                      ' 分钟 · 分拣延误'
                    : '超时告警 · 暂无告警'}
                </b>
                <button
                  className="dv-glow-btn ghost"
                  disabled={busy}
                  onClick={() => document.querySelector<HTMLButtonElement>('.role-tab[data-role="C"]')?.click()}
                >
                  查看调度看板
                </button>
              </aside>

              <div className="ops-scroll promise-table">
                <table className="wb-table wb-table-compact">
                  <thead>
                    <tr>
                      {['订单编号', '农产品', '收件地区', '承诺送达', '实际送达', '超时状态', '操作'].map((v) => (
                        <th key={v}>{v}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {s.written &&
                      orders.map((o) => (
                        <tr key={o.id}>
                          <td>{o.id}</td>
                          <td>{o.crop}</td>
                          <td>{o.dest}{o.extra.priorityBatch && <small> · {o.extra.cargoName}{o.extra.operationRadiusKm ? ' · 半径 10 km' : ''}{o.extra.purposeBlocked ? ' · 用途拦截' : ''}</small>}</td>
                          <td>{stamp(o.promise_time)}</td>
                          <td>{actual(o)}</td>
                          <td className={late(o.id) ? 'red' : s.enabled ? 'green' : ''}>
                            {late(o.id) ? '超时' : s.enabled ? '准时' : '待监控'}
                          </td>
                          <td>
                            <button
                              className="ops-detail"
                              onClick={() =>
                                showAlert(
                                  [
                                    o.plot,
                                    waves[o.wave],
                                    o.kg + ' kg',
                                    '承诺 ' + stamp(o.promise_time),
                                    '演示送达 ' + actual(o),
                                    ...flights.filter((f) => f.ids.includes(o.id)).map((f) => f.id),
                                  ].join('\n'),
                                  { title: o.id },
                                )
                              }
                            >
                              详情
                            </button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
                {!s.written && <Empty>生成全部波次后，写入承诺送达时间</Empty>}
              </div>

              <small className="ops-foot">实际送达时间为模拟数据，告警记录可在「经营日报与审计」查看。</small>
            </section>
            <div className="ops-charts">
              <section className="dv-box ops-pane">
                <BoxTitle tools={<span className="dv-box-meta">按订单序号累计</span>}>时效趋势</BoxTitle>
                {s.enabled ? (
                  <HoloWaveChart
                    labels={orders.map((_, i) => String(i + 1))}
                    unit="%"
                    series={[
                      { name: '承诺达成率', color: '#39f6c1', values: lateRates.map((r) => +(100 - r).toFixed(1)) },
                      { name: '超时率', color: '#ff778b', values: lateRates },
                    ]}
                  />
                ) : (
                  <Empty>启用监控后显示时效趋势</Empty>
                )}
              </section>
              <section className="dv-box ops-pane ops-ring">
                <BoxTitle>告警分布</BoxTitle>
                <HoloRingGauges
                  items={[
                    {
                      label: urgent ? '分拣延误 · 100%' : '暂无告警',
                      pct: urgent ? 100 : 0,
                      valueText: urgent + ' 单',
                      color: urgent ? '#ff6588' : '#39eaff',
                      color2: urgent ? '#ed9631' : '#298cca',
                    },
                  ]}
                />
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function OpsQueue({ dispatch = false }: { dispatch?: boolean }) {
  const [data, set] = useState<{ batch: Batch | null; alarm?: string; draft?: string }>();
  const permitted = useTwinSelector(s => s.authUser?.isSuper || s.authUser?.permissions?.includes(dispatch ? 'C' : 'B'));
  useEffect(() => {
    if (!permitted) return;
    let alive = true;
    async function load() {
      try {
        const res = await fetch('/api/operations', { cache: 'no-store' });
        if (res.ok) {
          const v = await res.json();
          if (alive) set(v);
        }
      } catch {}
    }
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [permitted]);
  if (!permitted || !data) return null;
  const { batch, alarm } = data;
  if (!dispatch && data.draft) return <span title={data.draft}>{data.draft}</span>;
  if (!batch && !alarm) return null;
  return (
    <div className="ops-queue">
      {alarm && <div className="red">{alarm}</div>}
      {batch && (
        <details>
          <summary>
            运营交接 · {batch.orders.length} 单 / {batch.flights.length} 架次 / 3 波次 / {batch.orders.length} 承诺
          </summary>
          {waves.map((v, i) => (
            <details key={v}>
              <summary>
                {v}　{batch.orders.filter((o) => o.wave === i).length} 单
              </summary>
              {batch.orders
                .filter((o) => o.wave === i)
                .map((o) => (
                  <p key={o.id}>
                    {o.id} · {o.dest} · {o.kg} kg　承诺 {stamp(o.promise_time)}
                    <br />
                    {batch.flights
                      .filter((f) => f.ids.includes(o.id))
                      .map((f) => f.id + ' ' + f.kg + 'kg')
                      .join(' / ')}
                  </p>
                ))}
            </details>
          ))}
        </details>
      )}
    </div>
  );
}
