import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showAlert, showConfirm } from '../utils/dialog';
import { DonutSvg, Trend7dSvg, fmt } from './ChartsSvg';
import {
  DigitalFlipCounter,
  HoloAmbientBackdrop,
  HoloLiveTicker,
  HoloRankBars,
  HoloRingGauges,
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

type RoleDTab = 'd1' | 'd2' | 'd3' | 'zones' | 'farmers';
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
  const [exportType, setExportType] = useState('daily');
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [exportPreview, setExportPreview] = useState<ExportPreview | null>(null);

  // NFZ edit modal state
  const [editingZone, setEditingZone] = useState<ExtendedZone | null>(null);
  const [zoneName, setZoneName] = useState('');
  const [zoneRadius, setZoneRadius] = useState('160');
  const [zoneError, setZoneError] = useState('');

  const miniCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastMirrorAtRef = useRef(0);
  const noticeTimerRef = useRef<number | null>(null);
  const boardEl = typeof document !== 'undefined' ? document.getElementById('react-board-d') : null;

  function showNotice(msg: string) {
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
    const url = {
      d1: '/api/d/d1-overview',
      d2: `/api/d/d2-workbench?filter=${encodeURIComponent(overrideD2Filter)}`,
      d3: '/api/d/d3-reconcile',
      farmers: '/api/admin/farmers',
      zones: '',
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
    if (targetTab !== 'd1' && targetTab !== 'farmers' && targetTab !== 'zones') {
      requests.push(loadTabData(targetTab));
    }
    const ok = (await Promise.all(requests)).every(Boolean);
    setSyncLabel(ok ? `已同步 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` : '同步中断，正在重试');
  }

  // Register 1/6 3D preview mirror callback when Role D D1 tab is active
  useEffect(() => {
    window.__d3dMirrorCb = (webglCanvas: HTMLCanvasElement) => {
      if (role !== 'D' || tab !== 'd1') return;
      const now = performance.now();
      if (now - lastMirrorAtRef.current < 110) return;
      lastMirrorAtRef.current = now;
      const mini = miniCanvasRef.current;
      if (!mini || !webglCanvas || !webglCanvas.width || !webglCanvas.height) return;
      const targetW = Math.max(240, Math.round((mini.clientWidth || 256) * 1.5));
      const targetH = Math.max(120, Math.round((mini.clientHeight || 136) * 1.5));
      if (mini.width !== targetW || mini.height !== targetH) {
        mini.width = targetW;
        mini.height = targetH;
      }
      const ctx = mini.getContext('2d');
      if (ctx) {
        const srcRatio = webglCanvas.width / webglCanvas.height;
        const dstRatio = mini.width / mini.height;
        let sx = 0;
        let sy = 0;
        let sw = webglCanvas.width;
        let sh = webglCanvas.height;
        if (srcRatio > dstRatio) {
          sw = sh * dstRatio;
          sx = (webglCanvas.width - sw) * 0.5;
        } else {
          sh = sw / dstRatio;
          sy = (webglCanvas.height - sh) * 0.5;
        }
        ctx.drawImage(webglCanvas, sx, sy, sw, sh, 0, 0, mini.width, mini.height);
      }
    };
    return () => {
      window.__d3dMirrorCb = undefined;
    };
  }, [role, tab]);

  // Initial load & polling while Role D active
  useEffect(() => {
    if (role !== 'D') return;
    void loadDashboardData(tab);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !settling) void loadDashboardData(tab);
    }, 2000);
    const onVisible = () => {
      if (!document.hidden) void loadDashboardData(tab);
    };
    const onNfzDone = () => {
      void refreshSnapshot();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('twin:nfz-done', onNfzDone);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('twin:nfz-done', onNfzDone);
    };
  }, [role, tab, d2Filter, settling]);

  async function handleBatchSettle() {
    if (!selectedOrderIds.length || settling) return;
    setSettling(true);
    try {
      const r = (await fetch('/api/d/settle-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderIds: selectedOrderIds, actor: 'D岗财务' }),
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
      showNotice(
        `✓ 已更新管控空域 ${editingZone.id}：「${data.zone?.name || trimmed}」${isPoly ? '' : `（${data.zone?.radiusM || radiusM}m）`}`
      );
    } catch (err) {
      setZoneError(err instanceof Error ? err.message : '保存失败');
    }
  }

  if (role !== 'D' || !boardEl) return null;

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
    .filter((d) => d.status !== 'idle')
    .map((d) => ({
      id: d.id,
      fromId: d.fromId || undefined,
      toId: d.toId || undefined,
      lon: d.lon,
      lat: d.lat,
      status: d.status,
    }));

  const hourlyBins = (() => {
    const src = d1?.hourly || [];
    const baseRef = [3, 7, 11, 9, 13, 6];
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

  const dAlertTicker = [
    ...(d1?.alerts || []).map((a, idx) => ({
      id: `da-${idx}`,
      tag: a.level === 'bad' ? '告警' : '超时',
      tone: (a.level === 'bad' ? 'bad' : 'warn') as 'ok' | 'info' | 'warn' | 'bad',
      title: a.title,
      detail:
        typeof a.detail === 'string'
          ? a.detail
          : a.detail && typeof a.detail === 'object'
            ? Object.entries(a.detail as Record<string, unknown>)
                .map(([k, v]) => `${k}: ${String(v)}`)
                .join(' · ')
            : '',
    })),
    ...(d1?.topRoutes || []).slice(0, 4).map((r, idx) => ({
      id: `dr-${idx}`,
      tag: '航线',
      tone: 'info' as const,
      title: `${r.route} · 累计 ${r.orders} 单`,
      detail: `已结算 ¥${fmt(r.settledAmount, 2)} · 航路运行正常`,
    })),
  ];

  const routeBarItems = (d1?.topRoutes?.length
    ? d1.topRoutes
    : [
        { route: '彭城→五谷台', orders: 6, settledAmount: 1080 },
        { route: '彭城→大棚', orders: 5, settledAmount: 840 },
        { route: '彭城→界牌村', orders: 4, settledAmount: 690 },
        { route: '遗址→码头', orders: 3, settledAmount: 520 },
      ]
  ).map((r) => ({
    label: r.route.replace(/彭城坝[·\-]?/g, '').replace(/\s*→\s*/g, '→').slice(0, 6),
    value: Math.max(1, r.orders),
  }));

  return createPortal(
    <>
      <HoloAmbientBackdrop />
      <div className="dv-subbar">
        <div className="dv-subbar-left">
          <div className="dv-subbar-title">
            <span className="dv-pulse-orb green" />
            <span>D 岗 · 彭城坝平台运营全息总控大屏</span>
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
              <span>运营全息大屏</span>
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
              <span>回单结算{pendingCount ? ` (${pendingCount})` : ''}</span>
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
              <span>日报与对账</span>
            </button>
            <button
              type="button"
              className={`dv-subtab ${tab === 'zones' ? 'on' : ''}`}
              data-dtab="zones"
              onClick={() => {
                setTab('zones');
                void refreshSnapshot();
              }}
            >
              <span className="dv-subtab-num">04</span>
              <span>空域管控 ({zones.filter((z) => z.active).length})</span>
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
              <span className="dv-subtab-num">05</span>
              <span>实名审核{pendingFarmers ? ` (${pendingFarmers})` : ''}</span>
            </button>
          </div>
        </div>
        <div className="dv-subbar-actions">
          <span id="d-sync-state" className="dv-box-meta">
            {syncLabel}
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

      <div className={`d-notice${noticeMsg ? ' on' : ''}`} id="d-notice">
        {noticeMsg}
      </div>

      <div id="d-tab-content" key={tab} className="tab-entering" style={{ flex: 1, minHeight: 0, overflowY: tab === 'd1' ? 'hidden' : 'auto', paddingBottom: tab === 'd1' ? 0 : 8 }}>
        {tab === 'd1' && (
          <>
            {!d1 ? (
              <div className="a-card">
                <span className="muted">正在从数据库加载 D1 实时运营指标…</span>
              </div>
            ) : (
              <div className="dv-grid-3">
                {/* LEFT COLUMN: 24h Wave Chart + Fulfillment Funnel Shimmer + 4 Neon Rings */}
                <div className="dv-col">
                  <div className="dv-box">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">今日 24h 分时下单与送达波形</h3>
                      <span className="dv-box-hatch" />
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
                              { name: '近7日基线', color: '#00e5ff', colorEnd: '#2563eb', values: hourlyBins.map((b) => b.ref) },
                              { name: '近7日履约', color: '#a855f7', colorEnd: '#10b981', values: hourlyBins.map((b) => Math.max(1, b.ref - 1)) },
                            ]
                      }
                      height={128}
                      unit="单"
                    />
                  </div>

                  <div className="dv-box">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">订单全链路履约转化漏斗</h3>
                      <span className="dv-box-meta">实时流光监控</span>
                    </div>
                    <HoloRankBars
                      items={(d1.funnel || []).map((f, idx) => ({
                        id: `${f.label}-${idx}`,
                        label: f.label,
                        value: Math.max(1, f.count),
                        valueText: `${f.count} 单`,
                      }))}
                    />
                  </div>

                  <div className="dv-box dv-box-compact">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">平台运营效能霓虹监测环</h3>
                      <span className="dv-box-hatch" />
                    </div>
                    <HoloRingGauges
                      items={[
                        {
                          label: '结算完成率',
                          pct: d1.settlementProgress.ratePct,
                          color: '#10b981',
                          color2: '#059669',
                        },
                        {
                          label: '今日准时率',
                          pct: d1.level1.onTimeRate ?? 96,
                          valueText: d1.level1.onTimeRate == null ? '—' : `${d1.level1.onTimeRate}%`,
                          color: '#00e5ff',
                          color2: '#2563eb',
                        },
                        {
                          label: '机队利用率',
                          pct: Math.max(8, d1.level2.fleetUtilizationPct),
                          valueText: `${d1.level2.fleetUtilizationPct}%`,
                          color: '#a855f7',
                          color2: '#6366f1',
                        },
                        {
                          label: '本月送达率',
                          pct: d1.level2.monthOrders
                            ? Math.round((d1.level2.monthDelivered / d1.level2.monthOrders) * 100)
                            : 100,
                          color: '#f59e0b',
                          color2: '#f43f5e',
                        },
                      ]}
                    />
                  </div>
                </div>

                {/* CENTER COLUMN: 4 Digital Flip Counters + Pengchengba Glowing Flight-Arc Map + Conclusion Bar */}
                <div className="dv-col-center">
                  <div className="dv-flip-grid">
                    <DigitalFlipCounter
                      label="今日实时订单"
                      value={d1.level1.ordersToday}
                      unit="单"
                      minDigits={3}
                      tone="cyan"
                      sub={`本月累计 ${d1.level2.monthOrders} 单`}
                    />
                    <DigitalFlipCounter
                      label="今日已送达"
                      value={d1.level1.deliveredToday}
                      unit="单"
                      minDigits={3}
                      tone="green"
                      sub={`本月送达 ${d1.level2.monthDelivered} 单`}
                    />
                    <DigitalFlipCounter
                      label="累计净实收"
                      value={d1.level2.totalSettledAmountAll}
                      prefix="¥"
                      minDigits={4}
                      tone="violet"
                      sub={`本月实收 ¥${fmt(d1.level2.monthCashReceived, 0)}`}
                    />
                    <DigitalFlipCounter
                      label="待核销回单"
                      value={d1.level1.pendingSettleCount}
                      unit="笔"
                      minDigits={2}
                      tone={d1.level1.pendingSettleCount > 0 ? 'amber' : 'green'}
                      sub={`待结 ¥${fmt(d1.level1.pendingSettleAmount, 2)}`}
                    />
                  </div>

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
                      <div className="dv-holo-stage" style={{ padding: 10 }}>
                        <div className="dv-stage-hud-top" style={{ padding: '0 0 8px', flexWrap: 'nowrap' }}>
                          <div className="dv-stage-tag" style={{ whiteSpace: 'nowrap' }}>
                            <span className="dv-pulse-orb cyan" />
                            <b>📡 三维实景镜像</b>
                          </div>
                          <div className="d-mini-cams" style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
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
                                style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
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
                        <div className="dv-d-mini-wrap" style={{ flex: 1, minHeight: 0 }}>
                          <canvas id="d-mini-canvas" ref={miniCanvasRef} style={{ height: '100%' }} />
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="dv-box dv-status-strip">
                    <div className="dv-status-msg">
                      <span className="badge ok">运营结论</span>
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
                      去回单结算 →
                    </button>
                  </div>
                </div>

                {/* RIGHT COLUMN: Hot Routes Vertical Bars + Auto-Scrolling Alerts Ticker + Pending Queue */}
                <div className="dv-col">
                  <div className="dv-box">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">热门航线运力柱状 TOP</h3>
                      <span className="dv-box-meta">单量分布</span>
                    </div>
                    <HoloVerticalBars items={routeBarItems} height={128} unit=" 单" />
                  </div>

                  <div className="dv-box">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">实时异常与超时动态飞报</h3>
                      <span className={`badge ${d1.alerts.length ? 'warn' : 'ok'}`}>{d1.alerts.length} 条</span>
                    </div>
                    <HoloLiveTicker
                      items={dAlertTicker}
                      emptyText="今日暂无超时、低电、弃单或冲突告警"
                    />
                  </div>

                  <div className="dv-box dv-box-compact">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">待核销回单快捷队列</h3>
                      <span className="dv-box-meta">{d1.pendingQueue.length} 笔待结</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 136, overflowY: 'auto' }}>
                      {d1.pendingQueue.length ? (
                        d1.pendingQueue.slice(0, 5).map((o) => (
                          <div key={o.id} className="order" style={{ justifyContent: 'space-between', margin: 0 }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', minWidth: 0 }}>
                              <input
                                type="checkbox"
                                className="d1-pick"
                                checked={selectedSet.has(o.id)}
                                onChange={(e) => {
                                  setSelectedOrderIds((prev) =>
                                    e.target.checked ? [...prev, o.id] : prev.filter((id) => id !== o.id)
                                  );
                                }}
                              />
                              <b style={{ whiteSpace: 'nowrap' }}>{o.id}</b>
                              <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {o.route}
                              </span>
                            </label>
                            <b style={{ color: '#fde047', whiteSpace: 'nowrap' }}>¥{fmt(o.amount, 2)}</b>
                          </div>
                        ))
                      ) : (
                        <div className="dv-ticker-empty" style={{ height: 84 }}>
                          <span className="dv-pulse-orb ok" />
                          <span>当前无待核销回单，已完成送达将自动入队</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'd2' && (
          <>
            {!d2 ? (
              <div className="a-card">
                <span className="muted">正在加载 D2 回单结算台…</span>
              </div>
            ) : (
              <>
                <div className="d-kpis3" style={{ marginBottom: 10 }}>
                  <div className="a-kpi">
                    <span>本批勾选结算金额 ({checkedItems.length} 笔)</span>
                    <b>¥{fmt(checkedSum, 2)}</b>
                    <small>全量待结总额 ¥{fmt(d2.pendingTotalAmount, 2)}</small>
                  </div>
                  <div className="a-kpi">
                    <span>结算后剩余待回单</span>
                    <b className={remainPending > 0 ? 'warn' : 'ok'}>{remainPending} 笔</b>
                    <small>当前待结共 {d2.pendingTotalCount} 笔</small>
                  </div>
                  <div className="a-kpi">
                    <span>今日结清笔数 / 净实收</span>
                    <b className="ok">
                      {d2.todaySettledCount} 笔 · ¥{fmt(d2.todayCashReceived, 2)}
                    </b>
                    <small>今日退款 ¥{fmt(d2.todayRefundedAmount, 2)}</small>
                  </div>
                </div>

                <div className="a-grid-2" style={{ marginBottom: 10 }}>
                  <div className="a-card">
                    <div className="panel-head">
                      <h3 className="panel-title">01 待回单队列 ({d2Items.length})</h3>
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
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

                    {d2Items.length ? (
                      d2Items.map((x) => (
                        <div
                          key={x.id}
                          className={`order ${activeD2?.id === x.id ? 'd2-active-row' : ''}`}
                          style={{ justifyContent: 'space-between', cursor: 'pointer' }}
                          onClick={() => setActiveD2OrderId(x.id)}
                        >
                          <label
                            style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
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
                            <b>{x.id}</b>
                            <span className={`badge ${x.source === 'd_live' ? 'info' : 'ok'}`}>
                              {x.source === 'd_live' ? 'D直播' : '小程序'}
                            </span>
                            <span className="muted">
                              {x.route} · {x.weightKg}kg · {x.km}km{x.sortieCount && x.sortieCount > 1 ? ` · ${x.sortieCount} 架次合运` : ''}
                            </span>
                          </label>
                          <b style={{ color: '#ffd27a' }}>¥{fmt(x.amount, 2)}</b>
                        </div>
                      ))
                    ) : (
                      <div className="muted small">当前筛选下暂无待核销回单。</div>
                    )}
                  </div>

                  <div className="a-card">
                    <div className="panel-head">
                      <h3 className="panel-title">02 结算单明细 &amp; 03 费用构成</h3>
                      <span className="muted small">{activeD2 ? activeD2.id : '未选中订单'}</span>
                    </div>
                    {activeD2 ? (
                      (() => {
                        const tot = Math.max(1, activeD2.quote);
                        const pBase = Math.round((activeD2.baseFee / tot) * 100);
                        const pWeight = Math.round((activeD2.weightFee / tot) * 100);
                        const pDist = Math.max(0, 100 - pBase - pWeight);
                        return (
                          <>
                            <div className="kv">
                              <span className="k">航段 / 服务类型</span>
                              <b className="v">
                                {activeD2.route} ({activeD2.serviceType})
                              </b>
                            </div>
                            <div className="kv">
                              <span className="k">公开核算公式</span>
                              <b className="v" style={{ fontSize: 11, color: '#8ceaff' }}>
                                {activeD2.formulaText}
                              </b>
                            </div>
                            {activeD2.received > 0 && (
                              <div className="kv">
                                <span className="k">已收 / 待结</span>
                                <b className="v">
                                  ¥{fmt(activeD2.received, 2)} / ¥{fmt(activeD2.amount, 2)}
                                </b>
                              </div>
                            )}
                            <div className="kv">
                              <span className="k">基础出勤 / 超重费 / 里程费</span>
                              <b className="v">
                                ¥{activeD2.baseFee} / ¥{activeD2.weightFee} / ¥{activeD2.distFee}
                              </b>
                            </div>
                            {activeD2.urgentFee > 0 && (
                              <div className="kv">
                                <span className="k">加急服务费</span>
                                <b className="v">¥{activeD2.urgentFee}</b>
                              </div>
                            )}
                            <div className="d-fee-bar" title="基础 / 重量 / 里程费用占比">
                              <i style={{ width: `${pBase}%`, background: '#28d7ff' }} />
                              <i style={{ width: `${pWeight}%`, background: '#ffb020' }} />
                              <i style={{ width: `${pDist}%`, background: '#2be08a' }} />
                            </div>
                            <div className="muted small" style={{ margin: '6px 0 10px' }}>
                              蓝：基础 ¥{activeD2.baseFee} · 黄：重量/面积 ¥{activeD2.weightFee} · 绿：里程/加急 ¥
                              {(activeD2.distFee + activeD2.urgentFee).toFixed(1)}
                            </div>
                          </>
                        );
                      })()
                    ) : (
                      <div className="muted small" style={{ marginBottom: 10 }}>
                        请在左侧勾选或点击一笔待回单查看计算公式与费用拆分。
                      </div>
                    )}
                    <button
                      type="button"
                      className="ctrl go"
                      style={{ width: '100%' }}
                      id="d2-settle-btn"
                      disabled={!checkedItems.length || settling}
                      onClick={() => void handleBatchSettle()}
                    >
                      {checkedItems.length ? `✓ 确认结算 ${checkedItems.length} 笔 · ¥${fmt(checkedSum, 2)}` : '请先在左侧勾选待结算回单'}
                    </button>
                  </div>
                </div>

                <div className="a-grid-3">
                  <div className="a-card">
                    <h3 className="panel-title">04 今日结算进度 ({pctDone}%)</h3>
                    <div className="d-funnel-track" style={{ margin: '8px 0' }}>
                      <div className="d-funnel-fill" style={{ width: `${pctDone}%`, background: '#2be08a' }} />
                    </div>
                    <div className="kv">
                      <span className="k">今日已结 / 剩余待结</span>
                      <b className="v">
                        {d2.todaySettledCount} 笔 / {d2.pendingTotalCount} 笔
                      </b>
                    </div>
                  </div>
                  <div className="a-card">
                    <h3 className="panel-title">05 结算规则公示</h3>
                    <div className="muted small" style={{ lineHeight: 1.7 }}>
                      <b>公式：</b>
                      {d2.pricingRule.formula}
                      <br />
                      {d2.pricingRule.notes}
                    </div>
                  </div>
                  <div className="a-card">
                    <div className="panel-head">
                      <h3 className="panel-title">06 最近资金流水 ({(d2.recentSettlements || []).length})</h3>
                      <a className="cmd tiny" href="/api/d/export?type=settlement" download style={{ textDecoration: 'none' }}>
                        导出 CSV
                      </a>
                    </div>
                    <div style={{ maxHeight: 150, overflowY: 'auto' }}>
                      {(d2.recentSettlements || []).length ? (
                        d2.recentSettlements.slice(0, 8).map((s, idx) => (
                          <div key={`${s.orderId}-${idx}`} className="kv">
                            <div>
                              <span className="k">
                                {s.orderId} · {s.route}
                              </span>
                              <div className="muted small">
                                {s.flowLabel} · {s.statusLabel} · 操作人 {s.actor || '未记录'} · 批次 {s.batchId || '未记录'}
                              </div>
                            </div>
                            <b className={`v ${s.amount < 0 ? 'warn' : 'ok'}`}>
                              {s.amount < 0 ? '−' : ''}¥{fmt(Math.abs(s.amount), 2)}
                            </b>
                          </div>
                        ))
                      ) : (
                        <div className="muted small">暂无已结算流水</div>
                      )}
                    </div>
                  </div>
                </div>

                {d2.partialOrders && d2.partialOrders.length > 0 && (
                  <div className="a-card">
                    <h3 className="panel-title">合运部分取消 · 待核对（{d2.partialOrders.length}）</h3>
                    {d2.partialOrders.slice(0, 12).map((order) => (
                      <div key={order.id} className="kv">
                        <span className="k">
                          {order.id} · {order.route}
                        </span>
                        <b className="v warn">
                          送达 {order.deliveredCount}/{order.sortieCount} · 取消 {order.cancelledCount} 架次 · 已收 ¥
                          {fmt(order.received, 2)}
                        </b>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {tab === 'd3' && (
          <>
            {!d3 ? (
              <div className="a-card">
                <span className="muted">正在加载 D3 日报对账与审计日志…</span>
              </div>
            ) : (
              (() => {
                const rc = d3.reconcile;
                const maxAnom = Math.max(1, ...(d3.anomalyBreakdown || []).map((x) => x.count));
                return (
                  <>
                    <div className="a-grid-2" style={{ marginBottom: 10 }}>
                      <div className="a-card">
                        <h3 className="panel-title">01 本月对账 &amp; 02 成本与收入</h3>
                        <div className="kv">
                          <span className="k">本月订单 / 已送达订单应收</span>
                          <b className="v">
                            {rc.orders} 单 / ¥{fmt(rc.totalReceivable, 2)}
                          </b>
                        </div>
                        <div className="kv">
                          <span className="k">本月净实收 / 已履约实收</span>
                          <b className="v">
                            ¥{fmt(rc.cashReceived, 2)} / ¥{fmt(rc.settledRevenue, 2)}
                          </b>
                        </div>
                        <div className="kv">
                          <span className="k">本月收款 / 退款</span>
                          <b className="v">
                            ¥{fmt(rc.grossReceived, 2)} / ¥{fmt(rc.refundedAmount, 2)}
                          </b>
                        </div>
                        <div className="kv">
                          <span className="k">本月订单待结余额</span>
                          <b className={`v ${rc.pendingGap > 0 ? 'warn' : ''}`}>¥{fmt(rc.pendingGap, 2)}</b>
                        </div>
                        {rc.unfulfilledReceipts > 0 && (
                          <div className="kv">
                            <span className="k">未履约实收待核对</span>
                            <b className="v warn">¥{fmt(rc.unfulfilledReceipts, 2)}</b>
                          </div>
                        )}
                        <div className="kv">
                          <span className="k">单票均价 / 同源单次成本</span>
                          <b className="v">
                            ¥{rc.avgTicketPrice} / ¥{rc.perTripCost}
                          </b>
                        </div>
                        <div className="kv">
                          <span className="k">单票毛利 / 保本架次 / 机队利用率</span>
                          <b className={`v ${rc.perTripProfit >= 0 ? '' : 'bad'}`}>
                            ¥{rc.perTripProfit} / {rc.breakeven} 架次 / {rc.utilizationPct}%
                          </b>
                        </div>
                      </div>

                      <div className="a-card">
                        <div className="panel-head">
                          <h3 className="panel-title">04 近 7 日三线趋势（蓝下单 · 绿送达 · 黄结算）</h3>
                          <span className="muted small">真实按日聚合</span>
                        </div>
                        <Trend7dSvg days={d3.trend7d} />
                      </div>
                    </div>

                    <div className="a-grid-2" style={{ marginBottom: 10 }}>
                      <div className="a-card">
                        <h3 className="panel-title">03 今日异常构成（event_log 实时聚合）</h3>
                        {(d3.anomalyBreakdown || []).map((a) => (
                          <div key={a.label} className="d-funnel-row">
                            <span className="d-funnel-lbl" style={{ width: 105 }}>
                              {a.label}
                            </span>
                            <div className="d-funnel-track">
                              <div
                                className="d-funnel-fill"
                                style={{
                                  width: `${a.count ? Math.round((a.count / maxAnom) * 100) : 0}%`,
                                  background: a.color,
                                }}
                              />
                            </div>
                            <b className="d-funnel-val">{a.count} 次</b>
                          </div>
                        ))}
                      </div>

                      <div className="a-card">
                        <h3 className="panel-title">05 线路日报明细 ({(d3.routeDaily || []).length})</h3>
                        <div style={{ maxHeight: 165, overflowY: 'auto' }}>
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
                                    <td>{r.route}</td>
                                    <td>{r.orders}</td>
                                    <td>{r.delivered}</td>
                                    <td>{r.settledCount}</td>
                                    <td>¥{fmt(r.settledAmount, 2)}</td>
                                    <td>{r.onTimeRate == null ? '—' : `${r.onTimeRate}%（${r.onTimeSamples} 单）`}</td>
                                  </tr>
                                ))
                              ) : (
                                <tr>
                                  <td colSpan={6} className="muted">
                                    暂无线路日报数据
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>

                    <div className="a-grid-2">
                      <div className="a-card">
                        <div className="panel-head">
                          <h3 className="panel-title">06 导出中心（上限 2000 行显式提示）</h3>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
                          <select
                            id="d-exp-type"
                            className="ctrl small"
                            style={{ padding: '5px 8px' }}
                            value={exportType}
                            onChange={(e) => setExportType(e.target.value)}
                          >
                            <option value="daily">运营日报</option>
                            <option value="settlement">资金流水</option>
                          </select>
                          <input
                            type="date"
                            id="d-exp-from"
                            className="ctrl small"
                            value={exportFrom}
                            title="开始日期"
                            onChange={(e) => setExportFrom(e.target.value)}
                          />
                          <input
                            type="date"
                            id="d-exp-to"
                            className="ctrl small"
                            value={exportTo}
                            title="结束日期"
                            onChange={(e) => setExportTo(e.target.value)}
                          />
                          <button
                            type="button"
                            className="ctrl small"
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
                            className="ctrl small go"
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
                          <>
                            <div
                              className={`a-status-banner ${exportPreview.capped ? 'warn' : 'ok'}`}
                              style={{ marginBottom: 6, padding: '6px 10px' }}
                            >
                              <b>导出口径提示：</b>
                              <span>
                                {exportPreview.notice}（总计 {exportPreview.totalRows} 行）
                              </span>
                            </div>
                            <div style={{ maxHeight: 130, overflow: 'auto' }}>
                              <table className="wb-table">
                                <thead>
                                  <tr>
                                    {exportPreview.headers.map((h) => (
                                      <th key={h}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {exportPreview.rows?.length ? (
                                    exportPreview.rows.slice(0, 6).map((rw, idx) => (
                                      <tr key={idx}>
                                        {rw.map((c, ci) => (
                                          <td key={ci}>{String(c ?? '')}</td>
                                        ))}
                                      </tr>
                                    ))
                                  ) : (
                                    <tr>
                                      <td colSpan={exportPreview.headers.length} className="muted">
                                        无匹配记录
                                      </td>
                                    </tr>
                                  )}
                                </tbody>
                              </table>
                            </div>
                          </>
                        ) : (
                          <div className="muted small">
                            选择报表类型与日期范围后可先「预览报表」或直接「导出 CSV」，所有导出动作均记入审计日志。
                          </div>
                        )}
                      </div>

                      <div className="a-card">
                        <div className="panel-head">
                          <h3 className="panel-title">07 全局审计留痕（audit_log）</h3>
                          <span className="muted small">最新 {(d3.auditLogs || []).length} 条</span>
                        </div>
                        <div style={{ maxHeight: 190, overflowY: 'auto' }}>
                          <table className="wb-table">
                            <thead>
                              <tr>
                                <th>时间</th>
                                <th>操作人</th>
                                <th>动作</th>
                                <th>批次号</th>
                                <th>摘要</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(d3.auditLogs || []).length ? (
                                d3.auditLogs.map((a, idx) => (
                                  <tr key={`${a.ts}-${idx}`}>
                                    <td>{new Date(a.ts).toLocaleTimeString('zh-CN')}</td>
                                    <td>{a.actor}</td>
                                    <td>
                                      <span className="badge info">{a.action_type}</span>
                                    </td>
                                    <td>{a.batch_id || '—'}</td>
                                    <td>{a.summary}</td>
                                  </tr>
                                ))
                              ) : (
                                <tr>
                                  <td colSpan={5} className="muted">
                                    暂无操作审计留痕
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  </>
                );
              })()
            )}
          </>
        )}

        {tab === 'zones' && (
          <div className="a-card">
            <div className="panel-head">
              <h3 className="panel-title">
                空域禁飞区与风险区总控 ({zones.filter((z) => z.active).length}/{zones.length} 生效)
              </h3>
              <button
                type="button"
                className="ctrl small warn"
                id="d-zone-add"
                onClick={() => window.dispatchEvent(new CustomEvent('twin:nfz-place', { detail: { on: true, returnRole: 'D' } }))}
              >
                + 地图手绘禁飞区
              </button>
            </div>
            <div className="muted small" style={{ marginBottom: 10 }}>
              点击「+ 地图手绘禁飞区」可在三维地图上点选任意多边形；切换、改名或删除均实时下发至 C 岗五道闸与 B 岗起飞前安检。
            </div>
            {zones.length ? (
              zones.map((z) => {
                const areaHa = ((z.areaSqM || 0) / 10000).toFixed(2);
                const meta =
                  z.shape === 'polygon' && Array.isArray(z.polygon)
                    ? `${z.name} · 多边形 ${z.polygon.length} 顶点 · 约 ${areaHa} 万㎡`
                    : `${z.name} · 半径 ${z.radiusM}m`;
                return (
                  <div key={z.id} className="match-row" style={{ padding: '8px 10px' }}>
                    <span className="m-id">{z.id}</span>
                    <span className="m-meta">{meta}</span>
                    <span className={`badge ${z.active ? 'bad' : 'info'}`}>{z.active ? '禁飞生效中' : '未启用'}</span>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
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
                            showNotice(`✓ 已删除管控空域「${z.name}」(${z.id})`);
                          } catch (err) {
                            await showAlert(err instanceof Error ? err.message : '删除失败', { title: '删除空域失败', tone: 'bad' });
                          }
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="muted small" style={{ padding: '12px 0' }}>
                当前暂无管控空域，可点击右上角「+ 地图手绘禁飞区」新增。
              </div>
            )}
          </div>
        )}

        {tab === 'farmers' && (
          <FarmerAuditSection
            data={farmers}
            filter={farmerFilter}
            actorRole="D"
            title="D 岗 · 农户实名与挂账准入审核台账"
            onFilterChange={setFarmerFilter}
            onJudged={async () => {
              await loadDashboardData('farmers');
              showNotice('✓ 已更新农户实名认证审核状态');
            }}
          />
        )}
      </div>

      <div className="d-footer-bar">
        <div className="d-footer-metrics">
          <span>
            今日单量 <b>{d1?.level1?.ordersToday ?? 0}</b>
          </span>
          <span>
            今日送达 <b>{d1?.level1?.deliveredToday ?? 0}</b>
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

      {editingZone && (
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
        </div>
      )}
    </>,
    boardEl
  );
}
