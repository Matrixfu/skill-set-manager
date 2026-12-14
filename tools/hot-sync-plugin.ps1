# hot-sync-plugin.ps1 — 把仓库插件改动热同步进 DSH profile 安装副本，供活体 GUI 验收。
#
# 为什么需要（2026-11-20 踩实，2026-12-14 改版）：
#   - 运行中的 host 加载的是 ~/.dsh/profiles/<profile>/node_modules/@matrixfu/skill-set-manager/
#     下的 **npm 快照拷贝**（非 link）。改仓库文件对活体无效，必须先同步到这里。
#   - plugin_manager 禁用→启用会触发 host **重新 import** 插件；重导入路径按「包内嵌套
#     node_modules」解析裸依赖（schemastery/cosmokit/dsh-typert-protocol/zod/cordis），
#     而 npm 扁平安装不产生这层 → 直接禁用/启用会 ENOENT。本脚本负责补齐这层 junction。
#   - 2026-12-14 改版（DSH 0.3.0-rc.1 兼容事故教训）：依赖快照改为从**当前 app.asar**
#     整目录提取到 tmp\vendor\（本仓库 tools\asar-extract-dir.mjs），junction 一律指向
#     vendor 快照；旧法「前三包 junction 到 profile 根 node_modules」退役——profile 根
#     副本是安装时点的快照，DSH 升级后即漂移（当时 typert-protocol 还停在 0.2.1-rc.2，
#     host 已是 0.3.0-rc.1）。cordis 一并纳入 vendor（旧 tmp\cordis-pkg 快照停在 4.1.0，
#     host 已是 cordis 4.2.0），并去掉对 C:\AI\DSH_Hooks 外部工具的依赖。
#   - 解析机理：vendor 快照内部的裸 import 经兄弟层 junction（tmp\vendor\node_modules\
#     @deepseek-ai\*）上溯命中——六包（cordis/schemastery/cosmokit/dsh-typert-protocol/
#     dsh-error/dsh-util-values）运行时 import 闭包已实证闭合、无外部依赖；插件本体
#     四个裸依赖（cordis/schemastery/cosmokit/dsh-typert-protocol）在包内嵌套层 junction
#     到 vendor 快照。
#   - 同步后必须走 plugin_manager（或 CLI）禁用→启用，client bundle 才会以新 rev 重发；
#     浏览器侧再硬刷新。首次登录 dsh web 若 401：启动 token 是进程一次性，用
#     ~/.dsh/.credentials.yaml 的 client-connection/browser-session secret 铸 HMAC cookie。
#
# 用法（沙箱外/完整权限 pwsh）：
#   pwsh -File tools/hot-sync-plugin.ps1            # 同步 + 提取 vendor + 补 junction
#   pwsh -File tools/hot-sync-plugin.ps1 -Verify    # 只校验（比对安装副本与仓库字节一致）
param(
  [switch]$Verify,
  [string]$Profile = "desktop"
)
$ErrorActionPreference = "Stop"
$repo    = (Resolve-Path (Join-Path $PSScriptRoot "..\plugin\skill-set-manager")).Path
$profDir = if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $env:USERPROFILE ".dsh\profiles\$Profile" }
$dst     = Join-Path $profDir "node_modules\@matrixfu\skill-set-manager"
$asar    = Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness\resources\app.asar"

if (-not (Test-Path $dst)) { throw "安装副本不存在: $dst" }

$files = @("client.js", "index.js", "package.json", "cordis.patch.yml", "icon.svg")
$dirs  = @("lib", "locale")

function Same-File($a, $b) {
  if (-not (Test-Path $b)) { return $false }
  (Get-FileHash $a -Algorithm SHA256).Hash -eq (Get-FileHash $b -Algorithm SHA256).Hash
}

if ($Verify) {
  $bad = @()
  foreach ($f in $files) { if (-not (Same-File (Join-Path $repo $f) (Join-Path $dst $f))) { $bad += $f } }
  foreach ($d in $dirs) {
    Get-ChildItem (Join-Path $repo $d) -Recurse -File | ForEach-Object {
      $rel = $_.FullName.Substring($repo.Length + 1)
      if (-not (Same-File $_.FullName (Join-Path $dst $rel))) { $bad += $rel }
    }
  }
  if ($bad.Count) { "VERIFY: 安装副本落后于仓库 ->`n  " + ($bad -join "`n  "); exit 1 }
  "VERIFY: 安装副本与仓库一致（记得：改动后需 plugin_manager 禁用→启用 + 浏览器硬刷新才生效）"
  exit 0
}

# 1) 同步文件（robocopy /MIR 会删包内 junction，故只逐件拷）
foreach ($f in $files) { Copy-Item (Join-Path $repo $f) (Join-Path $dst $f) -Force }
foreach ($d in $dirs)  { Copy-Item (Join-Path $repo $d) (Join-Path $dst "") -Recurse -Force }
"SYNC: 已拷贝 $($files.Count) 个文件 + $($dirs -join '/') 进安装副本"

# 2) vendor 快照：从当前 app.asar 整目录提取 @deepseek-ai 依赖（版本永远跟运行 host 一致）
$vendor     = Join-Path $PSScriptRoot "..\tmp\vendor"
$vendorPkgs = @("cordis", "schemastery", "cosmokit", "dsh-typert-protocol", "dsh-error", "dsh-util-values")
foreach ($p in $vendorPkgs) {
  $snap = Join-Path $vendor $p
  node (Join-Path $PSScriptRoot "asar-extract-dir.mjs") $asar "dsh/node_modules/@deepseek-ai/$p" $snap
  if ($LASTEXITCODE -ne 0) { throw "vendor 提取失败: @deepseek-ai\$p" }
  $ver = (Get-Content -Encoding UTF8 (Join-Path $snap "package.json") -Raw | ConvertFrom-Json).version
  "VENDOR: @deepseek-ai\$p@$ver -> $snap"
}
# 兄弟层共享解析：tmp\vendor\node_modules\@deepseek-ai\* → 各快照（vendor 快照内部裸 import 上溯命中）
$vnm = Join-Path $vendor "node_modules\@deepseek-ai"
New-Item -ItemType Directory -Path $vnm -Force | Out-Null
foreach ($p in $vendorPkgs) {
  $link = Join-Path $vnm $p
  if (-not (Test-Path $link)) { New-Item -ItemType Junction -Path $link -Target (Join-Path $vendor $p) | Out-Null }
}

# 3) 补包内嵌套 junction（重导入解析所需）→ vendor 快照
$nested = Join-Path $dst "node_modules\@deepseek-ai"
New-Item -ItemType Directory -Path $nested -Force | Out-Null
foreach ($p in @("cordis", "schemastery", "cosmokit", "dsh-typert-protocol")) {
  $link = Join-Path $nested $p
  $item = Get-Item $link -Force -ErrorAction SilentlyContinue
  if ($item) {
    # 旧 junction（可能指向 profile 根或旧 tmp\cordis-pkg）先摘掉；只删链接本身不删目标
    if ($item.LinkType) { $item.Delete() } else { Remove-Item $link -Recurse -Force }
  }
  New-Item -ItemType Junction -Path $link -Target (Join-Path $vendor $p) | Out-Null
  "JUNCTION: @deepseek-ai\$p -> tmp\vendor\$p"
}

# 4) 自检：字节一致
& $PSCommandPath -Verify -Profile $Profile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
"NEXT: plugin_manager set_bundle @matrixfu/skill-set-manager enabled=false → true，然后浏览器硬刷新"