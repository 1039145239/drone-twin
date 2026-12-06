import React from 'react';
import { twinStore, useTwinSelector } from '../store/twinStore';

const KIND_STATUS: Record<string, string> = {
  idle: '待机可接单',
  awaiting_b: '待B确认',
  loading: '装货备飞',
  takeoff: '起飞爬升',
  enroute: '航线巡航',
  hovering: '悬停作业',
  returning: '自动返航',
  landing: '进场降落',
  charging: '充电中',
  manual: 'B岗驾驶中',
  standby: '备降离线',
  fault: '维修/故障',
};

function fmtClockShort(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function DroneDetailModal() {
  const droneId = useTwinSelector((s) => s.detailDroneId);
  const drones = useTwinSelector((s) => s.snapshot?.drones);
  const snapTs = useTwinSelector((s) => s.snapshot?.ts ?? Date.now());
  const d = droneId && drones ? drones.find((x) => x.id === droneId) || null : null;
  const open = Boolean(d);

  if (!d) {
    return (
      <div className="wb-modal" id="drone-detail-modal">
        <div className="wb-box" />
      </div>
    );
  }

  const pm = d.planMeta;
  const healthBrief =
    d.status === 'fault'
      ? '动力系统待检修，已禁止接单'
      : d.isAged
        ? `老年机预警（电池循环 ${d.batteryCycles}/300 超 60%，长距单自动降权）`
        : d.healthScore >= 85
          ? '健康状态优良，全空域适飞'
          : '关注状态，建议近期安排常规维保';

  const statusBadgeClass = d.manual || d.isAged ? 'warn' : d.status === 'fault' ? 'bad' : 'ok';
  const statusBadgeText = d.manual
    ? '🔒 B岗驾驶中·锁定'
    : d.isAged
      ? '⚠ 老年机 · 远距离降权'
      : KIND_STATUS[d.status] || d.status;

  return (
    <div
      className={`wb-modal${open ? ' open' : ''}`}
      id="drone-detail-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) twinStore.closeDroneDetailModal();
      }}
    >
      <div className="wb-box">
        <div className="wb-head">
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: 16 }}>
              {d.id} · {d.model} · 融合档案与任务规划
            </h3>
            <div className="muted small" style={{ marginTop: 3 }}>
              数据同源 A 岗台账 + C 岗实时规划 + B 岗飞控状态
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className={`badge ${statusBadgeClass}`}>{statusBadgeText}</span>
            <button
              type="button"
              className="cmd tiny warn"
              id="ddm-close"
              onClick={() => twinStore.closeDroneDetailModal()}
            >
              关闭 ✕
            </button>
          </div>
        </div>

        <div className="wb-grid" style={{ gridTemplateColumns: '1fr 1fr', marginTop: 0 }}>
          <div className="wb-card">
            <h4 className="panel-title" style={{ marginBottom: 8 }}>
              ① A 岗全生命周期档案
            </h4>
            <div className="kv">
              <span className="k">累计飞次 / 作业天数</span>
              <b className="v">
                {d.totalFlights} 次 · {d.opsDays} 天
              </b>
            </div>
            <div className="kv">
              <span className="k">机龄 / 准入状态</span>
              <b className="v">
                {d.ageYears} 年 · {d.reviewStatus === 'approved' ? '已准入' : d.reviewStatus}
              </b>
            </div>
            <div className="kv">
              <span className="k">最大载重 / 作业半径</span>
              <b className="v">
                {d.maxPayloadKg} kg · {d.radiusKm} km
              </b>
            </div>
            <div className="kv">
              <span className="k">剩余电量 / 估算续航</span>
              <b className="v">
                {Number(d.battery).toFixed(1)}% · {d.rangeKm} km
              </b>
            </div>
            <div className="kv">
              <span className="k">电池循环寿命</span>
              <b className={`v${d.isAged ? ' bad' : ''}`}>
                {d.batteryCycles} / 300 次{d.isAged ? ' (老年机·远距离降权)' : ''}
              </b>
            </div>
            <div className="kv">
              <span className="k">空域权限 / 常驻站点</span>
              <b className="v">
                {d.airspaceZone} · {d.homeName || d.homeId || '—'}
              </b>
            </div>
            <div className="kv">
              <span className="k">本周可服务档期</span>
              <b className="v">{d.weeklySlots}</b>
            </div>
            <div className="kv">
              <span className="k">动态单次成本（本年 {d.yearSorties ?? 0}+1 架次）</span>
              <b className="v">{Number.isFinite(d.unitCost) ? `¥${Number(d.unitCost).toFixed(2)}/次` : '待读取'}</b>
            </div>
            <div className="kv">
              <span className="k">健康简述 ({d.healthScore}分)</span>
              <b className="v">{healthBrief}</b>
            </div>
          </div>

          <div className="wb-card">
            <h4 className="panel-title" style={{ marginBottom: 8 }}>
              ② 本次任务规划与实时遥测
            </h4>
            {pm ? (
              <>
                <div className="kv">
                  <span className="k">关联订单 / 模式</span>
                  <b className="v">
                    {pm.orderId} · {pm.dispatchMode === 'confirm_b' ? 'B岗确认飞行' : '指令自动飞行'}
                  </b>
                </div>
                <div className="kv">
                  <span className="k">规划航线</span>
                  <b className="v">
                    {pm.fromName} → {pm.toName}
                  </b>
                </div>
                <div className="kv">
                  <span className="k">预计起飞 / 预计送达</span>
                  <b className="v">
                    {fmtClockShort(snapTs)} / {fmtClockShort(pm.etaTargetAt)} ({pm.etaSec}s)
                  </b>
                </div>
                <div className="kv">
                  <span className="k">航线总里程 / 预估耗电</span>
                  <b className="v">
                    {pm.routeDistM} m · {pm.estBatteryPct}%
                  </b>
                </div>
              </>
            ) : (
              <div className="muted small" style={{ marginBottom: 10 }}>
                当前无在途派单任务，停靠于 {d.locationName || '机巢'}。
              </div>
            )}
            <div className="kv">
              <span className="k">当前实时位置</span>
              <b className="v">
                {d.locationName} ({Number(d.lon).toFixed(4)}, {Number(d.lat).toFixed(4)})
              </b>
            </div>
            <div className="kv">
              <span className="k">速度 / 相对高度</span>
              <b className="v">
                {(Number(d.speedMps || 0) * 3.6).toFixed(1)} km/h · {Math.round(d.alt)} m
              </b>
            </div>
            <div className="kv">
              <span className="k">载荷锁止状态</span>
              <b className="v">
                {d.payloadLoaded ? '已挂载货物' : '空载'} · {d.hatchLocked ? '已锁止' : '解锁'}
              </b>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
