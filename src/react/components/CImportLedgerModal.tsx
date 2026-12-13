import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LedgerDevice } from '../../types/twin';

interface CImportLedgerModalProps {
  open: boolean;
  devices: LedgerDevice[];
  alreadyImportedIds: string[];
  onClose: () => void;
  onConfirmImport: (selectedIds: string[]) => void;
}

const SOURCE_LABEL: Record<string, string> = {
  seed: '基线建档',
  miniapp_pilot: '小程序注册',
  a_manual: 'A岗录入',
};

export function CImportLedgerModal({
  open,
  devices,
  alreadyImportedIds,
  onClose,
  onConfirmImport,
}: CImportLedgerModalProps) {
  const [revealedCount, setRevealedCount] = useState(0);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const importedSet = useMemo(() => new Set(alreadyImportedIds), [alreadyImportedIds]);
  const allRevealed = devices.length > 0 && revealedCount >= devices.length;

  // 逐项适中速度动画展示 A 岗建档设备
  useEffect(() => {
    if (!open) {
      setRevealedCount(0);
      setSelectMode(false);
      setSelectedIds([]);
      return;
    }
    setRevealedCount(devices.length ? 1 : 0);
    setSelectMode(false);
    // 默认不强行勾选，等用户点「选择功能」后再自主勾选（也提供一键全选方便快速操作）
    setSelectedIds([]);
    if (devices.length <= 1) return;
    let idx = 1;
    const timer = window.setInterval(() => {
      idx += 1;
      setRevealedCount(Math.min(devices.length, idx));
      if (idx >= devices.length) {
        window.clearInterval(timer);
      }
    }, 180);
    return () => window.clearInterval(timer);
  }, [open, devices]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  const approvedIds = devices
    .filter((d) => !d.reviewStatus || d.reviewStatus === 'approved')
    .map((d) => d.droneId);
  const visibleDevices = devices.slice(0, revealedCount);

  function toggleOne(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function handleEnterSelectMode() {
    setSelectMode(true);
    // 保留已有选择，或默认选中所有新入网已准入设备，用户可自由逐个取消/勾选
    setSelectedIds((prev) => {
      if (prev.length > 0) return prev;
      const freshApproved = approvedIds.filter((id) => !importedSet.has(id));
      return freshApproved.length > 0 ? freshApproved : approvedIds;
    });
  }

  return createPortal(
    <div
      className="wb-modal c-match-modal-backdrop open"
      id="c-import-ledger-modal"
      role="dialog"
      aria-modal="true"
      aria-label="导入 A 岗设备建档与绑定"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="wb-box c-match-modal-box c-import-modal-box">
        <div className="c-match-modal-head">
          <div style={{ minWidth: 0 }}>
            <div className="c-import-eyebrow">
              <span className="dv-pulse-orb cyan" />
              <span>A 岗设备建档与绑定 · 全息台账导入舱</span>
              <span className="badge info">
                已同步 {revealedCount}/{devices.length} 架
              </span>
            </div>
            <div className="muted small" style={{ marginTop: 4 }}>
              实时读取 MySQL 机队建档档案（绑定飞手、机型载重、作业半径、电池循环、保险维保、UOM实名与操控员持证）
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {!allRevealed && (
              <button
                type="button"
                className="cmd tiny"
                onClick={() => setRevealedCount(devices.length)}
              >
                跳过动效
              </button>
            )}
            {allRevealed && !selectMode && (
              <button
                type="button"
                className="ctrl small go"
                id="c-import-select-toggle"
                onClick={handleEnterSelectMode}
              >
                ☑ 选择功能
              </button>
            )}
            {selectMode && (
              <>
                <button
                  type="button"
                  className="cmd tiny"
                  onClick={() =>
                    setSelectedIds((prev) => (prev.length === approvedIds.length ? [] : [...approvedIds]))
                  }
                >
                  {selectedIds.length === approvedIds.length ? '取消全选' : '全选已准入'}
                </button>
                <span className="badge ok">已选 {selectedIds.length} 架</span>
              </>
            )}
            <button type="button" className="cmd tiny warn" onClick={onClose}>
              关闭 ✕
            </button>
          </div>
        </div>

        <div className="c-import-list">
          {visibleDevices.map((d) => {
            const approved = !d.reviewStatus || d.reviewStatus === 'approved';
            const checked = selectedIds.includes(d.droneId);
            const alreadyIn = importedSet.has(d.droneId);
            const isAged = Number(d.batteryCycles || 0) > 180;
            const dualCertOk = d.uomRegistered !== false && d.pilotCertified !== false;

            return (
              <div
                key={d.droneId}
                className={`c-import-card${checked ? ' is-checked' : ''}${!approved ? ' is-pending' : ''}`}
                onClick={() => {
                  if (selectMode && approved) toggleOne(d.droneId);
                }}
              >
                {selectMode && (
                  <label
                    className="c-import-check-wrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!approved}
                      onChange={() => toggleOne(d.droneId)}
                    />
                    <span className="c-import-checkbox" />
                  </label>
                )}

                <div className="c-import-col id-col">
                  <div className="c-import-id-row">
                    <b>{d.droneId}</b>
                    <span className="c-import-src">{SOURCE_LABEL[d.source || 'seed'] || '建档设备'}</span>
                  </div>
                  <div className="c-import-sub">
                    {d.pilotName || '彭城飞手'} · {d.pilotPhone || '138****0000'}
                  </div>
                </div>

                <div className="c-import-col spec-col">
                  <div className="c-import-main">{d.model || 'DJI T100S'}</div>
                  <div className="c-import-sub">
                    载重 <b>{d.maxPayloadKg || 50}kg</b> · 半径 <b>{Number(d.radiusKm || 12).toFixed(1)}km</b>
                  </div>
                </div>

                <div className="c-import-col port-col">
                  <div className="c-import-main">常驻 {d.homePort || 'P04'}</div>
                  <div className={`c-import-sub${isAged ? ' warn' : ''}`}>
                    循环 <b>{d.batteryCycles ?? 0}/300</b>
                    {isAged ? ' · 老年机' : ''}
                  </div>
                </div>

                <div className="c-import-col maint-col">
                  <div className="c-import-main">保险 {d.insuranceExpiry || '2027-06-30'}</div>
                  <div className="c-import-sub">
                    维保 {d.lastMaint || '2026-11-20'} · 健康 <b>{Number(d.healthScore ?? 95).toFixed(1)}</b>
                  </div>
                </div>

                <div className="c-import-col cert-col">
                  <span className={`badge ${dualCertOk ? 'ok' : 'bad'}`}>
                    {dualCertOk ? 'UOM/持证✓' : '缺UOM/无证'}
                  </span>
                  <div className="c-import-sub" style={{ marginTop: 2 }}>
                    {dualCertOk ? (d.uomRegNo || `UOM-${d.droneId}`) : '合规闸门待补录'}
                  </div>
                </div>

                <div className="c-import-col status-col">
                  <span className={`badge ${approved ? 'ok' : 'warn'}`}>
                    {approved ? '已准入' : '待审核'}
                  </span>
                  {alreadyIn && (
                    <span className="c-import-in-tag">已在池</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="c-import-footer">
          <div className="muted small">
            {!allRevealed
              ? `正在逐项加载 A 岗建档数据（${revealedCount}/${devices.length}）…`
              : !selectMode
                ? '全部建档档案加载完毕，请点击右上角「选择功能」勾选要置入运力池的无人机。'
                : `已勾选 ${selectedIds.length} 架无人机，点击右侧「置入运力池」导入基础档案（后续再执行「规则底座」完成五色分级）。`}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {allRevealed && !selectMode && (
              <button
                type="button"
                className="ctrl small go"
                onClick={handleEnterSelectMode}
              >
                ☑ 进入选择功能
              </button>
            )}
            {selectMode && (
              <button
                type="button"
                className="ctrl small go"
                id="c-import-commit-btn"
                disabled={selectedIds.length === 0}
                onClick={() => onConfirmImport(selectedIds)}
              >
                ⬇ 置入运力池 ({selectedIds.length} 架)
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
