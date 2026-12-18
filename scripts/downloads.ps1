# Windows PowerShell 5.1 and PowerShell 7
function Get-LauncherFileHash([string]$Path) {
  if (-not [IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $Root $Path }
  $file = [IO.File]::OpenRead($Path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') }
  finally { $sha.Dispose(); $file.Dispose() }
}

function Receive-LauncherFile([uri]$Url, [string]$Path) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $request = [Net.HttpWebRequest]::Create($Url)
  $request.Timeout = 20000
  $request.ReadWriteTimeout = 30000
  $response = $request.GetResponse()
  $source = $null
  $output = $null
  try {
    $total = $response.ContentLength
    $source = $response.GetResponseStream()
    $output = [IO.File]::Create($Path)
    $buffer = [byte[]]::new(128KB)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lastMs = 0
    $lastBytes = 0L
    $bytes = 0L
    do {
      $read = $source.Read($buffer, 0, $buffer.Length)
      $output.Write($buffer, 0, $read)
      $bytes += $read
      $now = $timer.ElapsedMilliseconds
      if ($now - $lastMs -ge 750 -or $read -eq 0) {
        $speed = ($bytes - $lastBytes) * 1000 / [Math]::Max(1L, ($now - $lastMs))
        if ($read -eq 0) { $speed = $bytes * 1000 / [Math]::Max(1L, $now) }
        $rate = if ($speed -ge 1MB) { '{0:N2} MB/s' -f ($speed / 1MB) } else { '{0:N1} KB/s' -f ($speed / 1KB) }
        $progress = if ($total -gt 0) {
          '{0,5:N1}%  {1:N1} / {2:N1} MB' -f (100 * $bytes / $total), ($bytes / 1MB), ($total / 1MB)
        } else { '已接收 {0:N1} MB' -f ($bytes / 1MB) }
        $line = "$progress   $rate"
        if ([Console]::IsOutputRedirected) { Write-Host $line }
        else { Write-Host ("`r" + $line.PadRight(62)) -NoNewline }
        $lastMs = $now
        $lastBytes = $bytes
      }
    } while ($read -gt 0)
    if ($bytes -eq 0 -or ($total -gt 0 -and $bytes -ne $total)) { throw '下载不完整' }
  } finally {
    if ($output) { $output.Dispose() }
    if ($source) { $source.Dispose() }
    $response.Dispose()
    if (-not [Console]::IsOutputRedirected) { Write-Host '' }
  }
}

function Get-LauncherArchive([string]$Name, [string[]]$Urls, [string]$Path, [string]$Sha256) {
  foreach ($folder in $Tools) {
    $local = Join-Path $folder "$Name.zip"
    if (Test-Path -LiteralPath $local -PathType Leaf) {
      Write-Host "正在校验本地安装包 $local"
      if ((Get-LauncherFileHash $local) -eq $Sha256) { return $local }
      Write-Warning '本地安装包校验失败，改用国内镜像。'
    }
  }
  for ($i = 0; $i -lt $Urls.Count; $i++) {
    $url = [uri]$Urls[$i]
    Write-Host ("正在下载 {0}  镜像 {1}/{2}  {3}" -f $Name, ($i+1), $Urls.Count, $url.Host) -ForegroundColor Cyan
    try {
      Receive-LauncherFile $url $Path
      Write-Host "正在校验 $Name 的 SHA-256…"
      if ((Get-LauncherFileHash $Path) -ne $Sha256) { throw '安装包校验失败' }
      return $Path
    } catch {
      Write-Warning "$($url.Host) 下载失败：$($_.Exception.Message)"
    }
  }
  throw "国内镜像均未成功。可将原版 $Name.zip 放进项目的 tools 文件夹后重试，无需解压。"
}

function Install-LauncherPackages([string]$NpmPath, [string[]]$Options) {
  foreach ($registry in 'https://registry.npmmirror.com', 'https://mirrors.huaweicloud.com/repository/npm/') {
    Write-Host "正在安装依赖，国内源 $registry" -ForegroundColor Cyan
    & $NpmPath ci @Options "--registry=$registry" --replace-registry-host=always --no-audit --no-fund --no-update-notifier --prefer-offline --fetch-retries=1 --fetch-retry-mintimeout=1500 --fetch-timeout=60000 --progress --loglevel=http
    if ($LASTEXITCODE -eq 0) { return }
    Write-Warning "依赖安装失败：$registry"
  }
  throw '国内 npm 源安装失败，请查看上方日志。'
}
