import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type Props = {
  action: 'forecast' | 'cost';
  target: string;
  onRun: () => void;
  onClose: () => void;
};

export function ACommandDialog({ action, target, onRun, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [input, type] = useState('');
  const [error, warn] = useState(false);
  const title = action === 'forecast' ? '预测接口' : '成本校验';
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('input')?.focus();
    return () => el.close();
  }, []);
  return createPortal(
    <dialog ref={dialog} className="a-command" aria-label={title + '终端'}
      onCancel={onClose} onKeyDown={e => e.stopPropagation()}>
      <header><strong>A 岗　/　{title}终端</strong>
        <button type="button" aria-label="关闭终端" onClick={onClose}>×</button>
      </header>
      <p>{target}</p>
      <form onSubmit={e => {
        e.preventDefault();
        if (input.trim().toLowerCase() !== action) { warn(true); return; }
        onRun();
      }}>
        <label><span>翼联 A $</span>
          <input aria-label={title + '指令'} placeholder={'输入 ' + action + ' 后回车'}
            autoComplete="off" spellCheck={false} value={input} onChange={e => { type(e.target.value); warn(false); }} />
        </label>
        <button type="submit">执行</button>
      </form>
      {error && <p role="alert">指令无效，请输入 {action}</p>}
      <footer><button type="button" onClick={onRun}><code>{action}</code>　{action === 'forecast' ? '接入订单预测' : '执行成本校验'}</button></footer>
    </dialog>, document.body
  );
}
