// 动作分发与实现（P0：不含 UIA，UIA 仍走 PowerShell 通道）
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using System.Windows.Forms;

namespace QFrame.DesktopHost;

internal static class Actions
{
    /** UIA 服务：宿主常驻，元素句柄与快照都留在本进程内 */
    private static readonly UiaService Uia = new();

    /** 后台静默模式：为 true 时任何需要前台/真实注入的动作都直接拒绝（跨层硬保险） */
    public static bool BackgroundMode { get; set; }

    private static readonly HashSet<string> ForegroundOnly = new(StringComparer.OrdinalIgnoreCase)
    {
        "input.move", "input.click", "input.drag", "input.scroll", "input.type", "input.hotkey", "window.focus",
    };

    public static JsonObject Execute(string action, JsonObject args)
    {
        if (BackgroundMode && ForegroundOnly.Contains(action))
        {
            throw new ActionException("NEEDS_FOREGROUND",
                $"当前为后台静默模式，{action} 会抢占焦点或注入真实鼠标键盘，已拒绝；后台请改用 uia.invoke / uia.scroll / uia.postkey");
        }
        return action switch
        {
            "sys.capabilities" => Capabilities(),
            "sys.info" => Info(),
            "sys.idle" => new JsonObject { ["ok"] = true, ["idleMs"] = Native.IdleMs(), ["background"] = BackgroundMode },
            "screen.capture" => Capture(args),
            "input.move" => Move(args),
            "input.click" => Click(args),
            "input.drag" => Drag(args),
            "input.scroll" => Scroll(args),
            "input.type" => TypeText(args),
            "input.hotkey" => Hotkey(args),
            "window.list" => WindowList(),
            "window.focus" => WindowFocus(args),
            "window.close" => WindowClose(args),
            "app.launch" => Launch(args),
            "uia.observe" => Uia.Observe(args),
            "uia.tree" => Uia.Tree(args),
            "uia.find" => Uia.Find(args),
            "uia.invoke" => Uia.Invoke(args),
            "uia.scroll" => Uia.Scroll(args),
            "uia.postkey" => PostKey(args),
            "clipboard.read" => new JsonObject { ["text"] = Clipboard.ContainsText() ? Clipboard.GetText() : string.Empty },
            "clipboard.write" => ClipboardWrite(args),
            _ => throw new ActionException("UNKNOWN_ACTION", $"未知动作：{action}"),
        };
    }

    /** 后台动作结束后把前台还原：有些应用的 UIA 实现会顺手把自己的窗口激活，用户会发现窗口被顶掉 */
    public static void RestoreForeground(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return;
        if (Native.GetForegroundWindow() == hWnd) return;
        // 只用 SetForegroundWindow：BringToForeground 会 AttachThreadInput，
        // 那会把用户前台线程的输入队列挂到我们线程上，正好在用户打字时吞键
        Native.SetForegroundWindow(hWnd);
    }

    /** 只有写类动作才可能改变前台；读操作不去碰前台，避免无谓的焦点操作 */
    private static readonly HashSet<string> MayActivate = new(StringComparer.OrdinalIgnoreCase)
    {
        "uia.invoke", "uia.postkey", "uia.scroll", "window.close", "app.launch", "clipboard.write",
    };

    public static bool ShouldRestoreForeground(string action) => MayActivate.Contains(action);

    private static JsonObject Capabilities() => new()
    {
        ["platform"] = "win32",
        ["uia"] = true,
        ["ocr"] = false,
        ["sendinput"] = true,
        ["clipboard"] = true,
        ["background"] = BackgroundMode,
        ["hostVersion"] = "1.1.0",
    };

    /** 后台投递按键：进步到控件原生 hwnd，不进系统输入队列，理论上不干扰用户 */
    private static JsonObject PostKey(JsonObject args)
    {
        var spec = Str(args, "keys") ?? throw new ActionException("BAD_ARGS", "缺少 keys");
        var target = Uia.NativeHandleOf(args, Int(args, "hwnd", 0));
        if (target == IntPtr.Zero)
        {
            throw new ActionException("UNSUPPORTED_IN_HOST",
                "控件没有原生窗口句柄，无法后台投递按键（UWP / Chromium 系应用常见）");
        }
        var (modifiers, key) = ParseHotkey(spec);
        foreach (var vk in modifiers) Native.PostMessage(target, Native.WM_KEYDOWN, (IntPtr)vk, IntPtr.Zero);
        Native.PostMessage(target, Native.WM_KEYDOWN, (IntPtr)key, IntPtr.Zero);
        Native.PostMessage(target, Native.WM_KEYUP, (IntPtr)key, IntPtr.Zero);
        for (var i = modifiers.Count - 1; i >= 0; i--) Native.PostMessage(target, Native.WM_KEYUP, (IntPtr)modifiers[i], IntPtr.Zero);
        return new JsonObject
        {
            ["ok"] = true,
            ["keys"] = spec,
            ["target"] = target.ToInt64(),
            ["background"] = true,
        };
    }

    /** 启动应用：只接受可执行文件路径或已注册的应用名（shell 解析） */
    private static JsonObject Launch(JsonObject args)
    {
        var target = Str(args, "path") ?? Str(args, "app");
        if (string.IsNullOrWhiteSpace(target)) throw new ActionException("BAD_ARGS", "缺少 path 或 app");
        var arguments = Str(args, "args") ?? string.Empty;
        try
        {
            var info = arguments.Length > 0
                ? Process.Start(new ProcessStartInfo(target, arguments) { UseShellExecute = true })
                : Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            return new JsonObject { ["ok"] = true, ["pid"] = info?.Id ?? 0, ["target"] = target };
        }
        catch (Exception err)
        {
            throw new ActionException("LAUNCH_FAILED", err.Message);
        }
    }

    private static JsonObject Info()
    {
        Native.GetCursorPos(out var cursor);
        var fg = Native.GetForegroundWindow();
        Native.GetWindowThreadProcessId(fg, out var pid);
        return new JsonObject
        {
            ["ok"] = true,
            ["cursor"] = new JsonObject { ["x"] = cursor.X, ["y"] = cursor.Y },
            ["screen"] = new JsonObject
            {
                ["x"] = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN),
                ["y"] = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
                ["w"] = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN),
                ["h"] = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN),
            },
            ["foreground"] = new JsonObject
            {
                ["hwnd"] = fg.ToInt64(),
                ["pid"] = pid,
                ["title"] = Native.TitleOf(fg),
                ["process"] = ProcessNameOf(pid),
            },
            ["displays"] = Monitors(),
        };
    }

    private static JsonArray Monitors()
    {
        var list = new JsonArray();
        Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr monitor, IntPtr _, ref Native.RECT _, IntPtr _) =>
        {
            var info = new Native.MONITORINFO { cbSize = Marshal.SizeOf<Native.MONITORINFO>() };
            if (Native.GetMonitorInfo(monitor, ref info))
            {
                list.Add(new JsonObject
                {
                    ["x"] = info.rcMonitor.Left,
                    ["y"] = info.rcMonitor.Top,
                    ["w"] = info.rcMonitor.Right - info.rcMonitor.Left,
                    ["h"] = info.rcMonitor.Bottom - info.rcMonitor.Top,
                    ["primary"] = (info.dwFlags & 1) == 1,
                });
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }

    private static JsonObject Capture(JsonObject args)
    {
        var path = Str(args, "path") ?? throw new ActionException("BAD_ARGS", "缺少 path");
        var windowHwnd = Int(args, "hwnd", 0);
        int x, y, w, h;
        if (windowHwnd != 0)
        {
            // 指定窗口时只截它的矩形，图更小也更贴合"看这个界面"
            if (!Native.GetWindowRect(new IntPtr(windowHwnd), out var rect)) throw new ActionException("WINDOW_NOT_FOUND", "窗口不存在");
            x = rect.Left;
            y = rect.Top;
            w = rect.Right - rect.Left;
            h = rect.Bottom - rect.Top;
        }
        else
        {
            x = Int(args, "x", Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN));
            y = Int(args, "y", Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN));
            w = Int(args, "w", Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN));
            h = Int(args, "h", Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN));
        }
        if (w <= 0 || h <= 0) throw new ActionException("BAD_ARGS", "截图区域尺寸非法");
        using var bitmap = new Bitmap(w, h);
        using (var graphics = Graphics.FromImage(bitmap))
        {
            graphics.CopyFromScreen(x, y, 0, 0, new Size(w, h));
        }
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        bitmap.Save(path, ImageFormat.Png);
        return new JsonObject
        {
            ["ok"] = true,
            ["path"] = path,
            ["width"] = w,
            ["height"] = h,
            ["bytes"] = new FileInfo(path).Length,
            ["displays"] = Monitors(),
        };
    }

    private static JsonObject Move(JsonObject args)
    {
        Native.SetCursorPos(Int(args, "x", 0), Int(args, "y", 0));
        Native.GetCursorPos(out var cursor);
        return new JsonObject { ["ok"] = true, ["x"] = cursor.X, ["y"] = cursor.Y };
    }

    private static JsonObject Click(JsonObject args)
    {
        var (down, up) = ButtonFlags(Str(args, "button") ?? "left");
        var count = Math.Clamp(Int(args, "count", 1), 1, 3);
        int x, y;
        if (args["elementId"] is not null)
        {
            // 语义点击：坐标由宿主按控件的可见矩形算，模型不用猜像素
            (x, y) = Uia.CenterOf(args, Int(args, "hwnd", 0));
        }
        else
        {
            x = Int(args, "x", 0);
            y = Int(args, "y", 0);
        }
        if (Bool(args, "dryRun", false))
        {
            // 只解析语义目标，不移动光标也不点击：门禁与排查用它验证定位是否正确
            return new JsonObject { ["ok"] = true, ["x"] = x, ["y"] = y, ["dryRun"] = true };
        }
        // 语义点击前先把目标窗口顶到前台：坐标是绝对屏幕坐标，被别的窗口盖住就会点错人
        var owner = Int(args, "hwnd", 0);
        if (owner != 0) BringToForeground(new IntPtr(owner));
        Native.SetCursorPos(x, y);
        for (var i = 0; i < count; i++)
        {
            Native.mouse_event(down, 0, 0, 0, IntPtr.Zero);
            Native.mouse_event(up, 0, 0, 0, IntPtr.Zero);
        }
        Native.GetCursorPos(out var cursor);
        return new JsonObject { ["ok"] = true, ["x"] = cursor.X, ["y"] = cursor.Y, ["count"] = count };
    }

    private static JsonObject Drag(JsonObject args)
    {
        var (down, up) = ButtonFlags(Str(args, "button") ?? "left");
        var fromX = Int(args, "fromX", 0);
        var fromY = Int(args, "fromY", 0);
        var toX = Int(args, "toX", 0);
        var toY = Int(args, "toY", 0);
        var duration = Math.Clamp(Int(args, "duration", 300), 60, 5000);
        var steps = Math.Clamp(duration / 15, 4, 60);
        Native.SetCursorPos(fromX, fromY);
        Native.mouse_event(down, 0, 0, 0, IntPtr.Zero);
        for (var i = 1; i <= steps; i++)
        {
            Native.SetCursorPos(fromX + (toX - fromX) * i / steps, fromY + (toY - fromY) * i / steps);
            Thread.Sleep(Math.Max(1, duration / steps));
        }
        Native.mouse_event(up, 0, 0, 0, IntPtr.Zero);
        return new JsonObject { ["ok"] = true, ["fromX"] = fromX, ["fromY"] = fromY, ["toX"] = toX, ["toY"] = toY };
    }

    private static JsonObject Scroll(JsonObject args)
    {
        int x, y;
        if (args["elementId"] is not null)
        {
            (x, y) = Uia.CenterOf(args, Int(args, "hwnd", 0));
            var owner = Int(args, "hwnd", 0);
            if (owner != 0) BringToForeground(new IntPtr(owner));
        }
        else
        {
            x = Int(args, "x", 0);
            y = Int(args, "y", 0);
        }
        Native.SetCursorPos(x, y);
        var delta = Int(args, "delta", 120);
        Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)delta), IntPtr.Zero);
        return new JsonObject { ["ok"] = true, ["delta"] = delta };
    }

    private static JsonObject TypeText(JsonObject args)
    {
        var text = Str(args, "text") ?? throw new ActionException("BAD_ARGS", "缺少 text");
        // 带了 hwnd 就先把目标窗口顶到前台：否则文本会打进当前前台应用里
        var hwnd = Int(args, "hwnd", 0);
        if (hwnd != 0) BringToForeground(new IntPtr(hwnd));
        if (args["elementId"] is not null)
        {
            // 先聚焦目标控件，再注入文本，避免打到上一个前台窗口
            Uia.FocusById(args, Int(args, "hwnd", 0));
            Thread.Sleep(60);
        }
        foreach (var ch in text)
        {
            if (ch == '\n')
            {
                Native.SendInputs(Native.Key(0x0D, false), Native.Key(0x0D, true));
                continue;
            }
            if (ch == '\r') continue;
            Native.SendInputs(Native.Unicode(ch, false), Native.Unicode(ch, true));
        }
        return new JsonObject { ["ok"] = true, ["length"] = text.Length };
    }

    private static JsonObject Hotkey(JsonObject args)
    {
        var spec = Str(args, "keys") ?? throw new ActionException("BAD_ARGS", "缺少 keys");
        // 组合键发给前台窗口：带 hwnd 时先切过去，避免把 ctrl+l 这类键发到别的应用
        var hwnd = Int(args, "hwnd", 0);
        if (hwnd != 0) BringToForeground(new IntPtr(hwnd));
        var (modifiers, key) = ParseHotkey(spec);
        var downs = new List<Native.INPUT>();
        foreach (var vk in modifiers) downs.Add(Native.Key(vk, false));
        downs.Add(Native.Key(key, false));
        Native.SendInputs(downs.ToArray());
        var ups = new List<Native.INPUT> { Native.Key(key, true) };
        for (var i = modifiers.Count - 1; i >= 0; i--) ups.Add(Native.Key(modifiers[i], true));
        Native.SendInputs(ups.ToArray());
        return new JsonObject { ["ok"] = true, ["keys"] = spec };
    }

    private static JsonObject WindowList()
    {
        var windows = new JsonArray();
        var foreground = Native.GetForegroundWindow();
        Native.EnumWindows((hWnd, _) =>
        {
            // 与 PowerShell 通道口径对齐：每个进程只报它的主窗口，避免同一应用多开重复计数
            if (!Native.IsWindowVisible(hWnd)) return true;
            var title = Native.TitleOf(hWnd);
            if (string.IsNullOrWhiteSpace(title)) return true;
            Native.GetWindowThreadProcessId(hWnd, out var pid);
            var process = ProcessNameOf(pid);
            try
            {
                using var instance = Process.GetProcessById((int)pid);
                if (instance.MainWindowHandle != hWnd) return true;
            }
            catch
            {
                return true;
            }
            Native.GetWindowRect(hWnd, out var rect);
            windows.Add(new JsonObject
            {
                ["hwnd"] = hWnd.ToInt64(),
                ["title"] = title,
                ["pid"] = pid,
                ["x"] = rect.Left,
                ["y"] = rect.Top,
                ["w"] = rect.Right - rect.Left,
                ["h"] = rect.Bottom - rect.Top,
                ["foreground"] = hWnd == foreground,
                ["process"] = process,
                ["class"] = Native.ClassOf(hWnd),
                ["minimized"] = Native.IsIconic(hWnd),
            });
            return true;
        }, IntPtr.Zero);
        return new JsonObject { ["ok"] = true, ["windows"] = windows, ["count"] = windows.Count };
    }

    private static JsonObject WindowFocus(JsonObject args)
    {
        var hWnd = ResolveWindow(args);
        BringToForeground(hWnd);
        return new JsonObject
        {
            ["ok"] = true,
            ["hwnd"] = hWnd.ToInt64(),
            ["title"] = Native.TitleOf(hWnd),
            // 前台锁会让 SetForegroundWindow 静默失败，调用方必须按这个字段判断是否真的切过去了
            ["foreground"] = Native.GetForegroundWindow() == hWnd,
        };
    }

    /** 真正把窗口顶到前台：逐级升级手段并核验，避免「返回 ok 但根本没切过去」 */
    private static bool BringToForeground(IntPtr hWnd)
    {
        if (Native.GetForegroundWindow() == hWnd) return true;
        if (Native.IsIconic(hWnd)) Native.ShowWindow(hWnd, Native.SW_RESTORE);
        Native.BringWindowToTop(hWnd);
        Native.SetForegroundWindow(hWnd);
        if (Native.GetForegroundWindow() == hWnd) return true;

        // 经典做法：把本线程输入分别挂到前台线程与目标线程上，再抢一次
        var foreground = Native.GetForegroundWindow();
        var fgThread = Native.GetWindowThreadProcessId(foreground, out _);
        var targetThread = Native.GetWindowThreadProcessId(hWnd, out _);
        var self = Native.GetCurrentThreadId();
        Native.AttachThreadInput(self, fgThread, true);
        Native.AttachThreadInput(self, targetThread, true);
        Native.BringWindowToTop(hWnd);
        Native.SetForegroundWindow(hWnd);
        Native.SetFocus(hWnd);
        Native.AttachThreadInput(self, targetThread, false);
        Native.AttachThreadInput(self, fgThread, false);
        if (Native.GetForegroundWindow() == hWnd) return true;

        Native.SwitchToThisWindow(hWnd, true);
        if (Native.GetForegroundWindow() == hWnd) return true;

        // 最后手段：Windows 只让「刚收到输入」的进程抢前台，用一次无害的 ALT 轻敲解锁
        Native.SendInputs(Native.Key(0x12, false), Native.Key(0x12, true));
        Native.SetForegroundWindow(hWnd);
        return Native.GetForegroundWindow() == hWnd;
    }

    private static JsonObject WindowClose(JsonObject args)
    {
        var hWnd = ResolveWindow(args);
        var ok = Native.PostMessage(hWnd, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        return new JsonObject { ["ok"] = ok, ["hwnd"] = hWnd.ToInt64() };
    }

    private static JsonObject ClipboardWrite(JsonObject args)
    {
        var text = Str(args, "text") ?? string.Empty;
        Clipboard.SetText(text);
        return new JsonObject { ["ok"] = true, ["length"] = text.Length };
    }

    private static IntPtr ResolveWindow(JsonObject args)
    {
        if (long.TryParse(Str(args, "hwnd"), out var hwnd) && hwnd != 0) return new IntPtr(hwnd);
        var title = Str(args, "title");
        if (!string.IsNullOrEmpty(title))
        {
            var found = IntPtr.Zero;
            Native.EnumWindows((hWnd, _) =>
            {
                if (!Native.IsWindowVisible(hWnd)) return true;
                if (Native.TitleOf(hWnd).Contains(title, StringComparison.OrdinalIgnoreCase))
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            if (found != IntPtr.Zero) return found;
        }
        throw new ActionException("WINDOW_NOT_FOUND", "没有匹配的窗口");
    }

    private static (uint Down, uint Up) ButtonFlags(string button) => button.ToLowerInvariant() switch
    {
        "right" => (Native.MOUSEEVENTF_RIGHTDOWN, Native.MOUSEEVENTF_RIGHTUP),
        "middle" => (Native.MOUSEEVENTF_MIDDLEDOWN, Native.MOUSEEVENTF_MIDDLEUP),
        _ => (Native.MOUSEEVENTF_LEFTDOWN, Native.MOUSEEVENTF_LEFTUP),
    };

    private static readonly Dictionary<string, ushort> NamedKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["enter"] = 0x0D, ["tab"] = 0x09, ["esc"] = 0x1B, ["space"] = 0x20,
        ["backspace"] = 0x08, ["delete"] = 0x2E, ["insert"] = 0x2D,
        ["home"] = 0x24, ["end"] = 0x23, ["pageup"] = 0x21, ["pagedown"] = 0x22,
        ["left"] = 0x25, ["up"] = 0x26, ["right"] = 0x27, ["down"] = 0x28,
    };

    private static (List<ushort> Modifiers, ushort Key) ParseHotkey(string spec)
    {
        var modifiers = new List<ushort>();
        ushort key = 0;
        foreach (var raw in spec.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            switch (raw.ToLowerInvariant())
            {
                case "ctrl":
                case "control":
                    modifiers.Add(0x11);
                    break;
                case "shift":
                    modifiers.Add(0x10);
                    break;
                case "alt":
                    modifiers.Add(0x12);
                    break;
                case "win":
                    modifiers.Add(0x5B);
                    break;
                default:
                    key = raw.Length == 1
                        ? char.ToUpperInvariant(raw[0]) is >= 'A' and <= 'Z' or >= '0' and <= '9'
                            ? (ushort)char.ToUpperInvariant(raw[0])
                            : throw new ActionException("BAD_ARGS", $"不支持的按键：{raw}")
                        : NamedKeys.TryGetValue(raw, out var named)
                            ? named
                            : raw.ToLowerInvariant() is { Length: >= 2 and <= 3 } f && f[0] == 'f' && int.TryParse(f[1..], out var n) && n is >= 1 and <= 24
                                ? (ushort)(0x70 + n - 1)
                                : throw new ActionException("BAD_ARGS", $"不支持的按键：{raw}");
                    break;
            }
        }
        if (key == 0) throw new ActionException("BAD_ARGS", "缺少主键");
        return (modifiers, key);
    }

    private static string ProcessNameOf(uint pid)
    {
        try
        {
            using var process = Process.GetProcessById((int)pid);
            return process.ProcessName;
        }
        catch
        {
            return string.Empty;
        }
    }

    private static string? Str(JsonObject args, string key) => args[key]?.ToString();

    private static int Int(JsonObject args, string key, int fallback)
    {
        var node = args[key];
        if (node is null) return fallback;
        return int.TryParse(node.ToString(), out var value) ? value : fallback;
    }

    private static bool Bool(JsonObject args, string key, bool fallback)
    {
        var node = args[key];
        if (node is null) return fallback;
        return bool.TryParse(node.ToString(), out var value) ? value : fallback;
    }
}
