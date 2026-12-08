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
  HoloLiveTicker,
  HoloRankBars,
  HoloRingGauges,
  HoloScanRadar,
  HoloVerticalBars,
  HoloWaveChart,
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

type RoleATab = 'monitor' | 'ledger' | 'health' | 'profit';
const AMORT_YEAR_PRESETS = [3, 4, 5, 6];

export function RoleAView() {
  const role = useTwinSelector((s) => s.role);
  const selectedVillage = useTwinSelector((s) => s.selectedVillage);
  const deliveredCount = useTwinSelector((s) => (s.role === 'A' ? s.snapshot?.orderStats?.delivered : undefined));

  const [tab, setTab] = useState<RoleATab>('monitor');
  const [ledgerFilter, setLedgerFilter] = useState('all');
  const [farmerFilter, setFarmerFilter] = useState('all');
  const [selectedDroneId, setSelectedDroneId] = useState('D01');
  const [compareDroneId, setCompareDroneId] = useState('');
  const [editingModelCost, setEditingModelCost] = useState<ModelCostItem | null>(null);
  const [modelCostSaving, setModelCostSaving] = useState(false);
  const [modelCostMsg, setModelCostMsg] = useState('');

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

  useEffect(() => {
    if (role !== 'A') return;
    void Promise.all([loadExtras(), loadMonitor(), loadFarmers()]);
    return analyticsRefresh.cancel;
  }, [role]);

  useEffect(() => {
    if (role !== 'A' || (tab !== 'monitor' && tab !== 'profit')) return;
    return analyticsRefresh.watch();
  }, [role, tab, analyticsRefresh]);

  useEffect(() => {
    if (role === 'A' && (tab === 'monitor' || tab === 'profit')) analyticsRefresh.refreshVisible();
  }, [role, tab, deliveredCount, analyticsRefresh]);

  useEffect(() => {
    const onRefresh = () => {
      void Promise.all([loadExtras(), loadMonitor(), loadFarmers()]);
    };
    window.addEventListener('twin:a-refresh', onRefresh);
    return () => window.removeEventListener('twin:a-refresh', onRefresh);
  }, []);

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
    if (tab === 'profit' && !sensData) {
      void refreshSensitivity();
    }
  }, [role, tab, ledger.length]);

  useEffect(() => {
    if (role !== 'A') return;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (tab === 'monitor') void loadMonitor();
      else if (tab === 'ledger') void loadFarmers();
      else if (tab === 'health') void loadHealth(selectedDroneId);
    }, 2500);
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
        loadCost(), analyticsRefresh.refresh(), refreshSensitivity(),
      ]);
      if (rev !== revisionRef.current) return;
      if (cost.status === 'fulfilled') setCostDraft({});
      const refreshed = cost.status === 'fulfilled' && report.status === 'fulfilled' && report.value &&
        sensitivity.status === 'fulfilled' && sensitivity.value;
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

  const activeHoloDrone = ledger.find((d) => d.droneId === selectedDroneId) || ledger[0];
  const holoRadarItems =
    curHealth?.radar?.length
      ? curHealth.radar
      : [
          { label: '动力电机', score: 94, wear: 6 },
          { label: '电芯健康', score: Math.max(60, 100 - Math.round(((activeHoloDrone?.batteryCycles ?? 69) / 300) * 35)), wear: 12 },
          { label: '飞控导航', score: 97, wear: 3 },
          { label: '机架臂梁', score: 95, wear: 5 },
          { label: '吊具传感', score: 92, wear: 8 },
        ];

  const approvedCount = ledger.filter((d) => d.reviewStatus === 'approved').length;
  const healthyCount = ledger.filter((d) => (d.healthScore ?? 90) >= 85).length;
  const avgCompleteness = ledger.length
    ? Math.round(ledger.reduce((s, d) => s + (d.completenessPct ?? 100), 0) / ledger.length)
    : 100;
  const onTimeVals = vStats.map((v) => v.onTimeRate).filter((x): x is number => x != null);
  const avgOnTime = onTimeVals.length ? Math.round(onTimeVals.reduce((a, b) => a + b, 0) / onTimeVals.length) : 96;

  const waveVillages = vStats.length
    ? vStats.slice(0, 6)
    : [
        { id: 'v1', name: '彭城镇', orders: 6, kg: 180, settledRevenue: 1260 },
        { id: 'v2', name: '五谷台', orders: 5, kg: 150, settledRevenue: 980 },
        { id: 'v3', name: '蔬菜大棚', orders: 4, kg: 125, settledRevenue: 820 },
        { id: 'v4', name: '界牌村', orders: 3, kg: 90, settledRevenue: 640 },
        { id: 'v5', name: '砂石码头', orders: 3, kg: 110, settledRevenue: 710 },
      ];

  const tickerItems = [
    ...(monitor?.todos || []).map((t, idx) => ({
      id: `todo-${idx}`,
      tag: t.level === 'bad' ? '告警' : t.level === 'warn' ? '待办' : '推送',
      tone: (t.level === 'bad' ? 'bad' : t.level === 'warn' ? 'warn' : 'info') as 'ok' | 'info' | 'warn' | 'bad',
      title: t.title,
      detail: t.detail,
      actionLabel: '处理',
      onAction: () => {
        if (t.actionType === 'review') {
          setTab('ledger');
          setLedgerFilter('pending');
        } else if (t.actionType === 'edit') {
          const dev = ledger.find((x) => x.droneId === t.targetId);
          if (dev) twinStore.openProfileModal(dev);
        } else if (t.actionType === 'health' && t.targetId) {
          setTab('health');
          void loadHealth(t.targetId);
        }
      },
    })),
    ...ledger.slice(0, 5).map((d) => ({
      id: `dev-${d.droneId}`,
      tag: d.healthScore >= 85 ? '健康' : '关注',
      tone: (d.healthScore >= 85 ? 'ok' : 'warn') as 'ok' | 'warn',
      title: `${d.droneId} · ${d.model} · 飞手 ${d.pilotName || '待配'}`,
      detail: `健康分 ${d.healthScore} · 电池 ${d.batteryCycles}/300 · 常驻 ${d.homePort || 'P04'}`,
    })),
  ];

  return createPortal(
    <>
      <HoloAmbientBackdrop />
      <div className="dv-subbar">
        <div className="dv-subbar-left">
          <div className="dv-subbar-title">
            <span className="dv-pulse-orb cyan" />
            <span>A 岗 · 物流与经营全息数据大屏</span>
          </div>
          <div className="dv-subtabs">
            {(
              [
                ['monitor', '01', '全息大屏总览'],
                ['ledger', '02', `双源建档审核${pendingCnt ? ` (${pendingCnt})` : ''}`],
                ['health', '03', '设备健康画像'],
                ['profit', '04', '平台经营与成本'],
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
                  if (k === 'profit' && !sensData) void refreshSensitivity();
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
                setTab('profit');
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

      <div id="a-content" key={tab} className="tab-entering">
        {tab === 'monitor' && (
          <div className="dv-grid-3">
            {/* LEFT COLUMN: Wave Chart + Village Shimmer Rank + 4 Neon Ring Gauges */}
            <div className="dv-col">
              <div className="dv-box">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">村域作业与营收动态波形</h3>
                  <span className="dv-box-hatch" />
                </div>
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
                      name: '吊运规模(kg)',
                      color: '#00e5ff',
                      colorEnd: '#2563eb',
                      values: waveVillages.map((v) => Math.max(12, Math.round(v.kg || v.orders * 28 || 35))),
                    },
                    {
                      name: '月度营收(十元)',
                      color: '#a855f7',
                      colorEnd: '#f43f5e',
                      values: waveVillages.map((v) => Math.max(8, Math.round((v.settledRevenue || 240) / 10))),
                    },
                  ]}
                  height={132}
                />
              </div>

              <div className="dv-box">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">村域单量与运力排行 TOP</h3>
                  <span className="dv-box-meta">点击切换下钻</span>
                </div>
                <HoloRankBars
                  items={vStats.slice(0, 5).map((v) => ({
                    id: v.id,
                    label: v.name,
                    value: Math.max(1, v.orders || Math.round((v.settledRevenue || 0) / 100)),
                    valueText: `${v.orders}单 · ¥${fmt(v.settledRevenue, 0)}`,
                    active: pickedV?.id === v.id,
                  }))}
                  onSelect={(id) => {
                    const found = vStats.find((x) => x.id === id);
                    if (found) twinStore.setSelectedVillage({ id: found.id, name: found.name });
                  }}
                />
              </div>

              <div className="dv-box dv-box-compact">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">全网核心健康霓虹指标</h3>
                  <span className="dv-box-hatch" />
                </div>
                <HoloRingGauges
                  items={[
                    {
                      label: '设备健康率',
                      pct: ledger.length ? Math.round((healthyCount / ledger.length) * 100) : 100,
                      color: '#00e5ff',
                      color2: '#2563eb',
                    },
                    {
                      label: '运力准入率',
                      pct: ledger.length ? Math.round((approvedCount / ledger.length) * 100) : 100,
                      color: '#a855f7',
                      color2: '#6366f1',
                    },
                    {
                      label: '准时送达率',
                      pct: avgOnTime,
                      color: '#10b981',
                      color2: '#059669',
                    },
                    {
                      label: '档案完整率',
                      pct: avgCompleteness,
                      color: '#f59e0b',
                      color2: '#f43f5e',
                    },
                  ]}
                />
              </div>
            </div>

            {/* CENTER COLUMN: 4 Digital Flip Counters + 60fps Holo-Drone 3D Stage + Live Status Strip */}
            <div className="dv-col-center">
              <div className="dv-flip-grid">
                <DigitalFlipCounter
                  label="平台累计营收"
                  value={pas?.totalRevenue ?? ms.settledRevenue}
                  prefix="¥"
                  minDigits={4}
                  tone="green"
                  sub={`应收 ¥${fmt(pas?.totalReceivable ?? ms.receivable, 0)}`}
                />
                <DigitalFlipCounter
                  label="本年累计架次"
                  value={pas?.totalSorties ?? ms.delivered}
                  unit="架次"
                  minDigits={3}
                  tone="cyan"
                  sub={`本月送达 ${ms.delivered} 单`}
                />
                <DigitalFlipCounter
                  label="在网健康运力"
                  value={healthyCount || ledger.length || 12}
                  unit={`/${ledger.length || 12}架`}
                  minDigits={2}
                  tone="violet"
                  sub={`已准入 ${approvedCount} 架`}
                />
                <DigitalFlipCounter
                  label="平台年均成本"
                  value={pas?.avgUnitCost ?? ms.avgUnitCost ?? 0}
                  prefix="¥"
                  minDigits={4}
                  tone="amber"
                  sub="按本年实时架次动态摊薄"
                />
              </div>

              <div className="dv-box dv-stage-box">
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

              <div className="dv-box dv-status-strip">
                <div className="dv-status-msg">
                  <span className={`badge ${monBadge[0]}`}>{monBadge[1]}</span>
                  <span>
                    {monitor?.conclusion || '主链路与全网运力实时运行中'}
                    {pickedV ? ` · 当前下钻「${pickedV.name}」${pickedV.orders}单 / ¥${fmt(pickedV.settledRevenue, 0)}` : ''}
                  </span>
                </div>
                <button
                  type="button"
                  className="dv-glow-btn ghost"
                  onClick={() => setTab('profit')}
                >
                  查看成本弹性 →
                </button>
              </div>
            </div>

            {/* RIGHT COLUMN: Gradient Vertical Bars + 360° Scanning Radar + Auto-Scrolling Ticker */}
            <div className="dv-col">
              <div className="dv-box">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">各村域吊运规模柱状对比</h3>
                  <span className="dv-box-meta">单位: kg</span>
                </div>
                <HoloVerticalBars
                  items={waveVillages.map((v) => ({
                    label: v.name
                      .replace(/^彭城坝[·\-]?/, '')
                      .replace(/社区$|村$/, '')
                      .slice(0, 3) || '彭城',
                    value: Math.max(10, Math.round(v.kg || v.orders * 32 || 40)),
                  }))}
                  height={132}
                  unit=" kg"
                />
              </div>

              <div className="dv-box">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">五维部件健康激光扫描雷达</h3>
                  <span className="dv-box-meta">{selectedDroneId}</span>
                </div>
                <HoloScanRadar items={holoRadarItems} size={156} />
              </div>

              <div className="dv-box">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">实时运维态势与机队动态飞报</h3>
                  <span className="dv-box-hatch" />
                </div>
                <HoloLiveTicker items={tickerItems} emptyText="全网运力健康，暂无异常待办" />
              </div>
            </div>
          </div>
        )}

        {tab === 'ledger' && (
          <div className="dv-tab-stack">
            <div className="dv-ledger-top">
              <div className="dv-ledger-flips">
                <DigitalFlipCounter
                  label="在册总运力"
                  value={ledger.length}
                  unit="架"
                  minDigits={2}
                  tone="cyan"
                  sub={`双源建档完整率 ${avgCompleteness}%`}
                />
                <DigitalFlipCounter
                  label="已准入运力"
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
                  sub={`设备 ${pendingDevCnt} · 农户 ${pendingFarmerCnt}`}
                />
                <DigitalFlipCounter
                  label="已实名农户"
                  value={(farmers?.farmers || []).filter((f) => f.certStatus === 'approved').length}
                  unit={`/${farmers?.farmers?.length ?? 0}人`}
                  minDigits={2}
                  tone="violet"
                  sub="可先干活后挂账"
                />
              </div>

              <div className="dv-box dv-box-compact">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">建档与准入质量霓虹监控环</h3>
                  <span className="dv-box-hatch" />
                </div>
                <HoloRingGauges
                  items={[
                    {
                      label: '运力准入率',
                      pct: ledger.length ? Math.round((approvedCount / ledger.length) * 100) : 100,
                      color: '#00e5ff',
                      color2: '#2563eb',
                    },
                    {
                      label: '健康达标率',
                      pct: ledger.length ? Math.round((healthyCount / ledger.length) * 100) : 100,
                      color: '#10b981',
                      color2: '#059669',
                    },
                    {
                      label: '档案完整率',
                      pct: avgCompleteness,
                      color: '#a855f7',
                      color2: '#6366f1',
                    },
                    {
                      label: '农户实名率',
                      pct: farmers?.farmers?.length
                        ? Math.round(
                            ((farmers.farmers.filter((f) => f.certStatus === 'approved').length) / farmers.farmers.length) * 100
                          )
                        : 100,
                      color: '#f59e0b',
                      color2: '#f43f5e',
                    },
                  ]}
                />
              </div>
            </div>

            {pendingDevList.length > 0 && (
              <div className="dv-box" style={{ borderColor: 'rgba(245, 158, 11, 0.55)' }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title" style={{ color: '#fde68a' }}>
                    ⏳ 待评估准入队列 ({pendingDevList.length} 台)
                  </h3>
                  <span className="dv-box-meta">来源：A岗手录 / 小程序飞手端注册 · 通过审核进入 C 岗运力池</span>
                </div>
                {pendingDevList.map((d) => (
                  <div
                    key={d.droneId}
                    className="alert-card warn"
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
                  >
                    <div>
                      <b>
                        {d.droneId} · {d.model} · 飞手 {d.pilotName || '未填'} ({d.pilotPhone || '—'})
                      </b>
                      <span>
                        载重 {d.maxPayloadKg}kg · 半径 {d.radiusKm}km · 常驻 {d.homePort} · 电池循环 {d.batteryCycles}
                        次 · 来源：{d.source === 'miniapp_pilot' ? '小程序飞手端' : 'A岗手动录入'}
                      </span>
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

            <div className="dv-box">
              <div className="dv-box-head">
                <h3 className="dv-box-title">
                  全量设备与飞手全息台账 ({filteredLedger.length}/{ledger.length})
                </h3>
                <div style={{ display: 'flex', gap: 5 }}>
                  {[
                    ['all', '全部'],
                    ['pending', '待评估'],
                    ['approved', '已准入'],
                    ['rejected', '已驳回'],
                  ].map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`cmd tiny ${ledgerFilter === k ? 'pressed' : ''}`}
                      onClick={() => setLedgerFilter(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="wb-table wb-table-compact">
                  <thead>
                    <tr>
                      <th>编号/来源</th>
                      <th>飞手/电话</th>
                      <th>机型/载重</th>
                      <th>常驻/档期</th>
                      <th>电池循环</th>
                      <th>保险/维保</th>
                      <th>完整率</th>
                      <th>健康</th>
                      <th>状态</th>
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
                            <div className="muted" style={{ fontSize: 10 }}>
                              {d.source === 'miniapp_pilot'
                                ? '小程序注册'
                                : d.source === 'a_manual'
                                  ? 'A岗录入'
                                  : '基线建档'}
                            </div>
                          </td>
                          <td>
                            {d.pilotName || <span className="muted">缺姓名</span>}
                            <div className="muted" style={{ fontSize: 10 }}>
                              {d.pilotPhone || '缺电话'}
                            </div>
                          </td>
                          <td>
                            {d.model}
                            <div className="muted" style={{ fontSize: 10 }}>
                              {d.maxPayloadKg}kg · {d.radiusKm}km
                            </div>
                          </td>
                          <td>
                            {d.homePort || 'P04'}
                            <div className="muted" style={{ fontSize: 10 }}>
                              {d.weeklySlots}
                            </div>
                          </td>
                          <td>
                            <b style={{ color: d.batteryCycles > 180 ? '#fbbf24' : '#7ef9ff', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                              {d.batteryCycles}/300
                            </b>
                            <div className="dv-inline-bar">
                              <i
                                style={{
                                  width: `${batPct}%`,
                                  background: d.batteryCycles > 180 ? 'linear-gradient(90deg,#f59e0b,#f43f5e)' : 'linear-gradient(90deg,#2563eb,#00e5ff)',
                                }}
                              />
                            </div>
                          </td>
                          <td>
                            {d.insuranceExpiry || <span style={{ color: '#fb7185' }}>缺</span>}
                            <div className="muted" style={{ fontSize: 10 }}>
                              {d.lastMaint || '缺'}
                            </div>
                          </td>
                          <td>
                            <span className={`badge ${(d.completenessPct ?? 100) >= 90 ? 'ok' : 'warn'}`}>
                              {d.completenessPct ?? 100}%
                            </span>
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
                            {d.rejectReason && (
                              <div className="muted" style={{ fontSize: 10 }}>
                                {d.rejectReason}
                              </div>
                            )}
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            {d.reviewStatus === 'approved' ? (
                              <button type="button" className="cmd tiny warn" onClick={() => void handleJudge(d.droneId, 'rejected')}>
                                停用
                              </button>
                            ) : d.reviewStatus === 'rejected' ? (
                              <button type="button" className="cmd tiny" onClick={() => void handleJudge(d.droneId, 'approved')}>
                                复核
                              </button>
                            ) : (
                              <>
                                <button type="button" className="cmd tiny" onClick={() => void handleJudge(d.droneId, 'approved')}>
                                  通过
                                </button>{' '}
                                <button type="button" className="cmd tiny warn" onClick={() => void handleJudge(d.droneId, 'rejected')}>
                                  驳回
                                </button>
                              </>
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
                              画像
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <FarmerAuditSection
              data={farmers}
              filter={farmerFilter}
              actorRole="A"
              onFilterChange={setFarmerFilter}
              onJudged={loadFarmers}
            />
          </div>
        )}

        {tab === 'health' && (
          <>
            {!curHealth ? (
              <div className="dv-box muted small">{healthError ? '设备健康数据暂不可读' : '正在加载设备全息健康画像…'}</div>
            ) : (
              (() => {
                const batLifePct = Math.max(
                  10,
                  Math.round((1 - curHealth.currentBatteryCycles / Math.max(1, curHealth.maxBatteryCycles)) * 100)
                );
                const fcScore = curHealth.radar.find((r) => r.label.includes('飞控'))?.score ?? 95;
                const motorScore = curHealth.radar.find((r) => r.label.includes('电机'))?.score ?? 92;
                const curvePts = curHealth.batteryCurve || [];
                const sampledCurve =
                  curvePts.length > 6
                    ? [0, 1, 2, 3, 4, 5].map((k) => curvePts[Math.min(curvePts.length - 1, Math.round((k / 5) * (curvePts.length - 1)))])
                    : curvePts;

                return (
                  <div className="dv-grid-3">
                    {/* LEFT COLUMN: Diagnostic Flip Counters + Tier Info + 5-Part Spectrum Rank */}
                    <div className="dv-col">
                      <div className="dv-box dv-box-compact">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">① 健康分层与准入诊断</h3>
                          <span className={`badge ${curHealth.tier.color}`}>
                            {curHealth.tier.level} · {curHealth.tier.score}分
                          </span>
                        </div>
                        <div className="dv-flip-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', marginBottom: 7 }}>
                          <DigitalFlipCounter
                            label="综合健康分"
                            value={curHealth.tier.score}
                            unit="分"
                            minDigits={2}
                            tone={curHealth.tier.score >= 85 ? 'green' : curHealth.tier.score >= 65 ? 'amber' : 'bad'}
                            sub={curHealth.tier.level}
                          />
                          <DigitalFlipCounter
                            label="累计飞行架次"
                            value={curHealth.wearRecords.totalFlights}
                            unit="架次"
                            minDigits={3}
                            tone="cyan"
                            sub={`作业 ${curHealth.wearRecords.opsDays} 天`}
                          />
                        </div>
                        <div
                          className={`alert-card ${
                            curHealth.tier.color === 'ok' ? 'info' : curHealth.tier.color === 'warn' ? 'warn' : 'critical'
                          }`}
                          style={{ margin: '0 0 6px', padding: '6px 8px' }}
                        >
                          <b>分层判定：{curHealth.tier.reason}</b>
                          <span>健康≥85 / 关注65~84 / 预警&lt;65或循环&gt;60%</span>
                        </div>
                        <div className="kv">
                          <span className="k">准入资格 / 飞手</span>
                          <b className="v">
                            {curHealth.reviewStatus === 'approved' ? '已准入' : curHealth.reviewStatus === 'rejected' ? '已驳回' : '待审核'} ·{' '}
                            {curHealth.pilotName}
                          </b>
                        </div>
                        <div className="kv">
                          <span className="k">实测航程 / 事件</span>
                          <b className="v">
                            {curHealth.wearRecords.cumDistKm == null ? '暂无' : `${fmt(curHealth.wearRecords.cumDistKm, 2)} km`} · 故障{' '}
                            {curHealth.wearRecords.faultCount} / 告警 {curHealth.wearRecords.alertCount}
                          </b>
                        </div>
                      </div>

                      <div className="dv-box">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">② 五大核心部件损耗谱</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <HoloRankBars
                          items={curHealth.radar.map((r) => ({
                            id: r.label,
                            label: r.label,
                            value: r.score,
                            valueText: `健康 ${r.score} · 耗${r.wear}%`,
                          }))}
                        />
                      </div>
                    </div>

                    {/* CENTER COLUMN: 4 Neon Diagnostic Rings + 60fps 3D Holo-Drone + Dual-End Advice */}
                    <div className="dv-col-center">
                      <div className="dv-box dv-box-compact">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">单机核心健康诊断霓虹环</h3>
                          <span className="dv-box-meta">{curHealth.droneId} · {curHealth.model}</span>
                        </div>
                        <HoloRingGauges
                          items={[
                            { label: '综合健康', pct: curHealth.tier.score, color: '#10b981', color2: '#059669' },
                            { label: '电芯余寿', pct: batLifePct, color: '#00e5ff', color2: '#2563eb' },
                            { label: '飞控稳定', pct: fcScore, color: '#a855f7', color2: '#6366f1' },
                            { label: '动力冗余', pct: motorScore, color: '#f59e0b', color2: '#f43f5e' },
                          ]}
                        />
                      </div>

                      <div className="dv-box dv-stage-box">
                        <HoloDroneCanvas
                          droneId={curHealth.droneId}
                          model={curHealth.model}
                          pilotName={curHealth.pilotName}
                          healthScore={curHealth.tier.score}
                          batteryCycles={curHealth.currentBatteryCycles}
                          parts={curHealth.radar}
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

                      <div className="dv-box dv-box-compact">
                        <div className="dv-health-advice-grid">
                          <div className="dv-advice-pill">
                            <b>面向平台 · 运力池可用性</b>
                            <span>{curHealth.wearRecords.platformAvailability}</span>
                          </div>
                          <div className={`dv-advice-pill ${curHealth.currentBatteryCycles > 180 || curHealth.tier.score < 85 ? 'warn' : ''}`}>
                            <b>面向飞手 · 维保建议（同步 B 岗）</b>
                            <span>{curHealth.wearRecords.pilotAdvice}</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* RIGHT COLUMN: 60fps Aerospace Laser Radar + Live Tracking Battery Decay Wave */}
                    <div className="dv-col">
                      <div className="dv-box">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">③ 五维部件激光余晖雷达</h3>
                          <span className="dv-box-meta">{curHealth.droneId}</span>
                        </div>
                        <HoloScanRadar items={curHealth.radar} />
                      </div>

                      <div className="dv-box">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">④ 电芯容量非线性衰减波形</h3>
                          <span className={`badge ${curHealth.currentBatteryCycles > 180 ? 'warn' : 'ok'}`}>
                            {curHealth.currentBatteryCycles}/{curHealth.maxBatteryCycles}次
                          </span>
                        </div>
                        <HoloWaveChart
                          labels={sampledCurve.map((pt) => `${pt.cycles}次`)}
                          series={[
                            {
                              name: '有效容量(%)',
                              color: '#10b981',
                              colorEnd: '#00e5ff',
                              values: sampledCurve.map((pt) => Number(pt.capPct.toFixed(1))),
                            },
                            {
                              name: '预警基线(%)',
                              color: '#f59e0b',
                              colorEnd: '#f43f5e',
                              values: sampledCurve.map(() => 82),
                            },
                          ]}
                          unit="%"
                        />
                      </div>
                    </div>
                  </div>
                );
              })()
            )}
          </>
        )}

        {tab === 'profit' && (
          <>
          <div className="dv-tab-stack">
            {/* Top 4 Split-Flap Financial Hero Counters */}
            <div className="dv-profit-flips" id="a-monthly-result">
              <DigitalFlipCounter
                label="平台整体毛利（本年累计）"
                value={pas?.totalProfit ?? ms.profit ?? 0}
                prefix="¥"
                minDigits={5}
                tone={(pas?.totalProfit ?? ms.profit ?? 0) >= 0 ? 'green' : 'bad'}
                sub="全部营收 − 全部单机固定与电池成本"
              />
              <DigitalFlipCounter
                label="平台累计总营收"
                value={pas?.totalRevenue ?? ms.settledRevenue}
                prefix="¥"
                minDigits={4}
                tone="green"
                sub={`应收 ¥${fmt(pas?.totalReceivable ?? ms.receivable, 0)} · 当月收 ¥${fmt(ms.settledRevenue, 0)}`}
              />
              <DigitalFlipCounter
                label="平台累计总成本"
                value={pas?.totalCost ?? ms.flightCost}
                prefix="¥"
                minDigits={5}
                tone="amber"
                sub={`固定 ${fmt((pas?.totalFixedCost ?? 0) / 10000, 2)}万 · 电池 ¥${fmt(pas?.totalBatteryCost ?? 0, 0)}`}
              />
              <DigitalFlipCounter
                label="平台总架次 / 均单成本"
                value={pas?.totalSorties ?? 0}
                unit="架次"
                minDigits={3}
                tone="cyan"
                sub={pas?.avgUnitCost != null ? `均单 ¥${fmt(pas.avgUnitCost, 1)}` : '0架次待摊薄'}
              />
            </div>

            {/* Middle Row: Single-Drone Scale Wave Pair + 3D Model Cost LED Pillars */}
            <div className="dv-profit-row">
              <div className="dv-box" id="a-cost-compare" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">运力池单机 vs 农户基准动态摊薄波形</h3>
                  {droneEconomics.length > 0 && (
                    <select
                      aria-label="选择对比单机"
                      className="a-compare-select"
                      value={pickedCompareDrone?.droneId || ''}
                      onChange={(e) => setCompareDroneId(e.target.value)}
                    >
                      {droneEconomics.map((d) => (
                        <option key={d.droneId} value={d.droneId}>
                          {d.droneId} · {d.model}（本年 {d.yearSorties} 架次）
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                {pickedCompareDrone ? (
                  (() => {
                    const milest = [20, 60, 120, 200, 300, 365];
                    const revTrip = analytics?.revenueTrip || 260;
                    const farmUnit = Math.round(analytics?.perTripCost || 905);
                    const farmProfit = Math.round((analytics?.trips || 42) * revTrip - (analytics?.fixedTotal || 37992));
                    const unitVals = milest.map((n) =>
                      Math.round(pickedCompareDrone.annualFixed / n + pickedCompareDrone.perTripBattery)
                    );
                    const profitVals = milest.map((n) =>
                      Math.round(n * revTrip - (pickedCompareDrone.annualFixed + n * pickedCompareDrone.perTripBattery))
                    );
                    const breakEven = Math.max(
                      1,
                      Math.ceil(pickedCompareDrone.annualFixed / Math.max(1, revTrip - pickedCompareDrone.perTripBattery))
                    );
                    return (
                      <>
                        <div className="a-compare-bar" style={{ margin: 0 }}>
                          <span>
                            <b style={{ color: '#7ef9ff' }}>{pickedCompareDrone.droneId}</b> · {pickedCompareDrone.model} · 本年{' '}
                            <b style={{ color: '#ffffff' }}>{pickedCompareDrone.yearSorties} 架次</b>
                          </span>
                          <span>
                            下1单 <b style={{ color: '#fde047' }}>¥{fmt(pickedCompareDrone.nextSortieCost, 2)}</b> · 保本{' '}
                            <b style={{ color: '#34d399' }}>{breakEven} 架次</b>
                          </span>
                        </div>
                        <div className="dv-wave-pair">
                          <div className="dv-wave-subcard">
                            <div className="dv-wave-subhead">
                              <span>单次成本摊薄曲线</span>
                              <em>365次 ¥{unitVals[unitVals.length - 1]}/次</em>
                            </div>
                            <HoloWaveChart
                              labels={milest.map((n) => `${n}次`)}
                              series={[
                                { name: '单机成本', color: '#00e5ff', colorEnd: '#2563eb', values: unitVals },
                                { name: '农户基准', color: '#f59e0b', colorEnd: '#b45309', values: milest.map(() => farmUnit) },
                              ]}
                              unit="元"
                            />
                          </div>
                          <div className="dv-wave-subcard">
                            <div className="dv-wave-subhead">
                              <span>年毛利规模爬坡</span>
                              <em>保本 {breakEven} 次</em>
                            </div>
                            <HoloWaveChart
                              labels={milest.map((n) => `${n}次`)}
                              series={[
                                {
                                  name: '年净收益(+偏置)',
                                  color: '#10b981',
                                  colorEnd: '#00e5ff',
                                  values: profitVals.map((v) => Math.max(0, Math.round((v + 40000) / 100))),
                                },
                                {
                                  name: '农户基准',
                                  color: '#a855f7',
                                  colorEnd: '#f43f5e',
                                  values: milest.map(() => Math.max(0, Math.round((farmProfit + 40000) / 100))),
                                },
                              ]}
                              unit="百元"
                            />
                          </div>
                        </div>
                      </>
                    );
                  })()
                ) : (
                  <div className="muted small">暂无运力池单机数据</div>
                )}
              </div>

              <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">机型年固定成本 3D 能量柱对比</h3>
                  {modelCosts.length > 0 && (
                    <button
                      type="button"
                      className="dv-glow-btn ghost"
                      style={{ padding: '2px 9px', fontSize: 10.5 }}
                      onClick={() => {
                        setEditingModelCost({ ...modelCosts[0] });
                        setModelCostMsg('');
                      }}
                    >
                      ⚙ 配置机型表
                    </button>
                  )}
                </div>
                {modelCosts.length > 0 && (
                  <>
                    <div style={{ flex: 1, minHeight: 132, display: 'flex' }}>
                      <HoloVerticalBars
                        items={modelCosts.map((m) => ({
                          label: m.model.replace(/^DJI\s+/i, ''),
                          value: Math.round(m.annualFixed),
                        }))}
                        unit=" 元/年"
                      />
                    </div>
                    <div className="dv-model-grid3">
                      {modelCosts.map((m) => (
                        <div key={m.model} className="dv-model-card">
                          <div className="dv-model-card-head">
                            <b>{m.model.replace(/^DJI\s+/i, '')}</b>
                            <button
                              type="button"
                              className="cmd tiny"
                              style={{ padding: '1px 6px', fontSize: 10 }}
                              onClick={() => {
                                setEditingModelCost({ ...m });
                                setModelCostMsg('');
                              }}
                            >
                              调整
                            </button>
                          </div>
                          <div className="dv-model-kv">
                            <span>年固定</span>
                            <b style={{ color: '#fde047' }}>¥{fmt(m.annualFixed)}</b>
                          </div>
                          <div className="dv-model-kv">
                            <span>单次电</span>
                            <b style={{ color: '#7ef9ff' }}>¥{fmt(m.perTripBattery, 2)}</b>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Bottom Row: Farmer Baseline Cost Breakdown + Interactive Sensitivity Live Wave */}
            <div className="dv-profit-row">
              <div className="dv-box" id="a-base-cost-result">
                <div className="dv-box-head">
                  <h3 className="dv-box-title">农户单机基准成本拆解与参数调优</h3>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="dv-mini-pill cyan">单次 ¥{fmt(analytics?.perTripCost || 0, 2)}</span>
                    <button type="button" className="cmd tiny" id="a-cost-reset" onClick={handleResetCost}>
                      还原基线
                    </button>
                  </div>
                </div>

                <HoloRankBars
                  items={(analytics?.costBreakdown || []).map((c, idx) => ({
                    id: `cb-${idx}`,
                    label: c.label,
                    value: Math.max(1, c.value),
                    valueText: `¥${fmt(c.value, 0)}`,
                  }))}
                />

                <div className="dv-cyber-form">
                  {(
                    [
                      ['purchase_price', '购机价(元)', 0, 0.01, 68000],
                      ['battery_price', '电池单价(元)', 0, 0.01, 5700],
                      ['battery_cycles', '电池循环(次)', 1, 1, 300],
                      ['annual_trips', '年作业架次', 1, 1, 42],
                      ['insurance_year', '保险分摊(元/年)', 0, 0.01, 1200],
                      ['pilot_year', '飞手运维(元/年)', 0, 0.01, 20000],
                      ['revenue_trip', '单次收入(元)', 0, 0.01, 260],
                      ['amort_years', '折旧年限(年)', 1, 1, 5, 127],
                      ['battery_count', '配套电池(块)', 1, 1, 4, 127],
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

                <div
                  role="group"
                  aria-label="切换折旧年限"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', marginTop: 8 }}
                >
                  <div className="subtabs pill-wrap" style={{ gap: 4 }}>
                    <span className="muted" style={{ fontSize: 10.5, alignSelf: 'center', marginRight: 2 }}>折旧：</span>
                    {AMORT_YEAR_PRESETS.map((years) => {
                      const selected = (draftParam.amort_years ?? 5) === years;
                      return (
                        <button
                          key={years}
                          type="button"
                          className={`subtab ${selected ? 'on' : ''}`}
                          style={{ padding: '2px 8px', fontSize: 10.5 }}
                          aria-pressed={selected}
                          onClick={() => scheduleCostSave('amort_years', years, true)}
                        >
                          {years}年
                        </button>
                      );
                    })}
                  </div>
                  <div className="muted" style={{ fontSize: 10 }} id="a-cost-status" role="status">
                    {costStatus}
                  </div>
                </div>
              </div>

              <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="dv-box-head">
                  <h3 className="dv-box-title">农户单机敏感性弹性实时推演</h3>
                  <span className="badge info" id="a-sens-cost" style={{ fontSize: 10.5 }}>
                    {sm ? `${fmt(sm.trips)}架次/年 · 保本${sm.breakeven}次 · ¥${fmt(sm.perTripCost, 2)}/次` : '实时推演'}
                  </span>
                </div>
                <div className="dv-sens-wrap">
                  <div className="dv-sens-sliders">
                    <div className="dv-slider-tile">
                      <div className="dv-slider-tile-head">
                        <span>电池波动</span>
                        <b id="sl-bat-v">
                          {sens.batteryDeltaPct > 0 ? '+' : ''}
                          {sens.batteryDeltaPct}%
                        </b>
                      </div>
                      <input
                        type="range"
                        id="sl-bat"
                        min={-30}
                        max={30}
                        step={5}
                        value={sens.batteryDeltaPct}
                        onChange={(e) => {
                          const next = { ...sens, batteryDeltaPct: Number(e.target.value) };
                          changeSensitivity(next);
                        }}
                      />
                    </div>
                    <div className="dv-slider-tile">
                      <div className="dv-slider-tile-head">
                        <span>日均架次</span>
                        <b id="sl-trips-v">{sens.dailySorties} 次/日</b>
                      </div>
                      <input
                        type="range"
                        id="sl-trips"
                        min={1}
                        max={12}
                        step={1}
                        value={sens.dailySorties}
                        onChange={(e) => {
                          const next = { ...sens, dailySorties: Number(e.target.value) };
                          changeSensitivity(next);
                        }}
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
                        onChange={(e) => {
                          const next = { ...sens, unitPrice: Number(e.target.value) };
                          changeSensitivity(next);
                        }}
                      />
                    </div>
                  </div>
                  <div id="a-sens-chart" style={{ flex: 1, minHeight: 165, display: 'flex' }}>
                    {elast.length >= 2 ? (
                      <HoloWaveChart
                        labels={elast.map((pt) => `${pt.demand}次`)}
                        series={[
                          {
                            name: '推演年毛利(百元+4万偏置)',
                            color: '#10b981',
                            colorEnd: '#00e5ff',
                            values: elast.map((pt) => Math.max(0, Math.round((pt.profit + 40000) / 100))),
                          },
                          {
                            name: '盈亏平衡基线(¥0)',
                            color: '#f59e0b',
                            colorEnd: '#a855f7',
                            values: elast.map(() => 400),
                          },
                        ]}
                        unit="百元"
                      />
                    ) : (
                      <div className="dv-ticker-empty" style={{ width: '100%' }}>
                        <span className="dv-pulse-orb cyan" />
                        <span>正在加载敏感性弹性推演数据…</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

            {editingModelCost && typeof document !== 'undefined' && createPortal(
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
          </>
        )}
      </div>
    </>,
    boardEl
  );
}
