import React, { useMemo, useState } from 'react';
import { useTwinSelector } from '../store/twinStore';
import { showAlert } from '../utils/dialog';
import type { AwaitingBOrder } from '../../types/twin';

const EMPTY_LIST: AwaitingBOrder[] = [];

function openBReceipt(droneId: string) {
  window.dispatchEvent(new CustomEvent('twin:open-b-receipt', { detail: { droneId } }));
}

export function GlobalBPopup() {
  const role = useTwinSelector((s) => s.role);
  const rawList = useTwinSelector((s) => s.snapshot?.awaitingBOrders);
  const list = rawList ?? EMPTY_LIST;
  const [minimizedKeys, setMinimizedKeys] = useState<string[]>([]);
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);

  const minimizedSet = useMemo(() => new Set(minimizedKeys), [minimizedKeys]);
  const pendingSet = useMemo(() => new Set(pendingKeys), [pendingKeys]);

  if (!list.length) {
    return <div className="b-global-popup" id="b-global-popup" />;
  }

  const inB = role === 'B';
  const countdownText = (order: AwaitingBOrder) =>
    order.timedOut ? '超时告警 (>15s)' : `倒计时 ${order.remainSec}s`;

  async function handleConfirm(order: AwaitingBOrder) {
    const key = String(order.taskId ?? order.id);
    if (pendingSet.has(key)) return;
    setPendingKeys((prev) => [...prev, key]);
    try {
      const res = await fetch('/api/b/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: order.id, taskId: order.taskId, actor: 'B' }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || '安检放行失败');
      window.dispatchEvent(new CustomEvent('twin:refresh-panel'));
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '安检放行失败', { title: '安检放行失败', tone: 'bad' });
    } finally {
      setPendingKeys((prev) => prev.filter((k) => k !== key));
    }
  }

  return (
    <div className="b-global-popup open" id="b-global-popup">
      {!inB ? (
        <div className={`b-global-card b-global-notice${list.some((o) => o.timedOut) ? ' urgent' : ''}`}>
          <b>{list.length} 个架次待 B 岗安检</b>
          <button type="button" className="cmd tiny" onClick={() => openBReceipt(list[0].droneId)}>
            前往 B 岗
          </button>
        </div>
      ) : (
        list.map((bo) => {
          const key = String(bo.taskId ?? bo.id);
          const minimized = minimizedSet.has(key);
          const pending = pendingSet.has(key);
          const srcLabel = bo.source === 'miniapp' ? '小程序' : bo.source === 'd_live' ? 'D岗直播' : '调度指派';

          if (minimized) {
            return (
              <div key={key} className={`b-global-card${bo.timedOut ? ' urgent' : ''}`}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <b style={{ color: '#ffd27a', fontSize: 12 }}>
                    📥 B岗待安检接单：{bo.id} · {bo.droneId} · <span data-b-popup-timer>{countdownText(bo)}</span>
                  </b>
                  <div style={{ display: 'flex', gap: 5 }}>
                    <button
                      type="button"
                      className="cmd tiny"
                      onClick={() => setMinimizedKeys((prev) => prev.filter((k) => k !== key))}
                    >
                      展开核验
                    </button>
                  </div>
                </div>
              </div>
            );
          }

          return (
            <div key={key} className={`b-global-card${bo.timedOut ? ' urgent' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="badge warn">{srcLabel}</span>
                  <b style={{ color: '#fff', fontSize: 13 }}>B岗指令接单 · {bo.droneId}</b>
                </div>
                <span className={`badge ${bo.timedOut ? 'bad' : 'warn'}`} data-b-popup-timer>
                  {countdownText(bo)}
                </span>
              </div>

              <div style={{ fontSize: 11.5, color: '#dbe7f2', lineHeight: 1.5 }}>
                <div>
                  单号 <b>{bo.id}</b> · {bo.receiverName} · {bo.cargoName} <b>{bo.weight_kg} kg</b>
                </div>
                <div style={{ color: '#8fd6ff' }}>
                  航线：{bo.fromName || bo.from_port} → {bo.toName || bo.to_port}（{bo.routeDistM || 0} m · 预计耗电{' '}
                  {bo.estBatteryPct || 0}%）
                </div>
              </div>

              <div className="b-check-grid">
                <div className={`b-check-item ${bo.batteryOk ? 'ok' : 'bad'}`}>
                  <span>电量校验</span>
                  <b>
                    {bo.batteryPct}% {bo.batteryOk ? '✓' : '✗'}
                  </b>
                </div>
                <div className={`b-check-item ${bo.healthOk ? 'ok' : 'bad'}`}>
                  <span>机体健康</span>
                  <b>
                    {bo.healthScore}分 {bo.healthOk ? '✓' : '✗'}
                  </b>
                </div>
                <div className={`b-check-item ${bo.windOk ? 'ok' : 'bad'}`}>
                  <span>实时风速</span>
                  <b>
                    {bo.windMps}m/s {bo.windOk ? '✓' : '✗'}
                  </b>
                </div>
                <div className={`b-check-item ${bo.nfzClear ? 'ok' : 'bad'}`}>
                  <span>禁飞空域</span>
                  <b>{bo.nfzClear ? '净空 ✓' : '受限 ✗'}</b>
                </div>
                <div className={`b-check-item ${bo.operationOk ? 'ok' : 'bad'}`}>
                  <span>预约/排班/权限</span>
                  <b>{bo.operationOk ? '符合 ✓' : '受限 ✗'}</b>
                </div>
              </div>

              {bo.preflightBlockers?.length ? (
                <div className="bad small">{bo.preflightBlockers.join('、')}</div>
              ) : null}

              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button
                  type="button"
                  className="ctrl small go"
                  style={{ flex: 1.6 }}
                  disabled={pending || bo.preflightOk === false}
                  title={bo.preflightBlockers?.join('、')}
                  onClick={() => handleConfirm(bo)}
                >
                  {pending ? '安检放行中…' : '✓ 安检合格 · 接单起飞'}
                </button>
                <button
                  type="button"
                  className="ctrl small"
                  style={{ flex: 1 }}
                  onClick={() => openBReceipt(bo.droneId)}
                >
                  定位机体
                </button>
                <button
                  type="button"
                  className="ctrl small"
                  style={{ flex: 0.55 }}
                  onClick={() => setMinimizedKeys((prev) => (prev.includes(key) ? prev : [...prev, key]))}
                >
                  收起
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
