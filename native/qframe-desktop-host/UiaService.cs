// UI Automation 服务：把「按坐标盲点」换成「按元素语义操作」
//
// 关键设计：
//  - element_id 由图元身份（RuntimeId + AutomationId + 名称）派生，窗口移动不会让它失效；
//  - 每个窗口保留上一次观测快照，observe 默认返回增量（added/removed/changed），省 token；
//  - 元素句柄留在宿主内存里，模型只传 id，不需要自己算坐标。
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Interop.UIAutomationClient;

namespace QFrame.DesktopHost;

internal sealed class UiaService
{
    // COM 侧稳定的模式/控件类型常量，手写常量避免依赖 interop 的封装命名
    private const int InvokePatternId = 10000;
    private const int ValuePatternId = 10002;
    private const int ScrollPatternId = 10004;
    private const int ExpandCollapsePatternId = 10005;
    private const int SelectionItemPatternId = 10010;
    private const int TextPatternId = 10014;
    private const int TogglePatternId = 10015;

    private static readonly Dictionary<int, string> Roles = new()
    {
        [50000] = "button", [50001] = "calendar", [50002] = "checkbox", [50003] = "combobox",
        [50004] = "edit", [50005] = "link", [50006] = "image", [50007] = "listitem",
        [50008] = "list", [50009] = "menu", [50010] = "menubar", [50011] = "menuitem",
        [50012] = "progressbar", [50013] = "radio", [50014] = "scrollbar", [50015] = "slider",
        [50016] = "spinner", [50017] = "statusbar", [50018] = "tab", [50019] = "tabitem",
        [50020] = "text", [50021] = "toolbar", [50022] = "tooltip", [50023] = "tree",
        [50024] = "treeitem", [50025] = "custom", [50026] = "group", [50027] = "thumb",
        [50028] = "datagrid", [50029] = "dataitem", [50030] = "document", [50031] = "splitbutton",
        [50032] = "window", [50033] = "pane", [50034] = "header", [50035] = "headeritem",
        [50036] = "table", [50037] = "titlebar", [50038] = "separator",
    };

    private readonly IUIAutomation _uia = new CUIAutomation();
    private readonly Dictionary<string, IUIAutomationElement> _registry = new();
    private readonly Dictionary<long, Dictionary<string, string>> _snapshots = new();

    public JsonObject Observe(JsonObject args)
    {
        var hwnd = ResolveHwnd((long)Number(args, "hwnd", 0));
        var depth = Math.Clamp((int)Number(args, "depth", 6), 1, 12);
        var diffOnly = Bool(args, "diff", true);
        var includeOffscreen = Bool(args, "includeOffscreen", false);
        var maxNodes = Math.Clamp((int)Number(args, "maxNodes", 300), 20, 1500);

        var root = ElementOf(hwnd);
        var targets = new JsonArray();
        var lines = new List<string>();
        var seen = new Dictionary<string, string>();
        var truncated = false;
        var queue = new Queue<(IUIAutomationElement Element, int Level, string Indent)>();
        queue.Enqueue((root, 0, string.Empty));
        var count = 0;

        while (queue.Count > 0)
        {
            var (element, level, indent) = queue.Dequeue();
            if (count >= maxNodes)
            {
                truncated = true;
                break;
            }
            var info = Describe(element);
            if (!includeOffscreen && info.Offscreen) continue;
            count++;
            seen[info.Id] = info.Fingerprint;
            var line = $"{indent}- [{info.Id}] {info.Role} \"{Trim(info.Name, 60)}\" ({info.X},{info.Y},{info.W},{info.H})";
            lines.Add(line);
            targets.Add(new JsonObject
            {
                ["id"] = info.Id,
                ["role"] = info.Role,
                ["name"] = Trim(info.Name, 120),
                ["automationId"] = info.AutomationId,
                ["x"] = info.X,
                ["y"] = info.Y,
                ["w"] = info.W,
                ["h"] = info.H,
                ["enabled"] = info.Enabled,
                ["offscreen"] = info.Offscreen,
                ["password"] = info.Password,
                ["patterns"] = info.Patterns,
            });
            if (level >= depth) continue;
            var child = Walker.GetFirstChildElement(element);
            while (child is not null)
            {
                queue.Enqueue((child, level + 1, indent + "  "));
                child = Walker.GetNextSiblingElement(child);
            }
        }

        var previous = _snapshots.TryGetValue(hwnd, out var cached) ? cached : new Dictionary<string, string>();
        _snapshots[hwnd] = seen;

        JsonArray added = new(), removed = new(), changed = new();
        if (diffOnly && previous.Count > 0)
        {
            foreach (var (id, fingerprint) in seen)
            {
                if (!previous.ContainsKey(id)) added.Add(id);
                else if (previous[id] != fingerprint) changed.Add(id);
            }
            foreach (var id in previous.Keys)
            {
                if (!seen.ContainsKey(id)) removed.Add(id);
            }
        }

        var treeText = string.Join("\n", lines);
        if (treeText.Length > 12000) treeText = treeText[..12000] + "\n…（已截断，可提高 depth 或按 id 直接操作）";

        return new JsonObject
        {
            ["ok"] = true,
            ["hwnd"] = hwnd,
            ["title"] = Native.TitleOf(new IntPtr(hwnd)),
            ["count"] = count,
            ["truncated"] = truncated,
            ["tree"] = treeText,
            ["targets"] = targets,
            ["diff"] = new JsonObject
            {
                ["first"] = previous.Count == 0,
                ["added"] = added,
                ["removed"] = removed,
                ["changed"] = changed,
            },
        };
    }

    public JsonObject Find(JsonObject args)
    {
        var hwnd = ResolveHwnd((long)Number(args, "hwnd", 0));
        var element = FindElement(hwnd, args);
        if (element is null) throw new ActionException("ELEMENT_NOT_FOUND", "没有匹配的控件");
        var info = Describe(element);
        return new JsonObject
        {
            ["ok"] = true,
            ["id"] = info.Id,
            ["role"] = info.Role,
            ["name"] = info.Name,
            ["automationId"] = info.AutomationId,
            ["x"] = info.X,
            ["y"] = info.Y,
            ["w"] = info.W,
            ["h"] = info.H,
            ["enabled"] = info.Enabled,
        };
    }

    public JsonObject Invoke(JsonObject args)
    {
        var element = ResolveElement(args);
        var op = (Str(args, "op") ?? "invoke").ToLowerInvariant();
        var info = Describe(element);
        try
        {
            switch (op)
            {
                case "invoke":
                    ((IUIAutomationInvokePattern)element.GetCurrentPattern(InvokePatternId)).Invoke();
                    break;
                case "setvalue":
                case "set":
                    var value = Str(args, "value") ?? string.Empty;
                    // 后台模式优先走 WM_SETTEXT：ValuePattern 会触发应用内部的激活逻辑，
                    // 实测记事本被 setvalue 后会把窗口抢到前台（用户正打字的窗口被顶掉）
                    if (Actions.BackgroundMode)
                    {
                        var backgroundHwnd = NativeHandleOf(args);
                        if (backgroundHwnd != IntPtr.Zero)
                        {
                            Native.SendMessage(backgroundHwnd, Native.WM_SETTEXT, IntPtr.Zero, value);
                            break;
                        }
                    }
                    try
                    {
                        ((IUIAutomationValuePattern)element.GetCurrentPattern(ValuePatternId)).SetValue(value);
                    }
                    catch (Exception)
                    {
                        // 没有 ValuePattern 的经典控件（Edit/RichEdit）可以走 WM_SETTEXT 直接改内容，
                        // 同样不需要焦点，也不会进系统输入队列
                        var hWnd = NativeHandleOf(args);
                        if (hWnd == IntPtr.Zero) throw;
                        Native.SendMessage(hWnd, Native.WM_SETTEXT, IntPtr.Zero, value);
                    }
                    break;
                case "focus":
                    element.SetFocus();
                    break;
                case "gettext":
                    var text = ReadText(element);
                    return new JsonObject { ["ok"] = true, ["id"] = info.Id, ["role"] = info.Role, ["name"] = info.Name, ["value"] = Trim(text, 2000) };
                case "toggle":
                    ((IUIAutomationTogglePattern)element.GetCurrentPattern(TogglePatternId)).Toggle();
                    break;
                case "expand":
                    ((IUIAutomationExpandCollapsePattern)element.GetCurrentPattern(ExpandCollapsePatternId)).Expand();
                    break;
                case "collapse":
                    ((IUIAutomationExpandCollapsePattern)element.GetCurrentPattern(ExpandCollapsePatternId)).Collapse();
                    break;
                case "select":
                    ((IUIAutomationSelectionItemPattern)element.GetCurrentPattern(SelectionItemPatternId)).Select();
                    break;
                default:
                    throw new ActionException("BAD_ARGS", $"不支持的 op：{op}");
            }
        }
        catch (ActionException)
        {
            throw;
        }
        catch (Exception err)
        {
            throw new ActionException("PATTERN_UNAVAILABLE", $"控件不支持 {op}：{err.Message}");
        }
        return new JsonObject { ["ok"] = true, ["id"] = info.Id, ["role"] = info.Role, ["name"] = info.Name, ["op"] = op };
    }

    /** 后台滚动：走 UIA ScrollPattern，不移动光标也不滚动鼠标滚轮 */
    public JsonObject Scroll(JsonObject args)
    {
        var element = ResolveElement(args, 0);
        var info = Describe(element);
        var direction = (Str(args, "direction") ?? "vertical").ToLowerInvariant();
        var amount = (int)Number(args, "amount", 1);
        try
        {
            var pattern = (IUIAutomationScrollPattern)element.GetCurrentPattern(ScrollPatternId);
            var before = direction == "horizontal" ? pattern.CurrentHorizontalScrollPercent : pattern.CurrentVerticalScrollPercent;
            var step = (ScrollAmount)(amount > 0 ? 2 : amount < 0 ? 1 : 0);
            pattern.Scroll(direction == "horizontal" ? step : 0, direction == "horizontal" ? 0 : step);
            var after = direction == "horizontal" ? pattern.CurrentHorizontalScrollPercent : pattern.CurrentVerticalScrollPercent;
            return new JsonObject
            {
                ["ok"] = true,
                ["id"] = info.Id,
                ["role"] = info.Role,
                ["name"] = info.Name,
                ["direction"] = direction,
                ["percentBefore"] = before,
                ["percentAfter"] = after,
                ["changed"] = Math.Abs(after - before) > 0.5,
                ["background"] = true,
            };
        }
        catch (ActionException)
        {
            throw;
        }
        catch (Exception err)
        {
            throw new ActionException("PATTERN_UNAVAILABLE", $"该控件不支持滚动：{err.Message}");
        }
    }

    /** 取控件的原生窗口句柄：后台投递按键要用，取不到返回 IntPtr.Zero */
    public IntPtr NativeHandleOf(JsonObject args, long hwnd = 0)
    {
        var element = ResolveElement(args, hwnd);
        try
        {
            return new IntPtr(element.CurrentNativeWindowHandle);
        }
        catch
        {
            return IntPtr.Zero;
        }
    }

    /** 供 input.click / input.type 用 elementId 定位：返回元素中心坐标 */
    public (int X, int Y) CenterOf(JsonObject args, long hwnd)
    {
        var element = ResolveElement(args, hwnd);
        var rect = element.CurrentBoundingRectangle;
        var width = rect.right - rect.left;
        var height = rect.bottom - rect.top;
        if (width <= 0 || height <= 0) throw new ActionException("ELEMENT_NOT_VISIBLE", "控件没有可见区域（可能被遮挡或未渲染）");
        return (rect.left + width / 2, rect.top + height / 2);
    }

    /** 用 elementId 聚焦后再输入，避免文本打到别的窗口 */
    public void FocusById(JsonObject args, long hwnd)
    {
        var element = ResolveElement(args, hwnd);
        try
        {
            element.SetFocus();
        }
        catch (Exception err)
        {
            throw new ActionException("FOCUS_FAILED", $"控件无法获取焦点：{err.Message}");
        }
    }

    public JsonObject Tree(JsonObject args)
    {
        var tree = Observe(new JsonObject
        {
            ["hwnd"] = Number(args, "hwnd", 0),
            ["depth"] = Number(args, "depth", 2),
            ["diff"] = false,
            ["maxNodes"] = 200,
        });
        // 老接口只回文本摘要，保持与 PowerShell 通道字段兼容；
        // 这里的节点来自 Observe 的结果树，必须 DeepClone 才能挂到新对象上
        return new JsonObject
        {
            ["ok"] = true,
            ["hwnd"] = tree["hwnd"]?.DeepClone(),
            ["count"] = tree["count"]?.DeepClone(),
            ["tree"] = tree["tree"]?.DeepClone(),
        };
    }

    private IUIAutomationTreeWalker Walker => _uia.ControlViewWalker;

    /** hwnd 传 0 时取前台窗口：模型常常不关心具体句柄 */
    private static long ResolveHwnd(long hwnd) => hwnd != 0 ? hwnd : Native.GetForegroundWindow().ToInt64();

    private IUIAutomationElement ElementOf(long hwnd)
    {
        if (hwnd == 0)
        {
            var foreground = Native.GetForegroundWindow();
            hwnd = foreground.ToInt64();
        }
        if (hwnd == 0) throw new ActionException("BAD_ARGS", "缺少 hwnd 且没有前台窗口");
        try
        {
            return _uia.ElementFromHandle(new IntPtr(hwnd));
        }
        catch (Exception err)
        {
            throw new ActionException("WINDOW_NOT_FOUND", $"取窗口元素失败：{err.Message}");
        }
    }

    private IUIAutomationElement? FindElement(long hwnd, JsonObject args)
    {
        var name = Str(args, "name");
        var automationId = Str(args, "automationId");
        var type = Str(args, "type");
        var index = (int)Number(args, "index", 0);
        var maxDepth = Math.Clamp((int)Number(args, "depth", 8), 1, 12);
        var root = ElementOf(hwnd);
        var queue = new Queue<(IUIAutomationElement Element, int Level)>();
        queue.Enqueue((root, 0));
        var matches = 0;
        while (queue.Count > 0)
        {
            var (element, level) = queue.Dequeue();
            var info = Describe(element);
            var hit = (string.IsNullOrEmpty(name) || info.Name.Contains(name, StringComparison.OrdinalIgnoreCase))
                && (string.IsNullOrEmpty(automationId) || info.AutomationId == automationId)
                && (string.IsNullOrEmpty(type) || info.Role.Equals(type, StringComparison.OrdinalIgnoreCase));
            if (hit && !(string.IsNullOrEmpty(name) && string.IsNullOrEmpty(automationId) && string.IsNullOrEmpty(type)))
            {
                if (matches == index) return element;
                matches++;
            }
            if (level >= maxDepth) continue;
            var child = Walker.GetFirstChildElement(element);
            while (child is not null)
            {
                queue.Enqueue((child, level + 1));
                child = Walker.GetNextSiblingElement(child);
            }
        }
        return null;
    }

    private IUIAutomationElement ResolveElement(JsonObject args, long hwnd = 0)
    {
        var id = Str(args, "elementId") ?? Str(args, "id");
        if (!string.IsNullOrEmpty(id) && _registry.TryGetValue(id, out var cached))
        {
            // 句柄可能因界面重绘失效，用一次属性读取探活
            try
            {
                _ = cached.CurrentControlType;
                return cached;
            }
            catch
            {
                _registry.Remove(id);
            }
        }
        if (!string.IsNullOrEmpty(id))
        {
            // 缓存失效：重新观测一次再按 id 找
            Observe(new JsonObject { ["hwnd"] = hwnd, ["depth"] = 8, ["diff"] = false, ["maxNodes"] = 800 });
            if (_registry.TryGetValue(id, out var refreshed)) return refreshed;
            throw new ActionException("ELEMENT_NOT_FOUND", $"元素已失效：{id}（界面可能已变化，请重新 observe）");
        }
        var found = FindElement(hwnd, args) ?? throw new ActionException("ELEMENT_NOT_FOUND", "没有匹配的控件");
        return found;
    }

    private ElementInfo Describe(IUIAutomationElement element)
    {
        var rect = element.CurrentBoundingRectangle;
        var controlType = 0;
        string name = string.Empty, automationId = string.Empty;
        bool enabled = false, offscreen = false, password = false;
        try
        {
            controlType = element.CurrentControlType;
            name = element.CurrentName ?? string.Empty;
            automationId = element.CurrentAutomationId ?? string.Empty;
            enabled = element.CurrentIsEnabled != 0;
            offscreen = element.CurrentIsOffscreen != 0;
            password = element.CurrentIsPassword != 0;
        }
        catch
        {
            // 元素在遍历过程中消失：用空值占位，后续会自然从快照里消失
        }
        var role = Roles.TryGetValue(controlType, out var mapped) ? mapped : $"type{controlType}";
        var runtimeId = string.Empty;
        try
        {
            runtimeId = string.Join(".", element.GetRuntimeId() ?? Array.Empty<int>());
        }
        catch
        {
            runtimeId = string.Empty;
        }
        var identity = string.IsNullOrEmpty(runtimeId) ? $"{automationId}|{name}|{controlType}" : runtimeId;
        var id = Hash(identity);
        _registry[id] = element;
        var patterns = new JsonArray();
        foreach (var patternId in new[] { InvokePatternId, ValuePatternId, TogglePatternId, ExpandCollapsePatternId, SelectionItemPatternId })
        {
            try
            {
                if (element.GetCurrentPattern(patternId) is not null) patterns.Add(PatternName(patternId));
            }
            catch
            {
                // 不支持该模式
            }
        }
        return new ElementInfo(
            id, role, name, automationId,
            rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top,
            enabled, offscreen, password, patterns,
            $"{role}|{name}|{rect.left},{rect.top},{rect.right},{rect.bottom}|{(enabled ? 1 : 0)}");
    }

    private static string PatternName(int patternId) => patternId switch
    {
        InvokePatternId => "invoke",
        ValuePatternId => "value",
        TogglePatternId => "toggle",
        ExpandCollapsePatternId => "expand",
        SelectionItemPatternId => "select",
        _ => "text",
    };

    private static string ReadText(IUIAutomationElement element)
    {
        try
        {
            var text = (IUIAutomationTextPattern)element.GetCurrentPattern(TextPatternId);
            return text.DocumentRange.GetText(-1);
        }
        catch
        {
            return string.Empty;
        }
    }

    private static string Hash(string value)
    {
        var bytes = SHA1.HashData(Encoding.UTF8.GetBytes(value));
        return Convert.ToHexString(bytes, 0, 4).ToLowerInvariant();
    }

    private static string Trim(string value, int max) => value.Length <= max ? value : value[..max] + "…";

    private static string? Str(JsonObject args, string key) => args[key]?.ToString();

    private static double Number(JsonObject args, string key, double fallback)
    {
        var node = args[key];
        if (node is null) return fallback;
        return double.TryParse(node.ToString(), out var value) ? value : fallback;
    }

    private static bool Bool(JsonObject args, string key, bool fallback)
    {
        var node = args[key];
        if (node is null) return fallback;
        return bool.TryParse(node.ToString(), out var value) ? value : fallback;
    }

    private readonly record struct ElementInfo(
        string Id, string Role, string Name, string AutomationId,
        int X, int Y, int W, int H,
        bool Enabled, bool Offscreen, bool Password, JsonArray Patterns, string Fingerprint);
}
