import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showAlert, showConfirm } from '../utils/dialog';
import { FleetPool } from './FleetPool';
import { DualJoystick } from './DualJoystick';
import { ConsoleBottomBar } from './ConsoleBottomBar';
import type { AwaitingBOrder, DroneSnapshot, FleetPolicy, MaintAdviceItem, TwinSnapshot } from '../../types/twin';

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

const CONTROL_KEYS = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

declare global {
  interface Window {
    __manualFlightActive?: boolean;
  }
}

export function getActiveBDrone(snap: TwinSnapshot | null, selectedDroneId: string | null, manualId: string | null = null): DroneSnapshot | null {
  const drones = snap?.drones || [];
  const targetId = selectedDroneId || manualId;
  if (!targetId) return null;
  return drones.find((d) => d.id === targetId) || null;
}

export function RoleBView() {
  const role = useTwinSelector((s) => s.role);
  const snap = useTwinSelector((s) => s.snapshot);
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const bCamMode = useTwinSelector((s) => s.bCamMode);
  const manualRouteBlocked = useTwinSelector((s) => s.bManualRouteBlocked);

  const [bHolder] = useState(() => 'B-' + Math.random().toString(36).slice(2, 6));
  const [manualId, setManualId] = useState<string | null>(null);
  const [manualDeliveryNotice, setManualDeliveryNotice] = useState('');
  const [maintAdvice, setMaintAdvice] = useState<MaintAdviceItem[]>([]);
  const [pendingPreflightIds, setPendingPreflightIds] = useState<string[]>([]);
  const [policySaving, setPolicySaving] = useState(false);
  const [batchBusy, setBatchBusy] = useState<string | null>(null);
  const [globalNotice, setGlobalNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const manualIdRef = useRef<string | null>(null);
  const manualConfirmedRef = useRef(false);
  const cruiseMpsRef = useRef<number>(11);
  const noticeTimerRef = useRef<number | null>(null);
  const manualOrderIdRef = useRef<string | null>(null);
  const joyLeftRef = useRef({ x: 0, y: 0 });
  const joyRightRef = useRef({ x: 0, y: 0 });
  const manualKeysRef = useRef(new Set<string>());
  const lastManualSentAtRef = useRef(0);
  const lastZeroSentRef = useRef(false);

  manualIdRef.current = manualId;
  cruiseMpsRef.current = Number(snap?.cruiseMps) > 0 ? Number(snap?.cruiseMps) : 11;

  const leftEl = typeof document !== 'undefined' ? document.getElementById('react-panel-left') : null;
  const rightEl = typeof document !== 'undefined' ? document.getElementById('react-panel-right') : null;
  const bottomEl = typeof document !== 'undefined' ? document.getElementById('react-panel-bottom') : null;

  useEffect(() => {
    if (role !== 'B') return;
    let cancelled = false;
    fetch('/api/b/maint-advice', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { advice: [] }))
      .then((j: { advice?: MaintAdviceItem[] }) => {
        if (!cancelled) setMaintAdvice(j.advice || []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [role]);

  function sendManualVectorNow(droneId: string) {
    if (!droneId || manualIdRef.current !== droneId) return;
    const keys = manualKeysRef.current;
    const jl = joyLeftRef.current;
    const jr = joyRightRef.current;
    const maxFwd = Math.max(9, cruiseMpsRef.current || 11);
    const maxLat = Number((maxFwd * 0.85).toFixed(1));
    const keyVz = (keys.has('KeyW') ? maxFwd : 0) + (keys.has('KeyS') ? -maxLat : 0);
    const keyVx = (keys.has('KeyE') ? maxLat : 0) + (keys.has('KeyQ') ? -maxLat : 0);
    const keyYaw =
      (keys.has('KeyD') || keys.has('ArrowRight') ? 75 : 0) +
      (keys.has('KeyA') || keys.has('ArrowLeft') ? -75 : 0);
    const keyClimb = (keys.has('ArrowUp') ? 5 : 0) + (keys.has('ArrowDown') ? -5 : 0);

    const vz = Number(Math.max(-maxLat, Math.min(maxFwd, keyVz + -jr.y * maxFwd)).toFixed(2));
    const vx = Number(Math.max(-maxLat, Math.min(maxLat, keyVx + jr.x * maxLat)).toFixed(2));
    const yawRate = Number(Math.max(-120, Math.min(120, keyYaw + jl.x * 85)).toFixed(1));
    const climb = Number(Math.max(-6, Math.min(6, keyClimb + -jl.y * 5.5)).toFixed(2));

    const isZero = Math.abs(vx) < 0.05 && Math.abs(vz) < 0.05 && Math.abs(climb) < 0.05 && Math.abs(yawRate) < 0.5;
    const now = Date.now();
    if (isZero && lastZeroSentRef.current && now - lastManualSentAtRef.current < 240) return;
    lastManualSentAtRef.current = now;
    lastZeroSentRef.current = isZero;

    fetch('/api/drone/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ droneId, vx, vz, climb, yawRate, holder: bHolder }),
    }).catch(() => {});
  }

  useEffect(() => {
    if (!manualId) return;
    window.__manualFlightActive = true;
    twinStore.setBManualDroneId(manualId);
    manualKeysRef.current.clear();
    lastZeroSentRef.current = false;

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (CONTROL_KEYS.includes(e.code)) {
        const added = !manualKeysRef.current.has(e.code);
        manualKeysRef.current.add(e.code);
        e.preventDefault();
        if (added) sendManualVectorNow(manualId);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (manualKeysRef.current.delete(e.code)) {
        sendManualVectorNow(manualId);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    const timer = window.setInterval(() => sendManualVectorNow(manualId), 75);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.clearInterval(timer);
      window.__manualFlightActive = false;
      twinStore.setBManualDroneId(null);
      manualKeysRef.current.clear();
    };
  }, [manualId]);

  // 手动送达回单后后端会自动交还控制权，前端同步退出手动状态并展示回单提示
  useEffect(() => {
    if (!manualId || !snap?.drones) return;
    const controlled = snap.drones.find((d) => d.id === manualId);
    if (!controlled) return;
    if (controlled.status === 'manual' && controlled.manualHolder === bHolder) {
      manualConfirmedRef.current = true;
      if (controlled.orderId) manualOrderIdRef.current = controlled.orderId;
      return;
    }
    // 仅在后端快照已确认过接管后，再检测到退出 manual 才同步清空，避免接管瞬间旧快照误清空导致“自己锁自己”
    if (manualConfirmedRef.current && controlled.status !== 'manual' && controlled.manualHolder !== bHolder) {
      const prevOrderId = manualOrderIdRef.current;
      const deliveredOrder = prevOrderId
        ? (snap.orders || []).find((o) => o.id === prevOrderId && o.status === 'delivered')
        : null;
      manualConfirmedRef.current = false;
      setManualId(null);
      manualOrderIdRef.current = null;
      joyLeftRef.current = { x: 0, y: 0 };
      joyRightRef.current = { x: 0, y: 0 };
      window.__manualFlightActive = false;
      if (deliveredOrder) {
        setManualDeliveryNotice(
          `✓ 订单 ${deliveredOrder.id} 已送达回单，已自动交还控制权（${controlled.status === 'returning' ? '低电返航充电中' : '就地降落待命接单'}）`
        );
      }
    }
  }, [manualId, snap, bHolder]);

  async function refreshSnapshot() {
    try {
      const r = await fetch('/api/snapshot', { cache: 'no-store' });
      if (r.ok) twinStore.setSnapshot(await r.json());
    } catch {
      /* ignore */
    }
  }

  async function startManual(droneId: string) {
    try {
      const r = await fetch('/api/drone/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId, on: true, holder: bHolder }),
      });
      const j = (await r.json()) as { error?: string };
      if (!r.ok || j.error) {
        await showAlert(j.error || '接管受互斥锁保护', { title: '手动接管受限', tone: 'warn' });
        return;
      }
      joyLeftRef.current = { x: 0, y: 0 };
      joyRightRef.current = { x: 0, y: 0 };
      setManualDeliveryNotice('');
      manualConfirmedRef.current = false;
      manualOrderIdRef.current = snap?.drones?.find((d) => d.id === droneId)?.orderId || null;
      setManualId(droneId);
      await refreshSnapshot();
    } catch {
      await showAlert('接管请求失败，请检查本地服务连接后重试。', { title: '接管失败', tone: 'bad' });
    }
  }

  async function releaseManual() {
    const id = manualId;
    manualConfirmedRef.current = false;
    setManualId(null);
    joyLeftRef.current = { x: 0, y: 0 };
    joyRightRef.current = { x: 0, y: 0 };
    window.__manualFlightActive = false;
    if (id) {
      await fetch('/api/drone/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId: id, on: false, holder: bHolder }),
      }).catch(() => {});
    }
    await refreshSnapshot();
  }

  async function handleConfirmOrder(bo: AwaitingBOrder) {
    const key = String(bo.taskId ?? bo.id);
    if (pendingPreflightIds.includes(key)) return;
    setPendingPreflightIds((p) => [...p, key]);
    try {
      const res = await fetch('/api/b/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: bo.id, taskId: bo.taskId, actor: 'B' }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '安检放行失败');
    } catch (error) {
      await showAlert(error instanceof Error ? error.message : '安检放行失败', { title: '安检放行失败', tone: 'bad' });
    } finally {
      setPendingPreflightIds((p) => p.filter((k) => k !== key));
      await refreshSnapshot();
    }
  }

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
  }, []);

  function flashGlobalNotice(ok: boolean, text: string) {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    setGlobalNotice({ ok, text });
    noticeTimerRef.current = window.setTimeout(() => setGlobalNotice(null), 3600);
  }

  async function updateFleetPolicy(patch: Partial<FleetPolicy>) {
    if (policySaving) return;
    setPolicySaving(true);
    try {
      const res = await fetch('/api/b/fleet-policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; fleetPolicy?: FleetPolicy; cruiseMps?: number };
      if (!res.ok || !data.ok) throw new Error(data.error || '策略更新失败');
      if (patch.autoLowBatteryReturn !== undefined) {
        flashGlobalNotice(true, patch.autoLowBatteryReturn ? '已开启低电量自动返航充电' : '已关闭低电自动返航（改为仅告警）');
      } else if (patch.lowBatteryThresholdPct !== undefined) {
        flashGlobalNotice(true, `返航充电阈值已设为 ${patch.lowBatteryThresholdPct}%`);
      } else if (patch.returnHomeAfterDelivery !== undefined) {
        flashGlobalNotice(true, patch.returnHomeAfterDelivery ? '已切换：完单自动归巢充电' : '已切换：完单就地驿站待命');
      } else if (patch.cruiseSpeedMode !== undefined) {
        flashGlobalNotice(true, `全机队巡航速度已调至 ${data.cruiseMps ?? 11} m/s`);
      }
      await refreshSnapshot();
    } catch (error) {
      await showAlert(error instanceof Error ? error.message : '全局策略更新失败', { title: '策略设置失败', tone: 'bad' });
    } finally {
      setPolicySaving(false);
    }
  }

  async function runFleetBatch(action: 'pause_all' | 'resume_all' | 'return_all' | 'charge_low' | 'reset_faults') {
    if (batchBusy) return;
    if (action === 'return_all') {
      const ok = await showConfirm('确认向全部在飞及外站待命机体下发返航归巢指令？', {
        title: '全员返航确认',
        detail: '正在手动接管的机体不受影响；其余在飞与外站机体将自动飞回常驻母巢。',
        tone: 'warn',
        confirmText: '确认全员返航',
      });
      if (!ok) return;
    }
    setBatchBusy(action);
    try {
      const res = await fetch('/api/b/fleet-cmd', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; note?: string; count?: number };
      if (!res.ok || !data.ok) throw new Error(data.error || '群控指令执行失败');
      flashGlobalNotice(Boolean(data.count), data.note || '指令已执行');
      await refreshSnapshot();
    } catch (error) {
      await showAlert(error instanceof Error ? error.message : '群控指令执行失败', { title: '群控失败', tone: 'bad' });
    } finally {
      setBatchBusy(null);
    }
  }

  const active = role === 'B' ? getActiveBDrone(snap, selectedDroneId, manualId) : null;

  if (role !== 'B' || !leftEl || !rightEl) return null;

  const isFault = Boolean(active?.status === 'fault' || active?.offRoute);
  const allDrones = (snap?.drones || []).filter((d) => !d.reviewStatus || d.reviewStatus === 'approved');
  const flyingCount = allDrones.filter((d) => ['takeoff', 'enroute', 'returning', 'hovering', 'landing', 'manual'].includes(d.status)).length;
  const idleCount = allDrones.filter((d) => d.status === 'idle').length;
  const chargingCount = allDrones.filter((d) => d.status === 'charging').length;
  const alertDroneCount = allDrones.filter((d) => d.status === 'fault' || d.offRoute || d.landed).length;
  const pausedCount = allDrones.filter((d) => d.paused && !d.manual).length;
  const faultCount = allDrones.filter((d) => d.status === 'fault' || d.landed).length;

  const fleetPolicy: FleetPolicy = snap?.fleetPolicy ?? {
    autoLowBatteryReturn: true,
    lowBatteryThresholdPct: 30,
    returnHomeAfterDelivery: false,
    cruiseSpeedMode: 'standard',
  };

  const spdMps = Number(active?.speedMps || 0);
  const spdKmh = (spdMps * 3.6).toFixed(1);
  const vz = Number(active?.vz || 0);
  const rangeKm = active ? (active.rangeKm ?? ((active.battery / 100) * 9).toFixed(1)) : 0;
  const hdg = String(Math.round(active?.heading || 0)).padStart(3, '0');
  const routeTxt = active?.fromId && active?.toId
    ? `${active.fromId} → ${active.toId}`
    : active?.manual
      ? '自由巡检空域'
      : '—';

  const telemetryRows: Array<[string, string, string, boolean]> = active
    ? [
        [
          'status',
          '连通性 / 状态',
          `${active.status === 'fault' ? '异常离线' : '在线'} · ${KIND_STATUS[active.status] || active.status}${active.manualHolder ? ` (${active.manualHolder})` : ''}`,
          active.status === 'fault',
        ],
        ['battery', '动力电池电量', `${Number(active.battery).toFixed(1)}% · 续航 ${rangeKm} km`, active.battery < 30],
        ['speed', '水平 / 垂直速率', `${spdKmh} km/h (${spdMps.toFixed(1)} m/s) · 升降 ${vz >= 0 ? '+' : ''}${vz.toFixed(1)} m/s`, false],
        ['alt', '相对高度 / 航向', `${Number(active.alt || 0).toFixed(1)} m · ${hdg}°`, false],
        ['dist', '站距 / 累计航程', `${active.stationDistM || 0} m / ${active.cumDistM || 0} m`, false],
        ['coord', '当前经纬度', `${Number(active.lon).toFixed(6)}, ${Number(active.lat).toFixed(6)}`, false],
        ['payload', '货物挂载状态', active.payloadLoaded ? '已挂载 (带载)' : '空载待装', false],
        ['hatch', '舱门 / 吊钩锁', active.hatchLocked ? '🔒 已锁定' : '🔓 解锁放货', !active.hatchLocked],
        ['route', '任务航段', routeTxt, false],
      ]
    : [];

  const advList = active ? maintAdvice.filter((x) => x.droneId === active.id) : [];
  const showAdvice = advList.length ? advList : maintAdvice.slice(0, 2);

  function setFollowMode(mode: 'chase' | 'fpv' | null) {
    if (!active) return;
    twinStore.setBCamMode(mode);
    window.dispatchEvent(
      new CustomEvent('twin:follow', {
        detail: mode ? { id: active.id, mode } : { id: null },
      })
    );
  }

  const awaitingList = snap?.awaitingBOrders || [];
  const globalMaintList = maintAdvice.slice(0, 3);

  return (
    <>
      {createPortal(<FleetPool />, leftEl)}
      {createPortal(
        !active ? (
          <div className="b-global-pane">
            <div className="b-global-head">
              <div className="b-global-title-wrap">
                <span className={`b-live-dot${alertDroneCount > 0 ? ' alert' : ''}`} />
                <div>
                  <h3 className="b-global-title">全机队控制</h3>
                  <span className="b-global-sub">FLEET OPS · {allDrones.length} 架</span>
                </div>
              </div>
              <span className={`badge ${alertDroneCount > 0 ? 'bad' : 'ok'}`} style={{ whiteSpace: 'nowrap' }}>
                {alertDroneCount > 0 ? `● ${alertDroneCount} 异常` : '● 全场正常'}
              </span>
            </div>

            <div className="b-pulse-grid">
              <div className="b-pulse-cell tone-cyan">
                <b>{flyingCount}</b>
                <span>在飞</span>
              </div>
              <div className="b-pulse-cell tone-green">
                <b>{idleCount}</b>
                <span>待命</span>
              </div>
              <div className="b-pulse-cell tone-amber">
                <b>{chargingCount}</b>
                <span>充电</span>
              </div>
              <div className={`b-pulse-cell ${alertDroneCount > 0 ? 'tone-red' : 'tone-muted'}`}>
                <b>{alertDroneCount}</b>
                <span>异常</span>
              </div>
            </div>

            {awaitingList.length > 0 && (
              <div className="b-global-sec">
                <div className="b-sec-label">
                  <span>待安检放行</span>
                  <em className="b-sec-count warn">{awaitingList.length}</em>
                </div>
                {awaitingList.map((bo) => {
                  const key = String(bo.taskId ?? bo.id);
                  const busy = pendingPreflightIds.includes(key);
                  return (
                    <div key={key} className={`b-confirm-card${bo.timedOut ? ' urgent' : ''}`}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                        <button
                          type="button"
                          className="b-link-drone"
                          onClick={() => twinStore.pickDrone(bo.droneId)}
                          title="点击查看单机遥测与 3D 位置"
                        >
                          📥 {bo.droneId} · {bo.id}
                        </button>
                        <span className={`badge ${bo.timedOut ? 'bad' : 'warn'}`}>
                          {bo.timedOut ? '超时' : `${bo.remainSec}s`}
                        </span>
                      </div>
                      <div className="muted small" style={{ marginBottom: 5 }}>
                        {bo.fromName || bo.from_port} → {bo.toName || bo.to_port} ({bo.weight_kg}kg)
                      </div>
                      <button
                        type="button"
                        className="ctrl small go"
                        style={{ width: '100%' }}
                        disabled={busy || bo.preflightOk === false}
                        title={bo.preflightBlockers?.join('、')}
                        onClick={() => handleConfirmOrder(bo)}
                      >
                        {busy ? '放行中…' : '✓ 安检合格 · 放行起飞'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="b-tech-card">
              <div className="b-sec-label">
                <span>能源与飞行策略</span>
                <span className="b-sec-meta">{snap?.cruiseMps ?? 11} m/s</span>
              </div>

              <div className="b-policy-row">
                <div className="b-policy-info">
                  <b>低电量自动返航充电</b>
                  <span>
                    {fleetPolicy.autoLowBatteryReturn
                      ? `低于 ${fleetPolicy.lowBatteryThresholdPct}% 或回程余量不足时自动返航`
                      : '已关闭：低电仅触发预警，由人工决策'}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={fleetPolicy.autoLowBatteryReturn}
                  aria-label="低电量自动返航充电"
                  className={`b-switch${fleetPolicy.autoLowBatteryReturn ? ' on' : ''}`}
                  disabled={policySaving}
                  onClick={() => void updateFleetPolicy({ autoLowBatteryReturn: !fleetPolicy.autoLowBatteryReturn })}
                >
                  <i />
                </button>
              </div>

              {fleetPolicy.autoLowBatteryReturn && (
                <div className="b-thresh-row">
                  <span className="b-thresh-lbl">返航充电阈值</span>
                  <div className="b-pill-group">
                    {([20, 30, 40] as const).map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        className={`b-mini-pill${fleetPolicy.lowBatteryThresholdPct === pct ? ' on' : ''}`}
                        disabled={policySaving}
                        onClick={() => void updateFleetPolicy({ lowBatteryThresholdPct: pct })}
                      >
                        {pct}%
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="b-policy-divider" />

              <div className="b-policy-row">
                <div className="b-policy-info">
                  <b>完单自动归巢充电</b>
                  <span>
                    {fleetPolicy.returnHomeAfterDelivery
                      ? '送达后自动返航回母巢补电'
                      : '送达后就地驿站待命，减少空驶'}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={fleetPolicy.returnHomeAfterDelivery}
                  aria-label="完单自动归巢充电"
                  className={`b-switch${fleetPolicy.returnHomeAfterDelivery ? ' on' : ''}`}
                  disabled={policySaving}
                  onClick={() => void updateFleetPolicy({ returnHomeAfterDelivery: !fleetPolicy.returnHomeAfterDelivery })}
                >
                  <i />
                </button>
              </div>

              <div className="b-policy-divider" />

              <div className="b-speed-block">
                <div className="b-speed-head">
                  <b>全机队巡航速度</b>
                  <span>实时联动 3D 航速</span>
                </div>
                <div className="b-seg-3">
                  {(
                    [
                      ['eco', '节能', '9m/s'],
                      ['standard', '标准', '11m/s'],
                      ['fast', '疾速', '15m/s'],
                    ] as Array<['eco' | 'standard' | 'fast', string, string]>
                  ).map(([modeKey, lbl, mps]) => (
                    <button
                      key={modeKey}
                      type="button"
                      className={`b-seg-btn${fleetPolicy.cruiseSpeedMode === modeKey ? ' on' : ''}`}
                      disabled={policySaving}
                      onClick={() => void updateFleetPolicy({ cruiseSpeedMode: modeKey })}
                    >
                      <b>{lbl}</b>
                      <small>{mps}</small>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="b-tech-card">
              <div className="b-sec-label">
                <span>机队一键群控</span>
                <span className="b-sec-meta">跳过手动锁定机</span>
              </div>

              <div className="b-cmd-grid">
                {pausedCount > 0 ? (
                  <button
                    type="button"
                    className="b-cmd-tile go"
                    disabled={batchBusy !== null}
                    onClick={() => void runFleetBatch('resume_all')}
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4" /></svg>
                    <span>恢复飞行</span>
                    <small>{pausedCount} 架悬停中</small>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="b-cmd-tile warn"
                    disabled={batchBusy !== null || flyingCount === 0}
                    onClick={() => void runFleetBatch('pause_all')}
                  >
                    <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></svg>
                    <span>全员悬停</span>
                    <small>{flyingCount > 0 ? `${flyingCount} 架在飞` : '当前无在飞'}</small>
                  </button>
                )}

                <button
                  type="button"
                  className="b-cmd-tile cyan"
                  disabled={batchBusy !== null}
                  onClick={() => void runFleetBatch('return_all')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 14L4 9l5-5" />
                    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                  </svg>
                  <span>全员返航</span>
                  <small>召回母巢</small>
                </button>

                <button
                  type="button"
                  className="b-cmd-tile"
                  disabled={batchBusy !== null}
                  onClick={() => void runFleetBatch('charge_low')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                  </svg>
                  <span>低电充电</span>
                  <small>待命机补电</small>
                </button>

                <button
                  type="button"
                  className={`b-cmd-tile${faultCount > 0 ? ' danger' : ''}`}
                  disabled={batchBusy !== null || faultCount === 0}
                  onClick={() => void runFleetBatch('reset_faults')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                    <path d="M3 3v5h5" />
                  </svg>
                  <span>故障复位</span>
                  <small>{faultCount > 0 ? `${faultCount} 架待复位` : '无故障机'}</small>
                </button>
              </div>

              {globalNotice && (
                <div className={`b-global-feedback${globalNotice.ok ? ' ok' : ''}`} role="status">
                  {globalNotice.text}
                </div>
              )}
            </div>

            {globalMaintList.length > 0 && (
              <div className="b-tech-card compact">
                <div className="b-sec-label">
                  <span>维保预警</span>
                  <em className="b-sec-count">{maintAdvice.length}</em>
                </div>
                <div className="b-maint-list">
                  {globalMaintList.map((adv, idx) => (
                    <button
                      key={`${adv.droneId}-${idx}`}
                      type="button"
                      className={`b-maint-row ${adv.level === 'critical' ? 'critical' : 'warn'}`}
                      onClick={() => twinStore.pickDrone(adv.droneId)}
                      title="点击选中该无人机进入单机操控"
                    >
                      <div className="b-maint-top">
                        <b>{adv.droneId}</b>
                        <span>{adv.cycles}/{adv.maxCycles} 次</span>
                      </div>
                      <p>{adv.advice}</p>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="b-global-foot-hint">
              点击左侧运力池或 3D 机体切换至单机遥测与摇杆操控
            </div>
          </div>
        ) : (
          <>
            {awaitingList.map((bo) => {
              const key = String(bo.taskId ?? bo.id);
              const busy = pendingPreflightIds.includes(key);
              return (
                <div key={key} className={`b-confirm-card${bo.timedOut ? ' urgent' : ''}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <b style={{ color: '#fff', fontSize: 12 }}>📥 待安检接单 · {bo.droneId}</b>
                    <span className={`badge ${bo.timedOut ? 'bad' : 'warn'}`}>
                      {bo.timedOut ? '超时告警' : `${bo.remainSec}s`}
                    </span>
                  </div>
                  <div className="muted small" style={{ marginBottom: 6 }}>
                    {bo.id} · {bo.fromName || bo.from_port} → {bo.toName || bo.to_port} ({bo.weight_kg}kg · 耗电{bo.estBatteryPct || 0}%)
                  </div>
                  <div style={{ fontSize: 10, color: '#b8f0d0', marginBottom: 6 }}>
                    电量 {bo.batteryPct}%{bo.batteryOk ? '✓' : '✗'} · 健康 {bo.healthScore}
                    {bo.healthOk ? '✓' : '✗'} · 风速 {bo.windMps}m/s · {bo.nfzClear ? '空域净空✓' : '禁飞受限✗'}
                  </div>
                  <button
                    type="button"
                    className="ctrl small go"
                    style={{ width: '100%' }}
                    disabled={busy || bo.preflightOk === false}
                    title={bo.preflightBlockers?.join('、')}
                    onClick={() => handleConfirmOrder(bo)}
                  >
                    {busy ? '安检放行中…' : '✓ 安检合格 · 接单起飞'}
                  </button>
                </div>
              );
            })}

            <div className="panel-head" style={{ gap: 6 }}>
              <h3
                className="panel-title"
                style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={`${active.id} · ${active.model || 'T100S'}`}
              >
                {active.id} · {(active.model || 'T100S').replace(/^DJI\s+/i, '')}
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                <span className={`badge ${isFault ? 'bad' : 'ok'}`} style={{ whiteSpace: 'nowrap' }} data-b-sys-lamp>
                  {isFault ? '● 异常' : '● 正常'}
                </span>
                {manualId !== active.id && (
                  <button
                    type="button"
                    className="cmd tiny"
                    style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                    onClick={() => twinStore.pickDrone(null)}
                    title="返回全机队控制面板"
                  >
                    全局
                  </button>
                )}
              </div>
            </div>

            {manualDeliveryNotice && (
                <div className="alert-card info" role="status" style={{ borderColor: 'rgba(43, 224, 138, 0.5)' }}>
                  <b style={{ color: '#72f5b4' }}>{manualDeliveryNotice}</b>
                </div>
              )}
              {active.orderId && (active.stage === 'to_pickup' || active.stage === 'to_dest') && (() => {
                const isPickup = active.stage === 'to_pickup';
                const targetName = isPickup
                  ? (active.planMeta?.fromName || active.toId || '取货点')
                  : (active.planMeta?.toName || active.toId || '送达点');
                const distM = isPickup ? (active.distToPickupM ?? active.legDistM ?? 0) : (active.distToDestM ?? active.legDistM ?? 0);
                const altM = Number(active.alt || 0);
                const maxAlt = isPickup ? 18 : 15;
                const inRange = distM <= 28;
                return (
                  <div
                    className={`alert-card ${inRange ? 'info' : ''}`}
                    role="status"
                    style={{
                      borderColor: inRange ? 'rgba(43, 224, 138, 0.55)' : 'rgba(40, 215, 255, 0.35)',
                    }}
                  >
                    <b>
                      🎯 {isPickup ? '前往取货点' : '前往送达点'}：{targetName} · 距目标 {Math.round(distM)} m
                    </b>
                    <span>
                      当前高度 {altM.toFixed(1)} m ·{' '}
                      {inRange
                        ? `已进入目标范围（≤28m），请降高至 ${maxAlt}m 内自动${isPickup ? '装货' : '签收回单'}`
                        : `飞至目标 28m 内且高度 ≤${maxAlt}m 自动${isPickup ? '装货' : '签收回单并交还控制权'}`}
                    </span>
                  </div>
                );
              })()}
              {manualRouteBlocked && (
                <div className="alert-card" role="status">
                  <b>当前空域无可用规划航线</b>
                  <span>请查看地图上的禁飞区与当前任务终点。</span>
                </div>
              )}
              {(active.offRoute || active.status === 'fault' || !active.hatchLocked) && (
                <div className="alert-card critical">
                  <b>
                    {active.offRoute
                      ? `⚠ 禁飞区入侵告警：${active.nfzZoneName ? `已进入「${active.nfzZoneName}」` : '偏航/进入禁飞空域'}`
                      : active.status === 'fault'
                        ? '⚠ 安全告警：动力系统异常故障'
                        : '⚠ 安全告警：舱门机构未锁止'}
                  </b>
                  <span>
                    {active.offRoute
                      ? '手动飞行已触发禁飞区越界告警，请立即操纵驶离或触发自动返航'
                      : '请立即触发自动返航或定点降落检查'}
                  </span>
                </div>
              )}

              {!active.offRoute && active.status !== 'fault' && active.hatchLocked && active.detourActive && (
                <div className="alert-card">
                  <b>🛡 自动绕飞禁飞区激活中</b>
                  <span>
                    已为 {active.id} 生成 {active.routeWaypoints?.length || 3} 点避让航线
                  </span>
                </div>
              )}

              <div className="ctrl-row">
                <button
                  type="button"
                  className={`ctrl small${bCamMode === 'fpv' ? ' on' : ''}`}
                  onClick={() => setFollowMode('fpv')}
                >
                  FPV 机载第一视角
                </button>
                <button
                  type="button"
                  className={`ctrl small${bCamMode === 'chase' ? ' on' : ''}`}
                  onClick={() => setFollowMode('chase')}
                >
                  第三人称追踪
                </button>
                {bCamMode && (
                  <button
                    type="button"
                    className="ctrl small"
                    style={{ flex: '0.7' }}
                    onClick={() => setFollowMode(null)}
                  >
                    自由视角
                  </button>
                )}
              </div>

              <div className="ctrl-row">
                {manualId === active.id ? (
                  <button type="button" className="ctrl small warn" onClick={() => void releaseManual()}>
                    交还控制权 ({bHolder})
                  </button>
                ) : (
                  <button type="button" className="ctrl small" onClick={() => void startManual(active.id)}>
                    {active.manualHolder && active.manualHolder !== bHolder
                      ? `🔒 互斥锁定 (${active.manualHolder})`
                      : '接管物理驾驶权（双摇杆）'}
                  </button>
                )}
              </div>

              {manualId === active.id && (
                <>
                  <div className="joy-wrap">
                    <DualJoystick
                      title="左摇杆 · 升降 / 偏航"
                      subTitle="上下升降 · 左右转头"
                      onVector={(nx, ny) => {
                        joyLeftRef.current = { x: nx, y: ny };
                        sendManualVectorNow(active.id);
                      }}
                    />
                    <DualJoystick
                      title="右摇杆 · 俯仰 / 横移"
                      subTitle="前后飞 · 左右侧移"
                      onVector={(nx, ny) => {
                        joyRightRef.current = { x: nx, y: ny };
                        sendManualVectorNow(active.id);
                      }}
                    />
                  </div>
                  <div className="key-hint">
                    键盘：<b>W/S</b> 前进后退 · <b>A/D</b> 偏航 · <b>Q/E</b> 横移 · <b>↑↓</b> 升降 · 限速 <b>{snap?.cruiseMps ?? 11} m/s</b>
                  </div>
                </>
              )}

              <h3 className="panel-title">机载遥测与载荷状态</h3>
              {telemetryRows.map(([key, label, val, bad]) =>
                key === 'coord' ? (
                  <div key={key} className="kv kv-coord">
                    <span className="k">{label}</span>
                    <div className="b-coord-pair" data-b-tel="coord">
                      <span className="b-coord-chip">
                        <i>E</i>
                        <b>{Number(active.lon).toFixed(5)}°</b>
                      </span>
                      <span className="b-coord-chip">
                        <i>N</i>
                        <b>{Number(active.lat).toFixed(5)}°</b>
                      </span>
                    </div>
                  </div>
                ) : (
                  <div key={key} className="kv">
                    <span className="k">{label}</span>
                    <b className={bad ? 'v bad' : 'v'} data-b-tel={key}>
                      {val}
                    </b>
                  </div>
                )
              )}

              {showAdvice.length > 0 && (
                <>
                  <h3 className="panel-title">A 岗维保预警清单</h3>
                  {showAdvice.map((adv, idx) => (
                    <div
                      key={`${adv.droneId}-${idx}`}
                      className={`alert-card ${adv.level === 'critical' ? 'critical' : 'warn'}`}
                    >
                      <b>
                        🔧 {adv.droneId} · {adv.cycles}/{adv.maxCycles}次
                      </b>
                      <span>{adv.advice}</span>
                    </div>
                  ))}
                </>
              )}
          </>
        ),
        rightEl
      )}
      <ConsoleBottomBar slotEl={bottomEl} />
    </>
  );
}
