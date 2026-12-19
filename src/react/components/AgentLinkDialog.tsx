import { useEffect, useRef, useState } from 'react';
import { AgentOrb } from './AgentOrb';

interface Props {
  link: string;
  onConfirm: (url: string) => void;
  onClose: () => void;
  onHide: () => void;
}

function validAgentLink(value: string) {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\\\s]/.test(value)) return false;
  try {
    return Boolean(new URL(value).hostname);
  } catch {
    return false;
  }
}

// Presentation only. Keep the address in this session's UI, never request or embed it.
export function AgentLinkDialog({ link, onConfirm, onClose, onHide }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(link || 'https://yunyi.example.com/agent');
  const [error, setError] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    input.current?.setSelectionRange(0, 0);
    return () => el.close();
  }, []);

  function confirm() {
    if (done) return onClose();
    const url = address.trim();
    if (!validAgentLink(url)) {
      setError(true);
      input.current?.focus();
      return;
    }
    setAddress(url);
    onConfirm(url);
    setDone(true);
  }

  return (
    <dialog ref={dialog} className="ya-link" aria-labelledby="agent-link-title"
      onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        if (e.key === 'Enter' && e.repeat) e.preventDefault();
        if (!(e.altKey && ['Digit3', 'Numpad3', 'KeyH'].includes(e.code))) e.stopPropagation();
      }}>
      <form onSubmit={e => { e.preventDefault(); confirm(); }}>
        <header>
          <h2 id="agent-link-title">置入 AI 智能体</h2>
          <span className="ya-link-demo">演示</span>
          <button className="ya-link-close" type="button" aria-label="关闭窗口" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M4 4l12 12M4 16L16 4" />
            </svg>
          </button>
        </header>
        <section>
          <div className="ya-link-agent">
            <AgentOrb />
            <div><strong>翼联新农</strong><p>由 B 岗（平台运营）搭建</p></div>
          </div>
          <label htmlFor="agent-link-address">智能体链接</label>
          <div className="ya-link-field">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" aria-hidden="true">
              <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
            </svg>
            <input ref={input} id="agent-link-address" autoComplete="off" spellCheck={false} inputMode="url"
              placeholder="粘贴 B 岗搭建的 AI 智能体链接" readOnly={done} value={address}
              aria-invalid={error} aria-describedby="agent-link-hint"
              onChange={e => { setAddress(e.target.value); setError(false); }} />
          </div>
          <p id="agent-link-hint" role="status" className={error ? 'error' : done ? 'success' : ''}>
            {error ? '请输入完整的 HTTP 或 HTTPS 链接' : done ? '✓ 翼联新农已置入，可从右下角打开。' : '确认后，调度大屏将显示翼联新农入口。'}
          </p>
        </section>
        <footer>
          {!done && !document.body.classList.contains('demo-hide-ai') &&
            <button type="button" className="ya-link-hide" onClick={onHide}>隐藏 AI 入口</button>}
          {!done && <button type="button" onClick={onClose}>取消</button>}
          <button className="ya-link-confirm" type="submit">{done ? '完成' : '确认置入'}</button>
        </footer>
      </form>
    </dialog>
  );
}
