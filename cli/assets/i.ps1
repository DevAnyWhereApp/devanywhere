# DevAnyWhere 一条命令安装（Windows）——全程用户态，无需管理员。
# 用法（PowerShell）：irm https://devanywhere.cn/i.ps1 | iex
# 流程：探测平台 → 下载钉版运行环境（sha256 校验）→ 安装 DevAnyWhere → 写自包含启动壳 → 进入登录。
# 钉值与 cli/assets/runtime-manifest.json 同源（测试对拍防漂移）。
# 失败纪律（2026-10-23 大摸底 A4a 根修）：任何一步失败立即中止并如实告知——成功语只在全链路绿后到达，
# 绝不假成功（原脚本安装步崩了仍继续打印成功语）。Windows PowerShell 5.1 下原生命令失败不触发
# $ErrorActionPreference——每个原生调用后必须显式查 $LASTEXITCODE。

$ErrorActionPreference = 'Stop'

$NodeVer = '24.22.1'
$Mirror = "https://registry.npmmirror.com/-/binary/node/v$NodeVer/"
$MirrorFallback = "https://nodejs.org/dist/v$NodeVer/"
# CLI 安装包通道：环境变量 DEVANYWHERE_CLI_TGZ_URL 可覆盖（发布环境注入）；占位缺省不指向任何真实通道
$CliTgz = if ($env:DEVANYWHERE_CLI_TGZ_URL) { $env:DEVANYWHERE_CLI_TGZ_URL } else { 'https://cli-tgz.example.invalid/devanywhere-latest.tgz' }

$DvaHome = Join-Path $env:USERPROFILE '.devanywhere'
$RtRoot = Join-Path $DvaHome 'runtime'
$TmpDir = Join-Path $DvaHome '.tmp-install'

Write-Host ''
Write-Host '正在为你准备 DevAnyWhere（约 1 分钟，无需管理员）…'

if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  Write-Host "这台电脑的系统（$env:PROCESSOR_ARCHITECTURE）暂时不在支持列表里——目前支持 64 位 Windows。"
  Write-Host '如果你认为这里不该出现这个提示，请在手机 App 里「告诉我们」。'
  exit 1
}
$File = "node-v$NodeVer-win-x64.zip"
$Sha = 'd2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5'
$Rt = Join-Path $RtRoot "node-v$NodeVer-win-x64"
$NodeExe = Join-Path $Rt 'node.exe'
$NpmCli = Join-Path $Rt 'node_modules\npm\bin\npm-cli.js'

try {
  if (-not (Test-Path $NodeExe)) {
    New-Item -ItemType Directory -Force -Path $RtRoot, $TmpDir | Out-Null
    $Pkg = Join-Path $TmpDir $File
    Write-Host '下载运行环境…'
    try {
      Invoke-WebRequest -Uri "$Mirror$File" -OutFile $Pkg -TimeoutSec 60
    } catch {
      Write-Host '主镜像暂时不可达，换备用源…'
      Invoke-WebRequest -Uri "$MirrorFallback$File" -OutFile $Pkg -TimeoutSec 60
    }
    Write-Host '校验完整性…'
    $Actual = (Get-FileHash -Algorithm SHA256 $Pkg).Hash.ToLower()
    if ($Actual -ne $Sha) {
      Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
      throw '下载内容校验不符（可能被篡改），已中止。'
    }
    Expand-Archive -Path $Pkg -DestinationPath $RtRoot -Force
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
    Write-Host '✓ 运行环境就绪'
  } else {
    Write-Host '✓ 运行环境就绪（已有，跳过下载）'
  }
  # 步后必答：运行环境双要件就位（node 本体 + 包管理器真身）
  if (-not (Test-Path $NodeExe)) { throw '运行环境不完整（主程序缺失）——请重试。' }
  if (-not (Test-Path $NpmCli)) { throw '运行环境不完整（包管理器缺失）——请重试。' }

  $env:Path = "$Rt;$Rt\bin;$env:Path"
  New-Item -ItemType Directory -Force -Path (Join-Path $DvaHome 'bin') | Out-Null

  Write-Host '安装 DevAnyWhere…'
  # 直指运行环境内的包管理器真身（绝对路径 + 钉版前缀）——不经 shim
  #（原形态 shim 在干净机把前缀解析到用户目录，报模块缺失后脚本仍继续——假成功病灶）
  & $NodeExe $NpmCli install -g --prefix $Rt $CliTgz
  if ($LASTEXITCODE -ne 0) { throw '安装包写入失败（网络或磁盘问题）——请重试。' }
  # 步后必答：本 CLI 包入口真身就位
  $Entry = Join-Path $Rt 'node_modules\@devanywhere\cli\bin\devanywhere.js'
  if (-not (Test-Path $Entry)) { throw '安装包写入了但入口缺失——请重试。' }
  Write-Host '✓ DevAnyWhere 已安装'

  # 自包含启动壳（直指钉版运行环境的 node.exe 与包入口；路径以 %USERPROFILE% / $env:USERPROFILE
  # 占位写入，壳运行时自行展开）：2026-10-23 中文 Windows（用户名含非 ASCII）实证——壳文件内嵌
  # 字面非 ASCII 路径时，cmd 按当前控制台代码页解码（本地终端与远程会话代码页不同），任何固定
  # 编码都不可能通吃；相对化后壳文件纯 ASCII，任何代码页免疫。干净机器（Path 无 node）上的命令从此可跑。
  # 写前先清——旧装机的同名垫片/软链直接覆盖写会误伤目标本体。
  $BinPath = Join-Path $DvaHome 'bin'
  $CmdShim = Join-Path $BinPath 'devanywhere.cmd'
  $PsShim = Join-Path $BinPath 'devanywhere.ps1'
  $RtRel = ".devanywhere\runtime\node-v$NodeVer-win-x64"
  $NodeExeRel = "$RtRel\node.exe"
  $EntryRel = "$RtRel\node_modules\@devanywhere\cli\bin\devanywhere.js"
  $CmdBody = "@echo off`r`nrem DevAnyWhere launcher (auto-generated, do not edit)`r`n`"%USERPROFILE%\$NodeExeRel`" `"%USERPROFILE%\$EntryRel`" %*`r`nexit /b %errorlevel%`r`n"
  $PsBody = "# DevAnyWhere launcher (auto-generated, do not edit)`r`n& `"`$env:USERPROFILE\$NodeExeRel`" `"`$env:USERPROFILE\$EntryRel`" @args`r`nexit `$LASTEXITCODE`r`n"
  # 写前纯 ASCII 闸：相对化失效时宁可炸出也不写坏壳（旧形态 ascii 编码把非 ASCII 静默吞成 ??）
  if (($CmdBody + $PsBody) -match '[^\x00-\x7F]') { throw '启动壳内容未能纯 ASCII 化——请重试；反复出现请在手机 App 里「告诉我们」。' }
  Remove-Item -Force $CmdShim, $PsShim -ErrorAction SilentlyContinue
  Set-Content -Path $CmdShim -Value $CmdBody -Encoding ascii
  Set-Content -Path $PsShim -Value $PsBody -Encoding ascii
  # 步后必答：壳就位 + 壳内指向的真身有效（读回并展开 %USERPROFILE% 逐一路径校验——旧校验只查壳文件存在，坏壳曾通过）
  if (-not (Test-Path $CmdShim)) { throw '启动壳未能就位——请重试。' }
  $CmdExpanded = (Get-Content $CmdShim -Raw).Replace('%USERPROFILE%', $env:USERPROFILE)
  foreach ($ShellTarget in [regex]::Matches($CmdExpanded, '"([^"]+)"') | ForEach-Object { $_.Groups[1].Value }) {
    if (-not (Test-Path $ShellTarget)) { throw "启动壳指向的路径不存在：$ShellTarget——请重试。" }
  }

  # PATH 持久化（用户域，免管理员，幂等——已在 Path 里则不重复追加）：新终端直接能用 devanywhere
  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($UserPath -notlike "*$BinPath*") {
    [Environment]::SetEnvironmentVariable('Path', "$UserPath;$BinPath", 'User')
  }

  # 登录即接入（安装后自动进入登录；经刚写好的启动壳调用——同伴两壳由 install 幂等写入并就位校验）
  & $CmdShim install
  if ($LASTEXITCODE -ne 0) { throw '装机最后一步（登录连接）没走完——装机本身可能已完成；请打开新的 PowerShell 输入 devanywhere 回车继续，或重跑本命令。' }

  Write-Host ''
  Write-Host "以后想用：打开 PowerShell 输入 devanywhere 回车（本次已自动写入用户 Path；如提示找不到命令，用 $DvaHome\bin\devanywhere.cmd）。"
} catch {
  Write-Host ''
  Write-Host "安装没能完成：$($_.Exception.Message)"
  Write-Host '请重试一次；反复出现请在手机 App 里「告诉我们」。'
  exit 1
}
