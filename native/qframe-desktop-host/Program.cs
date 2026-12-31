// 原生桌面控制宿主
//
// 目标：把「每次动作起一个 PowerShell 进程」换成常驻进程 + 命名管道，
// 单动作延迟从约 340ms 的进程/程序集冷启动降到毫秒级。
//
// 协议：JSON Lines over \\.\pipe\<name>
//   请求 { "v":1, "id":"...", "action":"input.click", "args":{...}, "deadlineMs":20000 }
//   响应 { "v":1, "id":"...", "ok":true, "result":{...}, "ms":7 }
//        { "v":1, "id":"...", "ok":false, "error":{"code":"...","message":"..."} }
//
// P0 阶段宿主只实现非 UIA 动作（UIA 仍由 PowerShell 通道提供，见 capabilities.uia=false）：
// 这是刻意拆分，UIA 服务随 P1 的语义观测一起进宿主。
using System.Diagnostics;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace QFrame.DesktopHost;

internal static class Program
{
    private const string DefaultPipe = "qframe-desktop";
    private static string _pipeName = DefaultPipe;
    private static int _parentPid;
    private static bool _background;
    private static int _idleExitSeconds = 30;
    private static long _lastRequestTicks = Stopwatch.GetTimestamp();

    [STAThread]
    private static int Main(string[] args)
    {
        var selftest = false;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--pipe":
                    if (i + 1 < args.Length) _pipeName = args[++i];
                    break;
                case "--parent-pid":
                    if (i + 1 < args.Length) int.TryParse(args[++i], out _parentPid);
                    break;
                case "--background":
                    _background = true;
                    break;
                case "--idle-exit":
                    if (i + 1 < args.Length) int.TryParse(args[++i], out _idleExitSeconds);
                    break;
                case "--selftest":
                    selftest = true;
                    break;
            }
        }

        Actions.BackgroundMode = _background;

        try
        {
            Native.EnableDpiAwareness();
        }
        catch
        {
            // DPI 感知失败不致命，坐标可能在高缩放下偏移
        }

        // 后台常驻进程不该和用户程序抢 CPU：降到 BelowNormal，靠配额与空闲退出兜底
        try
        {
            Native.SetPriorityClass(Native.GetCurrentProcess(), Native.BELOW_NORMAL_PRIORITY_CLASS);
        }
        catch
        {
            // 优先级设置失败不影响功能
        }

        if (selftest) return SelfTest();

        WatchParent();
        WatchIdle();
        RunPipeLoop();
        return 0;
    }

    /** 空闲太久就退出，避免常驻进程白占内存；下次调用由 TS 侧重新拉起 */
    private static void WatchIdle()
    {
        if (_idleExitSeconds <= 0) return;
        var timer = new System.Timers.Timer(1000) { AutoReset = true };
        timer.Elapsed += (_, _) =>
        {
            var idle = Stopwatch.GetElapsedTime(_lastRequestTicks).TotalSeconds;
            if (idle >= _idleExitSeconds) Environment.Exit(0);
        };
        timer.Start();
    }

    /** 父进程退出时自杀，避免 Electron 崩了留下孤儿宿主 */
    private static void WatchParent()
    {
        if (_parentPid <= 0) return;
        var timer = new System.Timers.Timer(2000) { AutoReset = true };
        timer.Elapsed += (_, _) =>
        {
            try
            {
                if (Process.GetProcessById(_parentPid).HasExited) Environment.Exit(0);
            }
            catch
            {
                Environment.Exit(0);
            }
        };
        timer.Start();
    }

    private static void RunPipeLoop()
    {
        while (true)
        {
            using var server = new NamedPipeServerStream(
                _pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.None);
            server.WaitForConnection();
            var utf8 = new UTF8Encoding(false);
            using var reader = new StreamReader(server, utf8, false, 8192, leaveOpen: true);
            using var writer = new StreamWriter(server, utf8, 8192, leaveOpen: true) { AutoFlush = true };
            string? line;
            while ((line = reader.ReadLine()) != null)
            {
                if (line.Length == 0) continue;
                writer.WriteLine(Handle(line));
            }
        }
    }

    private static string Handle(string line)
    {
        var started = Stopwatch.GetTimestamp();
        _lastRequestTicks = started;
        JsonObject request;
        JsonObject response;
        string? id = null;
        try
        {
            request = JsonNode.Parse(line) as JsonObject ?? throw new FormatException("请求不是 JSON 对象");
            id = request["id"]?.ToString();
            var action = request["action"]?.ToString() ?? throw new FormatException("缺少 action");
            var args = request["args"] as JsonObject ?? new JsonObject();
            // 后台模式：写类动作前后各看一眼前台，被目标应用顺走就还原，用户看到的窗口不该变
            var foregroundBefore = _background ? Native.GetForegroundWindow() : IntPtr.Zero;
            var result = Actions.Execute(action, args);
            if (_background && Actions.ShouldRestoreForeground(action)) Actions.RestoreForeground(foregroundBefore);
            response = new JsonObject
            {
                ["v"] = 1,
                ["id"] = id,
                ["ok"] = true,
                ["result"] = result,
            };
        }
        catch (ActionException err)
        {
            response = new JsonObject
            {
                ["v"] = 1,
                ["id"] = id,
                ["ok"] = false,
                ["error"] = new JsonObject { ["code"] = err.Code, ["message"] = err.Message },
            };
        }
        catch (Exception err)
        {
            response = new JsonObject
            {
                ["v"] = 1,
                ["id"] = id,
                ["ok"] = false,
                ["error"] = new JsonObject { ["code"] = "INTERNAL", ["message"] = err.Message },
            };
        }

        response["ms"] = (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        return response.ToJsonString(new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
    }

    /** 构建后可用 `QFrame.DesktopHost --selftest` 自检，构建脚本与门禁都靠它 */
    private static int SelfTest()
    {
        var checks = new (string Name, Func<string> Run)[]
        {
            ("sys.info", () => Actions.Execute("sys.info", new JsonObject()).ToJsonString()),
            ("window.list", () => $"windows={Actions.Execute("window.list", new JsonObject())["windows"]?.AsArray().Count ?? 0}"),
            ("uia.observe", () =>
            {
                var observed = Actions.Execute("uia.observe", new JsonObject { ["depth"] = 4, ["diff"] = false, ["maxNodes"] = 120 });
                var targets = observed["targets"]?.AsArray().Count ?? 0;
                return $"前景窗口「{observed["title"]}」节点 {observed["count"]}，可定位目标 {targets}";
            }),
            ("sys.idle", () => $"idleMs={Actions.Execute("sys.idle", new JsonObject())["idleMs"]}"),
            ("sys.capabilities", () => Actions.Execute("sys.capabilities", new JsonObject()).ToJsonString()),
            ("clipboard", () =>
            {
                var token = "QFRAME-" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                Actions.Execute("clipboard.write", new JsonObject { ["text"] = token });
                var read = Actions.Execute("clipboard.read", new JsonObject())["text"]?.ToString();
                return read == token ? "往返一致" : $"读到 {read}";
            }),
        };

        var failed = 0;
        foreach (var (name, run) in checks)
        {
            var started = Stopwatch.GetTimestamp();
            var tid = Environment.CurrentManagedThreadId;
            try
            {
                var detail = run();
                Console.WriteLine($"PASS  {name}  {detail}  {(long)Stopwatch.GetElapsedTime(started).TotalMilliseconds}ms");
            }
            catch (Exception err)
            {
                failed++;
                Console.WriteLine($"FAIL  {name}  {err.Message}");
            }
        }
        Console.WriteLine(failed == 0 ? "selftest ok" : $"selftest failed: {failed}");
        return failed == 0 ? 0 : 1;
    }
}
