# 构建原生桌面宿主
#
# 产物落到 resources/native/QFrame.DesktopHost.exe，由 electron-builder 的
# extraResources 带入安装包（打包后路径为 process.resourcesPath/native/）。
# 产物是生成物，不进版本库；发布前需先跑一次本脚本。
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$output = Join-Path $here '..\..\resources\native'

Write-Host "构建 QFrame.DesktopHost → $output"
dotnet publish "$here\QFrame.DesktopHost.csproj" `
  -c Release `
  -r win-x64 `
  --self-contained true `
  -p:PublishSingleFile=true `
  -p:EnableCompressionInSingleFile=true `
  -o $output

if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败，退出码 $LASTEXITCODE" }

$exe = Join-Path $output 'QFrame.DesktopHost.exe'
if (-not (Test-Path $exe)) { throw "没有产出 $exe" }

Write-Host "自检："
& $exe --selftest
if ($LASTEXITCODE -ne 0) { throw "宿主自检失败" }
Write-Host "完成：$exe"
