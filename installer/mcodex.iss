; Inno Setup 编译此脚本，产出 QuanFrame-setup.exe 安装程序（CLI 单文件版）
; 可执行文件名保持 mcodex.exe，与 scripts/build.mjs 的产物一致
#define MyAppName "全帧引擎"
#define MyAppVersion "0.1.0"

[Setup]
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher=全帧引擎 QuanFrame
DefaultDirName={autopf}\QuanFrame
DefaultGroupName=全帧引擎
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=QuanFrame-setup
Compression=lzma2
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
UninstallDisplayIcon={app}\mcodex.exe

[Files]
Source: "..\dist\mcodex.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\全帧引擎"; Filename: "{app}\mcodex.exe"
Name: "{autodesktop}\全帧引擎"; Filename: "{app}\mcodex.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: unchecked

[Run]
Filename: "{app}\mcodex.exe"; Description: "启动全帧引擎"; Flags: postinstall nowait skipifsilent
