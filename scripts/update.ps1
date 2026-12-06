# 彭城坝低空孪生 · 更新与语法门禁脚本
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$ParentTools = Join-Path (Split-Path -Parent $Root) 'tools'
$LocalTools = Join-Path $Root 'tools'

function Resolve-Exe([string[]]$Candidates, [string]$CommandName) {
  foreach ($p in $Candidates) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  $cmd = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$Runtime = Join-Path $Root '.runtime'
$NodeDirs = @(
  (Get-ChildItem -LiteralPath $Runtime -Directory -Filter 'node-v*-win-x64' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }),
  (Get-ChildItem -LiteralPath $LocalTools -Directory -Filter 'node-v*-win-x64' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }),
  (Get-ChildItem -LiteralPath $ParentTools -Directory -Filter 'node-v*-win-x64' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
) | ForEach-Object { $_ } | Where-Object { $_ }

$Node = Resolve-Exe (@($NodeDirs | ForEach-Object { Join-Path $_ 'node.exe' }) + @('C:\Program Files\nodejs\node.exe')) 'node'
$NpmCmd = Resolve-Exe (@($NodeDirs | ForEach-Object { Join-Path $_ 'npm.cmd' }) + @('C:\Program Files\nodejs\npm.cmd')) 'npm.cmd'

$Git = Resolve-Exe @(
  (Join-Path $LocalTools 'mingit\cmd\git.exe'),
  (Join-Path $ParentTools 'mingit\cmd\git.exe')
) 'git'

if (-not $Git) { throw '未找到 git 可执行文件' }
if (-not $Node) { throw '未找到 node 可执行文件' }
if (-not $NpmCmd) { throw '未找到 npm.cmd 可执行文件' }

$OriginalPath = $env:Path
$env:Path = "$(Split-Path -Parent $Node);$OriginalPath"
Push-Location $Root
try {
  Write-Host '[1/5] 拉取最新代码 (git pull --ff-only)...' -ForegroundColor Cyan
  & $Git pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw 'git pull --ff-only 执行失败' }

  Write-Host '[2/5] 安装根目录依赖 (npm ci)...' -ForegroundColor Cyan
  & $NpmCmd ci
  if ($LASTEXITCODE -ne 0) { throw '根目录 npm ci 执行失败' }

  Write-Host '[3/5] 安装服务端依赖 (npm ci --prefix server)...' -ForegroundColor Cyan
  & $NpmCmd ci --prefix server
  if ($LASTEXITCODE -ne 0) { throw '服务端 npm ci 执行失败' }

  Write-Host '[4/5] 构建前端产物 (npm run build)...' -ForegroundColor Cyan
  & $NpmCmd run build
  if ($LASTEXITCODE -ne 0) { throw 'npm run build 执行失败' }

  Write-Host '[5/5] 执行语法及类型检查 (npm run check)...' -ForegroundColor Cyan
  & $NpmCmd run check
  if ($LASTEXITCODE -ne 0) { throw 'npm run check 执行失败' }
  Write-Host '更新与检查完成。重启大屏时会自动执行 db/migrations/ 新增数据库迁移（也可手动运行 npm run db:migrate）。' -ForegroundColor Green
} finally {
  Pop-Location
  $env:Path = $OriginalPath
}
