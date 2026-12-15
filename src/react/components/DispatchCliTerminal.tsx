import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type { OrderItem, OrderMatchPending, SplitOptimizationPlan } from '../../types/twin';

export interface SplitCliContext {
  orderId: string;
  fromName: string;
  toName: string;
  weightKg: number;
  maxCapKg: number;
  minBatches: number;
  suggestedBatches: number;
}

export interface MatchSequenceOpts {
  orderId: string;
  fromName: string;
  toName: string;
  weightKg: number;
  mode: 'auto' | 'confirm_b';
  fetchMatch: () => Promise<OrderMatchPending>;
  onComplete: (data: OrderMatchPending) => void;
}

export interface OverrideSequenceOpts {
  orderId: string;
  fromName: string;
  toName: string;
  weightKg: number;
  droneId: string;
  model: string;
  estRevenue?: number | null;
  unitCost?: number;
  estMargin?: number | null;
  mode: 'auto' | 'confirm_b';
  executeOverride: () => Promise<{
    ok?: boolean;
    taskId?: string | number | null;
    drone?: string;
    mode?: string;
    queuedCount?: number;
    waitingReason?: string;
    businessOverride?: boolean;
  }>;
  onSuccess?: () => void;
}

export interface DispatchCliHandle {
  openInteractive: (opts?: {
    prefill?: string;
    splitContext?: SplitCliContext | null;
    autoFocus?: boolean;
    contextOrderId?: string;
    contextDroneId?: string;
    contextPairKey?: string;
    contextNote?: string;
  }) => void;
  openSplitInteractive: (ctx: SplitCliContext) => void;
  runMatchSequence: (opts: MatchSequenceOpts) => void;
  runOverrideSequence: (opts: OverrideSequenceOpts) => void;
  isOpen: () => boolean;
}

interface DispatchCliProps {
  autoConfirm: boolean;
  dispatchMode: 'auto' | 'confirm_b';
  orders: OrderItem[];
  idleDroneCount: number;
  flyingDroneCount: number;
  totalDroneCount: number;
  isMeltdown: boolean;
  maxPayloadCap: number;
  onChangePolicy: (changes: { autoConfirm?: boolean; defaultDispatchMode?: 'auto' | 'confirm_b' }) => Promise<void>;
  onOpenMatchOrder: (orderId: string) => Promise<OrderMatchPending>;
  onCompleteMatch: (data: OrderMatchPending) => void;
  onExecuteOverride: (orderId: string, droneId: string, mode: 'auto' | 'confirm_b') => Promise<{
    ok?: boolean;
    taskId?: string | number | null;
    drone?: string;
    mode?: string;
    queuedCount?: number;
    waitingReason?: string;
    businessOverride?: boolean;
  }>;
  onPreviewSplit: (orderId: string, batches?: number) => Promise<SplitOptimizationPlan>;
  onConfirmSplit: (orderId: string, batches?: number) => Promise<{ sorties?: number; plan?: SplitOptimizationPlan }>;
  onOpenSplitPlan: (plan: SplitOptimizationPlan) => void;
  onImportALedger?: () => Promise<number | void> | number | void;
  onRunRuleBase?: () => Promise<number | void> | number | void;
}

type LogTagKind =
  | 'cmd'
  | 'kernel'
  | 'dijkstra'
  | 'gate'
  | 'solver'
  | 'policy'
  | 'audit'
  | 'ok'
  | 'warn'
  | 'err';

interface CliLine {
  id: string;
  ts: string;
  tag: string;
  kind: LogTagKind;
  text: string;
  isCmd?: boolean;
  tone?: 'ok' | 'warn' | 'err';
}

const FAB_STORAGE_KEY = 'yunyi_dispatch_cli_fab_pos_v1';

interface FabPos {
  x: number;
  y: number;
}

function clampFabPos(x: number, y: number, w = 136, h = 44): FabPos {
  if (typeof window === 'undefined') return { x, y };
  const margin = 12;
  return {
    x: Math.max(margin, Math.min(window.innerWidth - w - margin, x)),
    y: Math.max(60, Math.min(window.innerHeight - h - margin, y)),
  };
}

function loadFabPos(): FabPos | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FAB_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { x?: number; y?: number };
    if (Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)) {
      return clampFabPos(Number(parsed.x), Number(parsed.y));
    }
  } catch {
    /* ignore */
  }
  return null;
}

const SUBCOMMANDS = new Set([
  'match',
  'dispatch',
  'override',
  'split',
  'policy',
  'mode',
  'set',
  'optimize',
  'status',
  'orders',
  'help',
]);

function fmtNowMs() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds()
  ).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function makeSigHash(seed: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).toUpperCase().padStart(8, '0');
  const tail = ((Date.now() & 0xffff) >>> 0).toString(16).toUpperCase().padStart(4, '0');
  return `0x${hex}${tail}`;
}

function renderHighlightedCommand(raw: string): React.ReactNode {
  const parts = raw.split(/(\s+)/);
  let nonSpaceIdx = 0;
  let prevWasFlag = false;
  return parts.map((part, idx) => {
    if (!part || /^\s+$/.test(part)) return <React.Fragment key={idx}>{part}</React.Fragment>;
    let cls = 'dcli-tok-plain';
    if (nonSpaceIdx === 0) {
      cls = 'dcli-tok-bin';
      prevWasFlag = false;
    } else if (part.startsWith('-')) {
      cls = 'dcli-tok-flag';
      prevWasFlag = true;
    } else if (prevWasFlag) {
      cls = 'dcli-tok-val';
      prevWasFlag = false;
    } else if (SUBCOMMANDS.has(part.toLowerCase())) {
      cls = 'dcli-tok-sub';
    } else if (/^(O\d+|D\d+|\d+批?)$/i.test(part)) {
      cls = 'dcli-tok-val';
    }
    nonSpaceIdx += 1;
    return (
      <span key={idx} className={cls}>
        {part}
      </span>
    );
  });
}

function parseArgs(raw: string): { tokens: string[]; flags: Record<string, string | boolean>; positionals: string[] } {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq > 2) {
        flags[t.slice(2, eq).toLowerCase()] = t.slice(eq + 1);
      } else {
        const key = t.slice(2).toLowerCase();
        const next = tokens[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (/^-[a-z]$/i.test(t)) {
      const key = t.slice(1).toLowerCase();
      const next = tokens[i + 1];
      if (next && !next.startsWith('-')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(t);
    }
  }
  return { tokens, flags, positionals };
}

function createCyberAudio() {
  let ctx: AudioContext | null = null;
  function getCtx(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) {
      try {
        ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  return {
    tick() {
      const c = getCtx();
      if (!c) return;
      try {
        const now = c.currentTime;
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(920 + Math.random() * 240, now);
        osc.frequency.exponentialRampToValueAtTime(340, now + 0.018);
        gain.gain.setValueAtTime(0.018, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);
        osc.connect(gain);
        gain.connect(c.destination);
        osc.start(now);
        osc.stop(now + 0.022);
      } catch {
        /* ignore audio failures */
      }
    },
    chime(ok = true) {
      const c = getCtx();
      if (!c) return;
      try {
        const now = c.currentTime;
        const notes = ok ? [587.33, 880] : [320, 220];
        notes.forEach((freq, i) => {
          const osc = c.createOscillator();
          const gain = c.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + i * 0.055);
          gain.gain.setValueAtTime(0.026, now + i * 0.055);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.055 + 0.11);
          osc.connect(gain);
          gain.connect(c.destination);
          osc.start(now + i * 0.055);
          osc.stop(now + i * 0.055 + 0.12);
        });
      } catch {
        /* ignore audio failures */
      }
    },
    close() {
      if (ctx) {
        ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}

export const DispatchCliTerminal = forwardRef<DispatchCliHandle, DispatchCliProps>(function DispatchCliTerminal(
  {
    autoConfirm,
    dispatchMode,
    orders,
    idleDroneCount,
    flyingDroneCount,
    totalDroneCount,
    isMeltdown,
    maxPayloadCap,
    onChangePolicy,
    onOpenMatchOrder,
    onCompleteMatch,
    onExecuteOverride,
    onPreviewSplit,
    onConfirmSplit,
    onOpenSplitPlan,
    onImportALedger,
    onRunRuleBase,
  },
  ref
) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [modeKind, setModeKind] = useState<'interactive' | 'auto'>('interactive');
  const [busy, setBusy] = useState(false);
  const [typingCmd, setTypingCmd] = useState<string | null>(null);
  const [lines, setLines] = useState<CliLine[]>([]);
  const [input, setInput] = useState('');
  const [splitCtx, setSplitCtx] = useState<SplitCliContext | null>(null);
  const [autoCloseEnabled, setAutoCloseEnabled] = useState(true);
  const [soundOn, setSoundOn] = useState(true);
  const [drainMs, setDrainMs] = useState<number | null>(null);
  const [readyCloseOnEnter, setReadyCloseOnEnter] = useState(false);
  const [fabPos, setFabPos] = useState<FabPos | null>(() => loadFabPos());
  const [fabDragging, setFabDragging] = useState(false);

  const historyRef = useRef<string[]>([]);
  const histCursorRef = useRef<number>(-1);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cliCtxRef = useRef<{ orderId?: string; droneId?: string; pairKey?: string }>({});
  const readyCloseOnEnterRef = useRef(false);
  const fabRef = useRef<HTMLButtonElement | null>(null);
  const fabDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    moved: boolean;
  } | null>(null);
  const suppressFabClickRef = useRef(false);
  const runTokenRef = useRef(0);
  const skipRef = useRef(false);
  const skipResolversRef = useRef<Array<() => void>>([]);
  const soundOnRef = useRef(soundOn);
  const autoCloseRef = useRef(autoCloseEnabled);
  const audioRef = useRef<ReturnType<typeof createCyberAudio> | null>(null);
  const lineSeqRef = useRef(0);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    soundOnRef.current = soundOn;
  }, [soundOn]);

  useEffect(() => {
    autoCloseRef.current = autoCloseEnabled;
  }, [autoCloseEnabled]);

  useEffect(() => {
    const onResize = () => {
      setFabPos((cur) => {
        if (!cur) return cur;
        const rect = fabRef.current?.getBoundingClientRect();
        return clampFabPos(cur.x, cur.y, rect?.width || 136, rect?.height || 44);
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    audioRef.current = createCyberAudio();
    return () => {
      runTokenRef.current += 1;
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      audioRef.current?.close();
    };
  }, []);

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, typingCmd, open]);

  const flushSkipWaiters = useCallback(() => {
    const fns = skipResolversRef.current.splice(0, skipResolversRef.current.length);
    fns.forEach((fn) => fn());
  }, []);

  const waitOrSkip = useCallback((ms: number, runId: number): Promise<void> => {
    if (skipRef.current || runId !== runTokenRef.current) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const tid = window.setTimeout(() => {
        const idx = skipResolversRef.current.indexOf(onSkip);
        if (idx >= 0) skipResolversRef.current.splice(idx, 1);
        done();
      }, ms);
      const onSkip = () => {
        window.clearTimeout(tid);
        done();
      };
      skipResolversRef.current.push(onSkip);
    });
  }, []);

  const appendLine = useCallback((tag: string, kind: LogTagKind, text: string, opts?: { isCmd?: boolean; tone?: 'ok' | 'warn' | 'err' }) => {
    lineSeqRef.current += 1;
    const item: CliLine = {
      id: `cli-${lineSeqRef.current}`,
      ts: fmtNowMs(),
      tag,
      kind,
      text,
      isCmd: opts?.isCmd,
      tone: opts?.tone,
    };
    setLines((prev) => [...prev.slice(-90), item]);
  }, []);

  const closeAnimated = useCallback(
    (onAfterClose?: () => void) => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setDrainMs(null);
      setReadyCloseOnEnter(false);
      readyCloseOnEnterRef.current = false;
      setClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setOpen(false);
        setClosing(false);
        setBusy(false);
        setTypingCmd(null);
        setSplitCtx(null);
        onAfterClose?.();
      }, 175);
    },
    []
  );

  const typeCommandAnimated = useCallback(
    async (fullCmd: string, runId: number, charDelayMs = 17) => {
      setTypingCmd('');
      let acc = '';
      for (let i = 0; i < fullCmd.length; i++) {
        if (runId !== runTokenRef.current) return;
        if (skipRef.current) {
          acc = fullCmd;
          setTypingCmd(acc);
          break;
        }
        acc += fullCmd[i];
        setTypingCmd(acc);
        if (soundOnRef.current && fullCmd[i] !== ' ' && i % 2 === 0) {
          audioRef.current?.tick();
        }
        await waitOrSkip(charDelayMs, runId);
      }
      if (runId !== runTokenRef.current) return;
      await waitOrSkip(90, runId);
      if (runId !== runTokenRef.current) return;
      setTypingCmd(null);
      appendLine('CMD', 'cmd', fullCmd, { isCmd: true });
    },
    [appendLine, waitOrSkip]
  );

  const focusBatchToken = useCallback((cmdText: string) => {
    window.setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const match = /--batches\s+(\d+)/.exec(cmdText);
      if (match && match.index >= 0) {
        const numStart = match.index + match[0].length - match[1].length;
        const numEnd = numStart + match[1].length;
        el.setSelectionRange(numStart, numEnd);
      } else {
        el.setSelectionRange(cmdText.length, cmdText.length);
      }
    }, 60);
  }, []);

  // --- Scene 1: 五约束亮灯撮合 ---
  const runMatchSequence = useCallback(
    (opts: MatchSequenceOpts) => {
      const runId = ++runTokenRef.current;
      skipRef.current = false;
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setClosing(false);
      setDrainMs(null);
      setSplitCtx(null);
      setModeKind('auto');
      setBusy(true);
      setOpen(true);
      setLines([]);
      setTypingCmd(null);

      const cmdStr = `yunyi match --order ${opts.orderId} --algo dijkstra-64 --gates 5 --mode ${opts.mode}`;
      const fetchPromise = opts.fetchMatch();

      void (async () => {
        await waitOrSkip(120, runId);
        await typeCommandAnimated(cmdStr, runId, 16);
        if (runId !== runTokenRef.current) return;

        appendLine('KERNEL', 'kernel', `Mounting Pengchengba 9-vertex airspace mesh · scale=4.2x · payload=${opts.weightKg}kg`);
        await waitOrSkip(170, runId);
        if (runId !== runTokenRef.current) return;

        appendLine('DIJKSTRA', 'dijkstra', `Relaxing shortest safe corridor ${opts.fromName} → ${opts.toName} (NFZ bypass active)`);
        await waitOrSkip(180, runId);
        if (runId !== runTokenRef.current) return;

        appendLine('GATE-5', 'gate', `Scoring 5 hard/soft gates: radius · payload · SOC · schedule/NFZ · marginal-cost(0.6)+path(0.4)`);

        try {
          const data = await fetchPromise;
          if (runId !== runTokenRef.current) return;
          const cands = data.candidates || [];
          const passCnt = cands.filter((c) => !c.reject).length;
          const overrideCnt = cands.filter((c) => c.businessOverrideEligible).length;
          const top = cands[0];
          const sig = makeSigHash(`${opts.orderId}:${cands.length}`);
          if (passCnt > 0) {
            appendLine(
              'OK',
              'ok',
              `Verified ${cands.length} UAVs · ${passCnt} passed 5/5 gates · top=${top?.drone || '—'} (score=${top?.total_score_100 ?? '—'}) · sig=${sig}`,
              { tone: 'ok' }
            );
          } else if (overrideCnt > 0) {
            appendLine(
              'WARN',
              'warn',
              `Verified ${cands.length} UAVs · ${overrideCnt} passed 4/5 hard gates (Gate-05 margin override available) · top=${top?.drone || '—'} · sig=${sig}`,
              { tone: 'warn' }
            );
          } else {
            appendLine(
              'WARN',
              'warn',
              `Verified ${cands.length} UAVs · 0 full-pass candidates · opening cockpit for manual review · sig=${sig}`,
              { tone: 'warn' }
            );
          }
          if (soundOnRef.current) audioRef.current?.chime(true);
          appendLine('KERNEL', 'kernel', 'Streaming matrix to Five-Gate Holographic Cockpit → auto-closing terminal...');
          const pauseMs = skipRef.current ? 40 : 480;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated(() => opts.onComplete(data));
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          const msg = err instanceof Error ? err.message : '撮合请求失败';
          appendLine('ERR', 'err', `Match engine aborted: ${msg}`, { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
          setBusy(false);
          setModeKind('interactive');
        }
      })();
    },
    [appendLine, closeAnimated, typeCommandAnimated, waitOrSkip]
  );

  // --- Scene 2: 经营特批派单（方案 A：点完直接弹终端敲指令并派单收起） ---
  const runOverrideSequence = useCallback(
    (opts: OverrideSequenceOpts) => {
      const runId = ++runTokenRef.current;
      skipRef.current = false;
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setClosing(false);
      setDrainMs(null);
      setSplitCtx(null);
      setModeKind('auto');
      setBusy(true);
      setOpen(true);
      setLines([]);
      setTypingCmd(null);

      const cmdStr = `yunyi dispatch override --order ${opts.orderId} --drone ${opts.droneId} --mode ${opts.mode} --bypass gate5-margin --audit`;

      void (async () => {
        await waitOrSkip(110, runId);
        await typeCommandAnimated(cmdStr, runId, 15);
        if (runId !== runTokenRef.current) return;

        appendLine(
          'GATE-4',
          'gate',
          `Hard safety constraints confirmed: radius=OK · payload=${opts.weightKg}kg=OK · SOC=OK · airspace=CLEAR`
        );
        await waitOrSkip(180, runId);
        if (runId !== runTokenRef.current) return;

        const revStr = Number.isFinite(opts.estRevenue) ? `¥${Number(opts.estRevenue).toFixed(2)}` : '—';
        const costStr = Number.isFinite(opts.unitCost) ? `¥${Number(opts.unitCost).toFixed(2)}` : '—';
        const marginStr = Number.isFinite(opts.estMargin)
          ? `${Number(opts.estMargin) < 0 ? '-' : '+'}¥${Math.abs(Number(opts.estMargin)).toFixed(2)}`
          : '—';
        const sig = makeSigHash(`OVR:${opts.orderId}:${opts.droneId}`);

        appendLine(
          'AUDIT-TX',
          'audit',
          `Bypassing Gate-05 margin threshold (quote=${revStr} · dynCost=${costStr} · margin=${marginStr}) · sig=${sig}`,
          { tone: 'warn' }
        );
        await waitOrSkip(190, runId);
        if (runId !== runTokenRef.current) return;

        try {
          const res = await opts.executeOverride();
          if (runId !== runTokenRef.current) return;
          const stageTxt = res.mode === 'confirm_b' ? 'AWAITING_B_PREFLIGHT' : 'AUTO_FLIGHT_DISPATCH';
          appendLine(
            'OK',
            'ok',
            `Override committed → ${res.drone || opts.droneId} (${opts.model.replace(/^DJI\s+/i, '')}) · task=${res.taskId ?? 'QUEUED'} · stage=${stageTxt}`,
            { tone: 'ok' }
          );
          if (soundOnRef.current) audioRef.current?.chime(true);
          appendLine('KERNEL', 'kernel', 'Audit ledger persisted to MySQL · closing terminal...');
          const pauseMs = skipRef.current ? 40 : 620;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated(() => opts.onSuccess?.());
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          const msg = err instanceof Error ? err.message : '经营特批派单失败';
          appendLine('ERR', 'err', `Override rejected by kernel: ${msg}`, { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
          setBusy(false);
          setModeKind('interactive');
        }
      })();
    },
    [appendLine, closeAnimated, typeCommandAnimated, waitOrSkip]
  );

  // --- Scene 3: 超载手动拆合（方式 1：预填指令，手动指定拆 x 批） ---
  const openSplitInteractive = useCallback(
    (ctx: SplitCliContext) => {
      runTokenRef.current += 1;
      skipRef.current = false;
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setClosing(false);
      setDrainMs(null);
      setBusy(false);
      setTypingCmd(null);
      setModeKind('interactive');
      setSplitCtx(ctx);
      setOpen(true);

      setInput('');
      cliCtxRef.current = { orderId: ctx.orderId };
      setReadyCloseOnEnter(false);
      readyCloseOnEnterRef.current = false;
      setLines([
        {
          id: `cli-${++lineSeqRef.current}`,
          ts: fmtNowMs(),
          tag: 'SOLVER-4C',
          kind: 'solver',
          text: `Overweight batch detected: ${ctx.orderId} (${ctx.fromName} → ${ctx.toName}) · ${ctx.weightKg}kg > single-UAV cap ${ctx.maxCapKg}kg`,
          tone: 'warn',
        },
        {
          id: `cli-${++lineSeqRef.current}`,
          ts: fmtNowMs(),
          tag: 'KERNEL',
          kind: 'kernel',
          text: `请输入拆单指令（如 yunyi split --order ${ctx.orderId} --batches ${ctx.suggestedBatches}）并按 Enter 执行四约束寻优。`,
        },
      ]);
      window.setTimeout(() => inputRef.current?.focus(), 50);
    },
    [focusBatchToken]
  );

  // --- Interactive CLI Open ---
  const openInteractive = useCallback(
    (opts?: {
      prefill?: string;
      splitContext?: SplitCliContext | null;
      autoFocus?: boolean;
      contextOrderId?: string;
      contextDroneId?: string;
      contextPairKey?: string;
      contextNote?: string;
    }) => {
      runTokenRef.current += 1;
      skipRef.current = false;
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
      setClosing(false);
      setDrainMs(null);
      setBusy(false);
      setTypingCmd(null);
      setModeKind('interactive');
      setSplitCtx(opts?.splitContext ?? null);
      setReadyCloseOnEnter(false);
      readyCloseOnEnterRef.current = false;
      cliCtxRef.current = {
        orderId: opts?.contextOrderId,
        droneId: opts?.contextDroneId,
        pairKey: opts?.contextPairKey,
      };
      setOpen(true);
      // 需求：自动弹出终端时输入框留空，不预填已写好的指令
      const nextInput = opts?.prefill ?? '';
      setInput(nextInput);
      if (opts?.contextNote) {
        setLines([
          {
            id: `cli-${++lineSeqRef.current}`,
            ts: fmtNowMs(),
            tag: 'KERNEL',
            kind: 'kernel',
            text: opts.contextNote,
          },
        ]);
      } else {
        setLines((prev) =>
          prev.length
            ? prev
            : [
                {
                  id: `cli-${++lineSeqRef.current}`,
                  ts: fmtNowMs(),
                  tag: 'KERNEL',
                  kind: 'kernel',
                  text: `YUNYI-KERNEL-CLI v2.9 ready · 策略: ${autoConfirm ? '自动确认+撮合' : '人工审单'} / ${
                    dispatchMode === 'confirm_b' ? '模式二·派给D岗' : '模式一·自动飞行'
                  } · 调度内核就绪。`,
                },
              ]
        );
      }
      if (opts?.autoFocus !== false) {
        window.setTimeout(() => {
          const el = inputRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextInput.length, nextInput.length);
          }
        }, 50);
      } else {
        window.setTimeout(() => {
          const activeEl = document.activeElement as HTMLElement | null;
          if (activeEl && activeEl === inputRef.current) activeEl.blur();
        }, 20);
      }
    },
    [autoConfirm, dispatchMode]
  );

  useImperativeHandle(
    ref,
    () => ({
      openInteractive,
      openSplitInteractive,
      runMatchSequence,
      runOverrideSequence,
      isOpen: () => open && !closing,
    }),
    [openInteractive, openSplitInteractive, runMatchSequence, runOverrideSequence, open, closing]
  );

  // Active order helpers for quick chips, auto-detected overweight banner & Tab completion
  const pendingOrders = useMemo(
    () => orders.filter((o) => o.status === 'pending' && !o.needsSplitConfirm),
    [orders]
  );
  const overweightOrders = useMemo(
    () => orders.filter((o) => o.status === 'pending' && o.needsSplitConfirm),
    [orders]
  );
  const activeSplitCtx = useMemo<SplitCliContext | null>(() => {
    if (splitCtx) return splitCtx;
    const ow = overweightOrders[0];
    if (!ow) return null;
    const maxCapKg = Number(ow.maxPayloadCap || maxPayloadCap || 50);
    const weightKg = Number(ow.weight_kg || 0);
    const minBatches = Math.max(2, Math.ceil(weightKg / Math.max(1, maxCapKg)));
    return {
      orderId: ow.id,
      fromName: ow.fromName || ow.from_port,
      toName: ow.toName || ow.to_port,
      weightKg,
      maxCapKg,
      minBatches,
      suggestedBatches: Math.max(minBatches, Number(ow.suggestedBatches || minBatches)),
    };
  }, [splitCtx, overweightOrders, maxPayloadCap]);

  // --- Interactive Command Execution ---
  const executeCommand = useCallback(
    async (rawInput: string, opts?: { animatedType?: boolean }) => {
      const trimmed = rawInput.trim();
      if (!trimmed || busy) return;

      const runId = ++runTokenRef.current;
      skipRef.current = false;
      setDrainMs(null);
      setReadyCloseOnEnter(false);
      readyCloseOnEnterRef.current = false;
      setInput('');
      if (historyRef.current[0] !== trimmed) {
        historyRef.current = [trimmed, ...historyRef.current].slice(0, 30);
      }
      histCursorRef.current = -1;

      if (opts?.animatedType) {
        setBusy(true);
        await typeCommandAnimated(trimmed, runId, 13);
        if (runId !== runTokenRef.current) return;
      } else {
        appendLine('CMD', 'cmd', trimmed, { isCmd: true });
      }

      const { flags, positionals } = parseArgs(trimmed);
      let args = [...positionals];
      if (args[0]?.toLowerCase() === 'yunyi' || args[0]?.toLowerCase() === 'dtctl') {
        args = args.slice(1);
      }
      const cmd = (args[0] || '').toLowerCase();

      if (cmd === 'merge' && (!args[1] || args[1] === 'check')) {
        const pairArg = args[1] === 'check' ? args[2] : args[1];
        window.dispatchEvent(
          new CustomEvent('ops:check', {
            detail: {
              pair: pairArg || cliCtxRef.current.pairKey || '',
              report: (line: string, ok: boolean) => appendLine(ok ? 'OK' : 'ERR', ok ? 'ok' : 'err', line, { tone: ok ? 'ok' : 'err' }),
              onDone: (allPassed: boolean) => {
                if (allPassed) {
                  readyCloseOnEnterRef.current = true;
                  setReadyCloseOnEnter(true);
                  if (soundOnRef.current) audioRef.current?.chime(true);
                } else {
                  readyCloseOnEnterRef.current = false;
                  setReadyCloseOnEnter(false);
                  if (soundOnRef.current) audioRef.current?.chime(false);
                }
              },
            },
          })
        );
        setBusy(false);
        return;
      }
      if (!cmd || cmd === 'help' || cmd === '?') {
        appendLine('KERNEL', 'kernel', '── YUNYI-KERNEL-CLI 指令集 ─────────────────────────────────');
        appendLine('POLICY', 'policy', '  yunyi policy --confirm <auto|manual> --mode <auto|d>   一条指令切换审单与派单模式');
        appendLine('POLICY', 'policy', '  mode <auto|manual> <auto|d|fly>                        快捷别名（支持单切或双切）');
        appendLine('DIJKSTRA', 'dijkstra', '  yunyi match --order <ID> --algo dijkstra-64 --gates 5  五约束亮灯撮合');
        appendLine('AUDIT-TX', 'audit', '  yunyi dispatch override --order <ID> --drone <Dxx>     经营特批派单（跳过第⑤项）');
        appendLine('SOLVER-4C', 'solver', '  yunyi split --order <ID> --batches <N> [--exec]        超载四约束拆单（指定拆 N 批）');
        appendLine('GATE-00', 'gate', '  yunyi fleet import --source a-ledger --bind-pilot      导入 A 岗设备建档与绑定');
        appendLine('SOLVER-4C', 'solver', '  yunyi fleet rules --gates 5 --age-threshold 180        执行五道闸规则底座与五色分级');
        appendLine('KERNEL', 'kernel', '  orders | clear | exit                                  订单列表/清屏/退出');
        setBusy(false);
        return;
      }

      // --- Scene 5 (第 7 项): 导入 A 岗设备建档与绑定 ---
      const subCmd = (args[1] || '').toLowerCase();
      if (cmd === 'import' || (cmd === 'fleet' && subCmd === 'import')) {
        setBusy(true);
        try {
          appendLine('KERNEL', 'kernel', 'Connecting to A-Role MySQL device ledger & pilot binding registry...');
          await waitOrSkip(170, runId);
          if (runId !== runTokenRef.current) return;
          appendLine('GATE-00', 'gate', 'Syncing UOM registration, CAAC pilot license, insurance, maintenance & battery cycles...');
          await waitOrSkip(180, runId);
          if (runId !== runTokenRef.current) return;
          const cnt = await onImportALedger?.();
          if (runId !== runTokenRef.current) return;
          appendLine(
            'OK',
            'ok',
            `A-Role ledger synced${typeof cnt === 'number' ? ` (${cnt} UAV profiles)` : ''} → opening holographic selection deck.`,
            { tone: 'ok' }
          );
          if (soundOnRef.current) audioRef.current?.chime(true);
          const pauseMs = 460;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated();
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '导入 A 岗设备建档失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      // --- Scene 6 (第 8 项): 规则底座（五道闸 + 老年机降权 + 五色自动分级） ---
      if (cmd === 'rules' || cmd === 'rulebase' || (cmd === 'fleet' && (subCmd === 'rules' || subCmd === 'rulebase'))) {
        setBusy(true);
        try {
          appendLine('SOLVER-4C', 'solver', 'Bootstrapping 5-Gate Rule Base: radius · payload · battery · roster · dynamic-cost...');
          await waitOrSkip(170, runId);
          if (runId !== runTokenRef.current) return;
          appendLine('GATE-00', 'gate', 'Evaluating battery_cycles > 180 aged-UAV derating & fault/offline isolation rules...');
          await waitOrSkip(190, runId);
          if (runId !== runTokenRef.current) return;
          const cnt = await onRunRuleBase?.();
          if (runId !== runTokenRef.current) return;
          appendLine(
            'OK',
            'ok',
            `Rule base compiled${typeof cnt === 'number' ? ` (${cnt} UAVs classified into 5 color tiers)` : ''} → streaming live capacity pool.`,
            { tone: 'ok' }
          );
          if (soundOnRef.current) audioRef.current?.chime(true);
          const pauseMs = 460;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated();
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '规则底座计算失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      if (cmd === 'clear' || cmd === 'cls') {
        setLines([]);
        setBusy(false);
        return;
      }

      if (cmd === 'exit' || cmd === 'quit' || cmd === 'close') {
        closeAnimated();
        return;
      }

      if (cmd === 'status') {
        appendLine(
          'KERNEL',
          'kernel',
          `Fleet: total=${totalDroneCount} idle=${idleDroneCount} flying=${flyingDroneCount} · weather=${
            isMeltdown ? 'MELTDOWN_LOCK' : 'NOMINAL'
          } · maxCap=${maxPayloadCap}kg`
        );
        appendLine(
          'POLICY',
          'policy',
          `Confirm=${autoConfirm ? 'AUTO (自动确认+撮合)' : 'MANUAL (人工审单)'} · Dispatch=${
            dispatchMode === 'confirm_b' ? 'MODE_2 (派给D岗)' : 'MODE_1 (自动飞行)'
          }`
        );
        appendLine(
          'KERNEL',
          'kernel',
          `Orders: pending=${pendingOrders.length} · overweight_split=${overweightOrders.length} · total_loaded=${orders.length}`
        );
        setBusy(false);
        return;
      }

      if (cmd === 'orders' || cmd === 'ls') {
        const list = orders.filter((o) => o.status === 'pending').slice(0, 8);
        if (!list.length) {
          appendLine('WARN', 'warn', '当前订单池暂无待处理订单（可在「应急演练」生成模拟单）。', { tone: 'warn' });
        } else {
          list.forEach((o) => {
            appendLine(
              o.needsSplitConfirm ? 'SOLVER-4C' : 'KERNEL',
              o.needsSplitConfirm ? 'solver' : 'kernel',
              `${o.id}  ${o.fromName || o.from_port} → ${o.toName || o.to_port}  ${o.weight_kg}kg  ${
                o.needsSplitConfirm ? `[超载·建议${o.suggestedBatches || 2}批]` : `[${o.taskChainStage || '待撮合'}]`
              }`
            );
          });
        }
        setBusy(false);
        return;
      }

      // --- Scene 4: 一条命令切换模式 ---
      if (cmd === 'policy' || cmd === 'mode') {
        setBusy(true);
        try {
          const subArgs = args.slice(1).filter((a) => a.toLowerCase() !== 'set');
          let nextAutoConfirm: boolean | undefined;
          let nextDispatchMode: 'auto' | 'confirm_b' | undefined;

          const confirmFlag = flags.confirm ?? flags.c;
          const modeFlag = flags.mode ?? flags.dispatch ?? flags.m;

          const parseConfirmVal = (v: string): boolean | undefined => {
            const s = v.toLowerCase();
            if (['auto', 'on', 'true', '1', '自动', '自动确认'].includes(s)) return true;
            if (['manual', 'off', 'false', '0', '手动', '人工'].includes(s)) return false;
            return undefined;
          };

          const parseModeVal = (v: string): 'auto' | 'confirm_b' | undefined => {
            const s = v.toLowerCase();
            if (['auto', 'fly', 'flight', 'mode1', 'm1', '1', '自动飞行', '模式一'].includes(s)) return 'auto';
            if (['confirm_b', 'b', 'role_b', 'roleb', 'd', 'role_d', 'roled', '派给d岗', 'mode2', 'm2', '2', '派给b岗', '模式二'].includes(s)) return 'confirm_b';
            return undefined;
          };

          if (typeof confirmFlag === 'string') nextAutoConfirm = parseConfirmVal(confirmFlag);
          if (typeof modeFlag === 'string') nextDispatchMode = parseModeVal(modeFlag);

          // Positional shortcuts:
          // mode manual b / mode auto fly / mode auto auto / mode b / mode fly / mode manual
          if (nextAutoConfirm === undefined && nextDispatchMode === undefined && subArgs.length > 0) {
            if (subArgs.length >= 2) {
              nextAutoConfirm = parseConfirmVal(subArgs[0]);
              nextDispatchMode = parseModeVal(subArgs[1]);
            } else {
              const only = subArgs[0].toLowerCase();
              if (['b', 'confirm_b', 'role_b', 'roleb', 'd', 'role_d', 'roled', '派给d岗', 'mode2', 'm2', 'fly', 'flight', 'mode1', 'm1'].includes(only)) {
                nextDispatchMode = parseModeVal(only);
              } else {
                nextAutoConfirm = parseConfirmVal(only);
              }
            }
          }

          if (nextAutoConfirm === undefined && nextDispatchMode === undefined) {
            appendLine(
              'ERR',
              'err',
              '参数无法识别。示例：yunyi policy --confirm manual --mode d  或  mode auto fly',
              { tone: 'err' }
            );
            if (soundOnRef.current) audioRef.current?.chime(false);
            setBusy(false);
            return;
          }

          const changes: { autoConfirm?: boolean; defaultDispatchMode?: 'auto' | 'confirm_b' } = {};
          if (nextAutoConfirm !== undefined) changes.autoConfirm = nextAutoConfirm;
          if (nextDispatchMode !== undefined) changes.defaultDispatchMode = nextDispatchMode;

          appendLine('POLICY', 'policy', 'Patching dispatch kernel strategy table (/api/orders/confirm-mode)...');
          await waitOrSkip(140, runId);
          if (runId !== runTokenRef.current) return;

          await onChangePolicy(changes);
          if (runId !== runTokenRef.current) return;

          const effConfirm = nextAutoConfirm ?? autoConfirm;
          const effMode = nextDispatchMode ?? dispatchMode;
          const sig = makeSigHash(`POL:${effConfirm}:${effMode}`);

          if (nextAutoConfirm !== undefined) {
            appendLine(
              'POLICY',
              'policy',
              `confirm_strategy: ${autoConfirm ? '自动撮合' : '人工审单'} → ${effConfirm ? '✓ 自动确认+撮合' : '✋ 手动确认订单'}`
            );
          }
          if (nextDispatchMode !== undefined) {
            appendLine(
              'POLICY',
              'policy',
              `dispatch_mode:    ${dispatchMode === 'confirm_b' ? '模式二·派给D岗' : '模式一·自动飞行'} → ${
                effMode === 'confirm_b' ? '模式二·派给D岗' : '模式一·自动飞行'
              }`
            );
          }
          appendLine('OK', 'ok', `Dispatch policy hot-reloaded · sig=${sig}`, { tone: 'ok' });
          if (soundOnRef.current) audioRef.current?.chime(true);

          if (autoCloseRef.current) {
            const pauseMs = 760;
            setDrainMs(pauseMs);
            await waitOrSkip(pauseMs, runId);
            if (runId !== runTokenRef.current) return;
            closeAnimated();
            return;
          }
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '策略切换失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      // --- Scene 3: 超载拆单（支持指定拆 x 批） ---
      if (cmd === 'split') {
        setBusy(true);
        try {
          const rest = args.slice(1).filter((a) => !['optimize', 'opt', 'run'].includes(a.toLowerCase()));
          let orderId = typeof (flags.order ?? flags.o) === 'string' ? String(flags.order ?? flags.o) : '';
          let rawBatches = flags.batches ?? flags.batch ?? flags.b ?? flags.x;
          const execDirect = Boolean(flags.exec || flags.confirm || flags.commit);

          for (const tok of rest) {
            if (!orderId && /^O\d+/i.test(tok)) {
              orderId = tok.toUpperCase();
            } else if (rawBatches === undefined && /^\d+批?$/.test(tok)) {
              rawBatches = tok;
            }
          }

          if (!orderId) {
            orderId = splitCtx?.orderId || overweightOrders[0]?.id || '';
          }
          if (!orderId) {
            appendLine('ERR', 'err', '未指定超载订单号，且当前订单池无待拆超载订单。示例：yunyi split --order O1266413 --batches 3', {
              tone: 'err',
            });
            if (soundOnRef.current) audioRef.current?.chime(false);
            setBusy(false);
            return;
          }

          let batches: number | undefined;
          if (typeof rawBatches === 'string' || typeof rawBatches === 'number') {
            const cleaned = String(rawBatches).replace(/批$/, '');
            const parsed = Number.parseInt(cleaned, 10);
            if (!Number.isInteger(parsed) || parsed < 2 || parsed > 8) {
              appendLine('ERR', 'err', `批次数 "${rawBatches}" 无效，须为 2–8 之间的整数。`, { tone: 'err' });
              if (soundOnRef.current) audioRef.current?.chime(false);
              setBusy(false);
              return;
            }
            batches = parsed;
          }

          appendLine(
            'SOLVER-4C',
            'solver',
            `Evaluating 4-constraint combinatorial split for ${orderId} · target_batches=${batches ?? 'AUTO'} · mode=${
              execDirect ? 'COMMIT_DIRECT' : 'PREVIEW_COCKPIT'
            }`
          );
          await waitOrSkip(190, runId);
          if (runId !== runTokenRef.current) return;

          if (execDirect) {
            const res = await onConfirmSplit(orderId, batches);
            if (runId !== runTokenRef.current) return;
            const p = res.plan;
            appendLine(
              'OK',
              'ok',
              `Split committed → ${res.sorties ?? batches ?? '—'} sorties${
                p ? ` [${p.weights.join('/')}kg] · loadBalance=${p.loadBalancePct}% · ${p.elapsedMs}ms` : ''
              } · sig=${makeSigHash(`SPL:${orderId}:${res.sorties}`)}`,
              { tone: 'ok' }
            );
            if (soundOnRef.current) audioRef.current?.chime(true);
            const pauseMs = 680;
            setDrainMs(pauseMs);
            await waitOrSkip(pauseMs, runId);
            if (runId !== runTokenRef.current) return;
            closeAnimated();
            return;
          }

          const plan = await onPreviewSplit(orderId, batches);
          if (runId !== runTokenRef.current) return;
          appendLine(
            'SOLVER-4C',
            'solver',
            `Fleet pool matched ${plan.eligibleCount}/${plan.totalFleetCount} UAVs · leg=${(plan.legDistM / 1000).toFixed(2)}km`
          );
          await waitOrSkip(160, runId);
          if (runId !== runTokenRef.current) return;

          appendLine(
            'OK',
            'ok',
            `Solved ${plan.sorties} balanced batches [${plan.weights.join('/')}kg] · balance=${plan.loadBalancePct}% · ${plan.elapsedMs}ms · sig=${makeSigHash(
              `SP:${orderId}:${plan.sorties}`
            )}`,
            { tone: 'ok' }
          );
          if (soundOnRef.current) audioRef.current?.chime(true);
          appendLine('KERNEL', 'kernel', 'Opening 4-Constraint Split Optimization Cockpit → auto-closing terminal...');
          const pauseMs = 520;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated(() => onOpenSplitPlan(plan));
          return;
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '超载拆单寻优失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      // --- Scene 1 via manual CLI ---
      if (cmd === 'match') {
        setBusy(true);
        try {
          const orderId =
            (typeof (flags.order ?? flags.o) === 'string' ? String(flags.order ?? flags.o) : '') ||
            args.slice(1).find((a) => /^O\d+/i.test(a)) ||
            cliCtxRef.current.orderId ||
            pendingOrders[0]?.id ||
            '';
          if (!orderId) {
            appendLine('ERR', 'err', '当前无待撮合订单，请指定 --order <ORDER_ID>。', { tone: 'err' });
            if (soundOnRef.current) audioRef.current?.chime(false);
            setBusy(false);
            return;
          }
          appendLine('KERNEL', 'kernel', `Mounting Pengchengba 9-vertex airspace mesh · 1-Gate(用途/空域/UOM实名) + 5-Constraints · order=${orderId}`);
          await waitOrSkip(140, runId);
          if (runId !== runTokenRef.current) return;
          appendLine('DIJKSTRA', 'dijkstra', `Running Compliance Gate + 6:4 Dijkstra 5-Gate evaluation for ${orderId}...`);
          const data = await onOpenMatchOrder(orderId);
          if (runId !== runTokenRef.current) return;
          const cands = data.candidates || [];
          const okCnt = cands.filter((c) => !c.reject).length;
          const ovrCnt = cands.filter((c) => c.businessOverrideEligible).length;
          const top = cands[0];
          const comp = data.complianceSummary;
          if (comp && !comp.purpose.ok) {
            appendLine('ERR', 'err', `COMPLIANCE BLOCKED: ${comp.purpose.reason} · opening cockpit`, { tone: 'err' });
          } else {
            appendLine(
              okCnt > 0 ? 'OK' : 'WARN',
              okCnt > 0 ? 'ok' : 'warn',
              okCnt > 0
                ? `Gate(UOM ${comp?.realnamePassCount ?? cands.length}/${cands.length}) + 5-Constraints · ${okCnt} full-pass · top=${top?.drone || '—'} · sig=${makeSigHash(orderId)}`
                : `Gate(UOM ${comp?.realnamePassCount ?? cands.length}/${cands.length}) · ${ovrCnt} override-ready · top=${top?.drone || '—'} · sig=${makeSigHash(orderId)}`,
              { tone: okCnt > 0 ? 'ok' : 'warn' }
            );
          }
          if (soundOnRef.current) audioRef.current?.chime(true);
          const pauseMs = 460;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated(() => onCompleteMatch(data));
          return;
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '撮合失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      // --- Scene 2 via manual CLI ---
      if (cmd === 'override' || (cmd === 'dispatch' && (args[1] || '').toLowerCase() === 'override')) {
        setBusy(true);
        try {
          const rest = cmd === 'dispatch' ? args.slice(2) : args.slice(1);
          const orderId =
            (typeof (flags.order ?? flags.o) === 'string' ? String(flags.order ?? flags.o) : '') ||
            rest.find((a) => /^O\d+/i.test(a)) ||
            cliCtxRef.current.orderId ||
            pendingOrders[0]?.id ||
            '';
          let droneId =
            (typeof (flags.drone ?? flags.d) === 'string' ? String(flags.drone ?? flags.d) : '') ||
            rest.find((a) => /^D\d+/i.test(a)) ||
            cliCtxRef.current.droneId ||
            '';
          const modeRaw = String(flags.mode ?? flags.m ?? dispatchMode).toLowerCase();
          const effMode: 'auto' | 'confirm_b' = ['b', 'confirm_b', 'mode2'].includes(modeRaw) ? 'confirm_b' : 'auto';
          if (!orderId) {
            appendLine('ERR', 'err', '当前无待处理订单。示例：yunyi dispatch override --order O1266413 --drone D02', { tone: 'err' });
            if (soundOnRef.current) audioRef.current?.chime(false);
            setBusy(false);
            return;
          }
          if (!droneId) {
            appendLine('GATE-4', 'gate', `Scanning 1-Gate + 4 hard safety gates for ${orderId} to select optimal override UAV...`);
            const scored = await onOpenMatchOrder(orderId);
            if (runId !== runTokenRef.current) return;
            const ovrPick = (scored.candidates || []).find((c) => c.businessOverrideEligible);
            if (!ovrPick) {
              const directPick = (scored.candidates || []).find((c) => !c.reject);
              if (directPick) {
                appendLine(
                  'WARN',
                  'warn',
                  `订单 ${orderId} 已有通过全约束运力 ${directPick.drone}（无需经营特批），请输入 match ${orderId} 常规派单。`,
                  { tone: 'warn' }
                );
              } else {
                const reason = scored.complianceSummary?.purpose?.ok === false
                  ? scored.complianceSummary.purpose.reason
                  : `订单 ${orderId} 当前无可特批运力（合规闸门或前四项安全约束未达标）。`;
                appendLine('ERR', 'err', reason, { tone: 'err' });
              }
              if (soundOnRef.current) audioRef.current?.chime(false);
              setBusy(false);
              return;
            }
            droneId = ovrPick.drone;
            appendLine(
              'GATE-4',
              'gate',
              `Auto-selected ${droneId} (${(ovrPick.model || '').replace(/^DJI\s+/i, '')}) · compliance=OK · radius/payload/SOC/airspace=OK`
            );
          }
          appendLine('AUDIT-TX', 'audit', `Bypassing Gate-05 margin check → ${orderId} -> ${droneId} (${effMode}) · signing ledger...`, {
            tone: 'warn',
          });
          await waitOrSkip(160, runId);
          if (runId !== runTokenRef.current) return;
          const res = await onExecuteOverride(orderId, droneId, effMode);
          if (runId !== runTokenRef.current) return;
          appendLine(
            'OK',
            'ok',
            `Override committed → ${res.drone || droneId} · task=${res.taskId ?? 'QUEUED'} · sig=${makeSigHash(
              `OVR:${orderId}:${droneId}`
            )}`,
            { tone: 'ok' }
          );
          if (soundOnRef.current) audioRef.current?.chime(true);
          const pauseMs = 560;
          setDrainMs(pauseMs);
          await waitOrSkip(pauseMs, runId);
          if (runId !== runTokenRef.current) return;
          closeAnimated();
          return;
        } catch (err) {
          if (runId !== runTokenRef.current) return;
          appendLine('ERR', 'err', err instanceof Error ? err.message : '特批派单失败', { tone: 'err' });
          if (soundOnRef.current) audioRef.current?.chime(false);
        } finally {
          if (runId === runTokenRef.current) setBusy(false);
        }
        return;
      }

      appendLine('ERR', 'err', `未知指令 "${trimmed}"，输入 help 查看支持的调度指令。`, { tone: 'err' });
      if (soundOnRef.current) audioRef.current?.chime(false);
      setBusy(false);
    },
    [
      appendLine,
      autoConfirm,
      busy,
      closeAnimated,
      dispatchMode,
      flyingDroneCount,
      idleDroneCount,
      isMeltdown,
      maxPayloadCap,
      onChangePolicy,
      onCompleteMatch,
      onConfirmSplit,
      onExecuteOverride,
      onImportALedger,
      onOpenMatchOrder,
      onOpenSplitPlan,
      onPreviewSplit,
      onRunRuleBase,
      orders,
      overweightOrders,
      pendingOrders,
      splitCtx,
      totalDroneCount,
      typeCommandAnimated,
      waitOrSkip,
    ]
  );

  // Escape handler + silent 1-8 numeric hotkeys when CLI is open and input is not focused
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (busy) {
          skipRef.current = true;
          flushSkipWaiters();
        } else {
          closeAnimated();
        }
        return;
      }
      if (e.key === 'Enter' && readyCloseOnEnterRef.current && !busy) {
        const target = e.target as HTMLElement | null;
        if (target && target.tagName === 'INPUT' && (target as HTMLInputElement).value.trim()) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        readyCloseOnEnterRef.current = false;
        setReadyCloseOnEnter(false);
        closeAnimated();
        return;
      }
      if (modeKind !== 'interactive' || busy) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const m = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
      if (!m) return;
      const slot = Number(m[1]);
      const pId = pendingOrders[0]?.id;
      const cmds: Record<number, string | null> = {
        0: 'yunyi merge check',
        9: 'yunyi orders',
        1: 'yunyi policy --confirm manual --mode d',
        2: 'yunyi policy --confirm auto --mode auto',
        3: 'yunyi policy --confirm manual --mode auto',
        4: 'yunyi policy --confirm auto --mode d',
        5: pId ? `yunyi match --order ${pId} --algo dijkstra-64 --gates 5` : null,
        6: pId ? `yunyi dispatch override --order ${pId} --bypass gate5-margin --audit` : null,
        7: 'yunyi fleet import --source a-ledger --bind-pilot --uom-check',
        8: 'yunyi fleet rules --gates 5 --age-threshold 180 --color-tier 5',
      };
      const cmdToRun = cmds[slot];
      if (!cmdToRun) return;
      e.preventDefault();
      e.stopPropagation();
      void executeCommand(cmdToRun, { animatedType: true });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, modeKind, pendingOrders, closeAnimated, flushSkipWaiters, executeCommand]);

  // Tab autocomplete & Up/Down history inside input
  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!input.trim() && readyCloseOnEnterRef.current && !busy) {
        readyCloseOnEnterRef.current = false;
        setReadyCloseOnEnter(false);
        closeAnimated();
        return;
      }
      void executeCommand(input);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const hist = historyRef.current;
      if (!hist.length) return;
      const next = Math.min(hist.length - 1, histCursorRef.current + 1);
      histCursorRef.current = next;
      setInput(hist[next]);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const hist = historyRef.current;
      if (histCursorRef.current <= 0) {
        histCursorRef.current = -1;
        setInput('');
      } else {
        histCursorRef.current -= 1;
        setInput(hist[histCursorRef.current]);
      }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const trimmed = input.trimStart();
      if (!trimmed) {
        setInput('yunyi policy --confirm manual --mode d');
        return;
      }
      const lower = trimmed.toLowerCase();
      const firstOverweight = splitCtx?.orderId || overweightOrders[0]?.id || 'O000001';
      const firstPending = pendingOrders[0]?.id || 'O000001';
      const candidates = [
        'yunyi policy --confirm manual --mode d',
        'yunyi policy --confirm auto --mode auto',
        'yunyi policy --confirm manual --mode auto',
        'yunyi policy --confirm auto --mode d',
        `yunyi split --order ${firstOverweight} --batches ${splitCtx?.suggestedBatches || 3} --constraints 4`,
        `yunyi match --order ${firstPending} --algo dijkstra-64 --gates 5`,
        `yunyi dispatch override --order ${firstPending} --drone D02 --bypass gate5-margin --audit`,
        'yunyi status',
        'yunyi orders',
        'yunyi help',
      ];
      const hit = candidates.find((c) => c.toLowerCase().startsWith(lower) && c.toLowerCase() !== lower);
      if (hit) {
        setInput(hit);
        if (soundOnRef.current) audioRef.current?.tick();
      }
    }
  }

  function applySplitBatchPill(batchNum: number) {
    if (!activeSplitCtx || busy) return;
    let next = input.trim();
    if (!next || !/\bsplit\b/i.test(next)) {
      next = `yunyi split --order ${activeSplitCtx.orderId} --batches ${batchNum} --constraints 4`;
    } else if (/--batches\s+\d+/.test(next)) {
      next = next.replace(/--batches\s+\d+/, `--batches ${batchNum}`);
    } else if (/-b\s+\d+/.test(next)) {
      next = next.replace(/-b\s+\d+/, `-b ${batchNum}`);
    } else {
      next = `${next} --batches ${batchNum}`;
    }
    setInput(next);
    if (soundOnRef.current) audioRef.current?.tick();
    focusBatchToken(next);
  }

  const currentBatchInInput = useMemo(() => {
    const m = /(?:--batches|-b)\s+(\d+)/.exec(input);
    return m ? Number(m[1]) : activeSplitCtx?.suggestedBatches ?? null;
  }, [input, activeSplitCtx]);

  if (typeof document === 'undefined') return null;

  const firstPendingId = pendingOrders[0]?.id;
  const firstOverweight = overweightOrders[0];

  const fabStyle: React.CSSProperties | undefined = fabPos
    ? { left: fabPos.x, top: fabPos.y, right: 'auto', bottom: 'auto' }
    : undefined;

  function onFabPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    fabDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onFabPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const d = fabDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) > 5) {
      d.moved = true;
      setFabDragging(true);
    }
    if (d.moved) {
      setFabPos(clampFabPos(d.originX + dx, d.originY + dy, d.width, d.height));
    }
  }

  function onFabPointerUp(e: React.PointerEvent<HTMLButtonElement>) {
    const d = fabDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (d.moved) {
      const next = clampFabPos(d.originX + (e.clientX - d.startX), d.originY + (e.clientY - d.startY), d.width, d.height);
      setFabPos(next);
      try {
        window.localStorage.setItem(FAB_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      suppressFabClickRef.current = true;
      window.setTimeout(() => {
        suppressFabClickRef.current = false;
      }, 60);
    }
    fabDragRef.current = null;
    setFabDragging(false);
  }

  return createPortal(
    <>
      {!open && (
        <button
          ref={fabRef}
          id="dispatch-cli-fab"
          type="button"
          className={`dcli-fab${fabDragging ? ' is-dragging' : ''}`}
          style={fabStyle}
          title="打开云翼调度内核终端"
          onPointerDown={onFabPointerDown}
          onPointerMove={onFabPointerMove}
          onPointerUp={onFabPointerUp}
          onPointerCancel={onFabPointerUp}
          onClick={() => {
            if (suppressFabClickRef.current) return;
            openInteractive();
          }}
        >
          <span className="dcli-fab-icon" aria-hidden="true">
            &gt;_
          </span>
          <span className="dcli-fab-label">
            <strong>调度终端</strong>
          </span>
        </button>
      )}
      {open && (
        <div
          id="dispatch-cli-backdrop"
          className={`dcli-backdrop${closing ? ' is-closing' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label="云翼调度内核全息终端"
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) {
              closeAnimated();
            }
          }}
        >
      <div className="dcli-shell" id="dispatch-cli-terminal">
        <span className="dcli-laser-top" aria-hidden="true" />
        <span className="dcli-scan-overlay" aria-hidden="true" />
        <span className="dcli-corner tl" aria-hidden="true" />
        <span className="dcli-corner tr" aria-hidden="true" />
        <span className="dcli-corner bl" aria-hidden="true" />
        <span className="dcli-corner br" aria-hidden="true" />

        {/* 顶栏 */}
        <div className="dcli-header">
          <div className="dcli-header-left">
            <span className="dcli-lights" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <div className="dcli-title-wrap">
              <span className="dcli-brand">YUNYI-KERNEL-CLI</span>
              <span className="dcli-ver">v2.9.4-LTS</span>
              <span className="dcli-path">root@pengchengba-twin:~/dispatch</span>
            </div>
          </div>

          <div className="dcli-header-right">
            <span className={`dcli-status-chip${busy ? ' is-busy' : ''}`}>
              <span className="dcli-status-dot" />
              {busy ? (modeKind === 'auto' ? 'EXECUTING' : 'SOLVING') : 'KERNEL READY'}
            </span>
            <button
              type="button"
              className={`dcli-icon-btn${soundOn ? ' is-on' : ''}`}
              title="切换全息终端键音反馈"
              onClick={() => setSoundOn((v) => !v)}
            >
              {soundOn ? '🔊 键音' : '🔇 静音'}
            </button>
            {modeKind === 'interactive' && (
              <button
                type="button"
                className={`dcli-icon-btn${autoCloseEnabled ? ' is-on' : ''}`}
                title="执行策略/拆单命令后自动收起终端"
                onClick={() => setAutoCloseEnabled((v) => !v)}
              >
                {autoCloseEnabled ? '⚡ 自动收起' : '📌 驻留'}
              </button>
            )}
            {busy ? (
              <button
                type="button"
                className="dcli-icon-btn skip-btn"
                onClick={() => {
                  skipRef.current = true;
                  flushSkipWaiters();
                }}
              >
                ⏭ 快进
              </button>
            ) : (
              <button
                type="button"
                className="dcli-icon-btn"
                onClick={() => closeAnimated()}
              >
                收起 ✕
              </button>
            )}
          </div>
        </div>

        {/* 遥测子栏 */}
        <div className="dcli-subbar">
          <div className="dcli-subbar-group">
            <span>
              ENGINE <b>DIJKSTRA-64 · 4C-SOLVER</b>
            </span>
            <span>
              POLICY{' '}
              <b className={!autoConfirm ? 'warn' : ''}>
                {autoConfirm ? 'AUTO-MATCH' : 'MANUAL-REVIEW'} / {dispatchMode === 'confirm_b' ? 'MODE-2(D岗)' : 'MODE-1(自动飞)'}
              </b>
            </span>
          </div>
          <div className="dcli-subbar-group">
            <span>
              FLEET <b>{idleDroneCount} IDLE / {flyingDroneCount} AIR</b>
            </span>
            <span>
              LINK <b>127.0.0.1:5180</b>
            </span>
          </div>
        </div>

        {/* 场景三：检测到超载待拆单时自动浮现批次数快捷引导栏 */}
        {activeSplitCtx && (
          <div className="dcli-split-banner">
            <div className="dcli-split-info">
              <span>⚡ 超载拆合指定批次</span>
              <b>{activeSplitCtx.orderId}</b>
              <span>
                {activeSplitCtx.fromName} → {activeSplitCtx.toName} · {activeSplitCtx.weightKg}kg（单机上限 {activeSplitCtx.maxCapKg}kg · 最少 {activeSplitCtx.minBatches} 批）
              </span>
            </div>
            <div className="dcli-batch-picks">
              <span className="dcli-batch-label">快速指定：</span>
              {[2, 3, 4, 5, 6].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`dcli-batch-btn${currentBatchInInput === n ? ' on' : ''}`}
                  disabled={busy || n < activeSplitCtx.minBatches}
                  title={n < activeSplitCtx.minBatches ? `载重 ${activeSplitCtx.weightKg}kg 至少需拆为 ${activeSplitCtx.minBatches} 批` : `将指令修改为拆 ${n} 批`}
                  onClick={() => applySplitBatchPill(n)}
                >
                  拆 {n} 批
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 日志输出区 */}
        <div className="dcli-body" ref={bodyRef}>
          <div className="dcli-banner">
            <span>
              <strong>PENGCHENGBA AERIAL TWIN KERNEL</strong> · 31.472°N 106.010°E · 9-VERTEX AIRSPACE · 4.2× LOGICAL SCALE
            </span>
            <span>ESC {busy ? '快进' : '收起'}</span>
          </div>

          {lines.map((line) => (
            <div key={line.id} className={`dcli-line${line.tone ? ` tone-${line.tone}` : ''}`}>
              <span className="dcli-ts">[{line.ts}]</span>
              <span className={`dcli-tag ${line.kind}`}>{line.tag}</span>
              <span className="dcli-msg">
                {line.isCmd ? (
                  <>
                    <span className="dcli-prompt">yunyi@twin:~$</span>
                    {renderHighlightedCommand(line.text)}
                  </>
                ) : (
                  line.text
                )}
              </span>
            </div>
          ))}

          {typingCmd !== null && (
            <div className="dcli-line">
              <span className="dcli-ts">[{fmtNowMs()}]</span>
              <span className="dcli-tag cmd">CMD</span>
              <span className="dcli-msg">
                <span className="dcli-prompt">yunyi@twin:~$</span>
                {renderHighlightedCommand(typingCmd)}
                <span className="dcli-cursor" aria-hidden="true" />
              </span>
            </div>
          )}
        </div>

        {/* 自动收起倒计时激光条 */}
        {drainMs !== null && (
          <div className="dcli-autoclose-bar" aria-hidden="true">
            <i style={{ '--dcli-drain-ms': `${drainMs}ms` } as React.CSSProperties} />
          </div>
        )}

        {/* 交互命令行输入区（仅交互模式展示） */}
        {modeKind === 'interactive' && (
          <div className="dcli-input-deck">
            <div className="dcli-input-row">
              <span className="dcli-input-prompt">yunyi@twin:~$</span>
              <input
                ref={inputRef}
                type="text"
                className="dcli-input-field"
                value={input}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder={
                  readyCloseOnEnter
                    ? '五项校验已全部通过 · 直接按回车（Enter）即可关闭终端'
                    : '输入指令，如 match / override / merge check / mode manual b / split Oxxx 3'
                }
                onChange={(e) => {
                  setInput(e.target.value);
                  if (soundOnRef.current) audioRef.current?.tick();
                }}
                onKeyDown={handleInputKeyDown}
              />
              <button
                type="button"
                className="dcli-exec-btn"
                disabled={busy || !input.trim()}
                onClick={() => void executeCommand(input)}
              >
                ⏎ 执行
              </button>
            </div>

            <div className="dcli-quick-bar">

              <button
                type="button"
                className="dcli-quick-chip"
                disabled={busy}
                onClick={() => void executeCommand('yunyi policy --confirm manual --mode d', { animatedType: true })}
              >
                <em>模式</em> 手动审单 + 派给D岗
              </button>
              <button
                type="button"
                className="dcli-quick-chip"
                disabled={busy}
                onClick={() => void executeCommand('yunyi policy --confirm auto --mode auto', { animatedType: true })}
              >
                <em>模式</em> 自动撮合 + 自动飞行
              </button>
              <button
                type="button"
                className="dcli-quick-chip"
                disabled={busy}
                onClick={() => void executeCommand('yunyi policy --confirm manual --mode auto', { animatedType: true })}
              >
                <em>模式</em> 手动审单 + 自动飞行
              </button>
              <button
                type="button"
                className="dcli-quick-chip"
                disabled={busy}
                onClick={() => void executeCommand('yunyi policy --confirm auto --mode d', { animatedType: true })}
              >
                <em>模式</em> 自动撮合 + 派给D岗
              </button>
              {firstOverweight && (
                <button
                  type="button"
                  className="dcli-quick-chip tone-warn"
                  disabled={busy}
                  onClick={() => {
                    const b = Math.max(2, Number(firstOverweight.suggestedBatches || 3));
                    const cmd = `yunyi split --order ${firstOverweight.id} --batches ${b} --constraints 4`;
                    setInput(cmd);
                    focusBatchToken(cmd);
                  }}
                >
                  <em>拆单</em> 填入超载单 {firstOverweight.id}
                </button>
              )}
              {firstPendingId && (
                <>
                  <button
                    type="button"
                    className="dcli-quick-chip tone-purple"
                    disabled={busy}
                    onClick={() =>
                      void executeCommand(`yunyi match --order ${firstPendingId} --algo dijkstra-64 --gates 5`, {
                        animatedType: true,
                      })
                    }
                  >
                    <em>撮合</em> 五约束 {firstPendingId}
                  </button>
                  <button
                    type="button"
                    className="dcli-quick-chip tone-warn"
                    disabled={busy}
                    onClick={() =>
                      void executeCommand(`yunyi dispatch override --order ${firstPendingId} --bypass gate5-margin --audit`, {
                        animatedType: true,
                      })
                    }
                  >
                    <em>特批</em> 经营特批 {firstPendingId}
                  </button>
                </>
              )}
              <button
                type="button"
                className="dcli-quick-chip"
                disabled={busy}
                onClick={() =>
                  void executeCommand('yunyi fleet import --source a-ledger --bind-pilot --uom-check', {
                    animatedType: true,
                  })
                }
              >
                <em>建池</em> 导入A岗设备建档与绑定
              </button>
              <button
                type="button"
                className="dcli-quick-chip tone-purple"
                disabled={busy}
                onClick={() =>
                  void executeCommand('yunyi fleet rules --gates 5 --age-threshold 180 --color-tier 5', {
                    animatedType: true,
                  })
                }
              >
                <em>底座</em> 规则底座
              </button>
              <button className="dcli-quick-chip" disabled={busy} onClick={()=>void executeCommand('yunyi merge check')}>0 · 拼载并校验</button>
            </div>
          </div>
        )}
      </div>
        </div>
      )}
    </>,
    document.body
  );
});
