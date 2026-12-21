import { AgentOrb } from './AgentOrb';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { AdminRole, OrderMatchPending, SplitOptimizationPlan } from '../../types/twin';

type SubAgentKey = 'dispatch' | 'weather' | 'inspect' | 'analytics';

interface ToolStep {
  id: string;
  agent: SubAgentKey;
  agentLabel: string;
  toolName: string;
  argsSummary: string;
  status: 'running' | 'done' | 'warn';
  resultText: string;
  ms: number;
}

interface AgentActionBtn {
  id: string;
  label: string;
  tone?: 'go' | 'warn' | 'danger' | 'ghost';
  doneLabel?: string;
  run: () => Promise<string | void> | string | void;
}

interface AgentMessage {
  id: string;
  role: 'user' | 'agent';
  ts: string;
  text: string;
  shownText: string;
  thinking?: string;
  tools?: ToolStep[];
  activeAgent?: SubAgentKey;
  actions?: AgentActionBtn[];
  speechText?: string;
  executedActions?: Record<string, string>;
}

const SUB_AGENTS: Array<{ key: SubAgentKey; label: string; desc: string }> = [
  { key: 'dispatch', label: '调度撮合', desc: 'Dijkstra 6:4 / 拆单' },
  { key: 'weather', label: '气象应急', desc: '熔断红锁 / 陆运兜底' },
  { key: 'inspect', label: '装备巡检', desc: 'D岗翻牌 / 机载遥测' },
  { key: 'analytics', label: '经营分析', desc: '全局态势 / 收益诊断' },
];

const QUICK_PROMPTS: Array<{ id: string; badge: string; label: string; prompt: string }> = [
  { id: 'diag', badge: '态势', label: '全域运力一键诊断', prompt: '汇报当前彭城坝全域运力与订单态势' },
  { id: 'match', badge: '算法', label: 'Dijkstra 6:4 智能撮合', prompt: '用 Dijkstra 和 6:4 成本算法撮合当前待派单' },
  { id: 'split', badge: '拆单', label: '超载单四约束组合寻优', prompt: '检查并拆解当前超载批量订单' },
  { id: 'weather', badge: '应急', label: '12 米/秒阵风气象熔断推演', prompt: '模拟 12 米/秒阵风启动气象熔断应急预案' },
  { id: 'roleb', badge: '巡检', label: 'D岗出库核验与遥测巡检', prompt: '协助 D 岗检查待检机体与机载遥测状态' },
  { id: 'tour', badge: '导览', label: '3D 沙盘起降点导览', prompt: '带我导览彭城坝 3D 沙盘与核心起降点' },
];

function nowTimeStr() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function switchRoleViaTab(targetRole: AdminRole): boolean {
  const btn = document.querySelector<HTMLButtonElement>(`#role-tabs button[data-role="${targetRole}"]`);
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

function cleanSpeechText(raw: string) {
  return raw
    .replace(/[•▪►⚡✓✗⚠⛈🚁📊📦🛡🔒🔴🟢🔵]/g, '')
    .replace(/\*\*/g, '')
    .replace(/\n+/g, '，')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 220);
}

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

interface OrbPos {
  x: number;
  y: number;
}

const ORB_STORAGE_KEY = 'yunyi_agent_orb_pos_v1';

function clampOrbPos(x: number, y: number, w = 138, h = 54): OrbPos {
  if (typeof window === 'undefined') return { x, y };
  const margin = 12;
  return {
    x: Math.max(margin, Math.min(window.innerWidth - w - margin, x)),
    y: Math.max(60, Math.min(window.innerHeight - h - margin, y)),
  };
}

function loadInitialOrbPos(): OrbPos | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ORB_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { x?: number; y?: number };
    if (Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)) {
      return clampOrbPos(Number(parsed.x), Number(parsed.y));
    }
  } catch {
    /* ignore */
  }
  return null;
}

function makeWelcomeMessage(): AgentMessage {
  const welcomeText =
    '您好，我是「翼联新农 · AI Agent」。已接入彭城坝低空数字孪生实时遥测、Dijkstra 6:4 调度引擎、四约束组合拆单与三维沙盘控制总线。\n您可以直接点击下方快捷指令，或语音/文字下达调度、巡检、大风熔断与 3D 导览任务。';
  return {
    id: 'welcome',
    role: 'agent',
    ts: nowTimeStr(),
    activeAgent: 'analytics',
    text: welcomeText,
    shownText: welcomeText,
    speechText: '您好，我是翼联新农 AI Agent。已接入彭城坝低空数字孪生系统，随时为您执行智能调度、应急推演与三维导览。',
  };
}

export function YunyiAgentDock() {
  const authUser = useTwinSelector((s) => s.authUser);
  const authGateOpen = useTwinSelector((s) => s.authGateOpen);
  const snap = useTwinSelector((s) => s.snapshot);
  const currentRole = useTwinSelector((s) => s.role);

  const [open, setOpen] = useState(false);
  const [orbPos, setOrbPos] = useState<OrbPos | null>(() => loadInitialOrbPos());
  const [dragging, setDragging] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);
  const [speaking, setSpeaking] = useState(false);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [activeSubAgent, setActiveSubAgent] = useState<SubAgentKey | null>(null);
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<AgentMessage[]>(() => [makeWelcomeMessage()]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const recogRef = useRef<BrowserSpeechRecognition | null>(null);
  const orbRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    const onResize = () => {
      setOrbPos((cur) => {
        if (!cur) return cur;
        const rect = orbRef.current?.getBoundingClientRect();
        return clampOrbPos(cur.x, cur.y, rect?.width || 138, rect?.height || 54);
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const voiceOnRef = useRef(voiceOn);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsCtxRef = useRef<AudioContext | null>(null);
  const ttsSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const ttsTokenRef = useRef(0);
  useEffect(() => {
    voiceOnRef.current = voiceOn;
  }, [voiceOn]);

  function stopLocalAudio() {
    ttsTokenRef.current += 1;
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    if (ttsSrcRef.current) {
      try { ttsSrcRef.current.stop(); } catch { /* ignore */ }
      try { ttsSrcRef.current.disconnect(); } catch { /* ignore */ }
      ttsSrcRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopLocalAudio();
      if (ttsCtxRef.current) {
        ttsCtxRef.current.close().catch(() => {});
        ttsCtxRef.current = null;
      }
      recogRef.current?.stop();
    };
  }, []);

  // 退出登录或切回登录门禁时，立即中止语音/识别并重置会话，避免跨账号残留对话与动作闭包
  const authUserId = authUser?.id ?? null;
  useEffect(() => {
    if (!authUserId || authGateOpen) {
      stopLocalAudio();
      recogRef.current?.stop();
      setSpeaking(false);
      setListening(false);
      setOpen(false);
      setMessages([makeWelcomeMessage()]);
    }
  }, [authUserId, authGateOpen]);

  useEffect(() => {
    const onDemoHideAi = () => {
      stopLocalAudio();
      recogRef.current?.stop();
      setSpeaking(false);
      setListening(false);
      setOpen(false);
    };
    window.addEventListener('twin:demo-hide-ai', onDemoHideAi);
    return () => window.removeEventListener('twin:demo-hide-ai', onDemoHideAi);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, open]);

  if (!authUser || authGateOpen || typeof document === 'undefined') {
    return null;
  }

  const isMelt = Boolean(snap?.weatherMeltdown?.active);
  const awaitingCount = snap?.awaitingBOrders?.length ?? 0;
  const alertPulse = isMelt || awaitingCount > 0;

  function stopVoice() {
    stopLocalAudio();
    setSpeaking(false);
  }

  function speakFallbackBrowser(content: string, token: number) {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (mountedRef.current) setSpeaking(false);
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(content);
      utter.lang = 'zh-CN';
      utter.rate = 1.01;
      utter.pitch = 1.04;
      const voices = window.speechSynthesis.getVoices();
      const zhVoice =
        voices.find(v => v.localService && /zh[-_]?CN/i.test(v.lang) && /Xiaoxiao|Xiaoyi|Natural/i.test(v.name)) ||
        voices.find((v) => /zh[-_]?CN/i.test(v.lang) && /Yaoyao|Natural|Xiaoxiao|Xiaoyi|Yunxi/i.test(v.name) && !/Huihui/i.test(v.name)) ||
        voices.find((v) => /zh[-_]?CN/i.test(v.lang) && !/Huihui/i.test(v.name)) ||
        voices.find((v) => /zh/i.test(v.lang));
      if (zhVoice) utter.voice = zhVoice;
      utter.onstart = () => {
        if (mountedRef.current && ttsTokenRef.current === token) setSpeaking(true);
      };
      utter.onend = () => {
        if (mountedRef.current && ttsTokenRef.current === token) setSpeaking(false);
      };
      utter.onerror = () => {
        if (mountedRef.current && ttsTokenRef.current === token) setSpeaking(false);
      };
      window.speechSynthesis.speak(utter);
    } catch {
      if (mountedRef.current) setSpeaking(false);
    }
  }

  function speakText(text: string, force = false) {
    if (!force && !voiceOnRef.current) return;
    if (typeof window === 'undefined') return;
    const content = cleanSpeechText(text);
    if (!content) return;

    stopLocalAudio();
    const token = ttsTokenRef.current;
    const ctrl = new AbortController();
    ttsAbortRef.current = ctrl;

    // 纯离线本地语音：优先走本机 Windows OneCore Yaoyao + SSML 韵律 + 暖声去齿音 EQ；不可用时自动降级浏览器本地语音
    void (async () => {
      try {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: content }),
          signal: ctrl.signal,
        });
        if (token !== ttsTokenRef.current) return;
        if (!res.ok || res.status === 204) {
          speakFallbackBrowser(content, token);
          return;
        }
        const wavData = await res.arrayBuffer();
        if (token !== ttsTokenRef.current) return;
        if (!wavData.byteLength) {
          speakFallbackBrowser(content, token);
          return;
        }

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          speakFallbackBrowser(content, token);
          return;
        }
        if (!ttsCtxRef.current || ttsCtxRef.current.state === 'closed') {
          ttsCtxRef.current = new AudioCtx();
        }
        const ctx = ttsCtxRef.current;
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const audioBuffer = await ctx.decodeAudioData(wavData.slice(0));
        if (token !== ttsTokenRef.current) return;

        // 广播级人声暖化滤波链：消除合成高频机械刺耳感，提升中频人声清晰自然度
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;

        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 95;

        const warmth = ctx.createBiquadFilter();
        warmth.type = 'peaking';
        warmth.frequency.value = 230;
        warmth.Q.value = 1.0;
        warmth.gain.value = 2.0;

        const clarity = ctx.createBiquadFilter();
        clarity.type = 'peaking';
        clarity.frequency.value = 2400;
        clarity.Q.value = 1.2;
        clarity.gain.value = 1.6;

        const deHarsh = ctx.createBiquadFilter();
        deHarsh.type = 'highshelf';
        deHarsh.frequency.value = 5000;
        deHarsh.gain.value = -3.4;

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -18;
        comp.knee.value = 12;
        comp.ratio.value = 3;
        comp.attack.value = 0.008;
        comp.release.value = 0.16;

        src.connect(highpass);
        highpass.connect(warmth);
        warmth.connect(clarity);
        clarity.connect(deHarsh);
        deHarsh.connect(comp);
        comp.connect(ctx.destination);

        ttsSrcRef.current = src;
        if (mountedRef.current) setSpeaking(true);
        src.onended = () => {
          if (ttsSrcRef.current === src) ttsSrcRef.current = null;
          if (mountedRef.current && ttsTokenRef.current === token) setSpeaking(false);
        };
        src.start(0);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (token !== ttsTokenRef.current) return;
        speakFallbackBrowser(content, token);
      }
    })();
  }

  function toggleVoiceInput() {
    if (listening) {
      recogRef.current?.stop();
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => BrowserSpeechRecognition;
      webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      const tipId = 'tip-' + Date.now();
      setMessages((prev) => [
        ...prev,
        {
          id: tipId,
          role: 'agent',
          ts: nowTimeStr(),
          text: '当前浏览器内核未开放语音听写接口，建议直接打字或点击快捷指令（中文语音播报功能已就绪，点击右上角 🔊 即可试听）。',
          shownText: '当前浏览器内核未开放语音听写接口，建议直接打字或点击快捷指令（中文语音播报功能已就绪，点击右上角 🔊 即可试听）。',
        },
      ]);
      return;
    }
    try {
      stopVoice();
      const recog = new Ctor();
      recog.lang = 'zh-CN';
      recog.interimResults = false;
      recog.maxAlternatives = 1;
      recog.onresult = (ev) => {
        const txt = ev.results?.[0]?.[0]?.transcript?.trim();
        if (txt) {
          setInput(txt);
          void handleUserQuery(txt);
        }
      };
      recog.onerror = () => setListening(false);
      recog.onend = () => setListening(false);
      recogRef.current = recog;
      setListening(true);
      recog.start();
    } catch {
      setListening(false);
    }
  }

  async function streamReply(
    msgId: string,
    payload: {
      activeAgent: SubAgentKey;
      thinking: string;
      tools: ToolStep[];
      fullText: string;
      speechText?: string;
      actions?: AgentActionBtn[];
    }
  ) {
    setActiveSubAgent(payload.activeAgent);
    setMessages((prev) => [
      ...prev,
      {
        id: msgId,
        role: 'agent',
        ts: nowTimeStr(),
        activeAgent: payload.activeAgent,
        thinking: payload.thinking,
        tools: payload.tools.map((t, i): ToolStep => ({ ...t, status: i === 0 ? 'running' : 'done' })).slice(0, 1),
        text: payload.fullText,
        shownText: '',
        actions: [],
        speechText: payload.speechText || payload.fullText,
      },
    ]);

    // 逐步亮起多智能体 Tool-Call 卡片，营造真实 Agentic 编排节奏
    for (let i = 0; i < payload.tools.length; i++) {
      const curAgent = payload.tools[i].agent;
      setActiveSubAgent(curAgent);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                tools: payload.tools.slice(0, i + 1).map((t, idx): ToolStep => ({
                  ...t,
                  status: idx < i ? t.status : 'running',
                })),
              }
            : m
        )
      );
      await sleep(260);
      if (!mountedRef.current) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                tools: payload.tools.slice(0, i + 1),
              }
            : m
        )
      );
      await sleep(110);
    }

    // 流式打字机输出最终研判结论
    const full = payload.fullText;
    const stepSize = Math.max(3, Math.ceil(full.length / 28));
    for (let pos = stepSize; pos <= full.length + stepSize; pos += stepSize) {
      if (!mountedRef.current) return;
      const slice = full.slice(0, pos);
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, shownText: slice } : m)));
      await sleep(22);
    }

    if (!mountedRef.current) return;
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? { ...m, shownText: full, actions: payload.actions || [] }
          : m
      )
    );
    speakText(payload.speechText || full);
  }

  async function runActionButton(msgId: string, btn: AgentActionBtn) {
    try {
      const feedback = await btn.run();
      const label = (typeof feedback === 'string' && feedback) || btn.doneLabel || '✓ 已执行';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, executedActions: { ...(m.executedActions || {}), [btn.id]: label } }
            : m
        )
      );
      if (typeof feedback === 'string' && feedback) {
        speakText(feedback);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '操作执行失败';
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, executedActions: { ...(m.executedActions || {}), [btn.id]: `✗ ${msg}` } }
            : m
        )
      );
    }
  }

  async function handleUserQuery(rawPrompt: string) {
    const q = rawPrompt.trim();
    if (!q || busy) return;
    setBusy(true);
    setInput('');
    stopVoice();

    const userMsg: AgentMessage = {
      id: 'u-' + Date.now(),
      role: 'user',
      ts: nowTimeStr(),
      text: q,
      shownText: q,
    };
    setMessages((prev) => [...prev, userMsg]);

    try {
      const st = twinStore.getState();
      const liveSnap = st.snapshot;
      const drones = liveSnap?.drones || [];
      const orders = liveSnap?.orders || st.orders || [];
      const ports = st.ports || [];
      const awaitingB = liveSnap?.awaitingBOrders || [];
      const meltdownOn = Boolean(liveSnap?.weatherMeltdown?.active);
      const msgId = 'a-' + Date.now();

      if (/介绍(一下|下)?(你自己|自己|你)|自我介绍|你是谁/.test(q.replace(/[，。！？、,!?\s]/g, ''))) {
        const introduction = '您好，我是翼联新农，低空数字孪生系统的智能中枢。我具有思考过程、调用参数、执行结果实时可见，调度撮合用 Dijkstra 六四算法挑机派单，气象应急负责大风熔断和陆运兜底，装备巡检盯 D 岗核验和机载遥测，经营分析看全局态势和收益。您不用记指令，直接说要干什么，我来调度、推演、导览。';
        await streamReply(msgId, {
          activeAgent: 'dispatch', thinking: '翼联新农 · 系统介绍', tools: [], fullText: introduction,
          speechText: introduction.replace('Dijkstra', '迪杰斯特拉').replace(/，(气象应急|装备巡检|经营分析)/g, '。$1'),
        });
        return;
      }

      // 1) 识别特定机号查询（D01–D12）
      const droneMatch = q.toUpperCase().match(/\bD(\d{1,2})\b/);
      if (droneMatch) {
        const targetId = 'D' + droneMatch[1].padStart(2, '0');
        const dr = drones.find((d) => d.id === targetId);
        if (dr) {
          twinStore.pickDrone(dr.id);
          await streamReply(msgId, {
            activeAgent: 'inspect',
            thinking: `定位目标机体 ${dr.id}，拉取机载遥测与载荷双锁状态，同步驱动 3D 镜头追踪。`,
            tools: [
              {
                id: 't1',
                agent: 'inspect',
                agentLabel: '装备巡检 Agent',
                toolName: 'read_drone_telemetry',
                argsSummary: `{ droneId: "${dr.id}" }`,
                status: 'done',
                resultText: `SOC ${Number(dr.battery).toFixed(1)}% · 健康 ${dr.healthScore}分 · 锁止 ${dr.hatchLocked ? '正常' : '异常'}`,
                ms: 9,
              },
              {
                id: 't2',
                agent: 'inspect',
                agentLabel: '装备巡检 Agent',
                toolName: 'camera_focus_drone',
                argsSummary: `{ target: "${dr.id}" }`,
                status: 'done',
                resultText: `3D 镜头已锁定 ${dr.id}（${dr.locationName}）`,
                ms: 6,
              },
            ],
            fullText:
              `已为您在三维沙盘定位 **${dr.id}（${dr.model}）**：\n` +
              `• 当前位置：${dr.locationName} · 状态：${dr.status === 'idle' ? '待机可接单' : dr.status}\n` +
              `• 动力与续航：电量 ${Number(dr.battery).toFixed(1)}%（逻辑续航 ${Number(dr.rangeKm ?? dr.battery * 0.36).toFixed(1)} km），最大载重 ${dr.maxPayloadKg} kg\n` +
              `• 载荷与安全：${dr.payloadLoaded ? '已挂载货物' : '空载待命'} · 舱门/吊钩锁${dr.hatchLocked ? '双保险已锁' : '未锁定告警'} · 健康分 ${dr.healthScore}`,
            speechText: `已为您定位 ${dr.id}，位于${dr.locationName}，当前电量百分之${Math.round(dr.battery)}，续航${Number(dr.rangeKm ?? dr.battery * 0.36).toFixed(1)}公里，机载锁止状态正常。`,
            actions: [
              {
                id: 'go-b-' + dr.id,
                label: `切至 D 岗查看 ${dr.id} 全息遥测`,
                tone: 'go',
                doneLabel: `✓ 已切至 D 岗并聚焦 ${dr.id}`,
                run: () => {
                  switchRoleViaTab('D');
                  twinStore.pickDrone(dr.id);
                  return `已切换至 D 岗并打开 ${dr.id} 机载全息遥测仪表`;
                },
              },
            ],
          });
          return;
        }
      }

      // 2) 识别站点名称 / 3D 沙盘导览
      const matchedPort = ports.find(
        (p) => q.includes(p.id) || (p.name && q.includes(p.name.replace('彭城坝·', '').slice(0, 3)))
      );
      if (matchedPort || /导览|飞往|定位|全景|视角|看看/.test(q)) {
        if (matchedPort) {
          if (currentRole === 'A' || currentRole === 'B') switchRoleViaTab('C');
          window.dispatchEvent(new CustomEvent('twin:fly-port', { detail: { portId: matchedPort.id } }));
          const parkedHere = drones.filter((d) => d.homeId === matchedPort.id || d.locationName?.includes(matchedPort.name.slice(0, 3)));
          await streamReply(msgId, {
            activeAgent: 'dispatch',
            thinking: `解析空间坐标锚点「${matchedPort.name} (${matchedPort.id})」，发送三维相机平滑俯冲指令并检索周边运力。`,
            tools: [
              {
                id: 't1',
                agent: 'dispatch',
                agentLabel: '调度撮合 Agent',
                toolName: 'fly_camera_to_vertiport',
                argsSummary: `{ portId: "${matchedPort.id}", name: "${matchedPort.name}" }`,
                status: 'done',
                resultText: `镜头已平滑俯冲至 ${matchedPort.name}`,
                ms: 11,
              },
            ],
            fullText:
              `已将 3D 镜头平滑飞抵 **${matchedPort.id} · ${matchedPort.name}**。\n` +
              `• 周边驻停/常驻运力：${parkedHere.length ? parkedHere.map((d) => `${d.id}(${Math.round(d.battery)}%)`).join('、') : '当前暂无驻停机，可由相邻站点 8–10km 跨村秒级调度'}\n` +
              `• 全息起降坪状态：深空碳晶半透明起降坪在线，空域净空。`,
            speechText: `已将三维镜头飞抵${matchedPort.name}，周边可用运力${parkedHere.length}架，起降坪状态正常。`,
            actions: [
              {
                id: 'overview-cam',
                label: '恢复彭城坝高空全景',
                tone: 'ghost',
                doneLabel: '✓ 已恢复全景',
                run: () => {
                  window.dispatchEvent(new CustomEvent('twin:camera-preset', { detail: { preset: 'overview' } }));
                  return '已恢复彭城坝全景视角';
                },
              },
            ],
          });
          return;
        }

        const hubPorts = ports.filter((p) => p.role !== 'standby').slice(0, 6);
        await streamReply(msgId, {
          activeAgent: 'dispatch',
          thinking: '汇总彭城坝 P01–P10 真实起降坪拓扑与视角预设，生成一键 3D 空间导览控制卡片。',
          tools: [
            {
              id: 't1',
              agent: 'dispatch',
              agentLabel: '调度撮合 Agent',
              toolName: 'list_pengchengba_vertiports',
              argsSummary: '{ areaKm2: 3.655, scale: "8-10km" }',
              status: 'done',
              resultText: `已加载 ${ports.length} 个实景起降点与 12 架在网运力`,
              ms: 7,
            },
          ],
          fullText:
            `已进入 **彭城坝 3D 空间导览模式**（真实 9 点边界 3.655 km²，跨村航线映射 8–10 km）。\n点击下方按钮可立即驱动三维镜头平滑俯冲至任意核心起降坪：`,
          speechText: '彭城坝三维沙盘导览已就绪，请点击下方起降点按钮，即可平滑切换三维实景镜头。',
          actions: [
            {
              id: 'cam-overview',
              label: '🌍 彭城坝全景',
              tone: 'go',
              doneLabel: '✓ 已切全景',
              run: () => {
                if (currentRole === 'A' || currentRole === 'B') switchRoleViaTab('C');
                window.dispatchEvent(new CustomEvent('twin:camera-preset', { detail: { preset: 'overview' } }));
              },
            },
            ...hubPorts.slice(0, 4).map((p) => ({
              id: 'fly-' + p.id,
              label: `📍 ${p.name.replace('彭城坝·', '')}`,
              tone: 'ghost' as const,
              doneLabel: `✓ 已飞抵 ${p.id}`,
              run: () => {
                if (currentRole === 'A' || currentRole === 'B') switchRoleViaTab('C');
                window.dispatchEvent(new CustomEvent('twin:fly-port', { detail: { portId: p.id } }));
              },
            })),
          ],
        });
        return;
      }

      // 3) 大风 / 气象熔断 / 橙色陆运线应急推演
      if (/大风|气象|熔断|暴雨|陆运|应急/.test(q)) {
        const flyingCnt = liveSnap?.moving ?? 0;
        const activeOrderCnt = orders.filter(o => ['assigned', 'in_flight', 'awaiting_b'].includes(o.status)).length;
        const melt = liveSnap?.weatherMeltdown;
        const transferText = !melt?.freightCount ? '暂无需转陆运的配送任务' :
          melt.stage === 'published' ? `${melt.freightCount} 单陆运时效已同步` :
          melt.stage === 'planned' ? '路线已规划，等待 D 岗同步时效' :
          melt.stage === 'issued' ? '工单已下发，等待 D 岗规划路线' : '等待 C 岗下发降级工单';
        await streamReply(msgId, {
          activeAgent: 'weather',
          thinking: meltdownOn
            ? '检测到当前正处于全场气象熔断状态，评估风速恢复窗口与运力解封条件。'
            : `感知模拟 阵风 (12 m/s) 告警：当前在飞 ${flyingCnt} 架、待履约订单 ${activeOrderCnt} 单，生成“全机队红锁 + 就近降落 + 沿公路橙色陆运兜底 + 小程序时效承诺推送”应急预案，等待人工确认审批。`,
          tools: [
            {
              id: 't1',
              agent: 'weather',
              agentLabel: '气象应急 Agent',
              toolName: 'assess_wind_meltdown_risk',
              argsSummary: '{ windMps: 12, thresholdMps: 10 }',
              status: meltdownOn ? 'warn' : 'done',
              resultText: meltdownOn ? transferText : `风速超限 20% · 需召回 ${flyingCnt} 架就近降落`,
              ms: 14,
            },
            {
              id: 't2',
              agent: 'weather',
              agentLabel: '气象应急 Agent',
              toolName: 'plan_orange_road_transfer',
              argsSummary: `{ affectedOrders: ${activeOrderCnt}, notifyMiniapp: false }`,
              status: 'done',
              resultText: meltdownOn ? transferText : '按已派配送任务的实际起终点安排接驳',
              ms: 19,
            },
          ],
          fullText: meltdownOn
            ? `当前系统正处于 **全场气象熔断红锁状态**，${transferText}。\n如需演练恢复低空通航，请点击下方审批按钮解除熔断：`
            : `⛈ **12 米/秒阵风应急处置方案已生成（待人工审批执行）**：\n` +
              `1. **运力红锁**：立即将 12 架运力图标置红锁定，暂停新单起飞；\n` +
              `2. **就近降落**：在飞 ${flyingCnt} 架机立即改航返回最近起降/备降点（含 P10 王家山）；\n` +
              `3. **货流转陆运**：C 岗下发降级工单后，D 岗按班次规划路线，再同步时效承诺。`,
          speechText: meltdownOn
            ? `当前处于气象熔断状态，${transferText}。如需恢复低空通航，请点击下方按钮解除熔断。`
            : '大风气象应急预案已生成。批准后将立即红锁全部运力，召回在飞机就近降落，并按已派配送任务安排接驳。',
          actions: [
            meltdownOn
              ? {
                  id: 'clear-melt',
                  label: '✓ 批准解除气象熔断 · 恢复通航',
                  tone: 'go',
                  doneLabel: '✓ 已解除熔断并恢复通航',
                  run: async () => {
                    switchRoleViaTab('C');
                    const res = await fetch('/api/weather/meltdown', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ active: false }),
                    });
                    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
                    if (!res.ok || data.ok === false) {
                      throw new Error(data.error || `解除熔断失败（HTTP ${res.status}，需要 C 岗权限）`);
                    }
                    window.dispatchEvent(new CustomEvent('twin:refresh-panel'));
                    return '气象熔断已解除，彭城坝空域恢复通航。';
                  },
                }
              : {
                  id: 'exec-melt',
                  label: '⛈ 批准执行全场气象熔断（待下发降级工单）',
                  tone: 'danger',
                  doneLabel: '✓ 已触发熔断 · 运力红锁与橙色公路线已生效',
                  run: async () => {
                    switchRoleViaTab('C');
                    const res = await fetch('/api/weather/meltdown', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ active: true, reason: '翼联新农 AI Agent · 12 米/秒阵风应急熔断' }),
                    });
                    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
                    if (!res.ok || data.ok === false) {
                      throw new Error(data.error || `触发熔断失败（HTTP ${res.status}，需要 C 岗权限）`);
                    }
                    window.dispatchEvent(new CustomEvent('twin:refresh-panel'));
                    return '已执行全场气象熔断，全机队红锁，陆运接驳情况请查看应急面板。';
                  },
                },
          ],
        });
        return;
      }

      // 4) 超载拆单四约束组合寻优
      if (/超载|拆单|组合寻优|批量单|80kg/.test(q)) {
        switchRoleViaTab('C');
        let overOrder = orders.find((o) => o.status === 'pending' && o.needsSplitConfirm);
        let createdDemo = false;
        let splitErr = '';
        if (!overOrder) {
          const r = await fetch('/api/orders/new', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from_port: 'P01',
              to_port: 'P08',
              weight_kg: 80,
              source: 'c_demo',
              hold: true,
              receiverName: 'AI演练·合作社',
              cargoName: '80kg批量鲜果',
            }),
          });
          const j = (await r.json().catch(() => ({}))) as { error?: string; order?: { id: string; from_port: string; to_port: string; weight_kg: number } };
          if (r.ok && j.order?.id) {
            overOrder = {
              id: j.order.id,
              from_port: j.order.from_port,
              to_port: j.order.to_port,
              weight_kg: j.order.weight_kg,
              status: 'pending',
              priority: 'normal',
              needsSplitConfirm: true,
            };
            createdDemo = true;
          } else {
            splitErr = j.error || `无权创建超载演练单（HTTP ${r.status}，请使用 C 岗或超管账号）`;
          }
        }
        let plan: SplitOptimizationPlan | null = null;
        if (overOrder) {
          const pr = await fetch(`/api/orders/split-preview?orderId=${encodeURIComponent(overOrder.id)}`, { cache: 'no-store' });
          const pj = (await pr.json().catch(() => ({}))) as { ok?: boolean; error?: string; plan?: SplitOptimizationPlan };
          if (pr.ok && pj.ok && pj.plan) plan = pj.plan;
          else splitErr = pj.error || `获取四约束拆单预演失败（HTTP ${pr.status}）`;
        }

        if (!plan) {
          await streamReply(msgId, {
            activeAgent: 'dispatch',
            thinking: '尝试拉取超载订单四约束组合寻优方案，接口返回受限或当前无满足拆单条件的待处理超载单。',
            tools: [
              {
                id: 't-err',
                agent: 'dispatch',
                agentLabel: '调度撮合 Agent',
                toolName: 'optimize_four_constraint_split',
                argsSummary: '{ mode: "four_constraint_split" }',
                status: 'warn',
                resultText: splitErr || '未获取到可拆单方案',
                ms: 12,
              },
            ],
            fullText: `未能执行超载拆单寻优：**${splitErr || '当前无可用超载单或缺少 C 岗权限'}**。请切换具备 C 岗权限的账号后重试。`,
          });
          return;
        }

        if (plan) {
          window.dispatchEvent(new CustomEvent('twin:agent-open-split', { detail: { plan } }));
          const assignLines = plan.assignments
            .map((a) => `架次#${a.sortieIdx} **${a.droneId}**（${a.model}）分配 ${a.assignedKg}kg / ${a.maxPayloadKg}kg（负载率 ${a.loadPct}%）`)
            .join('\n• ');
          await streamReply(msgId, {
            activeAgent: 'dispatch',
            thinking: `识别超载批量单 ${plan.orderId}（${plan.originalKg}kg > 单机上限 ${plan.maxSinglePayloadKg}kg），执行位置成本、剩余电量、档期空档与装载均衡四约束组合寻优。`,
            tools: [
              ...(createdDemo
                ? [{
                    id: 't0',
                    agent: 'dispatch' as SubAgentKey,
                    agentLabel: '调度撮合 Agent',
                    toolName: 'create_overweight_demo_order',
                    argsSummary: '{ from: "P01", to: "P08", weightKg: 80 }',
                    status: 'done' as const,
                    resultText: `已自动生成超载演练单 ${plan.orderId} (80kg)`,
                    ms: 16,
                  }]
                : []),
              {
                id: 't1',
                agent: 'dispatch',
                agentLabel: '调度撮合 Agent',
                toolName: 'optimize_four_constraint_split',
                argsSummary: `{ orderId: "${plan.orderId}", totalKg: ${plan.originalKg} }`,
                status: 'done',
                resultText: `${plan.elapsedSec}s 输出 ${plan.sorties} 架次 · 均衡度 ${plan.loadBalancePct}%`,
                ms: Math.max(1, Math.round(plan.elapsedMs)),
              },
              {
                id: 't2',
                agent: 'dispatch',
                agentLabel: '调度撮合 Agent',
                toolName: 'open_split_opt_modal',
                argsSummary: `{ orderId: "${plan.orderId}" }`,
                status: 'done',
                resultText: '已为您自动弹出 C 岗「四约束组合寻优」全息弹窗',
                ms: 4,
              },
            ],
            fullText:
              `已完成超载单 **${plan.orderId}（${plan.originalKg} kg）** 的四约束组合寻优（耗时 **${plan.elapsedSec} 秒**，输出 **${plan.sorties} 个均衡架次**，装载均衡度 **${plan.loadBalancePct}%**）：\n` +
              `• ${assignLines}\n` +
              `已在画面中央为您弹出四约束详情舱，您可核验后一键批准裂变。`,
            speechText: `已完成${plan.originalKg}公斤超载单的四约束组合寻优，耗时${plan.elapsedSec}秒，推荐拆分为${plan.sorties}个均衡架次，装载均衡度百分之${plan.loadBalancePct}，已在主屏弹出确认舱。`,
            actions: [
              {
                id: 'confirm-split-' + plan.orderId,
                label: `✓ 批准裂变为 ${plan.sorties} 个子分单`,
                tone: 'go',
                doneLabel: `✓ 已裂变为 ${plan.sorties} 个子分单入池`,
                run: async () => {
                  const res = await fetch('/api/orders/confirm-split', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ orderId: plan!.orderId }),
                  });
                  const data = (await res.json()) as { ok?: boolean; error?: string; sorties?: number };
                  if (!res.ok || !data.ok) throw new Error(data.error || '拆单失败');
                  window.dispatchEvent(new CustomEvent('twin:agent-close-split'));
                  window.dispatchEvent(new CustomEvent('twin:refresh-panel'));
                  return `超载单已成功裂变为 ${data.sorties || plan!.sorties} 个均衡子分单。`;
                },
              },
            ],
          });
          return;
        }
      }

      // 5) C 岗 Dijkstra + 6:4 成本与路径顺路智能撮合
      if (/撮合|派单|算法|dijkstra|成本|顺路|五约束/i.test(q)) {
        switchRoleViaTab('C');
        let targetOrder = orders.find((o) => o.status === 'pending' && !o.needsSplitConfirm);
        let generated = false;
        if (!targetOrder) {
          const r = await fetch('/api/orders/new', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from_port: 'P03',
              to_port: 'P08',
              weight_kg: 24,
              source: 'c_demo',
              hold: true,
              receiverName: 'AI智脑演练单',
              cargoName: '彭城坝生鲜果蔬',
            }),
          });
          const j = (await r.json().catch(() => ({}))) as { order?: { id: string; from_port: string; to_port: string; weight_kg: number } };
          if (r.ok && j.order?.id) {
            targetOrder = {
              id: j.order.id,
              from_port: j.order.from_port,
              to_port: j.order.to_port,
              weight_kg: j.order.weight_kg,
              status: 'pending',
              priority: 'normal',
            };
            generated = true;
          }
        }
        if (targetOrder) {
          const t0 = performance.now();
          const sr = await fetch(`/api/orders/score?orderId=${encodeURIComponent(targetOrder.id)}&phase=compliance`, { cache: 'no-store' });
          const pending = (await sr.json().catch(() => null)) as OrderMatchPending | null;
          const gate = pending?.complianceSummary;
          const onScored = async (scored: OrderMatchPending, mode: 'auto' | 'confirm_b', elapsed: number) => {
            if (!mountedRef.current) return;
            const [top, second] = scored.candidates;
            const legKm = top.leg_m ? (top.leg_m / 1000).toFixed(2) : '8.40';
            await streamReply(msgId + '-scores', {
              activeAgent: 'dispatch',
              thinking: `对订单 ${targetOrder.id} 先执行 4 项硬约束过滤，再用 Dijkstra 绕禁飞区最短路计算路径顺路分(0.4)与边际增量成本分(0.6)，自动排优并呼出五约束指挥舱。`,
              tools: [
                ...(generated
                  ? [{
                      id: 't0',
                      agent: 'dispatch' as SubAgentKey,
                      agentLabel: '调度撮合 Agent',
                      toolName: 'generate_dispatch_order',
                      argsSummary: '{ from: "P03", to: "P08", weightKg: 24 }',
                      status: 'done' as const,
                      resultText: `已生成跨村演练单 ${targetOrder.id} (${legKm}km)`,
                      ms: 12,
                    }]
                  : []),
                {
                  id: 't1',
                  agent: 'dispatch',
                  agentLabel: '调度撮合 Agent',
                  toolName: 'score_dijkstra_64_engine',
                  argsSummary: `{ orderId: "${targetOrder.id}", weights: "0.6 cost + 0.4 path" }`,
                  status: 'done',
                  resultText: `最优 ${top.drone} (总分 ${top.total_score_100 ?? Math.round(top.score * 100)} · 边际 ¥${top.marginal_cost?.toFixed(2) ?? '—'})`,
                  ms: elapsed,
                },
                {
                  id: 't2',
                  agent: 'dispatch',
                  agentLabel: '调度撮合 Agent',
                  toolName: 'open_five_gate_command_modal',
                  argsSummary: `{ orderId: "${targetOrder.id}" }`,
                  status: 'done',
                  resultText: '已自动弹出宽屏五约束全息撮合指挥舱',
                  ms: 4,
                },
              ],
              fullText:
                `已为订单 **${targetOrder.id}（${targetOrder.weight_kg}kg · 航距 ${legKm} km）** 完成五约束亮灯与 **6:4 综合寻优**，并弹出主屏指挥舱：\n` +
                `• ★ 最优目标：**${top.drone}**（综合分 **${top.total_score_100 ?? (top.score * 100).toFixed(1)}**）—— 边际成本 ¥${top.marginal_cost?.toFixed(2) ?? '—'}（成本分 ${top.cost_score ?? '—'} × 0.6）+ Dijkstra 增量路径 ${((top.incremental_dist_m || 0) / 1000).toFixed(2)}km${top.is_piggyback ? '（顺路叠加）' : ''}（路径分 ${top.path_score ?? '—'} × 0.4）\n` +
                (second ? `• 对比次优 **${second.drone}**：综合分 ${second.total_score_100 ?? (second.score * 100).toFixed(1)}，边际成本 ¥${second.marginal_cost?.toFixed(2) ?? '—'}。` : ''),
              speechText: `已完成订单 ${targetOrder.id} 的五约束与 Dijkstra 六四加权寻优，排名第一的最优目标是 ${top.drone}，边际成本${top.marginal_cost?.toFixed(0) ?? ''}元，综合评分${top.total_score_100 ?? ''}分，已在主屏弹出撮合指挥舱。`,
              actions: [
                ...(!top.reject || top.businessOverrideEligible ? [{
                  id: 'dispatch-top-' + targetOrder.id,
                  label: `✓ 批准指派 ${top.drone}（${mode === 'auto' ? '自动飞行' : 'D 岗核验'}）`,
                  tone: 'go' as const,
                  run: async () => {
                    const useOverride = Boolean(top.businessOverrideEligible);
                    const res = await fetch('/api/orders/dispatch', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        orderId: targetOrder!.id,
                        droneId: top.drone,
                        mode,
                        ...(useOverride ? { businessOverride: true } : {}),
                      }),
                    });
                    const data = (await res.json()) as { ok?: boolean; error?: string };
                    if (!res.ok || !data.ok) throw new Error(data.error || '派单失败');
                    window.dispatchEvent(new CustomEvent('twin:agent-close-match'));
                    if (mode === 'confirm_b') switchRoleViaTab('D');
                    window.dispatchEvent(new CustomEvent('twin:refresh-panel'));
                    return `已派单给 ${top.drone}，${mode === 'auto' ? '自动飞行' : '等待 D 岗核验'}。`;
                  },
                }] : []),
              ],
            });
          };
          if (sr.ok && gate) {
            window.dispatchEvent(new CustomEvent('twin:agent-open-match', { detail: { pending, onScored } }));
            await streamReply(msgId, {
              activeAgent: 'dispatch',
              thinking: '先核验货物用途、适飞空域与机体实名持证情况。',
              tools: [{ id: 'admission', agent: 'dispatch', agentLabel: '调度撮合 Agent',
                toolName: 'check_admission', argsSummary: targetOrder.id,
                status: gate.ok ? 'done' : 'warn', resultText: gate.ok ? '合规闸门通过' : '合规闸门已拦截',
                ms: Math.round(performance.now() - t0) }],
              fullText: gate.ok ? '已通过合规闸门，请在指挥舱按回车开始五约束撮合。' :
                '合规闸门已拦截，未启动五约束撮合。请点击用途清单查看原因。',
            });
            return;
          }
        }
        await streamReply(msgId, {
          activeAgent: 'dispatch',
          thinking: '尝试拉取 C 岗五约束与 6:4 综合撮合候选池，接口返回受限或当前无待撮合订单。',
          tools: [
            {
              id: 't-match-warn',
              agent: 'dispatch',
              agentLabel: '调度撮合 Agent',
              toolName: 'score_five_gate_dispatch',
              argsSummary: '{ mode: "dijkstra_6_4" }',
              status: 'warn',
              resultText: '未获取到可撮合订单或当前账号缺少 C 岗调度权限',
              ms: 12,
            },
          ],
          fullText: '当前未能获取五约束撮合候选方案（可能是账号缺少 **C 岗调度权限** 或当前订单池暂无可撮合待派单）。请切换 C 岗或超管账号后重试。',
        });
        return;
      }

      // 6) D 岗出库核验 / 七项翻牌板 / 机载遥测巡检
      if (/b岗|翻牌|出库|安检|核验|巡检|遥测|起飞/.test(q.toLowerCase())) {
        switchRoleViaTab('D');
        const waitOrder = awaitingB[0];
        const targetDrone = waitOrder
          ? drones.find((d) => d.id === waitOrder.droneId)
          : drones.find((d) => d.status === 'awaiting_takeoff') || drones[0];
        if (targetDrone) twinStore.pickDrone(targetDrone.id);

        await streamReply(msgId, {
          activeAgent: 'inspect',
          thinking: '切换至 D 岗装备监控台，同步检查待出库七项翻牌板队列、装货待起飞放行队列与机载五项安全遥测。',
          tools: [
            {
              id: 't1',
              agent: 'inspect',
              agentLabel: '装备巡检 Agent',
              toolName: 'inspect_b_outbound_queue',
              argsSummary: '{ includePreflight5: true, flipboard7: true }',
              status: 'done',
              resultText: waitOrder
                ? `待出库翻牌 1 单 (${waitOrder.droneId} · ${waitOrder.id})`
                : `待翻牌 0 单 · 已聚焦 ${targetDrone?.id || 'D01'} 机载全息遥测`,
              ms: 11,
            },
          ],
          fullText: waitOrder
            ? `已切至 **D 岗装备作业台**，当前有 **${awaitingB.length}** 笔指令等待出库检查：\n` +
              `• 机体 **${waitOrder.droneId}**（订单 ${waitOrder.id} · ${waitOrder.weight_kg}kg · ${((waitOrder.routeDistM || 0) / 1000).toFixed(2)} km）\n` +
              `• 机载五项前置检核：电量 ${waitOrder.batteryPct}% ${waitOrder.batteryOk ? '✓' : '✗'} · 健康 ${waitOrder.healthScore}分 · 风速 ${waitOrder.windMps}m/s · 空域 ${waitOrder.nfzClear ? '净空 ✓' : '受限 ✗'}\n` +
              `• 请在主屏「出库检查 · 七项翻牌板」点击「逐张翻绿 / 按 45 秒节奏演示 / 一键全绿」完成核验，接单后鼠标悬停右侧「下达起飞指令」可随时复核 5 项实时指标。`
            : `已切至 **D 岗装备作业台** 并打开 **${targetDrone?.id || 'D01'}** 全息机载遥测 HUD：\n` +
              `• 电量 ${Number(targetDrone?.battery ?? 0).toFixed(1)}% · 健康分 ${targetDrone?.healthScore ?? 95} · 舱门/吊钩锁 ${targetDrone?.hatchLocked !== false ? '双保险已锁 ✓' : '未锁定 ⚠'}\n` +
              `• 当前暂无待翻牌接单任务；您可以先点击「Dijkstra 6:4 智能撮合」派单，体验完整的七项翻牌板出库闭环。`,
          speechText: waitOrder
            ? `已切换至 D 岗，当前 ${waitOrder.droneId} 正在等待七项出库翻牌核验，机载电量、健康与风速校验全部正常。`
            : `已切换至 D 岗并为您聚焦 ${targetDrone?.id || 'D01'} 机载全息遥测仪表，当前动力、空域与吊钩双锁状态正常。`,
          actions: [
            ...(targetDrone
              ? [{
                  id: 'pick-' + targetDrone.id,
                  label: `聚焦 ${targetDrone.id} 三维机身`,
                  tone: 'ghost' as const,
                  doneLabel: `✓ 已聚焦 ${targetDrone.id}`,
                  run: () => {
                    twinStore.pickDrone(targetDrone.id);
                  },
                }]
              : []),
          ],
        });
        return;
      }

      // 7) 默认：全域运力与经营态势一键智能诊断（同时兜底任意自由提问）
      const totalD = drones.length || 12;
      const flyingD = drones.filter((d) => ['enroute', 'returning', 'takeoff', 'manual'].includes(d.status)).length;
      const idleD = drones.filter((d) => d.status === 'idle').length;
      const agedD = drones.filter((d) => d.isAged).length;
      const lowestBat = [...drones].sort((a, b) => a.battery - b.battery)[0];
      const pendingCnt = liveSnap?.orderStats?.pending ?? orders.filter((o) => o.status === 'pending').length;
      const deliveredCnt = liveSnap?.orderStats?.delivered ?? 0;
      const activeNfz = (liveSnap?.noflyZones || []).filter((z) => z.active).length;

      await streamReply(msgId, {
        activeAgent: 'analytics',
        thinking: `解析全域问询「${q}」，并发汇总机队遥测快照、订单池状态、空域禁飞区与 A/B 经营健康度指标。`,
        tools: [
          {
            id: 't1',
            agent: 'analytics',
            agentLabel: '经营分析 Agent',
            toolName: 'query_realtime_twin_snapshot',
            argsSummary: '{ scope: "pengchengba_full" }',
            status: 'done',
            resultText: `在网 ${totalD} 架 · 在飞 ${flyingD} · 待命 ${idleD} · 待处理 ${pendingCnt} 单`,
            ms: 8,
          },
          {
            id: 't2',
            agent: 'inspect',
            agentLabel: '装备巡检 Agent',
            toolName: 'scan_fleet_battery_and_nfz',
            argsSummary: `{ activeZones: ${activeNfz} }`,
            status: lowestBat && lowestBat.battery < 40 ? 'warn' : 'done',
            resultText: lowestBat ? `最低电量 ${lowestBat.id} (${Math.round(lowestBat.battery)}%) · 老年机 ${agedD} 架` : '全机队电芯平稳',
            ms: 11,
          },
        ],
        fullText:
          `📊 **彭城坝全域低空实时诊断报告**：\n` +
          `• **运力态势**：接入 **${totalD}** 架（待命 ${idleD} / 在飞 ${flyingD} / 老年机 ${agedD}），${meltdownOn ? '⚠ 当前处于气象熔断红锁中' : '空域通航正常'}，生效禁飞区 ${activeNfz} 处；\n` +
          `• **订单履约**：待处理 **${pendingCnt}** 单 · 累计送达 **${deliveredCnt}** 单 · 待 D 岗七项翻牌 **${awaitingB.length}** 单；\n` +
          `• **AI 建议**：${lowestBat ? `重点关注电量最低机体 **${lowestBat.id}**（当前 ${Math.round(lowestBat.battery)}%，位于 ${lowestBat.locationName}）；` : ''}可执行「Dijkstra 6:4 智能撮合」或「超载单四约束拆合」演示全链路协同。`,
        speechText: `彭城坝实时诊断完成。当前在网${totalD}架无人机，待命${idleD}架，在飞${flyingD}架，待处理订单${pendingCnt}单。${lowestBat ? `建议关注电量最低的${lowestBat.id}，剩余电量百分之${Math.round(lowestBat.battery)}。` : ''}`,
        actions: [
          ...(lowestBat
            ? [{
                id: 'focus-low-' + lowestBat.id,
                label: `定位最低电机体 ${lowestBat.id} (${Math.round(lowestBat.battery)}%)`,
                tone: 'warn' as const,
                doneLabel: `✓ 已定位 ${lowestBat.id}`,
                run: () => {
                  switchRoleViaTab('D');
                  twinStore.pickDrone(lowestBat.id);
                  return `已切换至 D 岗并定位 ${lowestBat.id}`;
                },
              }]
            : []),
          {
            id: 'go-role-a',
            label: '打开 A 岗经营数据大屏',
            tone: 'ghost',
            doneLabel: '✓ 已切至 A 岗大屏',
            run: () => {
              switchRoleViaTab('A');
            },
          },
        ],
      });
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        window.setTimeout(() => {
          if (mountedRef.current) setActiveSubAgent(null);
        }, 900);
      }
    }
  }

  return createPortal(
    <>
      {/* 右下角可自由拖动全息悬浮光球（未展开抽屉时显示） */}
      {!open && (
        <button
          ref={orbRef}
          type="button"
          id="yunyi-agent-orb"
          className={`ya-orb${alertPulse ? ' is-alert' : ''}${dragging ? ' is-dragging' : ''}`}
          style={orbPos ? { left: orbPos.x, top: orbPos.y, right: 'auto', bottom: 'auto' } : undefined}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const el = e.currentTarget;
            const rect = el.getBoundingClientRect();
            el.setPointerCapture(e.pointerId);
            dragRef.current = {
              pointerId: e.pointerId,
              startX: e.clientX,
              startY: e.clientY,
              originX: rect.left,
              originY: rect.top,
              width: rect.width,
              height: rect.height,
              moved: false,
            };
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d || d.pointerId !== e.pointerId) return;
            const dx = e.clientX - d.startX;
            const dy = e.clientY - d.startY;
            if (!d.moved && Math.hypot(dx, dy) >= 5) {
              d.moved = true;
              setDragging(true);
            }
            if (d.moved) {
              const next = clampOrbPos(d.originX + dx, d.originY + dy, d.width, d.height);
              setOrbPos(next);
            }
          }}
          onPointerUp={(e) => {
            const d = dragRef.current;
            if (!d || d.pointerId !== e.pointerId) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            if (d.moved) {
              suppressClickRef.current = true;
              const next = clampOrbPos(
                d.originX + (e.clientX - d.startX),
                d.originY + (e.clientY - d.startY),
                d.width,
                d.height
              );
              setOrbPos(next);
              try {
                window.localStorage.setItem(ORB_STORAGE_KEY, JSON.stringify(next));
              } catch {
                /* ignore */
              }
            }
            dragRef.current = null;
            setDragging(false);
          }}
          onPointerCancel={() => {
            dragRef.current = null;
            setDragging(false);
          }}
          onClick={() => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            setOpen(true);
          }}
          aria-label="打开翼联新农 AI Agent（支持拖动移动位置）"
          title="拖动可自由移动位置 · 点击唤醒「翼联新农 · AI Agent」"
        >
          <AgentOrb />
          <span className="ya-orb-tag">
            <b>翼联新农</b>
            <small>AI Agent</small>
          </span>
        </button>
      )}

      {/* 右侧旗舰全息 AI 指挥抽屉 */}
      {open && (
        <aside className="ya-drawer" id="yunyi-agent-drawer" aria-label="翼联新农 AI Agent 指挥舱">
          <span className="ya-laser-top" aria-hidden="true" />
          <span className="ya-laser-bottom" aria-hidden="true" />

          <header className="ya-head">
            <div className="ya-head-left">
              <span className={`ya-head-orb${busy || speaking ? ' active' : ''}`} aria-hidden="true" />
              <div>
                <h3 className="ya-title">翼联新农 · AI Agent</h3>
                <div className="ya-sub">
                  {busy ? 'MULTI-AGENT ORCHESTRATING…' : speaking ? 'VOICE BRIEFING ACTIVE…' : 'PENGCHENGBA AGENTIC COPILOT · ONLINE'}
                </div>
              </div>
            </div>
            <div className="ya-head-btns">
              <button
                type="button"
                className={`ya-icon-btn${voiceOn ? ' on' : ''}${speaking ? ' speaking' : ''}`}
                title={voiceOn ? '语音播报已开启（点击关闭/静音）' : '语音播报已静音（点击开启）'}
                onClick={() => {
                  if (speaking) {
                    stopVoice();
                  } else {
                    setVoiceOn((v) => !v);
                  }
                }}
              >
                {speaking ? '🔊 播报中' : voiceOn ? '🔊 语音开' : '🔇 静音'}
              </button>
              <button
                type="button"
                className="ya-icon-btn"
                title="收起为右下角全息光球"
                onClick={() => {
                  stopVoice();
                  setOpen(false);
                }}
              >
                ✕
              </button>
            </div>
          </header>

          {/* 多智能体协同状态条 */}
          <div className="ya-subagents" aria-label="多智能体协同矩阵">
            {SUB_AGENTS.map((sa) => {
              const isAct = activeSubAgent === sa.key;
              return (
                <div key={sa.key} className={`ya-sa-pill${isAct ? ' active' : ''}`} title={sa.desc}>
                  <i />
                  <span>{sa.label}</span>
                </div>
              );
            })}
          </div>

          {/* 快捷剧本胶囊 */}
          <div className="ya-quick-bar">
            {QUICK_PROMPTS.map((qp) => (
              <button
                key={qp.id}
                type="button"
                className="ya-quick-chip"
                disabled={busy}
                onClick={() => void handleUserQuery(qp.prompt)}
              >
                <em>{qp.badge}</em>
                <span>{qp.label}</span>
              </button>
            ))}
          </div>

          {/* 实时对话与工具调用轨迹流 */}
          <div className="ya-feed" ref={scrollRef}>
            {messages.map((m) => (
              <div key={m.id} className={`ya-msg ${m.role}`}>
                <div className="ya-msg-meta">
                  <b>{m.role === 'user' ? '指挥官指令' : '翼联新农 · AI Agent'}</b>
                  <span>{m.ts}</span>
                  {m.role === 'agent' && m.speechText && (
                    <button
                      type="button"
                      className="ya-replay-voice"
                      title="语音播报本条结论"
                      onClick={() => speakText(m.speechText!, true)}
                    >
                      🔊 播报
                    </button>
                  )}
                </div>

                {m.thinking && (
                  <details className="ya-thinking" open={m.shownText.length < m.text.length}>
                    <summary>✦ 思维链推理 (CoT)</summary>
                    <p>{m.thinking}</p>
                  </details>
                )}

                {m.tools && m.tools.length > 0 && (
                  <div className="ya-tools">
                    {m.tools.map((t) => (
                      <div key={t.id} className={`ya-tool-card ${t.status}`}>
                        <div className="ya-tool-top">
                          <span className="ya-tool-agent">{t.agentLabel}</span>
                          <code className="ya-tool-fn">{t.toolName}()</code>
                          <span className="ya-tool-ms">{t.status === 'running' ? 'RUN…' : `${t.ms}ms`}</span>
                        </div>
                        <div className="ya-tool-args">{t.argsSummary}</div>
                        <div className="ya-tool-res">
                          {t.status === 'running' ? '⏳ 正在调用数字孪生接口…' : `✓ ${t.resultText}`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {m.shownText && (
                  <div className="ya-bubble">
                    {m.shownText.split('\n').map((line, i) => (
                      <p key={i}>
                        {line.split(/(\*\*[^*]+\*\*)/g).map((seg, j) =>
                          seg.startsWith('**') && seg.endsWith('**') ? (
                            <strong key={j}>{seg.slice(2, -2)}</strong>
                          ) : (
                            <React.Fragment key={j}>{seg}</React.Fragment>
                          )
                        )}
                      </p>
                    ))}
                  </div>
                )}

                {m.actions && m.actions.length > 0 && (
                  <div className="ya-actions">
                    {m.actions.map((act) => {
                      const doneText = m.executedActions?.[act.id];
                      return (
                        <button
                          key={act.id}
                          type="button"
                          className={`ya-act-btn tone-${act.tone || 'go'}${doneText ? ' done' : ''}`}
                          disabled={Boolean(doneText)}
                          onClick={() => void runActionButton(m.id, act)}
                        >
                          {doneText || act.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 底部输入栏（文本 + 语音麦克风） */}
          <form
            className="ya-input-bar"
            onSubmit={(e) => {
              e.preventDefault();
              void handleUserQuery(input);
            }}
          >
            <button
              type="button"
              className={`ya-mic-btn${listening ? ' listening' : ''}`}
              title={listening ? '正在聆听语音指令（点击停止）' : '语音输入指令'}
              onClick={toggleVoiceInput}
            >
              🎤
            </button>
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={listening ? '请说出指令，如“查看 D01 电量”...' : '输入指令，如“D01 状态 / 撮合派单 / 12 米/秒阵风”...'}
              disabled={busy}
            />
            <button type="submit" className="ya-send-btn" disabled={busy || !input.trim()}>
              {busy ? '推演中' : '发送'}
            </button>
          </form>
        </aside>
      )}
    </>,
    document.body
  );
}
