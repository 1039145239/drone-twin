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

$Node = Resolve-Exe @(
  (Join-Path $LocalTools 'node-v24.9.0-win-x64\node.exe'),
  (Join-Path $ParentTools 'node-v24.9.0-win-x64\node.exe'),
  'C:\Program Files\nodejs\node.exe'
) 'node'

$NpmCmd = Resolve-Exe @(
  (Join-Path $LocalTools 'node-v24.9.0-win-x64\npm.cmd'),
  (Join-Path $ParentTools 'node-v24.9.0-win-x64\npm.cmd'),
  'C:\Program Files\nodejs\npm.cmd'
) 'npm.cmd'

$Git = Resolve-Exe @(
  (Join-Path $LocalTools 'mingit\cmd\git.exe'),
  (Join-Path $ParentTools 'mingit\cmd\git.exe')
) 'git'

if (-not $Git) { throw '未找到 git 可执行文件' }
if (-not $Node) { throw '未找到 node 可执行文件' }

Push-Location $Root
try {
  Write-Host '[1/3] 拉取最新代码 (git pull --ff-only)...' -ForegroundColor Cyan
  & $Git pull --ff-only

  if ((Test-Path (Join-Path $Root 'server\package.json')) -and $NpmCmd) {
    Write-Host '[2/3] 安装服务端依赖 (server)...' -ForegroundColor Cyan
    & $NpmCmd --prefix (Join-Path $Root 'server') install
  } else {
    Write-Host '[2/3] 跳过 npm install（未找到 server\package.json 或 npm.cmd）' -ForegroundColor DarkGray
  }

  Write-Host '[3/3] 执行全仓 JS 语法检查 (node --check)...' -ForegroundColor Cyan
  $checkCode = "const fs=require('node:fs'),cp=require('node:child_process'),p=require('node:path');const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.name==='node_modules'||e.name==='.git'?[]:e.isDirectory()?walk(p.join(d,e.name)):(/\.(js|mjs|cjs)$/.test(e.name)?[p.join(d,e.name)]:[]));const files=walk('.');for(const f of files)cp.execFileSync(process.execPath,['--check',f],{stdio:'inherit'});console.log('Syntax OK:',files.length,'files');"
  & $Node -e $checkCode
  Write-Host '更新与检查完成。' -ForegroundColor Green
} finally {
  Pop-Location
}
