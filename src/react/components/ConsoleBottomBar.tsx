import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { getActiveBDrone } from './RoleBView';

const KIND_STATUS: Record<string, string> = {
  idle: '待机可接单',
  awaiting_b: '待B确认',
  loading: '装货备飞',
  takeoff: '起飞爬升',
  enroute: '航线巡航',
  hovering: '悬停作业',
  returning: '自动返航',
  landing: '进场降落',
  charging: '充电中',
  manual: 'B岗驾驶中',
  standby: '备降离线',
  fault: '维修/故障',
};

const B_COMMANDS: Array<[string, string, string]> = [
  ['运行/恢复', 'resume', 'go'],
  ['悬停暂停', 'pause', ''],
  ['自动返航', 'return', ''],
  ['稳定降落', 'land', ''],
  ['切换航线', 'reroute', ''],
  ['故障复位', 'reset', ''],
  ['紧急停止', 'estop', 'danger'],
];

export function ConsoleBottomBar({ slotEl }: { slotEl: HTMLElement | null }) {
  const role = useTwinSelector((s) => s.role);
  const snap = useTwinSelector((s) => s.snapshot);
  const ordersLen = useTwinSelector((s) => s.orders.length);
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const [flashingCmd, setFlashingCmd] = useState<string | null>(null);

  if (!slotEl || (role !== 'C' && role !== 'B')) return null;

  if (role === 'B') {
    const active = getActiveBDrone(snap, selectedDroneId);
    if (!active) return null;

    async function runCmd(cmd: string) {
      if (!active) return;
      setFlashingCmd(cmd);
      try {
        await fetch('/api/drone/cmd', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ droneId: active.id, cmd, source: 'B' }),
        });
        const snapRes = await fetch('/api/snapshot', { cache: 'no-store' });
        if (snapRes.ok) twinStore.setSnapshot(await snapRes.json());
      } catch {
        /* ignore */
      } finally {
        window.setTimeout(() => setFlashingCmd((cur) => (cur === cmd ? null : cur)), 220);
      }
    }

    return createPortal(
      <>
        <div className="ctrl-bar">
          {B_COMMANDS.map(([label, cmd, kind]) => (
            <button
              key={cmd}
              type="button"
              className={`ctrl${kind ? ' ' + kind : ''}${flashingCmd === cmd ? ' flash' : ''}`}
              onClick={() => void runCmd(cmd)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ctrl-tag">
          {active.id} · {KIND_STATUS[active.status] || active.status}
        </div>
      </>,
      slotEl
    );
  }

  const mm = snap?.matchMetrics || { lastElapsedMs: 1, avgElapsedMs: 1 };
  const stats: Array<[string, string | number]> = [
    ['在飞架次', snap?.moving ?? 0],
    ['已派单', snap?.dispatched ?? 0],
    ['已完成', snap?.completed ?? 0],
    ['撮合耗时', `${mm.lastElapsedMs} ms`],
    ['订单数', ordersLen],
  ];

  return createPortal(
    <>
      {stats.map(([k, v]) => (
        <div key={k} className="bstat">
          <b>{String(v)}</b>
          <span>{k}</span>
        </div>
      ))}
    </>,
    slotEl
  );
}
