# 彭城坝低空孪生 · 一键启动（仅本地服务：3306 / 5180 单端口同源）
# 双击 启动大屏.bat 即可，不需要懂命令行

$ErrorActionPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $PSScriptRoot
$ParentTools = Join-Path (Split-Path -Parent $Root) 'tools'
$LocalTools = Join-Path $Root 'tools'

function Resolve-Tool([string[]]$Candidates, [string]$CommandName) {
  foreach ($p in $Candidates) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  $cmd = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$Node = Resolve-Tool @(
  (Join-Path $LocalTools 'node-v24.9.0-win-x64\node.exe'),
  (Join-Path $ParentTools 'node-v24.9.0-win-x64\node.exe'),
  'C:\Program Files\nodejs\node.exe'
) 'node'

$Mysqld = Resolve-Tool @(
  (Join-Path $LocalTools 'mysql-8.0.28-winx64\bin\mysqld.exe'),
  (Join-Path $ParentTools 'mysql-8.0.28-winx64\bin\mysqld.exe')
) 'mysqld'

$MyIni = Resolve-Tool @(
  (Join-Path $LocalTools 'mysql-8.0.28-winx64\my.ini'),
  (Join-Path $ParentTools 'mysql-8.0.28-winx64\my.ini')
) $null

$MysqlTmp = if (Test-Path (Join-Path $ParentTools 'mysql-8.0.28-winx64')) {
  Join-Path $ParentTools 'mysql-tmp'
} else {
  Join-Path $Root 'mysql-tmp'
}

if (-not $Node) {
  Write-Host '  [错误] 未找到 node.exe，请安装 Node.js 24+ 或放入 tools 目录' -ForegroundColor Red
  pause
  exit 1
}

function Test-Port([int]$p) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', $p)
    $c.Close()
    return $true
  } catch { return $false }
}

function Wait-Port([int]$p, [string]$name, [int]$sec = 30) {
  for ($i = 0; $i -lt $sec; $i++) {
    if (Test-Port $p) { return $true }
    Start-Sleep -Seconds 1
  }
  Write-Host "  [超时] $name 没有起来（端口 $p）" -ForegroundColor Red
  return $false
}

Write-Host ''
Write-Host '  彭城坝低空孪生 · 一键启动' -ForegroundColor Cyan
Write-Host '  ------------------------------------'

# 1) 数据库
if (Test-Port 3306) {
  Write-Host '  [1/2] MySQL 已在运行，跳过' -ForegroundColor DarkGray
} else {
  if (-not $Mysqld) {
    Write-Host '  [错误] 未找到 mysqld.exe，请先安装或启动本地 MySQL (3306)' -ForegroundColor Red
    pause
    exit 1
  }
  Write-Host '  [1/2] 启动 MySQL ...' -ForegroundColor Yellow
  New-Item -ItemType Directory -Force -Path $MysqlTmp | Out-Null
  $mysqlRoot = Split-Path -Parent (Split-Path -Parent $Mysqld)
  $mysqlData = Join-Path $mysqlRoot 'data'
  $mysqlArgs = @()
  if ($MyIni) { $mysqlArgs += "--defaults-file=`"$MyIni`"" }
  if (Test-Path $mysqlData) {
    $mysqlArgs += "--basedir=`"$($mysqlRoot -replace '\\','/')`""
    $mysqlArgs += "--datadir=`"$($mysqlData -replace '\\','/')`""
  }
  $mysqlArgs += "--tmpdir=`"$($MysqlTmp -replace '\\','/')`""
  Start-Process -FilePath $Mysqld -ArgumentList $mysqlArgs -WindowStyle Hidden
  if (-not (Wait-Port 3306 'MySQL' 40)) { Write-Host '  启动失败，请把这句话截图给开发' -ForegroundColor Red; pause; exit 1 }
}

# 2) 统一应用服务（静态资源 + API + SSE）
if (Test-Port 5180) {
  Write-Host '  [2/2] 统一应用服务 (5180) 已在运行，跳过' -ForegroundColor DarkGray
} else {
  Write-Host '  [2/2] 启动统一应用服务 (5180) ...' -ForegroundColor Yellow
  Start-Process -FilePath $Node -ArgumentList 'index.js' -WorkingDirectory (Join-Path $Root 'server') -WindowStyle Hidden
  if (-not (Wait-Port 5180 '统一应用服务' 25)) { pause; exit 1 }
}

Write-Host '  ------------------------------------'
Write-Host '  全部就绪，正在打开浏览器 ...' -ForegroundColor Green
Start-Sleep -Seconds 1
Start-Process 'http://127.0.0.1:5180/'
Write-Host ''
Write-Host '  地址： http://127.0.0.1:5180/' -ForegroundColor Cyan
Write-Host '  停止： 在任务管理器结束 mysqld.exe 和 node.exe' -ForegroundColor DarkGray
Write-Host ''
Write-Host '  这个窗口可以关掉，服务在后台继续跑。'
Start-Sleep -Seconds 3
