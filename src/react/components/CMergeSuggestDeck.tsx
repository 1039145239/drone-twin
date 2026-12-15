import { showAlert } from '../utils/dialog';
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MergeSuggestionItem, MergeSuggestionOrderBrief } from '../../types/twin';

interface CMergeSuggestDeckProps {
  verifiedPair: string;
  onCheck: (item: MergeSuggestionItem) => void;
  item: MergeSuggestionItem | undefined;
  suggestions: MergeSuggestionItem[];
  onSelect: (key: string) => void;
  proximityM: number;
  dispatchMode: 'auto' | 'confirm_b';
  onMergeDispatch: (item: MergeSuggestionItem) => Promise<void>;
  onIgnore: (pairKey: string) => Promise<void>;
  onChangeProximity: (nextM: number) => Promise<void>;
}

const PROXIMITY_OPTIONS = [300, 500, 800, 1200];

const ORDER_STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  pending: { text: '待派单', cls: 'info' },
  assigned: { text: '已派单', cls: 'ok' },
  enroute: { text: '执飞中', cls: 'ok' },
  delivered: { text: '已送达', cls: 'ok' },
  cancelled: { text: '已取消', cls: 'warn' },
};

function OrderLine({
  order,
  primary = false,
  onInspect,
}: {
  order: MergeSuggestionOrderBrief;
  primary?: boolean;
  onInspect: (order: MergeSuggestionOrderBrief, primary: boolean) => void;
}) {
  const label = primary ? '原单' : '拼单';
  return (
    <button
      type="button"
      className={'c-merge-ord-line' + (order.id.length > 12 ? ' long-id' : '')}
      aria-label={label + ' ' + order.id + '，查看订单详情'}
      onClick={() => onInspect(order, primary)}
    >
      <span className={'c-merge-kind' + (primary ? ' original' : '')}>{label}</span>
      <b>{order.id}</b>
      <span className="c-merge-weight" title={order.serviceLabel}>
        <span>{order.serviceLabel} · </span>
        <strong>{order.weightKg} kg</strong>
      </span>
      <span className="c-merge-route">
        {order.fromName} <i aria-hidden="true">→</i> {order.toName}
      </span>
    </button>
  );
}

export function CMergeSuggestDeck({
  verifiedPair,
  onCheck,
  suggestions,
  item,
  onSelect,
  proximityM,
  dispatchMode,
  onMergeDispatch,
  onIgnore,
  onChangeProximity,
}: CMergeSuggestDeckProps) {
  const [expanded, setExpanded] = useState(true);
  const [busy, setBusy] = useState<'' | 'dispatch' | 'ignore' | 'config'>('');
  const [inspectDetail, setInspectDetail] = useState<{
    order: MergeSuggestionOrderBrief;
    primary: boolean;
  } | null>(null);

  useEffect(() => {
    if (!inspectDetail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setInspectDetail(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inspectDetail]);

  if (!item) return null;

  const index = suggestions.indexOf(item);
  const change = (step: number) =>
    onSelect(suggestions[(index + step + suggestions.length) % suggestions.length].pairKey);
  const verified = verifiedPair === item.pairKey + (item.canMerge ? ':ok' : ':blocked');
  const ok = verified && item.canMerge;
  const scatter = item.mergeType === 'scatter_consolidation';
  const checks = Object.values(item.checks);
  const failed = checks.filter((check) => !check.ok).length;
  const { metrics } = item;
  const run = async (name: typeof busy, fn: () => Promise<void>) => {
    setBusy(name);
    try {
      await fn();
    } catch (e) {
      await showAlert(e instanceof Error ? e.message : '请稍后重试', { title: '更新拼载建议失败', tone: 'warn' });
    } finally {
      setBusy('');
    }
  };
  const options = PROXIMITY_OPTIONS.includes(proximityM)
    ? PROXIMITY_OPTIONS
    : [...PROXIMITY_OPTIONS, proximityM].sort((a, b) => a - b);

  return (
    <section className="c-merge-deck" id="c-merge-suggest-deck" aria-label="拼载建议">
      <div className="c-merge-head">
        <strong>
          <span className="dv-pulse-orb cyan" />
          拼载建议
        </strong>
        <span className="c-merge-pager">
          {expanded && suggestions.length > 1 && (
            <button type="button" disabled={!!busy} aria-label="上一组建议" onClick={() => change(-1)}>
              ‹
            </button>
          )}
          <b aria-live="polite">{expanded ? index + 1 + ' / ' + suggestions.length : suggestions.length + ' 组'}</b>
          {expanded && suggestions.length > 1 && (
            <button type="button" disabled={!!busy} aria-label="下一组建议" onClick={() => change(1)}>
              ›
            </button>
          )}
        </span>
        <button
          className="c-merge-toggle"
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      </div>
      {expanded && (
        <article
          key={item.pairKey}
          className={'c-merge-card' + (!verified ? '' : ok ? ' is-ready' : ' is-blocked')}
        >
          <div className="c-merge-card-top">
            <span className="badge info">{item.sceneBadge}</span>
            <b className="c-merge-drone">
              {item.droneId} · {item.droneModel.replace(/^DJI\s+/i, '')}
            </b>
            <select
              className="c-merge-prox-select"
              aria-label="就近识别阈值"
              title="就近识别阈值"
              value={proximityM}
              disabled={!!busy}
              onChange={(e) => {
                const m = +e.target.value;
                void run('config', () => onChangeProximity(m));
              }}
            >
              {options.map((m) => (
                <option key={m} value={m}>
                  ≤ {m} m
                </option>
              ))}
            </select>
          </div>
          <div className="c-merge-orders">
            {item.primaryOrder ? (
              <OrderLine
                primary
                order={item.primaryOrder}
                onInspect={(ord, prim) => setInspectDetail({ order: ord, primary: prim })}
              />
            ) : (
              <div className="c-merge-backhaul">{item.droneId} · 空载返航途中</div>
            )}
            {[item.secondaryOrder, ...(item.additionalOrders || [])].map((order) => (
              <OrderLine
                key={order.id}
                order={order}
                onInspect={(ord, prim) => setInspectDetail({ order: ord, primary: prim })}
              />
            ))}
          </div>
          <div className="c-merge-kpis">
            <span>
              增量里程<b>+{item.corridor.incrementalKm} km</b>
            </span>
            <span>
              增量毛利
              <b className={metrics.deltaMargin >= 0 ? 'ok' : 'bad'}>
                {metrics.deltaMargin < 0 ? '−' : '+'}¥{Math.abs(metrics.deltaMargin).toFixed(0)}
              </b>
            </span>
            <span>
              剩余电量<b className={metrics.batteryReservePct >= 20 ? '' : 'bad'}>{metrics.batteryReservePct}%</b>
            </span>
            {scatter && (
              <span title={metrics.combinedWeightKg + ' / ' + metrics.maxPayloadKg + ' kg'}>
                满载率
                <b className={metrics.combinedWeightKg > metrics.maxPayloadKg ? 'bad' : ''}>
                  {metrics.loadFactorPct}%
                </b>
              </span>
            )}
          </div>
          <div className="c-merge-check-head">
            <b>拼载校验</b>
            <span role="status">
              {!verified
                ? '待校验 · 终端回车确认'
                : ok
                  ? '全部通过'
                  : failed
                    ? failed + ' 项未通过'
                    : '航线不满足拼载条件'}
            </span>
          </div>
          <div className="c-merge-checks">
            {checks.map((ck) => (
              <span
                key={ck.label}
                className={'c-merge-ck ' + (!verified ? 'pending' : ck.ok ? 'ok' : 'bad')}
                title={verified ? ck.detail : ck.label}
              >
                <i aria-hidden="true">{!verified ? '○' : ck.ok ? '✓' : '×'}</i>
                {ck.label}
              </span>
            ))}
          </div>
          {verified && (
            <p className="c-merge-note">
              {ok ? item.corridor.note : item.rejectReason || item.corridor.note || '未通过校验，暂不能派单'}
            </p>
          )}
          <div className="c-merge-actions">
            <button
              type="button"
              className={'dv-glow-btn' + (ok ? ' ok' : '')}
              disabled={!!busy}
              onClick={() => (ok ? void run('dispatch', () => onMergeDispatch(item)) : onCheck(item))}
            >
              {busy === 'dispatch'
                ? '派单中…'
                : ok
                  ? dispatchMode === 'confirm_b'
                    ? '确认派给 D 岗'
                    : '确认拼单派发'
                  : verified
                    ? '重新校验'
                    : scatter
                      ? '拼满载一起飞（并校验）'
                      : '合并派单（并校验）'}
            </button>
            <button
              type="button"
              className="dv-glow-btn ghost"
              disabled={!!busy}
              onClick={() => void run('ignore', () => onIgnore(item.pairKey))}
            >
              忽略
            </button>
          </div>
        </article>
      )}
      {inspectDetail &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="wb-modal open c-merge-detail-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="c-merge-detail-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setInspectDetail(null);
            }}
          >
            <div className="wb-box c-merge-detail-box">
              <div className="c-merge-detail-head">
                <div className="c-merge-detail-title-wrap">
                  <span className={`c-merge-kind ${inspectDetail.primary ? 'original' : ''}`}>
                    {inspectDetail.primary ? '原单' : '拼单'}
                  </span>
                  <h3 id="c-merge-detail-title">{inspectDetail.order.id}</h3>
                  <span
                    className={`badge ${
                      (ORDER_STATUS_LABEL[inspectDetail.order.status] || { cls: 'info' }).cls
                    }`}
                  >
                    {(ORDER_STATUS_LABEL[inspectDetail.order.status] || { text: inspectDetail.order.status }).text}
                  </span>
                </div>
                <button
                  type="button"
                  className="cmd tiny"
                  onClick={() => setInspectDetail(null)}
                >
                  关闭 ✕
                </button>
              </div>

              <div className="c-merge-detail-route">
                <div>
                  <small>起运站点</small>
                  <b>{inspectDetail.order.fromName}</b>
                </div>
                <span className="c-merge-detail-arrow" aria-hidden="true">→</span>
                <div>
                  <small>送达站点</small>
                  <b>{inspectDetail.order.toName}</b>
                </div>
              </div>

              <div className="c-merge-detail-grid">
                <div className="c-merge-detail-cell">
                  <span>货物名称</span>
                  <b>{inspectDetail.order.cargoName}</b>
                </div>
                <div className="c-merge-detail-cell">
                  <span>业务类型</span>
                  <b>{inspectDetail.order.serviceLabel}</b>
                </div>
                <div className="c-merge-detail-cell">
                  <span>货物载重</span>
                  <b className="accent">{inspectDetail.order.weightKg} kg</b>
                </div>
                <div className="c-merge-detail-cell">
                  <span>推荐拼载机体</span>
                  <b>{item.droneId} · {item.droneModel.replace(/^DJI\s+/i, '')}</b>
                </div>
              </div>

              <div className="c-merge-detail-summary">
                <span>拼载方案：{item.sceneBadge}</span>
                <span>总载重 {metrics.combinedWeightKg}/{metrics.maxPayloadKg} kg（满载率 {metrics.loadFactorPct}%）</span>
                <span>增量里程 +{item.corridor.incrementalKm} km</span>
              </div>

              <div className="c-merge-detail-foot">
                <button
                  type="button"
                  className="dv-glow-btn"
                  onClick={() => setInspectDetail(null)}
                >
                  我知道了
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </section>
  );
}
