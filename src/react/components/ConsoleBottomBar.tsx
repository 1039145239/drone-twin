import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { DroneSnapshot } from '../../types/twin';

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

type CmdKind = 'go' | 'normal' | 'warn' | 'danger';
type CmdDef = { label: string; cmd: string; kind: CmdKind; group: 'flight' | 'route' | 'emergency' };

const B_COMMANDS: CmdDef[] = [
  { label: '运行/恢复', cmd: 'resume', kind: 'go', group: 'flight' },
  { label: '悬停暂停', cmd: 'pause', kind: 'normal', group: 'flight' },
  { label: '自动返航', cmd: 'return', kind: 'normal', group: 'flight' },
  { label: '稳定降落', cmd: 'land', kind: 'normal', group: 'flight' },
  { label: '切换航线', cmd: 'reroute', kind: 'normal', group: 'route' },
  { label: '故障复位', cmd: 'reset', kind: 'warn', group: 'route' },
  { label: '紧急停止', cmd: 'estop', kind: 'danger', group: 'emergency' },
];

function CmdIcon({ cmd }: { cmd: string }) {
  const props = {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (cmd) {
    case 'resume':
      return (
        <svg {...props}>
          <polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'pause':
      return (
        <svg {...props}>
          <rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
          <rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'return':
      return (
        <svg {...props}>
          <path d="M9 14L4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </svg>
      );
    case 'land':
      return (
        <svg {...props}>
          <path d="M12 4v12" />
          <path d="M7 11l5 5 5-5" />
          <path d="M5 20h14" />
        </svg>
      );
    case 'reroute':
      return (
        <svg {...props}>
          <path d="M16 3h5v5" />
          <path d="M4 20L21 3" />
          <path d="M21 16v5h-5" />
          <path d="M15 15l6 6" />
          <path d="M4 4l5 5" />
        </svg>
      );
    case 'reset':
      return (
        <svg {...props}>
          <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
          <path d="M3 3v5h5" />
        </svg>
      );
    case 'estop':
      return (
        <svg {...props}>
          <polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2" />
          <rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none" />
        </svg>
      );
    default:
      return null;
  }
}

function statusTone(d: DroneSnapshot): 'ok' | 'info' | 'warn' | 'bad' {
  if (d.status === 'fault' || d.landed) return 'bad';
  if (d.status === 'manual' || d.status === 'charging' || d.status === 'awaiting_b') return 'warn';
  if (['loading', 'takeoff', 'enroute', 'hovering', 'returning', 'landing'].includes(d.status)) return 'info';
  return 'ok';
}

export function ConsoleBottomBar({ slotEl }: { slotEl: HTMLElement | null }) {
  const role = useTwinSelector((s) => s.role);
  const snap = useTwinSelector((s) => s.snapshot);
  const ordersLen = useTwinSelector((s) => s.orders.length);
  const selectedDroneId = useTwinSelector((s) => s.selectedDroneId);
  const bManualDroneId = useTwinSelector((s) => s.bManualDroneId);
  const [flashingCmd, setFlashingCmd] = useState<string | null>(null);

  const bTargetId = role === 'B' ? (selectedDroneId || bManualDroneId) : null;
  const activeBDrone = bTargetId ? (snap?.drones || []).find((d) => d.id === bTargetId) || null : null;
  const hideBottomInB = role === 'B' && !activeBDrone;

  useEffect(() => {
    const panel = slotEl?.closest('#panel-bottom') as HTMLElement | null;
    if (!panel) return;
    panel.classList.toggle('b-dock-hidden', hideBottomInB);
    return () => {
      panel.classList.remove('b-dock-hidden');
    };
  }, [slotEl, hideBottomInB]);

  if (!slotEl || (role !== 'C' && role !== 'B')) return null;

  if (role === 'B') {
    if (!activeBDrone) return null;
    const active = activeBDrone;
    const tone = statusTone(active);
    const isFault = active.status === 'fault' || Boolean(active.landed);
    const isManualLocked = Boolean(bManualDroneId && bManualDroneId === active.id);
    const battery = Math.round(Number(active.battery ?? 0));
    const altM = Number(active.alt ?? 0).toFixed(0);
    const modelShort = (active.model || 'T100S').replace(/^DJI\s+/i, '');

    async function runCmd(cmd: string) {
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
        window.setTimeout(() => setFlashingCmd((cur) => (cur === cmd ? null : cur)), 240);
      }
    }

    const flightCmds = B_COMMANDS.filter((c) => c.group === 'flight');
    const routeCmds = B_COMMANDS.filter((c) => c.group === 'route');
    const emergencyCmds = B_COMMANDS.filter((c) => c.group === 'emergency');

    const renderBtn = (item: CmdDef) => {
      const kindCls =
        item.kind === 'go'
          ? ' is-go'
          : item.kind === 'danger'
            ? ' is-danger'
            : item.kind === 'warn' && isFault
              ? ' is-warn'
              : '';
      return (
        <button
          key={item.cmd}
          type="button"
          className={`b-dock-btn${kindCls}${flashingCmd === item.cmd ? ' flash' : ''}`}
          onClick={() => void runCmd(item.cmd)}
        >
          <span className="b-dock-icon">
            <CmdIcon cmd={item.cmd} />
          </span>
          <span className="b-dock-lbl">{item.label}</span>
        </button>
      );
    };

    return createPortal(
      <div className="b-ctrl-dock" role="toolbar" aria-label={`${active.id} 飞行控制面板`}>
        <div className="b-dock-unit">
          <div className="b-dock-unit-top">
            <span className={`b-dock-dot tone-${tone}`} />
            <b className="b-dock-id">{active.id}</b>
            <span className="b-dock-model">{modelShort}</span>
            <span className={`b-dock-status tone-${tone}`}>
              {KIND_STATUS[active.status] || active.status}
            </span>
          </div>
          <div className="b-dock-unit-sub">
            <span className={battery < 30 ? 'warn' : ''}>电量 <b>{battery}%</b></span>
            <i className="b-dock-meta-dot" />
            <span>高度 <b>{altM}m</b></span>
          </div>
        </div>

        <div className="b-dock-sep" aria-hidden="true" />

        <div className="b-dock-group" role="group" aria-label="基础飞控">
          {flightCmds.map(renderBtn)}
        </div>

        <div className="b-dock-sep" aria-hidden="true" />

        <div className="b-dock-group" role="group" aria-label="航线与维护">
          {routeCmds.map(renderBtn)}
        </div>

        <div className="b-dock-sep" aria-hidden="true" />

        <div className="b-dock-group" role="group" aria-label="紧急控制">
          {emergencyCmds.map(renderBtn)}
        </div>

        <button
          type="button"
          className="b-dock-close"
          disabled={isManualLocked}
          title={isManualLocked ? '手动驾驶中，请先交还控制权' : '取消选中并隐藏控制面板'}
          aria-label="取消选中并隐藏控制面板"
          onClick={() => twinStore.pickDrone(null)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>,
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
