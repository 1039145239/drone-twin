import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showAlert, showConfirm } from '../utils/dialog';
import { WeatherWorkOrder } from './WeatherWorkOrder';
import { FleetPool } from './FleetPool';
import { DualJoystick } from './DualJoystick';
import { BDroneTelemetry } from './BDroneTelemetry';
import { ConsoleBottomBar } from './ConsoleBottomBar';
import { SciFiViewportHud } from './HoloVisuals';
import type { AwaitingBOrder, DroneSnapshot, FaultIncident, FleetPolicy, MaintAdviceItem, NoFlyZone, TwinSnapshot } from '../../types/twin';

type ExtendedZone = NoFlyZone & { areaSqM?: number };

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
  const [rightMode, setRightMode] = useState<'ops' | 'zones'>('ops');
  const [editingZone, setEditingZone] = useState<ExtendedZone | null>(null);
  const [zoneName, setZoneName] = useState('');
  const [zoneRadius, setZoneRadius] = useState('160');
  const [zoneError, setZoneError] = useState('');
  const [faultBusyId, setFaultBusyId] = useState<string | null>(null);
  const [gateBusyId, setGateBusyId] = useState<string | null>(null);
  const [hoveredTakeoff, setHoveredTakeoff] = useState<{ droneId: string; top: number; right: number } | null>(null);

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
    if (role !== 'D') return;
    let cancelled = false;
    fetch('/api/b/maint-advice', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { advice: [] }))
      .then((j: { advice?: MaintAdviceItem[] }) => {
        if (!cancelled) setMaintAdvice(j.advice || []);
      })
      .catch(() => {});
    const onNfzDone = () => {
      void refreshSnapshot();
    };
    window.addEventListener('twin:nfz-done', onNfzDone);
    return () => {
      cancelled = true;
      window.removeEventListener('twin:nfz-done', onNfzDone);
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
      } else if (patch.manualTakeoffGate !== undefined) {
        flashGlobalNotice(
          true,
          patch.manualTakeoffGate
            ? '已开启人工装卸放行：起飞与返航均需 D 岗下达指令'
            : '已切换自动放行：装卸完毕自动起飞与返航'
        );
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

  async function sendTakeoffOrReturnCmd(droneId: string, cmd: 'takeoff' | 'return' | 'standby_here') {
    if (gateBusyId) return;
    setGateBusyId(droneId);
    try {
      const res = await fetch('/api/drone/cmd', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId, cmd, source: 'B' }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; note?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '指令执行失败');
      flashGlobalNotice(true, data.note || `${droneId} 指令已执行`);
      await refreshSnapshot();
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '指令执行失败', { title: '起降放行失败', tone: 'bad' });
    } finally {
      setGateBusyId(null);
    }
  }

  async function runFaultStep(inc: FaultIncident, action: 'rtb' | 'cool' | 'export_log' | 'confirm_maintenance') {
    if (faultBusyId) return;
    setFaultBusyId(inc.id);
    try {
      const res = await fetch('/api/fault/b-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ incidentId: inc.id, action }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; filename?: string; logContent?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '处置操作失败');
      if (action === 'export_log' && data.logContent) {
        const blob = new Blob([data.logContent], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = data.filename || `flight-log-${inc.droneId}.txt`;
        document.body.append(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        flashGlobalNotice(true, `已导出 ${inc.droneId} 飞行遥测日志（${a.download}）`);
      } else if (action === 'rtb') {
        flashGlobalNotice(true, `${inc.droneId} 已执行就近降点「${inc.nearestPortName}」慢速返航`);
      } else if (action === 'cool') {
        flashGlobalNotice(true, `${inc.droneId} 已完成断电冷却隔离，请导出飞行日志`);
      } else if (action === 'confirm_maintenance') {
        flashGlobalNotice(true, `${inc.droneId} 已置为「检修冻结」，C 岗补派进度保持不变`);
      }
      await refreshSnapshot();
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '处置操作失败', { title: '故障处置失败', tone: 'bad' });
    } finally {
      setFaultBusyId(null);
    }
  }

  function openZoneModal(z: ExtendedZone) {
    setEditingZone(z);
    setZoneName(z.name);
    setZoneRadius(String(Number(z.radiusM || 160)));
    setZoneError('');
  }

  async function handleSaveZone() {
    if (!editingZone) return;
    const isPoly = editingZone.shape === 'polygon';
    const trimmed = zoneName.trim();
    const radiusM = Number(zoneRadius);
    if (!trimmed) {
      setZoneError('请输入管控区域名称');
      return;
    }
    if (!isPoly && (!Number.isFinite(radiusM) || radiusM < 60 || radiusM > 600)) {
      setZoneError('半径需在 60 到 600 米之间');
      return;
    }
    try {
      const res = await fetch('/api/zones/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isPoly ? { id: editingZone.id, name: trimmed } : { id: editingZone.id, name: trimmed, radiusM }),
      });
      const data = (await res.json()) as { error?: string; zone?: NoFlyZone };
      if (!res.ok || data.error) throw new Error(data.error || '更新失败');
      setEditingZone(null);
      await refreshSnapshot();
      flashGlobalNotice(true, `✓ 已更新空域 ${editingZone.id}：「${data.zone?.name || trimmed}」`);
    } catch (err) {
      setZoneError(err instanceof Error ? err.message : '保存失败');
    }
  }

  const active = role === 'D' ? getActiveBDrone(snap, selectedDroneId, manualId) : null;

  if (role !== 'D' || !leftEl || !rightEl) return null;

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
    manualTakeoffGate: true,
  };
  const zones = (snap?.noflyZones || []) as ExtendedZone[];
  const activeZoneCount = zones.filter((z) => z.active).length;
  const takeoffWaitDrones = allDrones.filter((d) => d.status === 'awaiting_takeoff');
  const returnWaitDrones = allDrones.filter((d) => d.status === 'awaiting_return');
  const activeFaultsForB = (snap?.faultIncidents || []).filter((inc) => inc.step !== 'resolved');
  const bConflictNotices = snap?.bConflictNotices || [];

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
      {typeof document !== 'undefined' &&
        createPortal(
          <SciFiViewportHud
            role="D"
            activeCount={flyingCount}
            alertCount={alertDroneCount + activeFaultsForB.length}
            statusText={
              manualId
                ? `接管 ${manualId}`
                : activeFaultsForB.length > 0
                  ? `故障处置 ${activeFaultsForB.length}`
                  : takeoffWaitDrones.length + returnWaitDrones.length > 0
                    ? `待放行 ${takeoffWaitDrones.length + returnWaitDrones.length}`
                    : '全机队受控'
            }
          />,
          document.body
        )}
      {createPortal(<FleetPool />, leftEl)}
      {createPortal(
        <>
          <WeatherWorkOrder weather={snap?.weatherMeltdown} role="D" />
          <div className="seg-row" style={{ marginBottom: 8 }}>
            <button
              type="button"
              className={rightMode === 'ops' ? 'on' : ''}
              onClick={() => setRightMode('ops')}
            >
              装备作业{takeoffWaitDrones.length + returnWaitDrones.length + activeFaultsForB.length > 0 ? ` (${takeoffWaitDrones.length + returnWaitDrones.length + activeFaultsForB.length})` : ''}
            </button>
            <button
              type="button"
              className={rightMode === 'zones' ? 'on' : ''}
              onClick={() => setRightMode('zones')}
            >
              空域管控 ({activeZoneCount}/{zones.length})
            </button>
          </div>

          {bConflictNotices.length > 0 && (
            <div className="b-global-sec" style={{ marginBottom: 8 }}>
              {bConflictNotices.slice(0, 2).map((n) => (
                <div key={n.id} className="alert-card critical" style={{ marginBottom: 5 }}>
                  <b>⚠️ 空域冲突预警 ({n.pushedBy})：{n.a} ↔ {n.b}</b>
                  <span>水平 {n.dist}m · 高差 {n.dv}m，请及时核对航路或手动接管避让</span>
                </div>
              ))}
            </div>
          )}

          {activeFaultsForB.length > 0 && (
            <div className="b-global-sec" style={{ marginBottom: 8 }}>
              <div className="b-sec-label">
                <span style={{ color: '#fda4af' }}>🔋 C 岗故障协同处置</span>
                <em className="b-sec-count warn">{activeFaultsForB.length}</em>
              </div>
              {activeFaultsForB.map((inc) => {
                const busy = faultBusyId === inc.id;
                return (
                  <div key={inc.id} className="b-confirm-card urgent" style={{ borderColor: 'rgba(244,63,94,0.55)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                      <button type="button" className="b-link-drone" onClick={() => twinStore.pickDrone(inc.droneId)}>
                        🔋 {inc.droneId} · {inc.orderId || inc.id}
                      </button>
                      <span className="badge bad">{inc.batteryTempC}°C / Δ{inc.cellDeltaV}V</span>
                    </div>
                    <div className="muted small" style={{ marginBottom: 6 }}>
                      电量 {inc.batteryPct}% · 就近降点：{inc.nearestPortName} ({inc.nearestDistM}m)
                    </div>
                    {inc.step === 'alerted' && (
                      <div className="muted small">已上报温压告警，等待 C 岗标记异常并下发就近返航指令…</div>
                    )}
                    {inc.step === 'c_frozen' && (
                      <button
                        type="button"
                        className="ctrl small warn"
                        style={{ width: '100%' }}
                        disabled={busy}
                        onClick={() => void runFaultStep(inc, 'rtb')}
                      >
                        {busy ? '执行中…' : `↩ 核对动力状态 · 执行就近返航 (${inc.nearestPortName})`}
                      </button>
                    )}
                    {inc.step === 'b_returning' && (
                      <div style={{ fontSize: 11, color: '#fde68a' }}>
                        ⏳ 正在缓速飞往「{inc.nearestPortName}」降落，接地后解锁断电冷却与日志导出…
                      </div>
                    )}
                    {inc.step === 'b_landed' && (
                      <button
                        type="button"
                        className="ctrl small warn"
                        style={{ width: '100%' }}
                        disabled={busy}
                        onClick={() => void runFaultStep(inc, 'cool')}
                      >
                        {busy ? '执行中…' : '① 执行断电与电芯冷却'}
                      </button>
                    )}
                    {inc.step === 'b_cooled' && (
                      <button
                        type="button"
                        className="ctrl small"
                        style={{ width: '100%' }}
                        disabled={busy}
                        onClick={() => void runFaultStep(inc, 'export_log')}
                      >
                        {busy ? '导出中…' : '② 导出异常飞行遥测日志 (.txt)'}
                      </button>
                    )}
                    {inc.step === 'b_logged' && (
                      <button
                        type="button"
                        className="ctrl small danger"
                        style={{ width: '100%' }}
                        disabled={busy}
                        onClick={() => void runFaultStep(inc, 'confirm_maintenance')}
                      >
                        {busy ? '提交中…' : '③ 确认电池异常 · 检修冻结并结束处置'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(takeoffWaitDrones.length > 0 || returnWaitDrones.length > 0) && rightMode === 'ops' && (
            <div className="b-global-sec" style={{ marginBottom: 8 }}>
              <div className="b-sec-label">
                <span>装卸放行 · 起飞/返航指令</span>
                <em className="b-sec-count warn">{takeoffWaitDrones.length + returnWaitDrones.length}</em>
              </div>
              {takeoffWaitDrones.map((dr) => {
                return (
                <div key={`to-${dr.id}`} className="b-confirm-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <button type="button" className="b-link-drone" onClick={() => twinStore.pickDrone(dr.id)}>
                      📦 {dr.id} · {dr.legTarget === 'pickup' ? '取货待起飞' : '装货待起飞'}
                    </button>
                    <span className="badge info">{dr.orderId || '待命任务'}</span>
                  </div>
                  <div className="muted small" style={{ marginBottom: 6 }}>
                    当前位于 {dr.locationName}，{dr.legTarget === 'pickup' ? '请确认起飞条件后放行前往取货点' : '请确认货物挂载锁紧后放行'}
                  </div>
                  <div
                    className="b-takeoff-hover-wrap"
                    onMouseEnter={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const rightOffset = Math.max(16, window.innerWidth - rect.left + 12);
                      const topPos = Math.max(76, Math.min(window.innerHeight - 230, rect.top - 36));
                      setHoveredTakeoff({ droneId: dr.id, top: topPos, right: rightOffset });
                    }}
                    onMouseLeave={() => setHoveredTakeoff((cur) => (cur?.droneId === dr.id ? null : cur))}
                    onFocus={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const rightOffset = Math.max(16, window.innerWidth - rect.left + 12);
                      const topPos = Math.max(76, Math.min(window.innerHeight - 230, rect.top - 36));
                      setHoveredTakeoff({ droneId: dr.id, top: topPos, right: rightOffset });
                    }}
                    onBlur={() => setHoveredTakeoff((cur) => (cur?.droneId === dr.id ? null : cur))}
                  >
                    <button
                      type="button"
                      className="ctrl small go"
                      style={{ width: '100%' }}
                      disabled={gateBusyId === dr.id}
                      onClick={() => {
                        setHoveredTakeoff(null);
                        void sendTakeoffOrReturnCmd(dr.id, 'takeoff');
                      }}
                    >
                      {gateBusyId === dr.id ? '下达中…' : '🛫 下达起飞指令'}
                    </button>
                  </div>
                </div>
                );
              })}
              {returnWaitDrones.map((dr) => (
                <div key={`rt-${dr.id}`} className="b-confirm-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <button type="button" className="b-link-drone" onClick={() => twinStore.pickDrone(dr.id)}>
                      🛬 {dr.id} · 卸货待返航
                    </button>
                    <span className="badge ok">电量 {Number(dr.battery).toFixed(0)}%</span>
                  </div>
                  <div className="muted small" style={{ marginBottom: 6 }}>
                    已于 {dr.locationName} 完成送达卸货，请选择返航回巢或就地待命
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    <button
                      type="button"
                      className="ctrl small go"
                      disabled={gateBusyId === dr.id}
                      onClick={() => void sendTakeoffOrReturnCmd(dr.id, 'return')}
                    >
                      ↩ 下达返航指令
                    </button>
                    <button
                      type="button"
                      className="ctrl small"
                      disabled={gateBusyId === dr.id}
                      onClick={() => void sendTakeoffOrReturnCmd(dr.id, 'standby_here')}
                    >
                      ✓ 就地待命
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {rightMode === 'zones' ? (
            <div className="b-global-pane">
              <div className="b-global-head">
                <div className="b-global-title-wrap">
                  <span className={`b-live-dot${activeZoneCount > 0 ? ' alert' : ''}`} />
                  <div>
                    <h3 className="b-global-title">空域禁飞区管控</h3>
                    <span className="b-global-sub">NFZ CONTROL · {activeZoneCount}/{zones.length} 生效</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="cmd tiny warn"
                  id="d-zone-add"
                  onClick={() => window.dispatchEvent(new CustomEvent('twin:nfz-place', { detail: { on: true, returnRole: 'D' } }))}
                >
                  + 手绘禁飞区
                </button>
              </div>
              <div className="muted small" style={{ marginBottom: 6, lineHeight: 1.45 }}>
                点击「+ 手绘禁飞区」可在左侧三维地图框选任意多边形；启停、改名或删除均实时写入 MySQL 并同步 C 岗五道闸与 D 岗自动绕飞。
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7, overflowY: 'auto', flex: 1 }}>
                {zones.length ? (
                  zones.map((z) => {
                    const areaHa = ((z.areaSqM || Math.PI * Number(z.radiusM || 150) ** 2) / 10000).toFixed(2);
                    return (
                      <div key={z.id} className={`dv-zone-card${z.active ? ' active-nfz' : ''}`}>
                        <div className="dv-zone-card-top">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                            <span className={`dv-pulse-orb ${z.active ? 'bad' : 'cyan'}`} />
                            <b style={{ color: '#7ef9ff', fontSize: 11 }}>{z.id}</b>
                            <span style={{ color: '#e6f8ff', fontWeight: 600, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {z.name}
                            </span>
                          </div>
                          <span className={`badge ${z.active ? 'bad' : 'info'}`}>{z.active ? '生效中' : '未启用'}</span>
                        </div>
                        <div className="dv-zone-card-meta">
                          <span>
                            {z.shape === 'polygon' && Array.isArray(z.polygon)
                              ? `多边形 ${z.polygon.length} 点 · ${areaHa}万㎡`
                              : `圆形 R=${z.radiusM || 150}m · ${areaHa}万㎡`}
                          </span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="cmd tiny"
                              onClick={async () => {
                                await fetch('/api/zones/toggle', {
                                  method: 'POST',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ id: z.id }),
                                });
                                await refreshSnapshot();
                              }}
                            >
                              {z.active ? '撤除' : '启用'}
                            </button>
                            <button type="button" className="cmd tiny" onClick={() => openZoneModal(z)}>
                              改名
                            </button>
                            <button
                              type="button"
                              className="cmd tiny warn"
                              onClick={async () => {
                                const ok = await showConfirm(`确认删除管控空域「${z.name}」(${z.id})？`, {
                                  title: '删除管控空域',
                                  detail: '删除后该空域限制将立即从三维地图和 MySQL zone 表移除，航线将重新规划。',
                                  tone: 'bad',
                                  confirmText: '确认删除',
                                });
                                if (!ok) return;
                                try {
                                  const res = await fetch('/api/zones/remove', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ id: z.id }),
                                  });
                                  const data = (await res.json()) as { error?: string };
                                  if (!res.ok || data.error) throw new Error(data.error || '删除失败');
                                  await refreshSnapshot();
                                  flashGlobalNotice(true, `✓ 已删除管控空域「${z.name}」`);
                                } catch (err) {
                                  await showAlert(err instanceof Error ? err.message : '删除失败', { title: '删除空域失败', tone: 'bad' });
                                }
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="muted small" style={{ padding: '14px 0', textAlign: 'center' }}>
                    暂无管控空域，点击右上角「+ 手绘禁飞区」新增
                  </div>
                )}
              </div>
              {globalNotice && (
                <div className={`b-global-feedback${globalNotice.ok ? ' ok' : ''}`} role="status">
                  {globalNotice.text}
                </div>
              )}
            </div>
          ) : !active ? (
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
                    <div key={key} className="b-confirm-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                        <button
                          type="button"
                          className="b-link-drone"
                          onClick={() => twinStore.pickDrone(bo.droneId)}
                          title="点击查看单机遥测与 3D 位置"
                        >
                          📥 {bo.droneId} · {bo.displayId || bo.id}
                        </button>
                        <span className="badge info">七项翻牌核验</span>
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
                        {busy ? '放行中…' : fleetPolicy.manualTakeoffGate !== false ? '✓ 安检合格 · 确认接单' : '✓ 安检合格 · 放行起飞'}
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
                  <b>装卸人工放行（起飞 / 返航）</b>
                  <span>
                    {fleetPolicy.manualTakeoffGate !== false
                      ? '仅人工确认模式需 D 岗放行，自动飞行无需确认'
                      : '已关闭：装卸完成后自动起飞与返航'}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={fleetPolicy.manualTakeoffGate !== false}
                  aria-label="装卸人工放行"
                  className={`b-switch${fleetPolicy.manualTakeoffGate !== false ? ' on' : ''}`}
                  disabled={policySaving}
                  onClick={() => void updateFleetPolicy({ manualTakeoffGate: fleetPolicy.manualTakeoffGate === false })}
                >
                  <i />
                </button>
              </div>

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
                <div key={key} className="b-confirm-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <b style={{ color: '#fff', fontSize: 12 }}>📥 待出库核验 · {bo.droneId}</b>
                    <span className="badge info">七项翻牌核验</span>
                  </div>
                  <div className="muted small" style={{ marginBottom: 6 }}>
                    {bo.displayId || bo.id} · {bo.fromName || bo.from_port} → {bo.toName || bo.to_port} ({bo.combinedKg ?? bo.weight_kg}kg · 耗电{bo.estBatteryPct || 0}%)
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
                    {busy ? '安检放行中…' : fleetPolicy.manualTakeoffGate !== false ? '✓ 安检合格 · 确认接单' : '✓ 安检合格 · 接单起飞'}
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
                // 后端手动判达阈值为物理 28m，换算至 4.2× 逻辑显示里程为 118m
                const arrivalRangeM = Math.round(28 * 4.2);
                const inRange = distM <= arrivalRangeM;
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
                        ? `已进入目标范围（≤${arrivalRangeM}m），请降高至 ${maxAlt}m 内自动${isPickup ? '装货' : '签收回单'}`
                        : `飞至目标 ${arrivalRangeM}m 内且高度 ≤${maxAlt}m 自动${isPickup ? '装货' : '签收回单并交还控制权'}`}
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

              <BDroneTelemetry
                key={active.id}
                drone={active}
                statusLabel={KIND_STATUS[active.status] || active.status}
                cruiseKmh={cruiseMpsRef.current * (snap?.timeScale || 1) * 3.6}
                lowBatteryThreshold={fleetPolicy.lowBatteryThresholdPct}
              />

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
        )}
        </>,
        rightEl
      )}
      {hoveredTakeoff && (() => {
        const dr = takeoffWaitDrones.find((x) => x.id === hoveredTakeoff.droneId);
        if (!dr) return null;
        const pf = dr.preflight;
        const batPct = pf?.batteryPct ?? Number(dr.battery || 0);
        const batOk = pf ? pf.batteryOk : batPct >= 25;
        const healthVal = pf?.healthScore ?? Number(dr.healthScore || 95);
        const healthOk = pf ? pf.healthOk : healthVal >= 65;
        const windVal = pf?.windMps ?? (snap?.weatherMeltdown?.active ? 12 : 2.4);
        const windOk = pf ? pf.windOk : windVal <= 10;
        const nfzOk = pf ? pf.nfzClear : !snap?.weatherMeltdown?.active;
        const opOk = pf ? pf.operationOk : true;
        const distM = pf?.routeDistM ?? dr.planMeta?.routeDistM ?? 0;
        const distLabel = distM >= 1000 ? `${(distM / 1000).toFixed(2)} km` : `${distM} m`;
        const allOk = batOk && healthOk && windOk && nfzOk && opOk;
        return createPortal(
          <div
            className="b-takeoff-preflight-popover open"
            role="tooltip"
            style={{ top: hoveredTakeoff.top, right: hoveredTakeoff.right }}
          >
            <div className="b-tp-head">
              <b>放行前五项实时检核 · {dr.id}</b>
              <span className={`badge ${allOk ? 'ok' : 'bad'}`}>
                {allOk ? '5/5 合格 ✓' : '存在受限项'}
              </span>
            </div>
            <div className="b-tp-sub">
              {dr.planMeta
                ? `${dr.planMeta.fromName} → ${dr.planMeta.toName}（${distLabel} · 预计耗电 ${pf?.estBatteryPct ?? dr.planMeta.estBatteryPct}%）`
                : `航距 ${distLabel}`}
            </div>
            <div className="b-check-grid b-tp-grid">
              <div className={`b-check-item ${batOk ? 'ok' : 'bad'}`}>
                <span>电量校验</span>
                <b>{batPct.toFixed(1)}% {batOk ? '✓' : '✗'}</b>
              </div>
              <div className={`b-check-item ${healthOk ? 'ok' : 'bad'}`}>
                <span>机体健康</span>
                <b>{healthVal.toFixed(1)}分 {healthOk ? '✓' : '✗'}</b>
              </div>
              <div className={`b-check-item ${windOk ? 'ok' : 'bad'}`}>
                <span>实时风速</span>
                <b>{windVal}m/s {windOk ? '✓' : '✗'}</b>
              </div>
              <div className={`b-check-item ${nfzOk ? 'ok' : 'bad'}`}>
                <span>禁飞空域</span>
                <b>{nfzOk ? '净空 ✓' : '受限 ✗'}</b>
              </div>
              <div className={`b-check-item ${opOk ? 'ok' : 'bad'}`}>
                <span>预约/排班/权限</span>
                <b>{opOk ? '符合 ✓' : '受限 ✗'}</b>
              </div>
            </div>
          </div>,
          document.body
        );
      })()}
      {editingZone &&
        createPortal(
          <div
            className="wb-modal open"
            id="zone-edit-modal"
            onClick={(e) => {
              if (e.target === e.currentTarget) setEditingZone(null);
            }}
          >
            <div className="wb-box">
              <div className="wb-head">
                <div>
                  <h3 style={{ margin: 0, color: '#fff', fontSize: 16 }}>编辑管控空域 · {editingZone.id}</h3>
                  <div className="muted small" style={{ marginTop: 3 }}>
                    修改区域名称{editingZone.shape === 'polygon' ? '' : '或管控半径'}后实时同步至 3D 地图、C 岗五道闸与 audit_log
                  </div>
                </div>
                <button type="button" className="cmd tiny warn" onClick={() => setEditingZone(null)}>
                  关闭 ✕
                </button>
              </div>
              <div
                className="a-form-grid"
                style={{ gridTemplateColumns: editingZone.shape === 'polygon' ? '1fr' : '2fr 1fr' }}
              >
                <label>
                  管控区域名称 *
                  <input
                    id="dz-name"
                    maxLength={48}
                    placeholder="例如：五谷台施工临时禁飞区"
                    value={zoneName}
                    onChange={(e) => setZoneName(e.target.value)}
                  />
                </label>
                {editingZone.shape !== 'polygon' && (
                  <label>
                    管控半径 (60–600m)
                    <input
                      id="dz-radius"
                      type="number"
                      min={60}
                      max={600}
                      step={10}
                      value={zoneRadius}
                      onChange={(e) => setZoneRadius(e.target.value)}
                    />
                  </label>
                )}
              </div>
              {editingZone.shape === 'polygon' && (
                <div className="muted small" style={{ marginBottom: 10 }}>
                  形状：任意多边形 · {editingZone.polygon?.length || 0} 个顶点 · 约{' '}
                  {((editingZone.areaSqM || 0) / 10000).toFixed(2)} 万㎡
                </div>
              )}
              <div id="dz-err" style={{ color: '#ff8a96', fontSize: 12, minHeight: 18, marginBottom: 8 }}>
                {zoneError}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="ctrl small" onClick={() => setEditingZone(null)}>
                  取消
                </button>
                <button type="button" className="ctrl small go" id="dz-save" onClick={() => void handleSaveZone()}>
                  保存修改
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
      <ConsoleBottomBar slotEl={bottomEl} />
    </>
  );
}
