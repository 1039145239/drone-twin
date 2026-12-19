import React, { useEffect, useMemo, useRef, useState } from 'react';

/* ============================================================================
 * 0. HoloAmbientBackdrop — 深空微星尘与极光呼吸粒子背景层（60fps 轻量化）
 * ========================================================================== */
export function HoloAmbientBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let rafResize = 0;
    let w = window.innerWidth;
    let h = window.innerHeight;
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      w = Math.max(320, Math.round(r.width || window.innerWidth));
      h = Math.max(320, Math.round(r.height || window.innerHeight));
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafResize);
      rafResize = requestAnimationFrame(resize);
    });
    ro.observe(canvas);

    const pts = Array.from({ length: 48 }, () => ({
      x: Math.random(),
      y: Math.random(),
      vx: (Math.random() - 0.5) * 0.008,
      vy: (Math.random() - 0.5) * 0.006 - 0.003,
      r: 0.7 + Math.random() * 1.4,
      phase: Math.random() * Math.PI * 2,
      hue: Math.random() > 0.74 ? '168,85,247' : '0,229,255',
    }));

    const startTs = performance.now();
    const draw = (now: number) => {
      const t = (now - startTs) / 1000;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      // Subtle breathing cosmic aurora
      const ax = w * (0.5 + Math.sin(t * 0.18) * 0.08);
      const ay = h * (0.42 + Math.cos(t * 0.14) * 0.06);
      const g = ctx.createRadialGradient(ax, ay, 30, ax, ay, Math.max(w, h) * 0.55);
      g.addColorStop(0, 'rgba(0, 229, 255, 0.065)');
      g.addColorStop(0.5, 'rgba(37, 99, 235, 0.035)');
      g.addColorStop(1, 'rgba(2, 8, 22, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);

      // Move & draw luminous dust + faint constellation links
      const coords: Array<[number, number, string]> = [];
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const px = (((p.x + p.vx * t) % 1) + 1) % 1 * w;
        const py = (((p.y + p.vy * t) % 1) + 1) % 1 * h;
        coords.push([px, py, p.hue]);
        const alpha = 0.22 + 0.48 * (0.5 + 0.5 * Math.sin(t * 1.8 + p.phase));
        ctx.fillStyle = `rgba(${p.hue}, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(px, py, p.r, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.lineWidth = 0.6;
      for (let i = 0; i < coords.length; i++) {
        for (let j = i + 1; j < coords.length; j++) {
          const dx = coords[i][0] - coords[j][0];
          const dy = coords[i][1] - coords[j][1];
          const d2 = dx * dx + dy * dy;
          if (d2 < 12500) {
            const a = (1 - Math.sqrt(d2) / 112) * 0.11;
            ctx.strokeStyle = `rgba(56, 189, 248, ${a.toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(coords[i][0], coords[i][1]);
            ctx.lineTo(coords[j][0], coords[j][1]);
            ctx.stroke();
          }
        }
      }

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

  return <canvas ref={canvasRef} className="dv-ambient-canvas" aria-hidden="true" />;
}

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
  instant = false,
  duration = 850,
  minDigits = 4,
  tone = 'cyan',
  sub,
  headerRight,
  action,
}: {
  label: string;
  value: number;
  prefix?: string;
  unit?: string;
  decimals?: number;
  instant?: boolean;
  duration?: number;
  minDigits?: number;
  tone?: 'cyan' | 'green' | 'amber' | 'violet' | 'bad';
  sub?: string;
  headerRight?: React.ReactNode;
  action?: React.ReactNode;
}) {
  const [display, setDisplay] = useState(0);
  const displayRef = useRef(0);

  useEffect(() => {
    const target = Number.isFinite(value) ? value : 0;
    if (instant) {
      displayRef.current = target;
      return;
    }
    const from = displayRef.current;
    const start = performance.now();
    const ms = Math.max(120, duration);
    let raf = 0;

    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / ms);
      const eased = 1 - Math.pow(1 - p, 3);
      const cur = from + (target - from) * eased;
      displayRef.current = cur;
      setDisplay(cur);
      if (p < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        displayRef.current = target;
        setDisplay(target);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, instant, duration]);

  const current = instant && Number.isFinite(value) ? value : display;
  const isNeg = current < -0.0001;
  const absVal = Math.abs(current);
  const fixedStr = decimals > 0 ? absVal.toFixed(decimals) : String(Math.round(absVal));
  const [intPart, decPart] = fixedStr.split('.');
  const paddedInt = intPart.padStart(minDigits, '0');
  const chars = (decPart ? `${paddedInt}.${decPart}` : paddedInt).split('');

  return (
    <div className={`dv-flip-card tone-${tone}`}>
      <div className="dv-flip-head">
        <span className="dv-flip-dot" />
        <span className="dv-flip-lbl">{label}</span>
        {headerRight && <span className="dv-flip-head-right">{headerRight}</span>}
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
      {action && <div className="dv-flip-action">{action}</div>}
    </div>
  );
}

/* ============================================================================
 * 3. HoloWaveChart — 旗舰级动态激光追踪波浪面积图（自动跟随悬浮玻璃数据浮窗 + 脉冲靶点）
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
  const [activeIdx, setActiveIdx] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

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

  const count = Math.max(2, labels.length);
  useEffect(() => {
    if (hoverIdx !== null) return;
    const id = window.setInterval(() => {
      setActiveIdx((prev) => (prev + 1) % count);
    }, 1850);
    return () => window.clearInterval(id);
  }, [count, hoverIdx]);

  const focusIdx = hoverIdx !== null ? hoverIdx : activeIdx % count;
  const { w, h } = box;
  const padL = 34;
  const padR = 14;
  const padT = 16;
  const padB = 22;
  const cw = Math.max(60, w - padL - padR);
  const ch = Math.max(40, h - padT - padB);

  const allVals = series.flatMap((s) => s.values);
  const percentage = unit === '%' && allVals.every(v => v >= 0 && v <= 100);
  const maxVal = percentage ? 100 : Math.max(10, ...allVals) * 1.14;
  const sortedVals = [...allVals].filter((v) => v > 0).sort((a, b) => a - b);
  const medianVal = sortedVals.length ? sortedVals[Math.floor(sortedVals.length / 2)] : maxVal;
  const usePower = !percentage && medianVal > 0 && maxVal / medianVal > 4.5;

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

  const focusX = xFor(focusIdx);
  const primaryVal = series[0]?.values[focusIdx] ?? 0;
  const focusTopY = Math.min(...series.map((s) => yFor(s.values[focusIdx] ?? 0)));
  const tipOnRight = focusX < w * 0.56;
  const tipLeft = tipOnRight ? Math.min(w - 118, focusX + 10) : Math.max(padL + 4, focusX - 118);
  const tipTop = Math.max(4, Math.min(h - padB - 68, focusTopY - 22));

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
      <div
        ref={boxRef}
        className="dv-chart-stage"
        onPointerLeave={e => { if (e.pointerType === 'mouse') setHoverIdx(null); }}
        onPointerDown={e => {
          const x = e.clientX - e.currentTarget.getBoundingClientRect().left - padL;
          setHoverIdx(Math.max(0, Math.min(count - 1, Math.round((x / Math.max(1, cw)) * (count - 1)))));
        }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = e.clientX - rect.left - padL;
          const idx = Math.max(0, Math.min(count - 1, Math.round((relX / Math.max(1, cw)) * (count - 1))));
          setHoverIdx(idx);
        }}
      >
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="dv-wave-svg">
          <defs>
            {series.map((s, idx) => (
              <linearGradient key={idx} id={`${uid}-g-${idx}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity="0.54" />
                <stop offset="55%" stopColor={s.colorEnd || s.color} stopOpacity="0.16" />
                <stop offset="100%" stopColor={s.colorEnd || s.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
            <linearGradient id={`${uid}-beam`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#7ef9ff" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#00e5ff" stopOpacity="0.08" />
            </linearGradient>
            <filter id={`${uid}-glow`} x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="2.6" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Horizontal dashed cyber grid */}
          {(percentage ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.33, 0.66, 1]).map((t, idx) => {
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

          {/* Subtle vertical column grid lines */}
          {labels.map((_, i) => (
            <line
              key={`vx-${i}`}
              x1={xFor(i).toFixed(1)}
              y1={padT}
              x2={xFor(i).toFixed(1)}
              y2={h - padB}
              stroke={i === focusIdx ? 'rgba(0, 229, 255, 0.28)' : 'rgba(56, 189, 248, 0.06)'}
              strokeWidth={i === focusIdx ? '1' : '0.8'}
            />
          ))}

          {/* Multi-hue glowing waves */}
          {series.map((s, idx) => {
            const line = smoothPath(s.values);
            if (!line) return null;
            const area = `${line} L ${xFor(s.values.length - 1).toFixed(1)} ${(h - padB).toFixed(1)} L ${xFor(0).toFixed(1)} ${(h - padB).toFixed(1)} Z`;
            return (
              <g key={s.name}>
                <path d={area} fill={`url(#${uid}-g-${idx})`} />
                <path d={line} fill="none" stroke={s.color} strokeWidth="2.4" filter={`url(#${uid}-glow)`} />
                {s.values.map((v, i) => {
                  const isFocus = i === focusIdx;
                  const px = xFor(i);
                  const py = yFor(v);
                  return (
                    <g key={i}>
                      {isFocus && (
                        <>
                          <circle cx={px.toFixed(1)} cy={py.toFixed(1)} r="9.5" fill="none" stroke={s.color} strokeOpacity="0.45" strokeWidth="1.2" className="dv-node-ring" />
                          <circle cx={px.toFixed(1)} cy={py.toFixed(1)} r="5.5" fill={s.color} fillOpacity="0.3" />
                        </>
                      )}
                      <circle
                        cx={px.toFixed(1)}
                        cy={py.toFixed(1)}
                        r={isFocus ? '3.6' : '2.3'}
                        fill="#ffffff"
                        stroke={s.color}
                        strokeWidth={isFocus ? '2' : '1.4'}
                      />
                    </g>
                  );
                })}
              </g>
            );
          })}

          {/* Smoothly gliding active laser beam locked onto focusIdx */}
          <g style={{ transform: `translateX(${(focusX - padL).toFixed(1)}px)`, transition: 'transform 0.52s cubic-bezier(0.22, 1, 0.36, 1)' }}>
            <rect x={padL - 7} y={padT} width="14" height={ch} fill={`url(#${uid}-beam)`} opacity="0.18" />
            <line x1={padL} y1={padT} x2={padL} y2={h - padB} stroke="#7ef9ff" strokeWidth="1.35" strokeDasharray="3 2" opacity="0.9" />
          </g>

          {/* X-axis labels */}
          {labels.map((lbl, i) => {
            const step = labels.length > 6 ? Math.ceil(labels.length / 6) : 1;
            if (i % step !== 0 && i !== labels.length - 1) return null;
            const anchor = i === 0 ? 'start' : i === labels.length - 1 ? 'end' : 'middle';
            const isFocus = i === focusIdx;
            return (
              <text
                key={`${lbl}-${i}`}
                x={xFor(i).toFixed(1)}
                y={h - 6}
                textAnchor={anchor}
                fill={isFocus ? '#7ef9ff' : '#7ab4e0'}
                fontWeight={isFocus ? '700' : '400'}
                fontSize="9.5"
              >
                {lbl}
              </text>
            );
          })}
        </svg>

        {/* Auto-tracking translucent floating glass HUD tooltip */}
        <div
          className="dv-wave-hud-tip"
          style={{
            left: tipLeft,
            top: tipTop,
          }}
        >
          <div className="dv-wave-tip-head">
            <span>{labels[focusIdx] || '--'}</span>
            <b>{primaryVal}{unit ? ` ${unit}` : ''}</b>
          </div>
          {series.map((s) => (
            <div key={s.name} className="dv-wave-tip-row">
              <i style={{ background: s.color }} />
              <span>{s.name.replace(/\(.*\)/, '')}</span>
              <b style={{ color: s.color }}>{s.values[focusIdx] ?? 0}</b>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 4. HoloRingGauges — 三层航电刻度霓虹发光圆环仪表盘（带亮点尖端与双轨道旋转）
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
        const r = 25.5;
        const c = 2 * Math.PI * r;
        const dash = (pct / 100) * c;
        const endAngle = (pct / 100) * Math.PI * 2 - Math.PI / 2;
        const tipX = 37 + r * Math.cos(endAngle);
        const tipY = 37 + r * Math.sin(endAngle);
        return (
          <div key={it.label} className="dv-ring-item">
            <svg width="74" height="74" viewBox="0 0 74 74" className="dv-ring-svg">
              <defs>
                <linearGradient id={`${uid}-rg-${idx}`} x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor={it.color} />
                  <stop offset="100%" stopColor={it.color2} />
                </linearGradient>
                <radialGradient id={`${uid}-core-${idx}`} cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor={it.color} stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#020a1a" stopOpacity="0.88" />
                </radialGradient>
              </defs>
              {/* Inner luminous glass core */}
              <circle cx="37" cy="37" r="19.5" fill={`url(#${uid}-core-${idx})`} stroke={it.color} strokeOpacity="0.22" strokeWidth="0.8" />
              {/* Outer 24-tick rotating HUD compass ring */}
              <circle
                cx="37"
                cy="37"
                r="34"
                fill="none"
                stroke={it.color}
                strokeOpacity="0.4"
                strokeWidth="1.4"
                strokeDasharray="2 6.9"
                className={idx % 2 === 0 ? 'dv-spin-cw' : 'dv-spin-ccw'}
              />
              {/* Counter-rotating hairline track */}
              <circle
                cx="37"
                cy="37"
                r="30.5"
                fill="none"
                stroke={it.color2}
                strokeOpacity="0.26"
                strokeWidth="0.8"
                strokeDasharray="10 8"
                className={idx % 2 === 0 ? 'dv-spin-ccw' : 'dv-spin-cw'}
              />
              {/* Background segmented track */}
              <circle cx="37" cy="37" r={r} fill="none" stroke="rgba(56, 189, 248, 0.14)" strokeWidth="5.2" />
              {/* Glowing arc */}
              <circle
                cx="37"
                cy="37"
                r={r}
                fill="none"
                stroke={`url(#${uid}-rg-${idx})`}
                strokeWidth="5.2"
                strokeLinecap="round"
                strokeDasharray={`${dash.toFixed(1)} ${c.toFixed(1)}`}
                transform="rotate(-90 37 37)"
                style={{ filter: `drop-shadow(0 0 6px ${it.color})`, transition: 'stroke-dasharray 0.7s ease' }}
              />
              {/* Luminous white-hot tip flare */}
              {pct > 2 && (
                <circle
                  cx={tipX.toFixed(1)}
                  cy={tipY.toFixed(1)}
                  r="2.6"
                  fill="#ffffff"
                  style={{ filter: `drop-shadow(0 0 5px ${it.color})` }}
                />
              )}
              <text x="37" y="38" textAnchor="middle" dominantBaseline="middle" fill="#ffffff" fontSize="12" fontWeight="800">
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
 * 5. HoloVerticalBars — 3D 分段晶格发光能量柱图（带顶部菱晶帽、能量上涌波与底座光晕）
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
            <span className="dv-vbar-val" style={{ color: c1, textShadow: `0 0 8px ${c1}88` }}>
              {it.value >= 1000 ? `${(it.value / 1000).toFixed(1)}k` : it.value}
            </span>
            <div className="dv-vbar-track">
              <div
                className="dv-vbar-fill dv-vbar-led"
                style={{
                  height: `${pct}%`,
                  backgroundImage: `repeating-linear-gradient(0deg, rgba(2,10,28,0.62) 0px, rgba(2,10,28,0.62) 2px, transparent 2px, transparent 7px), linear-gradient(180deg, ${c1} 0%, ${c2} 100%)`,
                  boxShadow: `0 0 14px ${c1}66, inset 1px 0 0 rgba(255,255,255,0.28)`,
                  animationDelay: `${idx * 0.08}s`,
                }}
              >
                <span className="dv-vbar-cap" style={{ background: '#ffffff', boxShadow: `0 0 10px ${c1}, 0 0 4px #ffffff` }} />
                <span className="dv-vbar-pulse" style={{ animationDelay: `${idx * 0.45}s` }} />
              </div>
              <span className="dv-vbar-base-glow" style={{ background: `radial-gradient(ellipse at center, ${c1}88, transparent 72%)` }} />
            </div>
            <span className="dv-vbar-lbl">{it.label.length > 8 ? it.label.slice(0, 8) : it.label}</span>
          </div>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 6. HoloRankBars — 金属切角徽章 + 分段频谱流光排行条（带高亮能量头）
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
        const pct = Math.max(8, Math.round((it.value / maxV) * 100));
        const [c1, c2] = BAR_PALETTE[idx % BAR_PALETTE.length];
        const medalCls = idx === 0 ? 'rank-1' : idx === 1 ? 'rank-2' : idx === 2 ? 'rank-3' : '';
        return (
          <button
            key={it.id}
            type="button"
            className={`dv-rank-row ${it.active ? 'on' : ''}`}
            onClick={() => onSelect?.(it.id)}
          >
            <span className={`dv-rank-idx ${medalCls}`}>0{idx + 1}</span>
            <div className="dv-rank-body">
              <div className="dv-rank-top">
                <span className="dv-rank-name">{it.label}</span>
                <b className="dv-rank-val" style={{ color: c1, textShadow: `0 0 8px ${c1}55` }}>
                  {it.valueText}
                </b>
              </div>
              <div className="dv-rank-track">
                <div
                  className="dv-rank-fill"
                  style={{
                    width: `${pct}%`,
                    backgroundImage: `repeating-linear-gradient(90deg, rgba(2,10,28,0.52) 0px, rgba(2,10,28,0.52) 2px, transparent 2px, transparent 8px), linear-gradient(90deg, ${c2} 0%, ${c1} 100%)`,
                    boxShadow: `0 0 10px ${c1}66`,
                  }}
                >
                  <i className="dv-rank-tip" style={{ background: '#ffffff', boxShadow: `0 0 8px ${c1}, 0 0 3px #ffffff` }} />
                </div>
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
 * 10. PengchengbaHoloMapCanvas — B岗中央主视觉：彭城坝真实地理边界(3.655km²) + GPS精确站点 + 流光飞线
 * ========================================================================== */
export interface MapHubPoint {
  id: string;
  name: string;
  lon?: number | string;
  lat?: number | string;
  role?: string;
}

export interface MapActiveFlight {
  id: string;
  fromId?: string;
  toId?: string;
  lon?: number;
  lat?: number;
  heading?: number;
  status?: string;
  stage?: string | null;
  orderId?: string | null;
  detourActive?: boolean;
  battery?: number;
  legFrom?: [number, number] | null;
  legTo?: [number, number] | null;
  routeWaypoints?: [number, number][] | null;
  progress?: number;
}

export interface MapNoFlyZone {
  id: string;
  name: string;
  active?: boolean;
  lat?: number;
  lon?: number;
  radiusM?: number;
  shape?: string;
  polygon?: Array<[number, number] | { lat: number; lon: number }>;
}

// 彭城坝真实外轮廓（来自 data/geo_v2.json，面积 3.655 km²，[lat, lon]）
const PENGCHENGBA_BOUNDARY_GPS: Array<[number, number]> = [
  [31.482112, 106.003475],
  [31.480099, 106.012487],
  [31.474243, 106.021714],
  [31.467838, 106.022787],
  [31.462713, 106.015277],
  [31.462347, 106.007767],
  [31.466922, 106.002617],
  [31.471498, 105.997682],
  [31.476988, 105.997682],
];

// 彭城坝东/北外侧嘉陵江江湾参考水道（[lat, lon]）
const JIALING_RIVER_GPS: Array<[number, number]> = [
  [31.4842, 106.0048],
  [31.4818, 106.0138],
  [31.4754, 106.0234],
  [31.4676, 106.0246],
  [31.4614, 106.0176],
];

// 真实 10 站点基准坐标（来自 data/geo_v2.json，用于后端未返回或缺经纬度时兜底）
const REAL_PENGCHENGBA_HUBS: Record<
  string,
  { id: string; name: string; lat: number; lon: number; role: string; dx: number; dy: number; align: CanvasTextAlign }
> = {
  P01: { id: 'P01', name: '砂石码头', lat: 31.477354, lon: 106.012273, role: 'daily', dx: 8, dy: 4, align: 'left' },
  P02: { id: 'P02', name: '遗址台地', lat: 31.479733, lon: 106.009912, role: 'daily', dx: 8, dy: -6, align: 'left' },
  P03: { id: 'P03', name: '蔬菜大棚', lat: 31.464188, lon: 106.016994, role: 'daily', dx: 7, dy: 5, align: 'left' },
  P04: { id: 'P04', name: '彭城镇场镇', lat: 31.464543, lon: 106.013346, role: 'daily', dx: -8, dy: 13, align: 'center' },
  P05: { id: 'P05', name: '五谷台村', lat: 31.469302, lon: 106.009483, role: 'daily', dx: 9, dy: 3, align: 'left' },
  P06: { id: 'P06', name: '圆觉寺村', lat: 31.466373, lon: 106.005621, role: 'daily', dx: -6, dy: 13, align: 'center' },
  P07: { id: 'P07', name: '界牌村', lat: 31.470400, lon: 106.001759, role: 'daily', dx: -8, dy: 11, align: 'right' },
  P08: { id: 'P08', name: '刘家庙村', lat: 31.476073, lon: 105.999827, role: 'daily', dx: 8, dy: -6, align: 'left' },
  P09: { id: 'P09', name: '徐垭村', lat: 31.481563, lon: 106.003904, role: 'daily', dx: 0, dy: -11, align: 'center' },
  P10: { id: 'P10', name: '王家山(备降)', lat: 31.473328, lon: 105.998111, role: 'standby', dx: 8, dy: 4, align: 'left' },
};

const FALLBACK_HUBS: MapHubPoint[] = Object.values(REAL_PENGCHENGBA_HUBS).map((p) => ({
  id: p.id,
  name: p.name,
  lat: p.lat,
  lon: p.lon,
  role: p.role,
}));

export function PengchengbaHoloMapCanvas({
  hubs,
  flights,
  zones,
  activeDronesCount,
  ordersToday,
  title = '彭城坝全域低空航网',
  subtitle = 'GPS实景拓扑',
  showInactiveZones = false,
  selectedZoneId = null,
  rightPills,
  footLeft = '彭城坝实测轮廓 · P01–P10 真实经纬度投影',
  footRight = '低空物流数字孪生实时推演',
}: {
  hubs?: MapHubPoint[];
  flights?: MapActiveFlight[];
  zones?: MapNoFlyZone[];
  activeDronesCount: number;
  ordersToday: number;
  title?: string;
  subtitle?: string;
  showInactiveZones?: boolean;
  selectedZoneId?: string | null;
  rightPills?: Array<{ text: string; tone?: 'cyan' | 'ok' | 'warn' | 'bad' }>;
  footLeft?: string;
  footRight?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hubsRef = useRef(hubs);
  const flightsRef = useRef(flights);
  const zonesRef = useRef(zones);
  const showInactiveRef = useRef(showInactiveZones);
  const selectedZoneRef = useRef(selectedZoneId);
  hubsRef.current = hubs;
  flightsRef.current = flights;
  zonesRef.current = zones;
  showInactiveRef.current = showInactiveZones;
  selectedZoneRef.current = selectedZoneId;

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
      r: 0.7 + Math.random() * 1.3,
      p: Math.random() * Math.PI * 2,
    }));

    // Deterministic luminous micro-parcel / building cluster dots clustered around real GPS hubs
    const parcelClusters: Array<{ lat: number; lon: number; phase: number; warm: boolean }> = [];
    const hubList = Object.values(REAL_PENGCHENGBA_HUBS);
    for (let i = 0; i < hubList.length; i++) {
      const hb = hubList[i];
      const countDots = hb.id === 'P04' || hb.id === 'P05' ? 12 : 6;
      for (let k = 0; k < countDots; k++) {
        const ang = (k / countDots) * Math.PI * 2 + i * 0.7;
        const rad = 0.00055 + ((k * 37 + i * 19) % 10) * 0.00018;
        parcelClusters.push({
          lat: hb.lat + Math.sin(ang) * rad * 0.85,
          lon: hb.lon + Math.cos(ang) * rad * 1.15,
          phase: (i * 1.3 + k * 0.9) % (Math.PI * 2),
          warm: (i + k) % 4 === 0,
        });
      }
    }

    // True metric aspect-ratio projection around Pengchengba center (31.472°N, 106.010°E)
    // with subtle 3D isometric tilt (yTilt = 0.86) for volumetric crystal-slab depth while keeping North-Up GPS accuracy
    const refLat = 31.472;
    const cosLat = Math.cos((refLat * Math.PI) / 180); // ~0.8529
    const yTilt = 0.86;
    const allBoundaryLons = PENGCHENGBA_BOUNDARY_GPS.map(([, lon]) => lon);
    const allBoundaryLats = PENGCHENGBA_BOUNDARY_GPS.map(([lat]) => lat);
    const minLon = Math.min(...allBoundaryLons) - 0.0014;
    const maxLon = Math.max(...allBoundaryLons) + 0.0026;
    const minLat = Math.min(...allBoundaryLats) - 0.0014;
    const maxLat = Math.max(...allBoundaryLats) + 0.0016;
    const spanMetricX = (maxLon - minLon) * cosLat;
    const spanMetricY = (maxLat - minLat) * yTilt;

    const startTs = performance.now();

    const draw = (now: number) => {
      const t = (now - startTs) / 1000;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      // Uniform aspect-preserving fit inside canvas
      const padX = Math.max(20, w * 0.05);
      const padY = Math.max(22, h * 0.06);
      const availW = Math.max(120, w - padX * 2);
      const availH = Math.max(120, h - padY * 2);
      const degScale = Math.min(availW / spanMetricX, availH / spanMetricY);
      const usedW = spanMetricX * degScale;
      const usedH = spanMetricY * degScale;
      const originX = (w - usedW) / 2;
      const originY = (h - usedH) / 2 - 4;

      const geoToPx = (lat: number, lon: number, dy = 0): [number, number] => {
        const px = originX + (lon - minLon) * cosLat * degScale;
        const py = originY + (maxLat - lat) * yTilt * degScale + dy;
        return [px, py];
      };
      const metersToPx = (meters: number) => (meters / 111320) * degScale;

      const mapCenterPx = geoToPx(31.4718, 106.0095);

      // Ambient cosmic nebula aura behind island
      const bg = ctx.createRadialGradient(mapCenterPx[0], mapCenterPx[1] + 8, 18, mapCenterPx[0], mapCenterPx[1] + 8, Math.max(w, h) * 0.6);
      bg.addColorStop(0, 'rgba(0, 229, 255, 0.24)');
      bg.addColorStop(0.45, 'rgba(29, 78, 216, 0.16)');
      bg.addColorStop(1, 'rgba(2, 8, 24, 0)');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // Twinkling background stars
      stars.forEach((s) => {
        const a = 0.22 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2.1 + s.p));
        ctx.fillStyle = `rgba(125, 211, 252, ${a.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
        ctx.fill();
      });

      // 0. Floating Holographic Orbital Telemetry Ring under the island (3D tilted ellipse)
      ctx.save();
      const orbitRx = Math.min(w * 0.46, usedW * 0.64);
      const orbitRy = orbitRx * 0.72;
      ctx.translate(mapCenterPx[0], mapCenterPx[1] + 10);
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.16)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.ellipse(0, 0, orbitRx, orbitRy, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Rotating luminous arc segments around outer halo
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.46)';
      ctx.lineWidth = 1.6;
      for (let k = 0; k < 3; k++) {
        const a0 = t * 0.26 + (k * Math.PI * 2) / 3;
        ctx.beginPath();
        ctx.ellipse(0, 0, orbitRx + 5, orbitRy + 4, 0, a0, a0 + 0.52);
        ctx.stroke();
      }
      ctx.restore();

      // 1. Multi-Strand Luminous Flowing Jialing River Bend Ribbon
      ctx.save();
      const traceRiver = (offsetLon = 0) => {
        ctx.beginPath();
        JIALING_RIVER_GPS.forEach(([lat, lon], idx) => {
          const [rx, ry] = geoToPx(lat, lon + offsetLon);
          if (idx === 0) ctx.moveTo(rx, ry);
          else ctx.lineTo(rx, ry);
        });
      };
      traceRiver(0);
      ctx.strokeStyle = 'rgba(14, 165, 233, 0.24)';
      ctx.lineWidth = 18;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();

      traceRiver(0);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.38)';
      ctx.lineWidth = 7;
      ctx.stroke();

      traceRiver(-0.0004);
      ctx.strokeStyle = 'rgba(125, 249, 255, 0.72)';
      ctx.lineWidth = 1.8;
      ctx.setLineDash([10, 10]);
      ctx.lineDashOffset = -t * 22;
      ctx.stroke();

      traceRiver(0.0005);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 14]);
      ctx.lineDashOffset = -t * 14;
      ctx.stroke();
      ctx.setLineDash([]);

      const [rlx, rly] = geoToPx(31.4766, 106.0242);
      ctx.font = '600 9.5px "Segoe UI", "PingFang SC", sans-serif';
      ctx.fillStyle = 'rgba(125, 249, 255, 0.82)';
      ctx.textAlign = 'right';
      ctx.fillText('嘉陵江湾', Math.min(w - 8, rlx + 12), rly - 4);
      ctx.restore();

      // 2. Real Pengchengba 3D Volumetric Crystal-Slab Boundary (5 extruded strata + vertical facet ribs!)
      const traceBoundary = (dy: number, inset = 0) => {
        ctx.beginPath();
        PENGCHENGBA_BOUNDARY_GPS.forEach(([lat, lon], idx) => {
          const iLat = lat + (31.4718 - lat) * inset;
          const iLon = lon + (106.0095 - lon) * inset;
          const [px, py] = geoToPx(iLat, iLon, dy);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
      };

      // Deep glowing shadow base halo
      ctx.save();
      traceBoundary(18);
      ctx.fillStyle = 'rgba(2, 16, 52, 0.72)';
      ctx.shadowColor = 'rgba(0, 229, 255, 0.35)';
      ctx.shadowBlur = 22;
      ctx.fill();
      ctx.restore();

      // 3 stacked crystal depth strata
      [15, 10, 5].forEach((depth, dIdx) => {
        traceBoundary(depth);
        ctx.fillStyle = dIdx === 0 ? 'rgba(8, 28, 84, 0.78)' : dIdx === 1 ? 'rgba(12, 42, 114, 0.82)' : 'rgba(14, 58, 138, 0.84)';
        ctx.fill();
        ctx.strokeStyle = dIdx === 0 ? 'rgba(37, 99, 235, 0.58)' : 'rgba(56, 189, 248, 0.42)';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      });

      // Vertical glowing crystal side-wall facet ribs connecting top polygon to base slab
      ctx.save();
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.42)';
      ctx.lineWidth = 1;
      PENGCHENGBA_BOUNDARY_GPS.forEach(([lat, lon]) => {
        const [xTop, yTop] = geoToPx(lat, lon, 0);
        const [xBot, yBot] = geoToPx(lat, lon, 15);
        ctx.beginPath();
        ctx.moveTo(xTop, yTop);
        ctx.lineTo(xBot, yBot);
        ctx.stroke();
      });
      ctx.restore();

      // Top glowing crystal map face + clipped real GPS grid, topographic contours, parcel dots & scan wave
      ctx.save();
      traceBoundary(0);
      const mapFill = ctx.createRadialGradient(mapCenterPx[0], mapCenterPx[1] - 12, 10, mapCenterPx[0], mapCenterPx[1], usedW * 0.72);
      mapFill.addColorStop(0, 'rgba(14, 68, 148, 0.86)');
      mapFill.addColorStop(0.55, 'rgba(8, 34, 88, 0.92)');
      mapFill.addColorStop(1, 'rgba(5, 20, 62, 0.94)');
      ctx.fillStyle = mapFill;
      ctx.fill();
      ctx.clip();

      // Nested glowing topographic elevation contour rings inside Pengchengba
      [0.18, 0.38, 0.6].forEach((inset, idx) => {
        traceBoundary(0, inset);
        ctx.strokeStyle = idx === 0 ? 'rgba(0, 229, 255, 0.2)' : 'rgba(56, 189, 248, 0.13)';
        ctx.lineWidth = 0.9;
        ctx.setLineDash(idx === 1 ? [4, 4] : []);
        ctx.stroke();
      });
      ctx.setLineDash([]);

      // Metric lat/lon micro-grid (every ~250m)
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.12)';
      ctx.lineWidth = 0.75;
      const gridStepPx = Math.max(18, metersToPx(250));
      for (let gx = originX; gx < originX + usedW; gx += gridStepPx) {
        ctx.beginPath();
        ctx.moveTo(gx, originY);
        ctx.lineTo(gx, originY + usedH);
        ctx.stroke();
      }
      for (let gy = originY; gy < originY + usedH; gy += gridStepPx) {
        ctx.beginPath();
        ctx.moveTo(originX, gy);
        ctx.lineTo(originX + usedW, gy);
        ctx.stroke();
      }

      // Twinkling village parcel & settlement micro-lights inside the map
      parcelClusters.forEach((dot) => {
        const [dx, dy] = geoToPx(dot.lat, dot.lon);
        const alpha = 0.25 + 0.45 * (0.5 + 0.5 * Math.sin(t * 2.3 + dot.phase));
        ctx.fillStyle = dot.warm ? `rgba(251, 191, 36, ${alpha.toFixed(2)})` : `rgba(125, 249, 255, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(dx, dy, 1.35, 0, Math.PI * 2);
        ctx.fill();
      });

      // Sweeping holographic radar wave across real Pengchengba peninsula
      const sweepX = originX + (((t * 0.22) % 1.4) - 0.2) * usedW;
      const swg = ctx.createLinearGradient(sweepX - 48, 0, sweepX + 48, 0);
      swg.addColorStop(0, 'rgba(0, 229, 255, 0)');
      swg.addColorStop(0.5, 'rgba(0, 255, 215, 0.22)');
      swg.addColorStop(1, 'rgba(0, 229, 255, 0)');
      ctx.fillStyle = swg;
      ctx.fillRect(sweepX - 48, originY, 96, usedH);
      ctx.restore();

      // Bright neon outer Pengchengba boundary outline + double white core highlight
      ctx.save();
      traceBoundary(0);
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 2.4;
      ctx.shadowColor = '#00e5ff';
      ctx.shadowBlur = 14;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(214, 252, 255, 0.72)';
      ctx.lineWidth = 0.9;
      ctx.shadowBlur = 0;
      ctx.stroke();
      ctx.restore();

      // 3. No-Fly Zones (Real GPS overlay + Airspace Command tactical highlight)
      (zonesRef.current || []).forEach((z, zIdx) => {
        const isActive = Boolean(z.active);
        if (!isActive && !showInactiveRef.current) return;
        const isSelected = Boolean(selectedZoneRef.current && selectedZoneRef.current === z.id);
        const pulse = 0.5 + 0.5 * Math.sin(t * 3.2 + zIdx * 1.1);
        let cxZone = 0;
        let cyZone = 0;
        let hasCenter = false;

        ctx.save();
        if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
          let sx = 0;
          let sy = 0;
          let validPts = 0;
          ctx.beginPath();
          z.polygon.forEach((pt, idx) => {
            const plat = Number(Array.isArray(pt) ? pt[0] : pt.lat);
            const plon = Number(Array.isArray(pt) ? pt[1] : pt.lon);
            if (!Number.isFinite(plat) || !Number.isFinite(plon)) return;
            const [zx, zy] = geoToPx(plat, plon);
            if (idx === 0) ctx.moveTo(zx, zy);
            else ctx.lineTo(zx, zy);
            sx += zx;
            sy += zy;
            validPts += 1;
          });
          ctx.closePath();
          if (validPts >= 3) {
            cxZone = sx / validPts;
            cyZone = sy / validPts;
            hasCenter = true;
          }
          ctx.fillStyle = isActive
            ? isSelected
              ? `rgba(244, 63, 94, ${(0.28 + pulse * 0.14).toFixed(2)})`
              : `rgba(244, 63, 94, ${(0.18 + pulse * 0.08).toFixed(2)})`
            : 'rgba(56, 189, 248, 0.09)';
          ctx.fill();
          ctx.strokeStyle = isActive
            ? isSelected
              ? '#fda4af'
              : 'rgba(251, 113, 133, 0.88)'
            : 'rgba(125, 211, 252, 0.45)';
          ctx.lineWidth = isSelected ? 2.2 : 1.4;
          if (isSelected) {
            ctx.shadowColor = isActive ? '#f43f5e' : '#38bdf8';
            ctx.shadowBlur = 12;
          }
          ctx.setLineDash(isSelected ? [6, 3] : [4, 3]);
          ctx.lineDashOffset = -t * 14;
          ctx.stroke();
        } else if (Number.isFinite(Number(z.lat)) && Number.isFinite(Number(z.lon))) {
          const [zx, zy] = geoToPx(Number(z.lat), Number(z.lon));
          cxZone = zx;
          cyZone = zy;
          hasCenter = true;
          const radPx = Math.max(10, metersToPx(Number(z.radiusM || 150)));
          ctx.beginPath();
          ctx.arc(zx, zy, radPx, 0, Math.PI * 2);
          ctx.fillStyle = isActive
            ? isSelected
              ? `rgba(244, 63, 94, ${(0.28 + pulse * 0.14).toFixed(2)})`
              : `rgba(244, 63, 94, ${(0.18 + pulse * 0.08).toFixed(2)})`
            : 'rgba(56, 189, 248, 0.09)';
          ctx.fill();
          ctx.strokeStyle = isActive
            ? isSelected
              ? '#fda4af'
              : 'rgba(251, 113, 133, 0.88)'
            : 'rgba(125, 211, 252, 0.45)';
          ctx.lineWidth = isSelected ? 2.2 : 1.4;
          if (isSelected) {
            ctx.shadowColor = isActive ? '#f43f5e' : '#38bdf8';
            ctx.shadowBlur = 12;
          }
          ctx.setLineDash(isSelected ? [6, 3] : [4, 3]);
          ctx.lineDashOffset = -t * 14;
          ctx.stroke();

          if (isActive && showInactiveRef.current) {
            const waveR = radPx * (0.35 + ((t * 0.65 + zIdx * 0.3) % 1) * 0.65);
            ctx.setLineDash([]);
            ctx.strokeStyle = `rgba(251, 113, 133, ${(1 - waveR / radPx) * 0.55})`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(zx, zy, waveR, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
        ctx.setLineDash([]);

        if (hasCenter && (showInactiveRef.current || isSelected)) {
          if (isSelected) {
            ctx.strokeStyle = isActive ? '#fda4af' : '#7ef9ff';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(cxZone, cyZone, 14, t * 2.2, t * 2.2 + Math.PI * 1.35);
            ctx.stroke();
          }
          ctx.font = isSelected ? '700 10px ui-monospace, Consolas, monospace' : '600 9px ui-monospace, Consolas, monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = isActive ? '#fecdd3' : '#93c5fd';
          ctx.fillText(z.id, cxZone, cyZone + 3);
        }
        ctx.restore();
      });

      // 4. Project ALL 10 Real GPS Hubs (properly converting string DECIMALs via Number() + ensuring P10 standby is included)
      const baseHubs = hubsRef.current && hubsRef.current.length >= 3 ? [...hubsRef.current] : [...FALLBACK_HUBS];
      if (!baseHubs.some((h) => h.id === 'P10')) {
        const p10 = REAL_PENGCHENGBA_HUBS.P10;
        baseHubs.push({ id: p10.id, name: p10.name, lat: p10.lat, lon: p10.lon, role: p10.role });
      }
      const projected = baseHubs.map((p) => {
        const ref = REAL_PENGCHENGBA_HUBS[p.id];
        const parsedLat = Number(p.lat);
        const parsedLon = Number(p.lon);
        const lat = Number.isFinite(parsedLat) && parsedLat > 20 ? parsedLat : ref?.lat ?? refLat;
        const lon = Number.isFinite(parsedLon) && parsedLon > 90 ? parsedLon : ref?.lon ?? 106.01;
        const [px, py] = geoToPx(lat, lon);
        const isMainHub = p.id === 'P04' || p.id === 'P05';
        const isStandby = p.role === 'standby' || p.id === 'P10';
        const cleanName =
          ref?.name ||
          p.name
            .replace(/^彭城坝[·\-]/, '')
            .replace(/村驿站|村聚居|村路口|村空坪|村垭口/g, '村')
            .slice(0, 6);
        return {
          id: p.id,
          name: cleanName,
          lat,
          lon,
          x: px,
          y: py,
          major: isMainHub,
          standby: isStandby,
          dx: ref?.dx ?? 0,
          dy: ref?.dy ?? 13,
          align: ref?.align ?? ('center' as CanvasTextAlign),
        };
      });
      const hubById = new Map(projected.map((p) => [p.id, p]));

      // 5. Real Live Flight Paths & GPS Telemetry Positions from Role B / C Active Drones
      const liveFlights = (flightsRef.current || []).filter((f) =>
        ['takeoff', 'enroute', 'returning', 'hovering', 'landing', 'manual', 'loading', 'awaiting_takeoff', 'awaiting_b'].includes(
          String(f.status || '')
        )
      );
      const activeHubIds = new Set<string>();
      const flightStatusText = (st?: string, stage?: string | null) => {
        if (st === 'manual') return 'D岗手控';
        if (st === 'returning') return '返航中';
        if (st === 'takeoff') return '起飞中';
        if (st === 'landing') return '降落中';
        if (st === 'hovering') return '悬停作业';
        if (st === 'awaiting_b') return '待D确认';
        if (st === 'awaiting_takeoff' || st === 'loading') return '装货待飞';
        return stage === 'to_pickup' ? '前往取货' : '在飞配送';
      };

      const drawLivePolyline = (pts: Array<[number, number]>, color: string, dashed = false) => {
        if (pts.length < 2) return;
        ctx.save();
        // 底层柔和霓虹光晕
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.strokeStyle = `${color}44`;
        ctx.lineWidth = 4.6;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();

        // 主航迹线
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.9;
        if (dashed) {
          ctx.setLineDash([6, 4]);
          ctx.lineDashOffset = -t * 22;
        }
        ctx.stroke();
        ctx.setLineDash([]);

        // 沿真实折线流动的能量脉冲光点
        let totalLen = 0;
        const segLens: number[] = [];
        for (let i = 0; i < pts.length - 1; i++) {
          const sl = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
          segLens.push(sl);
          totalLen += sl;
        }
        if (totalLen > 12) {
          const travel = ((t * 0.48) % 1) * totalLen;
          let acc = 0;
          for (let i = 0; i < segLens.length; i++) {
            if (acc + segLens[i] >= travel || i === segLens.length - 1) {
              const frac = segLens[i] > 0 ? Math.max(0, Math.min(1, (travel - acc) / segLens[i])) : 0;
              const px = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * frac;
              const py = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * frac;
              ctx.fillStyle = '#ffffff';
              ctx.shadowColor = color;
              ctx.shadowBlur = 12;
              ctx.beginPath();
              ctx.arc(px, py, 2.8, 0, Math.PI * 2);
              ctx.fill();
              break;
            }
            acc += segLens[i];
          }
        }
        ctx.restore();
      };

      liveFlights.forEach((f) => {
        if (f.fromId) activeHubIds.add(f.fromId);
        if (f.toId) activeHubIds.add(f.toId);
        const color =
          f.status === 'manual'
            ? '#c084fc'
            : f.status === 'returning'
              ? '#fbbf24'
              : f.detourActive
                ? '#fb923c'
                : f.status === 'awaiting_b' || f.status === 'awaiting_takeoff' || f.status === 'loading'
                  ? '#38bdf8'
                  : '#00ffc8';

        // 优先严格使用后端实际推送的 routeWaypoints（含禁飞区绕飞拐点）；其次使用 legFrom->legTo 或真实起终点站点
        const polyPts: Array<[number, number]> = [];
        if (Array.isArray(f.routeWaypoints) && f.routeWaypoints.length >= 2) {
          for (const wp of f.routeWaypoints) {
            const wLon = Number(wp[0]);
            const wLat = Number(wp[1]);
            if (Number.isFinite(wLat) && Number.isFinite(wLon) && wLat > 20 && wLon > 90) {
              polyPts.push(geoToPx(wLat, wLon));
            }
          }
        } else if (
          Array.isArray(f.legFrom) &&
          Array.isArray(f.legTo) &&
          Number.isFinite(Number(f.legFrom[1])) &&
          Number.isFinite(Number(f.legTo[1]))
        ) {
          polyPts.push(geoToPx(Number(f.legFrom[1]), Number(f.legFrom[0])));
          polyPts.push(geoToPx(Number(f.legTo[1]), Number(f.legTo[0])));
        } else {
          const a = f.fromId ? hubById.get(f.fromId) : undefined;
          const b = f.toId ? hubById.get(f.toId) : undefined;
          if (a && b && a.id !== b.id) {
            polyPts.push([a.x, a.y], [b.x, b.y]);
          }
        }

        const isPendingGround = ['awaiting_b', 'awaiting_takeoff', 'loading'].includes(String(f.status || ''));
        if (polyPts.length >= 2) {
          drawLivePolyline(polyPts, color, isPendingGround || f.status === 'returning');
        }

        const dLat = Number(f.lat);
        const dLon = Number(f.lon);
        if (Number.isFinite(dLat) && Number.isFinite(dLon) && dLat > 20 && dLon > 90) {
          const [dx, dy] = geoToPx(dLat, dLon);
          const ping = (t * 1.15) % 1;
          ctx.save();
          // 动态 GPS 雷达定位扩散波纹
          ctx.strokeStyle = color;
          ctx.globalAlpha = (1 - ping) * 0.85;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(dx, dy, 5 + ping * 14, 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = 1;

          // 按真实航向角绘制航空三角形无人机标
          const rad = ((Number(f.heading || 0) - 90) * Math.PI) / 180;
          ctx.translate(dx, dy);
          ctx.rotate(rad);
          ctx.fillStyle = color;
          ctx.shadowColor = color;
          ctx.shadowBlur = 12;
          ctx.beginPath();
          ctx.moveTo(7, 0);
          ctx.lineTo(-5, -4.4);
          ctx.lineTo(-2.4, 0);
          ctx.lineTo(-5, 4.4);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(0, 0, 1.7, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          // 机号 + 实时执行态胶囊标签
          const tagText = `${f.id} · ${flightStatusText(f.status, f.stage)}`;
          ctx.save();
          ctx.font = '700 9.5px ui-monospace, Consolas, "PingFang SC", sans-serif';
          const tw = ctx.measureText(tagText).width + 10;
          const tx = Math.max(6, Math.min(w - tw - 6, dx + 9));
          const ty = Math.max(8, Math.min(h - 20, dy - 16));
          ctx.fillStyle = 'rgba(4, 18, 42, 0.88)';
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(tx, ty, tw, 15, 3);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#e8fbff';
          ctx.textAlign = 'left';
          ctx.fillText(tagText, tx + 5, ty + 10.5);
          ctx.restore();
        }
      });

      // Focus hub/flight: prioritize active executing drone instead of fake cycling
      const activeFocusFlight = liveFlights.length > 0 ? liveFlights[Math.floor(t / 3.5) % liveFlights.length] : null;
      const spotIdx = activeFocusFlight?.toId
        ? projected.findIndex((p) => p.id === activeFocusFlight.toId)
        : -1;

      // 6. Real Village Hub Beacons + Non-Overlapping Smart Labels (highlight hubs used by real flights)
      projected.forEach((p, idx) => {
        const isSpot = idx === spotIdx || activeHubIds.has(p.id);
        const pulse = (t * 0.78 + idx * 0.23) % 1;
        const ringColor = isSpot
          ? `rgba(95, 255, 224, ${(1 - pulse) * 0.95})`
          : p.major
            ? `rgba(251, 191, 36, ${(1 - pulse) * 0.65})`
            : p.standby
              ? `rgba(192, 132, 252, ${(1 - pulse) * 0.5})`
              : `rgba(0, 229, 255, ${(1 - pulse) * 0.45})`;
        ctx.strokeStyle = ringColor;
        ctx.lineWidth = isSpot ? 1.8 : 1.1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.2 + pulse * (isSpot ? 18 : p.major ? 12 : 8), 0, Math.PI * 2);
        ctx.stroke();

        // Tactical lock reticle only on hubs involved in live flights
        if (isSpot) {
          ctx.save();
          ctx.strokeStyle = 'rgba(95, 255, 224, 0.85)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 9.5, t * 2, t * 2 + Math.PI * 1.45);
          ctx.stroke();
          ctx.restore();
        }

        if (p.major || isSpot) {
          const beamH = isSpot ? 26 : 18;
          const pg = ctx.createLinearGradient(p.x, p.y, p.x, p.y - beamH);
          pg.addColorStop(0, isSpot ? 'rgba(95, 255, 224, 0.9)' : 'rgba(251, 191, 36, 0.75)');
          pg.addColorStop(1, 'rgba(0, 229, 255, 0)');
          ctx.strokeStyle = pg;
          ctx.lineWidth = isSpot ? 2.2 : 1.6;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x, p.y - beamH);
          ctx.stroke();
        }

        ctx.save();
        ctx.fillStyle = isSpot ? '#ffffff' : p.major ? '#fde047' : p.standby ? '#d8b4fe' : '#7ef9ff';
        ctx.shadowColor = isSpot ? '#00ffc8' : p.major ? '#f59e0b' : p.standby ? '#a855f7' : '#00e5ff';
        ctx.shadowBlur = isSpot ? 14 : 7;
        ctx.beginPath();
        ctx.arc(p.x, p.y, isSpot ? 4.2 : p.major ? 3.5 : 2.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();

        // Crisp smart-offset label clamped inside canvas
        const lx = Math.max(8, Math.min(w - 8, p.x + p.dx));
        const ly = Math.max(14, Math.min(h - 10, p.y + p.dy));
        ctx.font = p.major || isSpot ? '700 10.5px "Segoe UI", "PingFang SC", sans-serif' : '500 9.5px "Segoe UI", "PingFang SC", sans-serif';
        ctx.textAlign = p.align;
        ctx.fillStyle = isSpot ? '#ffffff' : p.major ? '#fef08a' : p.standby ? '#e9d5ff' : '#cdeaff';
        ctx.fillText(p.name, lx, ly);
      });

      // 6b. Real-Time Active Flight Telemetry Callout (top-right corner of map)
      {
        ctx.save();
        const cardW = 166;
        const cardH = 42;
        const cxCard = w - cardW - 10;
        const cyCard = 10;
        ctx.fillStyle = 'rgba(4, 18, 44, 0.86)';
        ctx.strokeStyle = activeFocusFlight ? 'rgba(0, 255, 200, 0.58)' : 'rgba(0, 229, 255, 0.36)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(cxCard, cyCard, cardW, cardH, 5);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = activeFocusFlight ? '#00ffc8' : '#38bdf8';
        ctx.fillRect(cxCard + 8, cyCard, 32, 1.8);

        ctx.textAlign = 'left';
        if (activeFocusFlight) {
          const fromName = activeFocusFlight.fromId ? hubById.get(activeFocusFlight.fromId)?.name || activeFocusFlight.fromId : '当前位置';
          const toName = activeFocusFlight.toId ? hubById.get(activeFocusFlight.toId)?.name || activeFocusFlight.toId : '航线空域';
          ctx.font = '700 10px "Segoe UI", "PingFang SC", sans-serif';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(`${activeFocusFlight.id} · ${fromName}→${toName}`.slice(0, 18), cxCard + 9, cyCard + 16);

          const fLat = Number(activeFocusFlight.lat || refLat);
          const fLon = Number(activeFocusFlight.lon || 106.01);
          ctx.font = '500 9px ui-monospace, Consolas, monospace';
          ctx.fillStyle = '#7ef9ff';
          ctx.fillText(`${fLat.toFixed(4)}°N ${fLon.toFixed(4)}°E`, cxCard + 9, cyCard + 32);
        } else {
          ctx.font = '700 10px "Segoe UI", "PingFang SC", sans-serif';
          ctx.fillStyle = '#cdeaff';
          ctx.fillText('实时航迹监测 · 待命中', cxCard + 9, cyCard + 16);
          ctx.font = '500 9px ui-monospace, Consolas, monospace';
          ctx.fillStyle = '#79b8e6';
          ctx.fillText('B/C岗起飞后自动亮出实线', cxCard + 9, cyCard + 32);
        }
        ctx.restore();
      }

      // 7. Subtle North Compass Rose (top-left) & 500m Scale Bar (bottom-left)
      ctx.save();
      const nx = 22;
      const ny = 24;
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.55)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(nx, ny, 10, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#5fffe0';
      ctx.beginPath();
      ctx.moveTo(nx, ny - 8);
      ctx.lineTo(nx + 3, ny + 1);
      ctx.lineTo(nx, ny - 1);
      ctx.lineTo(nx - 3, ny + 1);
      ctx.closePath();
      ctx.fill();
      ctx.font = '700 8.5px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#7ef9ff';
      ctx.fillText('N', nx, ny + 8);

      // 500m real metric scale bar
      const bar500 = Math.max(28, Math.round(metersToPx(500)));
      const sx = 14;
      const sy = h - 12;
      ctx.strokeStyle = 'rgba(126, 204, 255, 0.7)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(sx, sy - 4);
      ctx.lineTo(sx, sy);
      ctx.lineTo(sx + bar500, sy);
      ctx.lineTo(sx + bar500, sy - 4);
      ctx.stroke();
      ctx.font = '600 9px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#7eb8e2';
      ctx.fillText('500m · 3.655km²', sx + bar500 + 6, sy);
      ctx.restore();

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

  const pills = rightPills ?? [
    { text: `在飞 ${activeDronesCount} 架次`, tone: 'cyan' as const },
    { text: `今日 ${ordersToday} 单`, tone: 'ok' as const },
  ];

  return (
    <div className="dv-holo-stage">
      <div className="dv-stage-hud-top" style={{ flexWrap: 'nowrap' }}>
        <div className="dv-stage-tag" style={{ whiteSpace: 'nowrap', minWidth: 0, overflow: 'hidden' }}>
          <span className={`dv-pulse-orb ${showInactiveZones ? 'cyan' : 'green'}`} />
          <b>{title}</b>
          <span style={{ fontSize: 11, color: '#7ab8e6' }}>{subtitle}</span>
        </div>
        <div className="dv-stage-pills" style={{ flexShrink: 0 }}>
          {pills.map((p, idx) => (
            <span key={idx} className={`dv-mini-pill ${p.tone || 'cyan'}`}>
              {p.text}
            </span>
          ))}
        </div>
      </div>
      <canvas ref={canvasRef} className="dv-holo-canvas" />
      <div className="dv-stage-hud-foot">
        <span>{footLeft}</span>
        <span>{footRight}</span>
      </div>
    </div>
  );
}

/* ==================== 9. ROLE B & C · 3D VIEWPORT SCI-FI TACTICAL HUD OVERLAY ==================== */
const COMPASS_STEP_DEG = 15;
const COMPASS_CELL_PX = 38;
const COMPASS_CYCLE_CELLS = 360 / COMPASS_STEP_DEG; // 24 ticks per 360°
const COMPASS_CYCLE_PX = COMPASS_CYCLE_CELLS * COMPASS_CELL_PX; // 912px
const CARDINAL_MAP: Record<number, string> = {
  0: 'N',
  45: 'NE',
  90: 'E',
  135: 'SE',
  180: 'S',
  225: 'SW',
  270: 'W',
  315: 'NW',
};
const COMPASS_TICKS = Array.from({ length: COMPASS_CYCLE_CELLS * 3 }, (_, idx) => {
  const deg = (idx % COMPASS_CYCLE_CELLS) * COMPASS_STEP_DEG;
  const cardinal = CARDINAL_MAP[deg];
  return {
    key: `${idx}-${deg}`,
    deg,
    label: cardinal || String(deg).padStart(3, '0'),
    isCardinal: deg % 90 === 0,
    isIntercardinal: Boolean(cardinal) && deg % 90 !== 0,
  };
});

export function SciFiViewportHud({
  role,
  activeCount = 0,
  alertCount = 0,
  statusText,
}: {
  role: 'D' | 'C';
  activeCount?: number;
  alertCount?: number;
  statusText?: string;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const hdgRef = useRef<HTMLElement | null>(null);
  const activeCountPrevRef = useRef<number>(activeCount);
  const [statPulse, setStatPulse] = useState(false);

  // 在飞架次变化时触发一次数字脉冲弹跳
  useEffect(() => {
    if (activeCountPrevRef.current !== activeCount) {
      activeCountPrevRef.current = activeCount;
      setStatPulse(true);
      const t = window.setTimeout(() => setStatPulse(false), 520);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [activeCount]);

  // 60fps GPU 合成层驱动 360° 电子罗盘带连续平滑滑动 + 实时联动 3D 相机方位角 + 中央航向数字跳动
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const win = window as Window & { __twinCamHeadingDeg?: number };
    const initialCam = Number.isFinite(win.__twinCamHeadingDeg) ? Number(win.__twinCamHeadingDeg) : 30;

    let displayDeg = initialCam;
    let driftDeg = 0;
    let lastTs = performance.now();
    let lastIntDeg = -1;
    let lastCenterIdx = -1;
    let rafId = 0;

    const applyHeading = (degRaw: number) => {
      const deg = ((degRaw % 360) + 360) % 360;
      const track = trackRef.current;
      if (track) {
        // 中间周期起点为 COMPASS_CYCLE_PX；元素宽度 COMPASS_CELL_PX，中心偏移 + COMPASS_CELL_PX / 2
        const centerOffsetPx = COMPASS_CYCLE_PX + (deg / COMPASS_STEP_DEG) * COMPASS_CELL_PX + COMPASS_CELL_PX / 2;
        track.style.transform = `translate3d(${-centerOffsetPx.toFixed(2)}px, 0, 0)`;

        const nearestSlot = Math.round(deg / COMPASS_STEP_DEG) % COMPASS_CYCLE_CELLS;
        const centerDomIdx = COMPASS_CYCLE_CELLS + nearestSlot;
        if (centerDomIdx !== lastCenterIdx) {
          if (lastCenterIdx >= 0 && track.children[lastCenterIdx]) {
            track.children[lastCenterIdx].classList.remove('is-center');
          }
          if (track.children[centerDomIdx]) {
            track.children[centerDomIdx].classList.add('is-center');
          }
          lastCenterIdx = centerDomIdx;
        }
      }

      const intDeg = Math.round(deg) % 360;
      if (intDeg !== lastIntDeg && hdgRef.current) {
        hdgRef.current.textContent = `${String(intDeg).padStart(3, '0')}°`;
        lastIntDeg = intDeg;
      }
    };

    applyHeading(displayDeg);
    if (reduced) return undefined;

    const step = (now: number) => {
      const dt = Math.min(0.06, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      // 柔和的航天巡航扫频（3.6°/s），同时叠加真实 3D 相机旋转方位角
      driftDeg = (driftDeg + dt * 3.6) % 360;
      const camHeading = Number.isFinite(win.__twinCamHeadingDeg) ? Number(win.__twinCamHeadingDeg) : 30;
      const targetDeg = (camHeading + driftDeg) % 360;

      // 最短圆弧角度平滑插值，避免跨越 359° -> 0° 时跳变
      let delta = ((targetDeg - displayDeg + 540) % 360) - 180;
      displayDeg = (displayDeg + delta * Math.min(1, dt * 8.5) + 360) % 360;
      applyHeading(displayDeg);

      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [role]);

  if (typeof document === 'undefined') return null;
  const isB = role === 'D';
  const modeLabel = isB ? 'D 岗 · 装备作业监控沙盘' : 'C 岗 · 智能调度撮合沙盘';

  return (
    <div className={`bc-viewport-hud role-${role.toLowerCase()}`} aria-hidden="true">
      {/* Top-Center Aerospace Compass Tape & Live Telemetry Strip */}
      <div className="bc-hud-compass">
        <span className="bc-hud-compass-laser" />
        <div className="bc-hud-compass-row">
          <span className={`dv-pulse-orb ${alertCount > 0 ? 'amber' : 'cyan'}`} />
          <b className="bc-hud-mode">{modeLabel}</b>
          <span className="bc-hud-sep" />
          <span className="bc-hud-coord">31.472°N · 106.010°E · 彭城坝</span>
          <span className="bc-hud-sep" />
          <span className={`bc-hud-stat ${activeCount > 0 ? 'live' : ''}${statPulse ? ' is-pop' : ''}`}>
            在飞 <em>{activeCount}</em> 架
          </span>
          {statusText && (
            <>
              <span className="bc-hud-sep" />
              <span className={`bc-hud-stat ${alertCount > 0 ? 'warn' : ''}`}>{statusText}</span>
            </>
          )}
        </div>
        <div className="bc-hud-tape-shell">
          <span className="bc-hud-hdg-pill">
            <em>HDG</em>
            <b ref={hdgRef}>030°</b>
          </span>
          <div className="bc-hud-tape">
            <div className="bc-hud-tape-track" ref={trackRef}>
              {COMPASS_TICKS.map((tk) => (
                <span
                  key={tk.key}
                  className={`bc-hud-tick${tk.isCardinal ? ' cardinal' : tk.isIntercardinal ? ' intercardinal' : ''}`}
                >
                  <i className="bc-hud-tick-marks" />
                  <b>{tk.label}</b>
                </span>
              ))}
            </div>
            <i className="bc-hud-caret" />
            <i className="bc-hud-center-beam" />
          </div>
        </div>
      </div>

      {/* Subtle 4-Corner Tactical Reticle Brackets framing open 3D stage */}
      <span className="bc-hud-corner tl" />
      <span className="bc-hud-corner tr" />
      <span className="bc-hud-corner bl" />
      <span className="bc-hud-corner br" />
    </div>
  );
}
