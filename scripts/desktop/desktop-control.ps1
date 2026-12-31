# 全帧引擎 · 原生桌面控制脚本
# 由主进程 desktopControl.ts 以 -Action 分发调用；stdout 只输出一行 JSON。
# 设计约束：只依赖 Windows 自带 .NET Framework（UIAutomationClient / System.Drawing），不引第三方组件。
param(
  [Parameter(Mandatory = $true)][string]$Action,
  [int]$X = 0, [int]$Y = 0, [int]$W = 0, [int]$H = 0,
  [string]$Path = '',
  [string]$Button = 'left',
  [int]$Count = 1,
  [int]$FromX = 0, [int]$FromY = 0, [int]$ToX = 0, [int]$ToY = 0,
  [int]$Duration = 300,
  [int]$Delta = 0,
  [string]$Text = '',
  [string]$Keys = '',
  [long]$Hwnd = 0,
  [string]$Title = '',
  [int]$Depth = 3,
  [string]$Name = '',
  [string]$AutomationId = '',
  [string]$Type = '',
  [string]$Op = 'invoke',
  [string]$Value = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

if (-not ('QFrame.Native' -as [type])) {
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

namespace QFrame {
  public static class Native {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);

    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;

    /** 按字符逐个下发 Unicode 键值，中文、符号、组合键都走这一条通道 */
    public static void TypeText(string text) {
      foreach (char c in text) {
        if (c == '\n') { TapKey(0x0D); continue; }
        if (c == '\r') continue;
        INPUT[] pair = new INPUT[2];
        pair[0].type = INPUT_KEYBOARD;
        pair[0].u.ki.wVk = 0;
        pair[0].u.ki.wScan = c;
        pair[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
        pair[1] = pair[0];
        pair[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
      }
    }

    public static void TapKey(ushort vk) {
      INPUT[] pair = new INPUT[2];
      pair[0].type = INPUT_KEYBOARD;
      pair[0].u.ki.wVk = vk;
      pair[1] = pair[0];
      pair[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
      SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void KeyDown(ushort vk) {
      INPUT[] one = new INPUT[1];
      one[0].type = INPUT_KEYBOARD;
      one[0].u.ki.wVk = vk;
      SendInput(1, one, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void KeyUp(ushort vk) {
      INPUT[] one = new INPUT[1];
      one[0].type = INPUT_KEYBOARD;
      one[0].u.ki.wVk = vk;
      one[0].u.ki.dwFlags = KEYEVENTF_KEYUP;
      SendInput(1, one, Marshal.SizeOf(typeof(INPUT)));
    }

    public static string WindowTitle(IntPtr h) {
      StringBuilder sb = new StringBuilder(512);
      GetWindowTextW(h, sb, sb.Capacity);
      return sb.ToString();
    }

    /** 仅调用 SetForegroundWindow 会被前台锁拒绝，先附加到当前前台线程再置前 */
    public static bool ForceForeground(IntPtr h) {
      IntPtr fg = GetForegroundWindow();
      uint fgPid;
      uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
      uint selfThread = GetCurrentThreadId();
      bool attached = fgThread != 0 && fgThread != selfThread && AttachThreadInput(selfThread, fgThread, true);
      try {
        if (IsIconic(h)) ShowWindow(h, 9);
        ShowWindow(h, 5);
        BringWindowToTop(h);
        SetFocus(h);
        return SetForegroundWindow(h);
      } finally {
        if (attached) AttachThreadInput(selfThread, fgThread, false);
      }
    }
  }
}
'@
}

[void][QFrame.Native]::SetProcessDPIAware()

$MOUSEEVENTF_LEFTDOWN = 0x0002
$MOUSEEVENTF_LEFTUP = 0x0004
$MOUSEEVENTF_RIGHTDOWN = 0x0008
$MOUSEEVENTF_RIGHTUP = 0x0010
$MOUSEEVENTF_MIDDLEDOWN = 0x0020
$MOUSEEVENTF_MIDDLEUP = 0x0040
$MOUSEEVENTF_WHEEL = 0x0800

function Get-MouseFlags([string]$which) {
  switch ($which) {
    'right' { return @($MOUSEEVENTF_RIGHTDOWN, $MOUSEEVENTF_RIGHTUP) }
    'middle' { return @($MOUSEEVENTF_MIDDLEDOWN, $MOUSEEVENTF_MIDDLEUP) }
    default { return @($MOUSEEVENTF_LEFTDOWN, $MOUSEEVENTF_LEFTUP) }
  }
}

function Read-WindowList {
  $fw = [QFrame.Native]::GetForegroundWindow()
  $items = @()
  foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
    try {
      if ($p.MainWindowHandle -eq 0) { continue }
      if (-not [QFrame.Native]::IsWindowVisible($p.MainWindowHandle)) { continue }
      if ([string]::IsNullOrWhiteSpace($p.MainWindowTitle)) { continue }
      $rect = New-Object QFrame.Native+RECT
      [void][QFrame.Native]::GetWindowRect($p.MainWindowHandle, [ref]$rect)
      $items += @{
        hwnd = [long]$p.MainWindowHandle
        title = $p.MainWindowTitle
        pid = $p.Id
        x = $rect.Left
        y = $rect.Top
        w = $rect.Right - $rect.Left
        h = $rect.Bottom - $rect.Top
        foreground = ($p.MainWindowHandle -eq $fw)
        minimized = [QFrame.Native]::IsIconic($p.MainWindowHandle)
      }
    } catch { }
  }
  return $items
}

function Resolve-Hwnd {
  if ($Hwnd -ne 0) { return [IntPtr]$Hwnd }
  if ([string]::IsNullOrWhiteSpace($Title)) { throw '需要提供 hwnd 或 title' }
  $hit = Read-WindowList | Where-Object { $_.title -like "*$Title*" } | Select-Object -First 1
  if (-not $hit) { throw "没有找到标题包含「$Title」的窗口" }
  return [IntPtr]$hit.hwnd
}

function Get-UiaElement([IntPtr]$handle) {
  return [System.Windows.Automation.AutomationElement]::FromHandle($handle)
}

function Find-UiaNodes([IntPtr]$handle, [string]$matchName, [string]$matchId, [string]$matchType, [int]$limit = 40) {
  $root = Get-UiaElement $handle
  $hits = @()
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue(@{ el = $root; depth = 0 })
  while ($queue.Count -gt 0 -and $hits.Count -lt $limit) {
    # 现代 UWP/XAML 窗口的 UIA 树可能极慢，超过 2.5 秒就带着已有结果返回
    if ($watch.ElapsedMilliseconds -gt 2500) { break }
    $node = $queue.Dequeue()
    $el = $node.el
    $current = $el.Current
    $typeName = ''
    try { $typeName = $current.ControlType.ProgrammaticName -replace '^ControlType\.', '' } catch { }
    $okName = [string]::IsNullOrWhiteSpace($matchName) -or ($current.Name -like "*$matchName*")
    $okId = [string]::IsNullOrWhiteSpace($matchId) -or ($current.AutomationId -eq $matchId)
    $okType = [string]::IsNullOrWhiteSpace($matchType) -or ($typeName -eq $matchType)
    if (($matchName -or $matchId -or $matchType) -and $okName -and $okId -and $okType) {
      $r = $current.BoundingRectangle
      $hits += @{
        name = $current.Name
        type = $typeName
        automationId = $current.AutomationId
        enabled = $current.IsEnabled
        rect = @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
        element = $el
      }
    }
    if ($node.depth -lt $Depth) {
      $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $child = $walker.GetFirstChild($el)
      while ($child -ne $null -and $queue.Count -lt 400) {
        $queue.Enqueue(@{ el = $child; depth = $node.depth + 1 })
        $child = $walker.GetNextSibling($child)
      }
    }
  }
  return $hits
}

function Write-Result($payload) {
  if ($null -eq $payload) { $payload = @{ ok = $true } }
  if (-not $payload.ContainsKey('ok')) { $payload['ok'] = $true }
  [Console]::Out.Write(($payload | ConvertTo-Json -Depth 8 -Compress))
}

try {
  switch ($Action) {

    'sys.info' {
      $displays = @()
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $displays += @{
          id = $s.DeviceName
          primary = $s.Primary
          x = $s.Bounds.X; y = $s.Bounds.Y
          width = $s.Bounds.Width; height = $s.Bounds.Height
        }
      }
      $pt = New-Object QFrame.Native+POINT
      [void][QFrame.Native]::GetCursorPos([ref]$pt)
      Write-Result @{ ok = $true; displays = $displays; cursor = @{ x = $pt.X; y = $pt.Y }; screenCount = $displays.Count }
    }

    'screen.capture' {
      if ([string]::IsNullOrWhiteSpace($Path)) { throw '缺少输出路径' }
      $primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      if ($W -le 0) { $W = $primary.Width }
      if ($H -le 0) { $H = $primary.Height }
      if ($X -eq 0 -and $Y -eq 0) { $X = $primary.X; $Y = $primary.Y }
      $dir = Split-Path -Parent $Path
      if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      $bmp = New-Object System.Drawing.Bitmap $W, $H
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($X, $Y, 0, 0, $bmp.Size)
      $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      $displays = @()
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $displays += @{ id = $s.DeviceName; primary = $s.Primary; x = $s.Bounds.X; y = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height }
      }
      Write-Result @{ ok = $true; path = $Path; width = $W; height = $H; displays = $displays }
    }

    'input.move' {
      [void][QFrame.Native]::SetCursorPos($X, $Y)
      $pt = New-Object QFrame.Native+POINT
      [void][QFrame.Native]::GetCursorPos([ref]$pt)
      Write-Result @{ ok = $true; x = $pt.X; y = $pt.Y; targetX = $X; targetY = $Y }
    }

    'input.click' {
      $flags = Get-MouseFlags $Button
      [void][QFrame.Native]::SetCursorPos($X, $Y)
      for ($i = 0; $i -lt [Math]::Max(1, $Count); $i++) {
        [QFrame.Native]::mouse_event([uint32]$flags[0], 0, 0, 0, [IntPtr]::Zero)
        [QFrame.Native]::mouse_event([uint32]$flags[1], 0, 0, 0, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 40
      }
      Write-Result @{ ok = $true; x = $X; y = $Y; button = $Button; count = [Math]::Max(1, $Count) }
    }

    'input.drag' {
      $flags = Get-MouseFlags $Button
      $steps = [Math]::Max(8, [int]($Duration / 16))
      [void][QFrame.Native]::SetCursorPos($FromX, $FromY)
      Start-Sleep -Milliseconds 40
      [QFrame.Native]::mouse_event([uint32]$flags[0], 0, 0, 0, [IntPtr]::Zero)
      for ($i = 1; $i -le $steps; $i++) {
        $nx = [int]($FromX + ($ToX - $FromX) * $i / $steps)
        $ny = [int]($FromY + ($ToY - $FromY) * $i / $steps)
        [void][QFrame.Native]::SetCursorPos($nx, $ny)
        Start-Sleep -Milliseconds ([Math]::Max(4, [int]($Duration / $steps)))
      }
      [QFrame.Native]::mouse_event([uint32]$flags[1], 0, 0, 0, [IntPtr]::Zero)
      Write-Result @{ ok = $true; from = @{ x = $FromX; y = $FromY }; to = @{ x = $ToX; y = $ToY } }
    }

    'input.scroll' {
      [void][QFrame.Native]::SetCursorPos($X, $Y)
      [QFrame.Native]::mouse_event([uint32]$MOUSEEVENTF_WHEEL, 0, 0, [uint32]$Delta, [IntPtr]::Zero)
      Write-Result @{ ok = $true; delta = $Delta }
    }

    'input.type' {
      if ([string]::IsNullOrEmpty($Text)) { throw '输入文本为空' }
      # 带 Hwnd 时先切前台：否则文本会打进当前前台应用里
      if ($Hwnd -ne 0) { [void][QFrame.Native]::ForceForeground([IntPtr]$Hwnd) }
      [QFrame.Native]::TypeText($Text)
      Write-Result @{ ok = $true; length = $Text.Length }
    }

    'input.hotkey' {
      if ([string]::IsNullOrWhiteSpace($Keys)) { throw '缺少组合键' }
      if ($Hwnd -ne 0) { [void][QFrame.Native]::ForceForeground([IntPtr]$Hwnd) }
      $map = @{ 'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'enter' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'space' = 0x20; 'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27 }
      $parts = $Keys.ToLower().Split('+') | Where-Object { $_ -ne '' }
      $vkList = @()
      foreach ($part in $parts) {
        $key = $part.Trim()
        if ($map.ContainsKey($key)) { $vkList += [uint16]$map[$key] }
        elseif ($key.Length -eq 1) { $vkList += [uint16][char]::ToUpper($key[0]) }
        else { throw "无法识别的按键：$key" }
      }
      foreach ($vk in $vkList) { [QFrame.Native]::KeyDown($vk) }
      [array]::Reverse($vkList)
      foreach ($vk in $vkList) { [QFrame.Native]::KeyUp($vk) }
      Write-Result @{ ok = $true; keys = $Keys }
    }

    'window.list' {
      $list = Read-WindowList | Sort-Object { -not $_.foreground }, { $_.title }
      Write-Result @{ ok = $true; count = $list.Count; windows = $list }
    }

    'window.focus' {
      $handle = Resolve-Hwnd
      [void][QFrame.Native]::ForceForeground($handle)
      Start-Sleep -Milliseconds 220
      $foreground = ([QFrame.Native]::GetForegroundWindow() -eq $handle)
      Write-Result @{ ok = $foreground; hwnd = [long]$handle; title = [QFrame.Native]::WindowTitle($handle); foreground = $foreground }
    }

    'window.close' {
      $handle = Resolve-Hwnd
      $procId = 0
      [void][QFrame.Native]::GetWindowThreadProcessId($handle, [ref]$procId)
      if ($procId -gt 0) {
        $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($proc) { [void]$proc.CloseMainWindow() }
      }
      Write-Result @{ ok = $true; hwnd = [long]$handle }
    }

    'uia.tree' {
      $handle = Resolve-Hwnd
      $root = Get-UiaElement $handle
      $nodes = @()
      $watch = [System.Diagnostics.Stopwatch]::StartNew()
      $queue = New-Object System.Collections.Queue
      $queue.Enqueue(@{ el = $root; depth = 0 })
      while ($queue.Count -gt 0 -and $nodes.Count -lt 200) {
        if ($watch.ElapsedMilliseconds -gt 2500) { break }
        $node = $queue.Dequeue()
        $current = $node.el.Current
        $typeName = ''
        try { $typeName = $current.ControlType.ProgrammaticName -replace '^ControlType\.', '' } catch { }
        $r = $current.BoundingRectangle
        $nodes += @{
          name = $current.Name; type = $typeName; automationId = $current.AutomationId
          enabled = $current.IsEnabled; depth = $node.depth
          rect = @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
        }
        if ($node.depth -lt $Depth) {
          $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
          $child = $walker.GetFirstChild($node.el)
          while ($child -ne $null -and $queue.Count -lt 400) {
            $queue.Enqueue(@{ el = $child; depth = $node.depth + 1 })
            $child = $walker.GetNextSibling($child)
          }
        }
      }
      Write-Result @{ ok = $true; count = $nodes.Count; nodes = $nodes }
    }

    'uia.find' {
      $handle = Resolve-Hwnd
      $hits = @(Find-UiaNodes $handle $Name $AutomationId $Type)
      $items = @()
      foreach ($hit in $hits) {
        $items += @{ name = $hit.name; type = $hit.type; automationId = $hit.automationId; enabled = $hit.enabled; rect = $hit.rect }
      }
      Write-Result @{ ok = $true; count = $items.Count; hits = $items }
    }

    'uia.invoke' {
      $handle = Resolve-Hwnd
      # 单条命中会被 PowerShell 拆成哈希表本身，这里强制包成数组再取第一条
      $hits = @(Find-UiaNodes $handle $Name $AutomationId $Type 1)
      if ($hits.Count -eq 0) { throw '没有找到匹配的界面元素' }
      $el = $hits[0].element
      switch ($Op) {
        'setValue' {
          $pattern = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
            $pattern.SetValue($Value)
            Write-Result @{ ok = $true; name = $hits[0].name; value = $Value }
          } else { throw '该元素不支持写入' }
        }
        'getText' {
          $pattern = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
            Write-Result @{ ok = $true; name = $hits[0].name; value = $pattern.Current.Value }
          } else {
            Write-Result @{ ok = $true; name = $hits[0].name; value = $hits[0].element.Current.Name }
          }
        }
        default {
          $pattern = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
            Write-Result @{ ok = $true; name = $hits[0].name; op = 'invoke' }
          } else { throw '该元素不支持点击（无 Invoke 模式）' }
        }
      }
    }

    'clipboard.read' {
      $t = [System.Windows.Forms.Clipboard]::GetText()
      Write-Result @{ ok = $true; text = $t }
    }

    'clipboard.write' {
      [System.Windows.Forms.Clipboard]::SetText($Text)
      Write-Result @{ ok = $true; length = $Text.Length }
    }

    default { throw "未知动作：$Action" }
  }
} catch {
  $payload = @{ ok = $false; error = $_.Exception.Message }
  [Console]::Out.Write(($payload | ConvertTo-Json -Depth 4 -Compress))
}
