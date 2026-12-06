import React from 'react';
import type { AnalyticsComparePoint, DFunnelItem, DHourlyItem, DroneEconomicsItem } from '../../types/twin';

export const fmt = (n: number | null | undefined, d = 0): string =>
  Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });

export function DonutSvg({
  parts,
  size = 112,
  unit = '元',
}: {
  parts: Array<{ value: number; color: string }>;
  size?: number;
  unit?: string;
}) {
  const total = parts.reduce((s, p) => s + Number(p.value || 0), 0);
  const r = size / 2 - 10;
  const cx = size / 2;
  const cy = size / 2;
  let acc = 0;
  const segs = parts
    .filter((p) => p.value > 0)
    .map((p, idx) => {
      const a0 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
      acc += p.value;
      const a1 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const x0 = cx + r * Math.cos(a0);
      const y0 = cy + r * Math.sin(a0);
      const x1 = cx + r * Math.cos(a1);
      const y1 = cy + r * Math.sin(a1);
      return (
        <path
          key={idx}
          d={`M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`}
          stroke={p.color}
          strokeWidth="14"
          fill="none"
        />
      );
    });
  const txt = total >= 10000 ? `${(total / 10000).toFixed(1)}万` : String(Math.round(total));
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={cx} cy={cy} r={r} stroke="rgba(120,170,210,.18)" strokeWidth="14" fill="none" />
      {segs}
      <text x={cx} y={cy - 1} textAnchor="middle" fill="#eaf5ff" fontSize="15" fontWeight="700">
        {txt}
      </text>
      <text x={cx} y={cy + 14} textAnchor="middle" fill="#7f93a6" fontSize="9.5">
        {unit}
      </text>
    </svg>
  );
}

export function RadarSvg({
  items,
  size = 210,
}: {
  items: Array<{ label: string; score: number }>;
  size?: number;
}) {
  const cx = size / 2;
  const cy = size / 2;
  const maxR = size * 0.34;
  const n = items.length || 5;

  const polyPts = items
    .map((it, i) => {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const r = maxR * Math.max(0.15, Math.min(1, Number(it.score || 0) / 100));
      return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      {[0.4, 0.7, 1.0].map((k) => {
        const pts = items
          .map((_, i) => {
            const a = (i / n) * Math.PI * 2 - Math.PI / 2;
            return `${(cx + maxR * k * Math.cos(a)).toFixed(1)},${(cy + maxR * k * Math.sin(a)).toFixed(1)}`;
          })
          .join(' ');
        return <polygon key={k} points={pts} fill="none" stroke="rgba(120,170,210,0.22)" strokeWidth="1" />;
      })}
      {items.map((it, i) => {
        const a = (i / n) * Math.PI * 2 - Math.PI / 2;
        const x2 = cx + maxR * Math.cos(a);
        const y2 = cy + maxR * Math.sin(a);
        const lx = cx + (maxR + 22) * Math.cos(a);
        const ly = cy + (maxR + 18) * Math.sin(a);
        return (
          <g key={it.label}>
            <line x1={cx} y1={cy} x2={x2.toFixed(1)} y2={y2.toFixed(1)} stroke="rgba(120,170,210,0.2)" strokeWidth="1" />
            <text x={lx.toFixed(1)} y={ly.toFixed(1)} textAnchor="middle" dominantBaseline="middle" fill="#cfe6ff" fontSize="10.5">
              {it.label} {it.score}
            </text>
          </g>
        );
      })}
      <polygon points={polyPts} fill="rgba(40,215,255,0.24)" stroke="#28d7ff" strokeWidth="2" />
    </svg>
  );
}

export function BatteryCurveSvg({
  curve,
  curCycles = 80,
  maxCycles = 300,
  w = 380,
  h = 150,
}: {
  curve: Array<{ cycles: number; capPct: number }>;
  curCycles?: number;
  maxCycles?: number;
  w?: number;
  h?: number;
}) {
  if (!curve.length) return null;
  const padL = 32;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const xFor = (c: number) => padL + (Math.min(maxCycles, Math.max(0, c)) / Math.max(1, maxCycles)) * cw;
  const yFor = (cap: number) => padT + (1 - Math.max(0, Math.min(1, (cap - 60) / 45))) * ch;

  const pts = curve.map((pt) => `${xFor(pt.cycles).toFixed(1)},${yFor(pt.capPct).toFixed(1)}`).join(' ');
  const curRatio = Math.min(1, curCycles / Math.max(1, maxCycles));
  const curCap = Math.max(68, 100 - 28 * Math.pow(curRatio, 1.22));
  const cx = xFor(curCycles);
  const cy = yFor(curCap);
  const warnX = xFor(maxCycles * 0.6);

  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`}>
      <line
        x1={warnX.toFixed(1)}
        y1={padT}
        x2={warnX.toFixed(1)}
        y2={h - padB}
        stroke="rgba(255,176,32,0.55)"
        strokeDasharray="4 3"
      />
      <text x={warnX.toFixed(1)} y={padT + 9} textAnchor="middle" fill="#ffb020" fontSize="9">
        60%寿命预警线
      </text>
      <polyline fill="none" stroke="#2be08a" strokeWidth="2.4" points={pts} />
      <circle
        cx={cx.toFixed(1)}
        cy={cy.toFixed(1)}
        r="5"
        fill={curRatio > 0.6 ? '#ffb020' : '#28d7ff'}
        stroke="#fff"
        strokeWidth="1.5"
      />
      <text x={Math.min(w - 60, Math.max(padL + 36, cx)).toFixed(1)} y={(cy - 9).toFixed(1)} textAnchor="middle" fill="#eaf6ff" fontSize="9.5">
        当前 {curCycles}次 ({curCap.toFixed(1)}%)
      </text>
      <text x={padL} y={h - 6} fill="#849bb0" fontSize="9">
        0次
      </text>
      <text x={w / 2} y={h - 6} textAnchor="middle" fill="#849bb0" fontSize="9">
        {Math.round(maxCycles * 0.5)}次
      </text>
      <text x={w - padR} y={h - 6} textAnchor="end" fill="#849bb0" fontSize="9">
        {maxCycles}次
      </text>
    </svg>
  );
}

export function CompareChartSvg({
  series,
  mode = 'orders',
  w = 240,
  h = 130,
}: {
  series: AnalyticsComparePoint[];
  mode?: 'orders' | 'profit' | 'cost_vs_li' | 'profit_vs_li';
  w?: number;
  h?: number;
}) {
  if (!series.length) return <div className="muted small">暂无对比数据</div>;
  const isLiCompare = mode === 'cost_vs_li' || mode === 'profit_vs_li';
  const isCurrency = mode !== 'orders';
  const title =
    mode === 'cost_vs_li'
      ? '单期飞行成本（元）'
      : mode === 'profit_vs_li'
        ? '同单量盈利（元）'
        : mode === 'profit'
          ? '毛利（元）'
          : '订单量（单）';
  const yellowLabel = isLiCompare ? '老李' : '预测';
  const blueLabel = isLiCompare ? '平台' : '实际';
  const padL = isCurrency ? 45 : 30;
  const padR = 16;
  const padT = 12;
  const padB = 24;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const predVals = series.map((s) =>
    mode === 'cost_vs_li'
      ? (s.liCost ?? NaN)
      : mode === 'profit_vs_li'
        ? (s.liProfit ?? NaN)
        : mode === 'profit'
          ? s.predProfit
          : s.predOrders
  );
  const actVals = series.map((s) =>
    mode === 'cost_vs_li'
      ? (s.actualCost ?? NaN)
      : mode === 'profit_vs_li' || mode === 'profit'
        ? (s.actualProfit ?? NaN)
        : s.actualOrders
  );
  const values = [...predVals, ...actVals].filter(Number.isFinite);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const desiredStep = (high - low) / 3 || 1;
  const magnitude = 10 ** Math.floor(Math.log10(desiredStep));
  const step = Math.ceil(desiredStep / magnitude) * magnitude;
  const firstTick = Math.floor(low / step);
  const lastTick = Math.max(firstTick + 1, Math.ceil(high / step));
  const xAt = (i: number) => padL + (i / Math.max(1, series.length - 1)) * cw;
  const yAt = (value: number) => padT + ((lastTick - value / step) / (lastTick - firstTick)) * ch;
  const tickFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 2 });

  const formatValue = (value: number) => {
    if (!Number.isFinite(value)) return '待归期';
    return isCurrency
      ? `${value < 0 ? '−' : ''}¥${fmt(Math.abs(value), 2)}`
      : `${fmt(value, Number.isInteger(value) ? 0 : 2)} 单`;
  };

  const toPath = (vals: number[]) =>
    vals
      .map((v, i) => {
        if (!Number.isFinite(v)) return '';
        const command = Number.isFinite(vals[i - 1]) ? 'L' : 'M';
        return `${command}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`;
      })
      .join(' ');

  return (
    <>
      <div className="small">
        <b>{title}</b>
      </div>
      <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${title}${yellowLabel}与${blueLabel}趋势`}>
        {Array.from({ length: lastTick - firstTick + 1 }, (_, i) => {
          const tick = (firstTick + i) * step;
          const y = yAt(tick).toFixed(1);
          return (
            <g key={tick}>
              <line x1={padL} x2={w - padR} y1={y} y2={y} stroke={tick === 0 ? '#677f94' : '#33495c'} />
              <text x={padL - 5} y={y} dominantBaseline="middle" textAnchor="end" fill="#9cafc0" fontSize="9">
                {tickFormat.format(tick)}
              </text>
            </g>
          );
        })}
        <path fill="none" stroke="#ffb020" strokeWidth="2" strokeDasharray="4 3" d={toPath(predVals)} />
        <path fill="none" stroke="#28d7ff" strokeWidth="2.5" d={toPath(actVals)} />
        {predVals.map((v, i) =>
          Number.isFinite(v) ? (
            <circle key={`p-${i}`} cx={xAt(i).toFixed(1)} cy={yAt(v).toFixed(1)} r="3" fill="#ffb020">
              <title>{`${series[i].label} · ${yellowLabel} ${formatValue(v)}`}</title>
            </circle>
          ) : null
        )}
        {actVals.map((v, i) =>
          Number.isFinite(v) ? (
            <circle key={`a-${i}`} cx={xAt(i).toFixed(1)} cy={yAt(v).toFixed(1)} r="3" fill="#28d7ff">
              <title>{`${series[i].label} · ${blueLabel} ${formatValue(v)}`}</title>
            </circle>
          ) : null
        )}
        {series.map((s, i) => (
          <text key={s.label} x={xAt(i).toFixed(1)} y={h - 6} textAnchor="middle" fill="#849bb0" fontSize="9">
            {s.label}
          </text>
        ))}
      </svg>
      <div className="muted small">
        {series.at(-1)?.label} · <span style={{ color: '#ffb020' }}>{yellowLabel} {formatValue(predVals.at(-1) ?? NaN)}</span> ·{' '}
        <span style={{ color: '#28d7ff' }}>{blueLabel} {formatValue(actVals.at(-1) ?? NaN)}</span>
      </div>
    </>
  );
}

export function DroneScaleCompareSvg({
  drone,
  farmerPerTripCost,
  farmerTrips,
  farmerAnnualTotal,
  revenuePerTrip,
  mode = 'unit_cost',
  w = 240,
  h = 136,
}: {
  drone: DroneEconomicsItem;
  farmerPerTripCost: number;
  farmerTrips: number;
  farmerAnnualTotal: number;
  revenuePerTrip: number;
  mode?: 'unit_cost' | 'profit';
  w?: number;
  h?: number;
}) {
  const padL = 46;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const maxTrips = Math.max(400, Math.ceil(Math.max(drone.yearSorties, farmerTrips) / 100) * 100 + 100);
  const tickFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

  if (mode === 'unit_cost') {
    const minTrips = 20;
    const sampleCounts: number[] = [];
    for (let i = 0; i <= 24; i++) {
      sampleCounts.push(Math.round(minTrips + ((maxTrips - minTrips) * i) / 24));
    }
    const costAt = (n: number) => drone.annualFixed / Math.max(1, n) + drone.perTripBattery;
    const curvePts = sampleCounts.map((n) => ({ n, v: costAt(n) }));
    const yCap = Math.max(farmerPerTripCost * 1.45, costAt(Math.max(minTrips, Math.min(40, farmerTrips))) * 1.08, 1200);
    const xAt = (n: number) => padL + (Math.max(0, Math.min(maxTrips, n) - minTrips) / Math.max(1, maxTrips - minTrips)) * cw;
    const yAt = (v: number) => padT + (1 - Math.max(0, Math.min(yCap, v)) / Math.max(1, yCap)) * ch;

    const pathD = curvePts
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${xAt(pt.n).toFixed(1)},${yAt(pt.v).toFixed(1)}`)
      .join(' ');
    const areaD = `${pathD} L${xAt(maxTrips).toFixed(1)},${(padT + ch).toFixed(1)} L${xAt(minTrips).toFixed(1)},${(padT + ch).toFixed(1)} Z`;
    const farmerY = yAt(farmerPerTripCost);
    const farmerX = xAt(Math.max(minTrips, Math.min(maxTrips, farmerTrips)));
    const curCost = drone.perTripCost ?? drone.nextSortieCost;
    const curX = xAt(Math.max(minTrips, Math.min(maxTrips, drone.yearSorties || minTrips)));
    const curY = yAt(curCost);
    const at365 = costAt(365);
    const save365Pct = farmerPerTripCost > 0 ? Math.round(((farmerPerTripCost - at365) / farmerPerTripCost) * 100) : 0;

    return (
      <>
        <div className="small" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
          <b>单次成本随架次下降（元/架次）</b>
          <span style={{ color: '#6ee7ff', fontSize: 10 }}>365次降本 {save365Pct}%</span>
        </div>
        <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${drone.droneId} 单次成本规模下降曲线`}>
          <defs>
            <linearGradient id="dt-cost-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#28d7ff" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#28d7ff" stopOpacity="0.01" />
            </linearGradient>
          </defs>
          {[0, 0.33, 0.67, 1].map((ratio) => {
            const val = yCap * ratio;
            const y = yAt(val).toFixed(1);
            return (
              <g key={ratio}>
                <line x1={padL} x2={w - padR} y1={y} y2={y} stroke={ratio === 0 ? 'rgba(120,165,205,0.45)' : 'rgba(70,115,155,0.28)'} />
                <text x={padL - 5} y={y} dominantBaseline="middle" textAnchor="end" fill="#8eaac4" fontSize="8.5">
                  ¥{tickFormat.format(Math.round(val))}
                </text>
              </g>
            );
          })}
          <path fill="url(#dt-cost-area)" d={areaD} />
          <line
            x1={padL}
            x2={w - padR}
            y1={farmerY.toFixed(1)}
            y2={farmerY.toFixed(1)}
            stroke="#ffb020"
            strokeWidth="1.6"
            strokeDasharray="4 3"
          />
          <circle cx={farmerX.toFixed(1)} cy={farmerY.toFixed(1)} r="3.2" fill="#ffb020">
            <title>{`农户单机基准：${farmerTrips} 架次/年 · ¥${fmt(farmerPerTripCost, 2)}/架次`}</title>
          </circle>
          <path fill="none" stroke="#28d7ff" strokeWidth="2.3" d={pathD} />
          <circle cx={curX.toFixed(1)} cy={curY.toFixed(1)} r="4" fill="#28d7ff" stroke="#fff" strokeWidth="1.2">
            <title>{`${drone.droneId} 当前 ${drone.yearSorties} 架次 · ${drone.perTripCost != null ? `¥${fmt(drone.perTripCost, 2)}` : `下1单 ¥${fmt(drone.nextSortieCost, 2)}`}/架次`}</title>
          </circle>
          {[minTrips, Math.round(maxTrips * 0.5), maxTrips].map((n) => (
            <text key={n} x={xAt(n).toFixed(1)} y={h - 5} textAnchor="middle" fill="#849bb0" fontSize="8.5">
              {n}次
            </text>
          ))}
        </svg>
        <div className="muted small" style={{ fontSize: 10.5 }}>
          <span style={{ color: '#ffb020' }}>— 农户基准 ¥{fmt(farmerPerTripCost, 2)}</span> ·{' '}
          <span style={{ color: '#28d7ff' }}>
            ● {drone.droneId} 365次 ¥{fmt(at365, 2)}/次
          </span>
        </div>
      </>
    );
  }

  // mode === 'profit'
  const unitRev = Math.max(1, revenuePerTrip || 260);
  const profitAt = (n: number) => n * unitRev - (drone.annualFixed + n * drone.perTripBattery);
  const farmerAnnualProfit = farmerTrips * unitRev - farmerAnnualTotal;
  const pMin = Math.min(-drone.annualFixed, farmerAnnualProfit, 0);
  const pMax = Math.max(profitAt(maxTrips), 10000);
  const xAt = (n: number) => padL + (Math.max(0, Math.min(maxTrips, n)) / Math.max(1, maxTrips)) * cw;
  const yAt = (v: number) => padT + (1 - (v - pMin) / Math.max(1, pMax - pMin)) * ch;

  const zeroY = yAt(0);
  const farmerY = yAt(farmerAnnualProfit);
  const netPerSortie = unitRev - drone.perTripBattery;
  const breakevenSorties = netPerSortie > 0 ? Math.ceil(drone.annualFixed / netPerSortie) : null;
  const curX = xAt(drone.yearSorties);
  const curY = yAt(drone.yearProfit);
  const profitAreaD = `M${xAt(0).toFixed(1)},${yAt(profitAt(0)).toFixed(1)} L${xAt(maxTrips).toFixed(1)},${yAt(profitAt(maxTrips)).toFixed(1)} L${xAt(maxTrips).toFixed(1)},${zeroY.toFixed(1)} L${xAt(0).toFixed(1)},${zeroY.toFixed(1)} Z`;

  return (
    <>
      <div className="small" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
        <b>单机年毛利随架次爬坡（元/年）</b>
        <span style={{ color: '#2be08a', fontSize: 10 }}>
          {breakevenSorties != null ? `保本 ${breakevenSorties} 架次` : '单价不足'}
        </span>
      </div>
      <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${drone.droneId} 年毛利爬坡曲线`}>
        <defs>
          <linearGradient id="dt-profit-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2be08a" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#2be08a" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[pMin, 0, pMax].map((val, i) => {
          const y = yAt(val).toFixed(1);
          return (
            <g key={i}>
              <line x1={padL} x2={w - padR} y1={y} y2={y} stroke={val === 0 ? 'rgba(135,180,220,0.5)' : 'rgba(70,115,155,0.28)'} />
              <text x={padL - 5} y={y} dominantBaseline="middle" textAnchor="end" fill="#8eaac4" fontSize="8.5">
                {val < 0 ? '−' : ''}¥{tickFormat.format(Math.abs(Math.round(val)))}
              </text>
            </g>
          );
        })}
        <path fill="url(#dt-profit-area)" d={profitAreaD} />
        <line
          x1={padL}
          x2={w - padR}
          y1={farmerY.toFixed(1)}
          y2={farmerY.toFixed(1)}
          stroke="#ffb020"
          strokeWidth="1.6"
          strokeDasharray="4 3"
        />
        <line x1={xAt(0).toFixed(1)} y1={yAt(profitAt(0)).toFixed(1)} x2={xAt(maxTrips).toFixed(1)} y2={yAt(profitAt(maxTrips)).toFixed(1)} stroke="#2be08a" strokeWidth="2.3" />
        {breakevenSorties != null && breakevenSorties <= maxTrips && (
          <circle cx={xAt(breakevenSorties).toFixed(1)} cy={zeroY.toFixed(1)} r="3.2" fill="#2be08a">
            <title>{`保本点：${breakevenSorties} 架次/年（按单次收入 ¥${unitRev}）`}</title>
          </circle>
        )}
        <circle cx={curX.toFixed(1)} cy={curY.toFixed(1)} r="4" fill="#28d7ff" stroke="#fff" strokeWidth="1.2">
          <title>{`${drone.droneId} 当前实际：${drone.yearSorties} 架次 · 毛利 ¥${fmt(drone.yearProfit, 2)}`}</title>
        </circle>
        {[0, Math.round(maxTrips * 0.5), maxTrips].map((n) => (
          <text key={n} x={xAt(n).toFixed(1)} y={h - 5} textAnchor="middle" fill="#849bb0" fontSize="8.5">
            {n}次
          </text>
        ))}
      </svg>
      <div className="muted small" style={{ fontSize: 10.5 }}>
        <span style={{ color: '#ffb020' }}>
          — 农户基准 {farmerAnnualProfit < 0 ? '−' : ''}¥{fmt(Math.abs(farmerAnnualProfit), 0)}
        </span>{' '}
        ·{' '}
        <span style={{ color: '#2be08a' }}>
          ● {drone.droneId} 当前 {drone.yearSorties} 次
        </span>
      </div>
    </>
  );
}

export function SensitivitySvg({
  points,
  w = 420,
  h = 125,
}: {
  points: Array<{ demand: number; profit: number }>;
  w?: number;
  h?: number;
}) {
  if (!points.length) return null;
  const padL = 24;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const maxD = Math.max(10, ...points.map((p) => p.demand));
  const maxP = Math.max(100, ...points.map((p) => p.profit));
  const minP = Math.min(0, ...points.map((p) => p.profit));
  const pSpan = Math.max(1, maxP - minP);
  const dPts = points
    .map((p, i) => `${(padL + (i / (points.length - 1)) * cw).toFixed(1)},${(padT + (1 - p.demand / maxD) * ch).toFixed(1)}`)
    .join(' ');
  const pPts = points
    .map((p, i) => `${(padL + (i / (points.length - 1)) * cw).toFixed(1)},${(padT + (1 - (p.profit - minP) / pSpan) * ch).toFixed(1)}`)
    .join(' ');

  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`}>
      <defs>
        <linearGradient id="dt-sens-profit" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2be08a" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#2be08a" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {[0, 0.5, 1].map((r) => {
        const y = (padT + r * ch).toFixed(1);
        return <line key={r} x1={padL} x2={w - padR} y1={y} y2={y} stroke="rgba(75,120,160,0.28)" />;
      })}
      <polygon
        fill="url(#dt-sens-profit)"
        points={`${pPts} ${(w - padR).toFixed(1)},${(padT + ch).toFixed(1)} ${padL.toFixed(1)},${(padT + ch).toFixed(1)}`}
      />
      <polyline fill="none" stroke="#ffb020" strokeWidth="2.1" points={dPts} />
      <polyline fill="none" stroke="#2be08a" strokeWidth="2.3" points={pPts} />
      <text x={padL} y={10} fill="#ffb020" fontSize="8.5">● 需求量</text>
      <text x={padL + 46} y={10} fill="#2be08a" fontSize="8.5">● 预估毛利</text>
      <text x={padL} y={h - 5} fill="#849bb0" fontSize="8.5">
        0.7×低价引流
      </text>
      <text x={w / 2} y={h - 5} textAnchor="middle" fill="#2be08a" fontSize="8.5">
        1.0×基准点
      </text>
      <text x={w - padR} y={h - 5} textAnchor="end" fill="#849bb0" fontSize="8.5">
        1.35×溢价
      </text>
    </svg>
  );
}

export function FunnelSvg({ items }: { items: DFunnelItem[] }) {
  if (!items.length) return null;
  const maxVal = Math.max(1, ...items.map((x) => Number(x.count || 0)));
  const colors = ['#28d7ff', '#38bdf8', '#2be08a', '#facc15', '#a78bfa'];
  return (
    <>
      {items.map((it, idx) => {
        const pct = Math.max(6, Math.round((Number(it.count || 0) / maxVal) * 100));
        const conv =
          idx === 0 ? '100%' : `${Math.round((Number(it.count || 0) / Math.max(1, Number(items[0].count || 0))) * 100)}%`;
        return (
          <div key={it.label} className="d-funnel-row">
            <span className="d-funnel-lbl">{it.label}</span>
            <div className="d-funnel-track">
              <div
                className="d-funnel-fill"
                style={{ width: `${it.count > 0 ? pct : 0}%`, background: colors[idx % colors.length] }}
              />
            </div>
            <b className="d-funnel-val">
              {it.count} <small className="muted">({conv})</small>
            </b>
          </div>
        );
      })}
    </>
  );
}

export function HourlyChartSvg({
  hourly,
  w = 420,
  h = 132,
}: {
  hourly: DHourlyItem[];
  w?: number;
  h?: number;
}) {
  if (!hourly.length) return null;
  const maxV = Math.max(2, ...hourly.map((x) => Number(x.orders || 0)));
  const padL = 24;
  const padR = 8;
  const padT = 12;
  const padB = 20;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const step = cw / hourly.length;
  const bw = Math.max(4, step * 0.62);

  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`}>
      <line x1={padL} y1={padT + ch} x2={w - padR} y2={padT + ch} stroke="rgba(120,170,210,0.22)" />
      {hourly.map((it, i) => {
        const bh = (Number(it.orders || 0) / maxV) * ch;
        const x = padL + i * step + (step - bw) / 2;
        const y = padT + ch - bh;
        const dh = (Number(it.delivered || 0) / maxV) * ch;
        return (
          <g key={it.hour}>
            <rect
              x={x.toFixed(1)}
              y={y.toFixed(1)}
              width={bw.toFixed(1)}
              height={bh.toFixed(1)}
              rx="2"
              fill="rgba(40,215,255,0.45)"
            >
              <title>{`${it.label} 下单${it.orders} 送达${it.delivered}`}</title>
            </rect>
            {dh > 0 && (
              <rect
                x={x.toFixed(1)}
                y={(padT + ch - dh).toFixed(1)}
                width={bw.toFixed(1)}
                height={dh.toFixed(1)}
                rx="2"
                fill="#2be08a"
              />
            )}
            {i % 4 === 0 && (
              <text x={(x + bw / 2).toFixed(1)} y={h - 5} textAnchor="middle" fill="#7f93a6" fontSize="9">
                {String(it.hour).padStart(2, '0')}h
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function Trend7dSvg({
  days,
  w = 440,
  h = 152,
}: {
  days: Array<{ label: string; orders: number; delivered: number; settled: number }>;
  w?: number;
  h?: number;
}) {
  if (!days.length) return null;
  const padL = 28;
  const padR = 12;
  const padT = 18;
  const padB = 24;
  const cw = w - padL - padR;
  const ch = h - padT - padB;
  const maxV = Math.max(2, ...days.flatMap((d) => [d.orders || 0, d.delivered || 0, d.settled || 0]));
  const xFor = (i: number) => padL + (i / Math.max(1, days.length - 1)) * cw;
  const yFor = (v: number) => padT + (1 - Number(v || 0) / maxV) * ch;

  const series: Array<['orders' | 'delivered' | 'settled', string]> = [
    ['orders', '#28d7ff'],
    ['delivered', '#2be08a'],
    ['settled', '#ffb020'],
  ];

  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`}>
      <line x1={padL} y1={padT + ch} x2={w - padR} y2={padT + ch} stroke="rgba(120,170,210,0.22)" />
      {series.map(([key, color]) => {
        const pts = days.map((d, i) => `${xFor(i).toFixed(1)},${yFor(d[key]).toFixed(1)}`).join(' ');
        return (
          <g key={key}>
            <polyline fill="none" stroke={color} strokeWidth="2" points={pts} />
            {days.map((d, i) => (
              <circle key={i} cx={xFor(i).toFixed(1)} cy={yFor(d[key]).toFixed(1)} r="2.8" fill={color} />
            ))}
          </g>
        );
      })}
      {days.map((d, i) => (
        <text key={d.label} x={xFor(i).toFixed(1)} y={h - 6} textAnchor="middle" fill="#849bb0" fontSize="9">
          {d.label}
        </text>
      ))}
    </svg>
  );
}
