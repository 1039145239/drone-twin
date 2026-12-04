import React from 'react';
import { createPortal } from 'react-dom';
import { useTwinSelector } from '../store/twinStore';

export function ConsoleBottomBar({ slotEl }: { slotEl: HTMLElement | null }) {
  const role = useTwinSelector((s) => s.role);
  const snap = useTwinSelector((s) => s.snapshot);
  const ordersLen = useTwinSelector((s) => s.orders.length);

  if (!slotEl || role !== 'C') return null;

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
