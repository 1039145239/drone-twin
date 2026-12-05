const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('Windows reaps owned launcher children when the launcher is terminated', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async (t) => {
  const log = join(tmpdir(), `drone-twin-launcher-${randomUUID()}.log`);
  const code = `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path $env:LAUNCHER_JOB_SOURCE
    $job = [LauncherJob]::new()
    $quick = $job.Start($env:LAUNCHER_TEST_NODE, @('-e','process.exit(0)'), $env:TEMP, $env:LAUNCHER_TEST_LOG)
    if (-not $quick.WaitForExit(3000) -or $quick.ExitCode -ne 0) { throw 'Unexpected exit code' }
    $child = $job.Start($env:LAUNCHER_TEST_NODE, @('-e','setTimeout(() => {}, 60000)'), $env:TEMP, $env:LAUNCHER_TEST_LOG)
    if (-not $job.OwnsRunningProcess($child.Id)) { throw 'Child missing from launcher job' }
    Write-Output "CHILD=$($child.Id)"
    Start-Sleep -Seconds 60
  `;
  const launcher = spawn('powershell.exe', ['-NoProfile', '-Command', code], {
    windowsHide: true,
    env: {
      ...process.env,
      LAUNCHER_JOB_SOURCE: resolve(__dirname, '../scripts/windows-job.cs'),
      LAUNCHER_TEST_NODE: process.execPath,
      LAUNCHER_TEST_LOG: log,
    },
  });
  let pid;
  t.after(async () => {
    launcher.kill();
    if (pid && isRunning(pid)) process.kill(pid);
    await rm(log, { force: true });
  });

  await new Promise((ready, reject) => {
    let output = '';
    let errors = '';
    launcher.once('error', reject);
    launcher.once('exit', (code) => reject(new Error(`Launcher exited early (${code}) ${errors}`)));
    launcher.stderr.on('data', (chunk) => { errors += chunk; });
    launcher.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/CHILD=(\d+)\r?\n/);
      if (match) {
        pid = Number(match[1]);
        ready();
      }
    });
  });

  assert.ok(isRunning(pid));
  assert.ok(launcher.kill());
  for (let attempt = 0; attempt < 40 && isRunning(pid); attempt++) await sleep(100);
  assert.equal(isRunning(pid), false);
});

test('Windows clears a temporary demo when its launcher closes and preserves the normal database', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'drone-twin-temp-demo-'));
  const scripts = join(project, 'scripts');
  const runtime = join(project, '.runtime');
  const sessionId = randomUUID().replaceAll('-', '');
  const temporary = join(runtime, 'temporary-demos', sessionId);
  const persistent = join(runtime, 'mysql-data');
  const sentinel = join(persistent, 'keep.txt');
  await mkdir(scripts);
  await mkdir(persistent, { recursive: true });
  await writeFile(sentinel, 'existing database');
  await copyFile(resolve(__dirname, '../scripts/temporary-demo.ps1'), join(scripts, 'temporary-demo.ps1'));

  const code = `
    $ErrorActionPreference = 'Stop'
    $owner = Get-Process -Id $PID
    $started = $owner.StartTime.ToUniversalTime().Ticks
    $arguments = @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+$env:TEMP_DEMO_SCRIPT+'"'),'-SessionId',$env:TEMP_DEMO_ID,'-OwnerProcessId',$PID,'-OwnerStarted',$started)
    Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden
    Start-Sleep -Seconds 60
  `;
  const launcher = spawn('powershell.exe', ['-NoProfile', '-Command', code], {
    windowsHide: true,
    env: { ...process.env, TEMP_DEMO_SCRIPT: join(scripts, 'temporary-demo.ps1'), TEMP_DEMO_ID: sessionId },
  });
  t.after(async () => {
    launcher.kill();
    if (resolve(project).startsWith(join(tmpdir(), 'drone-twin-temp-demo-'))) await rm(project, { recursive: true, force: true });
  });

  const marker = join(temporary, 'launcher-session.json');
  for (let attempt = 0; attempt < 50 && !existsSync(marker); attempt++) await sleep(100);
  assert.ok(existsSync(marker), 'cleanup must be registered before creating database files');
  const nextLevel = join(temporary, 'mysql-data', 'drone_twin_demo');
  await mkdir(nextLevel, { recursive: true });
  const data = join(nextLevel, 'orders.ibd');
  await writeFile(data, 'temporary orders');
  assert.ok(launcher.kill());
  for (let attempt = 0; attempt < 50 && existsSync(temporary); attempt++) await sleep(100);
  assert.equal(existsSync(temporary), false, 'temporary database and its session directory should be removed');
  assert.equal(await readFile(sentinel, 'utf8'), 'existing database');
});
