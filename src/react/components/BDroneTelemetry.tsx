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
  return Math.min(1, Math.max(0, value));
}

function getFlightLeg(drone: DroneSnapshot) {
  if (drone.status === 'returning') return { label: '返航', target: drone.homeName || drone.toId };
  if (drone.stage === 'working' || drone.stage === 'unloaded_wait') {
    return { label: '送达站', target: drone.planMeta?.toName || drone.locationName };
  }
  if (drone.orderId && drone.legTarget === 'pickup') {
    return { label: '前往取货点', target: drone.planMeta?.fromName };
  }
  if (drone.orderId) return { label: '前往送达点', target: drone.planMeta?.toName || drone.toId };
  return { label: '当前位置', target: drone.locationName };
}

interface TelemetryProps {
  drone: DroneSnapshot;
  statusLabel: string;
  cruiseKmh: number;
  lowBatteryThreshold: number;
}

interface GaugeProps {
  label: string;
  value: string;
  unit: string;
  fraction: number;
  note: string;
  tone: 'power' | 'speed' | 'warning';
}

function TelemetryGauge({ label, value, unit, fraction, note, tone }: GaugeProps) {
  const style = { '--bt-value': `${clampRatio(fraction) * 270}deg` } as React.CSSProperties;
  return (
    <div className="bt-gauge" data-tone={tone}>
      <span className="bt-label">{label}</span>
      <div className="bt-dial" style={style}>
        <span className="bt-dial-reading"><b>{value}</b><small>{unit}</small></span>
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
  const battery = Number(drone.battery);
  const lowBattery = battery < lowBatteryThreshold;
  const speedKmh = Number(drone.speedMps || 0) * 3.6;
  const altitude = Number(drone.alt || 0);
  const verticalSpeed = Number(drone.vz || 0);
  const heading = ((Number(drone.heading || 0) % 360) + 360) % 360;
  const headingText = String(Math.round(heading) % 360).padStart(3, '0');
  const altitudeStyle = { '--bt-level': clampRatio(altitude / 150) } as React.CSSProperties;
  const headingStyle = { '--bt-heading': `${heading}deg` } as React.CSSProperties;
  const warning = drone.status === 'fault' || drone.offRoute || drone.landed || !drone.hatchLocked;
  const stateLabel = drone.offRoute ? '空域告警'
    : drone.landed ? '备降离线'
    : drone.paused ? '已暂停'
    : drone.status === 'awaiting_takeoff' && drone.legTarget === 'pickup' ? '取货待起飞'
    : statusLabel;
  const leg = getFlightLeg(drone);

  const card = (
    <section className={`b-telemetry${inline ? ' b-telemetry-inline' : ' b-telemetry-float'}`} aria-labelledby={headingId}>
      <div className="bt-header">
        <h3 id={headingId}>机载遥测与载荷状态</h3>
        <button
          type="button"
          className="bt-toggle"
          aria-controls={readingsId}
          aria-expanded={isExpanded}
          onClick={() => setExpanded(!isExpanded)}
        >
          {isExpanded ? '收起仪表' : '展开仪表'}<i aria-hidden="true" />
        </button>
      </div>

      <div className="bt-identity">
        <div className="bt-airframe">
          <strong>{drone.id}</strong>
          <span>{drone.model}</span>
        </div>
        <span className="bt-state" data-warning={warning}>
          <i aria-hidden="true" />{stateLabel}
        </span>
      </div>
      <div className="bt-leg">
        <span>{leg.label}</span>
        <b>{leg.target || '—'}</b>
      </div>

      {!isExpanded && (
        <div className="bt-compact">
          <span data-warning={lowBattery}>电量 <b>{battery.toFixed(1)}%</b></span>
          <span>高度 <b>{altitude.toFixed(1)} m</b></span>
          <span>速度 <b>{speedKmh.toFixed(1)} km/h</b></span>
          {!drone.hatchLocked && <span data-warning="true"><b>吊钩未锁</b></span>}
        </div>
      )}

      <div className="bt-readings" id={readingsId} hidden={!isExpanded}>
        <div className="bt-grid">
          <TelemetryGauge
            label="动力电量"
            value={battery.toFixed(1)}
            unit="%"
            fraction={battery / 100}
            note={lowBattery ? '低电量' : `续航 ${Number(drone.rangeKm ?? battery * 0.09).toFixed(1)} km`}
            tone={lowBattery ? 'warning' : 'power'}
          />
          <TelemetryGauge
            label="水平速度"
            value={speedKmh.toFixed(1)}
            unit="km/h"
            fraction={speedKmh / cruiseKmh}
            note={`${Number(drone.speedMps || 0).toFixed(1)} m/s · 基准 ${Math.round(cruiseKmh)} km/h`}
            tone="speed"
          />
          <div className="bt-tile bt-altitude" style={altitudeStyle}>
            <span className="bt-label">相对高度</span>
            <div className="bt-tile-reading"><b>{altitude.toFixed(1)}</b><small>m</small></div>
            <div className="bt-altitude-track" aria-hidden="true"><i /></div>
            <span className="bt-note">升降 {verticalSpeed > 0 ? '+' : ''}{verticalSpeed.toFixed(1)} m/s</span>
          </div>
          <div className="bt-tile bt-heading">
            <span className="bt-label">机头航向</span>
            <div className="bt-tile-reading"><b>{headingText}</b><small>°</small></div>
            <div className="bt-rose" aria-hidden="true" style={headingStyle}><span>N</span><i /></div>
          </div>
        </div>

        <div className="bt-cargo">
          <div data-active={drone.payloadLoaded}>
            <i className="bt-cargo-icon" aria-hidden="true" />
            <span><small>载荷</small><b>{drone.payloadLoaded ? '已挂载' : '空载'}</b></span>
          </div>
          <div data-warning={!drone.hatchLocked}>
            <i className="bt-lock-icon" aria-hidden="true" />
            <span><small>舱门 / 吊钩锁</small><b>{drone.hatchLocked ? '已锁定' : '未锁定'}</b></span>
          </div>
        </div>

        <details className="bt-details">
          <summary>定位与航程</summary>
          <dl>
            <div><dt>经度</dt><dd>{drone.lon.toFixed(6)}°</dd></div>
            <div><dt>纬度</dt><dd>{drone.lat.toFixed(6)}°</dd></div>
            <div><dt>距常驻站</dt><dd>{drone.stationDistM ?? 0} m</dd></div>
            <div><dt>累计航程</dt><dd>{drone.cumDistM ?? 0} m</dd></div>
          </dl>
        </details>
      </div>
    </section>
  );

  return inline ? card : createPortal(card, document.body);
}
