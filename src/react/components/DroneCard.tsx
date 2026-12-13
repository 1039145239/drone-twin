import React from 'react';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { AdminRole } from '../../types/twin';

const KIND_STATUS: Record<string, string> = {
  idle: '待机可接单',
  awaiting_b: '待D确认',
  loading: '装货备飞',
  takeoff: '起飞爬升',
  enroute: '航线巡航',
  hovering: '悬停作业',
  returning: '自动返航',
  landing: '进场降落',
  charging: '充电中',
  manual: 'D岗驾驶中',
  standby: '备降离线',
  fault: '维修/故障',
};

export function DroneCard({ role }: { role: AdminRole }) {
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const bCamMode = useTwinSelector((s) => s.bCamMode);
  const drones = useTwinSelector((s) => s.snapshot?.drones);

  const d = selectedDroneId && drones ? drones.find((x) => x.id === selectedDroneId) || null : null;
  if (!d) return null;

  const spd = Number(d.speedMps || 0);
  const isPickup = d.legTarget === 'pickup';
  const targetDist = isPickup ? d.legDistM : d.distToDestM;
  const targetEta = isPickup ? d.legEtaSec : d.etaSec;

  const rows: Array<[string, string]> = [
    [
      '系统状态',
      (d.manual ? '🔒 D岗驾驶中·锁定' : KIND_STATUS[d.status] || d.status) + (d.isAged ? ' (老年机·远距离降权)' : ''),
    ],
    [
      '剩余电量 / 续航',
      `${Number(d.battery).toFixed(1)}% · ${d.rangeKm ?? ((d.battery / 100) * 36).toFixed(1)} km`,
    ],
    ['电池循环 / 载重', `${d.batteryCycles ?? 80}/300 次 · ${d.maxPayloadKg} kg`],
    ['作业半径', `${Number(d.radiusKm || 12).toFixed(1)} km（A岗同步）`],
    ['累计航程 / 飞行速度', `${d.cumDistM ?? 0} m · ${(spd * 3.6).toFixed(1)} km/h`],
    ['当前定位', `${d.locationName || '巡检空域'} (${d.airspaceZone || '全区'})`],
    [
      '动态单次成本 / 档期',
      `${Number.isFinite(d.unitCost) ? `¥${Number(d.unitCost).toFixed(2)}` : '—'} (本年${d.yearSorties ?? 0}+1架次) · ${d.weeklySlots || '全周'}`,
    ],
  ];

  if (d.planMeta || d.orderId) {
    rows.push(['执飞航线', `${d.planMeta?.fromName || d.fromId || '—'} → ${d.planMeta?.toName || d.toId || '—'}`]);
    rows.push(['目标进度', `${targetDist ?? 0} m · ETA ${targetEta ?? 0}s${isPickup ? ' (取货)' : ''}`]);
  }

  function handleFollow(mode: 'chase' | 'fpv' | null) {
    if (!d) return;
    twinStore.setBCamMode(mode);
    window.dispatchEvent(
      new CustomEvent('twin:follow', {
        detail: mode ? { id: d.id, mode } : { id: null },
      })
    );
  }

  return (
    <div className="sel-box">
      <div className="panel-head" style={{ gap: 6, flexWrap: 'nowrap' }}>
        <h3 className="panel-title" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
          {d.id} · {(d.model || 'T100S').replace(/^DJI\s+/i, '')}
        </h3>
        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="cmd tiny"
            style={{ whiteSpace: 'nowrap' }}
            onClick={() => twinStore.openDroneDetailModal(d.id)}
          >
            档案
          </button>
          <button
            type="button"
            className="cmd tiny"
            style={{ whiteSpace: 'nowrap' }}
            onClick={() => twinStore.pickDrone(null)}
          >
            取消
          </button>
        </div>
      </div>

      {rows.map(([k, v]) => (
        <div key={k} className="kv">
          <span className="k">{k}</span>
          <b className="v">{v}</b>
        </div>
      ))}

      {role === 'C' && (
        <div className="cam-row">
          <button
            type="button"
            className={`cmd tiny${bCamMode === 'chase' ? ' on' : ''}`}
            onClick={() => handleFollow('chase')}
          >
            追尾视角
          </button>
          <button
            type="button"
            className={`cmd tiny${bCamMode === 'fpv' ? ' on' : ''}`}
            onClick={() => handleFollow('fpv')}
          >
            第一人称
          </button>
          {bCamMode && (
            <button type="button" className="cmd tiny" onClick={() => handleFollow(null)}>
              自由视角
            </button>
          )}
        </div>
      )}
    </div>
  );
}
