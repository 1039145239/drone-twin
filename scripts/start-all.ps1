# 彭城坝低空孪生 · 一键启动
# 双击 启动大屏.bat 即可，不需要懂命令行

$ErrorActionPreference = 'SilentlyContinue'
$Root   = 'D:\DSH\drone-twin'
$Node   = 'D:\DSH\tools\node-v24.9.0-win-x64\node.exe'
$Mysqld = 'D:\DSH\tools\mysql-8.0.28-winx64\bin\mysqld.exe'
$MysqlTmp = 'D:\DSH\tools\mysql-tmp'
$MyIni  = 'D:\DSH\tools\mysql-8.0.28-winx64\my.ini'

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
  Write-Host '  [1/3] MySQL 已在运行，跳过' -ForegroundColor DarkGray
} else {
  Write-Host '  [1/3] 启动 MySQL ...' -ForegroundColor Yellow
  New-Item -ItemType Directory -Force -Path $MysqlTmp | Out-Null
  Start-Process -FilePath $Mysqld -ArgumentList "--defaults-file=`"$MyIni`"", "--tmpdir=`"$MysqlTmp`"" -WindowStyle Hidden
  if (-not (Wait-Port 3306 'MySQL' 40)) { Write-Host '  启动失败，请把这句话截图给开发' -ForegroundColor Red; pause; exit 1 }
}

# 2) 后端
if (Test-Port 5181) {
  Write-Host '  [2/3] 后端已在运行，跳过' -ForegroundColor DarkGray
} else {
  Write-Host '  [2/3] 启动后端 (5181) ...' -ForegroundColor Yellow
  Start-Process -FilePath $Node -ArgumentList 'index.js' -WorkingDirectory "$Root\server" -WindowStyle Hidden
  if (-not (Wait-Port 5181 '后端' 25)) { pause; exit 1 }
}

# 3) 前端
if (Test-Port 5180) {
  Write-Host '  [3/3] 前端已在运行，跳过' -ForegroundColor DarkGray
} else {
  Write-Host '  [3/3] 启动前端 (5180) ...' -ForegroundColor Yellow
  Start-Process -FilePath $Node -ArgumentList 'server.js' -WorkingDirectory $Root -WindowStyle Hidden
  if (-not (Wait-Port 5180 '前端' 25)) { pause; exit 1 }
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
