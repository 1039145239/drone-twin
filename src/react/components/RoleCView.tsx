import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { FleetPool } from './FleetPool';
import { DroneCard } from './DroneCard';
import { ConsoleBottomBar } from './ConsoleBottomBar';
import { GROUP_MARGIN_FAILED, MARGIN_FAILED, MATCH_FAILED_PREFIX } from '../../../shared/dispatch_stages.mjs';
import type { OrderItem, OrderMatchPending } from '../../types/twin';

const GATE_DEFS: Array<[string, string]> = [
  ['radius', '① 作业半径'],
  ['payload', '② 机型载荷'],
  ['battery', '③ 电池电量'],
  ['schedule', '④ 预约/排班/空域/服务'],
  ['cost', '⑤ 综合成本与毛利'],
];

const EMPTY_ORDERS: OrderItem[] = [];
const DEMO_ORDER_SOURCE = 'c_demo';
type MatchPurpose = 'manual' | 'businessOverride';

export function RoleCView() {
  const role = useTwinSelector((s) => s.role);
  const authenticated = useTwinSelector((s) => s.authUser !== null);
  const snap = useTwinSelector((s) => s.snapshot);
  const orders = useTwinSelector((s) => s.orders);
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);

  const [cDispatchMode, setCDispatchMode] = useState<'auto' | 'confirm_b'>('auto');
  const [switchingDispatchMode, setSwitchingDispatchMode] = useState(false);
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [cDispatchNotice, setCDispatchNotice] = useState('');
  const [pending, setPending] = useState<OrderMatchPending | null>(null);
  const [matchPurpose, setMatchPurpose] = useState<MatchPurpose>('manual');
  const [verifiedMatch, setVerifiedMatch] = useState<string | null>(null);
  const [businessDispatching, setBusinessDispatching] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(null);
  const [gateAnimStep, setGateAnimStep] = useState(5);
  const [creatingDemoOrder, setCreatingDemoOrder] = useState(false);
  const [demoOrderNotice, setDemoOrderNotice] = useState('');
  const [pendingPreflightIds, setPendingPreflightIds] = useState<string[]>([]);

  const leftEl = typeof document !== 'undefined' ? document.getElementById('react-panel-left') : null;
  const rightEl = typeof document !== 'undefined' ? document.getElementById('react-panel-right') : null;
  const bottomEl = typeof document !== 'undefined' ? document.getElementById('react-panel-bottom') : null;

  // Refresh orders when switching back to Role C
  useEffect(() => {
    if (role !== 'C' || !authenticated) return;
    const controller = new AbortController();
    fetch('/api/orders?limit=25', { cache: 'no-store', signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { orders?: OrderItem[] } | null) => {
        if (!controller.signal.aborted && d?.orders) twinStore.setOrders(d.orders);
      })
      .catch((error) => {
        if (!controller.signal.aborted) console.warn('订单列表刷新失败', error);
      });
    return () => controller.abort();
  }, [role, authenticated]);

  // Keep dispatch mode in sync with backend default if user hasn't manually overridden
  useEffect(() => {
    if (!userPickedMode && (snap?.defaultDispatchMode === 'auto' || snap?.defaultDispatchMode === 'confirm_b')) {
      setCDispatchMode(snap.defaultDispatchMode);
    }
  }, [snap?.defaultDispatchMode, userPickedMode]);

  // Gate 5-light reveal animation
  useEffect(() => {
    if (!pending) return;
    setGateAnimStep(1);
    const id = window.setInterval(() => {
      setGateAnimStep((prev) => {
        if (prev >= 5) {
          window.clearInterval(id);
          return 5;
        }
        return prev + 1;
      });
    }, 150);
    return () => window.clearInterval(id);
  }, [pending?.order.id]);

  async function refreshOrdersAndSnap() {
    try {
      const [ordRes, snapRes] = await Promise.all([
        fetch('/api/orders?limit=25', { cache: 'no-store' }),
        fetch('/api/snapshot', { cache: 'no-store' }),
      ]);
      if (ordRes.ok) {
        const d = (await ordRes.json()) as { orders?: OrderItem[] };
        twinStore.setOrders(d.orders || []);
      }
      if (snapRes.ok) {
        twinStore.setSnapshot(await snapRes.json());
      }
    } catch {
      /* ignore */
    }
  }

  const autoConfirm = snap?.autoConfirmOrders ?? true;
  const isOverrideMatch = matchPurpose === 'businessOverride';
  const canShowMatch = pending !== null && (isOverrideMatch || !autoConfirm || pending.order.extra?.source === DEMO_ORDER_SOURCE);
  const matchOrderId = canShowMatch ? pending?.order.id : undefined;
  const matchDispatchMode = (isOverrideMatch && pending?.order.dispatchMode) || cDispatchMode;
  const matchKey = `${matchOrderId}:${matchDispatchMode}`;

  useEffect(() => {
    if (role !== 'C' || !authenticated || !matchOrderId || businessDispatching || cancellingOrderId) return;
    const controller = new AbortController();
    const url = '/api/orders/score?' + new URLSearchParams({ orderId: matchOrderId, mode: matchDispatchMode });
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
        const res = await fetch(url, { cache: 'no-store', signal });
        const updated = res.ok ? (await res.json()) as OrderMatchPending : null;
        if (controller.signal.aborted || document.visibilityState !== 'visible') return;
        setVerifiedMatch(updated ? matchKey : null);
        if (updated || res.status === 404 || res.status === 409) {
          setPending((current) => current?.order.id === matchOrderId ? updated : current);
        }
      } catch {
        if (!controller.signal.aborted) setVerifiedMatch(null);
      } finally {
        inFlight = false;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') setVerifiedMatch(null);
      else void refresh();
    };
    void refresh();
    const interval = window.setInterval(refresh, 1000);
    window.addEventListener('twin:refresh-open-match', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener('twin:refresh-open-match', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [role, authenticated, matchOrderId, matchDispatchMode, matchKey, businessDispatching, cancellingOrderId]);

  // Clear open match if order cancelled or no longer pending
  const memOrders = snap?.orders ?? EMPTY_ORDERS;
  const combinedOrderRows = [...memOrders, ...orders];
  const cancelledIds = new Set(combinedOrderRows.filter((o) => o?.status === 'cancelled').map((o) => o.id));
  const previewRow = pending ? combinedOrderRows.find((o) => o?.id === pending.order.id) : null;
  useEffect(() => {
    if (pending && (!canShowMatch || cancelledIds.has(pending.order.id) || (previewRow && previewRow.status !== 'pending'))) {
      setPending(null);
    }
  }, [pending?.order.id, canShowMatch, previewRow?.status, cancelledIds.size]);

  if (role !== 'C' || !leftEl || !rightEl) return null;

  const dispatchToB = cDispatchMode === 'confirm_b';
  const dispatchControlsBusy = switchingDispatchMode || businessDispatching || cancellingOrderId !== null;

  async function openOrderMatch(url: string, options: RequestInit, purpose: MatchPurpose = 'manual') {
    try {
      const r = await fetch(url, options);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || '撮合请求失败');
      setVerifiedMatch(null);
      setMatchPurpose(purpose);
      setPending(data as OrderMatchPending);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '撮合请求失败');
    }
    await refreshOrdersAndSnap();
  }

  async function sendDispatchAction(url: string, orderId: string, values: Record<string, unknown>, confirmationNotice?: string) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, ...values }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '派单失败');
      setPending((current) => current?.order.id === orderId ? null : current);
      const count = data.queuedCount ?? 0;
      if (confirmationNotice) {
        setCDispatchNotice(confirmationNotice);
      } else if (data.taskId) {
        const stage = data.mode === 'confirm_b' ? '等待 B 岗安检' : '按指令自动飞行';
        setCDispatchNotice(`${orderId} ${data.businessOverride ? '已经营特批派给' : '已派给'} ${data.drone}，${stage}${count ? `。同组另有 ${count} 个架次已入队` : ''}`);
      } else {
        const stage = data.mode === 'confirm_b' ? '等待派给 B 岗' : '等待自动派单';
        setCDispatchNotice(`${orderId} · ${count} 架次已入队，${stage}${data.waitingReason ? `。${data.waitingReason}` : ''}`);
      }
    } catch (e) {
      window.alert(e instanceof Error ? e.message : '派单失败');
    }
    await refreshOrdersAndSnap();
  }

  function releaseOrder(orderId: string) {
    return sendDispatchAction('/api/orders/release', orderId, { mode: cDispatchMode });
  }

  async function cancelPendingOrder(orderId: string, isGroup: boolean) {
    const confirmText = isGroup ? `确认取消订单 ${orderId} 所属的整笔合运订单？` : `确认取消订单 ${orderId}？`;
    if (dispatchControlsBusy || !window.confirm(confirmText)) return;
    setCancellingOrderId(orderId);
    try {
      const res = await fetch('/api/orders/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '取消订单失败');
      setPending((current) => current?.order.id === orderId ? null : current);
      const refund = data.refundStatus === 'succeeded' ? `，已模拟退款 ¥${Number(data.refundAmount).toFixed(2)}` : '';
      setCDispatchNotice(`订单 ${orderId} 已取消${refund}`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '取消订单失败');
    } finally {
      await refreshOrdersAndSnap();
      setCancellingOrderId(null);
    }
  }

  function confirmForAutomaticMatching(orderId: string, needsPayment: boolean) {
    const action = needsPayment ? 'match' : dispatchToB ? 'to_b' : 'auto_dispatch';
    return sendDispatchAction('/api/orders/confirm', orderId, { action, mode: cDispatchMode },
      needsPayment ? `${orderId} 已确认，付款后进入派单队列` : undefined);
  }

  async function dispatchWithBusinessOverride(orderId: string, droneId: string) {
    setBusinessDispatching(true);
    setVerifiedMatch(null);
    try {
      await sendDispatchAction('/api/orders/dispatch', orderId, { droneId, mode: matchDispatchMode, businessOverride: true });
    } finally {
      setBusinessDispatching(false);
    }
  }

  async function generateDemoOrder() {
    setCreatingDemoOrder(true);
    setDemoOrderNotice('');
    try {
      const response = await fetch('/api/orders/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: DEMO_ORDER_SOURCE, hold: true, receiverName: '调度演练', receiverPhone: '—', cargoName: '模拟货物' }),
      });
      const data = await response.json() as { order?: { id: string }; error?: string };
      if (!response.ok || !data.order?.id) throw new Error(data.error || '生成模拟订单失败');
      setDemoOrderNotice(`模拟订单 ${data.order.id} 已生成，可在订单池打开撮合。`);
      await refreshOrdersAndSnap();
    } catch (error) {
      setDemoOrderNotice(error instanceof Error ? error.message : '生成模拟订单失败');
    } finally {
      setCreatingDemoOrder(false);
    }
  }

  async function changeDispatchControl(changes: { autoConfirm?: boolean; defaultDispatchMode?: 'auto' | 'confirm_b' }) {
    if (dispatchControlsBusy) return;
    setSwitchingDispatchMode(true);
    try {
      const res = await fetch('/api/orders/confirm-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      const result = await res.json();
      if (!res.ok || !result.ok) throw new Error(result.error || '派单模式切换失败');
      if (changes.defaultDispatchMode) setUserPickedMode(true);
      setCDispatchMode(result.defaultDispatchMode);
      setCDispatchNotice('');
      await refreshOrdersAndSnap();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : '派单模式切换失败');
    } finally {
      setSwitchingDispatchMode(false);
    }
  }

  async function handleTakeoverToAuto(boId: string, taskId?: string | number | null) {
    const key = String(taskId ?? boId);
    if (pendingPreflightIds.includes(key)) return;
    setPendingPreflightIds((p) => [...p, key]);
    try {
      const res = await fetch('/api/b/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: boId, taskId, actor: 'C' }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '安检放行失败');
    } catch (err) {
      window.alert(err instanceof Error ? err.message : '安检放行失败');
    } finally {
      setPendingPreflightIds((p) => p.filter((x) => x !== key));
      await refreshOrdersAndSnap();
    }
  }

  // Merge orders cleanly
  const merged: OrderItem[] = [];
  const seenIds = new Set<string>();
  for (const o of combinedOrderRows) {
    if (!o || cancelledIds.has(o.id) || seenIds.has(o.id)) continue;
    seenIds.add(o.id);
    merged.push(o);
  }

  const isMelt = Boolean(snap?.weatherMeltdown?.active);
  const aborted = memOrders.filter((o) => (o as OrderItem & { aborted?: boolean }).aborted && !cancelledIds.has(o.id)) as Array<OrderItem & { reason?: string }>;
  const conflicts = snap?.conflicts || [];
  const cands = pending?.candidates || [];
  const eligibleCount = cands.filter((c) => !c.reject).length;
  const visibleCandidates = cands.filter((c, index) => index < 6 || c.businessOverrideEligible);

  return (
    <>
      {createPortal(<FleetPool />, leftEl)}
      {createPortal(
        <>
          <DroneCard role="C" />

          <h3 className="panel-title">订单确认与派单模式</h3>
          <div className="seg-row">
            {([
              [true, '✓ 自动确认+撮合'],
              [false, '✋ 手动确认订单'],
            ] as Array<[boolean, string]>).map(([val, lbl]) => (
              <button
                key={String(val)}
                type="button"
                className={autoConfirm === val ? 'on' : ''}
                disabled={dispatchControlsBusy}
                onClick={() => void changeDispatchControl({ autoConfirm: val })}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="seg-row">
            {([
              ['auto', '模式一 · 自动飞行'],
              ['confirm_b', '模式二 · 派给B岗'],
            ] as Array<['auto' | 'confirm_b', string]>).map(([m, lbl]) => (
              <button
                key={m}
                type="button"
                className={cDispatchMode === m ? 'on' : ''}
                disabled={dispatchControlsBusy}
                onClick={() => void changeDispatchControl({ defaultDispatchMode: m })}
              >
                {lbl}
              </button>
            ))}
          </div>

          {cDispatchNotice && (
            <div className="muted small" role="status">
              {cDispatchNotice}
            </div>
          )}

          {pending && canShowMatch && (
            <div
              className="match-box"
              style={{
                marginTop: 4,
                marginBottom: 10,
                padding: '8px 10px',
                background: 'rgba(18, 36, 56, 0.78)',
                border: '1px solid rgba(40, 215, 255, 0.45)',
                borderRadius: 8,
              }}
            >
              <div className="panel-head">
                <div className="match-title">
                  {isOverrideMatch ? '经营特批校核' : '五约束亮灯撮合'} · {pending.order.from_port}→{pending.order.to_port} ({pending.order.weight_kg}kg)
                </div>
                <button
                  type="button"
                  className="cmd tiny"
                  onClick={() => {
                    setPending(null);
                    setVerifiedMatch(null);
                  }}
                >
                  {isOverrideMatch ? '关闭特批校核' : '收起撮合'}
                </button>
              </div>

              <div className="gate-list">
                {GATE_DEFS.map(([gKey, gLabel], idx) => {
                  const lit = idx + 1 <= gateAnimStep;
                  const passCnt = cands.filter((c) => c.gates?.[gKey]?.ok).length;
                  const topCand = cands[0];
                  const detail = lit
                    ? `${passCnt}/${cands.length} 架达标` + (topCand?.gates?.[gKey]?.detail ? ` · ${topCand.gates[gKey].detail}` : '')
                    : '校核中...';
                  return (
                    <div key={gKey} className="gate-item">
                      <span className={`gate-lamp ${!lit ? 'wait' : passCnt > 0 ? 'pass' : 'fail'}`} />
                      <span style={{ color: lit ? (passCnt > 0 ? '#cfe6ff' : '#ff9ca6') : '#8fb6cf' }}>
                        {gLabel}：{detail}
                      </span>
                    </div>
                  );
                })}
              </div>

              {gateAnimStep >= 5 && (
                <>
                  <div className={eligibleCount ? 'muted small' : 'bad small'}>
                    {eligibleCount ? `${eligibleCount} 架设备通过全部五项约束` : '当前没有设备同时通过五项约束'}
                  </div>
                  <div className="muted small">同一机体前四项全绿、仅第⑤项毛利未达标时可经营特批。</div>
                  {visibleCandidates.map((c) => (
                    <div key={c.drone} role="group" aria-label={`${c.drone} 派单校核`}
                      className={`match-row${c.reject && !c.businessOverrideEligible ? ' rejected' : ''}`}>
                      <span className="m-id">{c.drone}</span>
                      <div className="m-meta">
                        <div className="match-gates">
                          {GATE_DEFS.map(([key, label]) => {
                            const gate = c.gates?.[key];
                            const description = `${label}${gate?.detail ? `：${gate.detail}` : ''}`;
                            return (
                              <span key={key} className={`gate-lamp ${gate?.ok ? 'pass' : 'fail'}`} role="img"
                                title={description} aria-label={`${label} ${gate?.ok ? '达标' : '未达标'}`} />
                            );
                          })}
                        </div>
                        {c.reject || `${c.dist_m}m · ${c.battery}% · 成本¥${c.unit_cost}/利¥${c.est_margin}${c.is_aged ? ' [老年机降权]' : ''}`}
                      </div>
                      <b className="m-score">{c.reject ? '—' : c.score.toFixed(3)}</b>
                      <div className="match-actions">
                        {!isOverrideMatch && !c.reject && (
                          <button
                            type="button"
                            className="cmd tiny"
                            disabled={dispatchControlsBusy}
                            onClick={() => sendDispatchAction('/api/orders/dispatch', pending.order.id, { droneId: c.drone, mode: cDispatchMode })}
                          >
                            {dispatchToB ? '派给 B 岗' : '自动飞行派单'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="cmd tiny warn business-override"
                          disabled={dispatchControlsBusy || isMelt || verifiedMatch !== matchKey || !c.businessOverrideEligible}
                          onClick={() => void dispatchWithBusinessOverride(pending.order.id, c.drone)}
                        >
                          经营特批派发
                        </button>
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          <div className="panel-head">
            <h3 className="panel-title">订单池</h3>
          </div>

          {!merged.length && (
            <div className="muted small">当前暂无订单，请通过小程序下单。</div>
          )}

          {merged.slice(0, 6).map((o) => {
            const mem = memOrders.find((x) => x.id === o.id) || o;
            const st = mem.status || o.status;
            let ex: Record<string, unknown> = {};
            try {
              ex = o.extra ? (typeof o.extra === 'string' ? JSON.parse(o.extra) : o.extra) : {};
            } catch {
              ex = {};
            }
            const svc = ex.serviceType === 'spray' ? '打药' : ex.serviceType === 'spread' ? '撒肥' : '吊运';
            const isDemo = ex.source === DEMO_ORDER_SOURCE;
            const src = isDemo ? '模拟' : ex.source === 'miniapp' ? '小程序' : ex.source === 'd_live' ? 'D岗直播' : '调度';
            const srcCls = ex.source === 'miniapp' ? 'info' : ex.source === 'd_live' ? 'warn' : 'ok';
            const receiver = String(ex.farmerName || ex.receiverName || '彭城坝农户');
            const phone = String(ex.farmerPhone || '180****6521');
            const cargo = String(ex.cargoName || ex.material || ex.crop || svc);
            const scaleTxt = ex.acreage ? `${ex.acreage}亩` : `${o.weight_kg}kg`;
            const plotTxt = String(ex.plotName || mem.toName || o.toName || o.to_port);
            const fromTxt = String(mem.fromName || o.fromName || o.from_port);
            const chainTxt =
              mem.taskChainStage ||
              o.taskChainStage ||
              (st === 'delivered'
                ? '已回单'
                : st === 'in_flight'
                  ? '作业中'
                  : st === 'awaiting_b'
                    ? '已派单（待B确认）'
                    : st === 'assigned'
                      ? '已派单'
                      : '待撮合');
            const isUnconfirmed = st === 'pending' && (mem.confirmStatus ?? o.confirmStatus) === 'unconfirmed';
            const matchFailure = st === 'pending' && !isUnconfirmed && chainTxt.startsWith(MATCH_FAILED_PREFIX)
              ? chainTxt.slice(MATCH_FAILED_PREFIX.length)
              : null;
            const manualMatching = !autoConfirm || isDemo;
            const needsPayment = ex.paymentRequired === true && (mem.paymentStatus ?? o.paymentStatus) !== 'succeeded';
            const canRelease = !needsPayment && (mem.hold ?? o.hold) && (!dispatchToB || !manualMatching);
            const canOpenOverride = !manualMatching && (matchFailure === MARGIN_FAILED || matchFailure === GROUP_MARGIN_FAILED);
            const canCancel = isUnconfirmed || Boolean(matchFailure);
            const stCls =
              matchFailure ? 'bad' : st === 'delivered' ? 'ok' : isUnconfirmed || st === 'awaiting_b' || st === 'land_transfer' ? 'warn' : 'info';

            const groupSibs = ex.splitGroupId
              ? merged.filter((m) => m.extra?.splitGroupId === ex.splitGroupId)
              : [o];
            const activeDronesForOrder = (snap?.drones || []).filter((d) =>
              groupSibs.some((s) => s.id === d.orderId)
            );

            return (
              <div
                key={o.id}
                className="order-card"
                title="点击定位地图锚点 / 跟随执飞无人机"
                onClick={() => {
                  const dr = activeDronesForOrder[0] || (snap?.drones || []).find((d) => d.orderId === o.id);
                  if (dr) twinStore.pickDrone(dr.id);
                  else window.dispatchEvent(new CustomEvent('twin:fly-port', { detail: { portId: o.to_port || o.from_port } }));
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <span className={`badge ${srcCls}`}>{src}</span>
                  <b>{o.id}</b>
                  <span className={`badge ${stCls}`} style={{ marginLeft: 'auto' }}>
                    {matchFailure ? '撮合失败' : isUnconfirmed ? '待人工确认' : chainTxt}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 10, marginTop: 3 }}>
                  {receiver}{!isDemo && ` (${phone})`} · {cargo} {scaleTxt}
                </div>
                {matchFailure && <div className="bad small">{matchFailure}</div>}
                <div style={{ fontSize: 10.5, color: '#cfe6ff', marginTop: 2 }}>
                  起运: {fromTxt} → 目的: {plotTxt}
                </div>
                {ex.schedule && ex.schedule !== '立即出发' ? (
                  <div className="muted small">预约 {String(ex.schedule)}</div>
                ) : null}

                {activeDronesForOrder.length > 1 && (
                  <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                    {activeDronesForOrder.map((dr, idx) => (
                      <button
                        key={dr.id}
                        type="button"
                        className={`cmd tiny${selectedDroneId === dr.id ? ' on' : ''}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          twinStore.pickDrone(dr.id);
                        }}
                      >
                        架次{idx + 1}:{dr.id}
                      </button>
                    ))}
                  </div>
                )}

                {st === 'pending' && (canCancel || manualMatching || canRelease || canOpenOverride) && (
                  <div style={{ display: 'flex', gap: 5, marginTop: 5, flexWrap: 'wrap' }}>
                    {isUnconfirmed ? (
                      <button
                        type="button"
                        className="cmd tiny"
                        disabled={dispatchControlsBusy}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (manualMatching) {
                            void openOrderMatch('/api/orders/confirm', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ orderId: o.id, action: 'match', mode: cDispatchMode }),
                            });
                          } else {
                            void confirmForAutomaticMatching(o.id, needsPayment);
                          }
                        }}
                      >
                        {manualMatching ? '确认并撮合' : '确认订单'}
                      </button>
                    ) : (
                      <>
                        {manualMatching && (
                          <button
                            type="button"
                            className="cmd tiny"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void openOrderMatch(
                                '/api/orders/score?' + new URLSearchParams({ orderId: o.id, mode: cDispatchMode }),
                                { cache: 'no-store' }
                              );
                            }}
                          >
                            五约束亮灯撮合
                          </button>
                        )}
                        {canOpenOverride && (
                          <button
                            type="button"
                            className="cmd tiny warn business-override"
                            disabled={dispatchControlsBusy || isMelt}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              const mode = mem.dispatchMode ?? o.dispatchMode ?? cDispatchMode;
                              void openOrderMatch(
                                '/api/orders/score?' + new URLSearchParams({ orderId: o.id, mode }),
                                { cache: 'no-store' },
                                'businessOverride'
                              );
                            }}
                          >
                            经营特批派发
                          </button>
                        )}
                        {canRelease && (
                          <button
                            type="button"
                            className="cmd tiny"
                            disabled={dispatchControlsBusy}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void releaseOrder(o.id);
                            }}
                          >
                            放行入队
                          </button>
                        )}
                      </>
                    )}
                    {dispatchToB && manualMatching && (
                      <button
                        type="button"
                        className="cmd tiny warn"
                        disabled={dispatchControlsBusy}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void sendDispatchAction('/api/orders/confirm', o.id, { action: 'to_b' });
                        }}
                      >
                        直接派给 B 岗
                      </button>
                    )}
                    {canCancel && (
                      <button
                        type="button"
                        className="cmd tiny warn"
                        disabled={dispatchControlsBusy}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void cancelPendingOrder(o.id, Boolean(ex.splitGroupId));
                        }}
                      >
                        {cancellingOrderId === o.id ? '取消中…' : '取消订单'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {(snap?.awaitingBOrders || []).map((bo) => {
            const key = String(bo.taskId ?? bo.id);
            const isBusy = pendingPreflightIds.includes(key);
            return (
              <div key={key} className={`b-confirm-card${bo.timedOut ? ' urgent' : ''}`}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <b style={{ color: '#ffd18a', fontSize: 11.5 }}>
                    {bo.id} · 已派单（待 {bo.droneId} B岗确认）
                  </b>
                  <span className={`badge ${bo.timedOut ? 'bad' : 'warn'}`}>
                    {bo.timedOut ? '超时告警!' : `${bo.remainSec}s`}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 10, marginBottom: 6 }}>
                  {bo.fromName || bo.from_port} → {bo.toName || bo.to_port} · 若B岗未响应可接管为自动飞
                </div>
                <button
                  type="button"
                  className="cmd tiny"
                  disabled={isBusy || bo.preflightOk === false}
                  title={bo.preflightBlockers?.join('、')}
                  onClick={() => handleTakeoverToAuto(bo.id, bo.taskId)}
                >
                  {isBusy ? '安检放行中…' : '改为立即自动起飞'}
                </button>
              </div>
            );
          })}

          <h3 className="panel-title">异常应急处置与演练</h3>
          <div className="ctrl-row">
            <button
              type="button"
              className="ctrl small"
              disabled={creatingDemoOrder || dispatchControlsBusy}
              onClick={() => void generateDemoOrder()}
            >
              生成模拟订单
            </button>
          </div>
          {demoOrderNotice && <div className="muted small" role="status">{demoOrderNotice}</div>}
          <div className="ctrl-row">
            <button
              type="button"
              className="ctrl small warn"
              onClick={async () => {
                await fetch('/api/demo/fault', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                await refreshOrdersAndSnap();
              }}
            >
              故障3s补派
            </button>
            <button
              type="button"
              className="ctrl small"
              onClick={async () => {
                await fetch('/api/orders/split-demo', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ totalKg: 80 }),
                });
                await refreshOrdersAndSnap();
              }}
            >
              80kg拆单合运
            </button>
          </div>

          <button
            type="button"
            className={`ctrl small ${isMelt ? 'go' : 'danger'}`}
            style={{ width: '100%', marginBottom: 8 }}
            onClick={async () => {
              await fetch('/api/weather/meltdown', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ active: !isMelt }),
              });
              await refreshOrdersAndSnap();
            }}
          >
            {isMelt ? '✓ 解除气象熔断 · 恢复通航' : '⛈ 注入大风预警 · 全场气象熔断'}
          </button>

          {isMelt &&
            (snap?.weatherMeltdown?.landBatches || []).map((lb, idx) => {
              const pct = lb.total ? Math.round((lb.done / lb.total) * 100) : 100;
              return (
                <div key={idx} className="alert-card warn">
                  <b>🚚 改道转陆运 · {lb.batchNo}</b>
                  <span>
                    进度 {lb.done}/{lb.total} 单 · 预估发运清零倒计时 {lb.remainSec}s
                  </span>
                  <div className="pbar">
                    <i style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}

          {aborted.length > 0 && (
            <>
              <h3 className="panel-title">低电弃单 · {aborted.length}</h3>
              {aborted.map((o) => (
                <div key={o.id} className="match-row rejected">
                  <span className="m-id">{o.id}</span>
                  <span className="m-meta">
                    {o.from_port} → {o.to_port} · {o.reason || '放弃'}
                  </span>
                  <button
                    type="button"
                    className="cmd tiny"
                    onClick={async () => {
                      await fetch('/api/orders/redispatch', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ orderId: o.id }),
                      }).catch(() => {});
                      await refreshOrdersAndSnap();
                    }}
                  >
                    改派
                  </button>
                </div>
              ))}
            </>
          )}

          <div className="panel-head">
            <h3 className="panel-title">实时告警{conflicts.length ? ` · 冲突 ${conflicts.length}` : ''}</h3>
            <button
              type="button"
              className="cmd tiny"
              onClick={() => {
                void fetch('/api/demo/conflict', { method: 'POST' }).catch(() => {});
              }}
            >
              注冲突
            </button>
            <button
              type="button"
              className="cmd tiny"
              onClick={async () => {
                await fetch('/api/demo/abort', { method: 'POST' }).catch(() => {});
                await refreshOrdersAndSnap();
              }}
            >
              低电弃单
            </button>
          </div>

          {conflicts.map((c) => (
            <div key={`${c.a}-${c.b}`} className="match-row">
              <span className="m-id">{c.a}</span>
              <span className="m-meta">
                ↔ {c.b} 水平{c.dist}m 高差{c.dv}m
              </span>
              <button
                type="button"
                className="cmd tiny"
                onClick={async () => {
                  await fetch('/api/conflict/resolve', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ a: c.a, b: c.b, action: 'descend' }),
                  }).catch(() => {});
                  await refreshOrdersAndSnap();
                }}
              >
                降高分离
              </button>
            </div>
          ))}

          {(snap?.alerts || []).slice(0, 3).map((a, idx) => (
            <div key={a.id || idx} className={`alert-card ${a.level || 'info'}`}>
              <b>{a.title}</b>
              <span>{a.detail || ''}</span>
            </div>
          ))}
        </>,
        rightEl
      )}
      <ConsoleBottomBar slotEl={bottomEl} />
    </>
  );
}
