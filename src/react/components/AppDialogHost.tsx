import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { getActiveDialog, settleActiveDialog, subscribeDialog, type DialogTone } from '../utils/dialog';

const TONE_BADGE: Record<DialogTone, { cls: string; text: string }> = {
  info: { cls: 'info', text: 'ℹ 提示' },
  ok: { cls: 'ok', text: '✓ 完成' },
  warn: { cls: 'warn', text: '⚠ 确认' },
  bad: { cls: 'bad', text: '✕ 异常' },
};

export function AppDialogHost() {
  const dialog = useSyncExternalStore(subscribeDialog, getActiveDialog, () => null);
  const [inputVal, setInputVal] = useState('');
  const [closing, setClosing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!dialog) return;
    setClosing(false);
    setInputVal(dialog.defaultValue ?? '');
    const timer = window.setTimeout(() => {
      if (dialog.kind === 'prompt') {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        confirmBtnRef.current?.focus();
      }
    }, 30);
    return () => {
      window.clearTimeout(timer);
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [dialog?.id]);

  function closeWithValue(value: unknown) {
    if (closing) return;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      settleActiveDialog(value);
    }, 170);
  }

  useEffect(() => {
    if (!dialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWithValue(dialog.kind === 'confirm' ? false : dialog.kind === 'prompt' ? null : undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dialog, closing]);

  if (!dialog || typeof document === 'undefined') return null;

  const badge = TONE_BADGE[dialog.tone] || TONE_BADGE.info;
  const dismissValue = dialog.kind === 'confirm' ? false : dialog.kind === 'prompt' ? null : undefined;

  function handleConfirm() {
    if (!dialog) return;
    if (dialog.kind === 'prompt') closeWithValue(inputVal);
    else if (dialog.kind === 'confirm') closeWithValue(true);
    else closeWithValue(undefined);
  }

  return createPortal(
    <div
      key={dialog.id}
      className={`wb-modal open app-dialog-backdrop${closing ? ' closing' : ''}`}
      id="app-dialog-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="app-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeWithValue(dismissValue);
      }}
    >
      <div className={`wb-box app-dialog-box tone-${dialog.tone}`}>
        <div className="wb-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className={`badge ${badge.cls}`}>{badge.text}</span>
            <h3 id="app-dialog-title" style={{ margin: 0, color: '#fff', fontSize: 15 }}>
              {dialog.title}
            </h3>
          </div>
          <button
            type="button"
            className="cmd tiny"
            onClick={() => closeWithValue(dismissValue)}
          >
            关闭 ✕
          </button>
        </div>

        <div className="app-dialog-msg">{dialog.message}</div>
        {dialog.detail && <div className="app-dialog-detail">{dialog.detail}</div>}

        {dialog.kind === 'prompt' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleConfirm();
            }}
          >
            <input
              ref={inputRef}
              type={dialog.inputType || 'text'}
              className="app-dialog-input"
              placeholder={dialog.placeholder || '请输入内容…'}
              value={inputVal}
              onChange={(e) => setInputVal(e.target.value)}
            />
          </form>
        )}

        <div className="app-dialog-foot">
          {dialog.kind !== 'alert' && (
            <button
              type="button"
              className="cmd tiny"
              onClick={() => closeWithValue(dismissValue)}
            >
              {dialog.cancelText}
            </button>
          )}
          <button
            ref={confirmBtnRef}
            type="button"
            className={`app-dialog-btn tone-${dialog.tone}`}
            onClick={handleConfirm}
          >
            {dialog.confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
