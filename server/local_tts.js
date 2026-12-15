/**
 * 纯离线本地中文语音合成（Windows OneCore Microsoft Yaoyao + SSML 韵律停顿）
 * - 100% 本地运行，零外网依赖
 * - 单一常驻 PowerShell WinRT 子进程，通过 Base64 行协议通讯，避免中文代码页乱码与反复冷启动延迟
 * - 内存 LRU 缓存，常用播报毫秒级返回
 */
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const MAX_CACHE = 64;
const MAX_TEXT_LEN = 360;
const SYNTH_TIMEOUT_MS = 9000;

const wavCache = new Map();
let worker = null;
let rl = null;
let queue = [];
let busy = false;
let closed = false;

const PS_WORKER_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '[Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] | Out-Null',
  '[Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null',
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  'function Await($WinRtTask, $ResultType) {',
  '  $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))',
  '  $netTask.Wait(-1) | Out-Null',
  '  $netTask.Result',
  '}',
  '$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer',
  '$allVoices = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices',
  '$picked = $allVoices | Where-Object { $_.DisplayName -like "*Yaoyao*" } | Select-Object -First 1',
  'if (-not $picked) { $picked = $allVoices | Where-Object { $_.DisplayName -like "*Xiaoxiao*" -or $_.DisplayName -like "*Kangkang*" } | Select-Object -First 1 }',
  'if (-not $picked) { $picked = $allVoices | Where-Object { $_.Language -like "zh*" } | Select-Object -First 1 }',
  'if ($picked) { $synth.Voice = $picked }',
  '[Console]::Out.WriteLine("READY:" + $synth.Voice.DisplayName)',
  '[Console]::Out.Flush()',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  if ($line -eq "QUIT") { break }',
  '  try {',
  '    $ssml = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line))',
  '    $stream = Await ($synth.SynthesizeSsmlToStreamAsync($ssml)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])',
  '    $size = [uint32]$stream.Size',
  '    $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))',
  '    Await ($reader.LoadAsync($size)) ([uint32]) | Out-Null',
  '    $bytes = New-Object byte[] $size',
  '    $reader.ReadBytes($bytes)',
  '    $reader.Dispose()',
  '    $stream.Dispose()',
  '    [Console]::Out.WriteLine("OK:" + [System.Convert]::ToBase64String($bytes))',
  '    [Console]::Out.Flush()',
  '  } catch {',
  '    $msg = ($_.Exception.Message -replace "[\\r\\n]+", " ")',
  '    [Console]::Out.WriteLine("ERR:" + $msg)',
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\n');

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildNaturalSsml(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_#`~>[\]()【】「」]/g, ' ')
    .replace(/AI\s*Agent/gi, '智能助手')
    .replace(/Dijkstra/gi, '最短路径')
    .replace(/UOM/g, '实名')
    .replace(/SOC/g, '电量')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_LEN);

  if (!cleaned) return '';

  // 在中文句号、分号、逗号处插入自然呼吸停顿，消除机械连读感
  const escaped = escapeXml(cleaned)
    .replace(/([。！？])/g, '$1<break time="220ms"/>')
    .replace(/([，；、])/g, '$1<break time="110ms"/>');

  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><prosody rate="0.96" pitch="+1%">${escaped}</prosody></speak>`;
}

function cacheSet(key, buf) {
  if (wavCache.has(key)) wavCache.delete(key);
  wavCache.set(key, buf);
  if (wavCache.size > MAX_CACHE) {
    const firstKey = wavCache.keys().next().value;
    wavCache.delete(firstKey);
  }
}

function resetWorker(err) {
  if (rl) {
    try { rl.close(); } catch { /* ignore */ }
    rl = null;
  }
  if (worker) {
    try { worker.kill(); } catch { /* ignore */ }
    worker = null;
  }
  busy = false;
  const pending = queue.splice(0, queue.length);
  for (const job of pending) {
    clearTimeout(job.timer);
    job.reject(err || new Error('TTS worker reset'));
  }
}

function ensureWorker() {
  if (process.platform !== 'win32' || closed) return null;
  if (worker && !worker.killed) return worker;

  const encodedCmd = Buffer.from(PS_WORKER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCmd],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  worker = child;
  rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

  let ready = false;
  rl.on('line', (line) => {
    if (!ready && line.startsWith('READY:')) {
      ready = true;
      child.__ttsReady = true;
      pump();
      return;
    }
    const job = queue[0];
    if (!job || !job.sent) return;
    queue.shift();
    busy = false;
    clearTimeout(job.timer);
    if (line.startsWith('OK:')) {
      const buf = Buffer.from(line.slice(3), 'base64');
      cacheSet(job.cacheKey, buf);
      job.resolve(buf);
    } else {
      job.reject(new Error(line.startsWith('ERR:') ? line.slice(4) : 'TTS synthesis failed'));
    }
    pump();
  });

  child.on('error', (err) => resetWorker(err));
  child.on('exit', () => {
    if (worker === child) resetWorker(new Error('TTS worker exited'));
  });
  return child;
}

function pump() {
  if (busy || !queue.length || !worker || worker.killed || !worker.__ttsReady) return;
  const job = queue[0];
  busy = true;
  job.sent = true;
  job.timer = setTimeout(() => {
    resetWorker(new Error('TTS synthesis timeout'));
  }, SYNTH_TIMEOUT_MS);
  try {
    worker.stdin.write(Buffer.from(job.ssml, 'utf8').toString('base64') + '\n');
  } catch (err) {
    resetWorker(err);
  }
}

async function synthesizeSpeechWav(rawText) {
  if (process.platform !== 'win32') return null;
  const ssml = buildNaturalSsml(rawText);
  if (!ssml) return null;
  if (wavCache.has(ssml)) {
    const cached = wavCache.get(ssml);
    cacheSet(ssml, cached);
    return cached;
  }
  const proc = ensureWorker();
  if (!proc) return null;

  return new Promise((resolve, reject) => {
    queue.push({ ssml, cacheKey: ssml, sent: false, timer: null, resolve, reject });
    if (proc.__ttsReady) pump();
  });
}

function closeLocalTts() {
  closed = true;
  if (worker && !worker.killed) {
    try { worker.stdin.write('QUIT\n'); } catch { /* ignore */ }
  }
  resetWorker(new Error('TTS closed'));
}

module.exports = {
  synthesizeSpeechWav,
  closeLocalTts,
  buildNaturalSsml,
};
