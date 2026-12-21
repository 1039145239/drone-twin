import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTwinSelector } from '../store/twinStore';
import { showAlert } from '../utils/dialog';
import type { AwaitingBOrder } from '../../types/twin';

const EMPTY_LIST: AwaitingBOrder[] = [];

const OUTBOUND_CHECKS: Array<{ code: string; title: string; sub: string }> = [
  { code: '01', title: '桨叶无裂纹', sub: '碳纤桨叶与根部锁紧核验' },
  { code: '02', title: '机臂无松动', sub: '折叠卡箍与电机座紧固' },
  { code: '03', title: '电池卡扣到位', sub: '双电池插槽与压降锁止' },
  { code: '04', title: '载荷二次锁紧', sub: '货舱/吊钩承重保险复核' },
  { code: '05', title: '天线朝向正确', sub: 'RTK 双天线与数传链路' },
  { code: '06', title: '气象窗口确认', sub: '风速与阵风阈值达标' },
  { code: '07', title: '禁飞区确认', sub: '空域净空与绕飞航线核实' },
];

const TOTAL_DEMO_SEC = 45;
const PACE_THRESHOLDS = [6, 12, 19, 25, 32, 38, 45];

interface BoardState {
  checked: boolean[];
  elapsedSec: number;
  playing: boolean;
}

function createInitialBoard(): BoardState {
  return {
    checked: Array(OUTBOUND_CHECKS.length).fill(false),
    elapsedSec: 0,
    playing: false,
  };
}

function formatClock(sec: number) {
  const s = Math.max(0, Math.min(TOTAL_DEMO_SEC, Math.floor(sec)));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function openBReceipt(droneId: string) {
  window.dispatchEvent(new CustomEvent('twin:open-b-receipt', { detail: { droneId } }));
}

export function GlobalBPopup() {
  const role = useTwinSelector((s) => s.role);
  const rawList = useTwinSelector((s) => s.snapshot?.awaitingBOrders);
  const list = rawList ?? EMPTY_LIST;
  const [expanded, setExpanded] = useState('');
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);
  const [boards, setBoards] = useState<Record<string, BoardState>>({});
  const cascadeTimersRef = useRef<Map<string, number[]>>(new Map());

  function clearCascadeTimers(key?: string) {
    if (key != null) {
      const listIds = cascadeTimersRef.current.get(key);
      if (listIds) {
        for (const id of listIds) window.clearTimeout(id);
        cascadeTimersRef.current.delete(key);
      }
      return;
    }
    for (const listIds of cascadeTimersRef.current.values()) {
      for (const id of listIds) window.clearTimeout(id);
    }
    cascadeTimersRef.current.clear();
  }

  const pendingSet = useMemo(() => new Set(pendingKeys), [pendingKeys]);

  // 45 秒节奏演示驱动器（每秒递增并按节奏翻绿 7 张牌）
  useEffect(() => {
    const hasPlaying = Object.values(boards).some((b) => b.playing);
    if (!hasPlaying) return;
    const timer = window.setInterval(() => {
      setBoards((prev) => {
        let changed = false;
        const next: Record<string, BoardState> = { ...prev };
        for (const [k, b] of Object.entries(prev)) {
          if (!b.playing) continue;
          const nextSec = Math.min(TOTAL_DEMO_SEC, b.elapsedSec + 1);
          const nextChecked = b.checked.map((ok, idx) => ok || nextSec >= PACE_THRESHOLDS[idx]);
          const allGreen = nextChecked.every(Boolean);
          next[k] = {
            checked: nextChecked,
            elapsedSec: nextSec,
            playing: !allGreen && nextSec < TOTAL_DEMO_SEC,
          };
          changed = true;
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [boards]);

  useEffect(() => () => {
    clearCascadeTimers();
  }, []);

  // 清理已完成/消失的订单翻牌状态与对应定时器，保持弹窗与当前待接单同步
  useEffect(() => {
    const activeKeys = new Set(list.map((bo) => String(bo.taskId ?? bo.id)));
    for (const k of [...cascadeTimersRef.current.keys()]) {
      if (!activeKeys.has(k)) clearCascadeTimers(k);
    }
    setBoards((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeKeys.has(k))) return prev;
      const next: Record<string, BoardState> = {};
      for (const k of keys) {
        if (activeKeys.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }, [list]);

  if (!list.length || role === 'A') {
    return <div className="b-global-popup" id="b-global-popup" />;
  }

  const inB = role === 'D';

  function getBoard(key: string): BoardState {
    return boards[key] ?? createInitialBoard();
  }

  function toggleOneCard(key: string, idx: number) {
    clearCascadeTimers(key);
    setBoards((prev) => {
      const cur = prev[key] ?? createInitialBoard();
      const nextChecked = [...cur.checked];
      nextChecked[idx] = !nextChecked[idx];
      const doneCount = nextChecked.filter(Boolean).length;
      const nextElapsed = doneCount === 0
        ? 0
        : Math.max(cur.elapsedSec, PACE_THRESHOLDS[Math.min(doneCount - 1, PACE_THRESHOLDS.length - 1)]);
      return {
        ...prev,
        [key]: { checked: nextChecked, elapsedSec: nextElapsed, playing: false },
      };
    });
  }

  function flipNextCard(key: string) {
    setBoards((prev) => {
      const cur = prev[key] ?? createInitialBoard();
      const nextIdx = cur.checked.findIndex((ok) => !ok);
      if (nextIdx === -1) return prev;
      const nextChecked = [...cur.checked];
      nextChecked[nextIdx] = true;
      return {
        ...prev,
        [key]: {
          checked: nextChecked,
          elapsedSec: Math.max(cur.elapsedSec, PACE_THRESHOLDS[nextIdx]),
          playing: false,
        },
      };
    });
  }

  function togglePaceDemo(key: string) {
    clearCascadeTimers(key);
    setBoards((prev) => {
      const cur = prev[key] ?? createInitialBoard();
      const allGreen = cur.checked.every(Boolean);
      if (cur.playing) {
        return { ...prev, [key]: { ...cur, playing: false } };
      }
      const base = allGreen ? createInitialBoard() : cur;
      return { ...prev, [key]: { ...base, playing: true } };
    });
  }

  function flipAllGreen(key: string) {
    clearCascadeTimers(key);
    setBoards((prev) => {
      const cur = prev[key] ?? createInitialBoard();
      return { ...prev, [key]: { ...cur, playing: false } };
    });
    const ids: number[] = [];
    OUTBOUND_CHECKS.forEach((_, idx) => {
      const tid = window.setTimeout(() => {
        setBoards((prev) => {
          const cur = prev[key] ?? createInitialBoard();
          const nextChecked = [...cur.checked];
          nextChecked[idx] = true;
          return {
            ...prev,
            [key]: {
              checked: nextChecked,
              elapsedSec: PACE_THRESHOLDS[idx],
              playing: false,
            },
          };
        });
      }, idx * 85);
      ids.push(tid);
    });
    cascadeTimersRef.current.set(key, ids);
  }

  function resetBoard(key: string) {
    clearCascadeTimers(key);
    setBoards((prev) => ({ ...prev, [key]: createInitialBoard() }));
  }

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
      await showAlert(err instanceof Error ? err.message : '安检放行失败', { title: '出库核验确认失败', tone: 'bad' });
    } finally {
      setPendingKeys((prev) => prev.filter((k) => k !== key));
    }
  }

  return (
    <div className="b-global-popup open" id="b-global-popup">
      {!inB ? (
        <div className="b-global-card b-global-notice">
          <b>{list.length} 个架次待 D 岗出库七项核验</b>
          <button type="button" className="cmd tiny" onClick={() => openBReceipt(list[0].droneId)}>
            前往 D 岗
          </button>
        </div>
      ) : (
        list.map((bo) => {
          const key = String(bo.taskId ?? bo.id);
          const pending = pendingSet.has(key);
          const board = getBoard(key);
          const checkedCount = board.checked.filter(Boolean).length;
          const allChecked = checkedCount === OUTBOUND_CHECKS.length;
          const srcLabel = bo.source === 'miniapp' ? '小程序' : bo.source === 'd_live' ? 'B岗直播' : '调度指派';
          const routeKmTxt = bo.routeDistM
            ? (bo.routeDistM >= 1000 ? `${(bo.routeDistM / 1000).toFixed(2)} km` : `${bo.routeDistM} m`)
            : '0 m';
          const statusLabel = allChecked
            ? '全部通过 ✓'
            : board.playing
              ? `核验演示中 ${checkedCount}/7`
              : checkedCount > 0
                ? `已核对 ${checkedCount}/7`
                : '待检查';

          return (
            <div key={key} className="b-global-card b-flipboard-card">
              <div className="b-fb-head">
                <div className="b-fb-head-left">
                  <span className="badge info">{srcLabel}</span>
                  <b className="b-fb-title">出库检查 · 七项翻牌板 · {bo.droneId}</b>
                </div>
                <div className="b-fb-head-right">
                  <span className="b-fb-timer">
                    {formatClock(board.elapsedSec)} / 00:{TOTAL_DEMO_SEC}
                  </span>
                  <span className={`badge ${allChecked ? 'ok' : checkedCount > 0 ? 'info' : 'warn'}`}>
                    {statusLabel}
                  </span>
                </div>
              </div>

              <div className="b-fb-order-meta">
                <span>
                  {bo.cargoName?.includes('急需药品') && <span className="badge warn">公益档期</span>}
                  {bo.combinedIds?.length ? <>
                    <span className="badge info">拼载单</span> {bo.combinedIds.length} 单{' '}
                    <button className="dv-pill-btn on" aria-expanded={expanded === key}
                      onClick={() => setExpanded(expanded === key ? '' : key)}>单号 {bo.displayId || bo.id} {expanded === key ? '▴' : '▾'}</button>
                  </> : <>单号 <b>{bo.displayId || bo.id}</b></>} · {bo.receiverName} · {bo.cargoName} <b>{bo.combinedIds?.length ? '合计 ' : ''}{bo.combinedKg ?? bo.weight_kg} kg</b>
                </span>
                <span className="b-fb-route">
                  {bo.fromName || bo.from_port} → {bo.toName || bo.to_port}（{routeKmTxt} · 预计耗电 {bo.estBatteryPct || 0}%）
                </span>
              </div>

              {expanded === key && !!bo.combinedIds?.length &&
                <div className="b-fb-order-meta" style={{ overflowWrap: 'anywhere' }}>
                  同架次单号　{bo.combinedIds.join('　/　')}
                </div>}
              <div className="b-flip-grid" role="group" aria-label="出库检查七项翻牌板">
                {OUTBOUND_CHECKS.map((item, idx) => {
                  const passed = board.checked[idx];
                  return (
                    <button
                      key={item.code}
                      type="button"
                      className={`b-flip-tile${passed ? ' is-flipped' : ''}`}
                      onClick={() => toggleOneCard(key, idx)}
                      aria-pressed={passed}
                      title={`${item.code} ${item.title}：${item.sub}（点击翻转）`}
                    >
                      <span className="b-flip-inner">
                        <span className="b-flip-face b-flip-front">
                          <span className="b-flip-top">
                            <em className="b-flip-code">{item.code}</em>
                            <span className="b-flip-state">待核对</span>
                          </span>
                          <b className="b-flip-name">{item.title}</b>
                        </span>
                        <span className="b-flip-face b-flip-back">
                          <span className="b-flip-top">
                            <em className="b-flip-code">{item.code}</em>
                            <span className="b-flip-state ok">已通过 ✓</span>
                          </span>
                          <b className="b-flip-name">{item.title}</b>
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {bo.preflightBlockers?.length ? (
                <div className="bad small" style={{ marginTop: 4 }}>{bo.preflightBlockers.join('、')}</div>
              ) : null}

              <div className="b-fb-toolbar">
                <div className="b-fb-demo-btns">
                  <button
                    type="button"
                    className="cmd tiny"
                    disabled={allChecked}
                    onClick={() => flipNextCard(key)}
                  >
                    逐张翻绿
                  </button>
                  <button
                    type="button"
                    className={`cmd tiny${board.playing ? ' on' : ''}`}
                    onClick={() => togglePaceDemo(key)}
                  >
                    {board.playing ? '⏸ 暂停 45 秒演示' : '按 45 秒节奏演示'}
                  </button>
                  <button
                    type="button"
                    className="cmd tiny"
                    disabled={allChecked}
                    onClick={() => flipAllGreen(key)}
                  >
                    一键全绿
                  </button>
                  <button
                    type="button"
                    className="cmd tiny"
                    onClick={() => resetBoard(key)}
                  >
                    重置
                  </button>
                </div>

                <div className="b-fb-confirm-btns">
                  <button
                    type="button"
                    className="cmd tiny"
                    onClick={() => openBReceipt(bo.droneId)}
                  >
                    定位机体
                  </button>
                  <button
                    type="button"
                    className={`ctrl small go${allChecked ? ' b-fb-ready-glow' : ''}`}
                    disabled={pending || !allChecked || bo.preflightOk === false}
                    title={
                      !allChecked
                        ? '请先完成七项翻牌出库检查（可点击「逐张翻绿」或「一键全绿」）'
                        : bo.preflightBlockers?.join('、')
                    }
                    onClick={() => handleConfirm(bo)}
                  >
                    {pending
                      ? '确认接单中…'
                      : allChecked
                        ? '✓ 七项合格 · 确认接单'
                        : `待翻绿 (${checkedCount}/7)`}
                  </button>
                </div>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}
