import { AdmissionGate } from './AdmissionGate';
import { WeatherWorkOrder } from './WeatherWorkOrder';
import { OpsQueue } from './Operations';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showAlert, showConfirm } from '../utils/dialog';
import { FleetPool } from './FleetPool';
import { DroneCard } from './DroneCard';
import { ConsoleBottomBar } from './ConsoleBottomBar';
import { SciFiViewportHud } from './HoloVisuals';
import { DispatchCliTerminal, type DispatchCliHandle } from './DispatchCliTerminal';
import { CMergeReview, MergeCard, PickSummary, groupFlights } from './CMergeReview';
import { cPoolStore } from '../store/cPoolStage';
import { MATCH_FAILED_PREFIX } from '../../../shared/dispatch_stages.mjs';
import type { MergeSuggestionItem, OrderItem, OrderMatchPending, SplitOptimizationPlan } from '../../types/twin';

const GATE_DEFS: Array<[string, string]> = [
  ['radius', '① 作业半径'],
  ['payload', '② 机型载荷'],
  ['battery', '③ 电池电量'],
  ['schedule', '④ 预约/排班/空域/服务'],
  ['cost', '⑤ 综合成本与毛利'],
];

const EMPTY_ORDERS: OrderItem[] = [];
const DEMO_ORDER_SOURCE = 'c_demo';

type RoleCTab = 'dispatch' | 'alerts' | 'drills';

function TabIcon({ tab }: { tab: RoleCTab }) {
  const props = {
    width: 13,
    height: 13,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (tab === 'dispatch') {
    return (
      <svg {...props}>
        <rect x="3" y="4" width="18" height="6" rx="1.5" />
        <rect x="3" y="14" width="18" height="6" rx="1.5" />
        <path d="M7 7h.01M7 17h.01" />
      </svg>
    );
  }
  if (tab === 'alerts') {
    return (
      <svg {...props}>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  );
}

function DrillIcon({ kind }: { kind: 'order' | 'split' | 'fault' | 'conflict' | 'abort' | 'weather' }) {
  const props = {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (kind) {
    case 'order':
      return (
        <svg {...props}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'split':
      return (
        <svg {...props}>
          <path d="M16 3h5v5M8 3H3v5" />
          <path d="M12 22v-8.3a4 4 0 0 0-1.17-2.83L3 3" />
          <path d="m15 9 6-6" />
        </svg>
      );
    case 'fault':
      return (
        <svg {...props}>
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      );
    case 'conflict':
      return (
        <svg {...props}>
          <circle cx="8" cy="12" r="4" />
          <circle cx="16" cy="12" r="4" />
        </svg>
      );
    case 'abort':
      return (
        <svg {...props}>
          <rect x="2" y="7" width="16" height="10" rx="2" />
          <line x1="22" y1="11" x2="22" y2="13" />
          <line x1="6" y1="10" x2="6" y2="14" />
        </svg>
      );
    case 'weather':
      return (
        <svg {...props}>
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </svg>
      );
  }
}

export function RoleCView() {
  const role = useTwinSelector((s) => s.role);
  const authenticated = useTwinSelector((s) => s.authUser !== null);
  const snap = useTwinSelector((s) => s.snapshot);
  const poolOpen = Boolean(snap?.orderPoolOpen);
  const orders = useTwinSelector((s) => s.orders);
  const ports = useTwinSelector((s) => s.ports);
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);

  const [activeTab, setActiveTab] = useState<RoleCTab>('dispatch');
  const [cDispatchMode, setCDispatchMode] = useState<'auto' | 'confirm_b'>('confirm_b');
  const [switchingDispatchMode, setSwitchingDispatchMode] = useState(false);
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [cDispatchNotice, setCDispatchNotice] = useState('');
  const [pending, setPending] = useState<OrderMatchPending | null>(null);
  const [verifiedMatch, setVerifiedMatch] = useState<string | null>(null);
  const [businessDispatching, setBusinessDispatching] = useState(false);
  const [overrideConfirm, setOverrideConfirm] = useState<{
    orderId: string;
    fromPort: string;
    toPort: string;
    weightKg: number;
    droneId: string;
    model: string;
    yearSorties: number;
    estRevenue?: number | null;
    unitCost?: number;
    estMargin?: number | null;
    mode: 'auto' | 'confirm_b';
  } | null>(null);
  const [overrideClosing, setOverrideClosing] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(null);
  const [gateAnimStep, setGateAnimStep] = useState(0);
  const [approvedKey, setApprovedKey] = useState<string | null>(null);
  const [purposeOpen, setPurposeOpen] = useState(false);
  const [creatingDemoOrder, setCreatingDemoOrder] = useState(false);
  const [injectingFault, setInjectingFault] = useState(false);
  const [drillNotice, setDrillNotice] = useState<{ text: string; targetTab?: RoleCTab } | null>(null);
  const [pendingPreflightIds, setPendingPreflightIds] = useState<string[]>([]);
  const [splitPreview, setSplitPreview] = useState<SplitOptimizationPlan | null>(null);
  const [splitConfirming, setSplitConfirming] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [backup, setBackup] = useState<OrderMatchPending | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [review, setReview] = useState<MergeSuggestionItem | null>(null);
  const [joined, setJoined] = useState(false);
  const [panel, setPanel] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const checkSeq = useRef(0);
  const [merging, setMerging] = useState(false);
  const mergeRule = `merge rule ${snap?.mergeProximityM ?? 500} ${snap?.mergeMinBatteryPct ?? 20} ${snap?.mergeMaxOrders ?? 8}`;
  const groups = snap?.mergeGroups ?? [];
  const compatible = groups.filter(g => selectedIds.every(id => g.ids.includes(id)));
  const exactGroup = compatible.find(g => g.ids.length === selectedIds.length);
  // 快照只传双单和推荐满载组。用户也可以只勾选其中几单。
  const selection = exactGroup ?? (selectedIds.length >= 3 && compatible.length
    ? { ids: selectedIds, pairKey: 'selection:' + [...selectedIds].sort().join(','), canMerge: undefined }
    : undefined);
  const candidates = new Set(groups.flatMap(g => g.ids));
  const selectable = new Set(compatible.flatMap(g => g.ids));
  const passing = new Set(compatible.filter(g => g.canMerge).flatMap(g => g.ids));
  const cliRef = useRef<DispatchCliHandle | null>(null);

  const leftEl = typeof document !== 'undefined' ? document.getElementById('react-panel-left') : null;
  const rightEl = typeof document !== 'undefined' ? document.getElementById('react-panel-right') : null;
  const bottomEl = typeof document !== 'undefined' ? document.getElementById('react-panel-bottom') : null;
  const consoleEl = typeof document !== 'undefined' ? document.getElementById('console') : null;

  // Refresh orders when switching back to Role C
  useEffect(() => {
    if (role !== 'C' || !authenticated) return;
    const controller = new AbortController();
    fetch('/api/orders?limit=100', { cache: 'no-store', signal: controller.signal })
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

  type AgentMatchRequest = {
    pending: OrderMatchPending;
    onScored?: (scored: OrderMatchPending, mode: 'auto' | 'confirm_b', elapsed: number) => void;
  };
  const agentMatch = useRef<AgentMatchRequest | null>(null);
  // Listen for Yunyi AI Agent modal triggers
  useEffect(() => {
    const onOpenMatch = (e: Event) => {
      const detail = (e as CustomEvent<AgentMatchRequest>).detail;
      if (detail?.pending) {
        agentMatch.current = detail;
        setApprovedKey(null);
        setVerifiedMatch(null);
        setPending(detail.pending);
        setActiveTab('dispatch');
      }
    };
    const onCloseMatch = () => {
      setPending(null);
      setVerifiedMatch(null);
    };
    const onOpenSplit = (e: Event) => {
      const detail = (e as CustomEvent<{ plan?: SplitOptimizationPlan }>).detail;
      if (detail?.plan) {
        setSplitPreview(detail.plan);
        setActiveTab('dispatch');
      }
    };
    const onCloseSplit = () => setSplitPreview(null);
    window.addEventListener('twin:agent-open-match', onOpenMatch);
    window.addEventListener('twin:agent-close-match', onCloseMatch);
    window.addEventListener('twin:agent-open-split', onOpenSplit);
    window.addEventListener('twin:agent-close-split', onCloseSplit);
    return () => {
      window.removeEventListener('twin:agent-open-match', onOpenMatch);
      window.removeEventListener('twin:agent-close-match', onCloseMatch);
      window.removeEventListener('twin:agent-open-split', onOpenSplit);
      window.removeEventListener('twin:agent-close-split', onCloseSplit);
    };
  }, []);

  async function changeMergeRule(proximityM: number, minBatteryPct: number, maxOrders: number) {
    const response = await fetch('/api/orders/merge-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proximityM, minBatteryPct, maxOrders }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || '拼单规则保存失败');
    setSelectedIds([]);
    await refreshOrdersAndSnap();
  }

  function closeBundle() {
    checkSeq.current++;
    setPanel(null);
    setCheckError('');
    setChecking(false);
    setReview(null);
  }

  function openMergeCheck() {
    if (!selection || snap?.weatherMeltdown?.active || merging) return;
    setJoined(true);
    setPanel('draft');
  }

  async function runBundleCheck() {
    if (checking || !selection) return;
    const seq = ++checkSeq.current;
    setCheckError('');
    setChecking(true);
    try {
      const item = await checkMerge(selection.pairKey);
      if (seq === checkSeq.current) setReview(item);
    } catch (error) {
      if (seq === checkSeq.current) setCheckError(error instanceof Error ? error.message : '撮合失败，请重试');
    } finally {
      if (seq === checkSeq.current) setChecking(false);
    }
  }

  async function checkMerge(pairKey?: string) {
    if (!selection || (pairKey && selection.pairKey !== pairKey)) {
      throw new Error('请返回订单池勾选完整且有效的拼单组合');
    }
    const params: Record<string, string> = exactGroup ? { pairKey: selection.pairKey } : { orderIds: selection.ids.join(',') };
    const res = await fetch('/api/orders/merge-suggestions?' + new URLSearchParams(params), { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || !data.item) throw new Error(data.error || '拼单已失效，请重新选择');
    return data.item as MergeSuggestionItem;
  }

  function matchesSelection(item: MergeSuggestionItem) {
    if (!selection) return false;
    if (exactGroup) return item.pairKey === exactGroup.pairKey && item.canMerge === exactGroup.canMerge;
    const ids = [item.primaryOrder?.id, item.secondaryOrder.id, ...(item.additionalOrders ?? []).map(o => o.id)];
    return ids.length === selection.ids.length && selection.ids.every(id => ids.includes(id));
  }

  async function confirmMerge(item: MergeSuggestionItem) {
    if (merging || !item.canMerge || !selection || !matchesSelection(item)) return;
    setMerging(true);
    try {
      const res = await fetch('/api/orders/merge-dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairKey: item.pairKey, orderIds: selection.ids, primaryOrderId: item.primaryOrder?.id || null,
          secondaryOrderId: item.secondaryOrder.id, droneId: item.droneId,
          mergeType: item.mergeType, mode: cDispatchMode,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '合并派单失败');
      setCDispatchNotice(`✓ ${item.sceneBadge} · ${selection.ids.join(' + ')} 已派给 ${item.droneId}`);
      setSelectedIds([]);
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '合并派单失败', { title: '拼单受限', tone: 'warn' });
    } finally {
      closeBundle();
      setMerging(false);
      await refreshOrdersAndSnap();
    }
  }

  async function refreshOrdersAndSnap() {
    try {
      const [ordRes, snapRes] = await Promise.all([
        fetch('/api/orders?limit=100', { cache: 'no-store' }),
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
  const memOrders = snap?.orders ?? EMPTY_ORDERS;
  const combinedOrderRows = [...memOrders, ...orders];
  const cancelledIds = new Set(combinedOrderRows.filter((o) => o?.status === 'cancelled').map((o) => o.id));
  const previewRow = pending ? combinedOrderRows.find((o) => o?.id === pending.order.id) : null;
  const backupOrder = backup && combinedOrderRows.find(o => o.id === backup.order.id);
  const backupVisible = role === 'C' && activeTab === 'dispatch' && !snap?.weatherMeltdown?.active &&
    backupOrder?.status === 'pending' && !!backupOrder.extra?.replacementFor;
  const alternates = backupVisible ? (backup?.candidates || []) : [];
  const nearby = alternates.map(c => c.drone);
  useEffect(() => {
    if (!backup || !backupVisible) { setBackup(null); return; }
    window.dispatchEvent(new CustomEvent('twin:backup-route', { detail: backup.candidates }));
    return () => { window.dispatchEvent(new CustomEvent('twin:backup-route')); };
  }, [backup, backupVisible]);
  useEffect(() => { setBackup(null); }, [cDispatchMode]);

  async function previewBackup(id: string) {
    setBackupBusy(true);
    try {
      const query = new URLSearchParams({ orderId: id, mode: cDispatchMode, phase: 'match' });
      const result = await fetchOrderMatchData('/api/orders/score?' + query, { cache: 'no-store' });
      const candidates = result.candidates.filter(c => !c.reject || c.businessOverrideEligible)
        .sort((a, b) => Number(!!a.reject) - Number(!!b.reject) || (a.dist_m ?? 0) - (b.dist_m ?? 0) || b.score - a.score);
      if (!candidates.length) throw new Error(result.candidates[0]?.reject || '没有通过合规校验的备选运力，请稍后重试');
      setBackup({ ...result, candidates: candidates.slice(0, 3) });
    } catch (error) {
      setBackup(null);
      await showAlert(error instanceof Error ? error.message : '备选撮合失败', { title: '备选派单', tone: 'warn' });
    } finally { setBackupBusy(false); }
  }

  const canShowMatch = pending !== null;
  const matchOrderId = pending?.order.id;
  const matchKey = matchOrderId ? `${matchOrderId}:${cDispatchMode}` : null;
  const admitted = Boolean(pending?.complianceSummary?.ok);
  const phase = admitted && matchKey && approvedKey === matchKey ? 'match' : 'compliance';
  const showScores = phase === 'match' && pending?.candidates.length && verifiedMatch === matchKey;
  const [gateAnimNonce, setGateAnimNonce] = useState(0);

  useEffect(() => {
    setApprovedKey(null);
    setPurposeOpen(false);
    if (agentMatch.current?.pending.order.id !== matchOrderId) agentMatch.current = null;
    setVerifiedMatch(null);
  }, [matchKey]);

  useEffect(() => {
    if (!admitted) setApprovedKey(null);
    if (!matchKey || !admitted || phase === 'match' || purposeOpen || role !== 'C') return;
    const proceed = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.repeat || e.isComposing || cliRef.current?.isOpen() ||
          (e.target as HTMLElement)?.closest('input, textarea, select, button, [contenteditable]')) return;
      e.preventDefault();
      setVerifiedMatch(null);
      setApprovedKey(matchKey);
    };
    window.addEventListener('keydown', proceed);
    return () => window.removeEventListener('keydown', proceed);
  }, [matchKey, admitted, phase, purposeOpen, role]);

  useEffect(() => {
    setGateAnimStep(0);
    if (!showScores) return;
    let step = 0;
    const timer = window.setInterval(() => {
      setGateAnimStep(++step);
      if (step >= 5) window.clearInterval(timer);
    }, 210);
    return () => window.clearInterval(timer);
  }, [showScores, gateAnimNonce, matchKey]);

  useEffect(() => {
    if (role !== 'C' || !authenticated || !matchOrderId || cancellingOrderId || businessDispatching) return;
    const controller = new AbortController();
    const url = '/api/orders/score?' + new URLSearchParams({ orderId: matchOrderId, mode: cDispatchMode, phase });
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const started = performance.now();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
        const res = await fetch(url, { cache: 'no-store', signal });
        const updated = res.ok ? (await res.json()) as OrderMatchPending : null;
        if (controller.signal.aborted || document.visibilityState !== 'visible') return;
        setVerifiedMatch(updated?.complianceSummary?.ok && phase === 'match' ? matchKey : null);
        if (phase === 'match' && updated?.complianceSummary?.ok && updated.candidates.length &&
            agentMatch.current?.pending.order.id === matchOrderId) {
          const request = agentMatch.current;
          agentMatch.current = null;
          request.onScored?.(updated, cDispatchMode, Math.round(performance.now() - started));
        }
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
  }, [role, authenticated, matchOrderId, cDispatchMode, matchKey, cancellingOrderId, businessDispatching, phase]);

  function closeOverrideModal(onDone?: () => void) {
    if (overrideClosing) return;
    setOverrideClosing(true);
    window.setTimeout(() => {
      setOverrideConfirm(null);
      setOverrideClosing(false);
      onDone?.();
    }, 170);
  }

  // C 岗全局快捷键：` 或 Ctrl/Cmd+K 随时呼出云翼内核终端（自动过滤输入框打字）
  useEffect(() => {
    if (role !== 'C' || !authenticated || panel) return;
    const onShortcut = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        Boolean(target) &&
        (target!.matches('input:not([type=checkbox])') ||
          target!.tagName === 'TEXTAREA' ||
          target!.tagName === 'SELECT' ||
          target!.isContentEditable);
      if (isTyping || cliRef.current?.isOpen()) return;
      if (e.key === '0' && selection && activeTab === 'dispatch' && !document.body.classList.contains('demo-hide-orders')
        && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        openMergeCheck();
        return;
      }
      if ((e.key === '`' && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        cliRef.current?.openInteractive();
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [role, authenticated, activeTab, selection, panel, merging, snap?.weatherMeltdown?.active]);

  useEffect(() => {
    if (role !== 'C' || !authenticated) {
      setSelectedIds([]);
      setJoined(false);
      closeBundle();
      return;
    }
    if (!selectedIds.length) setJoined(false);
    if (selectedIds.length && !compatible.length && !panel && !merging) {
      setSelectedIds([]);
      setCDispatchNotice('拼单组合已变化，请重新勾选订单。');
    }
  }, [role, authenticated, selectedIds.length, compatible.length, panel, merging]);

  // Close override confirmation modal (or match modal) on Escape
  useEffect(() => {
    if (!overrideConfirm && !(pending && canShowMatch)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (cliRef.current?.isOpen()) return;
      if (purposeOpen) {
        setPurposeOpen(false);
      } else if (overrideConfirm) {
        if (!businessDispatching) closeOverrideModal();
      } else if (pending && canShowMatch) {
        setPending(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [overrideConfirm, businessDispatching, overrideClosing, pending, canShowMatch, purposeOpen]);

  // Clear open match if order cancelled or no longer pending
  useEffect(() => {
    if (pending && (!canShowMatch || cancelledIds.has(pending.order.id) || (previewRow && previewRow.status !== 'pending'))) {
      setPending(null);
      setVerifiedMatch(null);
      setOverrideConfirm((cur) => (cur?.orderId === pending.order.id ? null : cur));
    }
  }, [pending?.order.id, canShowMatch, previewRow?.status, cancelledIds.size]);

  if (role !== 'C' || !leftEl || !rightEl) return null;

  const dispatchToB = cDispatchMode === 'confirm_b';
  const dispatchControlsBusy = switchingDispatchMode || cancellingOrderId !== null || businessDispatching;
  const matchVerified = Boolean(matchKey && verifiedMatch === matchKey);

  async function fetchOrderMatchData(url: string, options: RequestInit): Promise<OrderMatchPending> {
    const r = await fetch(url, options);
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || '撮合请求失败');
    void refreshOrdersAndSnap();
    return data as OrderMatchPending;
  }

  async function openOrderMatch(url: string, options: RequestInit) {
    try {
      const data = await fetchOrderMatchData(url, options);
      setVerifiedMatch(null);
      setPending(data);
      setActiveTab('dispatch');
    } catch (e) {
      await showAlert(e instanceof Error ? e.message : '撮合请求失败', { title: '撮合请求失败', tone: 'bad' });
    }
    await refreshOrdersAndSnap();
  }

  async function executeOverrideDispatchRequest(orderId: string, droneId: string, mode: 'auto' | 'confirm_b') {
    setBusinessDispatching(true);
    try {
      const res = await fetch('/api/orders/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, droneId, mode, businessOverride: true }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        taskId?: string | number | null;
        drone?: string;
        mode?: string;
        queuedCount?: number;
        waitingReason?: string;
        businessOverride?: boolean;
      };
      if (!res.ok || !data.ok) throw new Error(data.error || '经营特批派单失败');
      setPending((current) => (current?.order.id === orderId ? null : current));
      setVerifiedMatch(null);
      const count = data.queuedCount ?? 0;
      if (data.taskId) {
        const stage =
          data.mode === 'confirm_b'
            ? '等待 D 岗安检'
            : '按指令自动飞行';
        setCDispatchNotice(
          `${orderId} 已经营特批派给 ${data.drone}，${stage}${count ? `。同组另有 ${count} 个架次已入队` : ''}`
        );
      } else {
        const stage = data.mode === 'confirm_b' ? '等待派给 D 岗' : '等待自动派单';
        setCDispatchNotice(
          `${orderId} · ${count} 架次已入队，${stage}${data.waitingReason ? `。${data.waitingReason}` : ''}`
        );
      }
      await refreshOrdersAndSnap();
      return data;
    } finally {
      setBusinessDispatching(false);
    }
  }

  async function fetchSplitPreviewPlan(orderId: string, batches?: number): Promise<SplitOptimizationPlan> {
    const qs = new URLSearchParams({ orderId });
    if (batches != null) qs.set('batches', String(batches));
    const r = await fetch(`/api/orders/split-preview?${qs.toString()}`, { cache: 'no-store' });
    const j = (await r.json()) as { ok?: boolean; error?: string; plan?: SplitOptimizationPlan };
    if (!r.ok || !j.ok || !j.plan) throw new Error(j.error || '组合寻优拆单计算失败');
    return j.plan;
  }

  async function commitSplitOrderRequest(orderId: string, batches?: number) {
    const payload: { orderId: string; batches?: number } = { orderId };
    if (batches != null) payload.batches = batches;
    const r = await fetch('/api/orders/confirm-split', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = (await r.json()) as { ok?: boolean; error?: string; sorties?: number; originalKg?: number; plan?: SplitOptimizationPlan };
    if (!r.ok || !j.ok) throw new Error(j.error || '拆单失败');
    setCDispatchNotice(
      `超载单 ${orderId} (${j.originalKg ?? j.plan?.originalKg ?? '—'}kg) 已耗时 ${j.plan?.elapsedSec ?? '0.01'}s 裂变为 ${
        j.sorties || j.plan?.sorties || batches || 2
      } 个均衡子分单${j.plan ? `（均衡度 ${j.plan.loadBalancePct}%）` : ''}`
    );
    await refreshOrdersAndSnap();
    return j;
  }

  async function sendDispatchAction(url: string, orderId: string, values: Record<string, unknown>, confirmationNotice?: string) {
    const isOverride = Boolean(values.businessOverride);
    if (isOverride) setBusinessDispatching(true);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, ...values }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || '派单失败');
      setPending((current) => current?.order.id === orderId ? null : current);
      setVerifiedMatch(null);
      const count = data.queuedCount ?? 0;
      if (confirmationNotice) {
        setCDispatchNotice(confirmationNotice);
      } else if (data.taskId) {
        const stage = data.mode === 'confirm_b'
          ? '等待 D 岗安检'
          : '按指令自动飞行';
        const verb = data.businessOverride ? '已经营特批派给' : '已派给';
        setCDispatchNotice(`${orderId} ${verb} ${data.drone}，${stage}${count ? `。同组另有 ${count} 个架次已入队` : ''}`);
      } else {
        const stage = data.mode === 'confirm_b' ? '等待派给 D 岗' : '等待自动派单';
        setCDispatchNotice(`${orderId} · ${count} 架次已入队，${stage}${data.waitingReason ? `。${data.waitingReason}` : ''}`);
      }
    } catch (e) {
      await showAlert(e instanceof Error ? e.message : '派单失败', { title: '派单失败', tone: 'bad' });
    } finally {
      if (isOverride) setBusinessDispatching(false);
    }
    await refreshOrdersAndSnap();
  }

  function confirmBusinessOverrideDispatch() {
    if (!overrideConfirm || businessDispatching || overrideClosing) return;
    const target = overrideConfirm;
    closeOverrideModal(() => {
      void sendDispatchAction('/api/orders/dispatch', target.orderId, {
        droneId: target.droneId,
        mode: target.mode,
        businessOverride: true,
      });
    });
  }

  function releaseOrder(orderId: string) {
    return sendDispatchAction('/api/orders/release', orderId, { mode: cDispatchMode });
  }

  async function cancelPendingOrder(orderId: string, isGroup: boolean) {
    if (dispatchControlsBusy) return;
    const confirmText = isGroup ? `确认取消订单 ${orderId} 所属的整笔合运订单？` : `确认取消订单 ${orderId}？`;
    const ok = await showConfirm(confirmText, {
      title: '确认取消订单',
      detail: isGroup ? '合运拆单的关联架次将一并取消，已付款项将自动执行模拟退款。' : '取消后订单将移出待派单池，如已付款将自动执行模拟退款。',
      tone: 'bad',
      confirmText: '确认取消',
    });
    if (!ok) return;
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
      await showAlert(error instanceof Error ? error.message : '取消订单失败', { title: '取消订单失败', tone: 'bad' });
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

  async function generateDemoOrder(kind: 'normal' | 'illegal' | 'patrol') {
    setCreatingDemoOrder(true);
    setDrillNotice(null);
    try {
      if (!poolOpen) throw new Error('请先在调度派单页开通订单池通道');
      const pair = kind === 'normal';
      const payload = pair ? {} : {
        source: DEMO_ORDER_SOURCE, hold: true, receiverPhone: '—',
        ...(kind === 'illegal' ? {
          serviceType: 'lift', from_port: 'P01', to_port: 'P05', weight_kg: 32,
          receiverName: '合作社顺带交来的建材单', cargoName: '商业建筑砂石', purposeBlocked: true,
        } : {
          serviceType: 'patrol', from_port: 'P04', to_port: 'P07', weight_kg: 5, acreage: 18,
          receiverName: '植保巡田演练', cargoName: '果园病虫害巡检',
        }),
      };
      const response = await fetch(pair ? '/api/orders/demo-pair' : '/api/orders/new', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok || (pair ? data.orders?.length !== 2 : !data.order?.id)) throw new Error(data.error || '订单生成失败');
      const tip = pair
        ? `农产品物资单 ${data.orders[0].id} 和顺路下行单 ${data.orders[1].id} 已一起入池。`
        : kind === 'patrol' ? `植保巡田单 ${data.order.id}（18亩，作业半径 10 公里）已入池。`
        : `合作社顺带交来的建材单 ${data.order.id} 已入池，请前往订单池撮合。`;
      setDrillNotice({ text: tip, targetTab: 'dispatch' });
      await refreshOrdersAndSnap();
    } catch (error) {
      setDrillNotice({ text: error instanceof Error ? error.message : '生成模拟订单失败' });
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
      await showAlert(err instanceof Error ? err.message : '派单模式切换失败', { title: '切换模式失败', tone: 'bad' });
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
      await showAlert(err instanceof Error ? err.message : '安检放行失败', { title: '安检放行失败', tone: 'bad' });
    } finally {
      setPendingPreflightIds((p) => p.filter((x) => x !== key));
      await refreshOrdersAndSnap();
    }
  }

  async function toggleWeatherMeltdown() {
    const activating = !isMelt;
    const prevScale = Number(snap?.timeScale ?? 1);
    const res = await fetch('/api/weather/meltdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: activating }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!res?.ok || res.active !== activating) {
      setDrillNotice({ text: '气象状态切换未成功，请核对当前状态后重试。' });
      return;
    }
    const autoSpedUp = activating && prevScale < 3 && Number(res.timeScale) === 3;
    setDrillNotice({
      text: activating
        ? `已触发全场气象熔断${autoSpedUp ? '，飞行速度已自动切至 3x 备降' : ''}，在飞任务就近备降，${res.liftAffected || 0} 单配送待安排接驳。`
        : '已解除气象熔断，空域恢复通航。',
      targetTab: activating ? 'alerts' : undefined,
    });
    await refreshOrdersAndSnap();
  }

  // Merge orders cleanly
  const merged: OrderItem[] = [];
  const seenIds = new Set<string>();
  for (const o of combinedOrderRows) {
    if (!o || cancelledIds.has(o.id) || seenIds.has(o.id)) continue;
    seenIds.add(o.id);
    merged.push(o);
  }

  const rank = (o: OrderItem) => o.status !== 'pending' ? 4 :
    String(o.extra?.cargoName || '').includes('急需药品') ? 0 : o.extra?.replacementFor ? 1 : o.extra?.priorityBatch ? 2 : 3;
  merged.sort((a, b) => rank(a) - rank(b));
  const bundles = groupFlights(merged, joined ? selectedIds : []);
  const visibleBundle = panel ? bundles.get(panel) : undefined;
  const byOrder = new Map<string, string>();
  for (const [key, members] of bundles) for (const member of members) byOrder.set(member.id, key);
  const isMelt = Boolean(snap?.weatherMeltdown?.active);
  const aborted = memOrders.filter((o) => (o as OrderItem & { aborted?: boolean }).aborted && !cancelledIds.has(o.id)) as Array<OrderItem & { reason?: string }>;
  const conflicts = snap?.conflicts || [];
  const liveAlerts = snap?.alerts || [];
  const awaitingB = snap?.awaitingBOrders || [];
  const cands = pending?.candidates || [];
  const eligibleCount = cands.filter((c) => !c.reject).length;
  const overrideEligibleCount = cands.filter((c) => c.businessOverrideEligible).length;
  const portLabelById = (id?: string) => (id ? ports.find((p) => p.id === id)?.name || id : '');
  const pendingFromName = pending ? (previewRow?.fromName || portLabelById(pending.order.from_port) || pending.order.from_port) : '';
  const pendingToName = pending ? (previewRow?.toName || portLabelById(pending.order.to_port) || pending.order.to_port) : '';
  const pendingEstRev = cands.find((c) => Number.isFinite(c.est_revenue))?.est_revenue;

  const pendingOrderCount = merged.filter((o) => {
    const mem = memOrders.find((x) => x.id === o.id) || o;
    const st = mem.status || o.status;
    return st === 'pending' || st === 'awaiting_b';
  }).length;
  const activeFaultIncidents = (snap?.faultIncidents || []).filter((inc) => inc.step !== 'resolved');
  const urgentAlertCount = conflicts.length + aborted.length + activeFaultIncidents.length + (isMelt ? 1 : 0);

  const urgentParts: string[] = [];
  if (isMelt) urgentParts.push('气象熔断生效');
  if (activeFaultIncidents.length) urgentParts.push(`电池故障补派 ${activeFaultIncidents.length}`);
  if (conflicts.length) urgentParts.push(`空域冲突 ${conflicts.length}`);
  if (aborted.length) urgentParts.push(`低电弃单 ${aborted.length}`);

  const hasSelectedDrone = Boolean(selectedDroneId && (snap?.drones || []).some((d) => d.id === selectedDroneId));

  return (
    <>
      {typeof document !== 'undefined' &&
        createPortal(
          <SciFiViewportHud
            role="C"
            activeCount={snap?.moving ?? 0}
            alertCount={urgentAlertCount}
            statusText={isMelt ? '气象熔断中' : urgentAlertCount > 0 ? `待处置 ${urgentAlertCount}` : '一闸门+五约束在线'}
          />,
          document.body
        )}
      {createPortal(
        <FleetPool
          nearby={nearby}
          stagedForC
          onTriggerImport={() =>
            cliRef.current?.openInteractive({
              autoFocus: true,
              contextNote: '输入 fleet import 或点击「导入A岗建档」，每次按机号顺序导入一架',
            })
          }
          onTriggerRuleBase={() =>
            cliRef.current?.openInteractive({
              autoFocus: true,
              contextNote: '已激活规则底座 · 请输入指令（如 fleet rules 或 yunyi fleet rules）执行五道闸五色分级',
            })
          }
        />,
        leftEl
      )}
      {consoleEl && hasSelectedDrone && createPortal(
        <div className="c-drone-float">
          <DroneCard role="C" />
        </div>,
        consoleEl
      )}
      {createPortal(
        <div className="c-pane">
          <div className="c-tab-bar" role="tablist" aria-label="C 岗调度视图切换">
            {(
              [
                ['dispatch', '调度派单', pendingOrderCount > 0 ? String(pendingOrderCount) : null, 'info'],
                [
                  'alerts',
                  '实时告警',
                  urgentAlertCount > 0 ? String(urgentAlertCount) : liveAlerts.length > 0 ? String(liveAlerts.length) : null,
                  urgentAlertCount > 0 ? 'bad' : 'muted',
                ],
                ['drills', '应急演练', isMelt ? '熔断' : null, isMelt ? 'warn' : 'muted'],
              ] as Array<[RoleCTab, string, string | null, 'info' | 'bad' | 'warn' | 'muted']>
            ).map(([tabKey, label, badgeTxt, tone]) => (
              <button
                key={tabKey}
                type="button"
                role="tab"
                aria-selected={activeTab === tabKey}
                className={`c-tab-btn${activeTab === tabKey ? ' on' : ''}${tabKey === 'alerts' && urgentAlertCount > 0 ? ' has-urgent' : ''}`}
                onClick={() => setActiveTab(tabKey)}
              >
                <TabIcon tab={tabKey} />
                <span>{label}</span>
                {badgeTxt && <em className={`c-tab-pill tone-${tone}`}>{badgeTxt}</em>}
              </button>
            ))}
          </div>

          {isMelt && <WeatherWorkOrder weather={snap?.weatherMeltdown} role="C" />}
          {activeTab !== 'alerts' && urgentAlertCount > 0 && (
            <button
              type="button"
              className="c-urgent-strip"
              onClick={() => setActiveTab('alerts')}
            >
              <span className="c-urgent-dot" />
              <span className="c-urgent-txt">{urgentParts.join(' · ')}</span>
              <span className="c-urgent-go">处置 →</span>
            </button>
          )}

          {activeTab === 'dispatch' && (
            <div className="c-tab-body">
              <div className="c-mode-card">
                <div className="c-mode-head">
                  <span className="c-mode-title">订单确认与派单策略</span>
                  <span className={`badge ${autoConfirm ? 'ok' : 'warn'}`}>
                    {autoConfirm ? '自动撮合' : '人工审单'}
                  </span>
                </div>
                <div className="seg-row c-seg">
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

                <div className="seg-row c-seg" style={{ marginBottom: 0 }}>
                  {([
                    ['auto', '模式一 · 自动飞行'],
                    ['confirm_b', '模式二 · 派给D岗'],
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
                  <div className="c-notice-bar" role="status">
                    {cDispatchNotice}
                  </div>
                )}
              </div>

              {awaitingB.map((bo) => {
                const key = String(bo.taskId ?? bo.id);
                const isBusy = pendingPreflightIds.includes(key);
                return (
                  <div key={key} className="b-confirm-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                      <b style={{ color: '#ffd18a', fontSize: 11.5 }}>
                        {bo.displayId || bo.id} · 待 {bo.droneId} D岗出库核验
                      </b>
                      <span className="badge info">七项翻牌核验中</span>
                    </div>
                    <div className="muted" style={{ fontSize: 10, marginBottom: 6 }}>
                      {bo.fromName || bo.from_port} → {bo.toName || bo.to_port} · 若 D 岗未响应可转自动飞行
                    </div>
                    <button
                      type="button"
                      className="cmd tiny"
                      disabled={isBusy || bo.preflightOk === false}
                      title={bo.preflightBlockers?.join('、')}
                      onClick={() => handleTakeoverToAuto(bo.id, bo.taskId)}
                    >
                      {isBusy ? '安检放行中…' : '通过安检并转自动飞行'}
                    </button>
                  </div>
                );
              })}

              <OpsQueue dispatch/>
              <div className="c-merge-deck">
                <div className="c-merge-head">
                  <strong>拼单规则</strong>
                  <span>邻近 ≤ {snap?.mergeProximityM ?? 500} m · 余电 ≥ {snap?.mergeMinBatteryPct ?? 20}% · 最多 {snap?.mergeMaxOrders ?? 8} 单</span>
                  <button type="button" onClick={() => cliRef.current?.openInteractive({
                    contextNote: `输入 ${mergeRule} · 依次设置邻近距离（米）、最低余电（%）、最多单数。按 Tab 填入当前规则`,
                  })}>设置规则</button>
                </div>
              </div>

              <div className="c-merge-deck">
                <div className="c-merge-head">
                  <strong>订单池通道接口</strong>
                  <button type="button" disabled={poolOpen}
                    onClick={() => cliRef.current?.openInteractive({ contextNote: '订单池通道接口 · 输入 pool open 并按回车开通通道' })}>
                    {poolOpen ? '订单池已通' : '开通通道'}
                  </button>
                  {!poolOpen && <span>通道未开通，暂不接收新订单</span>}
                </div>
              </div>
              <div className="c-section-head">
                <h3 className="panel-title" style={{ margin: 0 }}>订单池</h3>
                <span className="c-section-meta">
                  {pendingOrderCount > 0 ? `待处理 ${pendingOrderCount} · ` : ''}共 {merged.length} 单
                </span>
              </div>

              {!joined && selectedIds.length > 0 && (
                <PickSummary count={selectedIds.length} disabled={!selection || isMelt || merging}
                  anchor={selectedIds[selectedIds.length - 1]} onClear={() => setSelectedIds([])} onJoin={openMergeCheck} />
              )}

              {!merged.length && (
                <div className="c-empty-card">
                  <b>当前暂无订单</b>
                  <span>{poolOpen ? '可通过农户微信小程序下单，或切至「应急演练」生成订单。' : '请先开通订单池通道。'}</span>
                </div>
              )}

              {merged.map((o) => {
                const key = byOrder.get(o.id);
                if (key) {
                  const members = bundles.get(key)!;
                  if (members[0] !== o) return null;
                  return <MergeCard key={key} orders={members} draft={key === 'draft'} onOpen={() => setPanel(key)} />;
                }
                const mem = memOrders.find((x) => x.id === o.id) || o;
                const st = mem.status || o.status;
                let ex: Record<string, unknown> = {};
                try {
                  ex = o.extra ? (typeof o.extra === 'string' ? JSON.parse(o.extra) : o.extra) : {};
                } catch {
                  ex = {};
                }
                const svc =
                  ex.serviceType === 'spray'
                    ? '打药'
                    : ex.serviceType === 'spread'
                      ? '撒肥'
                      : ex.serviceType === 'patrol'
                        ? '植保巡田'
                        : ex.serviceType === 'downlink'
                          ? '普通包裹'
                          : '吊运';
                const isDownlinkOrder = ex.serviceType === 'downlink' || Boolean(ex.isDownlinkParcel);
                const isBackup = st === 'pending' && Boolean(ex.replacementFor);
                const medicine = String(ex.cargoName || '').includes('急需药品');
                const isDemo = ex.source === DEMO_ORDER_SOURCE;
                const src = ex.source === 'miniapp' ? '小程序' : ex.source === 'd_live' ? 'B岗直播' : '调度';
                const srcCls = ex.source === 'miniapp' ? 'info' : ex.source === 'd_live' ? 'warn' : 'ok';
                const receiver = ex.purposeBlocked ? '合作社顺带交来的建材单' : String(ex.farmerName || ex.receiverName || '彭城坝农户');
                const phone = String(ex.farmerPhone || '180****6521');
                const cargo = String(ex.cargoName || ex.material || ex.crop || svc);
                const sourceIds = o.sourceNumbers ?? (Array.isArray(ex.originIds) ? ex.originIds : []);
                const grouped = sourceIds.length > 1;
                const scaleTxt = grouped ? `合计 ${o.weight_kg} kg` : ex.serviceType === 'patrol' && ex.priorityBatch ? `${o.weight_kg}kg · ${ex.acreage}亩` : ex.acreage ? `${ex.acreage}亩` : `${o.weight_kg}kg`;
                const isPointToPoint = !ex.serviceType || ex.serviceType === 'lift' || ex.serviceType === 'downlink' || ex.priorityBatch === true;
                const portNameById = (id?: string) => (id ? ports.find((p) => p.id === id)?.name || id : '');
                const plotTxt = isPointToPoint
                  ? String(mem.toName || o.toName || portNameById(o.to_port) || o.to_port)
                  : String(ex.plotName || mem.toName || o.toName || portNameById(o.to_port) || o.to_port);
                const fromTxt = String(mem.fromName || o.fromName || portNameById(o.from_port) || o.from_port);
                const needsSplitConfirm = Boolean(mem.needsSplitConfirm ?? o.needsSplitConfirm);
                const suggestedBatches = Number(mem.suggestedBatches ?? o.suggestedBatches ?? 2);
                const waitingForTakeoff = (snap?.drones || []).some((d) => d.orderId === o.id && d.status === 'awaiting_takeoff');
                const chainTxt =
                  (isBackup ? '待补派' : null) ||
                  (st!=='delivered' && snap?.drones.some(d=>d.mergeIds?.includes(o.id))?'拼单作业中':null) ||
                  (waitingForTakeoff ? '待 D 岗起飞放行' : null) ||
                  mem.taskChainStage ||
                  o.taskChainStage ||
                  (st === 'delivered'
                    ? '已回单'
                    : st === 'fault_pending'
                      ? '异常待处置'
                      : st === 'in_flight'
                        ? '作业中'
                        : st === 'awaiting_b'
                          ? '已派单（待D确认）'
                          : st === 'assigned'
                            ? '已派单'
                            : '待撮合');
                const isUnconfirmed = st === 'pending' && (mem.confirmStatus ?? o.confirmStatus) === 'unconfirmed';
                const matchFailure = st === 'pending' && !isUnconfirmed && chainTxt.startsWith(MATCH_FAILED_PREFIX)
                  ? chainTxt.slice(MATCH_FAILED_PREFIX.length)
                  : null;
                const manualMatching = !autoConfirm || isDemo;
                const needsPayment = ex.paymentRequired === true && (mem.paymentStatus ?? o.paymentStatus) !== 'succeeded';
                const canRelease = !needsPayment && !isDemo && (mem.hold ?? o.hold) && (!dispatchToB || !manualMatching);
                const canCancel = isUnconfirmed || Boolean(matchFailure) || isDemo;
                const stCls =
                  matchFailure ? 'bad' : st === 'delivered' ? 'ok' : isUnconfirmed || st === 'awaiting_b' || st === 'land_transfer' || waitingForTakeoff ? 'warn' : 'info';

                const groupSibs = ex.splitGroupId
                  ? merged.filter((m) => m.extra?.splitGroupId === ex.splitGroupId)
                  : [o];
                const activeDronesForOrder = (snap?.drones || []).filter((d) =>
                  groupSibs.some((s) => s.id === d.orderId)
                );

                return (
                  <div
                    key={o.id}
                    className={`order-card c-order-card tone-${stCls}`}
                    title="点击定位地图锚点 / 跟随执飞无人机"
                    onClick={() => {
                      const dr = activeDronesForOrder[0] || (snap?.drones || []).find((d) => d.orderId === o.id);
                      if (dr) twinStore.pickDrone(dr.id);
                      else window.dispatchEvent(new CustomEvent('twin:fly-port', { detail: { portId: o.to_port || o.from_port } }));
                    }}
                  >
                    {st === 'pending' && candidates.has(o.id) && !isMelt && (
                      <label data-pick-id={o.id} className="c-pick-order" onClick={e => e.stopPropagation()}>
                        <input type="checkbox" checked={selectedIds.includes(o.id)}
                          disabled={joined || !selectable.has(o.id) || merging}
                          onChange={e => {
                            const checked = e.currentTarget.checked;
                            setSelectedIds(ids => checked ? [...ids, o.id] : ids.filter(id => id !== o.id));
                          }} />
                        {selectedIds.includes(o.id) ? '已勾选' : !selectable.has(o.id) ? '与已选订单不匹配' :
                          passing.has(o.id) ? '可拼单' : '拼单待校验'}
                      </label>
                    )}
                    {medicine && <div className="c-order-top"><span className="badge warn">公益档期</span>
                      <small style={{ color: '#54bcff', whiteSpace: 'nowrap' }}>优先派单</small></div>}
                    <div className="c-order-top">
                      {!isDemo && !medicine && <span className={`badge ${srcCls}`}>{ex.source === 'ops_demo' ? 'B岗' : src}</span>}
                      {Boolean(ex.purposeBlocked) && <span className="badge bad">用途拦截</span>}
                      {isDownlinkOrder && <span className="badge ok" style={{ fontSize: 10 }}>顺路下行</span>}
                      {ex.serviceType === 'patrol' && <span className="badge info" style={{ fontSize: 10 }}>植保巡田{ex.operationRadiusKm === 10 && ' · 10 km'}</span>}
                      <b className="c-order-id" title={o.displayId || o.id}>{o.displayId || o.id}</b>
                      <span className={`badge ${stCls}`} style={{ marginLeft: 'auto' }}>
                        {matchFailure ? '撮合失败' : isUnconfirmed ? '待人工确认' : chainTxt}
                      </span>
                    </div>
                    {grouped && <span className="badge info">拼载单 · {sourceIds.length} 单</span>}{' '}
                    {Boolean(ex.promise_time) && <div className="badge info">
                      {String(ex.wave)} · 承诺 {new Date(String(ex.promise_time)).toLocaleString('zh-CN')}
                    </div>}
                    {grouped && <div className="c-order-origins">{sourceIds.join(' · ')}</div>}
                    <div className="c-order-route">
                      <span>{fromTxt}</span>
                      <i className="c-route-arrow">→</i>
                      <span>{plotTxt}</span>
                    </div>
                    <div className="c-order-meta">
                      <span>{receiver}{!isDemo && ` (${phone})`}</span>
                      <b>{cargo} · {scaleTxt}</b>
                    </div>
                    {matchFailure && <div className="bad small" style={{ marginTop: 4 }}>{matchFailure}</div>}
                    {ex.schedule && ex.schedule !== '立即出发' ? (
                      <div className="muted small" style={{ marginTop: 3 }}>预约 {String(ex.schedule)}</div>
                    ) : null}

                    {activeDronesForOrder.length > 1 && (
                      <div className="c-order-actions">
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

                    {st === 'pending' && needsSplitConfirm && (
                      <div className="c-order-actions">
                        <button
                          type="button"
                          className="cmd tiny warn"
                          disabled={dispatchControlsBusy}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            const maxCapKg = Math.max(
                              30,
                              Number(mem.maxPayloadCap || o.maxPayloadCap || 30)
                            );
                            const weightKg = Number(mem.weight_kg ?? o.weight_kg ?? 0);
                            const minBatches = Math.max(2, Math.ceil(weightKg / Math.max(1, maxCapKg)));
                            cliRef.current?.openSplitInteractive({
                              orderId: o.id,
                              fromName: fromTxt,
                              toName: plotTxt,
                              weightKg,
                              maxCapKg,
                              minBatches,
                              suggestedBatches: Math.max(minBatches, suggestedBatches),
                            });
                          }}
                        >
                          {`✓ 确认拆合为 ${suggestedBatches} 批次 (四约束寻优)`}
                        </button>
                      </div>
                    )}

                    {isBackup && !needsSplitConfirm && (
                      <div className="c-backup" onClick={ev => ev.stopPropagation()}>
                        <button type="button" className="cmd tiny warn" disabled={backupBusy || isMelt || dispatchControlsBusy}
                          onClick={() => void previewBackup(o.id)}>备选派单</button>
                        <span>　{String(ex.replacementFor)} 已冻结</span>
                        {backupVisible && backup?.order.id === o.id && <>
                          <button type="button" className="cmd tiny" onClick={() => setBackup(null)}>收起</button>
                          {alternates.map(c => <button type="button" key={c.drone} className="c-alt-flight"
                            disabled={backupBusy || dispatchControlsBusy}
                            onClick={async () => {
                              if (c.businessOverrideEligible) {
                                setOverrideConfirm({ orderId: o.id, droneId: c.drone, fromPort: fromTxt, toPort: plotTxt,
                                  weightKg: o.weight_kg, model: c.model || '', yearSorties: c.year_sorties || 0,
                                  mode: cDispatchMode, estRevenue: c.est_revenue, unitCost: c.unit_cost, estMargin: c.est_margin });
                                return;
                              }
                              setBackupBusy(true);
                              try { await sendDispatchAction('/api/orders/dispatch', o.id, { droneId: c.drone, mode: cDispatchMode }); }
                              finally { setBackupBusy(false); }
                            }}>
                            <b>{c.drone}</b>　距取货点 {((c.dist_m || 0) / 1000).toFixed(2)} km · 电量 {c.battery}%
                            <span>{c.businessOverrideEligible ? '经营特批' : '确认派单'}</span>
                          </button>)}
                        </>}
                      </div>
                    )}
                    {st === 'pending' && !isBackup && !needsSplitConfirm && (canCancel || manualMatching || canRelease) && (
                      <div className="c-order-actions">
                        {isUnconfirmed ? (
                          <button
                            type="button"
                            className="cmd tiny"
                            disabled={dispatchControlsBusy}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              if (manualMatching) {
                                cliRef.current?.openInteractive({
                                  autoFocus: true,
                                  contextOrderId: o.id,
                                  contextNote: `已锁定订单 ${o.id}（${fromTxt} → ${plotTxt}）· 请输入撮合指令（如 match 或 yunyi match --order ${o.id}）先核验合规闸门`,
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
                            {(manualMatching || Boolean(matchFailure)) && (
                              <button
                                type="button"
                                className={`cmd tiny${!manualMatching && matchFailure ? ' warn' : ''}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  cliRef.current?.openInteractive({
                                    autoFocus: true,
                                    contextOrderId: o.id,
                                    contextNote: `已锁定订单 ${o.id}（${fromTxt} → ${plotTxt}）· 请输入撮合指令（如 match 或 yunyi match --order ${o.id}）先核验合规闸门`,
                                  });
                                }}
                              >
                                {!manualMatching && matchFailure ? '五约束撮合 / 经营特批' : '五约束亮灯撮合'}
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
                            直接派给 D 岗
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
            </div>
          )}

          {activeTab === 'alerts' && (
            <div className="c-tab-body">
              <div className="c-alert-summary">
                <div className={`c-stat-tile${conflicts.length ? ' bad' : ''}`}>
                  <b>{conflicts.length}</b>
                  <span>空域冲突</span>
                </div>
                <div className={`c-stat-tile${aborted.length ? ' warn' : ''}`}>
                  <b>{aborted.length}</b>
                  <span>低电弃单</span>
                </div>
                <div className={`c-stat-tile${isMelt ? ' bad' : ' ok'}`}>
                  <b>{isMelt ? '熔断' : '正常'}</b>
                  <span>空域气象</span>
                </div>
              </div>

              {isMelt && (
                <div className="c-alert-block">
                  <div className="c-section-head">
                    <h3 className="panel-title" style={{ margin: 0, color: '#ff9aa6' }}>气象熔断 · 陆运兜底</h3>
                    <button
                      type="button"
                      className="cmd tiny"
                      onClick={() => void toggleWeatherMeltdown()}
                    >
                      解除熔断
                    </button>
                  </div>
                  {snap?.weatherMeltdown?.stage !== 'published' ? (
                    <div className="alert-card warn">
                      <b>⛈ 全场气象熔断生效中</b>
                      <span>已暂停新单起飞，在飞架次已按预案返航。</span>
                    </div>
                  ) : (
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
                    })
                  )}
                </div>
              )}

              {(snap?.faultIncidents || []).filter((inc) => inc.step !== 'resolved').length > 0 && (
                <div className="c-alert-block">
                  <div className="c-section-head">
                    <h3 className="panel-title" style={{ margin: 0, color: '#ff9aa6' }}>
                      🔋 故障补派处置协同 · {(snap?.faultIncidents || []).filter((inc) => inc.step !== 'resolved').length}
                    </h3>
                  </div>
                  {(snap?.faultIncidents || [])
                    .filter((inc) => inc.step !== 'resolved')
                    .map((inc) => {
                      const stepTxt: Record<string, string> = {
                        alerted: '① 电池温压报警 · 待 C 岗冻结并通知 D 岗',
                        c_frozen: '②③ 已冻结该机 · 等待 D 岗核对并就近返航',
                        b_returning: `④ D 岗正执行返航 → ${inc.nearestPortName}`,
                        b_landed: '④ 已就近落地 · 等待 D 岗断电冷却',
                        b_cooled: '④ 已断电冷却 · 等待 D 岗导出飞行日志',
                        b_logged: '⑤ 已导出日志 · 等待 D 岗确认检修冻结',
                      };
                      return (
                        <div key={inc.id} className="alert-card critical" style={{ marginBottom: 6 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                            <b>
                              {inc.droneId} ({inc.model}) · 订单 {inc.orderId || '—'}
                            </b>
                            <span className="badge bad">
                              {inc.batteryTempC}°C / Δ{inc.cellDeltaV}V
                            </span>
                          </div>
                          <span style={{ display: 'block', margin: '4px 0 6px' }}>
                            {stepTxt[inc.step] || inc.step} · 就近降点：{inc.nearestPortName} ({inc.nearestDistM}m)
                          </span>
                          {inc.step === 'alerted' && (
                            <button
                              type="button"
                              className="ctrl small danger"
                              style={{ width: '100%' }}
                              onClick={async () => {
                                const reply = await fetch('/api/fault/c-action', {
                                  method: 'POST',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ incidentId: inc.id }),
                                }).catch(() => null);
                                if (!reply?.ok) {
                                  await showAlert('冻结通知发送失败，请刷新后重试', { title: '故障补派', tone: 'bad' });
                                  return;
                                }
                                await refreshOrdersAndSnap();
                                setActiveTab('dispatch');
                                setCDispatchNotice('已通知 D 岗就近返航' + (inc.orderId ? '，请在订单池点击「备选派单」' : ''));
                              }}
                            >
                              ⚡ 标记异常待处置 · 冻结 {inc.droneId} · 通知 D 岗就近返航
                            </button>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              {conflicts.length > 0 && (
                <div className="c-alert-block">
                  <div className="c-section-head">
                    <h3 className="panel-title" style={{ margin: 0, color: '#ff9aa6' }}>空域冲突 · {conflicts.length}</h3>
                  </div>
                  {conflicts.map((c) => (
                    <div key={`${c.a}-${c.b}`} className="c-conflict-row">
                      <span className="m-id">{c.a}</span>
                      <span className="m-meta">
                        ↔ {c.b} · 水平 {c.dist}m · 高差 {c.dv}m
                      </span>
                      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="cmd tiny"
                          onClick={async () => {
                            await fetch('/api/conflict/push-b', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ a: c.a, b: c.b }),
                            }).catch(() => {});
                            setDrillNotice({ text: `已将 ${c.a} ↔ ${c.b} 空域冲突异常推送至 D 岗处置。`, targetTab: 'alerts' });
                            await refreshOrdersAndSnap();
                          }}
                        >
                          推送 D 岗
                        </button>
                        <button
                          type="button"
                          className="cmd tiny warn"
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
                    </div>
                  ))}
                </div>
              )}

              {aborted.length > 0 && (
                <div className="c-alert-block">
                  <div className="c-section-head">
                    <h3 className="panel-title" style={{ margin: 0, color: '#ffd27a' }}>低电弃单 · {aborted.length}</h3>
                  </div>
                  {aborted.map((o) => (
                    <div key={o.id} className="c-conflict-row warn">
                      <span className="m-id">{o.id}</span>
                      <span className="m-meta">
                        {o.from_port} → {o.to_port} · {o.reason || '低电放弃'}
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
                </div>
              )}

              <div className="c-section-head">
                <h3 className="panel-title" style={{ margin: 0 }}>实时告警流</h3>
                <span className="c-section-meta">最近 {Math.min(liveAlerts.length, 8)} 条</span>
              </div>

              {liveAlerts.length === 0 ? (
                <div className="c-empty-card ok">
                  <b>✓ 运行态势平稳</b>
                  <span>当前空域无冲突、无故障告警，可在「应急演练」触发模拟场景。</span>
                </div>
              ) : (
                liveAlerts.slice(0, 8).map((a, idx) => (
                  <div key={a.id || idx} className={`alert-card ${a.level || 'info'}`}>
                    <b>{a.title}</b>
                    <span>{a.detail || ''}</span>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'drills' && (
            <div className="c-tab-body">
              <div className="c-drill-card">
                <div className="c-drill-head">
                  <b>订单与合规闸门演练</b>
                  <span>农产品物资、顺路下行、建材与巡田订单</span>
                </div>
                <div className="c-drill-grid">
                  <button
                    type="button"
                    className="c-drill-btn"
                    disabled={creatingDemoOrder || dispatchControlsBusy}
                    onClick={() => void generateDemoOrder('normal')}
                  >
                    <span className="c-drill-ico"><DrillIcon kind="order" /></span>
                    <span className="c-drill-copy">
                      <b>{creatingDemoOrder ? '生成中…' : '生成模拟订单'}</b>
                      <small>同时生成农产品物资单和顺路下行单</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="c-drill-btn warn"
                    disabled={creatingDemoOrder || dispatchControlsBusy}
                    onClick={() => void generateDemoOrder('illegal')}
                  >
                    <span className="c-drill-ico"><DrillIcon kind="fault" /></span>
                    <span className="c-drill-copy">
                      <b>合作社建材单</b>
                      <small>合作社顺带交来的建材单 · 商业建筑砂石</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="c-drill-btn"
                    disabled={creatingDemoOrder || dispatchControlsBusy}
                    onClick={() => void generateDemoOrder('patrol')}
                  >
                    <span className="c-drill-ico"><DrillIcon kind="conflict" /></span>
                    <span className="c-drill-copy">
                      <b>植保巡田演练单</b>
                      <small>18亩果园病虫害巡检 · 作业半径 10 公里</small>
                    </span>
                  </button>
                </div>
              </div>

              <div className="c-drill-card">
                <div className="c-drill-head">
                  <b>故障补派协同演练</b>
                  <span>电池温压告警 → C 岗冻结通知 → 备选派单与 D 岗返航检修</span>
                </div>
                <div className="c-drill-grid">
                  <button
                    type="button"
                    className="c-drill-btn warn"
                    disabled={injectingFault}
                    onClick={async () => {
                      const droneId = twinStore.getState().selectedDroneId;
                      setInjectingFault(true);
                      try {
                        const res = await fetch('/api/demo/fault', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify(droneId ? { droneId } : {}),
                        });
                        const j = await res.json();
                        if (!res.ok || !j.ok) throw new Error(j.error || '当前无可用机体触发故障补派');
                        setDrillNotice({
                          text: j.alreadyFaulted ? `${j.faultDrone} 已有未处置故障，请前往「实时告警」查看。`
                            : `已触发 ${j.faultDrone} 离港电池温压异常报警，请前往「实时告警」手动冻结并通知 D 岗返航。`,
                          targetTab: 'alerts',
                        });
                        await refreshOrdersAndSnap();
                      } catch (error) {
                        setDrillNotice({ text: (droneId ? droneId + ' · ' : '') +
                          (error instanceof Error ? error.message : '故障注入失败，请重试') });
                      } finally {
                        setInjectingFault(false);
                      }
                    }}
                  >
                    <span className="c-drill-ico"><DrillIcon kind="fault" /></span>
                    <span className="c-drill-copy">
                      <b>故障补派</b>
                      <small>{selectedDroneId ? '锁定 ' + selectedDroneId : '自动选机'} · 离港电池温压报警 · C/D 协同返航检修补派</small>
                    </span>
                  </button>
                </div>
              </div>

              <div className={`c-drill-card${isMelt ? ' is-melt' : ''}`}>
                <div className="c-drill-head">
                  <b>全场气象熔断预案</b>
                  <span className={`badge ${isMelt ? 'bad' : 'ok'}`}>{isMelt ? '熔断生效中' : '空域正常'}</span>
                </div>
                <div className="muted small" style={{ marginBottom: 8 }}>
                  阵风 12 米/秒，暂停起飞并就近备降。下发工单后由 D 岗规划路线并同步时效。
                </div>
                <button
                  type="button"
                  className={`c-melt-btn ${isMelt ? 'go' : 'danger'}`}
                  onClick={() => void toggleWeatherMeltdown()}
                >
                  <DrillIcon kind="weather" />
                  <span>{isMelt ? '✓ 解除气象熔断 · 恢复通航' : '⛈ 注入气象突变 · 全场气象熔断'}</span>
                </button>
              </div>

              {drillNotice && (
                <div className="c-drill-toast" role="status">
                  <span>{drillNotice.text}</span>
                  {drillNotice.targetTab && (
                    <button
                      type="button"
                      className="cmd tiny"
                      onClick={() => setActiveTab(drillNotice.targetTab!)}
                    >
                      {drillNotice.targetTab === 'dispatch' ? '查看订单池 →' : '查看告警 →'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>,
        rightEl
      )}
      <ConsoleBottomBar slotEl={bottomEl} />
      {pending && canShowMatch && typeof document !== 'undefined' && createPortal(
        <div
          className="wb-modal open c-match-modal-backdrop"
          id="five-gate-match-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="five-gate-match-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPending(null);
          }}
        >
          <div className={`wb-box c-match-modal-box${showScores ? '' : ' admit-box'}`}>
            <span className="c-match-laser-top" aria-hidden="true" />
            <span className="c-match-laser-bottom" aria-hidden="true" />
            <div className="c-match-modal-head">
              <div className="c-match-modal-title-group">
                <div className="c-match-holo-badge" aria-hidden="true">
                  <span className="c-match-holo-ring" />
                  <span className="c-match-holo-core" />
                </div>
                <div>
                  <div className="c-match-title-row">
                    <h3 id="five-gate-match-title" className="c-match-modal-title">
                      一闸门 + 五约束 · 合规撮合指挥舱
                    </h3>
                    {pending.order.extra?.serviceType === 'downlink' && (
                      <span className="badge ok" style={{ fontSize: 10.5 }}>普通包裹 · 回程顺路下行</span>
                    )}
                    {pending.order.extra?.serviceType === 'patrol' && (
                      <span className="badge info" style={{ fontSize: 10.5 }}>植保巡田</span>
                    )}
                    <div className="c-match-route-pill">
                      <span>{pendingFromName}</span>
                      <span className="c-match-route-track" aria-hidden="true">
                        <i className="c-match-route-pulse" />
                        <em>✈</em>
                      </span>
                      <span>{pendingToName}</span>
                    </div>
                  </div>
                  <div className="c-match-modal-sub">
                    <span>订单号 <b>{pending.order.id}</b></span>
                    <span>载荷 <b>{pending.order.weight_kg} kg</b></span>
                    {Number.isFinite(pendingEstRev) && (
                      <span>订单报价 <b style={{ color: '#5fffe0' }}>¥{Number(pendingEstRev).toFixed(2)}</b></span>
                    )}
                    <span>派单模式 <b>{dispatchToB ? '模式二 · 派给 D 岗安检' : '模式一 · 指令自动飞行'}</b></span>
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="cmd tiny c-match-rescan-btn"
                  onClick={() => {
                    setVerifiedMatch(null);
                    setApprovedKey(null);
                    setGateAnimNonce(n => n + 1);
                    window.dispatchEvent(new Event('twin:refresh-open-match'));
                  }}
                  title="重新核验合规闸门"
                >
                  ↻ 重新校核
                </button>
                <button
                  type="button"
                  className="cmd tiny"
                  onClick={() => setPending(null)}
                >
                  收起撮合 ✕
                </button>
              </div>
            </div>

            <AdmissionGate pending={pending} from={pendingFromName} to={pendingToName}
              open={purposeOpen} onOpen={() => setPurposeOpen(true)} onClose={() => setPurposeOpen(false)}
              scoring={phase === 'match'} showScores={Boolean(showScores)}
              onProceed={() => { setVerifiedMatch(null); setApprovedKey(matchKey); }} />
            {Boolean(showScores) && <>
            {/* 5-Column Horizontal Glowing Constraint Gate Cards */}
            <div className="c-gate-grid5">
              {GATE_DEFS.map(([gKey, gLabel], idx) => {
                const lit = idx + 1 <= gateAnimStep;
                const scanning = idx === gateAnimStep && gateAnimStep < 5;
                const passCnt = cands.filter((c) => c.gates?.[gKey]?.ok).length;
                const passPct = cands.length ? Math.round((passCnt / cands.length) * 100) : 0;
                const topCand = cands[0];
                const stateCls = !lit ? (scanning ? 'scanning' : 'wait') : passCnt > 0 ? 'pass' : 'fail';
                const detailTxt = lit
                  ? topCand?.gates?.[gKey]?.detail || (passCnt > 0 ? '已通过实时约束校核' : '暂无运力满足本项阈值')
                  : scanning
                    ? '激光雷达实时校核中…'
                    : '等待前置约束完成…';
                return (
                  <div key={`${gKey}-${gateAnimNonce}`} className={`c-gate-card ${stateCls}`}>
                    {scanning && <span className="c-gate-scan-beam" aria-hidden="true" />}
                    <div className="c-gate-card-top">
                      <span className={`gate-lamp ${!lit ? 'wait' : passCnt > 0 ? 'pass' : 'fail'}`} />
                      <span className="c-gate-card-name">{gLabel}</span>
                      <span className="c-gate-card-step">0{idx + 1}</span>
                    </div>
                    <div className="c-gate-card-count">
                      {lit ? (
                        <>
                          <b>{passCnt}</b>
                          <span>/{cands.length} 架达标</span>
                        </>
                      ) : (
                        <span className="c-gate-scanning-txt">{scanning ? 'SCANNING…' : 'STANDBY'}</span>
                      )}
                    </div>
                    <div className="c-gate-energy-track" aria-hidden="true">
                      <i
                        className="c-gate-energy-fill"
                        style={{ width: lit ? `${Math.max(passCnt > 0 ? 12 : 100, passPct)}%` : scanning ? '55%' : '0%' }}
                      />
                    </div>
                    <div className="c-gate-card-detail" title={detailTxt}>{detailTxt}</div>
                  </div>
                );
              })}
            </div>

            {gateAnimStep >= 5 ? (
              <>
                {(() => {
                  const purposeOk = pending.complianceSummary?.purpose?.ok ?? cands[0]?.compliance?.purpose?.ok ?? true;
                  const airspaceOk = pending.complianceSummary?.airspaceOk ?? cands.some((c) => c.compliance?.airspace?.ok !== false);
                  return (
                    <div className={`c-match-summary-bar ${!purposeOk || !airspaceOk ? 'bad' : eligibleCount ? 'ok' : overrideEligibleCount ? 'warn' : 'bad'}`}>
                      <span>
                        {!purposeOk
                          ? `🛑 合规闸门拦截 · ${pending.complianceSummary?.purpose?.reason || '订单物资不在农林牧渔/农村生活必需清单内，严禁派单与经营特批'}`
                          : !airspaceOk
                            ? `⏸ 合规闸门暂缓 · ${pending.complianceSummary?.airspaceDetail || '目的地命中管制/禁飞空域，已暂缓派单'}`
                            : eligibleCount
                              ? `✓ 共 ${eligibleCount} 架运力通过「一闸门 + 五约束」· Dijkstra 绕禁飞区最短路 + 边际成本(60%) / 路径顺路(40%) 寻优`
                              : overrideEligibleCount
                                ? `⚠ 合规闸门与前四项硬约束达标 ${overrideEligibleCount} 架 · 第⑤项毛利不足可启用【经营特批】（合规闸门绝不可绕过）`
                                : '✗ 当前机队没有设备同时通过合规闸门与前四项硬约束，请检查 UOM/持证、时段或空域'}
                      </span>
                      <span className="c-match-summary-meta">共校核 {cands.length} 架 · 航距 {cands[0]?.leg_m ? `${(cands[0].leg_m / 1000).toFixed(2)}km` : '—'}</span>
                    </div>
                  );
                })()}

                <div className="c-match-table-wrap">
                  <table className="wb-table wb-table-compact c-match-table">
                    <thead>
                      <tr>
                        <th style={{ width: 126 }}>机号 / 机型</th>
                        <th style={{ width: 124 }}>闸门 + 五约束</th>
                        <th style={{ width: 132 }}>Dijkstra 航距 / 电量</th>
                        <th style={{ width: 158 }}>边际成本(0.6) / 路径(0.4)</th>
                        <th>综合评分与算法亮点</th>
                        <th style={{ width: 132, textAlign: 'right' }}>调度操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cands.map((c, rowIdx) => {
                        const isRejectedHard = Boolean(c.reject && !c.businessOverrideEligible);
                        const mcTxt = Number.isFinite(c.marginal_cost) ? `¥${Number(c.marginal_cost).toFixed(2)}` : '—';
                        const costTxt = Number.isFinite(c.unit_cost) ? `¥${Number(c.unit_cost).toFixed(2)}` : '—';
                        const marginNum = Number(c.est_margin);
                        const hasMargin = Number.isFinite(marginNum);
                        const isBest = rowIdx === 0 && !isRejectedHard;
                        const incKm = Number.isFinite(c.incremental_dist_m) ? (Number(c.incremental_dist_m) / 1000).toFixed(2) : null;
                        const fullKm = Number.isFinite(c.dijkstra_dist_m) ? (Number(c.dijkstra_dist_m) / 1000).toFixed(2) : null;
                        return (
                          <tr
                            key={c.drone}
                            aria-label={`${c.drone} 派单校核`}
                            style={{ '--row-delay': `${Math.min(rowIdx, 11) * 32}ms` } as React.CSSProperties}
                            className={`c-match-tr-reveal ${isRejectedHard ? 'is-rejected' : c.businessOverrideEligible ? 'is-override' : 'is-eligible'}${isBest ? ' is-top-pick' : ''}`}
                          >
                            <td>
                              <div className="c-mt-drone">
                                <b className="m-id">{c.drone}</b>
                                <span>{(c.model || '').replace(/^DJI\s+/i, '')}</span>
                              </div>
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 2 }}>
                                {isBest && <span className="badge ok" style={{ fontSize: 10 }}>★ 最优目标</span>}
                                {c.is_downlink_piggyback ? (
                                  <span className="badge ok" style={{ fontSize: 10 }}>回程顺路搭载</span>
                                ) : c.is_piggyback ? (
                                  <span className="badge info" style={{ fontSize: 10 }}>顺路叠加</span>
                                ) : null}
                                {c.dijkstra_detoured && <span className="badge warn" style={{ fontSize: 10 }}>Dijkstra绕飞</span>}
                                {c.is_aged && <span className="badge warn" style={{ fontSize: 10 }}>老年机降权</span>}
                                {c.compliance && !c.compliance.realname.ok && (
                                  <span className="badge bad" style={{ fontSize: 10 }}>缺UOM/无证</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                {c.compliance && (
                                  <span
                                    className={`badge ${c.compliance.ok ? 'ok' : 'bad'}`}
                                    style={{ fontSize: 9.5, alignSelf: 'flex-start' }}
                                    title={c.gates?.compliance?.detail}
                                  >
                                    {c.compliance.ok
                                      ? '🛡 闸门✓'
                                      : !c.compliance.purpose.ok
                                        ? '🛑 用途拦截'
                                        : !c.compliance.airspace.ok
                                          ? '⏸ 空域暂缓'
                                          : '🚫 实名未过'}
                                  </span>
                                )}
                                <div className="match-gates c-mt-lamps">
                                  {GATE_DEFS.map(([key, label]) => {
                                    const gate = c.gates?.[key];
                                    const description = `${label}${gate?.detail ? `：${gate.detail}` : ''}`;
                                    return (
                                      <span
                                        key={key}
                                        className={`gate-lamp ${gate?.ok ? 'pass' : 'fail'}`}
                                        role="img"
                                        title={description}
                                        aria-label={`${label} ${gate?.ok ? '达标' : '未达标'}`}
                                      />
                                    );
                                  })}
                                </div>
                              </div>
                            </td>
                            <td style={{ fontFamily: 'ui-monospace, Consolas, monospace' }}>
                              <div style={{ color: '#8ef5ff' }}>
                                {incKm ? `增量 ${incKm} km` : Number.isFinite(c.dist_m) ? `${(Number(c.dist_m) / 1000).toFixed(2)} km` : '—'}
                              </div>
                              <div className="muted" style={{ fontSize: 11 }}>
                                {fullKm ? `全程 ${fullKm}km · ` : ''}电 {Number.isFinite(c.battery) ? `${c.battery}%` : '—'}
                              </div>
                            </td>
                            <td style={{ fontFamily: 'ui-monospace, Consolas, monospace' }}>
                              <div style={{ color: '#fde047' }}>
                                边际 {mcTxt} <span style={{ color: '#7ef9ff', fontSize: 11 }}>({c.cost_score ?? '—'}分)</span>
                              </div>
                              <div style={{ fontSize: 11, color: '#9ee8c5' }}>
                                路径分 {c.path_score ?? '—'} · 核算 {costTxt}
                              </div>
                              <div style={{ fontSize: 10.5, color: hasMargin && marginNum >= 0 ? '#34d399' : '#fb7185' }}>
                                毛利 {hasMargin ? `${marginNum < 0 ? '−' : '+'}¥${Math.abs(marginNum).toFixed(2)}` : '—'}
                              </div>
                            </td>
                            <td>
                              {c.reject ? (
                                <div className="c-mt-ok-info">
                                  <span className={c.businessOverrideEligible ? 'c-mt-reason warn' : 'c-mt-reason'}>
                                    {c.reject}
                                  </span>
                                  {c.businessOverrideEligible && c.total_score_100 != null && (
                                    <span className="muted" style={{ fontSize: 10.5 }}>
                                      6:4 综合分 {c.total_score_100}（{c.algo_highlight}）
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <div className="c-mt-ok-info">
                                  <span className="badge ok">
                                    总分 {c.total_score_100 != null ? `${c.total_score_100}` : c.score.toFixed(3)}
                                  </span>
                                  <span style={{ fontSize: 11.5 }}>{c.algo_highlight || '边际成本(0.6)+Dijkstra顺路(0.4) 推荐派单'}</span>
                                </div>
                              )}
                            </td>
                            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {!c.reject ? (
                                <button
                                  type="button"
                                  className="ctrl small go c-mt-cta-glow"
                                  disabled={dispatchControlsBusy || isMelt}
                                  onClick={() => sendDispatchAction('/api/orders/dispatch', pending.order.id, { droneId: c.drone, mode: cDispatchMode })}
                                >
                                  {dispatchToB ? '派给 D 岗' : '自动飞行派单'}
                                </button>
                              ) : c.businessOverrideEligible ? (
                                <button
                                  type="button"
                                  className="cmd tiny warn business-override c-mt-override-btn c-mt-cta-glow"
                                  disabled={dispatchControlsBusy || isMelt || !matchVerified}
                                  title={matchVerified ? '前四项约束全部达标，点击可经营特批放行第⑤项毛利约束' : '正在同步最新五约束校核…'}
                                  onClick={() => {
                                    cliRef.current?.openInteractive({
                                      autoFocus: true,
                                      contextOrderId: pending.order.id,
                                      contextDroneId: c.drone,
                                      contextNote: `已锁定经营特批 ${pending.order.id} → ${c.drone}（${(c.model || 'DJI T100S').replace(/^DJI\s+/i, '')}）· 请输入特批指令（如 override 或 yunyi dispatch override --order ${pending.order.id} --drone ${c.drone}）`,
                                    });
                                  }}
                                >
                                  经营特批派单
                                </button>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="c-match-scanning-hud">
                <div className="c-scan-radar-ring" aria-hidden="true">
                  <span className="c-scan-radar-outer" />
                  <span className="c-scan-radar-inner" />
                  <span className="c-scan-radar-sweep" />
                  <b className="c-scan-radar-step">{gateAnimStep}/5</b>
                </div>
                <div className="c-scan-hud-copy">
                  <b>低空多维硬约束全息扫描中 · STEP {Math.min(5, gateAnimStep + 1)}/5</b>
                  <span>正在同步机队实时 GPS 航距、载荷冗余、电芯 SOC、空域排班与单机动态成本模型…</span>
                </div>
                <div className="c-scan-progress-track">
                  <i style={{ width: `${Math.min(100, (gateAnimStep + 1) * 20)}%` }} />
                </div>
              </div>
            )}
            </>}
          </div>
        </div>,
        document.body
      )}
      {splitPreview && typeof document !== 'undefined' && createPortal(
        <div
          className="wb-modal open c-match-modal-backdrop"
          id="split-opt-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="split-opt-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !splitConfirming) setSplitPreview(null);
          }}
        >
          <div className="wb-box c-split-modal-box">
            <span className="c-match-laser-top" aria-hidden="true" />
            <div className="wb-head" style={{ marginBottom: 10 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="badge warn">⚡ 四约束组合寻优</span>
                  <h3 id="split-opt-title" style={{ margin: 0, color: '#e9fbff', fontSize: 16 }}>
                    超载批量单智能拆合 · {splitPreview.orderId}
                  </h3>
                  <span className="badge ok">
                    {splitPreview.elapsedSec} 秒输出 {splitPreview.sorties} 个架次
                  </span>
                </div>
                <div className="muted small" style={{ marginTop: 4 }}>
                  {splitPreview.fromName} → {splitPreview.toName}（{(splitPreview.legDistM / 1000).toFixed(2)} km） ·
                  原始批量 <b>{splitPreview.originalKg} kg</b>（超单机上限 {splitPreview.maxSinglePayloadKg} kg）→ 裂变为 <b>{splitPreview.sorties}</b> 个均衡子分单 · 装载均衡度 <b style={{ color: '#5fffe0' }}>{splitPreview.loadBalancePct}%</b>
                </div>
              </div>
              <button
                type="button"
                className="cmd tiny"
                disabled={splitConfirming}
                onClick={() => setSplitPreview(null)}
              >
                关闭 ✕
              </button>
            </div>

            <div className="c-split-algo-banner">
              <b>核心亮点：{splitPreview.algorithmNote}</b>
              <span>
                在网合格运力 {splitPreview.eligibleCount}/{splitPreview.totalFleetCount} 架 · 避免简单除法造成的单机满载/空跑失衡
              </span>
            </div>

            <div className="c-split-4gates">
              <div className="c-split-gate-pill ok">
                <b>(1) 当前位置与成本</b>
                <span>Dijkstra 校验离收货点距离与边际成本最优</span>
              </div>
              <div className="c-split-gate-pill ok">
                <b>(2) 剩余电量</b>
                <span>逐机校验往返航程与安全冗余电量</span>
              </div>
              <div className="c-split-gate-pill ok">
                <b>(3) 档期空档</b>
                <span>排除在飞/排班/故障/人工锁定占用机体</span>
              </div>
              <div className="c-split-gate-pill ok">
                <b>(4) 装载均衡</b>
                <span>按机型上限拉平负载率 · 均衡度 {splitPreview.loadBalancePct}%</span>
              </div>
            </div>

            <div className="c-split-assign-list">
              {splitPreview.assignments.map((item) => (
                <div key={`${item.sortieIdx}-${item.droneId}`} className="c-split-assign-card">
                  <div className="c-split-assign-top">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="badge info">架次 #{item.sortieIdx}</span>
                      <b style={{ color: '#7ef9ff', fontSize: 13 }}>{item.droneId}</b>
                      <span className="muted small">{item.model}</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <b style={{ color: '#5fffe0', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                        {item.assignedKg} kg / {item.maxPayloadKg} kg
                      </b>
                      <span className="badge ok">负载率 {item.loadPct}%</span>
                    </div>
                  </div>
                  <div className="c-split-loadbar" aria-hidden="true">
                    <i style={{ width: `${Math.min(100, item.loadPct)}%` }} />
                  </div>
                  <div className="c-split-cons-grid">
                    {Object.values(item.constraints).map((con) => (
                      <div key={con.label} className={`c-split-con-cell ${con.ok ? 'ok' : 'warn'}`}>
                        <span>{con.ok ? '✓' : '⏳'} {con.label}</span>
                        <small>{con.detail}</small>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <div className="c-override-foot" style={{ marginTop: 12 }}>
              <button
                type="button"
                className="cmd tiny"
                disabled={splitConfirming}
                onClick={() => setSplitPreview(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="ctrl small go c-mt-cta-glow"
                disabled={splitConfirming}
                onClick={async () => {
                  setSplitConfirming(true);
                  try {
                    await commitSplitOrderRequest(splitPreview.orderId, splitPreview.requestedBatches ?? splitPreview.sorties);
                    setSplitPreview(null);
                  } catch (err) {
                    await showAlert(err instanceof Error ? err.message : '拆单确认失败', {
                      title: '超载拆单失败',
                      tone: 'bad',
                    });
                  } finally {
                    setSplitConfirming(false);
                  }
                }}
              >
                {splitConfirming ? '正在裂变子分单…' : `✓ 确认裂变为 ${splitPreview.sorties} 个均衡子分单`}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
      {overrideConfirm && typeof document !== 'undefined' && createPortal(
        <div
          className={`wb-modal open${overrideClosing ? ' closing' : ''}`}
          id="business-override-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="business-override-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !businessDispatching) closeOverrideModal();
          }}
        >
          <div className="wb-box c-override-dialog">
            <div className="wb-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="badge warn">⚠ 经营特批</span>
                <h3 id="business-override-title" style={{ margin: 0, color: '#fff', fontSize: 15 }}>
                  确认启用经营特批派单
                </h3>
              </div>
              <button
                type="button"
                className="cmd tiny"
                disabled={businessDispatching}
                onClick={() => closeOverrideModal()}
              >
                关闭 ✕
              </button>
            </div>

            <div className="c-override-banner">
              <b>✓ 合规闸门与前四项安全/空域约束全部达标</b>
              <span>仅放行第⑤项综合毛利约束，合规闸门绝不可绕过，派单后将写入经营特批审计日志。</span>
            </div>

            <div className="c-override-grid">
              <div className="c-override-cell">
                <span>订单与航线</span>
                <b>{overrideConfirm.orderId}</b>
                <small>
                  {overrideConfirm.fromPort} → {overrideConfirm.toPort} · {overrideConfirm.weightKg}kg
                </small>
              </div>
              <div className="c-override-cell">
                <span>指派机体与模式</span>
                <b style={{ color: '#6ee7ff' }}>
                  {overrideConfirm.droneId} · {overrideConfirm.model.replace(/^DJI\s+/i, '')}
                </b>
                <small>{overrideConfirm.mode === 'confirm_b' ? '模式二 · 派给 D 岗安检' : '模式一 · 指令自动飞行'}</small>
              </div>
              <div className="c-override-cell">
                <span>报价 / 核算成本</span>
                <b>
                  {Number.isFinite(overrideConfirm.estRevenue) ? `¥${Number(overrideConfirm.estRevenue).toFixed(2)}` : '—'}
                  {' / '}
                  <em style={{ fontStyle: 'normal', color: '#ffd27a' }}>
                    {Number.isFinite(overrideConfirm.unitCost) ? `¥${Number(overrideConfirm.unitCost).toFixed(2)}` : '—'}
                  </em>
                </b>
                <small>电费 + 飞手 + 装卸 + 电池（按作业程度核算）</small>
              </div>
              <div className="c-override-cell">
                <span>预计单趟净收</span>
                <b style={{ color: '#ff7b88' }}>
                  {Number.isFinite(overrideConfirm.estMargin)
                    ? `${Number(overrideConfirm.estMargin) < 0 ? '−' : ''}¥${Math.abs(Number(overrideConfirm.estMargin)).toFixed(2)}`
                    : '—'}
                </b>
                <small>订单报价低于本次核算成本</small>
              </div>
            </div>

            <div className="c-override-foot">
              <button
                type="button"
                className="cmd tiny"
                disabled={businessDispatching}
                onClick={() => closeOverrideModal()}
              >
                取消
              </button>
              <button
                type="button"
                className="c-override-confirm-btn"
                disabled={businessDispatching || overrideClosing}
                onClick={() => confirmBusinessOverrideDispatch()}
              >
                {businessDispatching ? '正在特批派单…' : '确认经营特批派单'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
      {panel && <CMergeReview item={panel === 'draft' ? review : null} orders={visibleBundle ?? []}
        draft={panel === 'draft'} busy={merging} checking={checking} error={checkError}
        toD={cDispatchMode === 'confirm_b'} onCheck={() => void runBundleCheck()}
        stale={!visibleBundle || isMelt || !selection || (review ? !matchesSelection(review) : false)}
        onClose={closeBundle} onSeparate={() => { closeBundle(); setJoined(false); setSelectedIds([]); }}
        onConfirm={() => { if (review) void confirmMerge(review); }} />}
      <DispatchCliTerminal
        ref={cliRef}
        autoConfirm={autoConfirm}
        dispatchMode={cDispatchMode}
        orders={merged}
        idleDroneCount={(snap?.drones || []).filter((d) => d.status === 'idle').length}
        flyingDroneCount={snap?.moving ?? 0}
        totalDroneCount={(snap?.drones || []).length}
        isMeltdown={isMelt}
        maxPayloadCap={Math.max(30, ...(snap?.drones || []).map((d) => Number(d.maxPayloadKg || 0)))}
        mergeRule={mergeRule}
        onMergeRule={changeMergeRule}
        onCheckMerge={checkMerge}
        onReviewMerge={item => { openMergeCheck(); setReview(item); }}
        onOpenPool={async () => {
          const res = await fetch('/api/orders/open-pool', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'pool open' }),
          });
          const result = await res.json();
          if (!res.ok || !result.ok) throw new Error(result.error || '通道开通失败');
          setCDispatchNotice('订单池已通');
          await refreshOrdersAndSnap();
        }}
        onOpenMatchOrder={async (orderId, phase) => {
          const target = merged.find((o) => o.id === orderId);
          const isUnconf = target && (target.confirmStatus ?? 'confirmed') === 'unconfirmed';
          if (isUnconf) {
            return fetchOrderMatchData('/api/orders/confirm', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ orderId, action: 'match', mode: cDispatchMode, phase }),
            });
          }
          return fetchOrderMatchData(
            '/api/orders/score?' + new URLSearchParams({ orderId, mode: cDispatchMode, phase }),
            { cache: 'no-store' }
          );
        }}
        onCompleteMatch={(data) => {
          setVerifiedMatch(null);
          setPending(data);
          setActiveTab('dispatch');
        }}
        onExecuteOverride={(orderId, droneId, mode) => executeOverrideDispatchRequest(orderId, droneId, mode)}
        onPreviewSplit={(orderId, batches) => fetchSplitPreviewPlan(orderId, batches)}
        onConfirmSplit={(orderId, batches) => commitSplitOrderRequest(orderId, batches)}
        onOpenSplitPlan={(plan) => {
          setSplitPreview(plan);
          setActiveTab('dispatch');
        }}
        onImportALedger={async () => {
          const id = await cPoolStore.updateImport('next');
          document.body.classList.remove('demo-hide-fleet');
          const message = id ? id + ' 已入池 · 当前 ' + cPoolStore.getState().importedIds.length + ' 架'
            : '没有待导入的已审核设备';
          setCDispatchNotice(message);
          return message;
        }}
        onRunRuleBase={async () => {
          const cur = cPoolStore.getState();
          if (cur.importedIds.length === 0) {
            throw new Error('请先执行「导入 A 岗设备建档与绑定」并置入运力池，再运行规则底座');
          }
          const approvedInPool = (snap?.drones || []).filter(
            (d) => (!d.reviewStatus || d.reviewStatus === 'approved') && cur.importedIds.includes(d.id)
          );
          const count = approvedInPool.length || cur.importedIds.length;
          cPoolStore.startRuleBaseReveal(count);
          return count;
        }}
      />
    </>
  );
}
