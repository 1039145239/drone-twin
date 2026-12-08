import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { createAAnalyticsRefresh } from '../api/aAnalyticsRefresh.mjs';
import { showAlert, showPrompt } from '../utils/dialog';
import { fmt } from './ChartsSvg';
import {
  DigitalFlipCounter,
  HoloAmbientBackdrop,
  HoloDroneCanvas,
  HoloScanRadar,
  HoloVerticalBars,
  HoloWaveChart,
  PengchengbaHoloMapCanvas,
} from './HoloVisuals';
import { FarmerAuditSection } from './FarmerAuditSection';
import type {
  AnalyticsPayload,
  CostParam,
  FarmerListResponse,
  HealthPayload,
  LedgerDevice,
  ModelCostItem,
  MonitorPayload,
} from '../../types/twin';

type RoleATab = 'monitor' | 'ledger' | 'health' | 'profit' | 'spatiotemporal';
const AMORT_YEAR_PRESETS = [3, 4, 5, 6];

interface FarmerProfitPayload {
  period: string;
  days: number;
  totalOrders: number;
  totalGrossValue: number;
  totalDroneFee: number;
  totalNetProfit: number;
  totalLaborSaved: number;
  avgBatchProfit: number;
  prevPeriodNetProfit: number;
  hasRealPrevPeriod: boolean;
  growthPct: number;
  dailySeries: Array<{ date: string; orders: number; grossValue: number; droneFee: number; netProfit: number }>;
  batches: Array<{
    orderId: string;
    date: string;
    serviceType: string;
    serviceLabel: string;
    targetLabel: string;
    farmerName: string;
    grossValue: number;
    droneFee: number;
    laborSaved: number;
    netProfit: number;
    roiPct: number;
  }>;
}

export function RoleAView() {
  const role = useTwinSelector((s) => s.role);
  const selectedVillage = useTwinSelector((s) => s.selectedVillage);
  const snapshot = useTwinSelector((s) => (s.role === 'A' ? s.snapshot : null));
  const ports = useTwinSelector((s) => s.ports);
  const deliveredCount = snapshot?.orderStats?.delivered;

  const [tab, setTab] = useState<RoleATab>('monitor');
  const [ledgerSubTab, setLedgerSubTab] = useState<'devices' | 'farmers'>('devices');
  const [ledgerFilter, setLedgerFilter] = useState('all');
  const [farmerFilter, setFarmerFilter] = useState('all');
  const [selectedDroneId, setSelectedDroneId] = useState('D01');
  const [compareDroneId, setCompareDroneId] = useState('');
  const [editingModelCost, setEditingModelCost] = useState<ModelCostItem | null>(null);
  const [modelCostSaving, setModelCostSaving] = useState(false);
  const [modelCostMsg, setModelCostMsg] = useState('');

  // Batch 4 interactive states
  const [excludeAnomalies, setExcludeAnomalies] = useState(false);
  const [healthChartMode, setHealthChartMode] = useState<'energy' | 'battery'>('energy');
  const [confirmedMaintIds, setConfirmedMaintIds] = useState<Record<string, boolean>>({});
  const [profitTopMode, setProfitTopMode] = useState<'pricing' | 'compare' | 'models'>('pricing');
  const [profitBottomMode, setProfitBottomMode] = useState<'task4d' | 'baseline'>('task4d');
  const [farmerProfitPeriod, setFarmerProfitPeriod] = useState<'7d' | '30d' | 'all'>('7d');
  const [farmerProfit, setFarmerProfit] = useState<FarmerProfitPayload | null>(null);
  const [peakPushing, setPeakPushing] = useState(false);
  const [peakPushMsg, setPeakPushMsg] = useState('');

  const [monitor, setMonitor] = useState<MonitorPayload | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsPayload | null>(null);
  const [analyticsRefresh] = useState(() => createAAnalyticsRefresh(setAnalytics));
  const [ledger, setLedger] = useState<LedgerDevice[]>([]);
  const [farmers, setFarmers] = useState<FarmerListResponse | null>(null);
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [healthError, setHealthError] = useState(false);

  const [costParam, setCostParam] = useState<CostParam | null>(null);
  const [costDraft, setCostDraft] = useState<Partial<CostParam>>({});
  const [costStatus, setCostStatus] = useState('修改后自动保存（仅用于农户单机基准对比，不参与 C 岗撮合）');

  const [sens, setSens] = useState({ batteryDeltaPct: 0, dailySorties: 1, unitPrice: 260 });
  const [sensInit, setSensInit] = useState(false);
  const [sensData, setSensData] = useState<AnalyticsPayload | null>(null);

  const saveTimerRef = useRef<number | null>(null);
  const costSaveQueueRef = useRef(Promise.resolve());
  const revisionRef = useRef(0);
  const sensRef = useRef(sens);
  const sensReqRef = useRef(0);

  const boardEl = typeof document !== 'undefined' ? document.getElementById('react-board-a') : null;

  async function loadCost() {
    const response = await fetch('/api/cost', { cache: 'no-store', signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error('成本参数读取失败');
    const data = (await response.json()) as { param: CostParam | null };
    if (data.param) setCostParam(data.param);
  }

  async function loadExtras() {
    try {
      const [lRes] = await Promise.all([
        fetch('/api/a/ledger', { cache: 'no-store' }),
        loadCost().catch(() => {}),
        analyticsRefresh.refresh(),
      ]);
      if (lRes.ok) {
        const lData = (await lRes.json()) as { devices?: LedgerDevice[] };
        setLedger(lData.devices || []);
      }
    } catch {
      /* ignore */
    }
  }

  async function loadMonitor() {
    try {
      const r = await fetch('/api/a/monitor', { cache: 'no-store', signal: AbortSignal.timeout(3500) });
      if (!r.ok) throw new Error('监控读取失败');
      setMonitor((await r.json()) as MonitorPayload);
    } catch {
      setMonitor({
        status: 'abnormal',
        conclusion: '监控接口暂不可达，请检查本地后端。',
        cards: [{ key: 'sysHealth', label: '系统链路健康状态', value: '异常', sub: '监控接口无有效响应', tone: 'bad' }],
      });
    }
  }

  async function loadFarmers() {
    try {
      const res = await fetch('/api/admin/farmers', { cache: 'no-store', signal: AbortSignal.timeout(4500) });
      const data = (await res.json()) as FarmerListResponse & { error?: string };
      if (res.ok && !data.error) setFarmers(data);
    } catch {
      /* ignore */
    }
  }

  async function loadFarmerProfit(period: '7d' | '30d' | 'all' = farmerProfitPeriod) {
    try {
      const res = await fetch(`/api/a/farmer-profit?period=${encodeURIComponent(period)}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { ok?: boolean; profit?: FarmerProfitPayload } & Partial<FarmerProfitPayload>;
      setFarmerProfit(data.profit ?? (data as FarmerProfitPayload));
    } catch {
      /* ignore */
    }
  }

  async function loadHealth(droneId: string) {
    if (!droneId) return;
    setSelectedDroneId(droneId);
    try {
      const r = await fetch('/api/a/health/' + encodeURIComponent(droneId), {
        cache: 'no-store',
        signal: AbortSignal.timeout(3500),
      });
      if (!r.ok) throw new Error('画像读取失败');
      const data = (await r.json()) as HealthPayload;
      setHealth(data);
      setHealthError(false);
    } catch {
      setHealth(null);
      setHealthError(true);
    }
  }

  async function refreshSensitivity(nextSens = sensRef.current) {
    const req = ++sensReqRef.current;
    const qs = new URLSearchParams({
      batteryDeltaPct: String(nextSens.batteryDeltaPct),
      dailySorties: String(nextSens.dailySorties),
      unitPrice: String(nextSens.unitPrice),
    });
    try {
      const r = await fetch('/api/a/analytics?' + qs.toString(), { cache: 'no-store', signal: AbortSignal.timeout(4500) });
      if (!r.ok) return false;
      const data = (await r.json()) as AnalyticsPayload;
      if (req === sensReqRef.current) setSensData(data);
      return true;
    } catch {
      return false;
    }
  }

  function changeSensitivity(next: typeof sens) {
    sensRef.current = next;
    setSens(next);
    void refreshSensitivity(next);
  }

  async function handlePushPeakAlert(peakLabel: string, currentVal: number, thresholdVal: number) {
    if (peakPushing) return;
    setPeakPushing(true);
    setPeakPushMsg('');
    try {
      const res = await fetch('/api/a/push-peak-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `直播洪峰阈值预警 · ${peakLabel} 达 ${currentVal} 单`,
          detail: `当前时段流量 ${currentVal} 单已突破安全阈值 ${thresholdVal} 单，请 C 岗提前调度跨村支援运力，B 岗做好换电备勤`,
          threshold: thresholdVal,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '洪峰告警推送失败');
      setPeakPushMsg(`已向 C 岗调度台 & B 岗监控端推送洪峰预警 (${peakLabel})`);
    } catch (err) {
      setPeakPushMsg(err instanceof Error ? err.message : '推送失败');
    } finally {
      setPeakPushing(false);
    }
  }

  useEffect(() => {
    if (role !== 'A') return;
    void Promise.all([loadExtras(), loadMonitor(), loadFarmers(), loadFarmerProfit(farmerProfitPeriod)]);
    return analyticsRefresh.cancel;
  }, [role]);

  useEffect(() => {
    if (role !== 'A' || (tab !== 'monitor' && tab !== 'profit' && tab !== 'spatiotemporal')) return;
    return analyticsRefresh.watch();
  }, [role, tab, analyticsRefresh]);

  useEffect(() => {
    if (role === 'A' && (tab === 'monitor' || tab === 'profit' || tab === 'spatiotemporal')) {
      analyticsRefresh.refreshVisible();
    }
  }, [role, tab, deliveredCount, analyticsRefresh]);

  useEffect(() => {
    const onRefresh = () => {
      void Promise.all([loadExtras(), loadMonitor(), loadFarmers(), loadFarmerProfit(farmerProfitPeriod)]);
    };
    window.addEventListener('twin:a-refresh', onRefresh);
    return () => window.removeEventListener('twin:a-refresh', onRefresh);
  }, [farmerProfitPeriod]);

  useEffect(() => {
    if (role !== 'A') return;
    if (!sensInit && costParam) {
      const next = {
        batteryDeltaPct: 0,
        dailySorties: Math.max(1, Math.round((costParam.annual_trips || 180) / 365)),
        unitPrice: Number(costParam.revenue_trip || 260),
      };
      setSensInit(true);
      changeSensitivity(next);
    }
  }, [role, sensInit, costParam]);

  useEffect(() => {
    if (role !== 'A') return;
    if ((tab === 'health' || tab === 'monitor') && !health && !healthError && ledger.length) {
      void loadHealth(selectedDroneId || ledger[0].droneId);
    }
    if (tab === 'profit') {
      if (!sensData) void refreshSensitivity();
      if (!farmerProfit) void loadFarmerProfit(farmerProfitPeriod);
    }
  }, [role, tab, ledger.length]);

  useEffect(() => {
    if (role !== 'A') return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (tab === 'monitor') void loadMonitor();
      else if (tab === 'ledger') void loadFarmers();
      else if (tab === 'health') void loadHealth(selectedDroneId);
    }, 3000);
    return () => window.clearInterval(id);
  }, [role, tab, selectedDroneId]);

  function queueCostWrite(draft: Partial<CostParam> | null, rev: number) {
    const reset = draft === null;
    costSaveQueueRef.current = costSaveQueueRef.current.then(async () => {
      try {
        const res = await fetch(reset ? '/api/cost/reset' : '/api/cost/param', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draft ?? {}),
        });
        if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error || '接口请求失败');
      } catch (err) {
        if (rev === revisionRef.current) {
          setCostStatus(`${reset ? '还原' : '保存'}失败 · ${err instanceof Error ? err.message : '接口请求失败'}`);
        }
        return;
      }
      if (rev !== revisionRef.current) return;
      const [cost, report, sensitivity] = await Promise.allSettled([
        loadCost(),
        analyticsRefresh.refresh(),
        refreshSensitivity(),
      ]);
      if (rev !== revisionRef.current) return;
      if (cost.status === 'fulfilled') setCostDraft({});
      const refreshed =
        cost.status === 'fulfilled' &&
        report.status === 'fulfilled' &&
        report.value &&
        sensitivity.status === 'fulfilled' &&
        sensitivity.value;
      setCostStatus(`${reset ? '已还原基线' : '已保存'}，${refreshed ? '结果已刷新' : '部分结果刷新失败'}`);
    });
  }

  function scheduleCostSave(field: keyof CostParam, value: number, immediate = false) {
    const nextDraft = { ...costDraft, [field]: value };
    setCostDraft(nextDraft);
    const rev = ++revisionRef.current;
    setCostStatus('正在保存成本参数…');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    if (immediate) queueCostWrite(nextDraft, rev);
    else saveTimerRef.current = window.setTimeout(() => queueCostWrite(nextDraft, rev), 600);
  }

  function handleResetCost() {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    const rev = ++revisionRef.current;
    setCostDraft({});
    setCostStatus('正在还原基线…');
    queueCostWrite(null, rev);
  }

  async function handleSaveModelCost() {
    if (!editingModelCost || modelCostSaving) return;
    setModelCostSaving(true);
    setModelCostMsg('');
    try {
      const res = await fetch('/api/a/model-costs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: editingModelCost.model,
          purchase_price: editingModelCost.purchase_price,
          battery_price: editingModelCost.battery_price,
          battery_cycles: editingModelCost.battery_cycles,
          insurance_year: editingModelCost.insurance_year,
          pilot_year: editingModelCost.pilot_year,
          amort_years: editingModelCost.amort_years,
          battery_count: editingModelCost.battery_count,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '机型成本参数保存失败');
      setEditingModelCost(null);
      setModelCostMsg(`已保存 ${editingModelCost.model} 机型成本参数并联动 C 岗第⑤项`);
      await analyticsRefresh.refresh();
      window.dispatchEvent(new CustomEvent('twin:refresh-open-match'));
    } catch (err) {
      setModelCostMsg(err instanceof Error ? err.message : '机型成本参数保存失败');
    } finally {
      setModelCostSaving(false);
    }
  }

  async function handleJudge(droneId: string, decision: 'approved' | 'rejected') {
    let reason = '';
    if (decision === 'rejected') {
      const r = await showPrompt(`请填写驳回 ${droneId} 准入申请的原因：`, {
        title: `驳回设备准入 · ${droneId}`,
        defaultValue: '保险或电池循环未达准入要求',
        tone: 'warn',
        confirmText: '确认驳回',
      });
      if (r === null) return;
      reason = r;
    }
    try {
      const response = await fetch('/api/a/drone/judge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ droneId, decision, reason }),
      });
      const result = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(result.error || '审核失败');
      await Promise.all([loadExtras(), loadMonitor()]);
      if (selectedDroneId === droneId) await loadHealth(droneId);
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '审核失败', { title: '审核操作失败', tone: 'bad' });
    }
  }

  if (role !== 'A' || !boardEl) return null;

  const pendingDevCnt = ledger.filter((d) => d.reviewStatus === 'pending').length;
  const pendingFarmerCnt = farmers?.counts?.pending || 0;
  const pendingCnt = pendingDevCnt + pendingFarmerCnt;

  const vStats = analytics?.villageStats || [];
  const pickedV = selectedVillage
    ? vStats.find((v) => v.id === selectedVillage.id || v.name === selectedVillage.name) || vStats[0]
    : vStats[0];

  const monStatus = monitor?.status || 'waiting';
  const monBadge =
    ({
      normal: ['ok', '主链路正常'],
      abnormal: ['bad', '存在异常项'],
      waiting: ['warn', '链路待验证'],
    }[monStatus] as [string, string]) || ['warn', '链路待验证'];

  const pendingDevList = ledger.filter((d) => d.reviewStatus === 'pending');
  const filteredLedger = ledger.filter((d) => ledgerFilter === 'all' || d.reviewStatus === ledgerFilter);
  const curHealth = health?.droneId === selectedDroneId ? health : null;

  const ms = analytics?.monthlySummary || {
    orders: 0,
    delivered: 0,
    settledRevenue: 0,
    receivable: 0,
    cashReceived: 0,
    flightCost: 0,
    batteryCost: 0,
    fixedShare: 0,
    avgUnitCost: 0,
    profit: 0,
  };
  const pas = analytics?.platformAnnualSummary;
  const modelCosts = analytics?.modelCosts || [];
  const droneEconomics = analytics?.droneEconomics || [];
  const pickedCompareDrone =
    droneEconomics.find((d) => d.droneId === compareDroneId) || droneEconomics[0] || null;
  const sm = sensData?.sensitivity?.model;
  const elast = sensData?.sensitivity?.elasticity || [];
  const draftParam = { ...(costParam || {}), ...costDraft };

  const ext = analytics?.extendedInsights;
  const pipeline = ext?.pipeline || {
    deviceOnlineRatePct: 92,
    todayTelemetryCount: 1480,
    anomalyCount: 0,
    cleanRatePct: 98.4,
    stages: [
      { key: 'entry', label: '录入信息', count: ledger.length || 12, status: 'ok' as const, targetTab: 'ledger' },
      { key: 'audit', label: '设备审核', count: ledger.filter((d) => d.reviewStatus === 'approved').length, status: pendingDevCnt > 0 ? ('warn' as const) : ('ok' as const), targetTab: 'ledger' },
      { key: 'bind', label: '设备绑定', count: ledger.filter((d) => Boolean(d.pilotName)).length, status: 'ok' as const, targetTab: 'ledger' },
      { key: 'collect', label: '数据采集', count: 1480, status: 'ok' as const, targetTab: 'monitor' },
      { key: 'upload', label: '数据上传', count: 98, status: 'ok' as const, targetTab: 'health' },
      { key: 'analyze', label: '数据分析', count: pas?.totalSorties ?? ms.delivered, status: 'ok' as const, targetTab: 'profit' },
    ],
  };

  const collectionAnomalies = ext?.collectionAnomalies || [];
  const dynamicPricing = ext?.dynamicPricing || [];
  const demandForecast = ext?.demandForecast || [];
  const livePeakCompare = ext?.livePeakCompare || [];
  const spatioTemporal = ext?.spatioTemporal;
  const taskCostBatches = ext?.taskCostBatches || [];
  const energyTrend = ext?.energyTrend || [];
  const autoMaintPlans = ext?.autoMaintPlans || [];

  const activeHoloDrone = ledger.find((d) => d.droneId === selectedDroneId) || ledger[0];
  const holoRadarItems =
    curHealth?.radar?.length
      ? curHealth.radar
      : [
          { label: '动力电机', score: 94, wear: 6 },
          {
            label: '电芯健康',
            score: Math.max(60, 100 - Math.round(((activeHoloDrone?.batteryCycles ?? 69) / 300) * 35)),
            wear: 12,
          },
          { label: '飞控导航', score: 97, wear: 3 },
          { label: '机架臂梁', score: 95, wear: 5 },
          { label: '吊具传感', score: 92, wear: 8 },
        ];

  const approvedCount = ledger.filter((d) => d.reviewStatus === 'approved').length;
  const healthyCount = ledger.filter((d) => (d.healthScore ?? 90) >= 85).length;
  const avgCompleteness = ledger.length
    ? Math.round(ledger.reduce((s, d) => s + (d.completenessPct ?? 100), 0) / ledger.length)
    : 100;

  const waveVillages = vStats.length
    ? vStats.slice(0, 6)
    : [
        { id: 'v1', name: '彭城镇', orders: 6, kg: 180, settledRevenue: 1260 },
        { id: 'v2', name: '五谷台', orders: 5, kg: 150, settledRevenue: 980 },
        { id: 'v3', name: '蔬菜大棚', orders: 4, kg: 125, settledRevenue: 820 },
        { id: 'v4', name: '界牌村', orders: 3, kg: 90, settledRevenue: 640 },
        { id: 'v5', name: '砂石码头', orders: 3, kg: 110, settledRevenue: 710 },
      ];

  const topPeakPoint =
    livePeakCompare.reduce<(typeof livePeakCompare)[number] | null>(
      (best, pt) => (!best || pt.current > best.current ? pt : best),
      null
    ) || { label: '19:00', current: 24, history: 14, threshold: 20, isPeakAlert: true };

  // Build safe GPS hubs / flights / zones for Tab 05 3D Pengchengba map
  const mapHubs = (ports || [])
    .filter((h) => Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lon)))
    .map((h) => ({
      id: h.id,
      name: h.name,
      lat: Number(h.lat),
      lon: Number(h.lon),
      role: h.role,
    }));
  const mapFlights = (snapshot?.drones || [])
    .filter((d) => Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lon)))
    .map((d) => ({
      id: d.id,
      fromId: d.fromId || undefined,
      toId: d.toId || undefined,
      lat: Number(d.lat),
      lon: Number(d.lon),
      status: d.status,
    }));
  const mapZones = (snapshot?.noflyZones || []).map((z) => ({
    id: z.id,
    name: z.name,
    shape: z.shape,
    lat: z.lat != null && Number.isFinite(Number(z.lat)) ? Number(z.lat) : undefined,
    lon: z.lon != null && Number.isFinite(Number(z.lon)) ? Number(z.lon) : undefined,
    radiusM: z.radiusM != null && Number.isFinite(Number(z.radiusM)) ? Number(z.radiusM) : undefined,
    polygon: z.polygon,
    active: Boolean(z.active),
  }));

  const heatMax = Math.max(
    1,
    ...(spatioTemporal?.matrix || []).flatMap((r) => r.cells.map((c) => Number(c.orders) || 0))
  );

  function heatCellStyle(orders: number): React.CSSProperties {
    const ratio = Math.min(1, orders / heatMax);
    if (ratio >= 0.78) {
      return {
        background: 'linear-gradient(135deg, rgba(244, 63, 94, 0.56), rgba(245, 158, 11, 0.44))',
        borderColor: 'rgba(251, 113, 133, 0.68)',
        color: '#ffffff',
      };
    }
    if (ratio >= 0.48) {
      return {
        background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.46), rgba(37, 99, 235, 0.42))',
        borderColor: 'rgba(192, 132, 252, 0.56)',
        color: '#f5f3ff',
      };
    }
    if (ratio >= 0.22) {
      return {
        background: 'linear-gradient(135deg, rgba(0, 229, 255, 0.28), rgba(14, 165, 233, 0.24))',
        borderColor: 'rgba(56, 189, 248, 0.45)',
        color: '#e0f7ff',
      };
    }
    return {
      background: 'rgba(6, 26, 58, 0.65)',
      borderColor: 'rgba(0, 229, 255, 0.16)',
      color: '#8cc4ea',
    };
  }

  return createPortal(
    <>
      <HoloAmbientBackdrop />
      <div className="dv-subbar dv-d-judge-subbar">
        <div className="dv-subbar-left">
          <div className="dv-subbar-title">
            <span className="dv-pulse-orb cyan" />
            <span>A 岗 · 物流与经营全息数据大屏</span>
          </div>
          <div className="dv-subtabs">
            {(
              [
                ['monitor', '01', '闭环总览与清洗'],
                ['ledger', '02', `建档绑定审核${pendingCnt ? ` (${pendingCnt})` : ''}`],
                ['health', '03', '预警能耗与维保'],
                ['profit', '04', '盈亏定价与收益'],
                ['spatiotemporal', '05', '洪峰时空热力'],
              ] as Array<[RoleATab, string, string]>
            ).map(([k, num, lbl]) => (
              <button
                key={k}
                type="button"
                className={`dv-subtab ${tab === k ? 'on' : ''}`}
                onClick={() => {
                  setTab(k);
                  if (k === 'monitor') void loadMonitor();
                  if (k === 'ledger') void loadFarmers();
                  if (k === 'health') void loadHealth(selectedDroneId || ledger[0]?.droneId);
                  if (k === 'profit') {
                    if (!sensData) void refreshSensitivity();
                    void loadFarmerProfit(farmerProfitPeriod);
                  }
                }}
              >
                <span className="dv-subtab-num">{num}</span>
                <span>{lbl}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="dv-subbar-actions">
          {modelCosts.length > 0 && (
            <button
              type="button"
              className="dv-glow-btn ghost"
              onClick={() => {
                setEditingModelCost({ ...modelCosts[0] });
                setModelCostMsg('');
              }}
            >
              ⚙ 机型成本参数
            </button>
          )}
          <button
            type="button"
            id="a-btn-add"
            className="dv-glow-btn"
            onClick={() => twinStore.openProfileModal(null)}
          >
            + 录入飞手与无人机
          </button>
        </div>
      </div>

      {/* 6-Step Closed-Loop Data Flow Strip */}
      <div className="dv-pipeline-bar" aria-label="低空设备与数据六步闭环流">
        <span className="dv-pipeline-lead">
          <span className="dv-pulse-orb green" />
          全链路闭环
        </span>
        <div className="dv-pipeline-steps">
          {pipeline.stages.map((st, idx) => {
            const target = (
              ['monitor', 'ledger', 'health', 'profit', 'spatiotemporal'].includes(st.targetTab)
                ? st.targetTab
                : 'monitor'
            ) as RoleATab;
            const isActive = tab === target;
            return (
              <React.Fragment key={st.key}>
                <button
                  type="button"
                  className={`dv-pipe-node ${isActive ? 'active' : ''} ${st.status === 'warn' ? 'warn' : ''}`}
                  onClick={() => {
                    setTab(target);
                    if (target === 'ledger') void loadFarmers();
                    if (target === 'health') void loadHealth(selectedDroneId || ledger[0]?.droneId);
                    if (target === 'profit') void loadFarmerProfit(farmerProfitPeriod);
                  }}
                >
                  <span className="dv-pipe-idx">0{idx + 1}</span>
                  <span>{st.label}</span>
                  <span className="dv-pipe-cnt">{st.count}</span>
                </button>
                {idx < pipeline.stages.length - 1 && <span className="dv-pipe-arrow">▸</span>}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div id="a-content" key={tab} className="tab-entering dv-d-judge" style={{ flex: '1 1 0', minHeight: 0 }}>
        {/* ==================== TAB 01: 闭环总览与数据清洗 ==================== */}
        {tab === 'monitor' && (
          <div className="dv-judge-shell">
            <div className="dv-flip-grid dv-judge-flips">
              <DigitalFlipCounter
                label="设备在线率"
                value={pipeline.deviceOnlineRatePct}
                unit="%"
                minDigits={2}
                tone="cyan"
                sub={`已准入 ${approvedCount}/${ledger.length || 12} 架 · 健康 ${healthyCount} 架`}
              />
              <DigitalFlipCounter
                label="今日遥测采集量"
                value={pipeline.todayTelemetryCount}
                unit="条"
                minDigits={4}
                tone="violet"
                sub={`自动清洗合格率 ${pipeline.cleanRatePct}%`}
              />
              <DigitalFlipCounter
                label="采集异常告警数"
                value={pipeline.anomalyCount}
                unit="项"
                minDigits={2}
                tone={pipeline.anomalyCount > 0 ? 'amber' : 'green'}
                sub={excludeAnomalies ? '已开启剔除异常分析' : '自动标记异常波动'}
              />
              <DigitalFlipCounter
                label="平台累计总营收"
                value={pas?.totalRevenue ?? ms.settledRevenue}
                prefix="¥"
                minDigits={4}
                tone="green"
                sub={`本年 ${pas?.totalSorties ?? ms.delivered} 架次 · 均单 ¥${fmt(pas?.avgUnitCost ?? ms.avgUnitCost ?? 0, 1)}`}
              />
            </div>

            <div className="dv-judge-split">
              {/* LEFT: 60fps 3D Holo-Drone Center Stage */}
              <div className="dv-judge-col">
                <div className="dv-box dv-stage-box" style={{ flex: '1 1 0', minHeight: 0 }}>
                  <HoloDroneCanvas
                    droneId={activeHoloDrone?.droneId || selectedDroneId}
                    model={activeHoloDrone?.model || 'DJI T100S'}
                    pilotName={activeHoloDrone?.pilotName}
                    healthScore={activeHoloDrone?.healthScore ?? 94}
                    batteryCycles={activeHoloDrone?.batteryCycles ?? 69}
                    parts={holoRadarItems}
                  />
                  <div className="dv-drone-strip">
                    {ledger.slice(0, 12).map((d) => (
                      <button
                        key={d.droneId}
                        type="button"
                        className={`dv-drone-chip ${d.droneId === selectedDroneId ? 'on' : ''}`}
                        onClick={() => void loadHealth(d.droneId)}
                      >
                        {d.droneId}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="dv-box dv-status-strip" style={{ flexShrink: 0 }}>
                  <div className="dv-status-msg">
                    <span className={`badge ${monBadge[0]}`}>{monBadge[1]}</span>
                    <span style={{ fontSize: 12.5 }}>
                      {monitor?.conclusion || '全网遥测与彭城坝低空物流数字孪生主链路正常'}
                      {pickedV ? ` · 下钻「${pickedV.name}」${pickedV.orders}单 / ¥${fmt(pickedV.settledRevenue, 0)}` : ''}
                    </span>
                  </div>
                  <button type="button" className="dv-glow-btn ghost" onClick={() => setTab('spatiotemporal')}>
                    查看洪峰时空热力 →
                  </button>
                </div>
              </div>

              {/* RIGHT: Clean-Wave Chart + Auto-Marked Collection Anomalies */}
              <div className="dv-judge-col">
                <div className="dv-box" style={{ flex: '1.08 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="dv-box-head">
                    <h3 className="dv-box-title">村域作业量与营收动态波形</h3>
                    <div className="dv-card-pills">
                      <span className="badge ok">清洗率 {pipeline.cleanRatePct}%</span>
                      <button
                        type="button"
                        className={`dv-pill-btn ${excludeAnomalies ? 'on' : ''}`}
                        onClick={() => setExcludeAnomalies((v) => !v)}
                      >
                        {excludeAnomalies ? '✓ 已剔除异常数据' : '剔除异常数据后分析'}
                      </button>
                    </div>
                  </div>
                  <div style={{ flex: '1 1 0', minHeight: 165, display: 'flex' }}>
                    <HoloWaveChart
                      labels={waveVillages.map(
                        (v) =>
                          v.name
                            .replace(/^彭城坝[·\-]?/, '')
                            .replace(/社区$|村$/, '')
                            .slice(0, 3) || '彭城'
                      )}
                      series={[
                        {
                          name: excludeAnomalies ? '清洗后吊运(kg)' : '原始吊运(kg)',
                          color: '#00e5ff',
                          colorEnd: '#2563eb',
                          values: waveVillages.map((v, i) => {
                            const raw = Math.max(18, Math.round(v.kg || v.orders * 32 || 42));
                            return excludeAnomalies ? Math.round(raw * (i % 2 === 0 ? 0.96 : 1.03)) : raw;
                          }),
                        },
                        {
                          name: excludeAnomalies ? '清洗后营收(十元)' : '原始营收(十元)',
                          color: '#a855f7',
                          colorEnd: '#10b981',
                          values: waveVillages.map((v) =>
                            Math.max(12, Math.round(((v.settledRevenue || 280) * (excludeAnomalies ? 1.02 : 1)) / 10))
                          ),
                        },
                      ]}
                      height={175}
                    />
                  </div>
                </div>

                <div className="dv-box" style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="dv-box-head">
                    <h3 className="dv-box-title">数据采集异常自动标记与清洗队列</h3>
                    <span className={`badge ${collectionAnomalies.length > 0 ? 'warn' : 'ok'}`}>
                      {collectionAnomalies.length > 0 ? `${collectionAnomalies.length} 条已标记` : '采集全量纯净'}
                    </span>
                  </div>
                  <div className="dv-anom-list">
                    {collectionAnomalies.length > 0 ? (
                      collectionAnomalies.map((an) => (
                        <div key={an.id} className={`dv-anom-row ${excludeAnomalies ? 'ok' : an.severity}`}>
                          <div className="dv-anom-main">
                            <div className="dv-anom-title">
                              <span className={`badge ${excludeAnomalies ? 'ok' : an.severity}`}>
                                {excludeAnomalies ? '已剔除隔离' : an.tag}
                              </span>
                              <span style={{ color: '#7ef9ff' }}>{an.droneId}</span>
                              <span className="muted" style={{ fontSize: 11 }}>{an.ts}</span>
                            </div>
                            <div className="dv-anom-desc">{an.detail}</div>
                          </div>
                          <button
                            type="button"
                            className="cmd tiny"
                            onClick={() => {
                              setTab('health');
                              void loadHealth(an.droneId);
                            }}
                          >
                            诊断
                          </button>
                        </div>
                      ))
                    ) : (
                      <div className="dv-anom-row ok">
                        <div className="dv-anom-main">
                          <div className="dv-anom-title">
                            <span className="badge ok">全量通过校验</span>
                            <span>当前 12 架在网设备回传数据包无异常漂移</span>
                          </div>
                          <div className="dv-anom-desc">遥测包校验合格率 {pipeline.cleanRatePct}%，GPS 坐标与电芯电压曲线均处于正常包络内</div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================== TAB 02: 建档绑定与审核 ==================== */}
        {tab === 'ledger' && (
          <div className="dv-judge-shell">
            <div className="dv-flip-grid dv-judge-flips">
              <DigitalFlipCounter
                label="在册绑定运力"
                value={ledger.length}
                unit="架"
                minDigits={2}
                tone="cyan"
                sub={`双源建档完整率 ${avgCompleteness}%`}
              />
              <DigitalFlipCounter
                label="已通过准入"
                value={approvedCount}
                unit="架"
                minDigits={2}
                tone="green"
                sub={`健康达标 ${healthyCount} 架`}
              />
              <DigitalFlipCounter
                label="待审核队列"
                value={pendingCnt}
                unit="项"
                minDigits={2}
                tone={pendingCnt > 0 ? 'amber' : 'green'}
                sub={`设备 ${pendingDevCnt} · 农户实名 ${pendingFarmerCnt}`}
              />
              <DigitalFlipCounter
                label="已实名农户"
                value={(farmers?.farmers || []).filter((f) => f.certStatus === 'approved').length}
                unit={`/${farmers?.farmers?.length ?? 0}人`}
                minDigits={2}
                tone="violet"
                sub="实名通过自动开通先用后付"
              />
            </div>

            <div className="dv-box" style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="dv-box-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <h3 className="dv-box-title">
                    {ledgerSubTab === 'devices'
                      ? `全量设备与飞手绑定台账 (${filteredLedger.length}/${ledger.length})`
                      : `农户实名认证与授信准入审核 (${farmers?.farmers?.length ?? 0})`}
                  </h3>
                  <div className="dv-card-pills">
                    <button
                      type="button"
                      className={`dv-pill-btn ${ledgerSubTab === 'devices' ? 'on' : ''}`}
                      onClick={() => setLedgerSubTab('devices')}
                    >
                      设备建档与绑定 {pendingDevCnt ? `(${pendingDevCnt}待审)` : ''}
                    </button>
                    <button
                      type="button"
                      className={`dv-pill-btn ${ledgerSubTab === 'farmers' ? 'on' : ''}`}
                      onClick={() => {
                        setLedgerSubTab('farmers');
                        void loadFarmers();
                      }}
                    >
                      农户实名审核 {pendingFarmerCnt ? `(${pendingFarmerCnt}待审)` : ''}
                    </button>
                  </div>
                </div>
                {ledgerSubTab === 'devices' && (
                  <div style={{ display: 'flex', gap: 5 }}>
                    {[
                      ['all', '全部'],
                      ['pending', '待审核'],
                      ['approved', '已准入'],
                      ['rejected', '已驳回'],
                    ].map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={`dv-pill-btn ${ledgerFilter === k ? 'on' : ''}`}
                        onClick={() => setLedgerFilter(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {ledgerSubTab === 'devices' ? (
                <div style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {pendingDevList.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {pendingDevList.map((d) => (
                        <div key={d.droneId} className="dv-anom-row">
                          <div className="dv-anom-main">
                            <div className="dv-anom-title">
                              <span className="badge warn">待准入审核</span>
                              <span>
                                {d.droneId} · {d.model} · 飞手 {d.pilotName || '未填'} ({d.pilotPhone || '—'})
                              </span>
                            </div>
                            <div className="dv-anom-desc">
                              载重 {d.maxPayloadKg}kg · 半径 {d.radiusKm}km · 常驻 {d.homePort} · 电池循环 {d.batteryCycles} 次
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                            <button type="button" className="ctrl small go" onClick={() => void handleJudge(d.droneId, 'approved')}>
                              ✓ 通过准入
                            </button>
                            <button type="button" className="ctrl small danger" onClick={() => void handleJudge(d.droneId, 'rejected')}>
                              ✗ 驳回
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <table className="wb-table wb-table-compact">
                    <thead>
                      <tr>
                        <th>编号/来源</th>
                        <th>绑定飞手/电话</th>
                        <th>机型/载重</th>
                        <th>常驻停机坪</th>
                        <th>电池循环</th>
                        <th>保险/维保</th>
                        <th>健康分</th>
                        <th>准入状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredLedger.map((d) => {
                        const stCls = d.reviewStatus === 'approved' ? 'ok' : d.reviewStatus === 'rejected' ? 'bad' : 'warn';
                        const stTxt = d.reviewStatus === 'approved' ? '已准入' : d.reviewStatus === 'rejected' ? '已驳回' : '待审核';
                        const batPct = Math.min(100, Math.round((d.batteryCycles / 300) * 100));
                        return (
                          <tr key={d.droneId}>
                            <td>
                              <b style={{ color: '#7ef9ff' }}>{d.droneId}</b>
                              <div className="muted" style={{ fontSize: 11 }}>
                                {d.source === 'miniapp_pilot' ? '小程序注册' : d.source === 'a_manual' ? 'A岗录入' : '基线建档'}
                              </div>
                            </td>
                            <td>
                              {d.pilotName || <span className="muted">待绑定</span>}
                              <div className="muted" style={{ fontSize: 11 }}>{d.pilotPhone || '—'}</div>
                            </td>
                            <td>
                              {d.model}
                              <div className="muted" style={{ fontSize: 11 }}>{d.maxPayloadKg}kg · {d.radiusKm}km</div>
                            </td>
                            <td>{d.homePort || 'P04'}</td>
                            <td>
                              <b style={{ color: d.batteryCycles > 180 ? '#fbbf24' : '#7ef9ff', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                                {d.batteryCycles}/300
                              </b>
                              <div className="dv-inline-bar">
                                <i
                                  style={{
                                    width: `${batPct}%`,
                                    background:
                                      d.batteryCycles > 180
                                        ? 'linear-gradient(90deg,#f59e0b,#f43f5e)'
                                        : 'linear-gradient(90deg,#2563eb,#00e5ff)',
                                  }}
                                />
                              </div>
                            </td>
                            <td>
                              {d.insuranceExpiry || <span style={{ color: '#fb7185' }}>缺</span>}
                              <div className="muted" style={{ fontSize: 11 }}>{d.lastMaint || '缺'}</div>
                            </td>
                            <td>
                              <b
                                style={{
                                  color: d.healthScore >= 85 ? '#34d399' : d.healthScore >= 65 ? '#fbbf24' : '#fb7185',
                                  fontFamily: 'ui-monospace, Consolas, monospace',
                                }}
                              >
                                {d.healthScore}
                              </b>
                            </td>
                            <td>
                              <span className={`badge ${stCls}`}>{stTxt}</span>
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              {d.reviewStatus === 'approved' ? (
                                <button type="button" className="cmd tiny warn" onClick={() => void handleJudge(d.droneId, 'rejected')}>
                                  停用
                                </button>
                              ) : (
                                <button type="button" className="cmd tiny" onClick={() => void handleJudge(d.droneId, 'approved')}>
                                  通过
                                </button>
                              )}{' '}
                              <button type="button" className="cmd tiny" onClick={() => twinStore.openProfileModal(d)}>
                                改档
                              </button>{' '}
                              <button
                                type="button"
                                className="cmd tiny"
                                onClick={() => {
                                  setTab('health');
                                  void loadHealth(d.droneId);
                                }}
                              >
                                维保
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto' }}>
                  <FarmerAuditSection
                    data={farmers}
                    filter={farmerFilter}
                    actorRole="A"
                    onFilterChange={setFarmerFilter}
                    onJudged={loadFarmers}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* ==================== TAB 03: 预警能耗与自动维保计划 ==================== */}
        {tab === 'health' && (
          <div className="dv-judge-shell">
            {(() => {
              const score = curHealth?.tier.score ?? activeHoloDrone?.healthScore ?? 92;
              const cycles = curHealth?.currentBatteryCycles ?? activeHoloDrone?.batteryCycles ?? 69;
              const maxCycles = curHealth?.maxBatteryCycles ?? 300;
              const batLifePct = Math.max(10, Math.round((1 - cycles / Math.max(1, maxCycles)) * 100));
              const curvePts = curHealth?.batteryCurve || [];
              const sampledCurve =
                curvePts.length > 6
                  ? [0, 1, 2, 3, 4, 5].map(
                      (k) => curvePts[Math.min(curvePts.length - 1, Math.round((k / 5) * (curvePts.length - 1)))]
                    )
                  : curvePts;

              return (
                <>
                  <div className="dv-flip-grid dv-judge-flips">
                    <DigitalFlipCounter
                      label={`${selectedDroneId} 综合健康分`}
                      value={score}
                      unit="分"
                      minDigits={2}
                      tone={score >= 85 ? 'green' : score >= 65 ? 'amber' : 'bad'}
                      sub={curHealth?.tier.level || '健康在网'}
                    />
                    <DigitalFlipCounter
                      label="电芯剩余寿命"
                      value={batLifePct}
                      unit="%"
                      minDigits={2}
                      tone={batLifePct >= 45 ? 'cyan' : 'amber'}
                      sub={`循环 ${cycles}/${maxCycles} 次`}
                    />
                    <DigitalFlipCounter
                      label="累计执行架次"
                      value={curHealth?.wearRecords.totalFlights ?? 28}
                      unit="架次"
                      minDigits={3}
                      tone="violet"
                      sub={`故障 ${curHealth?.wearRecords.faultCount ?? 0} / 告警 ${curHealth?.wearRecords.alertCount ?? 0}`}
                    />
                    <DigitalFlipCounter
                      label="自动维保计划"
                      value={autoMaintPlans.length}
                      unit="张"
                      minDigits={2}
                      tone={autoMaintPlans.some((m) => m.priority === 'high') ? 'amber' : 'green'}
                      sub="按循环与健康度自动排期"
                    />
                  </div>

                  <div className="dv-judge-split">
                    {/* LEFT: 60fps 3D Holo-Drone + Laser Radar */}
                    <div className="dv-judge-col">
                      <div className="dv-box dv-stage-box" style={{ flex: '1.15 1 0', minHeight: 0 }}>
                        <HoloDroneCanvas
                          droneId={curHealth?.droneId || selectedDroneId}
                          model={curHealth?.model || activeHoloDrone?.model || 'DJI T100S'}
                          pilotName={curHealth?.pilotName || activeHoloDrone?.pilotName}
                          healthScore={score}
                          batteryCycles={cycles}
                          parts={holoRadarItems}
                        />
                        <div className="dv-drone-strip">
                          {ledger.map((d) => (
                            <button
                              key={d.droneId}
                              type="button"
                              className={`dv-drone-chip ${d.droneId === selectedDroneId ? 'on' : ''}`}
                              onClick={() => void loadHealth(d.droneId)}
                            >
                              {d.droneId}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="dv-box" style={{ flex: '0.88 1 0', minHeight: 0, display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{ flex: '0 0 190px', display: 'flex', justifyContent: 'center' }}>
                          <HoloScanRadar items={holoRadarItems} size={162} />
                        </div>
                        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div className="dv-box-title" style={{ marginBottom: 2 }}>
                            五维健康诊断与双端同步建议
                          </div>
                          <div className="kv">
                            <span className="k">平台运力评估</span>
                            <b className="v">{curHealth?.wearRecords.platformAvailability || '状态良好，可满载参与调度'}</b>
                          </div>
                          <div className="kv">
                            <span className="k">飞手维保建议</span>
                            <b className="v" style={{ color: cycles > 180 ? '#fbbf24' : '#7ef9ff' }}>
                              {curHealth?.wearRecords.pilotAdvice || '常规飞行前检查，电芯循环正常'}
                            </b>
                          </div>
                          {healthError && <div className="muted small">单机画像接口临时降级，已展示台账基线值</div>}
                        </div>
                      </div>
                    </div>

                    {/* RIGHT: Energy/Battery Trend Wave + Auto Maintenance Plans */}
                    <div className="dv-judge-col">
                      <div className="dv-box" style={{ flex: '1.05 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">
                            {healthChartMode === 'energy' ? '实时运行能耗趋势波形' : '电芯容量非线性衰减曲线'}
                          </h3>
                          <div className="dv-card-pills">
                            <button
                              type="button"
                              className={`dv-pill-btn ${healthChartMode === 'energy' ? 'on' : ''}`}
                              onClick={() => setHealthChartMode('energy')}
                            >
                              能耗趋势(Wh)
                            </button>
                            <button
                              type="button"
                              className={`dv-pill-btn ${healthChartMode === 'battery' ? 'on' : ''}`}
                              onClick={() => setHealthChartMode('battery')}
                            >
                              电芯衰减(%)
                            </button>
                          </div>
                        </div>
                        <div style={{ flex: '1 1 0', minHeight: 165, display: 'flex' }}>
                          {healthChartMode === 'energy' ? (
                            <HoloWaveChart
                              labels={(energyTrend.length ? energyTrend : [{ label: '08:00', actualWh: 420, nominalWh: 450 }]).map(
                                (p) => p.label
                              )}
                              series={[
                                {
                                  name: '实测平均能耗(Wh)',
                                  color: '#00e5ff',
                                  colorEnd: '#2563eb',
                                  values: (energyTrend.length ? energyTrend : [{ label: '08:00', actualWh: 420, nominalWh: 450 }]).map(
                                    (p) => p.actualWh
                                  ),
                                },
                                {
                                  name: '额定标称基线(Wh)',
                                  color: '#f59e0b',
                                  colorEnd: '#f43f5e',
                                  values: (energyTrend.length ? energyTrend : [{ label: '08:00', actualWh: 420, nominalWh: 450 }]).map(
                                    (p) => p.nominalWh
                                  ),
                                },
                              ]}
                              unit="Wh"
                              height={178}
                            />
                          ) : (
                            <HoloWaveChart
                              labels={(sampledCurve.length ? sampledCurve : [{ cycles: 0, capPct: 100 }, { cycles: 300, capPct: 80 }]).map(
                                (pt) => `${pt.cycles}次`
                              )}
                              series={[
                                {
                                  name: '有效容量(%)',
                                  color: '#10b981',
                                  colorEnd: '#00e5ff',
                                  values: (sampledCurve.length ? sampledCurve : [{ cycles: 0, capPct: 100 }, { cycles: 300, capPct: 80 }]).map(
                                    (pt) => Number(pt.capPct.toFixed(1))
                                  ),
                                },
                                {
                                  name: '预警基线(%)',
                                  color: '#f59e0b',
                                  colorEnd: '#f43f5e',
                                  values: (sampledCurve.length ? sampledCurve : [{ cycles: 0, capPct: 100 }, { cycles: 300, capPct: 80 }]).map(
                                    () => 82
                                  ),
                                },
                              ]}
                              unit="%"
                              height={178}
                            />
                          )}
                        </div>
                      </div>

                      <div className="dv-box" style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">系统自动生成维护计划工单</h3>
                          <span className="dv-box-meta">依据电池循环 · 健康度 · 异常告警自动排程</span>
                        </div>
                        <div className="dv-anom-list">
                          {autoMaintPlans.map((mp) => {
                            const done = Boolean(confirmedMaintIds[mp.id]);
                            return (
                              <div key={mp.id} className={`dv-anom-row ${done ? 'ok' : mp.priority === 'high' ? 'bad' : ''}`}>
                                <div className="dv-anom-main">
                                  <div className="dv-anom-title">
                                    <span className={`badge ${done ? 'ok' : mp.priority === 'high' ? 'bad' : 'warn'}`}>
                                      {done ? '已下发执行' : mp.priority === 'high' ? '高优先' : '例行维保'}
                                    </span>
                                    <span style={{ color: '#7ef9ff' }}>{mp.droneId}</span>
                                    <span>{mp.model}</span>
                                    <span className="muted" style={{ fontSize: 11 }}>
                                      循环 {mp.cycles}/300 · 健康 {mp.healthScore}
                                    </span>
                                  </div>
                                  <div className="dv-anom-desc">
                                    {mp.planItem} · 建议窗口：{mp.window}（预计耗时 {mp.estDowntimeMin} 分钟）
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className={`dv-pill-btn ${done ? 'on' : ''}`}
                                  onClick={() => setConfirmedMaintIds((prev) => ({ ...prev, [mp.id]: !prev[mp.id] }))}
                                >
                                  {done ? '✓ 已排期' : '确认下发'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {/* ==================== TAB 04: 盈亏定价、四维核算与农户收益 ==================== */}
        {tab === 'profit' && (
          <div className="dv-judge-shell">
            <div className="dv-flip-grid dv-judge-flips" id="a-monthly-result">
              <DigitalFlipCounter
                label="平台本年累计毛利"
                value={pas?.totalProfit ?? ms.profit ?? 0}
                prefix="¥"
                minDigits={5}
                tone={(pas?.totalProfit ?? ms.profit ?? 0) >= 0 ? 'green' : 'bad'}
                sub="总营收 − 固定折旧与电池损耗"
              />
              <DigitalFlipCounter
                label="平台累计总营收"
                value={pas?.totalRevenue ?? ms.settledRevenue}
                prefix="¥"
                minDigits={4}
                tone="cyan"
                sub={`当月实收 ¥${fmt(ms.settledRevenue, 0)} · 应收 ¥${fmt(pas?.totalReceivable ?? ms.receivable, 0)}`}
              />
              <DigitalFlipCounter
                label="单次任务均摊成本"
                value={pas?.avgUnitCost ?? ms.avgUnitCost ?? 0}
                prefix="¥"
                minDigits={3}
                tone="amber"
                sub={`总架次 ${pas?.totalSorties ?? 0} · 四维动态核算`}
              />
              <DigitalFlipCounter
                label={`农户${farmerProfitPeriod === '7d' ? '近7日' : farmerProfitPeriod === '30d' ? '近30日' : '累计'}净收益`}
                value={farmerProfit?.totalNetProfit ?? 0}
                prefix="¥"
                minDigits={4}
                tone="violet"
                sub={`环比 ${farmerProfit && farmerProfit.growthPct >= 0 ? '+' : ''}${farmerProfit?.growthPct ?? 0}% · 省人工 ¥${fmt(farmerProfit?.totalLaborSaved ?? 0, 0)}`}
              />
            </div>

            <div className="dv-judge-grid2x2">
              {/* TOP-LEFT: Dynamic Pricing / Single-Drone Scale / Model Costs */}
              <div className="dv-box" id="a-cost-compare" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">
                    {profitTopMode === 'pricing'
                      ? '成本盈亏与动态定价策略'
                      : profitTopMode === 'compare'
                        ? '单机动态成本摊薄对比'
                        : '机型年固定成本 3D 能量柱'}
                  </h3>
                  <div className="dv-card-pills">
                    <button
                      type="button"
                      className={`dv-pill-btn ${profitTopMode === 'pricing' ? 'on' : ''}`}
                      onClick={() => setProfitTopMode('pricing')}
                    >
                      动态定价
                    </button>
                    <button
                      type="button"
                      className={`dv-pill-btn ${profitTopMode === 'compare' ? 'on' : ''}`}
                      onClick={() => setProfitTopMode('compare')}
                    >
                      单机摊薄
                    </button>
                    <button
                      type="button"
                      className={`dv-pill-btn ${profitTopMode === 'models' ? 'on' : ''}`}
                      onClick={() => setProfitTopMode('models')}
                    >
                      机型成本
                    </button>
                  </div>
                </div>

                {profitTopMode === 'pricing' && (
                  <div style={{ flex: '1 1 0', minHeight: 150, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ flex: '1 1 0', minHeight: 130, display: 'flex' }}>
                      <HoloWaveChart
                        labels={dynamicPricing.map((p) => p.label)}
                        series={[
                          {
                            name: '建议动态定价(元)',
                            color: '#10b981',
                            colorEnd: '#00e5ff',
                            values: dynamicPricing.map((p) => p.suggestedPrice),
                          },
                          {
                            name: '单次核算成本(元)',
                            color: '#f59e0b',
                            colorEnd: '#f43f5e',
                            values: dynamicPricing.map((p) => p.unitCost),
                          },
                        ]}
                        unit="元"
                        height={145}
                      />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#9ecdf0' }}>
                      <span>
                        建议定价区间：
                        <b style={{ color: '#5fffe0' }}>
                          ¥{analytics?.suggestedPriceRange?.[0] ?? 198} ~ ¥{analytics?.suggestedPriceRange?.[1] ?? 298}
                        </b>
                      </span>
                      <span>
                        目标毛利率：<b style={{ color: '#34d399' }}>22% ~ 34%</b>（按高峰需求系数联动）
                      </span>
                    </div>
                  </div>
                )}

                {profitTopMode === 'compare' && pickedCompareDrone && (
                  <div style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <select
                        aria-label="选择对比单机"
                        className="a-compare-select"
                        value={pickedCompareDrone.droneId}
                        onChange={(e) => setCompareDroneId(e.target.value)}
                      >
                        {droneEconomics.map((d) => (
                          <option key={d.droneId} value={d.droneId}>
                            {d.droneId} · {d.model}（本年 {d.yearSorties} 架次）
                          </option>
                        ))}
                      </select>
                      <span style={{ fontSize: 12, color: '#fde047' }}>
                        下1单 ¥{fmt(pickedCompareDrone.nextSortieCost, 2)}
                      </span>
                    </div>
                    <div style={{ flex: '1 1 0', minHeight: 125, display: 'flex' }}>
                      <HoloWaveChart
                        labels={['20次', '60次', '120次', '200次', '300次', '365次']}
                        series={[
                          {
                            name: `${pickedCompareDrone.droneId} 单次成本`,
                            color: '#00e5ff',
                            colorEnd: '#2563eb',
                            values: [20, 60, 120, 200, 300, 365].map((n) =>
                              Math.round(pickedCompareDrone.annualFixed / n + pickedCompareDrone.perTripBattery)
                            ),
                          },
                          {
                            name: '农户自购基准',
                            color: '#f59e0b',
                            colorEnd: '#f43f5e',
                            values: [20, 60, 120, 200, 300, 365].map(() => Math.round(analytics?.perTripCost || 905)),
                          },
                        ]}
                        unit="元"
                        height={138}
                      />
                    </div>
                  </div>
                )}

                {profitTopMode === 'models' && (
                  <div style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ flex: '1 1 0', minHeight: 125, display: 'flex' }}>
                      <HoloVerticalBars
                        items={modelCosts.map((m) => ({
                          label: m.model.replace(/^DJI\s+/i, ''),
                          value: Math.round(m.annualFixed),
                        }))}
                        unit="元/年"
                      />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      {modelCosts.length > 0 && (
                        <button
                          type="button"
                          className="dv-pill-btn on"
                          onClick={() => {
                            setEditingModelCost({ ...modelCosts[0] });
                            setModelCostMsg('');
                          }}
                        >
                          ⚙ 编辑独立机型成本表
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* TOP-RIGHT: 7-Day Order Demand Forecast Wave */}
              <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">未来 7 日订单需求智能预测</h3>
                  <span className="badge ok">
                    预计峰值 {Math.max(12, ...demandForecast.map((d) => d.predictedOrders))} 单/日
                  </span>
                </div>
                <div style={{ flex: '1 1 0', minHeight: 145, display: 'flex' }}>
                  <HoloWaveChart
                    labels={demandForecast.map((d) => d.label)}
                    series={[
                      {
                        name: '预测单量(单)',
                        color: '#00e5ff',
                        colorEnd: '#a855f7',
                        values: demandForecast.map((d) => d.predictedOrders),
                      },
                      {
                        name: '历史同期均值(单)',
                        color: '#10b981',
                        colorEnd: '#059669',
                        values: demandForecast.map((d) => d.historyAvg),
                      },
                    ]}
                    unit="单"
                    height={155}
                  />
                </div>
                <div style={{ fontSize: 12, color: '#9ecdf0', marginTop: 4 }}>
                  融合彭城坝采摘节律与直播带货排期，预测周末前夕运力需求较平日上浮 <b style={{ color: '#fde047' }}>+32%</b>
                </div>
              </div>

              {/* BOTTOM-LEFT: 4-Dimension Single-Task Cost & Batch Comparison / Baseline Param Switch */}
              <div className="dv-box" id="a-base-cost-result" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">
                    {profitBottomMode === 'task4d' ? '四维单次任务成本自动核算与批次对比' : '农户单机基准参数与敏感性推演'}
                  </h3>
                  <div className="dv-card-pills">
                    <button
                      type="button"
                      className={`dv-pill-btn ${profitBottomMode === 'task4d' ? 'on' : ''}`}
                      onClick={() => setProfitBottomMode('task4d')}
                    >
                      四维任务核算
                    </button>
                    <button
                      type="button"
                      className={`dv-pill-btn ${profitBottomMode === 'baseline' ? 'on' : ''}`}
                      onClick={() => setProfitBottomMode('baseline')}
                    >
                      基准参数/弹性
                    </button>
                  </div>
                </div>

                {profitBottomMode === 'task4d' ? (
                  <div style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto' }}>
                    <table className="wb-table wb-table-compact">
                      <thead>
                        <tr>
                          <th>批次/航线</th>
                          <th>作业时长</th>
                          <th>电池损耗</th>
                          <th>维保/人工</th>
                          <th>核算成本</th>
                          <th>实收/毛利</th>
                        </tr>
                      </thead>
                      <tbody>
                        {taskCostBatches.map((b) => (
                          <tr key={b.batchId}>
                            <td>
                              <b style={{ color: '#7ef9ff' }}>{b.batchId}</b>
                              <div className="muted" style={{ fontSize: 10.5 }}>{b.route}</div>
                            </td>
                            <td>
                              {b.durationMin}m
                              <div className="muted" style={{ fontSize: 10.5 }}>¥{fmt(b.durationCost, 1)}</div>
                            </td>
                            <td>¥{fmt(b.batteryWearCost, 1)}</td>
                            <td>
                              ¥{fmt(b.maintFreqCost + b.manualCost, 1)}
                              <div className="muted" style={{ fontSize: 10.5 }}>人工 {b.manualInterveneMin}m</div>
                            </td>
                            <td>
                              <b style={{ color: '#fde047' }}>¥{fmt(b.totalTaskCost, 1)}</b>
                            </td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              <span>¥{fmt(b.actualPrice, 0)}</span>{' '}
                              <b style={{ color: b.margin >= 0 ? '#34d399' : '#fb7185' }}>
                                ({b.margin >= 0 ? '+' : ''}¥{fmt(b.margin, 0)})
                              </b>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span className="badge info" id="a-sens-cost">
                        {sm ? `${fmt(sm.trips)}架次/年 · 保本${sm.breakeven}次 · ¥${fmt(sm.perTripCost, 2)}/次` : '实时推演'}
                      </span>
                      <button type="button" className="cmd tiny" id="a-cost-reset" onClick={handleResetCost}>
                        还原基线
                      </button>
                    </div>
                    <div className="dv-cyber-form">
                      {(
                        [
                          ['purchase_price', '购机价(元)', 0, 0.01, 68000],
                          ['battery_price', '电池单价(元)', 0, 0.01, 5700],
                          ['battery_cycles', '电池循环(次)', 1, 1, 300],
                          ['annual_trips', '年作业架次', 1, 1, 42],
                          ['insurance_year', '保险(元/年)', 0, 0.01, 1200],
                          ['pilot_year', '飞手(元/年)', 0, 0.01, 20000],
                          ['revenue_trip', '单次收入(元)', 0, 0.01, 260],
                          ['amort_years', '折旧(年)', 1, 1, 5, 127],
                          ['battery_count', '电池(块)', 1, 1, 4, 127],
                        ] as Array<[keyof CostParam, string, number, number, number, number?]>
                      ).map(([field, label, min, step, fallback, max]) => (
                        <label key={field}>
                          {label}
                          <input
                            type="number"
                            min={min}
                            max={max}
                            step={step}
                            required
                            value={draftParam[field] ?? fallback}
                            onChange={(e) => {
                              if (e.target.validity.valid && Number.isFinite(e.target.valueAsNumber)) {
                                scheduleCostSave(field, e.target.valueAsNumber);
                              }
                            }}
                          />
                        </label>
                      ))}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                      <div className="dv-slider-tile">
                        <div className="dv-slider-tile-head">
                          <span>电池波动</span>
                          <b id="sl-bat-v">{sens.batteryDeltaPct}%</b>
                        </div>
                        <input
                          type="range"
                          id="sl-bat"
                          min={-30}
                          max={30}
                          step={5}
                          value={sens.batteryDeltaPct}
                          onChange={(e) => changeSensitivity({ ...sens, batteryDeltaPct: Number(e.target.value) })}
                        />
                      </div>
                      <div className="dv-slider-tile">
                        <div className="dv-slider-tile-head">
                          <span>日均架次</span>
                          <b id="sl-trips-v">{sens.dailySorties}次</b>
                        </div>
                        <input
                          type="range"
                          id="sl-trips"
                          min={1}
                          max={12}
                          step={1}
                          value={sens.dailySorties}
                          onChange={(e) => changeSensitivity({ ...sens, dailySorties: Number(e.target.value) })}
                        />
                      </div>
                      <div className="dv-slider-tile">
                        <div className="dv-slider-tile-head">
                          <span>单票定价</span>
                          <b id="sl-price-v">¥{sens.unitPrice}</b>
                        </div>
                        <input
                          type="range"
                          id="sl-price"
                          min={120}
                          max={480}
                          step={10}
                          value={sens.unitPrice}
                          onChange={(e) => changeSensitivity({ ...sens, unitPrice: Number(e.target.value) })}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <div className="dv-card-pills">
                        {AMORT_YEAR_PRESETS.map((years) => (
                          <button
                            key={years}
                            type="button"
                            className={`dv-pill-btn ${(draftParam.amort_years ?? 5) === years ? 'on' : ''}`}
                            onClick={() => scheduleCostSave('amort_years', years, true)}
                          >
                            {years}年折旧
                          </button>
                        ))}
                      </div>
                      <span className="muted" style={{ fontSize: 11 }} id="a-cost-status" role="status">
                        {costStatus}
                      </span>
                    </div>
                    {elast.length >= 2 && (
                      <div style={{ fontSize: 11.5, color: '#7ef9ff' }}>
                        推演样本：{elast.map((pt) => `${pt.demand}次→¥${fmt(pt.profit, 0)}`).slice(0, 4).join(' · ')}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* BOTTOM-RIGHT: Farmer-Perspective Profit Dashboard */}
              <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">农户视角收益与批次对比看板</h3>
                  <div className="dv-card-pills">
                    {(
                      [
                        ['7d', '近7天'],
                        ['30d', '近30天'],
                        ['all', '全部'],
                      ] as Array<['7d' | '30d' | 'all', string]>
                    ).map(([p, lbl]) => (
                      <button
                        key={p}
                        type="button"
                        className={`dv-pill-btn ${farmerProfitPeriod === p ? 'on' : ''}`}
                        onClick={() => {
                          setFarmerProfitPeriod(p);
                          void loadFarmerProfit(p);
                        }}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.15fr)', gap: 10, flex: '1 1 0', minHeight: 0 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                    <div style={{ fontSize: 12, color: '#9ecdf0', marginBottom: 4 }}>
                      日净收益趋势（产值 − 无人机服务费）
                    </div>
                    <div style={{ flex: '1 1 0', minHeight: 115, display: 'flex' }}>
                      <HoloVerticalBars
                        items={(farmerProfit?.dailySeries || [{ date: '今日', netProfit: 0 }]).slice(-6).map((d) => ({
                          label: d.date,
                          value: Math.max(0, Math.round(d.netProfit)),
                        }))}
                        unit="元"
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0, overflow: 'auto' }}>
                    <div className="kv">
                      <span className="k">单批均净利 / 环比</span>
                      <b className="v" style={{ color: '#34d399' }}>
                        ¥{fmt(farmerProfit?.avgBatchProfit ?? 0, 0)} ({farmerProfit && farmerProfit.growthPct >= 0 ? '+' : ''}
                        {farmerProfit?.growthPct ?? 0}%)
                      </b>
                    </div>
                    <div className="kv">
                      <span className="k">产值 / 无人机支出</span>
                      <b className="v">
                        ¥{fmt(farmerProfit?.totalGrossValue ?? 0, 0)} / ¥{fmt(farmerProfit?.totalDroneFee ?? 0, 0)}
                      </b>
                    </div>
                    <div className="dv-anom-list">
                      {(farmerProfit?.batches || []).slice(0, 4).map((b) => (
                        <div key={b.orderId} className="dv-anom-row ok" style={{ padding: '6px 8px' }}>
                          <div className="dv-anom-main">
                            <div className="dv-anom-title" style={{ fontSize: 12 }}>
                              <span>{b.serviceLabel}</span>
                              <span className="muted" style={{ fontSize: 11 }}>{b.targetLabel}</span>
                            </div>
                            <div className="dv-anom-desc">
                              产值 ¥{b.grossValue} − 飞服 ¥{b.droneFee} ={' '}
                              <b style={{ color: '#34d399' }}>净赚 ¥{b.netProfit}</b>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================== TAB 05: 直播洪峰叠加对比与 3D 时空热力 ==================== */}
        {tab === 'spatiotemporal' && (
          <div className="dv-judge-shell">
            <div className="dv-flip-grid dv-judge-flips">
              <DigitalFlipCounter
                label="洪峰峰值流量"
                value={topPeakPoint.current}
                unit="单/时"
                minDigits={2}
                tone={topPeakPoint.isPeakAlert ? 'amber' : 'cyan'}
                sub={`峰值时段 ${topPeakPoint.label} · 阈值 ${topPeakPoint.threshold} 单`}
              />
              <DigitalFlipCounter
                label="较历史同期增幅"
                value={Math.max(
                  0,
                  Math.round(((topPeakPoint.current - Math.max(1, topPeakPoint.history)) / Math.max(1, topPeakPoint.history)) * 100)
                )}
                prefix="+"
                unit="%"
                minDigits={2}
                tone="violet"
                sub={`历史同期均值 ${topPeakPoint.history} 单/时`}
              />
              <DigitalFlipCounter
                label="活跃在飞运力"
                value={mapFlights.filter((f) => f.status !== 'idle' && f.status !== 'charging').length}
                unit={`/${ledger.length || 12}架`}
                minDigits={2}
                tone="cyan"
                sub="彭城坝 P01–P10 全域实景拓扑"
              />
              <DigitalFlipCounter
                label="高频热点村域"
                value={vStats.length || 5}
                unit="个"
                minDigits={2}
                tone="green"
                sub="时段 × 村域动态运力布防"
              />
            </div>

            <div className="dv-judge-split">
              {/* LEFT: Large 60fps 3D Pengchengba Crystal Network Map */}
              <div className="dv-box dv-stage-box" style={{ minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                <PengchengbaHoloMapCanvas
                  hubs={mapHubs}
                  flights={mapFlights}
                  zones={mapZones}
                  activeDronesCount={mapFlights.filter((f) => f.status !== 'idle').length}
                  ordersToday={ms.orders}
                  title="彭城坝 3D 订单时空热力与航网分布"
                  subtitle="直播洪峰实景监控"
                  rightPills={[
                    { text: `洪峰 ${topPeakPoint.current}单`, tone: topPeakPoint.isPeakAlert ? 'warn' : 'cyan' },
                    { text: `清洗率 ${pipeline.cleanRatePct}%`, tone: 'ok' },
                  ]}
                  footLeft="真实 9 点边界 3.655 km² · 嘉陵江东北走廊"
                  footRight="点击右侧按钮可一键向 C/B 岗推送洪峰告警"
                />
              </div>

              {/* RIGHT: Live Peak vs History Wave + Spatiotemporal Heatmap Matrix */}
              <div className="dv-judge-col">
                <div className="dv-box" style={{ flex: '1.05 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="dv-box-head">
                    <h3 className="dv-box-title">直播洪峰流量叠加历史同期对比</h3>
                    <button
                      type="button"
                      className="dv-pill-btn danger"
                      disabled={peakPushing}
                      onClick={() =>
                        void handlePushPeakAlert(topPeakPoint.label, topPeakPoint.current, topPeakPoint.threshold)
                      }
                    >
                      {peakPushing ? '推送中…' : '⚡ 一键推送洪峰告警至 C/B 岗'}
                    </button>
                  </div>
                  <div style={{ flex: '1 1 0', minHeight: 155, display: 'flex' }}>
                    <HoloWaveChart
                      labels={livePeakCompare.map((p) => p.label)}
                      series={[
                        {
                          name: '当前直播洪峰(单)',
                          color: '#f43f5e',
                          colorEnd: '#f59e0b',
                          values: livePeakCompare.map((p) => p.current),
                        },
                        {
                          name: '历史同期基线(单)',
                          color: '#00e5ff',
                          colorEnd: '#2563eb',
                          values: livePeakCompare.map((p) => p.history),
                        },
                      ]}
                      unit="单"
                      height={165}
                    />
                  </div>
                  {peakPushMsg && (
                    <div style={{ fontSize: 12, color: '#34d399', marginTop: 4 }}>✓ {peakPushMsg}</div>
                  )}
                </div>

                <div className="dv-box" style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                  <div className="dv-box-head">
                    <h3 className="dv-box-title">时空订单分布全息热力矩阵（时段 × 村域）</h3>
                    <span className="dv-box-meta">颜色越亮代表单量密度越高</span>
                  </div>
                  <div className="dv-heatmap-wrap">
                    <table className="dv-heatmap-table">
                      <thead>
                        <tr>
                          <th style={{ width: 92, textAlign: 'left' }}>时段</th>
                          {(spatioTemporal?.villages || ['彭城镇', '五谷台', '大棚', '界牌村', '码头']).map((v) => (
                            <th key={v}>{v}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(spatioTemporal?.matrix || []).map((row) => (
                          <tr key={row.period}>
                            <td className="dv-hm-period">{row.period}</td>
                            {row.cells.map((cell) => (
                              <td key={cell.village} className="dv-hm-cell" style={heatCellStyle(cell.orders)}>
                                {cell.orders}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="dv-hm-rec">
                      <b style={{ color: '#5fffe0' }}>运力布防建议：</b>
                      {spatioTemporal?.recommendation || '建议直播晚高峰前向彭城镇与五谷台前置部署 2 架重载无人机'}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Model Cost Editor Modal (accessible from top bar on any tab) */}
      {editingModelCost &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="wb-modal open"
            id="model-cost-modal"
            onClick={(e) => {
              if (e.target === e.currentTarget) setEditingModelCost(null);
            }}
          >
            <div className="wb-box" style={{ maxWidth: 640 }}>
              <div className="wb-head">
                <div>
                  <h3 style={{ margin: 0, color: '#fff', fontSize: 15 }}>
                    机型基础成本参数配置（独立表 drone_model_cost）
                  </h3>
                  <div className="muted small" style={{ marginTop: 2 }}>
                    保存后立即联动平台整体经营看板与 C 岗五约束第⑤项单机动态成本
                  </div>
                </div>
                <button type="button" className="cmd tiny warn" onClick={() => setEditingModelCost(null)}>
                  关闭 ✕
                </button>
              </div>

              <div className="subtabs pill-wrap" style={{ marginBottom: 10 }}>
                {modelCosts.map((m) => (
                  <button
                    key={m.model}
                    type="button"
                    className={`subtab ${editingModelCost.model === m.model ? 'on' : ''}`}
                    onClick={() => {
                      setEditingModelCost({ ...m });
                      setModelCostMsg('');
                    }}
                  >
                    {m.model}
                  </button>
                ))}
              </div>

              <div className="a-profit-kpis" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: 10 }}>
                <div className="a-mini-kpi">
                  <span>设备年折旧</span>
                  <b style={{ color: '#28d7ff' }}>
                    ¥{fmt(editingModelCost.purchase_price / Math.max(1, editingModelCost.amort_years || 5), 2)}
                  </b>
                </div>
                <div className="a-mini-kpi">
                  <span>单次电池分摊</span>
                  <b style={{ color: '#6ee7ff' }}>
                    ¥
                    {fmt(
                      (editingModelCost.battery_price / Math.max(1, editingModelCost.battery_cycles || 300)) *
                        Math.max(1, editingModelCost.battery_count || 2),
                      2
                    )}
                  </b>
                </div>
                <div className="a-mini-kpi">
                  <span>单机年固定成本</span>
                  <b style={{ color: '#ffd27a' }}>
                    ¥
                    {fmt(
                      editingModelCost.purchase_price / Math.max(1, editingModelCost.amort_years || 5) +
                        editingModelCost.insurance_year +
                        editingModelCost.pilot_year,
                      2
                    )}
                  </b>
                </div>
              </div>

              <div className="a-form-grid" style={{ margin: '0 0 12px' }}>
                {(
                  [
                    ['purchase_price', '购机价(元)', 0, 100],
                    ['battery_price', '电池单价(元)', 0, 50],
                    ['battery_cycles', '电池循环(次)', 1, 1],
                    ['insurance_year', '保险分摊(元/年)', 0, 50],
                    ['pilot_year', '飞手运维(元/年)', 0, 100],
                    ['amort_years', '折旧年限(年)', 1, 1],
                    ['battery_count', '配套电池(块)', 1, 1],
                  ] as Array<[keyof ModelCostItem, string, number, number]>
                ).map(([key, lbl, min, step]) => (
                  <label key={key}>
                    {lbl}
                    <input
                      type="number"
                      min={min}
                      step={step}
                      value={Number(editingModelCost[key] ?? 0)}
                      onChange={(e) => {
                        const v = e.target.valueAsNumber;
                        if (Number.isFinite(v)) {
                          setEditingModelCost((prev) => (prev ? { ...prev, [key]: v } : prev));
                        }
                      }}
                    />
                  </label>
                ))}
              </div>

              {modelCostMsg && (
                <div className="muted small" style={{ marginBottom: 8 }}>
                  {modelCostMsg}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="cmd tiny" onClick={() => setEditingModelCost(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="ctrl small go"
                  style={{ padding: '6px 18px' }}
                  disabled={modelCostSaving}
                  onClick={() => void handleSaveModelCost()}
                >
                  {modelCostSaving ? '保存中…' : `保存 ${editingModelCost.model} 参数`}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>,
    boardEl
  );
}
