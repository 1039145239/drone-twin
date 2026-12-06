export type DialogTone = 'info' | 'warn' | 'bad' | 'ok';

export interface DialogRequest {
  id: number;
  kind: 'alert' | 'confirm' | 'prompt';
  title: string;
  message: string;
  detail?: string;
  tone: DialogTone;
  confirmText: string;
  cancelText: string;
  defaultValue?: string;
  placeholder?: string;
  inputType?: 'text' | 'password';
  resolve: (value: unknown) => void;
}

type Listener = () => void;

let nextId = 1;
const queue: DialogRequest[] = [];
const listeners = new Set<Listener>();

function emit() {
  for (const fn of listeners) fn();
}

export function subscribeDialog(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getActiveDialog(): DialogRequest | null {
  return queue[0] ?? null;
}

export function settleActiveDialog(value: unknown): void {
  const current = queue.shift();
  if (current) current.resolve(value);
  emit();
}

export function showAlert(
  message: string,
  opts?: { title?: string; detail?: string; tone?: DialogTone; confirmText?: string }
): Promise<void> {
  return new Promise<void>((resolve) => {
    queue.push({
      id: nextId++,
      kind: 'alert',
      title: opts?.title || '系统提示',
      message,
      detail: opts?.detail,
      tone: opts?.tone || 'bad',
      confirmText: opts?.confirmText || '我知道了',
      cancelText: '取消',
      resolve: () => resolve(),
    });
    emit();
  });
}

export function showConfirm(
  message: string,
  opts?: { title?: string; detail?: string; tone?: DialogTone; confirmText?: string; cancelText?: string }
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    queue.push({
      id: nextId++,
      kind: 'confirm',
      title: opts?.title || '操作确认',
      message,
      detail: opts?.detail,
      tone: opts?.tone || 'warn',
      confirmText: opts?.confirmText || '确认',
      cancelText: opts?.cancelText || '取消',
      resolve: (v) => resolve(Boolean(v)),
    });
    emit();
  });
}

export function showPrompt(
  message: string,
  opts?: {
    title?: string;
    detail?: string;
    defaultValue?: string;
    placeholder?: string;
    inputType?: 'text' | 'password';
    tone?: DialogTone;
    confirmText?: string;
    cancelText?: string;
  }
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    queue.push({
      id: nextId++,
      kind: 'prompt',
      title: opts?.title || '请填写信息',
      message,
      detail: opts?.detail,
      tone: opts?.tone || 'warn',
      confirmText: opts?.confirmText || '确认提交',
      cancelText: opts?.cancelText || '取消',
      defaultValue: opts?.defaultValue ?? '',
      placeholder: opts?.placeholder,
      inputType: opts?.inputType || 'text',
      resolve: (v) => resolve(typeof v === 'string' ? v : null),
    });
    emit();
  });
}
