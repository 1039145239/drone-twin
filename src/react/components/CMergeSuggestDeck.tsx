import React, { useState } from 'react';
import type { MergeSuggestionItem } from '../../types/twin';

interface CMergeSuggestDeckProps {
  suggestions: MergeSuggestionItem[];
  proximityM: number;
  dispatchMode: 'auto' | 'confirm_b';
  onMergeDispatch: (item: MergeSuggestionItem) => Promise<void>;
  onIgnore: (pairKey: string) => Promise<void>;
  onChangeProximity: (nextM: number) => Promise<void>;
}

const PROXIMITY_OPTIONS = [300, 500, 800, 1200];

export function CMergeSuggestDeck({
  suggestions,
  proximityM,
  dispatchMode,
  onMergeDispatch,
  onIgnore,
  onChangeProximity,
}: CMergeSuggestDeckProps) {
  const [expanded, setExpanded] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [proxBusy, setProxBusy] = useState(false);

  if (!suggestions.length) return null;

  const readyCount = suggestions.filter((s) => s.canMerge).length;

  return (
    <div className="c-merge-deck" id="c-merge-suggest-deck">
      <div className="c-merge-head">
        <div className="c-merge-title-wrap">
          <span className={`dv-pulse-orb ${readyCount > 0 ? 'cyan' : 'amber'}`} />
          <b>可合并 / 拼满载建议</b>
          <span className={`badge ${readyCount > 0 ? 'ok' : 'warn'}`}>
            {readyCount > 0 ? `${readyCount} 项推荐` : `${suggestions.length} 项待校验`}
          </span>
        </div>
        <div className="c-merge-head-actions">
          <select
            className="c-merge-prox-select"
            aria-label="就近识别阈值"
            title="可调就近判定阈值"
            disabled={proxBusy}
            value={PROXIMITY_OPTIONS.includes(proximityM) ? proximityM : 500}
            onChange={async (e) => {
              const val = Number(e.target.value);
              setProxBusy(true);
              try {
                await onChangeProximity(val);
              } finally {
                setProxBusy(false);
              }
            }}
          >
            {PROXIMITY_OPTIONS.map((m) => (
              <option key={m} value={m}>
                就近 ≤{m}m
              </option>
            ))}
          </select>
          <button
            type="button"
            className="cmd tiny"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开'}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="c-merge-list">
          {suggestions.slice(0, 3).map((item) => {
            const busy = busyKey === item.pairKey;
            const isScatter = item.mergeType === 'scatter_consolidation';
            const isBackhaul = item.mergeType === 'return_backhaul';
            const checkList = Object.values(item.checks || {});

            return (
              <div
                key={item.pairKey}
                className={`c-merge-card${item.canMerge ? ' is-ready' : ' is-blocked'} type-${item.mergeType}`}
              >
                <div className="c-merge-card-top">
                  <span className={`badge ${isScatter ? 'info' : isBackhaul ? 'warn' : 'ok'}`}>
                    {item.sceneBadge}
                  </span>
                  <span className="c-merge-drone">
                    {item.droneId} · {item.droneModel.replace(/^DJI\s+/i, '')}
                  </span>
                  <span className={`c-merge-verdict ${item.canMerge ? 'ok' : 'bad'}`}>
                    {item.canMerge ? '四道全过 ✓' : '不建议硬拼'}
                  </span>
                </div>

                <div className="c-merge-orders">
                  {item.primaryOrder ? (
                    <div className="c-merge-ord-line">
                      <em>原单</em>
                      <b>{item.primaryOrder.id}</b>
                      <span>
                        {item.primaryOrder.fromName} → {item.primaryOrder.toName} ({item.primaryOrder.serviceLabel}·{item.primaryOrder.weightKg}kg)
                      </span>
                    </div>
                  ) : (
                    <div className="c-merge-ord-line">
                      <em>返航</em>
                      <b>{item.droneId}</b>
                      <span>空载回巢途中 · 消灭空返</span>
                    </div>
                  )}
                  <div className="c-merge-ord-line">
                    <em>{isScatter ? '拼单' : '顺路'}</em>
                    <b>{item.secondaryOrder.id}</b>
                    <span>
                      {item.secondaryOrder.fromName} → {item.secondaryOrder.toName} ({item.secondaryOrder.serviceLabel}·{item.secondaryOrder.weightKg}kg)
                    </span>
                  </div>
                </div>

                <div className="c-merge-kpis">
                  <span>
                    增量里程 <b>+{item.corridor.incrementalKm}km</b>
                  </span>
                  <span>
                    增量毛利 <b className={item.metrics.deltaMargin >= 0 ? 'ok' : 'bad'}>
                      {item.metrics.deltaMargin >= 0 ? '+' : ''}¥{item.metrics.deltaMargin.toFixed(0)}
                    </b>
                  </span>
                  <span>
                    电量余量 <b className={item.metrics.batteryReservePct >= 20 ? 'ok' : 'bad'}>
                      {item.metrics.batteryReservePct}%
                    </b>
                  </span>
                  {isScatter && (
                    <span>
                      满载率 <b>{item.metrics.loadFactorPct}%</b>
                    </span>
                  )}
                </div>

                <div className="c-merge-checks">
                  {checkList.map((ck) => (
                    <span
                      key={ck.label}
                      className={`c-merge-ck ${ck.ok ? 'ok' : 'bad'}`}
                      title={ck.detail}
                    >
                      {ck.ok ? '✓' : '✗'} {ck.label}
                    </span>
                  ))}
                </div>

                <div className="c-merge-note">
                  {item.canMerge
                    ? `${item.corridor.note}（默认建议，需 C 岗确认）`
                    : `未通过原因：${item.rejectReason || '四道校验未全过'}（留池等单 / 单独派飞）`}
                </div>

                <div className="c-merge-actions">
                  {item.canMerge ? (
                    <button
                      type="button"
                      className="ctrl small go"
                      disabled={busy}
                      onClick={async () => {
                        setBusyKey(item.pairKey);
                        try {
                          await onMergeDispatch(item);
                        } finally {
                          setBusyKey(null);
                        }
                      }}
                    >
                      {busy
                        ? '合单派发中…'
                        : isScatter
                          ? `✓ 拼满载一起飞 (${dispatchMode === 'confirm_b' ? '派B确认' : '自动飞'})`
                          : `✓ 合并派单 (${dispatchMode === 'confirm_b' ? '派B确认' : '自动飞'})`}
                    </button>
                  ) : (
                    <span className="c-merge-no-force">校验未过 · 禁止硬拼</span>
                  )}
                  <button
                    type="button"
                    className="cmd tiny"
                    disabled={busy}
                    onClick={async () => {
                      setBusyKey(item.pairKey);
                      try {
                        await onIgnore(item.pairKey);
                      } finally {
                        setBusyKey(null);
                      }
                    }}
                  >
                    忽略
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
