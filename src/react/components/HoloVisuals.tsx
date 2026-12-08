import React, { useEffect, useMemo, useRef, useState } from 'react';

/* ============================================================================
 * 1. LiveClock — 实时跳动数字时钟（大屏顶栏用）
 * ========================================================================== */
export function HoloLiveClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return (
    <div className="dv-clock" aria-label="系统实时时钟">
      <span className="dv-clock-date">{dateStr}</span>
      <b className="dv-clock-time">{timeStr}</b>
    </div>
  );
}

/* ============================================================================
 * 2. DigitalFlipCounter — 翻牌式发光数字计数器（平滑滚动递增动效）
 * ========================================================================== */
export function DigitalFlipCounter({
  label,
  value,
  prefix = '',
  unit = '',
  decimals = 0,
  minDigits = 4,
  tone = 'cyan',
  sub,
}: {
  label: string;
  value: number;
  prefix?: string;
  unit?: string;
  decimals?: number;
  minDigits?: number;
  tone?: 'cyan' | 'green' | 'amber' | 'violet' | 'bad';
  sub?: string;
}) {
  const [display, setDisplay] = useState(0);
  const prevRef = useRef(0);

  useEffect(() => {
    const target = Number.isFinite(value) ? value : 0;
    const from = prevRef.current;
    const start = performance.now();
    const duration = 850;
    let raf = 0;

    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const cur = from + (target - from) * eased;
      setDisplay(cur);
      if (p < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        prevRef.current = target;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  const isNeg = display < -0.0001;
  const absVal = Math.abs(display);
  const fixedStr = decimals > 0 ? absVal.toFixed(decimals) : String(Math.round(absVal));
  const [intPart, decPart] = fixedStr.split('.');
  const paddedInt = intPart.padStart(minDigits, '0');
  const chars = (decPart ? `${paddedInt}.${decPart}` : paddedInt).split('');

  return (
    <div className={`dv-flip-card tone-${tone}`}>
      <div className="dv-flip-head">
        <span className="dv-flip-dot" />
        <span className="dv-flip-lbl">{label}</span>
      </div>
      <div className="dv-flip-row">
        {isNeg && <span className="dv-flip-sign">−</span>}
        {prefix && <span className="dv-flip-prefix">{prefix}</span>}
        <div className="dv-flip-digits">
          {chars.map((ch, idx) =>
            ch === '.' ? (
              <span key={`dot-${idx}`} className="dv-flip-sep">.</span>
            ) : (
              <span key={idx} className="dv-flip-tile">
                {ch}
              </span>
            )
          )}
        </div>
        {unit && <span className="dv-flip-unit">{unit}</span>}
      </div>
      {sub && <div className="dv-flip-sub">{sub}</div>}
    </div>
  );
}

/* ============================================================================
 * 3. HoloWaveChart — 自适应容器满铺的多层渐变发光波浪面积图 + 激光扫描竖线
 * ========================================================================== */
export interface WaveSeries {
  name: string;
  color: string;
  colorEnd?: string;
  values: number[];
}

export function HoloWaveChart({
  labels,
  series,
  unit = '',
}: {
  labels: string[];
  series: WaveSeries[];
  height?: number;
  unit?: string;
}) {
  const uid = useMemo(() => `hw-${Math.random().toString(36).slice(2, 8)}`, []);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 280, h: 168 });

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const nw = Math.max(200, Math.round(r.width));
      const nh = Math.max(120, Math.round(r.height));
      setBox((prev) => (Math.abs(prev.w - nw) > 2 || Math.abs(prev.h - nh) > 2 ? { w: nw, h: nh } : prev));
    };
    measure();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  const { w, h } = box;
  const padL = 34;
  const padR = 14;
  const padT = 14;
  const padB = 22;
  const cw = Math.max(60, w - padL - padR);
  const ch = Math.max(40, h - padT - padB);

  const allVals = series.flatMap((s) => s.values);
  const maxVal = Math.max(10, ...allVals) * 1.12;
  const sortedVals = [...allVals].filter((v) => v > 0).sort((a, b) => a - b);
  const medianVal = sortedVals.length ? sortedVals[Math.floor(sortedVals.length / 2)] : maxVal;
  const usePower = medianVal > 0 && maxVal / medianVal > 4.5;

  const count = Math.max(2, labels.length);
  const xFor = (i: number) => padL + (i / Math.max(1, count - 1)) * cw;
  const norm = (v: number) => {
    const ratio = Math.max(0, Math.min(1, v / maxVal));
    return usePower ? Math.pow(ratio, 0.58) : ratio;
  };
  const yFor = (v: number) => padT + (1 - norm(v)) * ch;

  function smoothPath(vals: number[]): string {
    if (!vals.length) return '';
    const pts = vals.map((v, i) => ({ x: xFor(i), y: yFor(v) }));
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const cx = ((p0.x + p1.x) / 2).toFixed(1);
      d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }

  return (
    <div className="dv-chart-wrap">
      <div className="dv-wave-legend">
        {series.map((s) => (
          <span key={s.name} className="dv-wave-leg-item">
            <i style={{ background: s.color, boxShadow: `0 0 8px ${s.color}` }} />
            {s.name}
          </span>
        ))}
        {unit && <span className="dv-wave-unit">{unit}</span>}
      </div>
      <div ref={boxRef} className="dv-chart-stage">
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="dv-wave-svg">
          <defs>
            {series.map((s, idx) => (
              <linearGradient key={idx} id={`${uid}-g-${idx}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity="0.5" />
                <stop offset="65%" stopColor={s.colorEnd || s.color} stopOpacity="0.14" />
                <stop offset="100%" stopColor={s.colorEnd || s.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
            <linearGradient id={`${uid}-scan`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#00e5ff" stopOpacity="0" />
              <stop offset="50%" stopColor="#00e5ff" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#00e5ff" stopOpacity="0" />
            </linearGradient>
            <filter id={`${uid}-glow`} x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="2.4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Horizontal dashed cyber grid */}
          {[0, 0.33, 0.66, 1].map((t, idx) => {
            const y = padT + t * ch;
            const rawRatio = 1 - t;
            const v = Math.round((usePower ? Math.pow(rawRatio, 1 / 0.58) : rawRatio) * maxVal);
            return (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={y.toFixed(1)}
                  x2={w - padR}
                  y2={y.toFixed(1)}
                  stroke="rgba(56, 189, 248, 0.14)"
                  strokeDasharray="3 3"
                />
                <text x={padL - 5} y={(y + 3).toFixed(1)} textAnchor="end" fill="#6ea6d8" fontSize="9.5">
                  {v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v}
                </text>
              </g>
            );
          })}

          {/* Multi-hue glowing waves */}
          {series.map((s, idx) => {
            const line = smoothPath(s.values);
            if (!line) return null;
            const area = `${line} L ${xFor(s.values.length - 1).toFixed(1)} ${(h - padB).toFixed(1)} L ${xFor(0).toFixed(1)} ${(h - padB).toFixed(1)} Z`;
            return (
              <g key={s.name}>
                <path d={area} fill={`url(#${uid}-g-${idx})`} />
                <path
                  d={line}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2.3"
                  filter={`url(#${uid}-glow)`}
                  className="dv-wave-line"
                />
                {s.values.map((v, i) => (
                  <circle
                    key={i}
                    cx={xFor(i).toFixed(1)}
                    cy={yFor(v).toFixed(1)}
                    r="2.8"
                    fill="#ffffff"
                    stroke={s.color}
                    strokeWidth="1.6"
                  />
                ))}
              </g>
            );
          })}

          {/* Animated sweeping vertical laser scan beam matched to exact cw */}
          <g>
            <animateTransform
              attributeName="transform"
              type="translate"
              from="0 0"
              to={`${Math.max(20, cw - 16).toFixed(1)} 0`}
              dur="4.8s"
              repeatCount="indefinite"
            />
            <rect x={padL} y={padT} width="16" height={ch} fill={`url(#${uid}-scan)`} opacity="0.34" />
            <line x1={padL + 8} y1={padT} x2={padL + 8} y2={h - padB} stroke="#7ef9ff" strokeWidth="1.2" opacity="0.85" />
          </g>

          {/* X-axis labels */}
          {labels.map((lbl, i) => {
            const step = labels.length > 6 ? Math.ceil(labels.length / 6) : 1;
            if (i % step !== 0 && i !== labels.length - 1) return null;
            const anchor = i === 0 ? 'start' : i === labels.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={`${lbl}-${i}`}
                x={xFor(i).toFixed(1)}
                y={h - 6}
                textAnchor={anchor}
                fill="#80bce8"
                fontSize="9.5"
              >
                {lbl}
              </text>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

/* ============================================================================
 * 4. HoloRingGauges — 四联霓虹发光旋转圆环仪表盘
 * ========================================================================== */
export interface RingGaugeItem {
  label: string;
  pct: number;
  valueText?: string;
  color: string;
  color2: string;
}

export function HoloRingGauges({ items }: { items: RingGaugeItem[] }) {
  const uid = useMemo(() => `hr-${Math.random().toString(36).slice(2, 8)}`, []);
  return (
    <div className="dv-rings-grid">
      {items.map((it, idx) => {
        const pct = Math.max(0, Math.min(100, Number(it.pct) || 0));
        const r = 27;
        const c = 2 * Math.PI * r;
        const dash = (pct / 100) * c;
        return (
          <div key={it.label} className="dv-ring-item">
            <svg width="74" height="74" viewBox="0 0 74 74" className="dv-ring-svg">
              <defs>
                <linearGradient id={`${uid}-rg-${idx}`} x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor={it.color} />
                  <stop offset="100%" stopColor={it.color2} />
                </linearGradient>
              </defs>
              {/* Outer slow-rotating dashed orbit */}
              <circle
                cx="37"
                cy="37"
                r="34"
                fill="none"
                stroke={it.color}
                strokeOpacity="0.32"
                strokeWidth="1"
                strokeDasharray="4 4"
                className={idx % 2 === 0 ? 'dv-spin-cw' : 'dv-spin-ccw'}
              />
              {/* Background track */}
              <circle cx="37" cy="37" r={r} fill="none" stroke="rgba(56, 189, 248, 0.14)" strokeWidth="5.5" />
              {/* Glowing arc */}
              <circle
                cx="37"
                cy="37"
                r={r}
                fill="none"
                stroke={`url(#${uid}-rg-${idx})`}
                strokeWidth="5.5"
                strokeLinecap="round"
                strokeDasharray={`${dash.toFixed(1)} ${c.toFixed(1)}`}
                transform="rotate(-90 37 37)"
                style={{ filter: `drop-shadow(0 0 5px ${it.color})`, transition: 'stroke-dasharray 0.7s ease' }}
              />
              <text x="37" y="38" textAnchor="middle" dominantBaseline="middle" fill="#ffffff" fontSize="12.5" fontWeight="700">
                {it.valueText || `${Math.round(pct)}%`}
              </text>
            </svg>
            <span className="dv-ring-lbl">{it.label}</span>
          </div>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 5. HoloVerticalBars — 多彩渐变发光柱状图（带顶部荧光帽与呼吸光）
 * ========================================================================== */
export interface VerticalBarItem {
  label: string;
  value: number;
  subValue?: number;
  unit?: string;
}

const BAR_PALETTE = [
  ['#00e5ff', '#1d4ed8'],
  ['#a855f7', '#4338ca'],
  ['#10b981', '#047857'],
  ['#f59e0b', '#b45309'],
  ['#38bdf8', '#2563eb'],
  ['#f43f5e', '#9f1239'],
];

export function HoloVerticalBars({
  items,
  unit = '',
}: {
  items: VerticalBarItem[];
  height?: number;
  unit?: string;
}) {
  const maxV = Math.max(1, ...items.map((x) => x.value));
  const sorted = [...items].map((x) => x.value).filter((v) => v > 0).sort((a, b) => a - b);
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : maxV;
  const usePower = med > 0 && maxV / med > 4;

  return (
    <div className="dv-vbars">
      {items.map((it, idx) => {
        const [c1, c2] = BAR_PALETTE[idx % BAR_PALETTE.length];
        const ratio = Math.max(0, Math.min(1, it.value / maxV));
        const pct = Math.max(16, Math.round((usePower ? Math.pow(ratio, 0.56) : ratio) * 100));
        return (
          <div key={`${it.label}-${idx}`} className="dv-vbar-col" title={`${it.label}: ${it.value}${unit}`}>
            <span className="dv-vbar-val" style={{ color: c1 }}>
              {it.value >= 1000 ? `${(it.value / 1000).toFixed(1)}k` : it.value}
            </span>
            <div className="dv-vbar-track">
              <div
                className="dv-vbar-fill"
                style={{
                  height: `${pct}%`,
                  background: `linear-gradient(180deg, ${c1} 0%, ${c2} 100%)`,
                  boxShadow: `0 0 12px ${c1}55`,
                  animationDelay: `${idx * 0.08}s`,
                }}
              >
                <span className="dv-vbar-cap" style={{ background: '#ffffff', boxShadow: `0 0 8px ${c1}` }} />
              </div>
            </div>
            <span className="dv-vbar-lbl">{it.label.length > 4 ? it.label.slice(0, 4) : it.label}</span>
          </div>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 6. HoloRankBars — 流光排行进度条（持续扫光动效 + 点击联动）
 * ========================================================================== */
export interface RankBarItem {
  id: string;
  label: string;
  value: number;
  valueText: string;
  meta?: string;
  active?: boolean;
}

export function HoloRankBars({
  items,
  onSelect,
}: {
  items: RankBarItem[];
  onSelect?: (id: string) => void;
}) {
  const maxV = Math.max(1, ...items.map((x) => x.value));
  return (
    <div className="dv-rank-list">
      {items.map((it, idx) => {
        const pct = Math.max(6, Math.round((it.value / maxV) * 100));
        const [c1, c2] = BAR_PALETTE[idx % BAR_PALETTE.length];
        return (
          <button
            key={it.id}
            type="button"
            className={`dv-rank-row ${it.active ? 'on' : ''}`}
            onClick={() => onSelect?.(it.id)}
          >
            <span className="dv-rank-idx">0{idx + 1}</span>
            <div className="dv-rank-body">
              <div className="dv-rank-top">
                <span className="dv-rank-name">{it.label}</span>
                <b className="dv-rank-val" style={{ color: c1 }}>
                  {it.valueText}
                </b>
              </div>
              <div className="dv-rank-track">
                <div
                  className="dv-rank-fill"
                  style={{
                    width: `${pct}%`,
                    background: `linear-gradient(90deg, ${c2} 0%, ${c1} 100%)`,
                    boxShadow: `0 0 10px ${c1}66`,
                  }}
                />
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 7. HoloScanRadar — 60fps 航电级激光余晖扫描五维雷达（节点扫过脉冲 + 平滑变形 + 刻度表圈）
 * ========================================================================== */
export function HoloScanRadar({
  items,
}: {
  items: Array<{ label: string; score: number }>;
  size?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetItemsRef = useRef(items);
  targetItemsRef.current = items;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let rafResize = 0;
    let w = 260;
    let h = 210;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(180, Math.round(rect.width || 260));
      h = Math.max(148, Math.round(rect.height || 210));
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafResize);
      rafResize = requestAnimationFrame(resize);
    });
    ro.observe(canvas);

    // Smooth interpolated scores & laser-hit ping intensity per axis
    const curScores: number[] = targetItemsRef.current.map((x) => x.score);
    const pingTimers: number[] = targetItemsRef.current.map(() => -1);
    const startTs = performance.now();
    let prevSweep = -Math.PI / 2;

    const normAngle = (a: number) => {
      const twoPi = Math.PI * 2;
      return ((a % twoPi) + twoPi) % twoPi;
    };

    const draw = (now: number) => {
      const t = (now - startTs) / 1000;
      const src = targetItemsRef.current;
      const n = src.length;
      if (!n) {
        raf = requestAnimationFrame(draw);
        return;
      }

      while (curScores.length < n) curScores.push(src[curScores.length]?.score ?? 80);
      while (pingTimers.length < n) pingTimers.push(-1);

      // Smooth morph toward target drone scores
      for (let i = 0; i < n; i++) {
        curScores[i] += (src[i].score - curScores[i]) * 0.12;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2;
      const cy = h / 2 + 2;
      const maxR = Math.max(38, Math.min((w - 148) / 2, (h - 52) / 2));
      const bezelR = maxR + 10;

      // Subtle deep radar core radial glow
      const bgGlow = ctx.createRadialGradient(cx, cy, 4, cx, cy, bezelR + 14);
      bgGlow.addColorStop(0, 'rgba(0, 229, 255, 0.16)');
      bgGlow.addColorStop(0.65, 'rgba(14, 78, 168, 0.09)');
      bgGlow.addColorStop(1, 'rgba(2, 10, 26, 0)');
      ctx.fillStyle = bgGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, bezelR + 14, 0, Math.PI * 2);
      ctx.fill();

      // 1. Outer Aerospace Compass Bezel (60 precision ticks + 4 rotating HUD arc brackets)
      ctx.save();
      for (let i = 0; i < 60; i++) {
        const a = (i / 60) * Math.PI * 2;
        const major = i % 5 === 0;
        const r1 = bezelR - (major ? 4.5 : 2.2);
        const r2 = bezelR;
        ctx.strokeStyle = major ? 'rgba(0, 229, 255, 0.65)' : 'rgba(56, 189, 248, 0.24)';
        ctx.lineWidth = major ? 1.2 : 0.75;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }

      // 4 slowly rotating glowing outer HUD arc brackets
      const arcSpin = t * 0.35;
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.78)';
      ctx.lineWidth = 1.8;
      ctx.shadowColor = '#00e5ff';
      ctx.shadowBlur = 6;
      for (let k = 0; k < 4; k++) {
        const a0 = arcSpin + (k * Math.PI) / 2;
        ctx.beginPath();
        ctx.arc(cx, cy, bezelR + 4, a0, a0 + 0.42);
        ctx.stroke();
      }
      ctx.shadowBlur = 0;

      // Counter-rotating dashed inner tracking orbit
      ctx.strokeStyle = 'rgba(168, 85, 247, 0.36)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.arc(cx, cy, maxR + 3, -t * 0.45, -t * 0.45 + Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // 2. Concentric Tactical Circular + Pentagonal Range Rings
      [0.33, 0.66, 1.0].forEach((k, idx) => {
        ctx.beginPath();
        ctx.arc(cx, cy, maxR * k, 0, Math.PI * 2);
        ctx.strokeStyle = idx === 2 ? 'rgba(0, 229, 255, 0.32)' : 'rgba(56, 189, 248, 0.16)';
        ctx.lineWidth = idx === 2 ? 1.1 : 0.8;
        if (idx < 2) ctx.setLineDash([2, 3]);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.beginPath();
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2 - Math.PI / 2;
          const px = cx + maxR * k * Math.cos(a);
          const py = cy + maxR * k * Math.sin(a);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.2)';
        ctx.lineWidth = 0.85;
        ctx.stroke();
      });

      // Radial axes
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 - Math.PI / 2;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.24)';
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + maxR * Math.cos(a), cy + maxR * Math.sin(a));
        ctx.stroke();
      }

      // 3. Smooth 78° Phosphor-Trail Conic Laser Sweep Beam (60fps)
      const sweepAngle = normAngle(t * 1.45 - Math.PI / 2);
      const prevNorm = normAngle(prevSweep);
      prevSweep = sweepAngle;

      // Detect laser crossing each vertex axis -> trigger sonar ping!
      for (let i = 0; i < n; i++) {
        const axisA = normAngle((i / n) * Math.PI * 2 - Math.PI / 2);
        const crossed =
          prevNorm <= sweepAngle
            ? axisA >= prevNorm && axisA <= sweepAngle
            : axisA >= prevNorm || axisA <= sweepAngle;
        if (crossed) {
          pingTimers[i] = now;
        }
      }

      const trailSpan = 1.32; // ~76 degrees phosphor fade
      const slices = 26;
      for (let s = 0; s < slices; s++) {
        const frac = s / slices; // 0 = faint tail, 1 = blazing laser edge
        const a1 = sweepAngle - trailSpan * (1 - frac);
        const a2 = sweepAngle - trailSpan * (1 - (s + 1) / slices);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, maxR + 1, a1, a2);
        ctx.closePath();
        const alpha = Math.pow(frac, 2.1) * 0.36;
        ctx.fillStyle = `rgba(0, 255, 212, ${alpha.toFixed(3)})`;
        ctx.fill();
      }

      // Razor-sharp leading laser ray
      ctx.save();
      ctx.strokeStyle = '#b6fff3';
      ctx.lineWidth = 2;
      ctx.shadowColor = '#00ffc8';
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + (maxR + 2) * Math.cos(sweepAngle), cy + (maxR + 2) * Math.sin(sweepAngle));
      ctx.stroke();
      ctx.restore();

      // 4. Dual-Layer Glowing Data Polygon (Smooth Morph + Harmonic Echo Core)
      const vertices = src.map((it, i) => {
        const a = (i / n) * Math.PI * 2 - Math.PI / 2;
        const ratio = Math.max(0.14, Math.min(1, curScores[i] / 100));
        return {
          a,
          x: cx + maxR * ratio * Math.cos(a),
          y: cy + maxR * ratio * Math.sin(a),
          ix: cx + maxR * ratio * 0.68 * Math.cos(a),
          iy: cy + maxR * ratio * 0.68 * Math.sin(a),
          score: Math.round(curScores[i]),
          label: it.label,
        };
      });

      // Outer filled polygon
      ctx.save();
      ctx.beginPath();
      vertices.forEach((v, idx) => (idx === 0 ? ctx.moveTo(v.x, v.y) : ctx.lineTo(v.x, v.y)));
      ctx.closePath();
      const polyGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, maxR);
      polyGrad.addColorStop(0, 'rgba(0, 255, 210, 0.38)');
      polyGrad.addColorStop(0.65, 'rgba(0, 229, 255, 0.22)');
      polyGrad.addColorStop(1, 'rgba(139, 92, 246, 0.28)');
      ctx.fillStyle = polyGrad;
      ctx.fill();
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 2;
      ctx.shadowColor = '#00e5ff';
      ctx.shadowBlur = 10;
      ctx.stroke();
      ctx.restore();

      // Inner harmonic echo mesh
      ctx.save();
      ctx.beginPath();
      vertices.forEach((v, idx) => (idx === 0 ? ctx.moveTo(v.ix, v.iy) : ctx.lineTo(v.ix, v.iy)));
      ctx.closePath();
      ctx.strokeStyle = 'rgba(125, 249, 255, 0.36)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.stroke();
      ctx.restore();

      // 5. Center Composite Health Core Readout
      const avgScore = Math.round(curScores.slice(0, n).reduce((a, b) => a + b, 0) / n);
      ctx.save();
      ctx.fillStyle = 'rgba(3, 16, 38, 0.86)';
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.65)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 11px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(avgScore), cx, cy + 0.5);
      ctx.restore();

      // 6. Vertices with Live Sonar Ping Ripples + Illuminated Telemetry Labels
      vertices.forEach((v, i) => {
        const pingAge = pingTimers[i] > 0 ? (now - pingTimers[i]) / 1000 : 99;
        const pingGlow = pingAge < 0.85 ? 1 - pingAge / 0.85 : 0;
        const col = v.score >= 85 ? '#34d399' : v.score >= 70 ? '#fbbf24' : '#fb7185';

        // Expanding sonar ring when laser sweeps past this node
        if (pingGlow > 0.02) {
          ctx.save();
          ctx.strokeStyle = `rgba(95, 255, 224, ${(pingGlow * 0.92).toFixed(2)})`;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(v.x, v.y, 4 + (1 - pingGlow) * 16, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        // Glowing vertex dot
        ctx.save();
        ctx.fillStyle = pingGlow > 0.35 ? '#ffffff' : col;
        ctx.shadowColor = pingGlow > 0.35 ? '#00ffc8' : col;
        ctx.shadowBlur = 7 + pingGlow * 10;
        ctx.beginPath();
        ctx.arc(v.x, v.y, 3.2 + pingGlow * 1.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();

        // Crisp zero-clipping telemetry label with subtle pill glow on laser hit
        const cosA = Math.cos(v.a);
        const sinA = Math.sin(v.a);
        const labelR = bezelR + 10;
        const rawX = cx + labelR * cosA;
        const rawY = cy + labelR * sinA;
        const align: CanvasTextAlign = cosA < -0.25 ? 'right' : cosA > 0.25 ? 'left' : 'center';
        const ly = Math.max(11, Math.min(h - 11, rawY));

        ctx.save();
        ctx.font = '600 10px "Segoe UI", "PingFang SC", sans-serif';
        const nameW = ctx.measureText(v.label).width;
        ctx.font = '700 10.5px ui-monospace, Consolas, monospace';
        const scoreW = ctx.measureText(String(v.score)).width;
        const gapW = 4;
        const padX = 5;
        const pw = nameW + gapW + scoreW + padX * 2;
        const rawPx = align === 'right' ? rawX - pw : align === 'left' ? rawX : rawX - pw / 2;
        const px = Math.max(2, Math.min(w - pw - 2, rawPx));

        // Subtle pill frame that brightens as the laser sweeps past
        ctx.fillStyle = pingGlow > 0.05 ? `rgba(0, 229, 255, ${(0.08 + pingGlow * 0.22).toFixed(2)})` : 'rgba(5, 22, 52, 0.62)';
        ctx.strokeStyle = pingGlow > 0.05 ? `rgba(95, 255, 224, ${(0.3 + pingGlow * 0.65).toFixed(2)})` : 'rgba(56, 189, 248, 0.24)';
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.roundRect(px, ly - 8.5, pw, 17, 4);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.font = '600 10px "Segoe UI", "PingFang SC", sans-serif';
        ctx.fillStyle = pingGlow > 0.2 ? '#ffffff' : '#cdeaff';
        ctx.fillText(v.label, px + padX, ly + 0.5);
        ctx.font = '700 10.5px ui-monospace, Consolas, monospace';
        ctx.fillStyle = col;
        ctx.fillText(String(v.score), px + padX + nameW + gapW, ly + 0.5);
        ctx.restore();
      });

      ctx.restore();
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(rafResize);
      ro.disconnect();
    };
  }, []);

  if (!items.length) return null;
  return (
    <div className="dv-radar-stage">
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
    </div>
  );
}

/* ============================================================================
 * 8. HoloLiveTicker — 实时动态滚动飞报流（告警/待办/动态自动上滚）
 * ========================================================================== */
export interface TickerEntry {
  id: string;
  tag: string;
  tone: 'ok' | 'info' | 'warn' | 'bad';
  title: string;
  detail: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function HoloLiveTicker({ items, emptyText }: { items: TickerEntry[]; emptyText: string }) {
  if (!items.length) {
    return (
      <div className="dv-ticker-empty">
        <span className="dv-pulse-orb ok" />
        <span>{emptyText}</span>
      </div>
    );
  }
  const shouldScroll = items.length >= 4;
  const list = shouldScroll ? [...items, ...items] : items;
  return (
    <div className={`dv-ticker-viewport ${shouldScroll ? 'scrolling' : ''}`}>
      <div className="dv-ticker-track">
        {list.map((it, idx) => (
          <div key={`${it.id}-${idx}`} className={`dv-ticker-row tone-${it.tone}`}>
            <span className={`dv-ticker-badge tone-${it.tone}`}>{it.tag}</span>
            <div className="dv-ticker-body">
              <b>{it.title}</b>
              {it.detail && <span>{it.detail}</span>}
            </div>
            {it.actionLabel && it.onAction && (
              <button type="button" className="dv-ticker-btn" onClick={it.onAction}>
                {it.actionLabel}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
 * 9. HoloDroneCanvas — A岗中央主视觉：60fps 全息线框 3D 农用无人机 + 激光扫描环
 * ========================================================================== */
export interface HoloDronePart {
  label: string;
  score: number;
}

export function HoloDroneCanvas({
  droneId,
  model,
  pilotName,
  healthScore,
  batteryCycles,
  parts,
}: {
  droneId: string;
  model: string;
  pilotName?: string;
  healthScore: number;
  batteryCycles: number;
  parts: HoloDronePart[];
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const partsRef = useRef(parts);
  partsRef.current = parts;

  const modelKindOf = (m: string): 'hex' | 'coax' | 'quad' => {
    const s = (m || '').toLowerCase();
    if (s.includes('flycart') || s.includes('fc30')) return 'coax';
    if (s.includes('p150') || s.includes('xag')) return 'quad';
    return 'hex';
  };

  const activeModelRef = useRef<'hex' | 'coax' | 'quad'>(modelKindOf(model));
  const prevDroneIdRef = useRef(droneId);
  const [lockFlashKey, setLockFlashKey] = useState(0);

  interface SwitchBurst {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    hue: string;
    size: number;
  }

  const switchRef = useRef<{
    active: boolean;
    startMs: number;
    fromKind: 'hex' | 'coax' | 'quad';
    toKind: 'hex' | 'coax' | 'quad';
    bursts: SwitchBurst[];
  }>({
    active: false,
    startMs: 0,
    fromKind: modelKindOf(model),
    toKind: modelKindOf(model),
    bursts: [],
  });

  useEffect(() => {
    const nextKind = modelKindOf(model);
    if (prevDroneIdRef.current !== droneId) {
      const bursts: SwitchBurst[] = Array.from({ length: 42 }, () => {
        const a = Math.random() * Math.PI * 2;
        const spd = 0.6 + Math.random() * 1.9;
        return {
          x: (Math.random() - 0.5) * 0.9,
          y: (Math.random() - 0.5) * 0.5,
          z: (Math.random() - 0.5) * 0.9,
          vx: Math.cos(a) * spd,
          vy: (Math.random() - 0.25) * 1.4,
          vz: Math.sin(a) * spd,
          hue: Math.random() > 0.45 ? '#00e5ff' : Math.random() > 0.5 ? '#5fffe0' : '#a855f7',
          size: 1.4 + Math.random() * 2.2,
        };
      });
      switchRef.current = {
        active: true,
        startMs: performance.now(),
        fromKind: activeModelRef.current,
        toKind: nextKind,
        bursts,
      };
      activeModelRef.current = nextKind;
      prevDroneIdRef.current = droneId;
      setLockFlashKey((k) => k + 1);
    } else {
      activeModelRef.current = nextKind;
    }
  }, [droneId, model]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let w = 480;
    let h = 300;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    let rafResize = 0;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(240, rect.width || 420);
      h = Math.max(180, rect.height || 260);
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafResize);
      rafResize = requestAnimationFrame(resize);
    });
    ro.observe(canvas);

    // Floating holographic particles
    const particles = Array.from({ length: 42 }, () => ({
      angle: Math.random() * Math.PI * 2,
      radius: 0.4 + Math.random() * 1.45,
      y: -0.9 + Math.random() * 1.8,
      speed: 0.25 + Math.random() * 0.55,
      size: 1.0 + Math.random() * 1.8,
      hue: Math.random() > 0.72 ? '#a855f7' : '#00e5ff',
    }));

    // Reusable polygonal builders
    const bodyHex = (r: number, y: number) =>
      Array.from({ length: 6 }, (_, i) => {
        const a = (i * Math.PI) / 3;
        return [Math.cos(a) * r, y, Math.sin(a) * r] as [number, number, number];
      });
    const boxRect = (hx: number, hz: number, y: number): Array<[number, number, number]> => [
      [-hx, y, -hz],
      [hx, y, -hz],
      [hx, y, hz],
      [-hx, y, hz],
    ];

    const hexArms = [0, 1, 2, 3, 4, 5].map((i) => (i * Math.PI) / 3 + Math.PI / 6);
    const quadArms = [0, 1, 2, 3].map((i) => (i * Math.PI) / 2 + Math.PI / 4);

    const topHex = bodyHex(0.46, 0.24);
    const midHex = bodyHex(0.56, 0.06);
    const botHex = bodyHex(0.42, -0.14);
    const tankTop = bodyHex(0.28, -0.16);
    const tankBot = bodyHex(0.22, -0.44);

    const cargoTop = boxRect(0.32, 0.44, -0.16);
    const cargoBot = boxRect(0.32, 0.44, -0.52);

    // Callout 3D anchor points
    const anchors: Array<{ pos: [number, number, number]; side: -1 | 1; yOff: number }> = [
      { pos: [0, 0.28, 0], side: -1, yOff: -82 },
      { pos: [1.18, 0.14, 0.68], side: 1, yOff: -68 },
      { pos: [-0.36, -0.02, 0.3], side: -1, yOff: -12 },
      { pos: [0.36, -0.32, -0.22], side: 1, yOff: 12 },
      { pos: [-0.95, 0.08, -0.55], side: -1, yOff: 56 },
    ];

    const startTs = performance.now();

    const draw = (now: number) => {
      const t = (now - startTs) / 1000;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const cx = w / 2;
      const cy = h * 0.51;
      const baseScale = Math.min(w * 0.31, h * 0.44);

      // Compute holographic switch transition phase (0.88s total)
      const sw = switchRef.current;
      let swElapsed = 0;
      let swActive = false;
      if (sw.active) {
        swElapsed = (now - sw.startMs) / 1000;
        if (swElapsed >= 0.88) {
          sw.active = false;
        } else {
          swActive = true;
        }
      }

      const dematEnd = 0.28;
      let droneScale = 1;
      let droneAlpha = 1;
      let extraYaw = 0;
      let extraHoverY = 0;
      let renderKind: 'hex' | 'coax' | 'quad' = activeModelRef.current;
      let revealMaxY = 99; // vertical laser-print clip ceiling
      let dissolveMinY = -99; // vertical dissolve floor
      let shockwaveP = -1;
      let beamIntensity = 0;
      let calloutProgress = 1;

      if (swActive) {
        shockwaveP = Math.min(1, swElapsed / 0.68);
        if (swElapsed < dematEnd) {
          // Phase 1: Dematerialize outgoing hologram + hyper-spin
          const u = swElapsed / dematEnd;
          const easeIn = u * u;
          renderKind = sw.fromKind;
          extraYaw = easeIn * 2.5;
          droneScale = 1 - easeIn * 0.28;
          extraHoverY = easeIn * 0.18;
          droneAlpha = 1 - easeIn * 0.88;
          dissolveMinY = -0.66 + u * 1.15;
          beamIntensity = Math.sin(u * Math.PI) * 0.9;
          calloutProgress = Math.max(0, 1 - u * 2.2);
        } else {
          // Phase 2: Laser-print materialize incoming hologram + damped spin settle
          const u = Math.min(1, (swElapsed - dematEnd) / (0.88 - dematEnd));
          const easeOut = 1 - Math.pow(1 - u, 3);
          const popScale = u < 0.72 ? 0.78 + (u / 0.72) * 0.25 : 1.03 - ((u - 0.72) / 0.28) * 0.03;
          renderKind = sw.toKind;
          extraYaw = (1 - easeOut) * -2.6;
          droneScale = popScale;
          extraHoverY = (1 - easeOut) * -0.22;
          droneAlpha = 0.25 + easeOut * 0.75;
          revealMaxY = -0.66 + easeOut * 1.24;
          beamIntensity = (1 - easeOut) * 0.85;
          calloutProgress = Math.max(0, (u - 0.2) / 0.8);
        }
      }

      const scale = baseScale * droneScale;
      const yaw = t * 0.42 + extraYaw;
      const groundYaw = t * 0.42;
      const pitch = 0.34 + Math.sin(t * 0.7) * 0.05;
      const hoverY = Math.sin(t * 1.9) * 0.065 + extraHoverY;
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const cosGY = Math.cos(groundYaw);
      const sinGY = Math.sin(groundYaw);
      const cosP = Math.cos(pitch);
      const sinP = Math.sin(pitch);

      const proj = (x: number, y: number, z: number): [number, number, number] => {
        const yH = y + hoverY;
        const rx = x * cosY - z * sinY;
        const rz = x * sinY + z * cosY;
        const ry = yH * cosP - rz * sinP;
        const rz2 = yH * sinP + rz * cosP;
        const persp = 4.6 / (4.6 - rz2);
        return [cx + rx * scale * persp, cy - ry * scale * persp, rz2];
      };

      const projGround = (x: number, y: number, z: number): [number, number, number] => {
        const rx = x * cosGY - z * sinGY;
        const rz = x * sinGY + z * cosGY;
        const ry = y * cosP - rz * sinP;
        const rz2 = y * sinP + rz * cosP;
        const persp = 4.6 / (4.6 - rz2);
        return [cx + rx * baseScale * persp, cy - ry * baseScale * persp, rz2];
      };

      // Ambient holographic aura glow behind drone (flares brightly during switch!)
      const aura = ctx.createRadialGradient(cx, cy + 10, 12, cx, cy + 10, baseScale * (1.95 + beamIntensity * 0.35));
      aura.addColorStop(0, `rgba(0, 229, 255, ${(0.22 + beamIntensity * 0.24).toFixed(2)})`);
      aura.addColorStop(0.45, `rgba(37, 99, 235, ${(0.11 + beamIntensity * 0.12).toFixed(2)})`);
      aura.addColorStop(1, 'rgba(2, 10, 26, 0)');
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, w, h);

      // 1. Multi-ring Holographic Energy Pedestal (below drone at y = -0.82)
      const pedY = -0.82;
      const drawRing3D = (r: number, segs: number, stroke: string, lw: number, dashed = false, spin = 0) => {
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= segs; i++) {
          const a = (i / segs) * Math.PI * 2 + spin;
          const [px, py] = projGround(Math.cos(a) * r, pedY, Math.sin(a) * r);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lw;
        if (dashed) ctx.setLineDash([5, 5]);
        ctx.stroke();
        ctx.restore();
      };

      // Expanding pulse ripple + dramatic switch shockwave ring!
      const rippleP = (t * 0.55) % 1;
      drawRing3D(0.45 + rippleP * 1.45, 48, `rgba(0, 229, 255, ${(1 - rippleP) * 0.45})`, 1.4);
      if (shockwaveP >= 0 && shockwaveP < 1) {
        const swEase = 1 - Math.pow(1 - shockwaveP, 2.2);
        drawRing3D(0.32 + swEase * 1.85, 56, `rgba(95, 255, 224, ${(1 - shockwaveP) * 0.95})`, 3.2 - shockwaveP * 1.8);
        drawRing3D(0.2 + swEase * 1.35, 48, `rgba(168, 85, 247, ${(1 - shockwaveP) * 0.78})`, 2.0);
      }
      drawRing3D(1.55, 64, 'rgba(0, 229, 255, 0.32)', 1.2);
      drawRing3D(1.36, 48, 'rgba(56, 189, 248, 0.42)', 1.2, true, t * 0.6);
      drawRing3D(1.02, 48, 'rgba(168, 85, 247, 0.36)', 1.1, true, -t * 0.9);
      drawRing3D(0.62, 36, 'rgba(0, 229, 255, 0.48)', 1.4);

      // Rotating radar sector sweep on pedestal
      const sweepA = t * 1.45;
      ctx.save();
      ctx.beginPath();
      const [scx, scy] = projGround(0, pedY, 0);
      ctx.moveTo(scx, scy);
      for (let i = 0; i <= 18; i++) {
        const a = sweepA + (i / 18) * 1.05;
        const [px, py] = projGround(Math.cos(a) * 1.54, pedY, Math.sin(a) * 1.54);
        ctx.lineTo(px, py);
      }
      ctx.closePath();
      const sg = ctx.createRadialGradient(scx, scy, 4, scx, scy, baseScale * 1.5);
      sg.addColorStop(0, 'rgba(0, 255, 210, 0.32)');
      sg.addColorStop(1, 'rgba(0, 229, 255, 0.02)');
      ctx.fillStyle = sg;
      ctx.fill();
      ctx.restore();

      // Pedestal compass ticks
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.45)';
      ctx.lineWidth = 1;
      for (let i = 0; i < 36; i++) {
        const a = (i / 36) * Math.PI * 2 - t * 0.25;
        const rIn = i % 3 === 0 ? 1.44 : 1.5;
        const [x1, y1] = projGround(Math.cos(a) * rIn, pedY, Math.sin(a) * rIn);
        const [x2, y2] = projGround(Math.cos(a) * 1.58, pedY, Math.sin(a) * 1.58);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }

      // Holographic projection beam cone during switch
      if (beamIntensity > 0.04) {
        ctx.save();
        const [bL, bLy] = projGround(-0.62, pedY, 0);
        const [bR, bRy] = projGround(0.62, pedY, 0);
        const [tL, tLy] = projGround(-1.25, 0.55, 0);
        const [tR, tRy] = projGround(1.25, 0.55, 0);
        const cg = ctx.createLinearGradient(cx, (bLy + bRy) / 2, cx, (tLy + tRy) / 2);
        cg.addColorStop(0, `rgba(0, 255, 215, ${(beamIntensity * 0.38).toFixed(2)})`);
        cg.addColorStop(0.6, `rgba(0, 229, 255, ${(beamIntensity * 0.16).toFixed(2)})`);
        cg.addColorStop(1, 'rgba(0, 229, 255, 0)');
        ctx.fillStyle = cg;
        ctx.beginPath();
        ctx.moveTo(bL, bLy);
        ctx.lineTo(bR, bRy);
        ctx.lineTo(tR, tRy);
        ctx.lineTo(tL, tLy);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      // Vertical holographic projection beams from pedestal to chassis
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 + groundYaw * 0.2;
        const [bx, by] = projGround(Math.cos(a) * 0.62, pedY, Math.sin(a) * 0.62);
        const [tx, ty] = proj(Math.cos(a) * 0.42, -0.14, Math.sin(a) * 0.42);
        const bg = ctx.createLinearGradient(bx, by, tx, ty);
        bg.addColorStop(0, `rgba(0, 229, 255, ${(0.28 + beamIntensity * 0.42).toFixed(2)})`);
        bg.addColorStop(1, 'rgba(0, 229, 255, 0.02)');
        ctx.strokeStyle = bg;
        ctx.lineWidth = 1 + beamIntensity * 0.9;
        ctx.beginPath();
        ctx.moveTo(bx, by);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }

      // Active scan plane height (takes over as reconstruction laser during switch!)
      const idleScanY = -0.58 + ((Math.sin(t * 1.65) + 1) / 2) * 1.02;
      const scanY = swActive ? (swElapsed < dematEnd ? dissolveMinY : revealMaxY) : idleScanY;

      ctx.save();
      ctx.globalAlpha = Math.max(0.05, Math.min(1, droneAlpha));

      const isVisibleY = (y: number) => y <= revealMaxY && y >= dissolveMinY;

      const drawSeg = (a: [number, number, number], b: [number, number, number], baseColor: string, lw = 1.35) => {
        const midY = (a[1] + b[1]) / 2;
        if (!isVisibleY(midY)) return;
        const [x1, y1] = proj(a[0], a[1], a[2]);
        const [x2, y2] = proj(b[0], b[1], b[2]);
        const nearScan = Math.max(0, 1 - Math.abs(midY - scanY) * 6.5);
        ctx.strokeStyle = nearScan > 0.25 ? `rgba(180, 255, 255, ${0.55 + nearScan * 0.45})` : baseColor;
        ctx.lineWidth = lw + nearScan * 1.25;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      };

      const drawPoly = (pts: Array<[number, number, number]>, stroke: string, fill?: string, lw = 1.3) => {
        const avgY = pts.reduce((s, p) => s + p[1], 0) / pts.length;
        if (!isVisibleY(avgY)) return;
        ctx.beginPath();
        pts.forEach((p, idx) => {
          const [px, py] = proj(p[0], p[1], p[2]);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        if (fill) {
          ctx.fillStyle = fill;
          ctx.fill();
        }
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lw;
        ctx.stroke();
      };

      // 2. Drone Landing Skids
      const skidSpan = renderKind === 'quad' ? 0.52 : 0.42;
      [-skidSpan, skidSpan].forEach((sx) => {
        drawSeg([sx, -0.58, -0.54], [sx, -0.58, 0.54], 'rgba(56, 189, 248, 0.72)', 1.7);
        drawSeg([sx * 0.72, -0.14, -0.25], [sx, -0.58, -0.32], 'rgba(56, 189, 248, 0.6)', 1.3);
        drawSeg([sx * 0.72, -0.14, 0.25], [sx, -0.58, 0.32], 'rgba(56, 189, 248, 0.6)', 1.3);
      });

      // 3. Underslung Payload Pod (Distinct silhouette per aircraft model!)
      if (renderKind === 'coax') {
        // DJI FlyCart 30 — Suspended Rectangular Cargo Container
        drawPoly(cargoBot, 'rgba(192, 132, 252, 0.88)', 'rgba(126, 34, 206, 0.22)', 1.4);
        drawPoly(cargoTop, 'rgba(56, 189, 248, 0.85)', 'rgba(30, 64, 175, 0.2)', 1.3);
        for (let i = 0; i < 4; i++) {
          drawSeg(cargoTop[i], cargoBot[i], 'rgba(168, 85, 247, 0.8)', 1.25);
        }
      } else {
        // Agricultural Tank + Spray Boom for T100S / XAG P150
        drawPoly(tankBot, 'rgba(168, 85, 247, 0.72)', 'rgba(88, 28, 135, 0.16)', 1.1);
        drawPoly(tankTop, 'rgba(56, 189, 248, 0.75)', 'rgba(30, 64, 175, 0.18)', 1.1);
        for (let i = 0; i < 6; i++) {
          drawSeg(tankTop[i], tankBot[i], 'rgba(139, 92, 246, 0.65)', 1.0);
        }
        if (renderKind === 'quad') {
          // XAG P150 wide spray boom
          drawSeg([-1.05, -0.34, -0.36], [1.05, -0.34, -0.36], 'rgba(52, 211, 153, 0.82)', 1.5);
        }
      }

      // 4. Main Chassis Shell
      drawPoly(botHex, 'rgba(37, 99, 235, 0.85)', 'rgba(14, 116, 144, 0.16)', 1.3);
      drawPoly(midHex, 'rgba(0, 229, 255, 0.92)', 'rgba(0, 229, 255, 0.11)', 1.6);
      drawPoly(topHex, 'rgba(125, 249, 255, 0.95)', 'rgba(56, 189, 248, 0.14)', 1.5);
      for (let i = 0; i < 6; i++) {
        drawSeg(topHex[i], midHex[i], 'rgba(0, 229, 255, 0.78)', 1.2);
        drawSeg(midHex[i], botHex[i], 'rgba(56, 189, 248, 0.65)', 1.1);
      }

      // Top GPS/RTK Dome + Lidar Sensor Core
      if (isVisibleY(0.35)) {
        const [gx, gy] = proj(0, 0.35, 0);
        ctx.fillStyle = '#7ef9ff';
        ctx.shadowColor = '#00e5ff';
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(gx, gy, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      // 5. Carbon Arms + Motor Pods + Spinning Holographic Rotors (Hex / Coax-8 / Quad)
      const arms = renderKind === 'hex' ? hexArms : quadArms;
      const armReach = renderKind === 'quad' ? 1.34 : 1.28;
      const rotorRad = renderKind === 'quad' ? 0.54 : renderKind === 'coax' ? 0.48 : 0.44;
      const rotorLayers = renderKind === 'coax' ? [0.24, 0.04] : [0.22];

      arms.forEach((a, idx) => {
        const cosA = Math.cos(a);
        const sinA = Math.sin(a);
        const startPt: [number, number, number] = [cosA * 0.48, 0.05, sinA * 0.48];
        const endPt: [number, number, number] = [cosA * armReach, 0.11, sinA * armReach];
        const podTop: [number, number, number] = [cosA * armReach, 0.22, sinA * armReach];

        drawSeg(startPt, endPt, 'rgba(0, 229, 255, 0.92)', 2.1);
        drawSeg([cosA * 0.42, -0.08, sinA * 0.42], [cosA * (armReach - 0.04), 0.06, sinA * (armReach - 0.04)], 'rgba(56, 189, 248, 0.52)', 1.1);
        drawSeg(endPt, podTop, 'rgba(125, 249, 255, 0.95)', 2.2);

        rotorLayers.forEach((ryLayer, lIdx) => {
          if (!isVisibleY(ryLayer)) return;
          ctx.beginPath();
          for (let s = 0; s <= 24; s++) {
            const ra = (s / 24) * Math.PI * 2;
            const [rx, ry] = proj(endPt[0] + Math.cos(ra) * rotorRad, ryLayer, endPt[2] + Math.sin(ra) * rotorRad);
            if (s === 0) ctx.moveTo(rx, ry);
            else ctx.lineTo(rx, ry);
          }
          ctx.closePath();
          ctx.fillStyle = lIdx === 0 ? 'rgba(0, 229, 255, 0.08)' : 'rgba(168, 85, 247, 0.08)';
          ctx.fill();
          ctx.strokeStyle = lIdx === 0 ? 'rgba(0, 229, 255, 0.56)' : 'rgba(192, 132, 252, 0.52)';
          ctx.lineWidth = 1.05;
          ctx.stroke();

          const spinDir = (idx + lIdx) % 2 === 0 ? 15 : -15;
          const spinA = t * spinDir + idx * 1.1 + lIdx * 1.5;
          const b1: [number, number, number] = [endPt[0] + Math.cos(spinA) * rotorRad, ryLayer, endPt[2] + Math.sin(spinA) * rotorRad];
          const b2: [number, number, number] = [endPt[0] - Math.cos(spinA) * rotorRad, ryLayer, endPt[2] - Math.sin(spinA) * rotorRad];
          drawSeg(b1, b2, 'rgba(224, 252, 255, 0.85)', 1.6);
        });

        if (isVisibleY(0.22)) {
          const [mx, my] = proj(podTop[0], podTop[1], podTop[2]);
          ctx.fillStyle = idx < 2 ? '#34d399' : '#00e5ff';
          ctx.beginPath();
          ctx.arc(mx, my, 2.8, 0, Math.PI * 2);
          ctx.fill();
        }
      });

      ctx.restore();

      // 6. Glowing Vertical Holographic Scan / Reconstruction Laser Ring
      ctx.save();
      ctx.beginPath();
      const ringRad = swActive ? 1.46 : 1.38;
      for (let i = 0; i <= 40; i++) {
        const a = (i / 40) * Math.PI * 2;
        const [px, py] = projGround(Math.cos(a) * ringRad, scanY + hoverY, Math.sin(a) * ringRad);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.strokeStyle = swActive ? 'rgba(175, 255, 245, 0.96)' : 'rgba(95, 255, 224, 0.72)';
      ctx.lineWidth = swActive ? 2.6 : 1.6;
      ctx.shadowColor = '#00ffc8';
      ctx.shadowBlur = swActive ? 18 : 10;
      ctx.stroke();
      ctx.restore();

      // 7. Switch Explosive Digital Shards / Reconstruction Sparks
      if (swActive && sw.bursts.length) {
        const bAlpha = Math.max(0, 1 - swElapsed / 0.78);
        sw.bursts.forEach((b) => {
          const bx = b.x + b.vx * swElapsed * 0.85;
          const by = b.y + b.vy * swElapsed * 0.75 + 0.35 * swElapsed * swElapsed;
          const bz = b.z + b.vz * swElapsed * 0.85;
          const [px, py] = projGround(bx, by, bz);
          ctx.save();
          ctx.fillStyle = b.hue;
          ctx.globalAlpha = bAlpha;
          ctx.shadowColor = b.hue;
          ctx.shadowBlur = 8;
          ctx.fillRect(px - b.size / 2, py - b.size / 2, b.size, b.size);
          ctx.restore();
        });
      }

      // 8. Rising Ambient Data Particles
      particles.forEach((p) => {
        const py3 = ((p.y + t * p.speed * 0.45 + 1.1) % 2.0) - 0.95;
        const pa = p.angle + t * 0.35;
        const [px, py] = projGround(Math.cos(pa) * p.radius, py3, Math.sin(pa) * p.radius);
        const alpha = Math.max(0, 1 - Math.abs(py3) * 0.95) * 0.75;
        ctx.fillStyle = p.hue;
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.arc(px, py, p.size, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalAlpha = 1;

      // 9. Animated Floating Telemetry Callouts (staggered draw-in on drone switch!)
      const curParts = partsRef.current;
      anchors.slice(0, Math.min(anchors.length, curParts.length)).forEach((anc, idx) => {
        const itemP = Math.max(0, Math.min(1, (calloutProgress - idx * 0.08) / 0.55));
        if (itemP <= 0.02) return;
        const part = curParts[idx];
        const [ax, ay] = proj(anc.pos[0], anc.pos[1], anc.pos[2]);
        const lx = anc.side < 0 ? 14 : w - 14;
        const elbowX = anc.side < 0 ? Math.min(ax - 22, 108) : Math.max(ax + 22, w - 108);
        const ly = Math.max(24, Math.min(h - 24, cy + anc.yOff));
        const col = part.score >= 85 ? '#34d399' : part.score >= 70 ? '#fbbf24' : '#fb7185';

        ctx.save();
        ctx.globalAlpha = itemP;
        const p1 = Math.min(1, itemP * 2);
        const p2 = Math.max(0, (itemP - 0.5) * 2);
        const ex = ax + (elbowX - ax) * p1;
        const ey = ay + (ly - ay) * p1;
        const tx = elbowX + (lx - elbowX) * p2;

        ctx.strokeStyle = 'rgba(0, 229, 255, 0.48)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(ex, ey);
        if (p2 > 0) ctx.lineTo(tx, ly);
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(ax, ay, 3.2, 0, Math.PI * 2);
        ctx.fill();

        if (itemP > 0.55) {
          ctx.globalAlpha = (itemP - 0.55) / 0.45;
          ctx.font = '600 10.5px "Segoe UI", "PingFang SC", sans-serif';
          ctx.textAlign = anc.side < 0 ? 'left' : 'right';
          ctx.fillStyle = '#cdeaff';
          ctx.fillText(part.label, lx, ly - 5);
          ctx.fillStyle = col;
          ctx.font = '700 11px ui-monospace, Consolas, monospace';
          ctx.fillText(`${part.score}%`, lx, ly + 12);
        }
        ctx.restore();
      });

      ctx.restore();
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(rafResize);
      ro.disconnect();
    };
  }, []);

  const silhouetteDesc =
    activeModelRef.current === 'coax'
      ? '四轴八桨共轴重载运载舱 · 数字孪生体'
      : activeModelRef.current === 'quad'
        ? '宽距四旋翼大载重农飞平台 · 数字孪生体'
        : '六旋翼重载农业无人机 · 数字孪生体';

  return (
    <div className="dv-holo-stage">
      <div key={lockFlashKey} className="dv-stage-hud-top dv-stage-lock-in">
        <div className="dv-stage-tag">
          <span className="dv-pulse-orb cyan" />
          <b>{droneId}</b>
          <span>{model}</span>
          {pilotName && <span className="dv-stage-sep">· 飞手 {pilotName}</span>}
        </div>
        <div className="dv-stage-pills">
          <span className="dv-mini-pill ok">健康指数 {healthScore}</span>
          <span className="dv-mini-pill cyan">循环 {batteryCycles}/300</span>
        </div>
      </div>
      <canvas ref={canvasRef} className="dv-holo-canvas" />
      <div className="dv-stage-hud-foot">
        <span>3D 全息线框实时扫描 · 60FPS</span>
        <span>{silhouetteDesc}</span>
      </div>
    </div>
  );
}

/* ============================================================================
 * 10. PengchengbaHoloMapCanvas — D岗中央主视觉：彭城坝发光轮廓 + 动态弧形流光飞线地图
 * ========================================================================== */
export interface MapHubPoint {
  id: string;
  name: string;
  lon?: number;
  lat?: number;
  x?: number;
  z?: number;
}

export interface MapActiveFlight {
  id: string;
  fromId?: string;
  toId?: string;
  progress?: number;
}

const FALLBACK_HUBS: MapHubPoint[] = [
  { id: 'P01', name: '彭城镇枢纽', lon: 106.013, lat: 31.464 },
  { id: 'P02', name: '遗址台地', lon: 106.004, lat: 31.471 },
  { id: 'P03', name: '蔬菜大棚', lon: 106.023, lat: 31.469 },
  { id: 'P04', name: '五谷台村', lon: 106.008, lat: 31.456 },
  { id: 'P05', name: '砂石码头', lon: 106.026, lat: 31.457 },
  { id: 'P06', name: '果林示范区', lon: 105.999, lat: 31.462 },
  { id: 'P07', name: '稻香片区', lon: 106.017, lat: 31.475 },
  { id: 'P08', name: '界牌村路口', lon: 106.021, lat: 31.451 },
];

export function PengchengbaHoloMapCanvas({
  hubs,
  flights,
  activeDronesCount,
  ordersToday,
}: {
  hubs?: MapHubPoint[];
  flights?: MapActiveFlight[];
  activeDronesCount: number;
  ordersToday: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hubsRef = useRef(hubs);
  const flightsRef = useRef(flights);
  hubsRef.current = hubs;
  flightsRef.current = flights;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let w = 480;
    let h = 300;
    let dpr = Math.min(2, window.devicePixelRatio || 1);

    let rafResize = 0;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(240, rect.width || 420);
      h = Math.max(180, rect.height || 260);
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafResize);
      rafResize = requestAnimationFrame(resize);
    });
    ro.observe(canvas);

    // Ambient map stars
    const stars = Array.from({ length: 48 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.7 + Math.random() * 1.4,
      p: Math.random() * Math.PI * 2,
    }));

    // Stylized Pengchengba regional contour (normalized 0..1)
    const contour: Array<[number, number]> = [
      [0.14, 0.36],
      [0.24, 0.19],
      [0.42, 0.14],
      [0.64, 0.17],
      [0.82, 0.28],
      [0.89, 0.48],
      [0.83, 0.71],
      [0.68, 0.85],
      [0.47, 0.88],
      [0.27, 0.82],
      [0.14, 0.68],
      [0.09, 0.51],
    ];

    const arcColors = ['#00e5ff', '#38bdf8', '#a855f7', '#34d399', '#fbbf24'];
    const startTs = performance.now();

    const draw = (now: number) => {
      const t = (now - startTs) / 1000;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      // Map bounds — generously fill center stage
      const padX = w * 0.04;
      const padY = h * 0.06;
      const mw = w - padX * 2;
      const mh = h - padY * 2;

      // Ambient nebula glow
      const bg = ctx.createRadialGradient(w * 0.5, h * 0.5, 16, w * 0.5, h * 0.5, Math.max(w, h) * 0.58);
      bg.addColorStop(0, 'rgba(14, 116, 224, 0.26)');
      bg.addColorStop(0.55, 'rgba(15, 23, 66, 0.14)');
      bg.addColorStop(1, 'rgba(2, 8, 24, 0)');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // Twinkling background stars
      stars.forEach((s) => {
        const a = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2.1 + s.p));
        ctx.fillStyle = `rgba(125, 211, 252, ${a.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
        ctx.fill();
      });

      // Helper to trace contour with Y offset for 3D extrusion thickness
      const traceContour = (dy: number) => {
        ctx.beginPath();
        contour.forEach(([nx, ny], idx) => {
          const px = padX + nx * mw;
          const py = padY + ny * mh + dy;
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
      };

      // 3D Extruded glowing base plates
      traceContour(11);
      ctx.fillStyle = 'rgba(8, 30, 82, 0.65)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(37, 99, 235, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      traceContour(5);
      ctx.fillStyle = 'rgba(12, 46, 112, 0.72)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // Top glowing map face + clipped cyber grid & scan wave
      ctx.save();
      traceContour(0);
      const mapFill = ctx.createLinearGradient(padX, padY, padX + mw, padY + mh);
      mapFill.addColorStop(0, 'rgba(10, 42, 102, 0.82)');
      mapFill.addColorStop(0.5, 'rgba(7, 29, 76, 0.88)');
      mapFill.addColorStop(1, 'rgba(16, 36, 92, 0.82)');
      ctx.fillStyle = mapFill;
      ctx.fill();
      ctx.clip();

      // Fine lat/lon grid inside contour
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.lineWidth = 0.8;
      for (let gx = padX; gx < padX + mw; gx += 26) {
        ctx.beginPath();
        ctx.moveTo(gx, padY);
        ctx.lineTo(gx, padY + mh);
        ctx.stroke();
      }
      for (let gy = padY; gy < padY + mh; gy += 22) {
        ctx.beginPath();
        ctx.moveTo(padX, gy);
        ctx.lineTo(padX + mw, gy);
        ctx.stroke();
      }

      // Sweeping holographic wave across Pengchengba map
      const sweepX = padX + (((t * 0.24) % 1.4) - 0.2) * mw;
      const swg = ctx.createLinearGradient(sweepX - 42, 0, sweepX + 42, 0);
      swg.addColorStop(0, 'rgba(0, 229, 255, 0)');
      swg.addColorStop(0.5, 'rgba(0, 229, 255, 0.22)');
      swg.addColorStop(1, 'rgba(0, 229, 255, 0)');
      ctx.fillStyle = swg;
      ctx.fillRect(sweepX - 42, padY, 84, mh);
      ctx.restore();

      // Bright neon outer boundary outline
      ctx.save();
      traceContour(0);
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 2;
      ctx.shadowColor = '#00e5ff';
      ctx.shadowBlur = 12;
      ctx.stroke();
      ctx.restore();

      // Arrange real hubs in a balanced star-burst radial topology around the central town hub
      // so every village label & parabolic comet flight arc fans out cleanly across Pengchengba!
      const srcHubs = hubsRef.current && hubsRef.current.length >= 3 ? hubsRef.current.slice(0, 10) : FALLBACK_HUBS;
      const centerIdx = Math.max(
        0,
        srcHubs.findIndex((p) => /场镇|枢纽|彭城镇/.test(p.name))
      );
      const radialSlots: Array<[number, number]> = [
        [0.50, 0.49], // central hub
        [0.29, 0.28],
        [0.64, 0.25],
        [0.78, 0.43],
        [0.73, 0.67],
        [0.54, 0.77],
        [0.31, 0.73],
        [0.20, 0.54],
        [0.45, 0.23],
        [0.66, 0.52],
      ];

      let slotPtr = 1;
      const projected = srcHubs.map((p, idx) => {
        const isCenter = idx === centerIdx;
        const [rx, ry] = isCenter ? radialSlots[0] : radialSlots[slotPtr++ % radialSlots.length];
        const px = padX + mw * rx;
        const py = padY + mh * ry;
        return {
          id: p.id,
          name: p.name.replace(/^彭城坝[·\-]/, '').replace(/村驿站|村聚居|村路口|村空坪|村垭口/g, '村'),
          x: px,
          y: py,
          major: isCenter || idx === 1 || idx === 3,
          isCenter,
        };
      });
      const hubById = new Map(projected.map((p) => [p.id, p]));

      // Build animated parabolic flight arcs radiating 360° from central hub + cross-village arcs
      const pairs: Array<[number, number, string, number]> = [];
      for (let i = 0; i < projected.length; i++) {
        if (i === centerIdx) continue;
        pairs.push([centerIdx, i, arcColors[i % arcColors.length], 0.30 + (i % 4) * 0.08]);
      }
      if (projected.length >= 6) {
        pairs.push([1, 3, '#a855f7', 0.34]);
        pairs.push([2, 5, '#34d399', 0.38]);
        pairs.push([4, 6, '#fbbf24', 0.36]);
        pairs.push([7, 2, '#00e5ff', 0.41]);
      }

      const drawArc = (
        ax: number,
        ay: number,
        bx: number,
        by: number,
        color: string,
        progress: number,
        boost = false
      ) => {
        const mx = (ax + bx) / 2;
        const dist = Math.hypot(bx - ax, by - ay);
        const my = (ay + by) / 2 - Math.min(62, Math.max(24, dist * 0.32));

        // Base faint trajectory
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo(mx, my, bx, by);
        ctx.strokeStyle = boost ? `${color}88` : `${color}36`;
        ctx.lineWidth = boost ? 1.8 : 1.1;
        ctx.stroke();

        // Comet trail shooting along Bezier curve
        const tailLen = 0.24;
        const steps = 14;
        for (let s = 0; s < steps; s++) {
          const p0 = progress - (s / steps) * tailLen;
          const p1 = progress - ((s + 1) / steps) * tailLen;
          if (p0 < 0 || p1 > 1) continue;
          const u0 = Math.max(0, Math.min(1, p0));
          const u1 = Math.max(0, Math.min(1, p1));
          const qx = (u: number) => (1 - u) * (1 - u) * ax + 2 * (1 - u) * u * mx + u * u * bx;
          const qy = (u: number) => (1 - u) * (1 - u) * ay + 2 * (1 - u) * u * my + u * u * by;
          const alpha = (1 - s / steps) * (boost ? 1 : 0.9);
          ctx.beginPath();
          ctx.moveTo(qx(u0), qy(u0));
          ctx.lineTo(qx(u1), qy(u1));
          ctx.strokeStyle = color;
          ctx.globalAlpha = alpha;
          ctx.lineWidth = (1 - s / steps) * (boost ? 3.2 : 2.3);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;

        // Luminous comet head
        if (progress >= 0 && progress <= 1) {
          const u = progress;
          const hx = (1 - u) * (1 - u) * ax + 2 * (1 - u) * u * mx + u * u * bx;
          const hy = (1 - u) * (1 - u) * ay + 2 * (1 - u) * u * my + u * u * by;
          ctx.save();
          ctx.fillStyle = '#ffffff';
          ctx.shadowColor = color;
          ctx.shadowBlur = 12;
          ctx.beginPath();
          ctx.arc(hx, hy, boost ? 3.4 : 2.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      };

      pairs.forEach(([i, j, col, spd], idx) => {
        const a = projected[i];
        const b = projected[j];
        if (!a || !b) return;
        const p = (t * spd + idx * 0.23) % 1.25;
        drawArc(a.x, a.y, b.x, b.y, col, p);
      });

      // Overlay real active flights brightly
      (flightsRef.current || []).forEach((f, idx) => {
        const a = f.fromId ? hubById.get(f.fromId) : undefined;
        const b = f.toId ? hubById.get(f.toId) : undefined;
        if (a && b) {
          drawArc(a.x, a.y, b.x, b.y, '#00ffc8', f.progress ?? ((t * 0.5 + idx * 0.2) % 1), true);
        }
      });

      // Draw pulsing village hub beacons + light pillars + labels
      projected.forEach((p, idx) => {
        const pulse = (t * 0.8 + idx * 0.27) % 1;
        // Expanding concentric ring
        ctx.strokeStyle = p.major ? `rgba(251, 191, 36, ${(1 - pulse) * 0.78})` : `rgba(0, 229, 255, ${(1 - pulse) * 0.65})`;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4 + pulse * (p.major ? 18 : 13), 0, Math.PI * 2);
        ctx.stroke();

        // Vertical light pillar on major hubs
        if (p.major) {
          const pg = ctx.createLinearGradient(p.x, p.y, p.x, p.y - 26);
          pg.addColorStop(0, 'rgba(251, 191, 36, 0.85)');
          pg.addColorStop(1, 'rgba(251, 191, 36, 0)');
          ctx.strokeStyle = pg;
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x, p.y - 26);
          ctx.stroke();
        }

        // Hub core beacon
        ctx.save();
        ctx.fillStyle = p.major ? '#fde047' : '#7ef9ff';
        ctx.shadowColor = p.major ? '#f59e0b' : '#00e5ff';
        ctx.shadowBlur = 10;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.major ? 4.2 : 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();

        // Crisp label
        ctx.font = p.major ? '700 10.5px "Segoe UI", "PingFang SC", sans-serif' : '500 9.5px "Segoe UI", "PingFang SC", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = p.major ? '#fef08a' : '#bfe8ff';
        ctx.fillText(p.name.slice(0, 6), p.x, p.y + 14);
      });

      ctx.restore();
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(rafResize);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="dv-holo-stage">
      <div className="dv-stage-hud-top">
        <div className="dv-stage-tag">
          <span className="dv-pulse-orb green" />
          <b>彭城坝全域低空航网</b>
          <span>实时飞线态势</span>
        </div>
        <div className="dv-stage-pills">
          <span className="dv-mini-pill cyan">在飞 {activeDronesCount} 架次</span>
          <span className="dv-mini-pill ok">今日 {ordersToday} 单</span>
        </div>
      </div>
      <canvas ref={canvasRef} className="dv-holo-canvas" />
      <div className="dv-stage-hud-foot">
        <span>彭城坝 10 站点实景拓扑 · 动态流光航线</span>
        <span>低空物流数字孪生实时推演</span>
      </div>
    </div>
  );
}
