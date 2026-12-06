import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { createAAnalyticsRefresh } from '../api/aAnalyticsRefresh.mjs';
import { BatteryCurveSvg, DonutSvg, DroneScaleCompareSvg, RadarSvg, SensitivitySvg, fmt } from './ChartsSvg';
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
    if (tab === 'health' && !health && !healthError && ledger.length) {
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
      const r = window.prompt(`请填写驳回 ${droneId} 准入申请的原因：`, '保险或电池循环未达准入要求');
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
      window.alert(err instanceof Error ? err.message : '审核失败');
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

  return createPortal(
    <>
      <div className="a-head">
        <div>
          <h2 style={{ margin: 0, fontSize: 17, color: '#fff' }}>
            A 岗 · 物流与经营数据分析台 <span className="badge info">单机动态成本核算</span>
          </h2>
          <div className="muted small" style={{ marginTop: 2 }}>
            双源建档审核 · 6卡运行监控 · 四联设备健康画像 · 平台整体经营看板与农户单机基准对照
          </div>
        </div>
        <div className="a-nav">
          {(
            [
              ['monitor', '① 运营监控与村域'],
              ['ledger', `② 双源建档与审核${pendingCnt ? ` (${pendingCnt}待审)` : ''}`],
              ['health', '③ 设备健康四联画像'],
              ['profit', '④ 总收益与弹性分析'],
            ] as Array<[RoleATab, string]>
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              className={tab === k ? 'on' : ''}
              onClick={() => {
                setTab(k);
                if (k === 'monitor') void loadMonitor();
                if (k === 'ledger') void loadFarmers();
                if (k === 'health') void loadHealth(selectedDroneId || ledger[0]?.droneId);
                if (k === 'profit' && !sensData) void refreshSensitivity();
              }}
            >
              {lbl}
            </button>
          ))}
          <button
            type="button"
            id="a-btn-add"
            style={{ background: 'rgba(43,224,138,0.16)', borderColor: 'rgba(43,224,138,0.5)', color: '#72f5b4' }}
            onClick={() => twinStore.openProfileModal(null)}
          >
            + 录入飞手与无人机
          </button>
        </div>
      </div>

      <div id="a-content" key={tab} className="tab-entering">
        {tab === 'monitor' && (
          <>
            <div className="a-kpis6" style={{ marginBottom: 12 }}>
              {(monitor?.cards || []).map((c) => (
                <div key={c.key} className="a-kpi">
                  <span>{c.label}</span>
                  <b className={c.tone || ''}>{c.value}</b>
                  <small>{c.sub || ''}</small>
                </div>
              ))}
            </div>

            <div className="a-grid-2">
              <div className="a-card">
                <div className="panel-head">
                  <h3 className="panel-title">今日运行健康判定与待处理推送</h3>
                  <span className={`badge ${monBadge[0]}`}>{monBadge[1]}</span>
                </div>
                <div
                  style={{
                    padding: '9px 11px',
                    borderRadius: 7,
                    background: 'rgba(18,38,58,0.72)',
                    borderLeft: `3px solid ${monitor?.todayNormal ? '#2be08a' : '#ff4d5e'}`,
                    marginBottom: 10,
                    fontSize: 12,
                    color: '#eaf6ff',
                  }}
                >
                  {monitor?.conclusion || '正在汇总系统状态...'}
                </div>
                {monitor?.todos?.length ? (
                  monitor.todos.map((t, idx) => (
                    <div
                      key={idx}
                      className={`alert-card ${t.level}`}
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
                    >
                      <div>
                        <b>{t.title}</b>
                        <span>{t.detail}</span>
                      </div>
                      <button
                        type="button"
                        className="cmd tiny"
                        onClick={() => {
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
                        }}
                      >
                        去处理 →
                      </button>
                    </div>
                  ))
                ) : (
                  <div className="muted small">当前无待处理审核、缺项或告警事项。</div>
                )}
              </div>

              <div className="a-card">
                <div className="panel-head">
                  <h3 className="panel-title">村域 / 站点月度经营下钻</h3>
                  <span className="muted small">当月真实订单与已结算汇总</span>
                </div>
                <div className="subtabs pill-wrap" style={{ marginBottom: 8 }}>
                  {vStats.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      className={`subtab ${pickedV?.id === v.id ? 'on' : ''}`}
                      onClick={() => twinStore.setSelectedVillage({ id: v.id, name: v.name })}
                    >
                      {v.name}
                    </button>
                  ))}
                </div>
                {pickedV ? (
                  <>
                    <div className="kv">
                      <span className="k">选中村域</span>
                      <b className="v">{pickedV.name}</b>
                    </div>
                    <div className="kv">
                      <span className="k">月单量 / 月送达 / 准时率</span>
                      <b className="v">
                        {pickedV.orders} 单 / {pickedV.delivered} 单 /{' '}
                        {pickedV.onTimeRate == null ? '—' : `${pickedV.onTimeRate}%`}
                      </b>
                    </div>
                    <div className="kv">
                      <span className="k">吊运与农飞规模</span>
                      <b className="v">
                        {pickedV.kg} kg · {pickedV.acres} 亩
                      </b>
                    </div>
                    <div className="kv">
                      <span className="k">已结算实收 / 挂账待结</span>
                      <b className="v">
                        ¥{fmt(pickedV.settledRevenue)} / ¥{fmt(pickedV.creditPending)}
                      </b>
                    </div>
                    <div className="kv">
                      <span className="k">已归期作业成本 / 村域毛利</span>
                      <b className={`v ${pickedV.profit != null && pickedV.profit < 0 ? 'bad' : ''}`}>
                        ¥{fmt(pickedV.cost, 2)} /{' '}
                        {pickedV.profit == null ? '成本待归期' : `¥${fmt(pickedV.profit, 2)}`}
                      </b>
                    </div>
                  </>
                ) : (
                  <div className="muted small">暂无村域数据</div>
                )}
              </div>
            </div>
          </>
        )}

        {tab === 'ledger' && (
          <>
            {pendingDevList.length > 0 && (
              <div className="a-card" style={{ borderColor: 'rgba(255,176,32,0.55)', marginBottom: 12 }}>
                <div className="panel-head">
                  <h3 className="panel-title" style={{ color: '#ffd27a' }}>
                    ⏳ 待评估准入队列 ({pendingDevList.length} 台)
                  </h3>
                  <span className="muted small">来源：A岗手录 / 小程序飞手端注册上报 · 仅通过审核可进入 C 岗运力池</span>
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

            <div className="a-card">
              <div className="panel-head">
                <h3 className="panel-title">
                  全量设备与飞手台账 ({filteredLedger.length}/{ledger.length})
                </h3>
                <div style={{ display: 'flex', gap: 6 }}>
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
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>编号/来源</th>
                      <th>飞手/电话</th>
                      <th>机型/载重/半径</th>
                      <th>常驻/档期</th>
                      <th>电池循环</th>
                      <th>保险/维保</th>
                      <th>完整率</th>
                      <th>健康分</th>
                      <th>准入状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredLedger.map((d) => {
                      const stCls = d.reviewStatus === 'approved' ? 'ok' : d.reviewStatus === 'rejected' ? 'bad' : 'warn';
                      const stTxt = d.reviewStatus === 'approved' ? '已准入' : d.reviewStatus === 'rejected' ? '已驳回' : '待审核';
                      return (
                        <tr key={d.droneId}>
                          <td>
                            <b>{d.droneId}</b>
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
                            <b style={{ color: d.batteryCycles > 180 ? '#ffb020' : '#cfe6ff' }}>
                              {d.batteryCycles}/300
                            </b>
                          </td>
                          <td>
                            {d.insuranceExpiry || <span style={{ color: '#ff8a96' }}>缺</span>}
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
                                color: d.healthScore >= 85 ? '#2be08a' : d.healthScore >= 65 ? '#ffb020' : '#ff4d5e',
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
                                停用/驳回
                              </button>
                            ) : d.reviewStatus === 'rejected' ? (
                              <button type="button" className="cmd tiny" onClick={() => void handleJudge(d.droneId, 'approved')}>
                                复核通过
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
          </>
        )}

        {tab === 'health' && (
          <>
            <div className="a-card" style={{ marginBottom: 12 }}>
              <div className="panel-head" style={{ marginBottom: 8 }}>
                <h3 className="panel-title">选择设备 / 机型（四联图表实时联动）</h3>
                <span className="muted small">健康分层 · 五维部件损耗雷达 · 电池衰减曲线 · 平台/飞手双端维保建议</span>
              </div>
              <div className="subtabs pill-wrap" style={{ marginBottom: 0 }}>
                {ledger.map((d) => (
                  <button
                    key={d.droneId}
                    type="button"
                    className={`subtab ${d.droneId === selectedDroneId ? 'on' : ''}`}
                    onClick={() => void loadHealth(d.droneId)}
                  >
                    {d.droneId} · {d.model.replace('DJI ', '')}
                  </button>
                ))}
              </div>
            </div>

            {!curHealth ? (
              <div className="a-card muted small">{healthError ? '设备健康数据暂不可读' : '正在加载设备健康画像…'}</div>
            ) : (
              <div className="a-grid-4">
                <div className="a-card">
                  <div className="panel-head">
                    <h3 className="panel-title">① 健康分层评估</h3>
                    <span className={`badge ${curHealth.tier.color}`}>
                      {curHealth.tier.level} · {curHealth.tier.score}分
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: '#eaf6ff', marginBottom: 8 }}>
                    <b>{curHealth.droneId}</b> · {curHealth.model} · 飞手 <b>{curHealth.pilotName}</b>
                  </div>
                  <div
                    className={`alert-card ${
                      curHealth.tier.color === 'ok' ? 'info' : curHealth.tier.color === 'warn' ? 'warn' : 'critical'
                    }`}
                  >
                    <b>分层依据：健康≥85 / 关注65~84 / 预警&lt;65或循环&gt;60%</b>
                    <span>{curHealth.tier.reason}</span>
                  </div>
                  <div className="kv">
                    <span className="k">准入资格</span>
                    <b className="v">
                      {curHealth.reviewStatus === 'approved'
                        ? '已准入'
                        : curHealth.reviewStatus === 'rejected'
                          ? '已驳回'
                          : '待审核'}
                    </b>
                  </div>
                  <div className="kv">
                    <span className="k">平台运力池状态</span>
                    <b className="v">{curHealth.wearRecords.platformAvailability}</b>
                  </div>
                </div>

                <div className="a-card">
                  <h3 className="panel-title">② 部件损耗五维雷达图</h3>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                    <div>
                      <RadarSvg items={curHealth.radar} size={210} />
                    </div>
                    <div style={{ flex: 1, minWidth: 140 }}>
                      {curHealth.radar.map((r) => (
                        <div key={r.label} className="kv">
                          <span className="k">{r.label}</span>
                          <b className={`v ${r.score < 70 ? 'bad' : ''}`}>
                            健康 {r.score} / 损耗 {r.wear}%
                          </b>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="a-card">
                  <div className="panel-head">
                    <h3 className="panel-title">③ 电池衰减趋势曲线</h3>
                    <span className={`badge ${curHealth.currentBatteryCycles > 180 ? 'warn' : 'ok'}`}>
                      {curHealth.currentBatteryCycles} / {curHealth.maxBatteryCycles} 次
                    </span>
                  </div>
                  <BatteryCurveSvg
                    curve={curHealth.batteryCurve}
                    curCycles={curHealth.currentBatteryCycles}
                    maxCycles={curHealth.maxBatteryCycles}
                  />
                  <div className="muted small">
                    随循环次数增长，电芯有效容量呈非线性衰减；超 60% 寿命（180 次）将在 C 岗标黄降权。
                  </div>
                </div>

                <div className="a-card">
                  <h3 className="panel-title">④ 损耗累积记录与双端建议</h3>
                  <div className="kv">
                    <span className="k">历史总架次 / 作业天数</span>
                    <b className="v">
                      {curHealth.wearRecords.totalFlights} 架次 · {curHealth.wearRecords.opsDays} 天
                    </b>
                  </div>
                  <div className="kv">
                    <span className="k">累计实测航程 / 历史事件</span>
                    <b className="v">
                      {curHealth.wearRecords.cumDistKm == null ? '暂无里程记录' : `${fmt(curHealth.wearRecords.cumDistKm, 3)} km`} · 故障{' '}
                      {curHealth.wearRecords.faultCount} / 告警 {curHealth.wearRecords.alertCount}
                    </b>
                  </div>
                  {curHealth.wearRecords.mileageSince && (
                    <div className="muted small">
                      里程自{' '}
                      {new Date(curHealth.wearRecords.mileageSince).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}{' '}
                      起累计。
                    </div>
                  )}
                  <div className="alert-card info" style={{ marginTop: 8 }}>
                    <b>面向平台 · 运力池可用性</b>
                    <span>{curHealth.wearRecords.platformAvailability}</span>
                  </div>
                  <div
                    className={`alert-card ${
                      curHealth.currentBatteryCycles > 180 || curHealth.tier.score < 85 ? 'warn' : 'info'
                    }`}
                  >
                    <b>面向飞手 · 接单资格与维保建议（同步推送 B 岗）</b>
                    <span>{curHealth.wearRecords.pilotAdvice}</span>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'profit' && (
          <>
            <div className="a-grid-2" style={{ marginBottom: 12 }}>
              <div className="a-card" id="a-monthly-result">
                <div className="panel-head">
                  <h3 className="panel-title">平台整体经营看板</h3>
                </div>
                <div
                  style={{
                    fontSize: 28,
                    fontWeight: 700,
                    color: (pas?.totalProfit ?? ms.profit ?? 0) >= 0 ? '#2be08a' : '#ff5a6b',
                    margin: '6px 0 8px',
                  }}
                >
                  {pas
                    ? `${pas.totalProfit < 0 ? '−' : ''}¥${fmt(Math.abs(pas.totalProfit), 2)}`
                    : ms.profit == null
                      ? '成本待归期'
                      : `${ms.profit < 0 ? '−' : ''}¥${fmt(Math.abs(ms.profit), 2)}`}
                </div>
                <div className="muted small" style={{ marginBottom: 8 }}>
                  {pas
                    ? `${pas.year} 年全队 ${pas.fleetCount} 架机动态累计毛利（平台总营收 − 平台总成本，严格 0 架次起步）`
                    : '按全部单机动态成本与营收汇总'}
                </div>
                <div className="kv">
                  <span className="k">平台总营收（本年已履约实收 / 已送达应收）</span>
                  <b className="v">
                    ¥{fmt(pas?.totalRevenue ?? ms.settledRevenue, 2)} / ¥{fmt(pas?.totalReceivable ?? ms.receivable, 2)}
                  </b>
                </div>
                <div className="kv">
                  <span className="k">平台总成本（折旧+保险+运维+本年电池损耗）</span>
                  <b className="v">¥{fmt(pas?.totalCost ?? ms.flightCost, 2)}</b>
                </div>
                <div className="kv">
                  <span className="k">其中：全队年固定成本 / 本年电池损耗</span>
                  <b className="v">
                    ¥{fmt(pas?.totalFixedCost ?? 0, 2)} / ¥{fmt(pas?.totalBatteryCost ?? 0, 2)}
                  </b>
                </div>
                <div className="kv">
                  <span className="k">平台总架次 / 均单动态成本</span>
                  <b className="v" style={{ color: '#6ee7ff' }}>
                    {fmt(pas?.totalSorties ?? 0)} 架次 /{' '}
                    {pas?.avgUnitCost != null ? `¥${fmt(pas.avgUnitCost, 2)}/架次` : '0 架次待摊薄'}
                  </b>
                </div>
                <div className="kv">
                  <span className="k">当月全额分摊（月实收 / 月总成本 / 月毛利）</span>
                  <b className={`v ${(ms.profit ?? 0) >= 0 ? 'ok' : 'bad'}`}>
                    ¥{fmt(ms.settledRevenue, 2)} / ¥{fmt(ms.flightCost, 2)} /{' '}
                    {ms.profit == null ? '待归期' : `${ms.profit < 0 ? '−' : ''}¥${fmt(Math.abs(ms.profit), 2)}`}
                  </b>
                </div>
                {ms.undatedSorties ? (
                  <div className="muted small">{ms.undatedSorties} 个已送达架次缺实际到达时间，成本待归期。</div>
                ) : null}

                {modelCosts.length > 0 && (
                  <div
                    style={{
                      marginTop: 10,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: 'rgba(16, 40, 62, 0.72)',
                      border: '1px solid rgba(40, 215, 255, 0.24)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <b style={{ fontSize: 11.5, color: '#8be9ff' }}>机型成本基准表（供 C 岗第⑤项单机动态核算）</b>
                      <span className="muted" style={{ fontSize: 10 }}>
                        独立存储 · drone_model_cost
                      </span>
                    </div>
                    <table className="wb-table" style={{ fontSize: 11, margin: 0 }}>
                      <thead>
                        <tr>
                          <th>机型</th>
                          <th>购机/年折旧</th>
                          <th>保险+运维</th>
                          <th>单次电池</th>
                          <th>年固定总计</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {modelCosts.map((m) => (
                          <tr key={m.model}>
                            <td>
                              <b>{m.model}</b>
                            </td>
                            <td>
                              ¥{fmt(m.purchase_price)} / ¥{fmt(m.depreciation)}
                            </td>
                            <td>
                              ¥{fmt(m.insurance_year + m.pilot_year)}
                            </td>
                            <td>
                              ¥{fmt(m.perTripBattery, 2)}
                            </td>
                            <td>
                              <b style={{ color: '#ffd27a' }}>¥{fmt(m.annualFixed)}</b>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="cmd tiny"
                                onClick={() => {
                                  setEditingModelCost({ ...m });
                                  setModelCostMsg('');
                                }}
                              >
                                调整
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {editingModelCost && (
                      <div
                        style={{
                          marginTop: 8,
                          paddingTop: 8,
                          borderTop: '1px solid rgba(110, 180, 230, 0.2)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                          <b style={{ fontSize: 11.5, color: '#fff' }}>编辑机型成本参数 · {editingModelCost.model}</b>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="cmd tiny"
                              disabled={modelCostSaving}
                              onClick={() => void handleSaveModelCost()}
                            >
                              {modelCostSaving ? '保存中…' : '保存参数'}
                            </button>
                            <button
                              type="button"
                              className="cmd tiny warn"
                              onClick={() => setEditingModelCost(null)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                        <div className="a-form-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)', margin: 0, gap: 6 }}>
                          {(
                            [
                              ['purchase_price', '购机价(元)', 0, 100],
                              ['battery_price', '电池单价(元)', 0, 50],
                              ['battery_cycles', '循环次数', 1, 1],
                              ['insurance_year', '保险(元/年)', 0, 50],
                              ['pilot_year', '运维(元/年)', 0, 100],
                              ['amort_years', '折旧年限', 1, 1],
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
                      </div>
                    )}
                    {modelCostMsg && (
                      <div className="muted small" style={{ marginTop: 6 }}>
                        {modelCostMsg}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="a-card" id="a-base-cost-result">
                <div className="panel-head">
                  <div>
                    <h3 className="panel-title">
                      农户单机基准参考（未加入平台，独自运营） · 年总成本（¥{fmt(analytics?.fixedTotal || 0, 2)}）
                    </h3>
                    <div className="muted small">
                      农户独自运营的单机基准样本（不参与 C 岗撮合，仅用于对照平台单机接入后的降本效果）
                    </div>
                  </div>
                  <button type="button" className="cmd tiny" id="a-cost-reset" onClick={handleResetCost}>
                    还原基线
                  </button>
                </div>
                <div className="chart-row" style={{ marginBottom: 8 }}>
                  <div>
                    <DonutSvg parts={analytics?.costBreakdown || [{ value: 1, color: '#28d7ff' }]} size={96} unit="元" />
                  </div>
                  <div className="legend-mini">
                    {(analytics?.costBreakdown || []).map((c) => (
                      <div key={c.label} className="legend-row">
                        <i style={{ background: c.color }} />
                        <span>{c.label}</span>
                        <b>¥{fmt(c.value, 2)}</b>
                      </div>
                    ))}
                  </div>
                </div>
                {analytics && (
                  <div className="kv" style={{ marginBottom: 8 }}>
                    <span className="k">
                      单次电池 ¥{fmt(analytics.perTripBattery, 2)} · ¥{fmt(analytics.fixedTotal, 2)} ÷ {fmt(analytics.trips)} 架次
                    </span>
                    <b className="v" style={{ color: '#ffd27a' }}>
                      ¥{fmt(analytics.perTripCost, 2)}/架次（建议定价 ¥{(analytics.suggestedPriceRange || [0, 0]).join('~')}）
                    </b>
                  </div>
                )}

                <div
                  style={{
                    borderTop: '1px solid rgba(110, 180, 230, 0.16)',
                    paddingTop: 8,
                    marginTop: 4,
                  }}
                >
                  <div className="a-form-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)', margin: 0, gap: 6 }}>
                    {(
                      [
                        ['purchase_price', '购机价(元)', 0, 0.01, 68000],
                        ['battery_price', '电池单价(元)', 0, 0.01, 5700],
                        ['battery_cycles', '电池循环(次)', 1, 1, 300],
                        ['annual_trips', '年作业架次', 1, 1, 180],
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
                    style={{ marginTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}
                  >
                    <div className="subtabs pill-wrap">
                      <span className="muted small" style={{ alignSelf: 'center', marginRight: 4 }}>折旧年限：</span>
                      {AMORT_YEAR_PRESETS.map((years) => {
                        const selected = (draftParam.amort_years ?? 5) === years;
                        return (
                          <button
                            key={years}
                            type="button"
                            className={`subtab ${selected ? 'on' : ''}`}
                            aria-pressed={selected}
                            onClick={() => scheduleCostSave('amort_years', years, true)}
                          >
                            {years}年
                          </button>
                        );
                      })}
                    </div>
                    <div className="muted small" id="a-cost-status" role="status">
                      {costStatus}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="a-grid-2">
              <div className="a-card" id="a-cost-compare">
                <div className="panel-head" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <h3 className="panel-title">运力池单机 vs 农户单机基准对照</h3>
                  {droneEconomics.length > 0 && (
                    <select
                      aria-label="选择对比单机"
                      value={pickedCompareDrone?.droneId || ''}
                      onChange={(e) => setCompareDroneId(e.target.value)}
                      style={{
                        background: 'rgba(13, 30, 48, 0.9)',
                        color: '#eaf6ff',
                        border: '1px solid rgba(80, 175, 235, 0.38)',
                        borderRadius: 6,
                        padding: '3px 8px',
                        fontSize: 11.5,
                      }}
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
                  <>
                    <div className="muted small" style={{ marginBottom: 6 }}>
                      对比 <b>{pickedCompareDrone.droneId}</b>（{pickedCompareDrone.model}）接入平台后架次增长带来的规模降本效果：
                      当前本年 <b>{pickedCompareDrone.yearSorties} 架次</b>，年度总成本 ¥{fmt(pickedCompareDrone.annualTotalCost, 2)}，
                      营收 ¥{fmt(pickedCompareDrone.yearRevenue, 2)}，毛利{' '}
                      <b style={{ color: pickedCompareDrone.yearProfit >= 0 ? '#2be08a' : '#ff7b88' }}>
                        {pickedCompareDrone.yearProfit < 0 ? '−' : ''}¥{fmt(Math.abs(pickedCompareDrone.yearProfit), 2)}
                      </b>
                      ；下一单动态成本 ¥{fmt(pickedCompareDrone.nextSortieCost, 2)}/次。
                    </div>
                    <div className="a-grid-2" style={{ gap: 8 }}>
                      <div>
                        <DroneScaleCompareSvg
                          drone={pickedCompareDrone}
                          farmerPerTripCost={analytics?.perTripCost || 904.57}
                          farmerTrips={analytics?.trips || 42}
                          farmerAnnualTotal={analytics?.fixedTotal || 37992}
                          revenuePerTrip={analytics?.revenueTrip || 260}
                          mode="unit_cost"
                          w={240}
                          h={136}
                        />
                      </div>
                      <div>
                        <DroneScaleCompareSvg
                          drone={pickedCompareDrone}
                          farmerPerTripCost={analytics?.perTripCost || 904.57}
                          farmerTrips={analytics?.trips || 42}
                          farmerAnnualTotal={analytics?.fixedTotal || 37992}
                          revenuePerTrip={analytics?.revenueTrip || 260}
                          mode="profit"
                          w={240}
                          h={136}
                        />
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="muted small">暂无运力池单机数据</div>
                )}
              </div>

              <div className="a-card">
                <div className="panel-head">
                  <h3 className="panel-title">农户单机基准敏感性试算（仅预览）</h3>
                  <span className="badge info" id="a-sens-cost">
                    {sm ? `${fmt(sm.trips)} 架次/年 · 保本 ${sm.breakeven} 架次 · 试算 ¥${fmt(sm.perTripCost, 2)}/架次` : '暂无试算结果'}
                  </span>
                </div>
                <div className="muted small" style={{ marginBottom: 6 }}>
                  仅用于试算农户独自运营单机的保本与收益弹性，不影响平台真实盈利与 C 岗派单。
                </div>
                <div className="a-slider-row">
                  <span>电池价格波动</span>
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
                  <b id="sl-bat-v">
                    {sens.batteryDeltaPct > 0 ? '+' : ''}
                    {sens.batteryDeltaPct}%
                  </b>
                </div>
                <div className="a-slider-row">
                  <span>日均作业架次</span>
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
                  <b id="sl-trips-v">{sens.dailySorties} 架次/日</b>
                </div>
                <div className="a-slider-row">
                  <span>单票/单次定价</span>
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
                  <b id="sl-price-v">¥{sens.unitPrice}</b>
                </div>
                <div id="a-sens-chart">
                  <SensitivitySvg points={elast} w={420} h={125} />
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </>,
    boardEl
  );
}
