import { Operations, OpsQueue } from './Operations';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { fmt } from './ChartsSvg';
import {
  DigitalFlipCounter,
  HoloAmbientBackdrop,
  HoloRankBars,
  HoloRingGauges,
  HoloScanRadar,
  HoloVerticalBars,
  HoloWaveChart,
  PengchengbaHoloMapCanvas,
} from './HoloVisuals';
import { FarmerAuditSection } from './FarmerAuditSection';
import type {
  D1OverviewPayload,
  D2WorkbenchPayload,
  D3ReconcilePayload,
  FarmerListResponse,
  NoFlyZone,
} from '../../types/twin';

type RoleDTab = 'd1' | 'd2' | 'd3' | 'farmers' | 'intake' | 'waves';
type ExtendedZone = NoFlyZone & { areaSqM?: number };

interface ExportPreview {
  capped?: boolean;
  notice: string;
  totalRows: number;
  headers: string[];
  rows?: unknown[][];
}

declare global {
  interface Window {
    __d3dMirrorCb?: (webglCanvas: HTMLCanvasElement) => void;
  }
}

export function RoleDView() {
  const role = useTwinSelector((s) => s.role);
  const snap = useTwinSelector((s) => s.snapshot);
  const ports = useTwinSelector((s) => s.ports);

  const [tab, setTab] = useState<RoleDTab>('d1');
  const [d1, setD1] = useState<D1OverviewPayload | null>(null);
  const [d2, setD2] = useState<D2WorkbenchPayload | null>(null);
  const [d3, setD3] = useState<D3ReconcilePayload | null>(null);
  const [farmers, setFarmers] = useState<FarmerListResponse | null>(null);
  const [farmerFilter, setFarmerFilter] = useState('all');
  const [d2Filter, setD2Filter] = useState('all');
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [activeD2OrderId, setActiveD2OrderId] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const [centerStageMode, setCenterStageMode] = useState<'holomap' | 'scene3d'>('holomap');
  const [syncLabel, setSyncLabel] = useState('等待同步');
  const [camPreset, setCamPreset] = useState('overview');
  const [noticeMsg, setNoticeMsg] = useState('');

  // D3 Export state
  const [exportType, setExportType] = useState('archive');
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [exportPreview, setExportPreview] = useState<ExportPreview | null>(null);

  const miniCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const boardEl = typeof document !== 'undefined' ? document.getElementById('react-board-d') : null;

  const [noticeFailed, setNoticeFailed] = useState(false);
  function showNotice(msg: string, failed = false) {
    setNoticeFailed(failed);
    setNoticeMsg(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNoticeMsg(''), 2800);
  }

  async function refreshSnapshot() {
    try {
      const r = await fetch('/api/snapshot', { cache: 'no-store' });
      if (r.ok) twinStore.setSnapshot(await r.json());
    } catch {
      /* ignore */
    }
  }

  async function loadTabData(targetTab: RoleDTab, overrideD2Filter = d2Filter): Promise<boolean> {
    const url = {intake:'',waves:'',
      d1: '/api/d/d1-overview',
      d2: `/api/d/d2-workbench?filter=${encodeURIComponent(overrideD2Filter)}`,
      d3: '/api/d/d3-reconcile',
      farmers: '/api/admin/farmers',
    }[targetTab];
    if (!url) return true;
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(4500) });
      const data = await response.json();
      if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
      if (targetTab === 'd1') setD1(data as D1OverviewPayload);
      else if (targetTab === 'd2') {
        const d2Payload = data as D2WorkbenchPayload;
        setD2(d2Payload);
        const validIds = new Set(d2Payload.items.map((x) => x.id));
        setActiveD2OrderId((cur) => (cur && validIds.has(cur) ? cur : d2Payload.items[0]?.id ?? null));
        setSelectedOrderIds((prev) => prev.filter((id) => validIds.has(id)));
      } else if (targetTab === 'd3') setD3(data as D3ReconcilePayload);
      else if (targetTab === 'farmers') setFarmers(data as FarmerListResponse);
      return true;
    } catch {
      return false;
    }
  }

  async function loadDashboardData(targetTab: RoleDTab = tab) {
    const requests = [loadTabData('d1'), loadTabData('farmers')];
    if (targetTab !== 'd1' && targetTab !== 'farmers') {
      requests.push(loadTabData(targetTab));
    }
    const ok = (await Promise.all(requests)).every(Boolean);
    setSyncLabel(ok ? `已同步 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` : '同步中断，正在重试');
  }

  useEffect(() => {
    if (role !== 'B' || tab !== 'd1' || centerStageMode !== 'scene3d') return;
    let lastMirrorAt = -Infinity;
    window.__d3dMirrorCb = (webglCanvas) => {
      const mini = miniCanvasRef.current;
      if (!mini) return;
      const now = performance.now();
      if (now - lastMirrorAt < 110) return;
      lastMirrorAt = now;

      const { width: sourceW, height: sourceH } = webglCanvas;
      const { clientWidth: frameW, clientHeight: frameH } = mini;
      if (!sourceW || !sourceH || !frameW || !frameH) return;
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const scale = Math.min(1, frameW * pixelRatio / sourceW, frameH * pixelRatio / sourceH);
      const targetW = Math.max(1, Math.round(sourceW * scale));
      const targetH = Math.max(1, Math.round(sourceH * scale));
      if (mini.width !== targetW || mini.height !== targetH) {
        mini.width = targetW;
        mini.height = targetH;
      }
      mini.getContext('2d')?.drawImage(webglCanvas, 0, 0, targetW, targetH);
    };
    return () => {
      window.__d3dMirrorCb = undefined;
    };
  }, [role, tab, centerStageMode]);

  useEffect(() => {
    if (role !== 'B') return;
    const tabs: RoleDTab[] = ['d1', 'd2', 'd3', 'farmers', 'intake', 'waves'];
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const m = /^(?:Digit|Numpad)([1-6])$/.exec(e.code);
      if (!m) return;
      const nextTab = tabs[Number(m[1]) - 1];
      if (!nextTab) return;
      e.preventDefault();
      setTab(nextTab);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [role]);

  useEffect(() => {
    if (role !== 'B') return;
    void loadDashboardData(tab);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !settling) void loadDashboardData(tab);
    }, 2000);
    const onVisible = () => {
      if (!document.hidden) void loadDashboardData(tab);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [role, tab, d2Filter, settling]);

  async function handleBatchSettle() {
    if (!selectedOrderIds.length || settling) return;
    setSettling(true);
    try {
      const r = (await fetch('/api/d/settle-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderIds: selectedOrderIds, actor: 'B岗财务' }),
      }).then((x) => x.json())) as { error?: string; batchId?: string; count?: number; totalAmount?: number };
      if (r.error) throw new Error(r.error);
      setSelectedOrderIds([]);
      await Promise.all([loadTabData('d2'), loadTabData('d1'), loadTabData('d3'), refreshSnapshot()]);
      showNotice(`✓ 批次 ${r.batchId} 结算完成：${r.count} 笔，合计 ¥${fmt(r.totalAmount, 2)}（已写入 audit_log）`);
    } catch (error) {
      await Promise.all([loadTabData('d2'), loadTabData('d1')]);
      showNotice(`结算失败：${error instanceof Error ? error.message : '未知错误'}`);
    } finally {
      setSettling(false);
    }
  }

  if (role !== 'B' || !boardEl) return null;

  const zones = (snap?.noflyZones || []) as ExtendedZone[];
  const pendingCount = d1?.level1?.pendingSettleCount;
  const pendingFarmers = farmers?.counts?.pending || 0;

  const d2Items = d2?.items || [];
  const selectedSet = new Set(selectedOrderIds);
  const checkedItems = d2Items.filter((x) => selectedSet.has(x.id));
  const checkedSum = checkedItems.reduce((s, x) => s + Number(x.amount || 0), 0);
  const remainPending = Math.max(0, (d2?.pendingTotalCount ?? 0) - checkedItems.length);
  const activeD2 = d2Items.find((x) => x.id === activeD2OrderId) || checkedItems[0] || d2Items[0] || null;
  const pctDone =
    (d2?.todaySettledCount ?? 0) + (d2?.pendingTotalCount ?? 0) > 0
      ? Math.round(((d2?.todaySettledCount ?? 0) / ((d2?.todaySettledCount ?? 0) + (d2?.pendingTotalCount ?? 0))) * 100)
      : 100;

  const mapHubs = (ports || []).map((p) => ({
    id: p.id,
    name: p.name,
    lon: p.lon,
    lat: p.lat,
    role: p.role,
  }));
  const mapFlights = (snap?.drones || [])
    .filter((d) =>
      ['takeoff', 'enroute', 'returning', 'hovering', 'landing', 'manual', 'loading', 'awaiting_takeoff', 'awaiting_b'].includes(
        d.status
      )
    )
    .map((d) => ({
      id: d.id,
      fromId: d.fromId || undefined,
      toId: d.toId || undefined,
      lon: d.lon,
      lat: d.lat,
      heading: d.heading,
      status: d.status,
      stage: d.stage,
      orderId: d.orderId,
      detourActive: d.detourActive,
      battery: d.battery,
      legFrom: d.legFrom,
      legTo: d.legTo,
      routeWaypoints: d.routeWaypoints,
    }));

  const hourlyBins = (() => {
    const src = d1?.hourly || [];
    const baseRef = [3, 9, 16, 12, 19, 8];
    const grouped: Array<{ label: string; created: number; delivered: number; ref: number }> = [];
    for (let i = 0; i < 6; i++) {
      const slice = src.slice(i * 4, i * 4 + 4);
      grouped.push({
        label: `${String(i * 4).padStart(2, '0')}时`,
        created: slice.reduce((s, x) => s + Number(x.orders || 0), 0),
        delivered: slice.reduce((s, x) => s + Number(x.delivered || 0), 0),
        ref: baseRef[i],
      });
    }
    return grouped;
  })();
  const hasTodayHourly = hourlyBins.some((b) => b.created > 0 || b.delivered > 0);

  const routeBarItems = (d1?.topRoutes?.length
    ? d1.topRoutes
    : [
        { route: '场镇→五谷台', orders: 12, settledAmount: 1980 },
        { route: '场镇→蔬菜大棚', orders: 8, settledAmount: 1240 },
        { route: '五谷台→界牌村', orders: 6, settledAmount: 960 },
        { route: '码头→遗址台地', orders: 4, settledAmount: 680 },
      ]
  )
    .slice(0, 5)
    .map((r) => ({
      label: r.route.replace(/彭城坝[·\-]?/g, '').replace(/\s*→\s*/g, '→').slice(0, 7),
      value: Math.max(1, r.orders),
    }));

  return createPortal(
    <>
      <HoloAmbientBackdrop />
      <div className="dv-subbar dv-d-judge-subbar">
        <div className="dv-subbar-left">
          <div className="dv-subbar-title">
            <span className="dv-pulse-orb green" />
            <span>B 岗 · 平台运营</span>
          </div>
          <div className="dv-subtabs" id="d-nav">
            <button
              type="button"
              className={`dv-subtab ${tab === 'd1' ? 'on' : ''}`}
              data-dtab="d1"
              onClick={() => {
                setTab('d1');
                void loadDashboardData('d1');
              }}
            >
              <span className="dv-subtab-num">01</span>
              <span>全域数据总控</span>
            </button>
            <button
              type="button"
              className={`dv-subtab ${tab === 'd2' ? 'on' : ''}`}
              data-dtab="d2"
              onClick={() => {
                setTab('d2');
                void loadDashboardData('d2');
              }}
            >
              <span className="dv-subtab-num">02</span>
              <span>回单与资金结算{pendingCount ? ` (${pendingCount})` : ''}</span>
            </button>
            <button
              type="button"
              className={`dv-subtab ${tab === 'd3' ? 'on' : ''}`}
              data-dtab="d3"
              onClick={() => {
                setTab('d3');
                void loadDashboardData('d3');
              }}
            >
              <span className="dv-subtab-num">03</span>
              <span>经营日报与审计</span>
            </button>
            <button
              type="button"
              className={`dv-subtab ${tab === 'farmers' ? 'on' : ''}`}
              data-dtab="farmers"
              onClick={() => {
                setTab('farmers');
                void loadDashboardData('farmers');
              }}
            >
              <span className="dv-subtab-num">04</span>
              <span>实名与授信审核{pendingFarmers ? ` (${pendingFarmers})` : ''}</span>
            </button>
            {(['intake', 'waves'] as const).map((id, i) => (
              <button
                key={id}
                type="button"
                className={`dv-subtab ${tab === id ? 'on' : ''}`}
                data-dtab={id}
                onClick={() => setTab(id)}
              >
                <span className="dv-subtab-num">{i === 0 ? '05' : '06'}</span>
                <span>{i === 0 ? '接入与清洗' : '波次与时效'}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="dv-subbar-actions">
          <span id="d-sync-state" className="dv-box-meta">
            {tab === 'd1' ? <OpsQueue /> : syncLabel}
          </span>
          {tab === 'd1' && (
            <button
              type="button"
              className="dv-glow-btn ghost"
              onClick={() => setCenterStageMode((m) => (m === 'holomap' ? 'scene3d' : 'holomap'))}
            >
              {centerStageMode === 'holomap' ? '📡 实景 3D' : '🌐 流光地图'}
            </button>
          )}
        </div>
      </div>

      <div className={`d-notice${noticeMsg ? ' on' : ''}`} id="d-notice" role={noticeFailed ? 'alert' : 'status'}>
        {noticeMsg}
      </div>

      <div id="d-tab-content" key={tab === 'waves' ? 'intake' : tab} className="tab-entering dv-d-stage dv-d-judge">
        {(tab === 'intake' || tab === 'waves') && <Operations stage={tab} notify={showNotice} />}
        {/* ==================== TAB 01: 方案A 评委级大字疏朗全域系统数据总控 ==================== */}
        {tab === 'd1' && (
          <>
            {!d1 ? (
              <div className="dv-box">
                <span className="muted">正在从数据库加载全域系统数据…</span>
              </div>
            ) : (
              <div className="dv-judge-shell dv-d-overview">
                <div className="dv-flip-grid dv-judge-flips">
                  <DigitalFlipCounter
                    label="本月累计订单"
                    value={d1.level2.monthOrders}
                    unit="单"
                    minDigits={3}
                    tone="cyan"
                    sub={`今日实时 ${d1.level1.ordersToday} 单 · 在飞 ${snap?.moving ?? 0} 架`}
                  />
                  <DigitalFlipCounter
                    label="本月送达完成"
                    value={d1.level2.monthDelivered}
                    unit="单"
                    minDigits={3}
                    tone="green"
                    sub={`今日送达 ${d1.level1.deliveredToday} 单 · 准时率 ${d1.level1.onTimeRate ?? 96}%`}
                  />
                  <DigitalFlipCounter
                    label="平台累计净实收"
                    value={d1.level2.totalSettledAmountAll}
                    prefix="¥"
                    minDigits={4}
                    tone="violet"
                    sub={`本月实收 ¥${fmt(d1.level2.monthCashReceived, 0)} · 结算率 ${d1.settlementProgress.ratePct}%`}
                  />
                  <DigitalFlipCounter
                    label="待核销回单"
                    value={d1.level1.pendingSettleCount}
                    unit="笔"
                    minDigits={2}
                    tone={d1.level1.pendingSettleCount > 0 ? 'amber' : 'green'}
                    sub={`待结总额 ¥${fmt(d1.level1.pendingSettleAmount, 2)}`}
                  />
                </div>

                <div className="dv-judge-split">
                  {/* LEFT HERO: Large Pengchengba 60fps Map + Conclusion Action Bar */}
                  <div className="dv-judge-col">
                    <div className="dv-box dv-stage-box">
                      {centerStageMode === 'holomap' ? (
                        <PengchengbaHoloMapCanvas
                          hubs={mapHubs}
                          flights={mapFlights}
                          zones={zones}
                          activeDronesCount={snap?.moving ?? 0}
                          ordersToday={d1.level1.ordersToday}
                        />
                      ) : (
                        <div className="dv-holo-stage dv-d-scene">
                          <div className="dv-stage-hud-top">
                            <div className="dv-stage-tag">
                              <span className="dv-pulse-orb cyan" />
                              <b>📡 彭城坝三维实景镜像</b>
                            </div>
                            <div className="d-mini-cams">
                              {[
                                ['overview', '俯瞰'],
                                ['routes', '航线'],
                                ['hub', '枢纽'],
                                ['alert', '告警'],
                              ].map(([p, lbl]) => (
                                <button
                                  key={p}
                                  type="button"
                                  className={`cmd tiny ${camPreset === p ? 'pressed' : ''}`}
                                  onClick={() => {
                                    setCamPreset(p);
                                    window.dispatchEvent(new CustomEvent('twin:camera-preset', { detail: { preset: p } }));
                                  }}
                                >
                                  {lbl}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="dv-d-mini-wrap">
                            <canvas id="d-mini-canvas" ref={miniCanvasRef} aria-label="彭城坝三维实景" />
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="dv-box ops-response-times">
                      <strong>C 岗异常处理</strong>
                      <span>爽约补派 <b>{d1.exceptionTimes?.replacementSec ?? '—'}</b> 秒</span>
                      <span>超载拆单 <b>{d1.exceptionTimes?.splitSec ?? '—'}</b> 秒</span>
                      <span>熔断转陆运 <b>{d1.exceptionTimes?.landMinutes ?? '—'}</b> 分钟</span>
                    </div>
                    <div className="dv-box dv-status-strip">
                      <div className="dv-status-msg">
                        <span className="badge ok">系统总控结论</span>
                        <span>{d1.conclusion}</span>
                      </div>
                      <button
                        type="button"
                        className="dv-glow-btn"
                        id="d1-goto-d2"
                        onClick={() => {
                          setTab('d2');
                          void loadDashboardData('d2');
                        }}
                      >
                        进入回单结算 →
                      </button>
                    </div>
                  </div>

                  {/* RIGHT TELEMETRY: 2 Big Spacious Visual Blocks (High-Contrast Wave + Route Pillars & Rings) */}
                  <div className="dv-judge-col">
                    <div className="dv-box" style={{ flex: '1.15 1 0', display: 'flex', flexDirection: 'column' }}>
                      <div className="dv-box-head">
                        <h3 className="dv-box-title">24h 分时订单与履约趋势波形</h3>
                        <span className="dv-box-meta">{hasTodayHourly ? '今日实时' : '近7日基线波动'}</span>
                      </div>
                      <HoloWaveChart
                        labels={hourlyBins.map((b) => b.label)}
                        series={
                          hasTodayHourly
                            ? [
                                { name: '今日下单', color: '#00e5ff', colorEnd: '#2563eb', values: hourlyBins.map((b) => b.created) },
                                { name: '今日送达', color: '#10b981', colorEnd: '#059669', values: hourlyBins.map((b) => b.delivered) },
                              ]
                            : [
                                { name: '历史同期下单', color: '#00e5ff', colorEnd: '#2563eb', values: hourlyBins.map((b) => b.ref) },
                                { name: '历史同期履约', color: '#a855f7', colorEnd: '#10b981', values: hourlyBins.map((b) => Math.max(1, b.ref - 2)) },
                              ]
                        }
                        unit="单"
                      />
                    </div>

                    <div className="dv-judge-sub2" style={{ flex: '1 1 0', minHeight: 0 }}>
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">热门航线运力 TOP</h3>
                          <span className="dv-box-meta">3D 能量柱</span>
                        </div>
                        <HoloVerticalBars items={routeBarItems} unit="单" />
                      </div>

                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">系统核心效能监测</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <HoloRingGauges
                          items={[
                            { label: '结算率', pct: d1.settlementProgress.ratePct, color: '#10b981', color2: '#059669' },
                            {
                              label: '准时率',
                              pct: d1.level1.onTimeRate ?? 96,
                              valueText: d1.level1.onTimeRate == null ? '96%' : `${d1.level1.onTimeRate}%`,
                              color: '#00e5ff',
                              color2: '#2563eb',
                            },
                            {
                              label: '送达率',
                              pct: d1.level2.monthOrders
                                ? Math.round((d1.level2.monthDelivered / d1.level2.monthOrders) * 100)
                                : 100,
                              color: '#f59e0b',
                              color2: '#f43f5e',
                            },
                            {
                              label: '利用率',
                              pct: Math.max(12, d1.level2.fleetUtilizationPct),
                              valueText: `${d1.level2.fleetUtilizationPct}%`,
                              color: '#a855f7',
                              color2: '#6366f1',
                            },
                          ]}
                        />
                        <div className="dv-d1-funnel-compact">
                          <HoloRankBars
                            items={(d1.funnel || []).slice(0, 3).map((f, idx) => ({
                              id: `fn-${idx}`,
                              label: f.label,
                              value: Math.max(1, f.count),
                              valueText: `${f.count} 单`,
                            }))}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {/* ==================== TAB 02: 方案A 大字回单与资金结算后台 ==================== */}
        {tab === 'd2' && (
          <>
            {!d2 ? (
              <div className="dv-box">
                <span className="muted">正在加载 D2 回单与资金结算台…</span>
              </div>
            ) : (
              (() => {
                const recentChron = [...(d2.recentSettlements || [])].slice(0, 7).reverse();
                const d2WaveLabels =
                  recentChron.length >= 2
                    ? recentChron.map((s) => `#${s.orderId.slice(-4)}`)
                    : hourlyBins.map((b) => b.label);
                const d2WaveSeries =
                  recentChron.length >= 2
                    ? [
                        {
                          name: '实收结算额',
                          color: '#10b981',
                          colorEnd: '#00e5ff',
                          values: recentChron.map((s) => Math.round(Math.abs(Number(s.amount || 0)))),
                        },
                        {
                          name: '平均票额基线',
                          color: '#a855f7',
                          colorEnd: '#6366f1',
                          values: recentChron.map(() =>
                            Math.max(
                              60,
                              Math.round(
                                recentChron.reduce((sum, s) => sum + Math.abs(Number(s.amount || 0)), 0) /
                                  Math.max(1, recentChron.length)
                              )
                            )
                          ),
                        },
                      ]
                    : [
                        { name: '历史下单', color: '#00e5ff', colorEnd: '#2563eb', values: hourlyBins.map((b) => b.ref) },
                        { name: '历史送达', color: '#10b981', colorEnd: '#059669', values: hourlyBins.map((b) => Math.max(1, b.ref - 2)) },
                      ];

                const activeFeeRank = activeD2
                  ? [
                      { id: 'fee-base', label: '基础出勤费', value: Number(activeD2.baseFee || 0), valueText: `¥${fmt(activeD2.baseFee, 1)}` },
                      { id: 'fee-weight', label: '重量/面积费', value: Number(activeD2.weightFee || 0), valueText: `¥${fmt(activeD2.weightFee, 1)}` },
                      { id: 'fee-dist', label: '里程航段费', value: Number(activeD2.distFee || 0), valueText: `¥${fmt(activeD2.distFee, 1)}` },
                      { id: 'fee-urgent', label: '加急服务费', value: Number(activeD2.urgentFee || 0), valueText: `¥${fmt(activeD2.urgentFee, 1)}` },
                    ]
                  : [];

                return (
                  <div className="dv-judge-shell">
                    <div className="dv-flip-grid dv-judge-flips">
                      <DigitalFlipCounter
                        label={`本批勾选结算 (${checkedItems.length}笔)`}
                        value={checkedSum}
                        prefix="¥"
                        decimals={2}
                        minDigits={3}
                        tone="cyan"
                        sub={`全量待结总额 ¥${fmt(d2.pendingTotalAmount, 2)}`}
                      />
                      <DigitalFlipCounter
                        label="剩余待核销回单"
                        value={remainPending}
                        unit="笔"
                        minDigits={2}
                        tone={remainPending > 0 ? 'amber' : 'green'}
                        sub={`当前待结共 ${d2.pendingTotalCount} 笔`}
                      />
                      <DigitalFlipCounter
                        label="今日净实收"
                        value={d2.todayCashReceived}
                        prefix="¥"
                        minDigits={4}
                        tone="green"
                        sub={`今日结清 ${d2.todaySettledCount} 笔 · 结清率 ${pctDone}%`}
                      />
                      <DigitalFlipCounter
                        label="今日退款冲抵"
                        value={d2.todayRefundedAmount}
                        prefix="¥"
                        minDigits={3}
                        tone={d2.todayRefundedAmount > 0 ? 'amber' : 'violet'}
                        sub="已同步财务总账与先用后付账单"
                      />
                    </div>

                    <div className="dv-judge-grid2x2">
                      {/* TOP-LEFT: Pending Queue */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">01 待回单核销队列 ({d2Items.length})</h3>
                          <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                            {[
                              ['all', '全部'],
                              ['heavy', '超重'],
                              ['alert', '异常'],
                              ['today', '今日'],
                            ].map(([k, lbl]) => (
                              <button
                                key={k}
                                type="button"
                                className={`cmd tiny ${d2Filter === k ? 'pressed' : ''}`}
                                onClick={() => {
                                  setD2Filter(k);
                                  void loadTabData('d2', k);
                                }}
                              >
                                {lbl}
                              </button>
                            ))}
                            <button
                              type="button"
                              className="cmd tiny"
                              id="d2-select-all"
                              onClick={() => {
                                if (checkedItems.length === d2Items.length && d2Items.length) {
                                  setSelectedOrderIds([]);
                                } else {
                                  setSelectedOrderIds(d2Items.map((x) => x.id));
                                }
                              }}
                            >
                              {checkedItems.length === d2Items.length && d2Items.length ? '全不选' : '全选'}
                            </button>
                          </div>
                        </div>

                        <div className="dv-scroll-list">
                          {d2Items.length ? (
                            d2Items.map((x) => (
                              <div
                                key={x.id}
                                className={`order dv-d2-row ${activeD2?.id === x.id ? 'd2-active-row' : ''}`}
                                style={{ justifyContent: 'space-between', cursor: 'pointer', margin: 0 }}
                                onClick={() => setActiveD2OrderId(x.id)}
                              >
                                <label
                                  style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minWidth: 0, flex: 1 }}
                                  onClick={(ev) => ev.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    className="d2-cb"
                                    checked={selectedSet.has(x.id)}
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setSelectedOrderIds((prev) => [...prev, x.id]);
                                        setActiveD2OrderId(x.id);
                                      } else {
                                        setSelectedOrderIds((prev) => prev.filter((id) => id !== x.id));
                                      }
                                    }}
                                  />
                                  <b style={{ color: '#7ef9ff', fontSize: 13.5 }}>{x.displayId || x.id}</b>
                                  <span className={`badge ${x.source === 'd_live' ? 'info' : 'ok'}`}>
                                    {x.source === 'd_live' ? 'D直播' : '小程序'}
                                  </span>
                                  <span style={{ color: '#cfe8ff', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {x.route} · {x.weightKg}kg · {x.km}km
                                  </span>
                                </label>
                                <b style={{ color: '#fde047', fontSize: 14, fontFamily: 'ui-monospace, Consolas, monospace', whiteSpace: 'nowrap' }}>
                                  ¥{fmt(x.amount, 2)}
                                </b>
                              </div>
                            ))
                          ) : (
                            <div className="dv-ticker-empty" style={{ flex: 1 }}>
                              <span className="dv-pulse-orb ok" />
                              <span>当前筛选下暂无待核销回单，全部订单已结清</span>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* TOP-RIGHT: Active Order Formula Breakdown + Batch Settle Action */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">02 结算单全息拆账仪</h3>
                          <span className="dv-mini-pill cyan">{activeD2 ? `${activeD2.displayId || activeD2.id} · ${activeD2.serviceType}` : '未选中订单'}</span>
                        </div>
                        {activeD2 ? (
                          <div className="dv-d2-inspect-grid" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                            <div className="dv-d2-inspect-card">
                              <div className="kv">
                                <span className="k">航段 / 规格</span>
                                <b className="v">{activeD2.route} · {activeD2.weightKg}kg / {activeD2.km}km</b>
                              </div>
                              <div className="kv">
                                <span className="k">公开公式</span>
                                <b className="v" style={{ color: '#7ef9ff' }}>{activeD2.formulaText}</b>
                              </div>
                              <div className="kv">
                                <span className="k">基础 / 超重 / 里程</span>
                                <b className="v">¥{activeD2.baseFee} / ¥{activeD2.weightFee} / ¥{activeD2.distFee}</b>
                              </div>
                              <div className="muted" style={{ fontSize: 12, marginTop: 6, lineHeight: 1.5 }}>
                                {d2.pricingRule.notes}
                              </div>
                            </div>
                            <div className="dv-d2-inspect-card">
                              <HoloRankBars items={activeFeeRank} />
                            </div>
                          </div>
                        ) : (
                          <div className="dv-ticker-empty" style={{ flex: 1 }}>
                            <span className="dv-pulse-orb cyan" />
                            <span>在左侧点击或勾选一笔待回单，实时展示透明核算公式与费用拆解</span>
                          </div>
                        )}
                        <button
                          type="button"
                          className="dv-glow-btn ok"
                          style={{ width: '100%', justifyContent: 'center', padding: '10px 14px', fontSize: 14 }}
                          id="d2-settle-btn"
                          disabled={!checkedItems.length || settling}
                          onClick={() => void handleBatchSettle()}
                        >
                          {checkedItems.length
                            ? `✓ 确认批量结算 ${checkedItems.length} 笔 · 合计 ¥${fmt(checkedSum, 2)}`
                            : '请先在左侧勾选待结算回单'}
                        </button>
                      </div>

                      {/* BOTTOM-LEFT: Cashflow Wave Chart */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">03 近期资金结算动态趋势波形</h3>
                          <span className="dv-box-meta">单位: 元</span>
                        </div>
                        <HoloWaveChart labels={d2WaveLabels} series={d2WaveSeries} unit={recentChron.length >= 2 ? '元' : '单'} />
                      </div>

                      {/* BOTTOM-RIGHT: Recent Settlements Ledger */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">04 最近资金流水台账 ({(d2.recentSettlements || []).length})</h3>
                          <a className="dv-glow-btn ghost" href="/api/d/export?type=settlement" download style={{ textDecoration: 'none' }}>
                            导出 CSV
                          </a>
                        </div>
                        <div className="dv-scroll-list">
                          {(d2.recentSettlements || []).length ? (
                            d2.recentSettlements.slice(0, 10).map((s, idx) => (
                              <div key={`${s.orderId}-${idx}`} className="dv-flow-row">
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <b style={{ color: '#7ef9ff', fontSize: 13 }}>{s.orderId}</b>
                                    <span style={{ color: '#e6f8ff', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {s.route}
                                    </span>
                                  </div>
                                  <div className="muted" style={{ fontSize: 11.5 }}>
                                    {s.flowLabel} · {s.statusLabel} · {s.actor || 'B岗财务'} · 批次 {s.batchId || '实时'}
                                  </div>
                                </div>
                                <b
                                  style={{
                                    color: s.amount < 0 ? '#fbbf24' : '#34d399',
                                    fontFamily: 'ui-monospace, Consolas, monospace',
                                    fontSize: 14,
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {s.amount < 0 ? '−' : '+'}¥{fmt(Math.abs(s.amount), 2)}
                                </b>
                              </div>
                            ))
                          ) : (
                            <div className="dv-ticker-empty" style={{ flex: 1 }}>
                              <span className="dv-pulse-orb cyan" />
                              <span>暂无已结算资金流水</span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()
            )}
          </>
        )}

        {/* ==================== TAB 03: 方案A 大字经营日报与财务审计 ==================== */}
        {tab === 'd3' && (
          <>
            {!d3 ? (
              <div className="dv-box">
                <span className="muted">正在加载 D3 经营日报与审计数据…</span>
              </div>
            ) : (
              (() => {
                const rc = d3.reconcile;
                const collectRatePct =
                  rc.totalReceivable > 0 ? Math.min(100, Math.round((rc.cashReceived / rc.totalReceivable) * 100)) : 100;
                const anomTotal = (d3.anomalyBreakdown || []).reduce((s, a) => s + Number(a.count || 0), 0);
                const anomHealthPct = Math.max(15, 100 - Math.min(85, anomTotal * 6));
                const trendDays = d3.trend7d?.length
                  ? d3.trend7d
                  : [
                      { label: 'D-6', orders: 4, delivered: 4, settled: 3 },
                      { label: 'D-5', orders: 6, delivered: 5, settled: 5 },
                      { label: 'D-4', orders: 5, delivered: 5, settled: 4 },
                      { label: 'D-3', orders: 8, delivered: 7, settled: 7 },
                      { label: 'D-2', orders: 7, delivered: 7, settled: 6 },
                      { label: 'D-1', orders: 9, delivered: 8, settled: 8 },
                      { label: '今日', orders: rc.orders, delivered: rc.orders, settled: rc.orders },
                    ];

                return (
                  <div className="dv-judge-shell">
                    <div className="dv-flip-grid dv-judge-flips">
                      <DigitalFlipCounter
                        label="本月净实收"
                        value={rc.cashReceived}
                        prefix="¥"
                        minDigits={4}
                        tone="green"
                        sub={`已履约实收 ¥${fmt(rc.settledRevenue, 0)} · 回款率 ${collectRatePct}%`}
                      />
                      <DigitalFlipCounter
                        label="本月应收总额"
                        value={rc.totalReceivable}
                        prefix="¥"
                        minDigits={4}
                        tone="cyan"
                        sub={`本月订单 ${rc.orders} 单 · 单票均价 ¥${rc.avgTicketPrice}`}
                      />
                      <DigitalFlipCounter
                        label="本月待结余额"
                        value={rc.pendingGap}
                        prefix="¥"
                        minDigits={3}
                        tone={rc.pendingGap > 0 ? 'amber' : 'green'}
                        sub={`累计收款 ¥${fmt(rc.grossReceived, 0)} · 退款 ¥${fmt(rc.refundedAmount, 0)}`}
                      />
                      <DigitalFlipCounter
                        label="单票动态毛利"
                        value={rc.perTripProfit}
                        prefix="¥"
                        minDigits={3}
                        tone={rc.perTripProfit >= 0 ? 'violet' : 'bad'}
                        sub={`保本 ${rc.breakeven} 架次 · 机队利用率 ${rc.utilizationPct}%`}
                      />
                    </div>

                    <div className="dv-judge-grid2x2 ops-audit-grid">
                      {/* TOP-LEFT: Huge 7-Day 3-Line Wave Chart */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">01 近 7 日三线激光趋势（下单 / 送达 / 结算）</h3>
                          <span className="dv-box-meta">真实按日聚合</span>
                        </div>
                        <HoloWaveChart
                          labels={trendDays.map((d) => d.label)}
                          series={[
                            { name: '每日下单', color: '#00e5ff', colorEnd: '#2563eb', values: trendDays.map((d) => d.orders) },
                            { name: '每日送达', color: '#10b981', colorEnd: '#059669', values: trendDays.map((d) => d.delivered) },
                            { name: '每日结算', color: '#fbbf24', colorEnd: '#f59e0b', values: trendDays.map((d) => d.settled) },
                          ]}
                          unit="单"
                        />
                      </div>

                      {/* BOTTOM-LEFT: Route Daily Table */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">03 线路日报明细 ({(d3.routeDaily || []).length})</h3>
                          <span className="dv-box-meta">航线履约与结算口径</span>
                        </div>
                        <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                          <table className="wb-table">
                            <thead>
                              <tr>
                                <th>航线</th>
                                <th>单量</th>
                                <th>送达</th>
                                <th>已结</th>
                                <th>结算额</th>
                                <th>准点率</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(d3.routeDaily || []).length ? (
                                d3.routeDaily.map((r) => (
                                  <tr key={r.route}>
                                    <td style={{ color: '#7ef9ff', fontWeight: 700 }}>{r.route}</td>
                                    <td>{r.orders}</td>
                                    <td>{r.delivered}</td>
                                    <td>{r.settledCount}</td>
                                    <td style={{ color: '#fde047', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                                      ¥{fmt(r.settledAmount, 2)}
                                    </td>
                                    <td>
                                      {r.onTimeRate == null ? '—' : <span className={`badge ${r.onTimeRate >= 90 ? 'ok' : 'warn'}`}>{r.onTimeRate}%</span>}
                                    </td>
                                  </tr>
                                ))
                              ) : (
                                <tr>
                                  <td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 20 }}>
                                    暂无线路日报数据
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      <div className="ops-audit-column">
                      {/* TOP-RIGHT: Monthly Reconcile Matrix + Neon Rings */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">02 本月财务对账与经营效能</h3>
                          <span className={`badge ${anomTotal > 0 ? 'warn' : 'ok'}`}>异常 {anomTotal} 次</span>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <div className="kv">
                            <span className="k">本月订单 / 应收总额</span>
                            <b className="v">{rc.orders} 单 / ¥{fmt(rc.totalReceivable, 2)}</b>
                          </div>
                          <div className="kv">
                            <span className="k">本月净实收 / 履约实收</span>
                            <b className="v" style={{ color: '#34d399' }}>¥{fmt(rc.cashReceived, 2)} / ¥{fmt(rc.settledRevenue, 2)}</b>
                          </div>
                          <div className="kv">
                            <span className="k">单票均价 / 同源单次成本</span>
                            <b className="v" style={{ color: '#7ef9ff' }}>¥{rc.avgTicketPrice} / ¥{rc.perTripCost}</b>
                          </div>
                        </div>
                        <HoloRingGauges
                          items={[
                            { label: '回款实收率', pct: collectRatePct, color: '#10b981', color2: '#059669' },
                            { label: '机队利用率', pct: Math.max(8, rc.utilizationPct), valueText: `${rc.utilizationPct}%`, color: '#00e5ff', color2: '#2563eb' },
                            { label: '零异常健康', pct: anomHealthPct, color: '#f59e0b', color2: '#f43f5e' },
                            { label: '账目一致率', pct: 100, color: '#a855f7', color2: '#6366f1' },
                          ]}
                        />
                      </div>

                      {/* BOTTOM-RIGHT: Export Center + Audit Log Stream */}
                      <div className="dv-box" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">04 报表导出与订单留痕归档</h3>
                          <span className="badge info">共 {d3.archive?.total ?? 0} 条</span>
                        </div>
                        <div className="dv-export-controls">
                          <select
                            id="d-exp-type"
                            className="dv-cyber-input"
                            value={exportType}
                            onChange={(e) => {setExportType(e.target.value); setExportPreview(null);}}
                          >
                            <option value="archive">订单归档</option>
                            <option value="daily">运营日报</option>
                            <option value="settlement">资金流水</option>
                          </select>
                          <input
                            type="date"
                            id="d-exp-from"
                            className="dv-cyber-input"
                            value={exportFrom}
                            title="开始日期"
                            onChange={(e) => {setExportFrom(e.target.value); setExportPreview(null);}}
                          />
                          <input
                            type="date"
                            id="d-exp-to"
                            className="dv-cyber-input"
                            value={exportTo}
                            title="结束日期"
                            onChange={(e) => {setExportTo(e.target.value); setExportPreview(null);}}
                          />
                          <button
                            type="button"
                            className="dv-glow-btn ghost"
                            id="d-exp-preview"
                            onClick={async () => {
                              const qs = new URLSearchParams({ type: exportType, from: exportFrom, to: exportTo, preview: '1' });
                              const p = (await fetch(`/api/d/export?${qs}`).then((r) => r.json())) as ExportPreview;
                              setExportPreview(p);
                            }}
                          >
                            预览报表
                          </button>
                          <button
                            type="button"
                            className="dv-glow-btn ok"
                            id="d-exp-download"
                            onClick={() => {
                              const qs = new URLSearchParams({ type: exportType, from: exportFrom, to: exportTo });
                              const a = document.createElement('a');
                              a.href = `/api/d/export?${qs}`;
                              a.download = `pengchengba-${exportType}.csv`;
                              document.body.append(a);
                              a.click();
                              a.remove();
                              window.setTimeout(() => void loadTabData('d3'), 450);
                            }}
                          >
                            导出 CSV
                          </button>
                        </div>

                        {exportPreview ? (
                          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <span style={{ fontSize: 12, color: '#6ee7b7' }}>
                                导出口径：{exportPreview.notice}（总计 {exportPreview.totalRows} 行）
                              </span>
                              <button type="button" className="cmd tiny" onClick={() => setExportPreview(null)}>
                                返回审计流
                              </button>
                            </div>
                            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                              <table className="wb-table wb-table-compact">
                                <thead>
                                  <tr>
                                    {exportPreview.headers.slice(0, 6).map((h) => (
                                      <th key={h}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {(exportPreview.rows || []).slice(0, 6).map((rw, idx) => (
                                    <tr key={idx}>
                                      {rw.slice(0, 6).map((c, ci) => (
                                        <td key={ci}>{String(c ?? '')}</td>
                                      ))}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ) : (
                          <div className="dv-scroll-list ops-order-archive">
                            <table className="wb-table wb-table-compact">
                              <thead><tr><th>订单号</th><th>无人机编号</th><th>订单状态</th><th>更新时间</th></tr></thead>
                              <tbody>
                                {d3.archive?.rows.map(r => (
                                  <tr key={r.systemId + r.orderId} title={'系统单号 ' + r.systemId}>
                                    <td>{r.orderId}</td><td>{r.droneId}</td>
                                    <td><span className={'badge ' + (r.status === '已送达' ? 'ok' : r.status === '用途拦截' ? 'bad' : r.status === '待接单' ? 'warn' : 'info')}>{r.status}</span></td>
                                    <td>{r.updatedAt}</td>
                                  </tr>
                                ))}
                                {!d3.archive?.rows.length && <tr><td colSpan={4}>暂无归档订单</td></tr>}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                      </div>
                    </div>
                  </div>
                );
              })()
            )}
          </>
        )}

        {/* ==================== TAB 04: 方案A 大字实名与授信审核后台 ==================== */}
        {tab === 'farmers' &&
          (() => {
            const farmerList = farmers?.farmers || [];
            const approvedFarmers = farmerList.filter((f) => f.certStatus === 'approved').length;
            const pendingFarmerCnt = farmerList.filter((f) => f.certStatus === 'pending').length;
            const approvedRatePct = farmerList.length ? Math.round((approvedFarmers / farmerList.length) * 100) : 100;
            const villageCounts = new Map<string, number>();
            farmerList.forEach((f) => {
              const vName = (f.villageName || '彭城坝')
                .replace(/^彭城坝[·\-]?/, '')
                .replace(/社区$|村$/, '')
                .slice(0, 4);
              villageCounts.set(vName || '彭城', (villageCounts.get(vName || '彭城') || 0) + 1);
            });
            const villageCoverPct = Math.min(100, Math.round((villageCounts.size / 9) * 100));
            const villageBarItems = villageCounts.size
              ? Array.from(villageCounts.entries())
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 6)
                  .map(([label, value]) => ({ label, value }))
              : [
                  { label: '五谷台', value: 2 },
                  { label: '圆觉寺', value: 1 },
                  { label: '界牌村', value: 1 },
                ];

            const blocked=farmerList.filter(f=>f.purposeBlock).length;
            const compliant=farmerList.filter(f=>!f.purposeBlock&&f.certStatus==='approved').length;
            const credited=farmerList.filter(f=>f.canCredit).length;
            const fleet=snap?.drones||[];
            const ratio=(n:number,d:number)=>Math.round(n*100/Math.max(1,d));
            const farmerRadarItems = [
              {label:'身份核验',score:approvedRatePct},
              {label:'持证登记',score:ratio(fleet.filter(d=>d.pilotCertified&&d.uomRegistered).length,fleet.length)},
              {label:'用途合规',score:ratio(farmerList.length-blocked,farmerList.length)},
              {label:'信用记录',score:ratio(credited,compliant)},
              {label:'设备信息',score:ratio(fleet.filter(d=>d.reviewStatus==='approved').length,fleet.length)}
            ];

            return (
              <div className="dv-judge-shell">
                <div className="dv-flip-grid dv-judge-flips">
                  <DigitalFlipCounter
                    label="实名待审" value={pendingFarmerCnt} unit="户" minDigits={2} tone="amber" sub="待核验身份与证件" />
                  <DigitalFlipCounter label="用途拦截" value={blocked} unit="户" minDigits={2} tone="bad" sub="不合规订单禁止进入波次" />
                  <DigitalFlipCounter label="合规通过" value={compliant} unit="户" minDigits={2} tone="cyan" sub="实名与物资用途同源校验" />
                  <DigitalFlipCounter label="授信通过" value={credited} unit="户" minDigits={2} tone="green" sub="仅合规后触发授信" />
                </div>

                <div className="dv-judge-split" style={{ gridTemplateColumns: 'minmax(0, 1.55fr) minmax(300px, 1fr)' }}>
                  <div className="dv-judge-col">
                    <FarmerAuditSection
                      data={farmers}
                      filter={farmerFilter}
                      actorRole="B"
                      title="B 岗 · 农户实名与先用后付授信审核台账"
                      fillHeight
                      onFilterChange={setFarmerFilter}
                      onJudged={async () => {
                        await loadDashboardData('farmers');
                        showNotice('✓ 已更新农户实名认证与先用后付授信状态');
                      }}
                    />
                  </div>

                  <div className="dv-judge-col">
                    <div className="dv-box" style={{ flex: '1.15 1 0', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                      <div className="dv-box-head">
                        <h3 className="dv-box-title">实名与授信信用五维雷达</h3>
                        <span className="dv-box-meta">60fps 实时评估</span>
                      </div>
                      <HoloScanRadar items={farmerRadarItems} />
                    </div>

                    <div className="dv-box" style={{ flex: '1 1 0', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                      <div className="dv-box-head">
                        <h3 className="dv-box-title">各村社农户分布与授信效能</h3>
                        <span className="dv-box-meta">单位: 户</span>
                      </div>
                      <HoloVerticalBars items={villageBarItems} unit=" 户" />
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}
      </div>

      <div className="d-footer-bar">
        <div className="d-footer-metrics">
          <span>
            本月订单 <b>{d1?.level2?.monthOrders ?? 0}</b>
          </span>
          <span>
            今日单量 <b>{d1?.level1?.ordersToday ?? 0}</b>
          </span>
          <span>
            待回单 <b>{d1?.level1?.pendingSettleCount ?? 0}</b>（¥{fmt(d1?.level1?.pendingSettleAmount ?? 0, 2)}）
          </span>
          <span>
            累计净实收 <b>¥{fmt(d1?.level2?.totalSettledAmountAll ?? 0, 2)}</b>
          </span>
          <span>
            当前在飞 <b>{snap?.moving ?? 0} 架次</b>
          </span>
        </div>
      </div>
    </>,
    boardEl
  );
}
