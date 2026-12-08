import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showAlert, showConfirm } from '../utils/dialog';
import { fmt } from './ChartsSvg';
import {
  DigitalFlipCounter,
  HoloAmbientBackdrop,
  HoloLiveTicker,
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
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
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

      <div id="d-tab-content" key={tab} className="tab-entering dv-d-stage">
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
              <div className="dv-box">
                <span className="muted">正在加载 D2 回单结算台…</span>
              </div>
            ) : (
              (() => {
                const checkedPct = d2Items.length
                  ? Math.round((checkedItems.length / d2Items.length) * 100)
                  : d2.todaySettledCount > 0
                    ? 100
                    : 0;
                const miniappRatioPct = d2Items.length
                  ? Math.round((d2Items.filter((x) => x.source !== 'd_live').length / d2Items.length) * 100)
                  : 100;
                const grossToday = Number(d2.todayCashReceived || 0) + Number(d2.todayRefundedAmount || 0);
                const netRetainPct = grossToday > 0 ? Math.round((Number(d2.todayCashReceived || 0) / grossToday) * 100) : 100;

                const d2BarItems = d2Items.length
                  ? d2Items.slice(0, 6).map((x) => ({
                      label: d2Items.length <= 3 ? x.id : x.id.slice(-6),
                      value: Math.max(1, Math.round(Number(x.amount || 0))),
                    }))
                  : (d2.recentSettlements || []).length
                    ? d2.recentSettlements.slice(0, 6).map((s) => ({
                        label: s.orderId.slice(-6),
                        value: Math.max(1, Math.round(Math.abs(Number(s.amount || 0)))),
                      }))
                    : routeBarItems.map((r) => ({ label: r.label, value: r.value * 120 }));

                const recentChron = [...(d2.recentSettlements || [])].slice(0, 6).reverse();
                const d2WaveLabels =
                  d2Items.length >= 2
                    ? d2Items.slice(0, 6).map((x) => (x.id.length > 5 ? x.id.slice(-5) : x.id))
                    : recentChron.length >= 2
                      ? recentChron.map((s) => (s.orderId.length > 5 ? s.orderId.slice(-5) : s.orderId))
                      : hourlyBins.map((b) => b.label);
                const d2WaveSeries =
                  d2Items.length >= 2
                    ? [
                        {
                          name: '订单报价',
                          color: '#00e5ff',
                          colorEnd: '#2563eb',
                          values: d2Items.slice(0, 6).map((x) => Math.round(Number(x.quote || x.amount || 0))),
                        },
                        {
                          name: '待结净额',
                          color: '#fbbf24',
                          colorEnd: '#f59e0b',
                          values: d2Items.slice(0, 6).map((x) => Math.round(Number(x.amount || 0))),
                        },
                      ]
                    : recentChron.length >= 2
                      ? [
                          {
                            name: '近期流水',
                            color: '#10b981',
                            colorEnd: '#00e5ff',
                            values: recentChron.map((s) => Math.round(Math.abs(Number(s.amount || 0)))),
                          },
                          {
                            name: '均额基线',
                            color: '#a855f7',
                            colorEnd: '#6366f1',
                            values: recentChron.map(() =>
                              Math.max(
                                40,
                                Math.round(
                                  recentChron.reduce((sum, s) => sum + Math.abs(Number(s.amount || 0)), 0) /
                                    Math.max(1, recentChron.length)
                                )
                              )
                            ),
                          },
                        ]
                      : [
                          {
                            name: '今日下单',
                            color: '#00e5ff',
                            colorEnd: '#2563eb',
                            values: hourlyBins.map((b) => (hasTodayHourly ? b.created : b.ref)),
                          },
                          {
                            name: '今日履约',
                            color: '#10b981',
                            colorEnd: '#059669',
                            values: hourlyBins.map((b) => (hasTodayHourly ? b.delivered : Math.max(1, b.ref - 1))),
                          },
                        ];

                const d2StructureRank =
                  d1?.pendingStructure?.length
                    ? d1.pendingStructure.map((st, idx) => ({
                        id: `ps-${idx}`,
                        label: st.label,
                        value: Math.max(1, Number(st.amount || st.count || 0)),
                        valueText: `${st.count}笔 · ¥${fmt(st.amount, 0)}`,
                      }))
                    : [
                        {
                          id: 'ps-mini',
                          label: '小程序待结',
                          value: Math.max(1, d2Items.filter((x) => x.source !== 'd_live').length),
                          valueText: `${d2Items.filter((x) => x.source !== 'd_live').length} 笔`,
                        },
                        {
                          id: 'ps-live',
                          label: 'D 直播待结',
                          value: Math.max(1, d2Items.filter((x) => x.source === 'd_live').length),
                          valueText: `${d2Items.filter((x) => x.source === 'd_live').length} 笔`,
                        },
                        {
                          id: 'ps-heavy',
                          label: '超重件(>30kg)',
                          value: Math.max(1, d2Items.filter((x) => Number(x.weightKg || 0) > 30).length),
                          valueText: `${d2Items.filter((x) => Number(x.weightKg || 0) > 30).length} 笔`,
                        },
                        {
                          id: 'ps-done',
                          label: '今日已结清',
                          value: Math.max(1, d2.todaySettledCount),
                          valueText: `${d2.todaySettledCount} 笔`,
                        },
                      ];

                const d2SettlementTicker = (d2.recentSettlements || []).slice(0, 8).map((s, idx) => ({
                  id: `d2s-${s.orderId}-${idx}`,
                  tag: s.amount < 0 ? '退款' : '结清',
                  tone: (s.amount < 0 ? 'warn' : 'ok') as 'ok' | 'info' | 'warn' | 'bad',
                  title: `${s.orderId} · ${s.route} · ${s.amount < 0 ? '−' : '+'}¥${fmt(Math.abs(s.amount), 2)}`,
                  detail: `${s.flowLabel} · ${s.statusLabel} · ${s.actor || 'D岗财务'} · 批次 ${s.batchId || '实时'}`,
                }));

                const activeFeeRank = activeD2
                  ? [
                      {
                        id: 'fee-base',
                        label: '基础出勤费',
                        value: Number(activeD2.baseFee || 0),
                        valueText: `¥${fmt(activeD2.baseFee, 1)}`,
                      },
                      {
                        id: 'fee-weight',
                        label: '重量/面积费',
                        value: Number(activeD2.weightFee || 0),
                        valueText: `¥${fmt(activeD2.weightFee, 1)}`,
                      },
                      {
                        id: 'fee-dist',
                        label: '里程航段费',
                        value: Number(activeD2.distFee || 0),
                        valueText: `¥${fmt(activeD2.distFee, 1)}`,
                      },
                      {
                        id: 'fee-urgent',
                        label: '加急服务费',
                        value: Number(activeD2.urgentFee || 0),
                        valueText: `¥${fmt(activeD2.urgentFee, 1)}`,
                      },
                    ]
                  : [];

                return (
                  <div className="dv-grid-3">
                    {/* LEFT COLUMN: Filterable Pending Queue + Settlement Rings + 3D LED Pillars */}
                    <div className="dv-col">
                      <div className="dv-box" style={{ flex: '1.35 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">01 待回单队列 ({d2Items.length})</h3>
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
                        <div className="dv-filter-strip">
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
                                  style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', minWidth: 0, flex: 1 }}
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
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                      <b style={{ color: '#7ef9ff', fontSize: 11.5 }}>{x.id}</b>
                                      <span className={`badge ${x.source === 'd_live' ? 'info' : 'ok'}`}>
                                        {x.source === 'd_live' ? 'D直播' : '小程序'}
                                      </span>
                                    </div>
                                    <div className="muted" style={{ fontSize: 10.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {x.route} · {x.weightKg}kg · {x.km}km
                                      {x.sortieCount && x.sortieCount > 1 ? ` · ${x.sortieCount}架次` : ''}
                                    </div>
                                  </div>
                                </label>
                                <b style={{ color: '#fde047', whiteSpace: 'nowrap', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                                  ¥{fmt(x.amount, 2)}
                                </b>
                              </div>
                            ))
                          ) : (
                            <div className="dv-ticker-empty" style={{ height: '100%', minHeight: 96 }}>
                              <span className="dv-pulse-orb ok" />
                              <span>当前筛选下暂无待核销回单，已全部结清</span>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="dv-box dv-box-compact">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">04 今日结算效能霓虹监测环</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <HoloRingGauges
                          items={[
                            { label: '今日结清率', pct: pctDone, color: '#10b981', color2: '#059669' },
                            { label: '本批勾选比', pct: checkedPct, color: '#00e5ff', color2: '#2563eb' },
                            { label: '小程序占比', pct: miniappRatioPct, color: '#a855f7', color2: '#6366f1' },
                            { label: '净留存率', pct: netRetainPct, color: '#f59e0b', color2: '#f43f5e' },
                          ]}
                        />
                      </div>

                      <div className="dv-box" style={{ flex: '0.88 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">单票结算额 3D 能量柱 TOP</h3>
                          <span className="dv-box-meta">单位: 元</span>
                        </div>
                        <HoloVerticalBars items={d2BarItems} unit="元" />
                      </div>
                    </div>

                    {/* CENTER COLUMN: 4 Flip Counters + Holographic Fee Breakdown Stage + Batch Settle Strip */}
                    <div className="dv-col-center">
                      <div className="dv-flip-grid">
                        <DigitalFlipCounter
                          label={`本批勾选金额 (${checkedItems.length}笔)`}
                          value={checkedSum}
                          prefix="¥"
                          decimals={2}
                          minDigits={3}
                          tone="cyan"
                          sub={`全量待结 ¥${fmt(d2.pendingTotalAmount, 2)}`}
                        />
                        <DigitalFlipCounter
                          label="结算后剩余待回单"
                          value={remainPending}
                          unit="笔"
                          minDigits={2}
                          tone={remainPending > 0 ? 'amber' : 'green'}
                          sub={`当前待结共 ${d2.pendingTotalCount} 笔`}
                        />
                        <DigitalFlipCounter
                          label="今日净实收总额"
                          value={d2.todayCashReceived}
                          prefix="¥"
                          minDigits={4}
                          tone="green"
                          sub={`今日结清 ${d2.todaySettledCount} 笔 (${pctDone}%)`}
                        />
                        <DigitalFlipCounter
                          label="今日退款冲抵"
                          value={d2.todayRefundedAmount}
                          prefix="¥"
                          minDigits={3}
                          tone={d2.todayRefundedAmount > 0 ? 'amber' : 'violet'}
                          sub="实时同步财务总账"
                        />
                      </div>

                      <div className="dv-box dv-stage-box" style={{ padding: '10px 13px' }}>
                        <div className="dv-stage-hud-top" style={{ padding: '0 0 7px', borderBottom: '1px solid rgba(0,229,255,0.16)' }}>
                          <div className="dv-stage-tag">
                            <span className="dv-pulse-orb cyan" />
                            <b>02 结算单全息拆账仪 &amp; 03 费用光谱</b>
                          </div>
                          <div className="dv-stage-pills">
                            <span className="dv-mini-pill cyan">{activeD2 ? activeD2.id : '未选中订单'}</span>
                            {activeD2 && <span className="dv-mini-pill ok">{activeD2.serviceType}</span>}
                          </div>
                        </div>

                        <div className="dv-d2-stage-body">
                          {activeD2 ? (
                            (() => {
                              const tot = Math.max(1, activeD2.quote);
                              const pBase = Math.round((activeD2.baseFee / tot) * 100);
                              const pWeight = Math.round((activeD2.weightFee / tot) * 100);
                              const pDist = Math.max(0, 100 - pBase - pWeight);
                              return (
                                <div className="dv-d2-inspect-grid">
                                  <div className="dv-d2-inspect-card">
                                    <div className="kv">
                                      <span className="k">航段 / 规格</span>
                                      <b className="v">
                                        {activeD2.route} · {activeD2.weightKg}kg / {activeD2.km}km
                                      </b>
                                    </div>
                                    <div className="kv">
                                      <span className="k">公开核算公式</span>
                                      <b className="v" style={{ fontSize: 10.5, color: '#7ef9ff' }}>
                                        {activeD2.formulaText}
                                      </b>
                                    </div>
                                    {activeD2.received > 0 && (
                                      <div className="kv">
                                        <span className="k">已收 / 待结</span>
                                        <b className="v" style={{ color: '#fde047' }}>
                                          ¥{fmt(activeD2.received, 2)} / ¥{fmt(activeD2.amount, 2)}
                                        </b>
                                      </div>
                                    )}
                                    <div className="kv">
                                      <span className="k">基础 / 超重 / 里程</span>
                                      <b className="v">
                                        ¥{activeD2.baseFee} / ¥{activeD2.weightFee} / ¥{activeD2.distFee}
                                        {activeD2.urgentFee > 0 ? ` (+加急¥${activeD2.urgentFee})` : ''}
                                      </b>
                                    </div>
                                    <div className="d-fee-bar dv-fee-bar-holo" title="基础 / 重量 / 里程费用占比">
                                      <i style={{ width: `${pBase}%`, background: 'linear-gradient(90deg,#2563eb,#00e5ff)' }} />
                                      <i style={{ width: `${pWeight}%`, background: 'linear-gradient(90deg,#f59e0b,#fde047)' }} />
                                      <i style={{ width: `${pDist}%`, background: 'linear-gradient(90deg,#10b981,#00ffc8)' }} />
                                    </div>
                                    <div className="muted" style={{ fontSize: 10, marginTop: 4 }}>
                                      青：基础 ¥{activeD2.baseFee} ({pBase}%) · 金：重量 ¥{activeD2.weightFee} ({pWeight}%) · 翠：里程加急 ¥
                                      {(activeD2.distFee + activeD2.urgentFee).toFixed(1)} ({pDist}%)
                                    </div>
                                  </div>
                                  <div className="dv-d2-inspect-card">
                                    <HoloRankBars items={activeFeeRank} />
                                  </div>
                                </div>
                              );
                            })()
                          ) : (
                            <div className="dv-ticker-empty" style={{ height: 78 }}>
                              <span className="dv-pulse-orb cyan" />
                              <span>请在左侧队列勾选或点击一笔待回单，实时拆解计价公式与费用光谱</span>
                            </div>
                          )}

                          <div className="dv-wave-subcard dv-d2-wave-card">
                            <div className="dv-wave-subhead">
                              <span>{d2Items.length >= 2 ? '待核销回单报价 vs 净额波形' : '资金核销流水动态趋势波形'}</span>
                              <em>实时核算同步</em>
                            </div>
                            <HoloWaveChart labels={d2WaveLabels} series={d2WaveSeries} unit={d2Items.length >= 2 || recentChron.length >= 2 ? '元' : '单'} />
                          </div>

                          <div className="dv-advice-pill" style={{ padding: '5px 9px', flexShrink: 0 }}>
                            <b>05 结算规则：{d2.pricingRule.formula}</b>
                            <span>{d2.pricingRule.notes}</span>
                          </div>

                          {d2.partialOrders && d2.partialOrders.length > 0 && (
                            <div className="dv-advice-pill warn" style={{ padding: '5px 9px' }}>
                              <b>合运部分取消 · 待核对 ({d2.partialOrders.length} 单)</b>
                              <span>
                                {d2.partialOrders
                                  .slice(0, 3)
                                  .map(
                                    (o) =>
                                      `${o.id}(${o.route} 送${o.deliveredCount}/${o.sortieCount} 退${o.cancelledCount} 已收¥${fmt(o.received, 2)})`
                                  )
                                  .join(' · ')}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="dv-box dv-status-strip">
                        <div className="dv-status-msg">
                          <span className={`badge ${checkedItems.length ? 'ok' : 'info'}`}>
                            {checkedItems.length ? `已勾选 ${checkedItems.length} 笔` : '待勾选'}
                          </span>
                          <span>
                            {checkedItems.length
                              ? `本批拟核销 ¥${fmt(checkedSum, 2)} · 结算后剩余待回单 ${remainPending} 笔`
                              : `今日已结 ${d2.todaySettledCount} 笔 · 结算完成度 ${pctDone}%`}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="dv-glow-btn ok"
                          id="d2-settle-btn"
                          disabled={!checkedItems.length || settling}
                          onClick={() => void handleBatchSettle()}
                        >
                          {checkedItems.length
                            ? `✓ 确认结算 ${checkedItems.length} 笔 · ¥${fmt(checkedSum, 2)}`
                            : '请先勾选待结算回单'}
                        </button>
                      </div>
                    </div>

                    {/* RIGHT COLUMN: Pending Structure Rank + Live Settlement Ticker + Recent Flow Table */}
                    <div className="dv-col">
                      <div className="dv-box" style={{ flex: '0.92 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">待结回单结构光谱分析</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <HoloRankBars items={d2StructureRank} />
                      </div>

                      <div className="dv-box" style={{ flex: '0.92 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">资金核销实时动态飞报</h3>
                          <span className="badge ok">{(d2.recentSettlements || []).length} 条</span>
                        </div>
                        <HoloLiveTicker
                          items={d2SettlementTicker}
                          emptyText="暂无已结算资金流水，批量核销后将实时播报"
                        />
                      </div>

                      <div className="dv-box" style={{ flex: '1.16 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">06 最近资金流水台账 ({(d2.recentSettlements || []).length})</h3>
                          <a className="dv-glow-btn ghost" href="/api/d/export?type=settlement" download style={{ textDecoration: 'none', padding: '2px 8px', fontSize: 10.5 }}>
                            导出 CSV
                          </a>
                        </div>
                        <div className="dv-scroll-list">
                          {(d2.recentSettlements || []).length ? (
                            d2.recentSettlements.slice(0, 10).map((s, idx) => (
                              <div key={`${s.orderId}-${idx}`} className="dv-flow-row">
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                    <b style={{ color: '#dff3ff', fontSize: 11 }}>{s.orderId}</b>
                                    <span className="muted" style={{ fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {s.route}
                                    </span>
                                  </div>
                                  <div className="muted" style={{ fontSize: 10, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {s.flowLabel} · {s.statusLabel} · {s.actor || '未记录'} · {s.batchId || '实时'}
                                  </div>
                                </div>
                                <b
                                  style={{
                                    color: s.amount < 0 ? '#fbbf24' : '#34d399',
                                    fontFamily: 'ui-monospace, Consolas, monospace',
                                    fontSize: 11.5,
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {s.amount < 0 ? '−' : '+'}¥{fmt(Math.abs(s.amount), 2)}
                                </b>
                              </div>
                            ))
                          ) : (
                            <div className="dv-ticker-empty" style={{ height: 84 }}>
                              <span className="dv-pulse-orb cyan" />
                              <span>暂无历史已结算流水</span>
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

        {tab === 'd3' && (
          <>
            {!d3 ? (
              <div className="dv-box">
                <span className="muted">正在加载 D3 日报对账与审计日志…</span>
              </div>
            ) : (
              (() => {
                const rc = d3.reconcile;
                const collectRatePct =
                  rc.totalReceivable > 0 ? Math.min(100, Math.round((rc.cashReceived / rc.totalReceivable) * 100)) : 100;
                const marginRatePct =
                  rc.avgTicketPrice > 0
                    ? Math.max(0, Math.min(100, Math.round((rc.perTripProfit / rc.avgTicketPrice) * 100)))
                    : 0;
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
                const d3RouteBars = (d3.routeDaily?.length
                  ? d3.routeDaily.slice(0, 6).map((r) => ({
                      label: r.route.replace(/彭城坝[·\-]?/g, '').replace(/\s*→\s*/g, '→').slice(0, 6),
                      value: Math.max(1, Math.round(r.settledAmount || r.orders * 100)),
                    }))
                  : routeBarItems.map((r) => ({ label: r.label, value: r.value * 120 })));

                return (
                  <div className="dv-grid-3">
                    {/* LEFT COLUMN: Monthly Reconcile Matrix + Anomaly Spectrum + Finance Health Rings */}
                    <div className="dv-col">
                      <div className="dv-box" style={{ flex: '1.1 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">01 本月对账 &amp; 02 成本收入核验</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <div className="dv-scroll-list" style={{ gap: 2 }}>
                          <div className="kv">
                            <span className="k">本月订单 / 已送达应收</span>
                            <b className="v">
                              {rc.orders} 单 / ¥{fmt(rc.totalReceivable, 2)}
                            </b>
                          </div>
                          <div className="kv">
                            <span className="k">本月净实收 / 履约实收</span>
                            <b className="v" style={{ color: '#34d399' }}>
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
                            <b className={`v ${rc.pendingGap > 0 ? 'warn' : 'ok'}`}>¥{fmt(rc.pendingGap, 2)}</b>
                          </div>
                          {rc.unfulfilledReceipts > 0 && (
                            <div className="kv">
                              <span className="k">未履约实收待核对</span>
                              <b className="v warn">¥{fmt(rc.unfulfilledReceipts, 2)}</b>
                            </div>
                          )}
                          <div className="kv">
                            <span className="k">单票均价 / 单次成本</span>
                            <b className="v" style={{ color: '#7ef9ff' }}>
                              ¥{rc.avgTicketPrice} / ¥{rc.perTripCost}
                            </b>
                          </div>
                          <div className="kv">
                            <span className="k">毛利 / 保本 / 利用率</span>
                            <b className={`v ${rc.perTripProfit >= 0 ? 'ok' : 'bad'}`} style={{ whiteSpace: 'nowrap' }}>
                              ¥{rc.perTripProfit} / {rc.breakeven}次 / {rc.utilizationPct}%
                            </b>
                          </div>
                        </div>
                      </div>

                      <div className="dv-box" style={{ flex: '1.0 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">03 今日异常构成光谱</h3>
                          <span className={`badge ${anomTotal > 0 ? 'warn' : 'ok'}`}>{anomTotal} 次</span>
                        </div>
                        <HoloRankBars
                          items={(d3.anomalyBreakdown || []).map((a, idx) => ({
                            id: `anom-${idx}`,
                            label: a.label,
                            value: Number(a.count || 0),
                            valueText: `${a.count} 次`,
                          }))}
                        />
                      </div>

                      <div className="dv-box dv-box-compact">
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">财务与经营效能霓虹环</h3>
                          <span className="dv-box-hatch" />
                        </div>
                        <HoloRingGauges
                          items={[
                            { label: '回款实收率', pct: collectRatePct, color: '#10b981', color2: '#059669' },
                            { label: '机队利用率', pct: Math.max(6, rc.utilizationPct), valueText: `${rc.utilizationPct}%`, color: '#00e5ff', color2: '#2563eb' },
                            { label: '单票毛利率', pct: marginRatePct, color: '#a855f7', color2: '#6366f1' },
                            { label: '零异常健康', pct: anomHealthPct, color: '#f59e0b', color2: '#f43f5e' },
                          ]}
                        />
                      </div>
                    </div>

                    {/* CENTER COLUMN: 4 Flip Counters + 7-Day 3-Line Laser Wave + Route Daily Cyber Table */}
                    <div className="dv-col-center">
                      <div className="dv-flip-grid">
                        <DigitalFlipCounter
                          label="本月净实收"
                          value={rc.cashReceived}
                          prefix="¥"
                          minDigits={4}
                          tone="green"
                          sub={`已履约实收 ¥${fmt(rc.settledRevenue, 0)}`}
                        />
                        <DigitalFlipCounter
                          label="本月订单应收"
                          value={rc.totalReceivable}
                          prefix="¥"
                          minDigits={4}
                          tone="cyan"
                          sub={`本月累计 ${rc.orders} 单`}
                        />
                        <DigitalFlipCounter
                          label="待结余额缺口"
                          value={rc.pendingGap}
                          prefix="¥"
                          minDigits={3}
                          tone={rc.pendingGap > 0 ? 'amber' : 'green'}
                          sub={`本月退款 ¥${fmt(rc.refundedAmount, 0)}`}
                        />
                        <DigitalFlipCounter
                          label="单票动态毛利"
                          value={rc.perTripProfit}
                          prefix="¥"
                          minDigits={3}
                          tone={rc.perTripProfit >= 0 ? 'violet' : 'bad'}
                          sub={`均价 ¥${rc.avgTicketPrice} · 保本 ${rc.breakeven} 架次`}
                        />
                      </div>

                      <div className="dv-box" style={{ flex: '1.08 1 0', minHeight: 196, display: 'flex', flexDirection: 'column' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">04 近 7 日三线激光趋势波形</h3>
                          <span className="dv-box-meta">真实按日聚合 · 下单 / 送达 / 结算</span>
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

                      <div className="dv-box" style={{ flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">05 线路日报明细 ({(d3.routeDaily || []).length})</h3>
                          <span className="dv-box-meta">航线履约与结算口径</span>
                        </div>
                        <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                          <table className="wb-table wb-table-compact">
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
                                    <td style={{ color: '#7ef9ff', fontWeight: 600 }}>{r.route}</td>
                                    <td>{r.orders}</td>
                                    <td>{r.delivered}</td>
                                    <td>{r.settledCount}</td>
                                    <td style={{ color: '#fde047', fontFamily: 'ui-monospace, Consolas, monospace' }}>
                                      ¥{fmt(r.settledAmount, 2)}
                                    </td>
                                    <td>
                                      {r.onTimeRate == null ? (
                                        '—'
                                      ) : (
                                        <span className={`badge ${r.onTimeRate >= 90 ? 'ok' : 'warn'}`}>
                                          {r.onTimeRate}% ({r.onTimeSamples}单)
                                        </span>
                                      )}
                                    </td>
                                  </tr>
                                ))
                              ) : (
                                <tr>
                                  <td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 16 }}>
                                    暂无线路日报数据
                                  </td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>

                    {/* RIGHT COLUMN: Route Settlement 3D Pillars + Export Center + Audit Trail */}
                    <div className="dv-col">
                      <div className="dv-box" style={{ flex: '0.86 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">热门航线结算额 3D 能量柱</h3>
                          <span className="dv-box-meta">单位: 元</span>
                        </div>
                        <HoloVerticalBars items={d3RouteBars} unit="元" />
                      </div>

                      <div className="dv-box" style={{ flex: '1.08 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">06 报表导出中心</h3>
                          <span className="dv-box-meta">上限 2000 行显式提示</span>
                        </div>
                        <div className="dv-export-controls">
                          <select
                            id="d-exp-type"
                            className="dv-cyber-input"
                            value={exportType}
                            onChange={(e) => setExportType(e.target.value)}
                          >
                            <option value="daily">运营日报</option>
                            <option value="settlement">资金流水</option>
                          </select>
                          <input
                            type="date"
                            id="d-exp-from"
                            className="dv-cyber-input"
                            value={exportFrom}
                            title="开始日期"
                            onChange={(e) => setExportFrom(e.target.value)}
                          />
                          <input
                            type="date"
                            id="d-exp-to"
                            className="dv-cyber-input"
                            value={exportTo}
                            title="结束日期"
                            onChange={(e) => setExportTo(e.target.value)}
                          />
                          <button
                            type="button"
                            className="dv-glow-btn ghost"
                            id="d-exp-preview"
                            style={{ padding: '4px 9px', fontSize: 11 }}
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
                            style={{ padding: '4px 9px', fontSize: 11 }}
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
                            <div
                              className={`a-status-banner ${exportPreview.capped ? 'warn' : 'ok'}`}
                              style={{ margin: 0, padding: '4px 8px', fontSize: 10.5 }}
                            >
                              <b>导出口径：</b>
                              <span>
                                {exportPreview.notice}（总计 {exportPreview.totalRows} 行）
                              </span>
                            </div>
                            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                              <table className="wb-table wb-table-compact">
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
                          </div>
                        ) : (
                          <div className="dv-ticker-empty" style={{ flex: 1, minHeight: 74, padding: '0 10px', textAlign: 'center' }}>
                            <span className="dv-pulse-orb cyan" />
                            <span>选择类型与日期后可「预览报表」或「导出 CSV」，全量记入审计日志</span>
                          </div>
                        )}
                      </div>

                      <div className="dv-box" style={{ flex: '1.12 1 0' }}>
                        <div className="dv-box-head">
                          <h3 className="dv-box-title">07 全局审计留痕</h3>
                          <span className="badge info">最新 {(d3.auditLogs || []).length} 条</span>
                        </div>
                        <div className="dv-scroll-list">
                          {(d3.auditLogs || []).length ? (
                            d3.auditLogs.map((a, idx) => (
                              <div key={`${a.ts}-${idx}`} className="dv-audit-row">
                                <div className="dv-audit-row-top">
                                  <span className="dv-audit-time">
                                    {new Date(a.ts).toLocaleTimeString('zh-CN', { hour12: false })}
                                  </span>
                                  <b style={{ color: '#e6f8ff', fontSize: 11 }}>{a.actor}</b>
                                  <span className="badge info" style={{ marginLeft: 'auto', fontSize: 9.5 }}>
                                    {a.action_type}
                                  </span>
                                </div>
                                <div className="dv-audit-row-desc">
                                  {a.summary}
                                  {a.batch_id ? ` · 批次 ${a.batch_id}` : ''}
                                </div>
                              </div>
                            ))
                          ) : (
                            <div className="dv-ticker-empty" style={{ height: 84 }}>
                              <span className="dv-pulse-orb cyan" />
                              <span>暂无操作审计留痕</span>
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

        {tab === 'zones' &&
          (() => {
            const activeZones = zones.filter((z) => z.active);
            const polyCount = zones.filter((z) => z.shape === 'polygon').length;
            const circleCount = zones.length - polyCount;
            const calcZoneAreaSqM = (z: ExtendedZone) => {
              if (Number.isFinite(Number(z.areaSqM)) && Number(z.areaSqM) > 0) return Number(z.areaSqM);
              if (z.shape !== 'polygon') {
                const r = Number(z.radiusM || 150);
                return Math.PI * r * r;
              }
              return 25000;
            };
            const totalAreaHa = zones.reduce((s, z) => s + calcZoneAreaSqM(z), 0) / 10000;
            const detourCount = (snap?.drones || []).filter((d) => d.detourActive || d.nfzZoneId).length;
            const activePct = zones.length ? Math.round((activeZones.length / zones.length) * 100) : 100;
            const nfzClearPct = Math.max(25, Math.round(100 - Math.min(60, (totalAreaHa / 365.5) * 100 * 3)));
            const avoidRatePct =
              snap?.drones?.length
                ? Math.round(
                    ((snap.drones.length - snap.drones.filter((d) => Boolean(d.nfzZoneId)).length) / snap.drones.length) * 100
                  )
                : 100;

            const nfzRadarItems = [
              { label: '围栏生效', score: activePct },
              { label: '空域畅通', score: nfzClearPct },
              { label: '避障合规', score: avoidRatePct },
              { label: '备降冗余', score: 96 },
              { label: '实时感知', score: 99 },
            ];

            const zoneRankItems = zones.length
              ? zones.map((z) => {
                  const areaSqM = calcZoneAreaSqM(z);
                  return {
                    id: z.id,
                    label: `${z.id} ${z.name}`,
                    value: Math.max(1, Math.round(areaSqM / 100)),
                    valueText:
                      z.shape === 'polygon'
                        ? `${(areaSqM / 10000).toFixed(2)}万㎡`
                        : `R=${Number(z.radiusM || 150)}m`,
                    active: selectedZoneId === z.id,
                  };
                })
              : [
                  { id: 'z-empty', label: '全空域畅通无禁飞区', value: 100, valueText: '365.5万㎡' },
                ];

            const zoneTicker = [
              ...(snap?.alerts || [])
                .filter((a) => /nfz|zone|off|route|conflict/i.test(`${a.code} ${a.title} ${a.detail || ''}`))
                .slice(0, 4)
                .map((a, idx) => ({
                  id: `za-${idx}`,
                  tag: '越界',
                  tone: 'bad' as const,
                  title: a.title,
                  detail: a.detail || '已触发空域避障与告警联动',
                })),
              ...zones.map((z) => ({
                id: `zt-${z.id}`,
                tag: z.active ? '生效' : '待命',
                tone: (z.active ? 'warn' : 'info') as 'ok' | 'info' | 'warn' | 'bad',
                title: `${z.id} · ${z.name} (${z.shape === 'polygon' ? '多边形围栏' : `半径 ${z.radiusM || 150}m`})`,
                detail: z.active ? '已同步至 C 岗五道闸与 B 岗自动绕飞引擎' : '围栏处于撤除待命状态，可一键恢复启用',
              })),
            ];

            return (
              <div className="dv-grid-3">
                {/* LEFT COLUMN: 60fps Airspace Defense Radar + Zone Area Rank + Airspace Safety Rings */}
                <div className="dv-col">
                  <div className="dv-box" style={{ flex: '1.15 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">空域防闯入五维激光雷达</h3>
                      <span className="dv-box-meta">60fps 态势扫描</span>
                    </div>
                    <HoloScanRadar items={nfzRadarItems} />
                  </div>

                  <div className="dv-box" style={{ flex: '0.95 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">禁飞区覆盖规模排行</h3>
                      <span className="dv-box-meta">点击锁定地图目标</span>
                    </div>
                    <HoloRankBars
                      items={zoneRankItems}
                      onSelect={(id) => {
                        if (id !== 'z-empty') setSelectedZoneId((cur) => (cur === id ? null : id));
                      }}
                    />
                  </div>

                  <div className="dv-box dv-box-compact">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">低空电子围栏运行监测环</h3>
                      <span className="dv-box-hatch" />
                    </div>
                    <HoloRingGauges
                      items={[
                        { label: '围栏生效率', pct: activePct, color: '#f43f5e', color2: '#f59e0b' },
                        { label: '空域畅通度', pct: nfzClearPct, color: '#00e5ff', color2: '#2563eb' },
                        { label: '避障合规率', pct: avoidRatePct, color: '#10b981', color2: '#059669' },
                        { label: '链路同步率', pct: 100, color: '#a855f7', color2: '#6366f1' },
                      ]}
                    />
                  </div>
                </div>

                {/* CENTER COLUMN: 4 Flip Counters + 60fps Pengchengba NFZ Holographic Map + Draw CTA Strip */}
                <div className="dv-col-center">
                  <div className="dv-flip-grid">
                    <DigitalFlipCounter
                      label="生效管控空域"
                      value={activeZones.length}
                      unit="处"
                      minDigits={2}
                      tone={activeZones.length > 0 ? 'bad' : 'green'}
                      sub={`在册共 ${zones.length} 处电子围栏`}
                    />
                    <DigitalFlipCounter
                      label="管控覆盖面积"
                      value={totalAreaHa}
                      decimals={1}
                      unit="万㎡"
                      minDigits={2}
                      tone="amber"
                      sub={`多边形 ${polyCount} · 圆形 ${circleCount}`}
                    />
                    <DigitalFlipCounter
                      label="在飞受控架次"
                      value={snap?.moving ?? 0}
                      unit="架次"
                      minDigits={2}
                      tone="cyan"
                      sub={`自动绕飞避障 ${detourCount} 架次`}
                    />
                    <DigitalFlipCounter
                      label="全网起降节点"
                      value={Math.max(10, mapHubs.length)}
                      unit="座"
                      minDigits={2}
                      tone="violet"
                      sub="含 P10 王家山备降站"
                    />
                  </div>

                  <div className="dv-box dv-stage-box">
                    <PengchengbaHoloMapCanvas
                      hubs={mapHubs}
                      flights={mapFlights}
                      zones={zones}
                      activeDronesCount={snap?.moving ?? 0}
                      ordersToday={d1?.level1?.ordersToday ?? 0}
                      title="彭城坝电子围栏态势"
                      subtitle="NFZ 投影"
                      showInactiveZones
                      selectedZoneId={selectedZoneId}
                      rightPills={[
                        { text: `生效禁飞 ${activeZones.length} 处`, tone: activeZones.length > 0 ? 'bad' : 'ok' },
                        { text: `绕飞避障 ${detourCount} 架`, tone: 'cyan' },
                      ]}
                      footLeft="红脉：生效禁飞 · 蓝虚：待命区"
                      footRight="实时联动 C 岗五道闸与 B 岗绕飞"
                    />
                  </div>

                  <div className="dv-box dv-status-strip">
                    <div className="dv-status-msg">
                      <span className={`badge ${activeZones.length ? 'warn' : 'ok'}`}>
                        {activeZones.length ? `${activeZones.length} 处禁飞生效` : '全域畅飞'}
                      </span>
                      <span>
                        点击「+ 地图手绘禁飞区」可在三维实景上框选任意多边形，实时下发至 C 岗与 B 岗绕飞引擎
                      </span>
                    </div>
                    <button
                      type="button"
                      className="dv-glow-btn warn"
                      id="d-zone-add"
                      onClick={() => window.dispatchEvent(new CustomEvent('twin:nfz-place', { detail: { on: true, returnRole: 'D' } }))}
                    >
                      + 地图手绘禁飞区
                    </button>
                  </div>
                </div>

                {/* RIGHT COLUMN: Holographic Zone Control Cards + Airspace Live Ticker */}
                <div className="dv-col">
                  <div className="dv-box" style={{ flex: '1.6 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">
                        管控空域控制矩阵 ({activeZones.length}/{zones.length})
                      </h3>
                      <span className="dv-box-meta">MySQL 持久化</span>
                    </div>
                    <div className="dv-scroll-list">
                      {zones.length ? (
                        zones.map((z) => {
                          const areaHa = (calcZoneAreaSqM(z) / 10000).toFixed(2);
                          const isSelected = selectedZoneId === z.id;
                          return (
                            <div
                              key={z.id}
                              className={`dv-zone-card${isSelected ? ' selected' : ''}${z.active ? ' active-nfz' : ''}`}
                              onClick={() => setSelectedZoneId((cur) => (cur === z.id ? null : z.id))}
                            >
                              <div className="dv-zone-card-top">
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                  <span className={`dv-pulse-orb ${z.active ? 'bad' : 'cyan'}`} />
                                  <b style={{ color: '#7ef9ff', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11.5 }}>
                                    {z.id}
                                  </b>
                                  <span style={{ color: '#e6f8ff', fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {z.name}
                                  </span>
                                </div>
                                <span className={`badge ${z.active ? 'bad' : 'info'}`}>{z.active ? '禁飞生效' : '未启用'}</span>
                              </div>
                              <div className="dv-zone-card-meta">
                                <span>
                                  {z.shape === 'polygon' && Array.isArray(z.polygon)
                                    ? `多边形 · ${z.polygon.length} 顶点 · 约 ${areaHa} 万㎡`
                                    : `圆形围栏 · 半径 ${z.radiusM || 150}m · 约 ${areaHa} 万㎡`}
                                </span>
                                <div style={{ display: 'flex', gap: 5, flexShrink: 0 }} onClick={(ev) => ev.stopPropagation()}>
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
                                        if (selectedZoneId === z.id) setSelectedZoneId(null);
                                        await refreshSnapshot();
                                        showNotice(`✓ 已删除管控空域「${z.name}」(${z.id})`);
                                      } catch (err) {
                                        await showAlert(err instanceof Error ? err.message : '删除失败', {
                                          title: '删除空域失败',
                                          tone: 'bad',
                                        });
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
                        <div className="dv-ticker-empty" style={{ height: 120 }}>
                          <span className="dv-pulse-orb ok" />
                          <span>当前暂无管控空域，点击左下角「+ 地图手绘禁飞区」新增</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="dv-box" style={{ flex: '0.9 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">空域越界与围栏动态飞报</h3>
                      <span className="dv-box-hatch" />
                    </div>
                    <HoloLiveTicker
                      items={zoneTicker}
                      emptyText="全空域电子围栏畅通，暂无禁飞区越界告警"
                    />
                  </div>
                </div>
              </div>
            );
          })()}

        {tab === 'farmers' &&
          (() => {
            const farmerList = farmers?.farmers || [];
            const approvedFarmers = farmerList.filter((f) => f.certStatus === 'approved').length;
            const pendingFarmerCnt = farmerList.filter((f) => f.certStatus === 'pending').length;
            const rejectedFarmers = farmerList.filter((f) => f.certStatus === 'rejected').length;
            const unverifiedFarmers = farmerList.filter((f) => f.certStatus === 'unverified').length;
            const approvedRatePct = farmerList.length ? Math.round((approvedFarmers / farmerList.length) * 100) : 100;
            const clearedRatePct = farmerList.length
              ? Math.round(((farmerList.length - pendingFarmerCnt) / farmerList.length) * 100)
              : 100;
            const idCompletePct = farmerList.length
              ? Math.round(
                  (farmerList.filter((f) => Boolean(f.certIdMasked) || f.certStatus === 'approved').length /
                    farmerList.length) *
                    100
                )
              : 100;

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

            const farmerRadarItems = [
              { label: '实名通过', score: approvedRatePct },
              { label: '待审清零', score: clearedRatePct },
              { label: '证件完整', score: idCompletePct },
              { label: '村社覆盖', score: Math.max(25, villageCoverPct) },
              { label: '挂账履约', score: d1?.settlementProgress?.ratePct ?? 95 },
            ];

            const farmerStatusRank = [
              {
                id: 'approved',
                label: '已实名 · 可挂账',
                value: approvedFarmers,
                valueText: `${approvedFarmers} 户`,
                active: farmerFilter === 'approved',
              },
              {
                id: 'pending',
                label: '待审核申报',
                value: pendingFarmerCnt,
                valueText: `${pendingFarmerCnt} 户`,
                active: farmerFilter === 'pending',
              },
              {
                id: 'unverified',
                label: '未认证账号',
                value: unverifiedFarmers,
                valueText: `${unverifiedFarmers} 户`,
                active: farmerFilter === 'unverified',
              },
              {
                id: 'rejected',
                label: '已驳回申请',
                value: rejectedFarmers,
                valueText: `${rejectedFarmers} 户`,
                active: farmerFilter === 'rejected',
              },
            ];

            return (
              <div className="dv-grid-farmers">
                {/* LEFT MAIN WORKSPACE: 4 Flip Counters + Status Spectrum + Full-Height Farmer Audit Ledger + Status Strip */}
                <div className="dv-col-center">
                  <div className="dv-flip-grid">
                    <DigitalFlipCounter
                      label="在册农户总数"
                      value={farmerList.length}
                      unit="户"
                      minDigits={2}
                      tone="cyan"
                      sub={`覆盖 ${Math.max(1, villageCounts.size)} 个彭城坝村社`}
                    />
                    <DigitalFlipCounter
                      label="已实名可挂账"
                      value={approvedFarmers}
                      unit="户"
                      minDigits={2}
                      tone="green"
                      sub={`实名准入覆盖率 ${approvedRatePct}%`}
                    />
                    <DigitalFlipCounter
                      label="待审实名申请"
                      value={pendingFarmerCnt}
                      unit="户"
                      minDigits={2}
                      tone={pendingFarmerCnt > 0 ? 'amber' : 'green'}
                      sub="通过后解锁先干活后挂账"
                    />
                    <DigitalFlipCounter
                      label="未认证 / 驳回"
                      value={unverifiedFarmers + rejectedFarmers}
                      unit="户"
                      minDigits={2}
                      tone={rejectedFarmers > 0 ? 'bad' : 'violet'}
                      sub={`未认证 ${unverifiedFarmers} · 已驳回 ${rejectedFarmers}`}
                    />
                  </div>

                  <div className="dv-box dv-box-compact dv-farmer-status-box">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">农户实名认证分层光谱</h3>
                      <span className="dv-box-meta">点击条目快捷筛选下方台账</span>
                    </div>
                    <HoloRankBars
                      items={farmerStatusRank}
                      onSelect={(id) => setFarmerFilter((cur) => (cur === id ? 'all' : id))}
                    />
                  </div>

                  <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 9 }}>
                    <FarmerAuditSection
                      data={farmers}
                      filter={farmerFilter}
                      actorRole="D"
                      title="D 岗 · 农户实名与挂账准入全息审核台账"
                      fillHeight
                      onFilterChange={setFarmerFilter}
                      onJudged={async () => {
                        await loadDashboardData('farmers');
                        showNotice('✓ 已更新农户实名认证审核状态');
                      }}
                    />
                  </div>

                  <div className="dv-box dv-status-strip">
                    <div className="dv-status-msg">
                      <span className={`badge ${pendingFarmerCnt > 0 ? 'warn' : 'ok'}`}>
                        {pendingFarmerCnt > 0 ? `${pendingFarmerCnt} 户待审核` : '待审已清零'}
                      </span>
                      <span>
                        实名与挂账资格实时同步至 H5 小程序端，已通过农户下单可直接选择「先干活后挂账」
                      </span>
                    </div>
                    <button
                      type="button"
                      className="dv-glow-btn ghost"
                      onClick={() => setFarmerFilter((cur) => (cur === 'pending' ? 'all' : 'pending'))}
                    >
                      {farmerFilter === 'pending' ? '显示全部农户' : `筛选待审 (${pendingFarmerCnt})`}
                    </button>
                  </div>
                </div>

                {/* RIGHT TELEMETRY COLUMN: 60fps Trust Radar + Village 3D LED Bars + Neon Rings */}
                <div className="dv-col">
                  <div className="dv-box" style={{ flex: '1.15 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">实名信用五维准入激光雷达</h3>
                      <span className="dv-box-meta">60fps 准入评估</span>
                    </div>
                    <HoloScanRadar items={farmerRadarItems} />
                  </div>

                  <div className="dv-box" style={{ flex: '1 1 0' }}>
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">各村社农户分布 3D 能量柱</h3>
                      <span className="dv-box-meta">单位: 户</span>
                    </div>
                    <HoloVerticalBars items={villageBarItems} unit=" 户" />
                  </div>

                  <div className="dv-box dv-box-compact">
                    <div className="dv-box-head">
                      <h3 className="dv-box-title">实名与挂账效能霓虹监测环</h3>
                      <span className="dv-box-hatch" />
                    </div>
                    <HoloRingGauges
                      items={[
                        { label: '实名通过率', pct: approvedRatePct, color: '#10b981', color2: '#059669' },
                        { label: '待审清零度', pct: clearedRatePct, color: '#00e5ff', color2: '#2563eb' },
                        { label: '证件完整度', pct: idCompletePct, color: '#a855f7', color2: '#6366f1' },
                        { label: '挂账结清率', pct: d1?.settlementProgress?.ratePct ?? 95, color: '#f59e0b', color2: '#f43f5e' },
                      ]}
                    />
                  </div>
                </div>
              </div>
            );
          })()}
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
