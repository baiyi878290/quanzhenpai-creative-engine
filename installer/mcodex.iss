; Inno Setup 编译此脚本，产出 mcodex-setup.exe 安装程序
#define MyAppName "mCodex"
#define MyAppVersion "0.1.0"

[Setup]
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher=mCodex
DefaultDirName={autopf}\mCodex
DefaultGroupName=mCodex
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=mcodex-setup
Compression=lzma2
SolidCompression=yes
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
UninstallDisplayIcon={app}\mcodex.exe

[Files]
Source: "..\dist\mcodex.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\mCodex"; Filename: "{app}\mcodex.exe"
Name: "{autodesktop}\mCodex"; Filename: "{app}\mcodex.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: unchecked

[Run]
Filename: "{app}\mcodex.exe"; Description: "启动 mCodex"; Flags: postinstall nowait skipifsilent
