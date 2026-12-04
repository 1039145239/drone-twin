import React, { useRef, useState } from 'react';

interface DualJoystickProps {
  title: string;
  subTitle: string;
  onVector: (nx: number, ny: number) => void;
}

export function DualJoystick({ title, subTitle, onVector }: DualJoystickProps) {
  const padRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [readout, setReadout] = useState('0.00 / 0.00');

  function updateVisual(nx: number, ny: number) {
    const maxR = 34;
    if (knobRef.current) {
      knobRef.current.style.transform = `translate(${(nx * maxR).toFixed(1)}px, ${(ny * maxR).toFixed(1)}px)`;
    }
    setReadout(`${nx.toFixed(2)} / ${(-ny).toFixed(2)}`);
  }

  function applyPointer(clientX: number, clientY: number) {
    const pad = padRef.current;
    if (!pad) return;
    const rect = pad.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    const nx = dx / maxR;
    const ny = dy / maxR;
    updateVisual(nx, ny);
    onVector(nx, ny);
  }

  function finishDrag() {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    updateVisual(0, 0);
    onVector(0, 0);
  }

  return (
    <div className="joy-col">
      <div
        ref={padRef}
        className="joy-pad"
        onPointerDown={(e) => {
          e.preventDefault();
          draggingRef.current = true;
          padRef.current?.setPointerCapture?.(e.pointerId);
          applyPointer(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          applyPointer(e.clientX, e.clientY);
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <div ref={knobRef} className="joy-knob" />
      </div>
      <div className="joy-val">{readout}</div>
      <div className="joy-lbl">{title}</div>
      <div className="muted" style={{ fontSize: 9.5 }}>
        {subTitle}
      </div>
    </div>
  );
}
