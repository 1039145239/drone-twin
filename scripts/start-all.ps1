param(
  [ValidateSet('Normal', 'Temporary')][string]$Mode,
  [switch]$LocalOnly,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$Root = Split-Path -Parent $PSScriptRoot
$Runtime = Join-Path $Root '.runtime'
$Tools = @((Join-Path $Root 'tools'), (Join-Path (Split-Path -Parent $Root) 'tools'))
$job = $null
$lock = $null
$exitCode = 0

function Select-StartupMode {
  if ([Console]::IsInputRedirected) { return 'Normal' }
  Write-Host '1. 正常启动（保留已有数据库）'
  Write-Host '2. 临时演示（关闭窗口后删除本次数据库）'
  $choice = Read-Host '请选择，直接回车为正常启动'
  if ($choice -eq '2') { return 'Temporary' }
  if ($choice -eq '' -or $choice -eq '1') { return 'Normal' }
  throw '请选择 1 或 2。'
}

function Start-TemporaryDemoSession {
  $id = [Guid]::NewGuid().ToString('N')
  $owner = Get-Process -Id $PID
  $started = $owner.StartTime.ToUniversalTime().Ticks
  $owner.Dispose()
  $script = Join-Path $PSScriptRoot 'temporary-demo.ps1'
  $watcher = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"", '-SessionId', $id, '-OwnerProcessId', $PID, '-OwnerStarted', $started
  )
  $directory = Join-Path $Runtime "temporary-demos\$id"
  $marker = Join-Path $directory 'launcher-session.json'
  for ($attempt = 0; $attempt -lt 50; $attempt++) {
    if ($watcher.HasExited) { throw '无法准备关窗后的临时库清理。请查看 .runtime/temp-demo-cleanup.log。' }
    if (Test-Path -LiteralPath $marker -PathType Leaf) {
      $env:DRONE_TWIN_TEMP_SESSION = $id
      return $directory
    }
    Start-Sleep -Milliseconds 100
  }
  throw '等待临时库清理程序就绪超时。'
}

function Set-TemporaryDatabaseEnvironment {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { $env:DB_PORT = [string]$listener.LocalEndpoint.Port }
  finally { $listener.Stop() }
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = [byte[]]::new(24)
  try { $random.GetBytes($bytes) }
  finally { $random.Dispose() }
  $env:DB_PASSWORD = [BitConverter]::ToString($bytes).Replace('-', '')
  $env:DB_HOST = '127.0.0.1'
  $env:DB_NAME = 'drone_twin_demo'
  $env:DB_USER = 'drone_demo'
  $env:NODE_ENV = 'development'
  $env:REDIS_ENABLED = 'false'
  $env:SEED_ADMIN_ACCOUNTS = 'true'
  $env:DEMO_MINIAPP_ENABLED = 'true'
  $env:COOKIE_SECURE = 'false'
  $env:TRUST_PROXY = 'false'
}

function Get-LauncherFileHash([string]$Path) {
  if (-not [IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $Root $Path }
  $file = [IO.File]::OpenRead($Path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') }
  finally { $sha.Dispose(); $file.Dispose() }
}

function Install-Portable([string]$Name, [string]$Url, [string]$Sha256) {
  $destination = Join-Path $Runtime $Name
  if (Test-Path -LiteralPath $destination) { throw "便携环境目录不完整：$destination" }
  if (-not [Environment]::Is64BitOperatingSystem) { throw '自动准备便携环境需要 64 位 Windows。' }

  $stage = Join-Path $Runtime ('install-' + [Guid]::NewGuid().ToString('N'))
  $archive = Join-Path $stage "$Name.zip"
  New-Item -ItemType Directory -Path $stage | Out-Null
  try {
    Write-Host "正在下载 $Name，首次启动可能需要几分钟…" -ForegroundColor Cyan
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $archive -UseBasicParsing -TimeoutSec 300
    if ((Get-LauncherFileHash $archive) -ne $Sha256) {
      throw "$Name 下载包校验失败。"
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
    Move-Item -LiteralPath (Join-Path $stage $Name) -Destination $destination
    return $destination
  } finally {
    $resolved = [IO.Path]::GetFullPath($stage)
    $prefix = [IO.Path]::GetFullPath($Runtime) + '\install-'
    if ($resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolved)) {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

function Find-Node {
  $name = 'node-v24.23.0-win-x64'
  $candidates = @((Join-Path $Runtime "$name\node.exe"))
  $system = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
  if ($system) { $candidates += $system.Source }
  foreach ($folder in $Tools) {
    $candidates += @(Get-ChildItem -LiteralPath $folder -Directory -Filter 'node-v*-win-x64' -ErrorAction SilentlyContinue | ForEach-Object {
      Join-Path $_.FullName 'node.exe'
    })
  }
  foreach ($candidate in $candidates) {
    if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $candidate) 'npm.cmd'))) {
      $version = & $candidate -p 'process.versions.node'
      if ($LASTEXITCODE -eq 0 -and $version -match '^(\d+)\.' -and [int]$Matches[1] -ge 24) { return $candidate }
    }
  }
  $location = Install-Portable $name "https://nodejs.org/dist/v24.23.0/$name.zip" '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
  return (Join-Path $location 'node.exe')
}

function Find-MySql([switch]$RequireLegacyData) {
  $name = 'mysql-8.0.28-winx64'
  $candidates = @($Tools | ForEach-Object { Join-Path $_ $name })
  if (-not $RequireLegacyData) { $candidates = @((Join-Path $Runtime $name)) + $candidates }
  foreach ($candidate in $candidates) {
    if ((Test-Path -LiteralPath (Join-Path $candidate 'bin\mysqld.exe')) -and
        (-not $RequireLegacyData -or (Test-Path -LiteralPath (Join-Path $candidate 'data\mysql.ibd')))) { return $candidate }
  }
  if ($RequireLegacyData) { return $null }
  return (Install-Portable $name "https://cdn.mysql.com/archives/mysql-8.0/$name.zip" 'CB207AFB33E2BBFE9535BA78FA9A1A3CCCD11156F73864A5DB0BE8DCC2DBB1BC')
}

function Ensure-MySqlRuntime {
  $key = 'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
  $installed = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
  if ($installed.Installed -eq 1 -and $installed.Major -eq 14 -and $installed.Minor -ge 20) { return }

  Write-Host 'MySQL 需要 Microsoft Visual C++ x64 运行库。安装时请确认 Windows 授权窗口。' -ForegroundColor Cyan
  $installer = Join-Path $Runtime ('vc-redist-' + [Guid]::NewGuid().ToString('N') + '.exe')
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri 'https://aka.ms/vc14/vc_redist.x64.exe' -OutFile $installer -UseBasicParsing -TimeoutSec 120
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)') {
      throw 'Microsoft Visual C++ 安装包签名校验失败。'
    }
    $setup = Start-Process -FilePath $installer -Verb RunAs -ArgumentList '/install','/passive','/norestart' -PassThru -Wait
    if ($setup.ExitCode -eq 3010 -or $setup.ExitCode -eq 1641) { throw '运行库已安装。请重启 Windows 后再双击启动大屏。' }
    if ($setup.ExitCode -ne 0) { throw "Visual C++ 运行库安装退出码：$($setup.ExitCode)" }
  } finally {
    if (Test-Path -LiteralPath $installer) { Remove-Item -LiteralPath $installer -Force }
  }
}

function Read-Config {
  $value = & $Node 'scripts/launcher-db.js' config
  if ($LASTEXITCODE -ne 0) { throw '读取启动配置失败，请检查 .env 中的端口和数据库参数。' }
  return ($value | ConvertFrom-Json)
}

function Has-LoopbackPort([int]$Port) {
  $client = [Net.Sockets.TcpClient]::new()
  try {
    $client.Connect('127.0.0.1', $Port)
    return $true
  } catch [Net.Sockets.SocketException] { return $false }
  finally { $client.Dispose() }
}

function Wait-OwnedPort($Process, [int]$Port, [string]$Label, [string]$Log) {
  $endpoint = [regex]::Escape("127.0.0.1:$Port")
  if ($Label -eq '大屏应用' -and -not $LocalOnly) {
    $endpoint = "(?:$endpoint|0\.0\.0\.0:$Port)"
  }
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    if (Has-LoopbackPort $Port) {
      $listeners = @(& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp | ForEach-Object {
        if ($_ -match "^\s*TCP\s+$endpoint\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$") { [int]$Matches[1] }
      })
      foreach ($listener in $listeners) {
        if ($job.OwnsRunningProcess($listener)) { return $listener }
      }
      if ($listeners.Count) { throw "端口 $Port 由其他进程监听，未启动 $Label。" }
    }
    if ($Process.HasExited) { throw "$Label 已退出（$($Process.ExitCode)），日志：$Log" }
    Start-Sleep -Milliseconds 500
  }
  throw "等待 $Label 监听 $Port 超时，日志：$Log"
}

function Test-FrontendBuildNeeded {
  if (-not (Test-Path -LiteralPath 'dist/index.html') -or
      -not @(Get-ChildItem -LiteralPath 'dist/assets' -Filter 'main-*.js' -File -ErrorAction SilentlyContinue).Count) {
    return $true
  }
  $distTime = (Get-Item -LiteralPath 'dist/index.html').LastWriteTimeUtc
  $watchFiles = @('package.json', 'vite.config.mjs', 'index.html', 'miniapp.html', 'debug.html')
  foreach ($rel in $watchFiles) {
    if ((Test-Path -LiteralPath $rel -PathType Leaf) -and (Get-Item -LiteralPath $rel).LastWriteTimeUtc -gt $distTime) {
      return $true
    }
  }
  foreach ($dir in @('src', 'shared')) {
    if (Test-Path -LiteralPath $dir -PathType Container) {
      $newer = Get-ChildItem -LiteralPath $dir -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTimeUtc -gt $distTime } | Select-Object -First 1
      if ($newer) { return $true }
    }
  }
  return $false
}

function Test-Application([string]$BaseUrl) {
  $health = Invoke-RestMethod -Uri "$BaseUrl/api/health" -TimeoutSec 5
  if ($health.ok -ne $true -or -not $health.mysql) { throw '应用健康检查未通过。' }
  $index = Invoke-WebRequest -Uri "$BaseUrl/" -UseBasicParsing -TimeoutSec 5
  if ($index.Content -notmatch '/assets/main-[^"\s]+\.js') { throw '应用没有提供构建后的大屏入口。' }
}

Push-Location -LiteralPath $Root
try {
  if (-not $Mode) { $Mode = Select-StartupMode }
  $temporary = $Mode -eq 'Temporary'
  $env:DRONE_TWIN_TEMP_SESSION = $null
  New-Item -ItemType Directory -Path $Runtime -Force | Out-Null
  try { $lock = [IO.File]::Open((Join-Path $Runtime 'launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
  catch [IO.IOException] { throw '本项目的启动窗口已经打开。' }
  try { & (Join-Path $PSScriptRoot 'temporary-demo.ps1') -Sweep }
  catch { Write-Warning "无法清理上次的临时演示目录：$($_.Exception.Message)" }
  Add-Type -Path (Join-Path $PSScriptRoot 'windows-job.cs')
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $job = [LauncherJob]::new()
  $Node = Find-Node
  $nodeHome = Split-Path -Parent $Node
  $Npm = Join-Path $nodeHome 'npm.cmd'
  $env:PATH = $nodeHome + ';' + $env:PATH

  $serverHash = Get-LauncherFileHash 'server/package-lock.json'
  $stamp = Join-Path $Runtime 'server-dependencies.sha256'
  if (-not (Test-Path -LiteralPath 'server/node_modules/fastify') -or
      -not (Test-Path -LiteralPath $stamp) -or (Get-Content -LiteralPath $stamp -Raw).Trim() -ne $serverHash) {
    Write-Host '正在准备服务端依赖…' -ForegroundColor Cyan
    & $Npm ci --prefix server --omit=dev --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { throw '服务端依赖安装失败，请查看上方 npm 输出。' }
    Set-Content -LiteralPath $stamp -Value $serverHash -Encoding Ascii
  }
  if (Test-FrontendBuildNeeded) {
    Write-Host '正在构建大屏资源…' -ForegroundColor Cyan
    $webHash = Get-LauncherFileHash 'package-lock.json'
    $webStamp = Join-Path $Runtime 'web-dependencies.sha256'
    if (-not (Test-Path -LiteralPath 'node_modules/vite') -or
        -not (Test-Path -LiteralPath $webStamp) -or (Get-Content -LiteralPath $webStamp -Raw).Trim() -ne $webHash) {
      & $Npm ci --no-fund --no-audit
      if ($LASTEXITCODE -ne 0) { throw '前端依赖安装失败，请查看上方 npm 输出。' }
      Set-Content -LiteralPath $webStamp -Value $webHash -Encoding Ascii
    }
    & $Npm run build
    if ($LASTEXITCODE -ne 0) { throw '前端构建失败，请查看上方 npm 输出。' }
  }

  $dbRuntime = $Runtime
  if ($temporary) {
    $dbRuntime = Start-TemporaryDemoSession
    Set-TemporaryDatabaseEnvironment
    Write-Host '临时演示模式，关闭窗口后将清理本次数据库。' -ForegroundColor Cyan
  }
  $config = Read-Config
  $baseUrl = 'http://127.0.0.1:' + $config.appPort
  if (Has-LoopbackPort $config.appPort) { throw "端口 $($config.appPort) 已有监听，请使用已有的启动窗口或在 .env 调整 PORT。" }
  & $Node 'scripts/launcher-db.js' probe-redis
  if ($LASTEXITCODE -ne 0) { throw '配置启用了 Redis，但连接检查失败。请检查 REDIS_URL 或启动项目的 Redis Compose。' }

  $dbProcess = $null
  $dbListener = $null
  $seedOwnedDatabase = $false
  $bootstrap = Join-Path $dbRuntime 'mysql-bootstrap.sql'
  $managedData = Join-Path $dbRuntime 'mysql-data'
  if ($config.localMySql -and -not (Has-LoopbackPort $config.dbPort)) {
    Ensure-MySqlRuntime
    $env:DB_HOST = '127.0.0.1'
    $legacy = if (-not $temporary -and $config.hasDbConfig -and -not (Test-Path -LiteralPath $managedData) -and
        -not (Test-Path -LiteralPath (Join-Path $dbRuntime 'mysql-managed.json'))) { Find-MySql -RequireLegacyData }
    $homePath = if ($legacy) { $legacy } else { Find-MySql }
    $mysqld = Join-Path $homePath 'bin\mysqld.exe'
    $data = if ($legacy) { Join-Path $legacy 'data' } else { $managedData }
    $tmp = Join-Path $dbRuntime 'mysql-tmp'
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    $defaults = if ($legacy -and (Test-Path -LiteralPath (Join-Path $legacy 'my.ini'))) { "--defaults-file=$(Join-Path $legacy 'my.ini')" } else { '--no-defaults' }
    $options = @($defaults, "--basedir=$homePath", "--datadir=$data", "--port=$($config.dbPort)", '--bind-address=127.0.0.1', "--tmpdir=$tmp", '--console')
    if (-not $legacy) {
      $options += '--mysqlx=OFF'
      if (Test-Path -LiteralPath $bootstrap) {
        & $Node 'scripts/launcher-db.js' prepare
        if ($LASTEXITCODE -ne 0) { throw '续接数据库准备失败，请查看上方提示。' }
      }
      if (-not (Test-Path -LiteralPath $data)) {
        & $Node 'scripts/launcher-db.js' prepare
        if ($LASTEXITCODE -ne 0) { throw '创建本地数据库配置失败，请查看上方提示。' }
        $config = Read-Config
        $stage = Join-Path $dbRuntime ('mysql-init-' + [Guid]::NewGuid().ToString('N'))
        $initLog = Join-Path $dbRuntime 'mysql-init.log'
        $initial = $job.Start($mysqld, @('--no-defaults', "--basedir=$homePath", "--datadir=$stage", '--initialize-insecure', '--console'), $Root, $initLog)
        if (-not $initial.WaitForExit(180000)) { throw "MySQL 初始化超时，日志：$initLog" }
        if ($initial.ExitCode -ne 0) { throw "MySQL 初始化失败（$($initial.ExitCode)），日志：$initLog" }
        Move-Item -LiteralPath $stage -Destination $data
      }
      if (-not (Test-Path -LiteralPath (Join-Path $data 'mysql.ibd'))) { throw "MySQL 数据目录尚未初始化：$data" }
      if (Test-Path -LiteralPath $bootstrap) {
        $options += "--init-file=$bootstrap"
        $seedOwnedDatabase = $config.demoData
      }
    }
    $dbLog = Join-Path $dbRuntime 'mysql.log'
    Write-Host "正在启动本地 MySQL（$($config.dbPort)）…" -ForegroundColor Cyan
    $dbProcess = $job.Start($mysqld, $options, $Root, $dbLog)
    $dbListener = Wait-OwnedPort $dbProcess $config.dbPort 'MySQL' $dbLog
  }
  if ($temporary -and -not $dbListener) { throw '临时 MySQL 端口已被占用，请重新启动临时演示。' }

  & $Node 'scripts/launcher-db.js' probe
  if ($LASTEXITCODE -ne 0) { throw '无法使用当前数据库配置连接 MySQL。请检查 .env 的地址、库名、账户和密码。' }
  if ($dbProcess -and -not $legacy -and (Test-Path -LiteralPath $bootstrap)) {
    if ($seedOwnedDatabase) {
      Write-Host '正在初始化新建数据库的演示数据…' -ForegroundColor Cyan
      $seedLog = Join-Path $dbRuntime 'mysql-seed.log'
      $seed = $job.Start($Node, @('scripts/launcher-db.js', 'seed'), $Root, $seedLog)
      if (-not $seed.WaitForExit(120000)) { throw "演示数据初始化超时，日志：$seedLog" }
      if ($seed.ExitCode -ne 0) { throw "演示数据初始化失败（$($seed.ExitCode)），日志：$seedLog" }
    }
    Remove-Item -LiteralPath $bootstrap
  }

  $appLog = Join-Path $dbRuntime 'app.log'
  Write-Host "正在启动大屏（$baseUrl）…" -ForegroundColor Cyan
  $appArgs = @('server/index.js')
  if (-not $LocalOnly) { $appArgs += '--lan' }
  $app = $job.Start($Node, $appArgs, $Root, $appLog)
  $null = Wait-OwnedPort $app $config.appPort '大屏应用' $appLog
  Test-Application $baseUrl
  Write-Host "大屏已就绪：$baseUrl/" -ForegroundColor Green
  if (-not $LocalOnly) {
    foreach ($ip in $config.lanAddresses) {
      Write-Host ("同网段电脑访问：http://{0}:{1}/" -f $ip, $config.appPort) -ForegroundColor Green
    }
    if (-not $config.lanAddresses.Count) {
      Write-Warning '未找到局域网 IPv4 地址，当前仅本机访问。连接网络后请重启。'
    } else {
      Write-Host '请仅在可信网络使用，修改默认密码。如被防火墙拦截，请查看 README.md 的局域网说明。'
    }
  }
  Write-Host "关闭本窗口或按 Ctrl+C，会停止本次启动的服务。运行日志：$dbRuntime"
  if (-not $NoBrowser) { Start-Process "$baseUrl/" }
  while (-not $app.HasExited -and (-not $dbListener -or $job.OwnsRunningProcess($dbListener))) { Start-Sleep -Seconds 1 }
  if ($dbListener -and -not $job.OwnsRunningProcess($dbListener)) { throw "MySQL 已退出，日志：$dbLog" }
  throw "大屏应用已退出，日志：$appLog"
} catch {
  Write-Host "启动未完成：$($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  if ($job) { $job.Dispose() }
  if ($lock) { $lock.Dispose() }
  Pop-Location
}
exit $exitCode
