import React, { useId, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { DroneSnapshot } from '../../types/twin';

const INLINE_QUERY = '(max-width: 1240px), (max-height: 670px)';

function subscribeToLayout(onChange: () => void) {
  const query = window.matchMedia(INLINE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function readInlineLayout() {
  return window.matchMedia(INLINE_QUERY).matches;
}

function clampRatio(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

function formatDist(meters: number | undefined | null) {
  const m = Math.max(0, Math.round(Number(meters || 0)));
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m} m`;
}

function formatEtaCountdown(sec: number): { value: string; unit: string; compact: string } {
  const s = Math.max(1, Math.round(sec));
  if (s < 60) {
    return { value: String(s), unit: 's', compact: `${s}s` };
  }
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  const formatted = `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return { value: formatted, unit: '分:秒', compact: formatted };
}

function formatArrivalClock(etaSec: number): string {
  const arrival = new Date(Date.now() + Math.max(0, Math.round(etaSec)) * 1000);
  return `${String(arrival.getHours()).padStart(2, '0')}:${String(arrival.getMinutes()).padStart(2, '0')}`;
}

function computePowerTelemetry(
  drone: DroneSnapshot,
  airborne: boolean,
  speedMps: number,
  verticalSpeed: number,
  remainingDistM: number
) {
  const modelKey = String(drone.model || '').toLowerCase();
  const packKwh = modelKey.includes('p150') ? 2.4 : modelKey.includes('30') ? 1.9 : 2.2;
  const isCharging = drone.status === 'charging';
  if (isCharging) {
    const chargeKw = 2.8;
    const estFullMin = Math.max(1, Math.ceil((100 - Number(drone.battery || 0)) * 0.28));
    return {
      powerKw: chargeKw,
      loadRatio: clampRatio(chargeKw / 6.5),
      tone: 'charging' as const,
      displayVal: `+${chargeKw.toFixed(2)}`,
      note: `快充补能 · 约 ${estFullMin} 分满电`,
      compact: `+${chargeKw.toFixed(1)}kW`,
    };
  }
  if (!airborne) {
    const standbyKw = 0.18;
    return {
      powerKw: standbyKw,
      loadRatio: 0.06,
      tone: 'idle' as const,
      displayVal: standbyKw.toFixed(2),
      note: remainingDistM > 0
        ? `待机 · 本段约耗 ${Math.max(1, Math.round(drone.preflight?.estBatteryPct ?? (remainingDistM / 36000) * 100))}%`
        : '待机功耗 · 满电36km',
      compact: `${standbyKw.toFixed(2)}kW`,
    };
  }
  const scale = Math.max(0.72, Math.min(1.28, Number(drone.maxPayloadKg || 50) / 50));
  const baseHoverKw = (drone.payloadLoaded ? 4.35 : 3.15) * scale;
  const climbKw = verticalSpeed > 0 ? verticalSpeed * 0.42 : verticalSpeed * 0.1;
  const dragKw = Math.pow(Math.max(0, speedMps) / 12, 2) * 0.88;
  const powerKw = Math.max(1.8, Number((baseHoverKw + climbKw + dragKw).toFixed(2)));
  const drainPerMinPct = (powerKw / packKwh) * (100 / 60);
  const estLegPct = remainingDistM > 0
    ? Math.max(1, Math.round((remainingDistM / 36000) * 100 * (drone.payloadLoaded ? 1.12 : 0.92)))
    : null;
  const tone = powerKw >= 5.2 ? ('high' as const) : ('normal' as const);
  return {
    powerKw,
    loadRatio: clampRatio(powerKw / 6.8),
    tone,
    displayVal: powerKw.toFixed(2),
    note: estLegPct != null
      ? `余段约耗 ${estLegPct}% · ${drainPerMinPct.toFixed(1)}%/min`
      : `实时耗率 ${drainPerMinPct.toFixed(1)}%/min`,
    compact: `${powerKw.toFixed(1)}kW`,
  };
}

function getFlightLeg(drone: DroneSnapshot) {
  if (drone.status === 'returning') return { label: '返航航段', target: drone.homeName || drone.toId, active: true };
  if (drone.stage === 'working' || drone.stage === 'unloaded_wait') {
    return { label: '送达站', target: drone.planMeta?.toName || drone.locationName, active: false };
  }
  if (drone.orderId && drone.legTarget === 'pickup') {
    return { label: '前往取货点', target: drone.planMeta?.fromName, active: true };
  }
  if (drone.orderId) return { label: '前往送达点', target: drone.planMeta?.toName || drone.toId, active: true };
  return { label: '驻停位置', target: drone.locationName, active: false };
}

interface TelemetryProps {
  drone: DroneSnapshot;
  statusLabel: string;
  cruiseKmh: number;
  lowBatteryThreshold: number;
}

interface GaugeProps {
  label: string;
  subCode: string;
  value: string;
  unit: string;
  fraction: number;
  note: string;
  tone: 'power' | 'speed' | 'warning';
  active?: boolean;
}

// 270° 弧形全息航空电子仪表盘（SVG 矢量圆弧 + 刻度环 + 动态扫光外圈 + 能量端球）
const GAUGE_R = 34;
const GAUGE_C = 2 * Math.PI * GAUGE_R;
const GAUGE_ARC = GAUGE_C * 0.75; // 270deg
const GAUGE_TICKS = Array.from({ length: 19 }, (_, idx) => {
  const deg = 135 + idx * 15;
  const rad = (deg * Math.PI) / 180;
  const major = idx % 3 === 0;
  const r1 = major ? 26.2 : 27.6;
  const r2 = 29.8;
  return {
    idx,
    major,
    x1: 44 + Math.cos(rad) * r1,
    y1: 44 + Math.sin(rad) * r1,
    x2: 44 + Math.cos(rad) * r2,
    y2: 44 + Math.sin(rad) * r2,
  };
});

function TelemetryGauge({ label, subCode, value, unit, fraction, note, tone, active = false }: GaugeProps) {
  const gradId = useId();
  const ratio = clampRatio(fraction);
  const filledLen = GAUGE_ARC * ratio;
  const tipDeg = 135 + ratio * 270;
  const tipRad = (tipDeg * Math.PI) / 180;
  const tipX = 44 + Math.cos(tipRad) * GAUGE_R;
  const tipY = 44 + Math.sin(tipRad) * GAUGE_R;

  const stops =
    tone === 'warning'
      ? ['#ff5c6c', '#ffb84d']
      : tone === 'speed'
        ? ['#2563eb', '#00e5ff']
        : ['#00d9ff', '#34f5a8'];

  return (
    <div className={`bt-gauge${active ? ' is-live' : ''}`} data-tone={tone}>
      <div className="bt-tile-top">
        <span className="bt-label">{label}</span>
        <em className="bt-code">{subCode}</em>
      </div>

      <div className="bt-svg-dial">
        <svg viewBox="0 0 88 88" className="bt-dial-svg" aria-hidden="true">
          <defs>
            <linearGradient id={gradId} x1="0%" y1="100%" x2="100%" y2="0%">
              <stop offset="0%" stopColor={stops[0]} />
              <stop offset="100%" stopColor={stops[1]} />
            </linearGradient>
          </defs>

          {/* 慢速旋转的外围量子虚线环 */}
          <circle
            cx="44"
            cy="44"
            r="40.5"
            className={`bt-dial-orbit${active ? ' fast' : ''}`}
          />

          {/* 精细 19 刻度辐射表盘 */}
          {GAUGE_TICKS.map((tk) => (
            <line
              key={tk.idx}
              x1={tk.x1}
              y1={tk.y1}
              x2={tk.x2}
              y2={tk.y2}
              className={tk.major ? 'bt-tick major' : 'bt-tick'}
            />
          ))}

          {/* 270° 轨道底环 */}
          <circle
            cx="44"
            cy="44"
            r={GAUGE_R}
            className="bt-arc-track"
            strokeDasharray={`${GAUGE_ARC} ${GAUGE_C}`}
            transform="rotate(135 44 44)"
          />

          {/* 270° 发光进度圆弧 */}
          <circle
            cx="44"
            cy="44"
            r={GAUGE_R}
            className="bt-arc-fill"
            stroke={`url(#${gradId})`}
            strokeDasharray={`${filledLen} ${GAUGE_C}`}
            transform="rotate(135 44 44)"
          />

          {/* 弧形前端实时能量光球 */}
          {ratio > 0.01 && (
            <g className="bt-arc-tip">
              <circle cx={tipX} cy={tipY} r="4.6" className="bt-tip-halo" />
              <circle cx={tipX} cy={tipY} r="2.2" className="bt-tip-core" />
            </g>
          )}
        </svg>

        <span className="bt-dial-reading">
          <b>{value}</b>
          <small>{unit}</small>
        </span>
      </div>

      <span className="bt-note">{note}</span>
    </div>
  );
}

export function BDroneTelemetry({ drone, statusLabel, cruiseKmh, lowBatteryThreshold }: TelemetryProps) {
  const inline = useSyncExternalStore(subscribeToLayout, readInlineLayout);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const isExpanded = expanded ?? !inline;
  const headingId = useId();
  const readingsId = useId();
  const battery = Number(drone.battery || 0);
  const lowBattery = battery < lowBatteryThreshold;
  const speedMps = Number(drone.speedMps || 0);
  const speedKmh = speedMps * 3.6;
  const altitude = Number(drone.alt || 0);
  const verticalSpeed = Number(drone.vz || 0);
  const heading = ((Number(drone.heading || 0) % 360) + 360) % 360;
  const headingText = String(Math.round(heading) % 360).padStart(3, '0');
  const altitudeRatio = clampRatio(altitude / 150);
  const altitudeStyle = { '--bt-level': altitudeRatio } as React.CSSProperties;
  const headingStyle = { '--bt-heading': `${heading}deg` } as React.CSSProperties;
  const warning = drone.status === 'fault' || drone.offRoute || drone.landed || !drone.hatchLocked;
  const airborne = ['takeoff', 'enroute', 'returning', 'hovering', 'landing', 'manual'].includes(drone.status) || altitude > 1;
  const climbTrend = verticalSpeed > 0.2 ? 'up' : verticalSpeed < -0.2 ? 'down' : 'flat';
  const stateLabel = drone.offRoute ? '空域告警'
    : drone.landed ? '备降离线'
    : drone.paused ? '已暂停'
    : drone.status === 'awaiting_takeoff' && drone.legTarget === 'pickup' ? '取货待起飞'
    : statusLabel;
  const leg = getFlightLeg(drone);
  const rangeKm = Number(drone.rangeKm ?? battery * 0.36);
  const healthScore = Number(drone.healthScore ?? 95);
  const remainingDistM = Math.max(
    0,
    Number(
      drone.legTarget === 'pickup'
        ? (drone.legDistM || drone.distToPickupM || 0)
        : (drone.legDistM || drone.distToDestM || 0)
    )
  );
  const rawEtaSec = Number(
    drone.legTarget === 'pickup'
      ? (drone.legEtaSec || 0)
      : (drone.legEtaSec || drone.etaSec || 0)
  );
  const effectiveEtaSec = rawEtaSec > 0
    ? rawEtaSec
    : (airborne && leg.active && remainingDistM > 0 && speedMps > 0.4)
      ? Math.max(1, Math.round(remainingDistM / (speedMps * 4.2)))
      : 0;
  const hasLiveEta = airborne && leg.active && effectiveEtaSec > 0;
  const etaParts = hasLiveEta ? formatEtaCountdown(effectiveEtaSec) : null;
  const arrivalClock = hasLiveEta ? formatArrivalClock(effectiveEtaSec) : null;
  const waitingTakeoff = ['awaiting_takeoff', 'awaiting_b', 'loading'].includes(drone.status);
  const etaDisplayValue = etaParts ? etaParts.value : waitingTakeoff ? '待起飞' : '--:--';
  const etaDisplayUnit = etaParts ? etaParts.unit : '';
  const etaNote = hasLiveEta
    ? `预计 ${arrivalClock} 抵 · 剩 ${formatDist(remainingDistM)}`
    : waitingTakeoff && remainingDistM > 0
      ? `待放行 · 航距 ${formatDist(remainingDistM)}`
      : drone.status === 'hovering'
        ? '已抵目标点 · 作业悬停中'
        : '当前无在飞航段';
  const etaCompact = etaParts ? etaParts.compact : waitingTakeoff ? '待飞' : '--';
  const power = computePowerTelemetry(drone, airborne, speedMps, verticalSpeed, remainingDistM);
  const powerBarStyle = { '--bt-level': power.loadRatio } as React.CSSProperties;

  const card = (
    <section
      className={`b-telemetry${inline ? ' b-telemetry-inline' : ' b-telemetry-float'}${airborne ? ' is-airborne' : ''}${warning ? ' is-warning' : ''}`}
      aria-labelledby={headingId}
    >
      {/* 四角全息激光折角装饰 */}
      <span className="bt-corner tl" aria-hidden="true" />
      <span className="bt-corner tr" aria-hidden="true" />
      <span className="bt-corner bl" aria-hidden="true" />
      <span className="bt-corner br" aria-hidden="true" />
      <span className="bt-scan-bottom" aria-hidden="true" />

      <div className="bt-header">
        <div className="bt-header-title">
          <span className={`bt-live-beacon${warning ? ' warn' : airborne ? ' live' : ''}`} aria-hidden="true" />
          <h3 id={headingId}>机载遥测与载荷状态</h3>
          <span className="bt-eq" aria-hidden="true" title="10Hz 遥测链路在线">
            <i />
            <i />
            <i />
            <i />
          </span>
        </div>
        <button
          type="button"
          className="bt-toggle"
          aria-controls={readingsId}
          aria-expanded={isExpanded}
          onClick={() => setExpanded(!isExpanded)}
        >
          {isExpanded ? '收起' : '展开'}<i aria-hidden="true" />
        </button>
      </div>

      <div className="bt-identity">
        <div className="bt-airframe">
          <strong>{drone.id}</strong>
          <span>{(drone.model || 'DJI T100S').replace(/^DJI\s+/i, '')}</span>
        </div>
        <span className="bt-state" data-warning={warning} data-airborne={airborne}>
          <i aria-hidden="true" />{stateLabel}
        </span>
      </div>

      <div className={`bt-leg${leg.active ? ' is-flowing' : ''}`}>
        <span className="bt-leg-tag">{leg.label}</span>
        <b>{leg.target || '—'}</b>
        {leg.active && <span className="bt-leg-stream" aria-hidden="true" />}
      </div>

      {!isExpanded && (
        <div className="bt-compact">
          <span data-warning={lowBattery}>电量 <b>{battery.toFixed(1)}%</b></span>
          <span>高度 <b>{altitude.toFixed(1)} m</b></span>
          <span>速度 <b>{speedKmh.toFixed(1)} km/h</b></span>
          <span>能耗 <b>{power.compact}</b></span>
          <span>ETA <b>{etaCompact}</b></span>
          {!drone.hatchLocked && <span data-warning="true"><b>吊钩未锁</b></span>}
        </div>
      )}

      <div className="bt-readings" id={readingsId} hidden={!isExpanded}>
        <div className="bt-grid">
          <TelemetryGauge
            label="动力电量"
            subCode="SOC"
            value={battery.toFixed(1)}
            unit="%"
            fraction={battery / 100}
            note={lowBattery ? '⚠ 低电预警' : `续航 ${rangeKm.toFixed(1)} km`}
            tone={lowBattery ? 'warning' : 'power'}
            active={drone.status === 'charging' || airborne}
          />
          <TelemetryGauge
            label="水平速度"
            subCode="GS"
            value={speedKmh.toFixed(1)}
            unit="km/h"
            fraction={speedKmh / Math.max(1, cruiseKmh)}
            note={`${speedMps.toFixed(1)} m/s · 巡航 ${Math.round(cruiseKmh)}`}
            tone="speed"
            active={speedMps > 0.4}
          />

          {/* 相对高度全息能量梯尺 */}
          <div className={`bt-tile bt-altitude trend-${climbTrend}`} style={altitudeStyle}>
            <div className="bt-tile-top">
              <span className="bt-label">相对高度</span>
              <em className="bt-code">AGL</em>
            </div>
            <div className="bt-tile-reading">
              <b>{altitude.toFixed(1)}</b>
              <small>m</small>
              <span className={`bt-trend-arrow ${climbTrend}`} aria-hidden="true">
                {climbTrend === 'up' ? '▲' : climbTrend === 'down' ? '▼' : '●'}
              </span>
            </div>
            <div className="bt-altitude-track" aria-hidden="true">
              <i />
              <span className="bt-altitude-glow" />
            </div>
            <span className="bt-note">
              升降 {verticalSpeed > 0 ? '+' : ''}{verticalSpeed.toFixed(1)} m/s
            </span>
          </div>

          {/* 机头航向 360° 全息航空电子罗盘 */}
          <div className="bt-tile bt-heading">
            <div className="bt-tile-top">
              <span className="bt-label">机头航向</span>
              <em className="bt-code">HDG</em>
            </div>
            <div className="bt-heading-body">
              <div>
                <div className="bt-tile-reading">
                  <b>{headingText}</b>
                  <small>°</small>
                </div>
                <span className="bt-note">
                  {heading >= 337.5 || heading < 22.5 ? '正北 N'
                    : heading < 67.5 ? '东北 NE'
                    : heading < 112.5 ? '正东 E'
                    : heading < 157.5 ? '东南 SE'
                    : heading < 202.5 ? '正南 S'
                    : heading < 247.5 ? '西南 SW'
                    : heading < 292.5 ? '正西 W'
                    : '西北 NW'}
                </span>
              </div>
              <div className="bt-rose" aria-hidden="true" style={headingStyle}>
                <span className="bt-rose-radar" />
                <span className="bt-rose-n">N</span>
                <span className="bt-rose-ring" />
                <i className="bt-rose-needle" />
                <em className="bt-rose-hub" />
              </div>
            </div>
          </div>

          {/* 实时能耗全息功率计 */}
          <div className={`bt-tile bt-energy tone-${power.tone}`} style={powerBarStyle}>
            <div className="bt-tile-top">
              <span className="bt-label">实时能耗</span>
              <em className="bt-code">PWR</em>
            </div>
            <div className="bt-tile-reading">
              <b>{power.displayVal}</b>
              <small>kW</small>
            </div>
            <div className="bt-energy-track" aria-hidden="true">
              <i />
            </div>
            <span className="bt-note" title={power.note}>
              {power.note}
            </span>
          </div>

          {/* 预计到达倒计时 HUD */}
          <div className={`bt-tile bt-eta${hasLiveEta ? ' is-live' : ''}`}>
            <div className="bt-tile-top">
              <span className="bt-label">预计到达</span>
              <em className="bt-code">ETA</em>
            </div>
            <div className="bt-tile-reading">
              <b className={!etaParts ? 'is-muted' : ''}>{etaDisplayValue}</b>
              {etaDisplayUnit && <small>{etaDisplayUnit}</small>}
            </div>
            <div className={`bt-eta-track${hasLiveEta ? ' is-flowing' : ''}`} aria-hidden="true">
              <i />
            </div>
            <span className="bt-note" title={etaNote}>
              {etaNote}
            </span>
          </div>
        </div>

        {/* 载荷与电磁锁止全息状态舱 */}
        <div className="bt-cargo">
          <div className={`bt-cargo-pod${drone.payloadLoaded ? ' is-loaded' : ''}`} data-active={drone.payloadLoaded}>
            <span className="bt-pod-sheen" aria-hidden="true" />
            <div className="bt-pod-ico-wrap" aria-hidden="true">
              <svg viewBox="0 0 24 24" className="bt-pod-svg" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v3" />
                <path d="M5 9.5 12 6l7 3.5v7L12 20l-7-3.5z" />
                <path d="M5 9.5 12 13l7-3.5" />
                <path d="M12 13v7" />
              </svg>
              {drone.payloadLoaded && <i className="bt-pod-ping" />}
            </div>
            <span className="bt-pod-copy">
              <small>吊挂载荷</small>
              <b>{drone.payloadLoaded ? '已挂载 · 在运' : '空载待命'}</b>
              <em className="bt-pod-sub">上限 {drone.maxPayloadKg || 50} kg</em>
            </span>
          </div>

          <div
            className={`bt-cargo-pod${!drone.hatchLocked ? ' is-unlocked' : ' is-locked'}`}
            data-warning={!drone.hatchLocked}
          >
            <span className="bt-pod-sheen" aria-hidden="true" />
            <div className="bt-pod-ico-wrap" aria-hidden="true">
              <svg viewBox="0 0 24 24" className="bt-pod-svg" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <rect x="5" y="11" width="14" height="9" rx="2" />
                <path
                  d={drone.hatchLocked ? 'M8 11V7a4 4 0 0 1 8 0v4' : 'M8 11V7a4 4 0 0 1 7.4-2.1'}
                  className="bt-shackle-path"
                />
                <circle cx="12" cy="15.5" r="1.2" fill="currentColor" />
              </svg>
              <i className="bt-pod-ping" />
            </div>
            <span className="bt-pod-copy">
              <small>舱门 / 吊钩锁</small>
              <b>{drone.hatchLocked ? '双保险已锁' : '⚠ 未锁止'}</b>
              <em className="bt-pod-sub">{drone.hatchLocked ? 'LOCKED' : 'UNLOCKED'}</em>
            </span>
          </div>
        </div>

        {/* 航电子系统实时健康心跳条 */}
        <div className="bt-subsys-strip" aria-label="航电子系统链路状态">
          <span className="bt-subsys-item ok"><i />飞控</span>
          <span className="bt-subsys-item ok"><i />RTK</span>
          <span className={`bt-subsys-item ${drone.offRoute ? 'bad' : 'ok'}`}><i />空域</span>
          <span className={`bt-subsys-item ${healthScore < 75 ? 'warn' : 'ok'}`}><i />健康 {healthScore.toFixed(0)}</span>
        </div>

        <details className="bt-details">
          <summary>定位与航程参数</summary>
          <dl>
            <div><dt>经度</dt><dd>{drone.lon.toFixed(6)}°</dd></div>
            <div><dt>纬度</dt><dd>{drone.lat.toFixed(6)}°</dd></div>
            <div><dt>距常驻站</dt><dd>{formatDist(drone.stationDistM)}</dd></div>
            <div><dt>累计航程</dt><dd>{formatDist(drone.cumDistM)}</dd></div>
            <div><dt>瞬时功耗</dt><dd>{power.displayVal} kW</dd></div>
            <div><dt>预计到达</dt><dd>{hasLiveEta ? `${etaParts!.compact} (${arrivalClock})` : etaNote}</dd></div>
          </dl>
        </details>
      </div>
    </section>
  );

  return inline ? card : createPortal(card, document.body);
}
