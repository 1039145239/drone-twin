import React from 'react';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { useCPoolState } from '../store/cPoolStage';
import type { DroneSnapshot } from '../../types/twin';

const KIND_STATUS: Record<string, string> = {
  idle: '待机可接单',
  awaiting_b: '待D确认',
  awaiting_takeoff: '装货待起飞',
  awaiting_return: '卸货待返航',
  loading: '装货备飞',
  takeoff: '起飞爬升',
  enroute: '航线巡航',
  hovering: '悬停作业',
  returning: '自动返航',
  landing: '缓降接地',
  charging: '充电中',
  manual: 'D岗驾驶中',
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

interface FleetPoolProps {
  nearby?: string[];
  onPick?: (id: string) => void;
  stagedForC?: boolean;
  onTriggerImport?: () => void;
  onTriggerRuleBase?: () => void;
}

export function FleetPool({
  nearby = [],
  onPick,
  stagedForC = false,
  onTriggerImport,
  onTriggerRuleBase,
}: FleetPoolProps) {
  const rawList = useTwinSelector((s) => s.snapshot?.drones) ?? EMPTY_DRONES;
  const isMeltdown = useTwinSelector((s) => Boolean(s.snapshot?.weatherMeltdown?.active));
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const cPool = useCPoolState();
  const rawCard = React.useRef<HTMLDivElement>(null);
  const latest = cPool.importedIds.at(-1);
  React.useEffect(() => {
    if (stagedForC && cPool.stage === 'raw' && latest) {
      rawCard.current?.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }
  }, [latest, stagedForC, cPool.stage]);
  const handlePick = onPick ?? ((id: string) => twinStore.pickDrone(id));

  const approvedList = rawList.filter((d) => !d.reviewStatus || d.reviewStatus === 'approved');
  const pendingReviewCnt = rawList.length - approvedList.length;

  // C 岗三层动态建池视图（空池 -> 导入建档基础档案 -> 规则底座五色动态成型）
  if (stagedForC && nearby.length) {
    return <>
      <h3 className="panel-title">邻近备选运力 · {nearby.length} 架</h3>
      {nearby.map(id => {
        const drone = approvedList.find(d => d.id === id);
        if (!drone) return null;
        return <button type="button" key={id} className="unit-card c-nearby" onClick={() => handlePick(id)}>
          <b>{id}　{drone.model}</b>
          <span>电量 {Math.round(drone.battery)}% · 载重 {drone.maxPayloadKg} kg · 半径 {drone.radiusKm} km</span>
        </button>;
      })}
    </>;
  }
  if (stagedForC) {
    const importedSet = new Set(cPool.importedIds);
    const importedDrones = approvedList.filter((d) => importedSet.has(d.id))
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    const newlyApprovedCount = approvedList.filter((d) => !importedSet.has(d.id)).length;
    const showImportBtn = cPool.stage === 'empty' || newlyApprovedCount > 0;

    if (cPool.stage === 'empty') {
      return (
        <>
          <h3 className="panel-title">
            运力池 · 待建池导入{pendingReviewCnt > 0 ? ` (${pendingReviewCnt}待审)` : ''}
          </h3>
          <div className="c-pool-stage-card">
            <div className="c-pool-stage-icon" aria-hidden="true">
              <span className="dv-pulse-orb cyan" />
              <b>STEP 01 · 运力档案源</b>
            </div>
            <p className="c-pool-stage-desc">
              点击下方按钮打开终端，执行「导入A岗建档」。每次按机号顺序导入一架已审核设备。
            </p>
            <button
              type="button"
              className="ctrl small go c-pool-stage-btn"
              id="c-pool-import-btn"
              onClick={onTriggerImport}
            >
              ⬇ 导入 A 岗设备建档与绑定
            </button>
          </div>
        </>
      );
    }

    if (cPool.stage === 'raw') {
      return (
        <>
          <h3 className="panel-title">
            运力池 · 已置入 {importedDrones.length} 架基础档案
          </h3>
          <div className="c-pool-stage-actions">
            {showImportBtn && (
              <button
                type="button"
                className="ctrl small c-pool-stage-btn"
                id="c-pool-import-btn"
                onClick={onTriggerImport}
              >
                ⬇ 导入下一架 · 还有 {newlyApprovedCount} 架
              </button>
            )}
            <button
              type="button"
              className="ctrl small go c-pool-rulebase-btn"
              id="c-pool-rulebase-btn"
              onClick={onTriggerRuleBase}
            >
              ⚡ 规则底座 · 五道闸分级算力
            </button>
            <div className="c-pool-raw-hint">
              已置入 {importedDrones.length} 架基础档案，点击「规则底座」按半径/载荷/电量/档期/成本五道闸与老年机阈值自动分色归类
            </div>
          </div>

          {importedDrones.map((d) => (
            <div
              key={d.id}
              ref={d.id === latest ? rawCard : undefined}
              className={`unit-card c-unit-raw${d.id === latest ? ' c-unit-enter' : ''}${selectedDroneId === d.id ? ' picked' : ''}`}
              onClick={() => handlePick(d.id)}
            >
              <div className="unit-top">
                <i
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    background: '#64748b',
                    flexShrink: 0,
                  }}
                />
                <b style={{ fontSize: 12, color: '#eaf6ff' }}>
                  {d.id} · {(d.model || 'T100S').replace('DJI ', '')}
                </b>
                <span className="badge info">待规则计算</span>
              </div>
              <div className="unit-sub">
                <span>载重 <b>{d.maxPayloadKg || 50}kg</b> · 半径 <b>{Number(d.radiusKm || 12).toFixed(1)}km</b></span>
                <span>循环 <b>{d.batteryCycles ?? 0}/300</b></span>
              </div>
              <div className="unit-sub">
                <span>📍 {d.homeName || d.locationName || '机巢'}</span>
                <span>{d.uomRegistered !== false && d.pilotCertified !== false ? '双证齐全' : '缺证待补'}</span>
              </div>
            </div>
          ))}
        </>
      );
    }

    // stage === 'classified'：按规则底座动态逐项呈现五色运力池与大字号统计
    const visibleList = cPool.revealing
      ? importedDrones.slice(0, Math.min(importedDrones.length, cPool.revealCount))
      : importedDrones;

    const buckets: Record<BucketKey, number> = { green: 0, blue: 0, gray: 0, yellow: 0, red: 0 };
    for (const d of visibleList) buckets[isMeltdown ? 'red' : classifyPoolBucket(d)]++;
    const total = Math.max(1, visibleList.length);

    return (
      <>
        <h3 className="panel-title">
          运力池 · 当前接入 {visibleList.length} 架{pendingReviewCnt > 0 ? ` (${pendingReviewCnt}待审)` : ''}
        </h3>

        {showImportBtn && (
          <button
            type="button"
            className="ctrl small c-pool-stage-btn"
            id="c-pool-import-btn"
            style={{ marginBottom: 8 }}
            onClick={onTriggerImport}
          >
            ⬇ 导入下一架 · 还有 {newlyApprovedCount} 架
          </button>
        )}

        <div className={`pool-summary${cPool.revealing ? ' is-computing' : ''}`}>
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
                    transition: 'width 260ms cubic-bezier(0.22, 1, 0.36, 1)',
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

        {visibleList.map((d) => {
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
              key={`${cPool.ruleRunSeq}-${d.id}`}
              className={
                'unit-card c-unit-reveal' +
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
                  <span className="badge warn">🔒 D岗驾驶中·锁定</span>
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
                  载重 <b>{d.maxPayloadKg || 50}kg</b> · 半径 <b>{Number(d.radiusKm || 12).toFixed(1)}km</b>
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
    );
  }

  // D 岗运力池视图：与 C 岗导入状态同步；C 岗未导入 A 岗设备建档时显示为空且无导入按钮，C 岗导入后自动同步
  const importedSetForD = new Set(cPool.importedIds);
  const syncedForD = cPool.stage !== 'empty' && cPool.importedIds.length > 0;
  const list = syncedForD ? approvedList.filter((d) => importedSetForD.has(d.id)) : [];
  const buckets: Record<BucketKey, number> = { green: 0, blue: 0, gray: 0, yellow: 0, red: 0 };
  for (const d of list) buckets[isMeltdown ? 'red' : classifyPoolBucket(d)]++;
  const total = Math.max(1, list.length);

  return (
    <>
      <h3 className="panel-title">
        运力池 · {syncedForD ? `当前接入 ${list.length} 架` : '等待 C 岗建池同步'}
        {pendingReviewCnt > 0 ? ` (${pendingReviewCnt}待审)` : ''}
      </h3>
      {!list.length ? (
        <div className="c-pool-stage-card">
          <div className="c-pool-stage-icon" aria-hidden="true">
            <span className="dv-pulse-orb cyan" />
            <b>运力池暂空 · 等待同步</b>
          </div>
          <p className="c-pool-stage-desc">
            C 岗尚未导入 A 岗设备建档，当前运力池为空。待 C 岗完成设备建档导入后，D 岗运力池将自动同步显示。
          </p>
        </div>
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
                    <span className="badge warn">🔒 D岗驾驶中·锁定</span>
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
