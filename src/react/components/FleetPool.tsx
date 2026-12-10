import React from 'react';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { DroneSnapshot } from '../../types/twin';

const KIND_STATUS: Record<string, string> = {
  idle: '待机可接单',
  awaiting_b: '待B确认',
  awaiting_takeoff: '装货待起飞',
  awaiting_return: '卸货待返航',
  loading: '装货备飞',
  takeoff: '起飞爬升',
  enroute: '航线巡航',
  hovering: '悬停作业',
  returning: '自动返航',
  landing: '缓降接地',
  charging: '充电中',
  manual: 'B岗驾驶中',
  standby: '备降离线',
  fault: '检修冻结/故障',
};

type BucketKey = 'green' | 'blue' | 'yellow' | 'gray' | 'red';

const PALETTE: Array<[BucketKey, string, string]> = [
  ['green', '#2be08a', '待机'],
  ['blue', '#28d7ff', '作业中'],
  ['yellow', '#ffb020', '充电/老年'],
  ['gray', '#7a8699', '占用/离线'],
  ['red', '#ff4d5e', '维修/故障'],
];

function classifyPoolBucket(d: DroneSnapshot): BucketKey {
  if (d.status === 'fault' || d.landed || d.maintenanceFrozen || d.faultFrozen) return 'red';
  if (
    ['loading', 'takeoff', 'enroute', 'hovering', 'returning', 'landing', 'awaiting_b', 'awaiting_takeoff', 'awaiting_return', 'manual'].includes(
      d.status
    )
  ) {
    return 'blue';
  }
  if (d.status === 'standby' || (d.reviewStatus && d.reviewStatus !== 'approved')) return 'gray';
  if (d.status === 'charging' || d.isAged) return 'yellow';
  return 'green';
}

const EMPTY_DRONES: DroneSnapshot[] = [];

export function FleetPool({ onPick }: { onPick?: (id: string) => void }) {
  const rawList = useTwinSelector((s) => s.snapshot?.drones) ?? EMPTY_DRONES;
  const isMeltdown = useTwinSelector((s) => Boolean(s.snapshot?.weatherMeltdown?.active));
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const handlePick = onPick ?? ((id: string) => twinStore.pickDrone(id));

  const list = rawList.filter((d) => !d.reviewStatus || d.reviewStatus === 'approved');
  const pendingReviewCnt = rawList.length - list.length;

  const buckets: Record<BucketKey, number> = { green: 0, blue: 0, gray: 0, yellow: 0, red: 0 };
  for (const d of list) buckets[isMeltdown ? 'red' : classifyPoolBucket(d)]++;
  const total = Math.max(1, list.length);

  return (
    <>
      <h3 className="panel-title">
        运力池 · 当前接入 {list.length} 架{pendingReviewCnt > 0 ? ` (${pendingReviewCnt}待审)` : ''}
      </h3>
      {!list.length ? (
        <div className="muted small">暂无运力</div>
      ) : (
        <>
          <div className="pool-summary">
            <div className="pool-bar">
              {PALETTE.map(([k, color]) =>
                buckets[k] ? (
                  <i
                    key={k}
                    style={{
                      width: `${((buckets[k] / total) * 100).toFixed(1)}%`,
                      background: color,
                      display: 'block',
                      height: '100%',
                    }}
                  />
                ) : null
              )}
            </div>
            <div className="pool-counts">
              {PALETTE.map(([k, color, label]) => (
                <span key={k}>
                  <i style={{ background: color }} />
                  {label} <b>{buckets[k]}</b>
                </span>
              ))}
            </div>
          </div>

          {list.map((d) => {
            const bucket: BucketKey = isMeltdown ? 'red' : classifyPoolBucket(d);
            const isLocked = d.manual || d.status === 'manual';
            const dotColor =
              bucket === 'green'
                ? '#2be08a'
                : bucket === 'blue'
                  ? '#28d7ff'
                  : bucket === 'yellow'
                    ? '#ffb020'
                    : bucket === 'red'
                      ? '#ff4d5e'
                      : '#7a8699';
            const rangeKm = d.rangeKm ?? ((d.battery / 100) * 36).toFixed(1);

            return (
              <div
                key={d.id}
                className={
                  'unit-card' +
                  (selectedDroneId === d.id ? ' picked' : '') +
                  (bucket === 'blue' ? ' is-active-flight' : '') +
                  (bucket === 'red' ? ' is-alert-unit' : '') +
                  (isMeltdown ? ' meltdown-locked' : '') +
                  (d.isAged && !isLocked && !isMeltdown ? ' aged-row' : '') +
                  (isLocked ? ' locked-row' : '')
                }
                onClick={() => handlePick(d.id)}
              >
                <div className="unit-top">
                  <i
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      background: dotColor,
                      boxShadow: `0 0 8px ${dotColor}`,
                      flexShrink: 0,
                    }}
                  />
                  <b style={{ fontSize: 11.5, color: '#eaf6ff' }}>
                    {d.id} · {(d.model || 'T100S').replace('DJI ', '')}
                  </b>
                  {isMeltdown ? (
                    <span className="badge bad">
                      {d.status === 'returning' ? '🔴 熔断返航·就近降落' : '🔒 气象熔断·红锁'}
                    </span>
                  ) : isLocked ? (
                    <span className="badge warn">🔒 B岗驾驶中·锁定</span>
                  ) : (
                    <span className={`badge ${bucket === 'red' ? 'bad' : bucket === 'blue' ? 'info' : d.isAged ? 'warn' : 'ok'}`}>
                      {KIND_STATUS[d.status] || d.status}
                    </span>
                  )}
                </div>
                {d.isAged && (
                  <div className="unit-sub" style={{ marginTop: 3 }}>
                    <span className="badge warn" style={{ fontSize: 10, padding: '1px 6px' }}>
                      ⚠ 老年机 · 远距离降权
                    </span>
                    <span style={{ color: '#ffd27a', fontSize: 10.5 }}>
                      电池循环 <b>{d.batteryCycles}/300</b>（&gt;60%）
                    </span>
                  </div>
                )}
                <div className="unit-sub">
                  <span>
                    载重 <b>{d.maxPayloadKg || 50}kg</b>
                  </span>
                  <span>
                    电量 <b>{Math.round(d.battery)}%</b> · 续航 <b>{rangeKm}km</b>
                  </span>
                </div>
                <div className="unit-sub">
                  <span>📍 {d.locationName || d.homeName || '机巢'}</span>
                  <span>🗓 {d.weeklySlots || '全周'}</span>
                </div>
              </div>
            );
          })}
        </>
      )}
    </>
  );
}
