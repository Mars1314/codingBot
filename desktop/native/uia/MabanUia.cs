// 码班「操控电脑」的帮手程序（Windows）。
// 用 Windows 的 UI Automation（COM 接口）读窗口里的控件、按控件操作；控件不支持时才用真鼠标键盘。
// 编译：desktop/native/build.mjs 用 Windows 自带的 csc.exe（只支持 C# 5 的写法）。UI Automation 的 COM 接口
// 由同一个脚本从系统的 UIAutomationCore.dll 里的类型库生成，再用 /link 嵌进这个 exe，用户电脑上什么都不用另装。
// 协议：标准输入每行一个 JSON 请求 {"id":1,"op":"snapshot",...}；标准输出每行一个回复 {"id":1,"ok":true,...}。
// 实测（2026-12-25，Windows 11）：钉钉主窗口 162 个控件一次读完约 60 ms（.NET 自带的托管接口要 280 ms），
// 搜狗浏览器 215 个控件 0.3 秒（托管接口 6.4 秒）；按按钮 7 ms，填输入框 30～110 ms。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Interop.UIAutomationClient;

namespace Maban
{
    static class Native
    {
        public delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char ch);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] public static extern int AssocQueryString(int flags, int str, string assoc, string extra, StringBuilder outStr, ref int size);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);

        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
        [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    }

    /** 快照里的一个控件 */
    class Info
    {
        public int Ref;
        public string Key;
        public IUIAutomationElement El;
        public long Hwnd;
        public int Type;
        public string Name = "";
        public string Value;
        public int Toggle = -1;
        public int Expand = -1;
        public bool Selected, Enabled = true, Focused, ReadOnly, HasValue, HasInvoke, HasToggle, HasSelect, HasExpand, HasScroll, HasLegacy;
        public int X, Y, W, H;
        public int Depth;
        /** 值得列出来；不在屏幕上（滚出去了） */
        public bool Listed, Offscreen;
        public string State()
        {
            StringBuilder s = new StringBuilder();
            s.Append(Name).Append('|').Append(Value).Append('|').Append(Toggle).Append('|').Append(Expand).Append('|').Append(Selected).Append('|').Append(Enabled).Append('|').Append(Focused);
            return s.ToString();
        }
    }

    class Program
    {
        const int P_RuntimeId = 30000, P_Rect = 30001, P_ControlType = 30003, P_Name = 30005, P_HasFocus = 30008, P_Enabled = 30010,
            P_AutomationId = 30011, P_ClassName = 30012, P_Hwnd = 30020, P_Offscreen = 30022, P_IsExpandCollapse = 30028, P_IsInvoke = 30031,
            P_IsScroll = 30034, P_IsSelectionItem = 30036, P_IsToggle = 30041, P_IsValue = 30043, P_ValueValue = 30045, P_ValueReadOnly = 30046,
            P_ExpandState = 30070, P_IsSelected = 30079, P_ToggleState = 30086, P_IsLegacy = 30090;
        const int PAT_Invoke = 10000, PAT_Value = 10002, PAT_Scroll = 10004, PAT_ExpandCollapse = 10005, PAT_Window = 10009, PAT_SelectionItem = 10010,
            PAT_Toggle = 10015, PAT_ScrollItem = 10017, PAT_Legacy = 10018;
        const int T_Button = 50000, T_CheckBox = 50002, T_ComboBox = 50003, T_Edit = 50004, T_Image = 50006, T_ListItem = 50007, T_List = 50008,
            T_MenuItem = 50011, T_ScrollBar = 50014, T_Text = 50020, T_Custom = 50025, T_Group = 50026, T_Thumb = 50027, T_Document = 50030,
            T_Window = 50032, T_Pane = 50033, T_TitleBar = 50037, T_Separator = 50038;

        static readonly Dictionary<int, string> TypeNames = new Dictionary<int, string> {
            {50000,"button"},{50001,"calendar"},{50002,"checkbox"},{50003,"combobox"},{50004,"edit"},{50005,"link"},{50006,"image"},{50007,"listitem"},
            {50008,"list"},{50009,"menu"},{50010,"menubar"},{50011,"menuitem"},{50012,"progressbar"},{50013,"radio"},{50014,"scrollbar"},{50015,"slider"},
            {50016,"spinner"},{50017,"statusbar"},{50018,"tab"},{50019,"tabitem"},{50020,"text"},{50021,"toolbar"},{50022,"tooltip"},{50023,"tree"},
            {50024,"treeitem"},{50025,"custom"},{50026,"group"},{50027,"thumb"},{50028,"datagrid"},{50029,"dataitem"},{50030,"document"},
            {50031,"splitbutton"},{50032,"window"},{50033,"pane"},{50034,"header"},{50035,"headeritem"},{50036,"table"},{50037,"titlebar"},
            {50038,"separator"},{50039,"semanticzoom"},{50040,"appbar"}};

        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 64 };
        static readonly object WriteLock = new object();
        static volatile bool stopRequested;
        static IUIAutomation uia;
        static IUIAutomationCacheRequest snapCache, oneCache;

        // 编号：窗口 {w1}、控件 [1] 在帮手活着期间一直不变；同一个控件再读一遍还是原来的号
        static readonly Dictionary<long, int> winIdByHwnd = new Dictionary<long, int>();
        static readonly Dictionary<int, long> hwndByWinId = new Dictionary<int, long>();
        static readonly Dictionary<string, int> refByKey = new Dictionary<string, int>();
        static readonly Dictionary<int, Info> infoByRef = new Dictionary<int, Info>();
        static readonly Dictionary<long, List<Info>> lastSnap = new Dictionary<long, List<Info>>();
        static readonly Dictionary<long, int[]> lastShot = new Dictionary<long, int[]>(); // hwnd -> {left, top, scale*1000}
        static int nextWin = 1, nextRef = 1;
        static uint lastInjectTick;

        [MTAThread]
        static int Main(string[] args)
        {
            // 「看文档」的导出走另一条路：一次一个进程，做完就退（见 OfficeExport.cs）
            if (args.Length > 0 && args[0] == "--office") return OfficeExport.Run(args);
            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); } catch { try { Native.SetProcessDPIAware(); } catch { } }
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
            uia = (IUIAutomation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("e22ad333-b25f-460c-83d0-0581107395c9")));
            try
            {
                IUIAutomation2 u2 = uia as IUIAutomation2;
                if (u2 != null) { u2.ConnectionTimeout = 2000; u2.TransactionTimeout = 5000; }
            }
            catch { }
            snapCache = MakeCache(TreeScope.TreeScope_Subtree);
            oneCache = MakeCache(TreeScope.TreeScope_Element);

            // 读标准输入的线程：stop 立刻生效（正在等待的操作会停下），其余请求按顺序交给主线程
            Queue<Dictionary<string, object>> queue = new Queue<Dictionary<string, object>>();
            object qLock = new object();
            bool closed = false;
            Thread reader = new Thread(delegate ()
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    Dictionary<string, object> req;
                    try { req = Json.Deserialize<Dictionary<string, object>>(line); }
                    catch (Exception e) { Reply(null, Fail("请求不是合法 JSON：" + e.Message, "bad_request")); continue; }
                    string op = Str(req, "op");
                    if (op == "stop") { stopRequested = true; Reply(req, Ok()); continue; }
                    if (op == "resume") { stopRequested = false; Reply(req, Ok()); continue; }
                    lock (qLock) { queue.Enqueue(req); Monitor.Pulse(qLock); }
                }
                lock (qLock) { closed = true; Monitor.Pulse(qLock); }
            });
            reader.IsBackground = true;
            reader.Start();
            Reply(null, Ok("ready", true));
            while (true)
            {
                Dictionary<string, object> req;
                lock (qLock)
                {
                    while (queue.Count == 0 && !closed) Monitor.Wait(qLock);
                    if (queue.Count == 0) break;
                    req = queue.Dequeue();
                }
                Dictionary<string, object> res;
                Stopwatch sw = Stopwatch.StartNew();
                try { res = Handle(req); }
                catch (COMException e) { res = Fail(ComMessage(e), ComCode(e)); }
                catch (HelperException e) { res = Fail(e.Message, e.Code); }
                catch (Exception e) { res = Fail(e.GetType().Name + "：" + e.Message, "error"); }
                res["ms"] = (int)sw.ElapsedMilliseconds;
                Reply(req, res);
            }
            return 0;
        }

        class HelperException : Exception
        {
            public string Code;
            public HelperException(string message, string code) : base(message) { Code = code; }
        }

        static IUIAutomationCacheRequest MakeCache(TreeScope scope)
        {
            IUIAutomationCacheRequest c = uia.CreateCacheRequest();
            int[] props = { P_RuntimeId, P_Rect, P_ControlType, P_Name, P_HasFocus, P_Enabled, P_AutomationId, P_ClassName, P_Hwnd, P_Offscreen,
                P_IsExpandCollapse, P_IsInvoke, P_IsScroll, P_IsSelectionItem, P_IsToggle, P_IsValue, P_ValueValue, P_ValueReadOnly,
                P_ExpandState, P_IsSelected, P_ToggleState, P_IsLegacy };
            foreach (int p in props) c.AddProperty(p);
            c.TreeScope = scope;
            c.TreeFilter = uia.ControlViewCondition;
            c.AutomationElementMode = AutomationElementMode.AutomationElementMode_Full;
            return c;
        }

        // ------------------------------------------------------------------ 收发

        static void Reply(Dictionary<string, object> req, Dictionary<string, object> res)
        {
            if (req != null && req.ContainsKey("id")) res["id"] = req["id"];
            string text = Json.Serialize(res);
            lock (WriteLock) { Console.Out.Write(text); Console.Out.Write('\n'); Console.Out.Flush(); }
        }

        static Dictionary<string, object> Ok() { Dictionary<string, object> d = new Dictionary<string, object>(); d["ok"] = true; return d; }
        static Dictionary<string, object> Ok(string k, object v) { Dictionary<string, object> d = Ok(); d[k] = v; return d; }
        static Dictionary<string, object> Fail(string message, string code)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = false; d["error"] = message; d["code"] = code;
            return d;
        }

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return null;
            return v.ToString();
        }
        static int Int(Dictionary<string, object> d, string k, int def)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return def;
            try { return Convert.ToInt32(v, System.Globalization.CultureInfo.InvariantCulture); } catch { return def; }
        }
        static bool Bool(Dictionary<string, object> d, string k, bool def)
        {
            object v;
            if (d == null || !d.TryGetValue(k, out v) || v == null) return def;
            if (v is bool) return (bool)v;
            return v.ToString() == "true";
        }

        static string ComCode(COMException e)
        {
            uint hr = (uint)e.ErrorCode;
            if (hr == 0x80040201) return "stale";
            if (hr == 0x80131505 || hr == 0x800705B4) return "timeout";
            if (hr == 0x80070005) return "denied";
            if (hr == 0x80040200) return "invalid";
            return "com";
        }
        static string ComMessage(COMException e)
        {
            string code = ComCode(e);
            if (code == "stale") return "这个控件已经没了（界面变了），先重新 snapshot";
            if (code == "timeout") return "这个程序没有响应（可能卡住了），等一会儿再试";
            if (code == "denied") return "没有权限操作这个窗口（它可能是用管理员权限运行的）";
            if (code == "invalid") return "这个控件现在不能这样操作";
            return "UI Automation 出错：0x" + ((uint)e.ErrorCode).ToString("X8") + " " + e.Message;
        }

        // ------------------------------------------------------------------ 分发

        static Dictionary<string, object> Handle(Dictionary<string, object> req)
        {
            string op = Str(req, "op");
            switch (op)
            {
                case "ping": return Ok("pong", true);
                case "windows": return Ok("windows", ListWindows(Bool(req, "all", false)));
                case "snapshot": return Snapshot(req);
                case "act": return Act(req);
                case "keys": return Keys(req);
                case "text": return TypeText(req);
                case "clickAt": return ClickAt(req);
                case "focus": return FocusOp(req);
                case "close": return CloseOp(req);
                case "screenshot": return Screenshot(req);
                case "wait": return WaitOp(req);
                case "userActive": return UserActive();
                case "element": return ElementOp(req);
                case "window": { IntPtr h = RootOf(ResolveWindow(req, false)); return Ok("window", WindowInfo(h, Native.GetForegroundWindow())); }
                case "elementAt": return ElementAt(req);
                case "launch": return LaunchOp(req);
                default: throw new HelperException("不认识的操作：" + op, "bad_request");
            }
        }

        // ------------------------------------------------------------------ 窗口

        static int WinId(IntPtr h)
        {
            long k = h.ToInt64();
            int id;
            if (!winIdByHwnd.TryGetValue(k, out id))
            {
                id = nextWin++;
                winIdByHwnd[k] = id;
                hwndByWinId[id] = k;
            }
            return id;
        }

        static string WindowTitle(IntPtr h)
        {
            int n = Native.GetWindowTextLength(h);
            StringBuilder sb = new StringBuilder(Math.Max(n + 1, 2));
            Native.GetWindowText(h, sb, sb.Capacity);
            return sb.ToString();
        }

        static readonly Dictionary<uint, string> procNames = new Dictionary<uint, string>();
        /** 进程名（不带 .exe）。Process.GetProcessById 每次都要把全部进程列一遍，二十个窗口就要半秒，所以直接问系统 */
        static string ProcessName(uint pid)
        {
            string name;
            if (procNames.TryGetValue(pid, out name)) return name;
            name = "?";
            IntPtr hp = Native.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (hp != IntPtr.Zero)
            {
                try
                {
                    StringBuilder sb = new StringBuilder(1024);
                    int size = sb.Capacity;
                    if (Native.QueryFullProcessImageName(hp, 0, sb, ref size)) name = Path.GetFileNameWithoutExtension(sb.ToString(0, size));
                }
                finally { Native.CloseHandle(hp); }
            }
            procNames[pid] = name;
            return name;
        }

        static bool IsCloaked(IntPtr h)
        {
            int v;
            try { return Native.DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; } catch { return false; }
        }

        static Native.RECT WindowRect(IntPtr h)
        {
            Native.RECT r;
            // 去掉 Windows 10/11 窗口外面那圈看不见的阴影边框
            try { if (Native.DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(Native.RECT))) == 0 && r.Right > r.Left) return r; } catch { }
            Native.GetWindowRect(h, out r);
            return r;
        }

        static Dictionary<string, object> WindowInfo(IntPtr h, IntPtr fg)
        {
            uint pid;
            Native.GetWindowThreadProcessId(h, out pid);
            Native.RECT r = WindowRect(h);
            Dictionary<string, object> w = new Dictionary<string, object>();
            w["id"] = WinId(h);
            w["hwnd"] = h.ToInt64();
            w["title"] = WindowTitle(h);
            w["process"] = ProcessName(pid);
            w["pid"] = (long)pid;
            w["x"] = r.Left; w["y"] = r.Top; w["w"] = r.Right - r.Left; w["h"] = r.Bottom - r.Top;
            w["minimized"] = Native.IsIconic(h);
            w["foreground"] = h == fg;
            IntPtr owner = Native.GetWindow(h, 4);
            if (owner != IntPtr.Zero) w["owner"] = WinId(owner);
            return w;
        }

        static List<IntPtr> TopWindows(bool all)
        {
            List<IntPtr> list = new List<IntPtr>();
            Native.EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                if (!Native.IsWindowVisible(h) || IsCloaked(h)) return true;
                int ex = Native.GetWindowLong(h, -20);
                bool tool = (ex & 0x80) != 0; // WS_EX_TOOLWINDOW
                if (!all && (tool || Native.GetWindowTextLength(h) == 0)) return true;
                Native.RECT r = WindowRect(h);
                if (r.Right - r.Left < 40 || r.Bottom - r.Top < 20) return true;
                list.Add(h);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        /** windows 列出来的那种窗口：有标题、不是工具窗口（菜单、下拉列表、提示条这些都没有标题） */
        static bool IsListable(IntPtr h)
        {
            return (Native.GetWindowLong(h, -20) & 0x80) == 0 && Native.GetWindowTextLength(h) > 0;
        }

        static string ClassOf(IntPtr h)
        {
            StringBuilder sb = new StringBuilder(256);
            Native.GetClassName(h, sb, sb.Capacity);
            return sb.ToString();
        }

        /** 跟着菜单、鼠标冒出来的、不用操作的小窗口：菜单的阴影、悬停提示 */
        static readonly HashSet<string> NoiseClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "SysShadow", "tooltips_class32" };

        /** 弹出的菜单 / 下拉列表 → 它是从哪个窗口弹出来的：点完菜单项、菜单收起以后，看的是那个窗口的变化 */
        static readonly Dictionary<long, long> popupOwner = new Dictionary<long, long>();
        /** 弹出的菜单 / 下拉列表占的地方（收起以后就量不到了，弹出时记下） */
        static readonly Dictionary<long, Native.RECT> popupRects = new Dictionary<long, Native.RECT>();

        static List<object> ListWindows(bool all)
        {
            IntPtr fg = Native.GetForegroundWindow();
            List<object> list = new List<object>();
            foreach (IntPtr h in TopWindows(all)) list.Add(WindowInfo(h, fg));
            return list;
        }

        static IntPtr ResolveWindow(Dictionary<string, object> req, bool required)
        {
            int id = Int(req, "window", 0);
            if (id > 0)
            {
                long h;
                if (!hwndByWinId.TryGetValue(id, out h) || !Native.IsWindow(new IntPtr(h))) throw new HelperException("没有窗口 {w" + id + "}，它可能已经关掉了，先 windows 看一眼", "no_window");
                return new IntPtr(h);
            }
            long hwnd = 0;
            object hv;
            if (req.TryGetValue("hwnd", out hv) && hv != null) hwnd = Convert.ToInt64(hv, System.Globalization.CultureInfo.InvariantCulture);
            if (hwnd != 0) return new IntPtr(hwnd);
            if (required) throw new HelperException("要指定窗口（window）", "bad_request");
            return Native.GetForegroundWindow();
        }

        static IntPtr RootOf(IntPtr h)
        {
            IntPtr r = Native.GetAncestor(h, 2);
            return r == IntPtr.Zero ? h : r;
        }

        static bool FocusWindow(IntPtr h)
        {
            if (Native.IsIconic(h)) Native.ShowWindow(h, 9); // SW_RESTORE
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == h) return true;
            uint pid;
            uint fgThread = Native.GetWindowThreadProcessId(fg, out pid);
            uint me = Native.GetCurrentThreadId();
            bool attached = fgThread != 0 && fgThread != me && Native.AttachThreadInput(me, fgThread, true);
            try
            {
                Native.BringWindowToTop(h);
                Native.SetForegroundWindow(h);
            }
            finally { if (attached) Native.AttachThreadInput(me, fgThread, false); }
            for (int i = 0; i < 20 && Native.GetForegroundWindow() != h; i++) Thread.Sleep(15);
            return Native.GetForegroundWindow() == h;
        }

        static Dictionary<string, object> FocusOp(Dictionary<string, object> req)
        {
            IntPtr h = ResolveWindow(req, true);
            bool ok = FocusWindow(h);
            Dictionary<string, object> res = Ok("focused", ok);
            res["window"] = WindowInfo(h, Native.GetForegroundWindow());
            return res;
        }

        static Dictionary<string, object> CloseOp(Dictionary<string, object> req)
        {
            IntPtr h = ResolveWindow(req, true);
            bool viaPattern = false;
            try
            {
                IUIAutomationElement el = uia.ElementFromHandle(h);
                IUIAutomationWindowPattern wp = el.GetCurrentPattern(PAT_Window) as IUIAutomationWindowPattern;
                if (wp != null) { wp.Close(); viaPattern = true; }
            }
            catch { }
            if (!viaPattern) Native.PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
            Thread.Sleep(Int(req, "settleMs", 250));
            Dictionary<string, object> res = Ok("closed", !Native.IsWindow(h) || !Native.IsWindowVisible(h));
            res["windows"] = ListWindows(false);
            return res;
        }

        /**
         * 打开程序或文件：交给系统的 ShellExecute，和「运行」对话框一样认 App Paths 里登记的程序（chrome、wps 这些不在 PATH 里）。
         * target 写成 assoc:.xlsx 表示「打开 .xlsx 文件的那个程序」：装的是 WPS 就开 WPS，装的是 Office 就开 Excel。
         * dryRun 只返回会启动什么，不真的启动（测试用）。
         */
        static Dictionary<string, object> LaunchOp(Dictionary<string, object> req)
        {
            string target = Str(req, "target");
            if (string.IsNullOrEmpty(target)) throw new HelperException("launch 要给 target", "bad_request");
            string file = target, args = "";
            if (target.StartsWith("assoc:", StringComparison.Ordinal))
            {
                string ext = target.Substring(6);
                StringBuilder sb = new StringBuilder(2048);
                int size = sb.Capacity;
                // ASSOCSTR_COMMAND：双击这类文件时系统运行的那条命令
                if (Native.AssocQueryString(0, 1, ext, "open", sb, ref size) != 0 || sb.Length == 0)
                    throw new HelperException("这台电脑上没有登记能打开 " + ext + " 文件的程序", "no_app");
                SplitCommand(Environment.ExpandEnvironmentVariables(sb.ToString()), out file, out args);
                // 没有登记程序时系统给的是「你要以什么方式打开」那个对话框
                if (string.Equals(Path.GetFileName(file), "OpenWith.exe", StringComparison.OrdinalIgnoreCase))
                    throw new HelperException("这台电脑上没有登记能打开 " + ext + " 文件的程序", "no_app");
            }
            Dictionary<string, object> res = Ok("exe", file);
            res["args"] = args;
            if (Bool(req, "dryRun", false)) return res;
            ProcessStartInfo psi = new ProcessStartInfo(file, args);
            psi.UseShellExecute = true;
            try
            {
                string dir = Path.IsPathRooted(file) ? Path.GetDirectoryName(file) : null;
                if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir)) psi.WorkingDirectory = dir;
            }
            catch (ArgumentException) { }
            try
            {
                using (Process p = Process.Start(psi))
                {
                    if (p != null) { try { res["pid"] = (long)p.Id; } catch (InvalidOperationException) { } }
                }
            }
            catch (System.ComponentModel.Win32Exception e) { throw new HelperException("启动失败：" + e.Message, "launch_failed"); }
            return res;
        }

        /** "C:\...\wps.exe" /prometheus /et "%1" → 程序和参数；去掉 %1 这类文件占位符，也去掉 /dde（没有文件时用不着） */
        static void SplitCommand(string cmd, out string file, out string args)
        {
            cmd = cmd.Trim();
            if (cmd.StartsWith("\""))
            {
                int end = cmd.IndexOf('"', 1);
                file = end > 0 ? cmd.Substring(1, end - 1) : cmd.Trim('"');
                args = end > 0 ? cmd.Substring(end + 1) : "";
            }
            else
            {
                // 没加引号的路径里可能有空格：到 .exe 为止算程序
                int exe = cmd.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
                if (exe > 0) { file = cmd.Substring(0, exe + 4); args = cmd.Substring(exe + 4); }
                else { int sp = cmd.IndexOf(' '); file = sp > 0 ? cmd.Substring(0, sp) : cmd; args = sp > 0 ? cmd.Substring(sp + 1) : ""; }
            }
            args = Regex.Replace(args, "\"?%[0-9*A-Za-z~]\"?", " ");
            args = Regex.Replace(args, "(^|\\s)/dde(?=\\s|$)", " ", RegexOptions.IgnoreCase);
            args = Regex.Replace(args, "\\s+", " ").Trim();
        }

        // ------------------------------------------------------------------ 快照

        static string RuntimeKey(IUIAutomationElement e)
        {
            object v = e.GetCachedPropertyValue(P_RuntimeId);
            int[] arr = v as int[];
            if (arr == null || arr.Length == 0) return null;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < arr.Length; i++) { if (i > 0) sb.Append('.'); sb.Append(arr[i]); }
            return sb.ToString();
        }

        static Info MakeInfo(IUIAutomationElement e, long hwnd, int depth)
        {
            Info i = new Info();
            i.El = e;
            i.Hwnd = hwnd;
            i.Depth = depth;
            i.Key = RuntimeKey(e);
            i.Type = Convert.ToInt32(e.GetCachedPropertyValue(P_ControlType));
            i.Name = (e.GetCachedPropertyValue(P_Name) as string) ?? "";
            i.Enabled = e.GetCachedPropertyValue(P_Enabled) is bool ? (bool)e.GetCachedPropertyValue(P_Enabled) : true;
            i.Focused = e.GetCachedPropertyValue(P_HasFocus) is bool && (bool)e.GetCachedPropertyValue(P_HasFocus);
            i.HasInvoke = IsTrue(e, P_IsInvoke);
            i.HasToggle = IsTrue(e, P_IsToggle);
            i.HasSelect = IsTrue(e, P_IsSelectionItem);
            i.HasExpand = IsTrue(e, P_IsExpandCollapse);
            i.HasScroll = IsTrue(e, P_IsScroll);
            i.HasValue = IsTrue(e, P_IsValue);
            i.HasLegacy = IsTrue(e, P_IsLegacy);
            if (i.HasValue)
            {
                i.Value = e.GetCachedPropertyValue(P_ValueValue) as string;
                i.ReadOnly = IsTrue(e, P_ValueReadOnly);
            }
            if (i.HasToggle) { object t = e.GetCachedPropertyValue(P_ToggleState); if (t is int) i.Toggle = (int)t; }
            if (i.HasExpand) { object x = e.GetCachedPropertyValue(P_ExpandState); if (x is int) i.Expand = (int)x; }
            if (i.HasSelect) i.Selected = IsTrue(e, P_IsSelected);
            double[] r = e.GetCachedPropertyValue(P_Rect) as double[];
            if (r != null && r.Length == 4) { i.X = (int)r[0]; i.Y = (int)r[1]; i.W = (int)r[2]; i.H = (int)r[3]; }
            return i;
        }

        static bool IsTrue(IUIAutomationElement e, int prop)
        {
            object v = e.GetCachedPropertyValue(prop);
            return v is bool && (bool)v;
        }

        static string KeyOf(Info i)
        {
            return i.Key ?? ("anon:" + i.Hwnd + ":" + i.Type + ":" + i.Name + ":" + i.X + "," + i.Y);
        }

        /**
         * 给这一遍读到的控件编号：认识的（同一个 RuntimeId）用原来的号；
         * 不认识的，如果上一遍里有同类型、同名字、这一遍却没出现的控件（列表删掉一项后，后面几项的 RuntimeId 会变），就沿用它的号；
         * 都不是才给新号。这样模型手里的编号尽量一直有效。
         */
        static void AssignRefs(List<Info> all, List<Info> prev)
        {
            HashSet<int> used = new HashSet<int>();
            List<Info> fresh = new List<Info>();
            foreach (Info i in all)
            {
                if (!i.Listed) continue;
                int r;
                if (refByKey.TryGetValue(KeyOf(i), out r) && !used.Contains(r)) { i.Ref = r; used.Add(r); }
                else fresh.Add(i);
            }
            Dictionary<string, Queue<int>> spare = new Dictionary<string, Queue<int>>();
            if (prev != null)
            {
                foreach (Info p in prev)
                {
                    if (p.Ref <= 0 || used.Contains(p.Ref)) continue;
                    string k = p.Type + "|" + p.Name;
                    Queue<int> q;
                    if (!spare.TryGetValue(k, out q)) { q = new Queue<int>(); spare[k] = q; }
                    q.Enqueue(p.Ref);
                }
            }
            foreach (Info i in fresh)
            {
                Queue<int> q;
                int r = 0;
                if (spare.TryGetValue(i.Type + "|" + i.Name, out q) && q.Count > 0) r = q.Dequeue();
                if (r == 0 || used.Contains(r))
                {
                    if (nextRef > 60000) { refByKey.Clear(); infoByRef.Clear(); nextRef = 1; }
                    r = nextRef++;
                }
                refByKey[KeyOf(i)] = r;
                i.Ref = r;
                used.Add(r);
            }
            foreach (Info i in all) if (i.Ref > 0) infoByRef[i.Ref] = i;
        }

        /** 值得列出来的控件：能操作的、有名字的文字；空的容器、滚动条这些只占地方 */
        static bool Worth(Info i)
        {
            if (i.Type == T_ScrollBar || i.Type == T_Thumb || i.Type == T_Separator) return false;
            bool actionable = i.HasInvoke || i.HasToggle || i.HasSelect || i.HasExpand || i.HasValue;
            if (i.Type == T_Pane || i.Type == T_Group || i.Type == T_Custom || i.Type == T_Window)
                return actionable || (i.Name.Length > 0 && i.Type != T_Pane);
            if (i.Type == T_Text || i.Type == T_Image) return i.Name.Length > 0;
            return true;
        }

        static void Walk(IUIAutomationElement e, long hwnd, int depth, int printDepth, List<Info> all)
        {
            Info i = MakeInfo(e, hwnd, printDepth);
            i.Offscreen = e.GetCachedPropertyValue(P_Offscreen) is bool && (bool)e.GetCachedPropertyValue(P_Offscreen);
            if (i.Type == T_TitleBar) return; // 最小化 / 最大化 / 关闭交给 focus、close
            // 滚出屏幕的列表项、树节点、表格行留着（可以 scrollIntoView），别的不在屏幕上的整枝跳过
            if (i.Offscreen && depth > 0 && i.Type != T_ListItem && i.Type != 50024 && i.Type != 50029) return;
            i.Listed = depth == 0 || Worth(i);
            all.Add(i);
            int nextPrint = i.Listed && !i.Offscreen ? printDepth + 1 : printDepth;
            IUIAutomationElementArray ch = e.GetCachedChildren();
            if (ch == null) return;
            for (int k = 0; k < ch.Length; k++) Walk(ch.GetElement(k), hwnd, depth + 1, nextPrint, all);
        }

        static string Clip(string s, int n)
        {
            if (s == null) return "";
            s = s.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ");
            return s.Length > n ? s.Substring(0, n) + "…（共 " + s.Length + " 字）" : s;
        }

        static string Line(Info i)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(new string(' ', Math.Min(i.Depth, 12) * 2));
            string type;
            if (!TypeNames.TryGetValue(i.Type, out type)) type = "control";
            sb.Append('[').Append(i.Ref).Append("] ").Append(type);
            if (i.Name.Length > 0) sb.Append(" \"").Append(Clip(i.Name, 80)).Append('"');
            if (i.HasValue && !string.IsNullOrEmpty(i.Value) && i.Value != i.Name) sb.Append(" value=\"").Append(Clip(i.Value, 150)).Append('"');
            if (i.HasToggle) sb.Append(i.Toggle == 1 ? " on" : i.Toggle == 2 ? " mixed" : " off");
            if (i.HasExpand && (i.Expand == 0 || i.Expand == 1)) sb.Append(i.Expand == 1 ? " expanded" : " collapsed");
            if (i.Selected) sb.Append(" selected");
            if (!i.Enabled) sb.Append(" disabled");
            if (i.Focused) sb.Append(" focused");
            if (i.HasValue && i.ReadOnly && (i.Type == T_Edit || i.Type == T_Document)) sb.Append(" readonly");
            return sb.ToString();
        }

        class Snap
        {
            public IntPtr Hwnd;
            public List<Info> All = new List<Info>();
            public List<Info> Shown = new List<Info>();
            public bool Truncated;
            public int Count, Offscreen;
        }

        static Snap TakeSnap(IntPtr hwnd, IUIAutomationElement root, int max)
        {
            Snap s = new Snap();
            s.Hwnd = hwnd;
            IUIAutomationElement cached = root.BuildUpdatedCache(snapCache);
            Walk(cached, hwnd.ToInt64(), 0, 0, s.All);
            List<Info> prev;
            lastSnap.TryGetValue(hwnd.ToInt64(), out prev);
            AssignRefs(s.All, prev);
            foreach (Info i in s.All)
            {
                if (!i.Listed) continue;
                if (i.Offscreen) { s.Offscreen++; continue; }
                s.Count++;
                if (s.Shown.Count < max) s.Shown.Add(i);
            }
            s.Truncated = s.Count > s.Shown.Count;
            return s;
        }

        static string SnapText(Snap s, int maxChars)
        {
            StringBuilder sb = new StringBuilder();
            foreach (Info i in s.Shown)
            {
                string line = Line(i);
                if (sb.Length + line.Length > maxChars) { s.Truncated = true; break; }
                sb.Append(line).Append('\n');
            }
            return sb.ToString();
        }

        static Dictionary<string, object> Snapshot(Dictionary<string, object> req)
        {
            int max = Int(req, "max", 250);
            int maxChars = Int(req, "maxChars", 14000);
            int refId = Int(req, "ref", 0);
            IntPtr h;
            IUIAutomationElement root;
            if (refId > 0)
            {
                Info i = GetInfo(refId);
                h = new IntPtr(i.Hwnd);
                root = i.El;
            }
            else
            {
                h = RootOf(ResolveWindow(req, false));
                root = uia.ElementFromHandle(h);
            }
            Snap s = TakeSnap(h, root, max);
            if (refId == 0) lastSnap[h.ToInt64()] = s.All;
            Dictionary<string, object> res = Ok();
            res["window"] = WindowInfo(h, Native.GetForegroundWindow());
            res["text"] = SnapText(s, maxChars);
            res["count"] = s.Count;
            res["shown"] = s.Shown.Count;
            res["offscreen"] = s.Offscreen;
            res["truncated"] = s.Truncated;
            return res;
        }

        static Info GetInfo(int refId)
        {
            Info i;
            if (!infoByRef.TryGetValue(refId, out i)) throw new HelperException("没有控件 [" + refId + "]，先 snapshot 读一遍窗口", "no_ref");
            if (!Native.IsWindow(new IntPtr(i.Hwnd))) throw new HelperException("控件 [" + refId + "] 所在的窗口已经关掉了", "no_window");
            return i;
        }

        /** 操作前确认控件还在，顺便拿到最新状态（名字、位置、可用） */
        static Info Refresh(Info i)
        {
            IUIAutomationElement fresh = i.El.BuildUpdatedCache(oneCache);
            Info n = MakeInfo(fresh, i.Hwnd, i.Depth);
            n.Ref = i.Ref;
            n.Key = i.Key;
            infoByRef[i.Ref] = n;
            return n;
        }

        // ------------------------------------------------------------------ 变化

        static bool Showing(IntPtr h)
        {
            return h != IntPtr.Zero && Native.IsWindow(h) && Native.IsWindowVisible(h);
        }

        static bool HasNewWindowOf(List<IntPtr> now, HashSet<long> before, uint pid)
        {
            foreach (IntPtr w in now)
            {
                if (before.Contains(w.ToInt64())) continue;
                uint wp;
                Native.GetWindowThreadProcessId(w, out wp);
                if (wp == pid && !NoiseClasses.Contains(ClassOf(w))) return true;
            }
            return false;
        }

        /** 关掉的窗口怎么说：模型见过编号的才说；弹出的菜单、下拉列表说「收起了」 */
        static string ClosedLine(IntPtr w)
        {
            int id;
            if (!winIdByHwnd.TryGetValue(w.ToInt64(), out id)) return null;
            return popupOwner.ContainsKey(w.ToInt64()) ? "菜单或列表 {w" + id + "} 收起了" : "关掉了窗口 {w" + id + "}";
        }

        /**
         * 一步操作之后的变化。windowsBefore 要用 TopWindows(true) 取（连同没有标题的小窗口），这样才认得出新弹出的菜单和下拉列表：
         * 有标题的新窗口（对话框、另存为、新开的程序）不管是谁的都报；没有标题的（右键菜单、下拉列表）只报操作的那个程序自己的。
         */
        static Dictionary<string, object> Changes(IntPtr hwnd, List<IntPtr> windowsBefore, int settleMs)
        {
            return Changes(hwnd, windowsBefore, settleMs, 0);
        }

        /** popupWaitMs：右键、菜单键这类会弹菜单的操作，菜单出来得慢一点，最多再等这么久 */
        static Dictionary<string, object> Changes(IntPtr hwnd, List<IntPtr> windowsBefore, int settleMs, int popupWaitMs)
        {
            if (settleMs > 0) Thread.Sleep(settleMs);
            Dictionary<string, object> res = new Dictionary<string, object>();
            List<string> lines = new List<string>();
            uint targetPid = 0;
            if (hwnd != IntPtr.Zero) Native.GetWindowThreadProcessId(hwnd, out targetPid);
            // 菜单里点了一项、菜单收起了：要看的是弹出菜单的那个窗口
            long ownerOfTarget;
            IntPtr owner = hwnd != IntPtr.Zero && popupOwner.TryGetValue(hwnd.ToInt64(), out ownerOfTarget) ? new IntPtr(ownerOfTarget) : hwnd;
            HashSet<long> before = new HashSet<long>();
            if (windowsBefore != null) foreach (IntPtr w in windowsBefore) before.Add(w.ToInt64());
            List<IntPtr> now = TopWindows(true);
            if (popupWaitMs > 0 && windowsBefore != null && targetPid != 0)
            {
                Stopwatch pw = Stopwatch.StartNew();
                while (!HasNewWindowOf(now, before, targetPid) && pw.ElapsedMilliseconds < popupWaitMs)
                {
                    Thread.Sleep(50);
                    now = TopWindows(true);
                }
            }
            IntPtr fg = Native.GetForegroundWindow();
            List<object> opened = new List<object>();
            List<string> closedLines = new List<string>();
            // 这一步弹出或收起的菜单 / 下拉列表占的地方：主窗口的控件树里也挂着它们的选项，比对主窗口时不再重复报
            List<Native.RECT> inPopups = new List<Native.RECT>();
            if (windowsBefore != null)
            {
                foreach (IntPtr w in now)
                {
                    if (before.Contains(w.ToInt64())) continue;
                    bool popup = !IsListable(w);
                    if (popup)
                    {
                        uint wp;
                        Native.GetWindowThreadProcessId(w, out wp);
                        if (targetPid == 0 || wp != targetPid || NoiseClasses.Contains(ClassOf(w))) continue;
                        popupOwner[w.ToInt64()] = owner.ToInt64();
                        popupRects[w.ToInt64()] = WindowRect(w);
                        inPopups.Add(popupRects[w.ToInt64()]);
                    }
                    Dictionary<string, object> info = WindowInfo(w, fg);
                    if (popup) info["popup"] = true;
                    opened.Add(info);
                    lines.Add(popup
                        ? "弹出了菜单或列表 {w" + info["id"] + "}（选项见下面）"
                        : "新窗口：{w" + info["id"] + "}「" + Clip((string)info["title"], 60) + "」（" + info["process"] + "）");
                }
                HashSet<long> nowSet = new HashSet<long>();
                foreach (IntPtr w in now) nowSet.Add(w.ToInt64());
                foreach (IntPtr w in windowsBefore)
                {
                    if (nowSet.Contains(w.ToInt64())) continue;
                    string line = ClosedLine(w);
                    if (line != null) closedLines.Add(line);
                    Native.RECT pr;
                    if (popupRects.TryGetValue(w.ToInt64(), out pr)) inPopups.Add(pr);
                }
            }
            res["opened"] = opened;
            IntPtr diff = hwnd;
            if (hwnd != IntPtr.Zero && !Showing(hwnd))
            {
                string line = ClosedLine(hwnd);
                if (line != null && !closedLines.Contains(line)) closedLines.Add(line);
                diff = owner != hwnd && Showing(owner) ? owner : IntPtr.Zero;
            }
            foreach (string line in closedLines) lines.Add(line);
            if (windowsBefore != null)
            {
                foreach (IntPtr w in windowsBefore)
                {
                    if (Native.IsWindow(w) && Native.IsWindowVisible(w)) continue;
                    popupOwner.Remove(w.ToInt64());
                    popupRects.Remove(w.ToInt64());
                }
            }
            if (diff != IntPtr.Zero && Showing(diff))
            {
                List<Info> prev;
                lastSnap.TryGetValue(diff.ToInt64(), out prev);
                Snap s = TakeSnap(diff, uia.ElementFromHandle(diff), 250);
                lastSnap[diff.ToInt64()] = s.All;
                if (prev != null) DiffLines(prev, s.All, lines, inPopups);
                res["window"] = WindowInfo(diff, fg);
                res["snapshot"] = SnapText(s, 14000);
                res["count"] = s.Count;
            }
            // 新弹出的窗口直接附上它的控件，省一次 snapshot
            if (opened.Count > 0)
            {
                Dictionary<string, object> first = (Dictionary<string, object>)opened[0];
                IntPtr w = new IntPtr(Convert.ToInt64(first["hwnd"]));
                try
                {
                    Snap s2 = TakeSnap(w, uia.ElementFromHandle(w), 150);
                    lastSnap[w.ToInt64()] = s2.All;
                    res["openedSnapshot"] = SnapText(s2, 8000);
                }
                catch { }
            }
            res["changes"] = lines;
            return res;
        }

        /** 控件的中心落在这些区域里（这一步弹出或收起的菜单、下拉列表） */
        static bool Inside(Info i, List<Native.RECT> areas)
        {
            if (areas == null || areas.Count == 0) return false;
            int cx = i.X + i.W / 2, cy = i.Y + i.H / 2;
            foreach (Native.RECT r in areas) if (cx >= r.Left && cx < r.Right && cy >= r.Top && cy < r.Bottom) return true;
            return false;
        }

        static void DiffLines(List<Info> prev, List<Info> now, List<string> lines, List<Native.RECT> skip)
        {
            Dictionary<int, Info> before = new Dictionary<int, Info>();
            foreach (Info i in prev) if (i.Ref > 0) before[i.Ref] = i;
            HashSet<int> seen = new HashSet<int>();
            List<string> appeared = new List<string>();
            List<string> changed = new List<string>();
            foreach (Info i in now)
            {
                if (i.Ref <= 0) continue;
                seen.Add(i.Ref);
                Info b;
                if (!before.TryGetValue(i.Ref, out b)) { if (i.Listed && !i.Offscreen && !Inside(i, skip)) appeared.Add(Line(i).Trim()); continue; }
                if (b.State() == i.State()) continue;
                string what = "";
                if (b.Name != i.Name) what += " 名字「" + Clip(b.Name, 30) + "」→「" + Clip(i.Name, 40) + "」";
                if ((b.Value ?? "") != (i.Value ?? "")) what += " 值「" + Clip(b.Value, 30) + "」→「" + Clip(i.Value, 60) + "」";
                if (b.Toggle != i.Toggle) what += i.Toggle == 1 ? " 勾上了" : " 取消了勾选";
                if (b.Expand != i.Expand) what += i.Expand == 1 ? " 展开了" : " 收起了";
                if (b.Selected != i.Selected) what += i.Selected ? " 选中了" : " 取消选中";
                if (b.Enabled != i.Enabled) what += i.Enabled ? " 变成可用" : " 变成不可用";
                // 焦点只对输入框有意义（接下来打的字会进这里）；点按钮时按钮拿到焦点不用说
                if (b.Focused != i.Focused && i.Focused && (i.Type == T_Edit || i.Type == T_Document || i.Type == T_ComboBox)) what += " 拿到了焦点";
                if (what.Length == 0) continue;
                changed.Add("[" + i.Ref + "] " + (TypeNames.ContainsKey(i.Type) ? TypeNames[i.Type] : "control") + what);
            }
            List<string> gone = new List<string>();
            foreach (KeyValuePair<int, Info> kv in before)
            {
                if (seen.Contains(kv.Key) || !kv.Value.Listed || kv.Value.Offscreen || Inside(kv.Value, skip)) continue;
                gone.Add(Line(kv.Value).Trim());
            }
            for (int k = 0; k < changed.Count && k < 15; k++) lines.Add(changed[k]);
            if (changed.Count > 15) lines.Add("……还有 " + (changed.Count - 15) + " 处变化");
            if (appeared.Count > 0) lines.Add("新出现 " + appeared.Count + " 个控件：" + string.Join("；", appeared.GetRange(0, Math.Min(12, appeared.Count))) + (appeared.Count > 12 ? "……" : ""));
            if (gone.Count > 0) lines.Add("不见了 " + gone.Count + " 个控件：" + string.Join("；", gone.GetRange(0, Math.Min(8, gone.Count))) + (gone.Count > 8 ? "……" : ""));
        }

        // ------------------------------------------------------------------ 操作

        static Dictionary<string, object> ElementOp(Dictionary<string, object> req)
        {
            Info i = Refresh(GetInfo(Int(req, "ref", 0)));
            IntPtr root = RootOf(new IntPtr(i.Hwnd));
            Dictionary<string, object> res = Ok();
            res["line"] = Line(i).Trim();
            res["name"] = i.Name;
            res["type"] = TypeNames.ContainsKey(i.Type) ? TypeNames[i.Type] : "control";
            res["value"] = i.Value ?? "";
            res["x"] = i.X; res["y"] = i.Y; res["w"] = i.W; res["h"] = i.H;
            res["window"] = WindowInfo(root, Native.GetForegroundWindow());
            // 看得见：中心点上面没有别的窗口。码班自己的提示条、亮圈（ignore 里的进程）盖着不算
            Native.POINT c = new Native.POINT { X = i.X + i.W / 2, Y = i.Y + i.H / 2 };
            IntPtr top = RootOf(Native.WindowFromPoint(c));
            uint topPid;
            Native.GetWindowThreadProcessId(top, out topPid);
            res["visible"] = i.W > 0 && i.H > 0 && (top == root || PidSet(req, "ignore").Contains(topPid));
            // 这样操作要不要动真鼠标键盘（要的话得先看用户是不是正在用电脑）
            bool item = i.Type == T_ListItem || i.Type == 50024 || i.Type == 50019 || i.Type == 50029 || i.Type == 50013;
            res["clickBackground"] = (item && i.HasSelect) || i.HasInvoke || i.HasToggle || (i.HasSelect && i.Type != T_Edit) || i.HasExpand;
            res["doubleBackground"] = (i.Type == T_ListItem || i.Type == 50024 || i.Type == 50029) && i.HasInvoke;
            res["typeBackground"] = i.HasValue && !i.ReadOnly;
            return res;
        }

        /** 截图上的一个点（按那张图的像素）落在哪个控件上：按坐标点之前先看看点的是什么 */
        static Dictionary<string, object> ElementAt(Dictionary<string, object> req)
        {
            IntPtr h = RootOf(ResolveWindow(req, true));
            int[] shot;
            if (!lastShot.TryGetValue(h.ToInt64(), out shot)) throw new HelperException("按坐标点之前先对这个窗口 screenshot：坐标按那张图算", "no_shot");
            double scale = shot[2] / 1000.0;
            tagPOINT p = new tagPOINT();
            p.x = shot[0] + (int)Math.Round(Int(req, "x", 0) / scale);
            p.y = shot[1] + (int)Math.Round(Int(req, "y", 0) / scale);
            Dictionary<string, object> res = Ok();
            res["sx"] = p.x; res["sy"] = p.y;
            res["window"] = WindowInfo(h, Native.GetForegroundWindow());
            uint wpid;
            Native.GetWindowThreadProcessId(h, out wpid);
            Info hit = null, other = null;
            try
            {
                IUIAutomationElement el = uia.ElementFromPoint(p).BuildUpdatedCache(oneCache);
                Info i = MakeInfo(el, h.ToInt64(), 0);
                if (el.CurrentProcessId == (int)wpid) hit = i; else other = i;
            }
            catch (COMException) { }
            // 那个位置上面盖着别的程序的窗口（例如屏幕上方码班的提示条）：按最近一次读到的控件位置认
            if (hit == null) hit = HitFromSnap(h, p.x, p.y) ?? other;
            res["name"] = hit == null ? "" : hit.Name;
            res["type"] = hit == null ? "" : TypeNames.ContainsKey(hit.Type) ? TypeNames[hit.Type] : "control";
            return res;
        }

        /** 最近一次 snapshot 里包含这个点的最小的控件 */
        static Info HitFromSnap(IntPtr h, int x, int y)
        {
            List<Info> snap;
            if (!lastSnap.TryGetValue(h.ToInt64(), out snap)) return null;
            Info best = null;
            long bestArea = long.MaxValue;
            foreach (Info i in snap)
            {
                if (!i.Listed || i.Offscreen || i.W <= 0 || i.H <= 0) continue;
                if (x < i.X || y < i.Y || x >= i.X + i.W || y >= i.Y + i.H) continue;
                long area = (long)i.W * i.H;
                if (area < bestArea) { best = i; bestArea = area; }
            }
            return best;
        }

        static Dictionary<string, object> Act(Dictionary<string, object> req)
        {
            string kind = Str(req, "kind") ?? "click";
            Info i = Refresh(GetInfo(Int(req, "ref", 0)));
            IntPtr root = RootOf(new IntPtr(i.Hwnd));
            if (!i.Enabled && kind != "focus" && kind != "scrollIntoView") throw new HelperException("控件 [" + i.Ref + "] 现在是不可用状态（灰的），先满足它的前提条件", "disabled");
            List<IntPtr> before = TopWindows(true);
            IntPtr fgBefore = Native.GetForegroundWindow();
            string method;
            switch (kind)
            {
                case "click": method = Click(i, root, Bool(req, "real", false)); break;
                case "double": method = DoubleClick(i, root, Bool(req, "real", false)); break;
                case "right": method = MouseOn(i, root, 2, false); break;
                case "type": method = SetText(i, root, Str(req, "text") ?? "", Bool(req, "clear", true), Bool(req, "submit", false)); break;
                case "select": method = SelectItem(i, root, Str(req, "value")); break;
                case "expand": method = ExpandOrCollapse(i, true); break;
                case "collapse": method = ExpandOrCollapse(i, false); break;
                case "toggle": ((IUIAutomationTogglePattern)Pattern(i, PAT_Toggle, "勾选")).Toggle(); method = "toggle"; break;
                case "focus": i.El.SetFocus(); method = "focus"; break;
                case "scroll": method = Scroll(i, Str(req, "direction") ?? "down", Int(req, "amount", 1)); break;
                case "scrollIntoView": ((IUIAutomationScrollItemPattern)Pattern(i, PAT_ScrollItem, "滚动到这里")).ScrollIntoView(); method = "scrollIntoView"; break;
                default: throw new HelperException("不认识的控件操作：" + kind, "bad_request");
            }
            Dictionary<string, object> res = Changes(root, before, Int(req, "settleMs", 150), kind == "right" ? 400 : 0);
            res["ok"] = true;
            res["method"] = method;
            res["target"] = Line(i).Trim();
            res["rect"] = new int[] { i.X, i.Y, i.W, i.H };
            if (!method.StartsWith("mouse") && !method.StartsWith("keyboard") && !method.EndsWith("+enter")) GiveBackForeground(fgBefore, root, res);
            return res;
        }

        /**
         * 用控件接口点 Win32 / WinForms 的按钮时，系统会顺手把那个程序切到前台（实测）。
         * 用户这会儿正在用电脑（1.5 秒内动过键盘鼠标）的话把前台还给用户，免得用户接着打的字落进被操作的程序。
         * 弹出了菜单、下拉列表、对话框的不还：它们离开前台就会自己收起。
         */
        static void GiveBackForeground(IntPtr fgBefore, IntPtr root, Dictionary<string, object> res)
        {
            IntPtr fgNow = Native.GetForegroundWindow();
            if (fgBefore == IntPtr.Zero || fgNow == fgBefore || !Showing(fgBefore)) return;
            object opened;
            if (res.TryGetValue("opened", out opened) && opened is List<object> && ((List<object>)opened).Count > 0) return;
            uint pidNow, pidRoot, pidBefore;
            Native.GetWindowThreadProcessId(fgNow, out pidNow);
            Native.GetWindowThreadProcessId(root, out pidRoot);
            Native.GetWindowThreadProcessId(fgBefore, out pidBefore);
            if (pidNow != pidRoot || pidBefore == pidRoot) return;
            bool ours;
            if (UserIdleMs(out ours) >= 1500 || ours) return;
            if (FocusWindow(fgBefore)) res["foregroundReturned"] = true;
        }

        static long UserIdleMs(out bool ours)
        {
            Native.LASTINPUTINFO li = new Native.LASTINPUTINFO();
            li.cbSize = (uint)Marshal.SizeOf(typeof(Native.LASTINPUTINFO));
            Native.GetLastInputInfo(ref li);
            uint now = (uint)Environment.TickCount;
            // 码班自己刚发的键盘鼠标也会刷新「最后一次输入」，那一下不算用户的
            ours = lastInjectTick != 0 && li.dwTime - lastInjectTick < 400;
            return (long)(now - li.dwTime);
        }

        static object Pattern(Info i, int id, string what)
        {
            object p = i.El.GetCurrentPattern(id);
            if (p == null) throw new HelperException("控件 [" + i.Ref + "] 不支持" + what, "unsupported");
            return p;
        }

        static string Click(Info i, IntPtr root, bool real)
        {
            if (!real)
            {
                // 先用控件自己的接口：不动鼠标、不抢前台，窗口在后面也能点。
                // 列表项、树节点、标签页、单选框「点一下」是选中它；它们的 Invoke 往往是双击（资源管理器里等于打开文件），
                // 所以先 Select。真要打开用 double。
                bool item = i.Type == T_ListItem || i.Type == 50024 || i.Type == 50019 || i.Type == 50029 || i.Type == 50013;
                if (item && i.HasSelect) { ((IUIAutomationSelectionItemPattern)i.El.GetCurrentPattern(PAT_SelectionItem)).Select(); return "select"; }
                if (i.HasInvoke) { ((IUIAutomationInvokePattern)i.El.GetCurrentPattern(PAT_Invoke)).Invoke(); return "invoke"; }
                if (i.HasToggle) { ((IUIAutomationTogglePattern)i.El.GetCurrentPattern(PAT_Toggle)).Toggle(); return "toggle"; }
                if (i.HasSelect && i.Type != T_Edit) { ((IUIAutomationSelectionItemPattern)i.El.GetCurrentPattern(PAT_SelectionItem)).Select(); return "select"; }
                if (i.HasExpand) { ExpandOrCollapse(i, i.Expand != 1); return i.Expand == 1 ? "collapse" : "expand"; }
                if (i.HasLegacy && i.Type != T_Edit && i.Type != T_Document)
                {
                    try
                    {
                        IUIAutomationLegacyIAccessiblePattern lp = (IUIAutomationLegacyIAccessiblePattern)i.El.GetCurrentPattern(PAT_Legacy);
                        if (!string.IsNullOrEmpty(lp.CurrentDefaultAction)) { lp.DoDefaultAction(); return "default"; }
                    }
                    catch (COMException) { }
                }
            }
            return MouseOn(i, root, 0, false);
        }

        /** 双击：列表项（打开文件、进入文件夹）先用它的 Invoke，它就是双击；别的用真鼠标 */
        static string DoubleClick(Info i, IntPtr root, bool real)
        {
            bool item = i.Type == T_ListItem || i.Type == 50024 || i.Type == 50029;
            if (!real && item && i.HasInvoke) { ((IUIAutomationInvokePattern)i.El.GetCurrentPattern(PAT_Invoke)).Invoke(); return "invoke"; }
            return MouseOn(i, root, 1, true);
        }

        static string ExpandOrCollapse(Info i, bool expand)
        {
            IUIAutomationExpandCollapsePattern p = (IUIAutomationExpandCollapsePattern)Pattern(i, PAT_ExpandCollapse, "展开 / 收起");
            if (expand) p.Expand(); else p.Collapse();
            return expand ? "expand" : "collapse";
        }

        static string SetText(Info i, IntPtr root, string text, bool clear, bool submit)
        {
            string method;
            if (i.HasValue && !i.ReadOnly)
            {
                IUIAutomationValuePattern vp = (IUIAutomationValuePattern)i.El.GetCurrentPattern(PAT_Value);
                string value = clear ? text : (vp.CurrentValue ?? "") + text;
                vp.SetValue(value);
                method = "value";
                if (submit)
                {
                    FocusWindow(root);
                    try { i.El.SetFocus(); } catch (COMException) { }
                    SendCombo(new ushort[0], 0x0D);
                    method = "value+enter";
                }
                return method;
            }
            // 不支持直接设值的输入框（富文本、自绘）：点进去用键盘打字
            if (!FocusWindow(root)) throw new HelperException("没法把窗口切到前台，键盘输入不了", "foreground");
            try { i.El.SetFocus(); } catch (COMException) { MouseOn(i, root, 0, false); }
            if (clear) { SendCombo(new ushort[] { 0x11 }, 0x41); SendCombo(new ushort[0], 0x2E); }
            SendText(text);
            if (submit) SendCombo(new ushort[0], 0x0D);
            return submit ? "keyboard+enter" : "keyboard";
        }

        static string SelectItem(Info i, IntPtr root, string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                if (i.HasSelect) { ((IUIAutomationSelectionItemPattern)i.El.GetCurrentPattern(PAT_SelectionItem)).Select(); return "select"; }
                throw new HelperException("select 要给 value（选项的文字）", "bad_request");
            }
            // 下拉框收着时选项不在界面树里：先展开
            bool expanded = false;
            List<IntPtr> before = TopWindows(true);
            if (i.HasExpand && i.Expand != 1)
            {
                try { ((IUIAutomationExpandCollapsePattern)i.El.GetCurrentPattern(PAT_ExpandCollapse)).Expand(); expanded = true; } catch (COMException) { }
            }
            else if (!i.HasExpand && i.Type == T_ComboBox)
            {
                // Win32 / WinForms 的下拉框没有展开接口，旁边那个「打开」小按钮可以按
                try
                {
                    IUIAutomationElement btn = i.El.FindFirst(TreeScope.TreeScope_Children, uia.CreatePropertyCondition(P_ControlType, T_Button));
                    IUIAutomationInvokePattern ip = btn == null ? null : btn.GetCurrentPattern(PAT_Invoke) as IUIAutomationInvokePattern;
                    if (ip != null) { ip.Invoke(); expanded = true; }
                }
                catch (COMException) { }
            }
            IUIAutomationCondition cond = uia.CreatePropertyCondition(P_Name, value);
            IUIAutomationElement item = null;
            uint pid;
            Native.GetWindowThreadProcessId(root, out pid);
            Stopwatch sw = Stopwatch.StartNew();
            while (item == null && sw.ElapsedMilliseconds < 800)
            {
                item = i.El.FindFirst(TreeScope.TreeScope_Descendants, cond);
                if (item != null) break;
                // 下拉列表常常是同一个程序新弹出的顶层小窗口（Win32 的 ComboLBox、各种自绘下拉）
                HashSet<long> old = new HashSet<long>();
                foreach (IntPtr w in before) old.Add(w.ToInt64());
                foreach (IntPtr w in TopWindows(true))
                {
                    uint wp;
                    Native.GetWindowThreadProcessId(w, out wp);
                    if (wp != pid || old.Contains(w.ToInt64())) continue;
                    try { item = uia.ElementFromHandle(w).FindFirst(TreeScope.TreeScope_Subtree, cond); } catch (COMException) { }
                    if (item != null) break;
                }
                if (item == null) Thread.Sleep(60);
            }
            if (item == null)
            {
                if (expanded) CloseDropDown(i);
                throw new HelperException("在 [" + i.Ref + "] 里没找到选项「" + value + "」，先 snapshot 看看有哪些选项", "no_option");
            }
            // 用 Select 选中：Win32 下拉列表项的 Invoke 是「双击」，第二下会落到列表收起后露出来的别的控件上（实测选中了下面列表里的一项）
            IUIAutomationSelectionItemPattern sp = item.GetCurrentPattern(PAT_SelectionItem) as IUIAutomationSelectionItemPattern;
            if (sp != null) sp.Select();
            else
            {
                IUIAutomationInvokePattern inv = item.GetCurrentPattern(PAT_Invoke) as IUIAutomationInvokePattern;
                if (inv == null) throw new HelperException("选项「" + value + "」不能直接选", "unsupported");
                inv.Invoke();
                expanded = false; // 点了选项，列表自己会收起
            }
            if (expanded)
            {
                Thread.Sleep(40);
                bool stillOpen = true;
                try
                {
                    IUIAutomationExpandCollapsePattern ec = i.El.GetCurrentPattern(PAT_ExpandCollapse) as IUIAutomationExpandCollapsePattern;
                    if (ec != null) stillOpen = ec.CurrentExpandCollapseState == ExpandCollapseState.ExpandCollapseState_Expanded;
                }
                catch (COMException) { }
                if (stillOpen) CloseDropDown(i);
            }
            return "select";
        }

        /** 没选成时把打开的下拉列表收回去：有展开接口用它，没有就再按一次旁边的小按钮 */
        static void CloseDropDown(Info i)
        {
            try
            {
                IUIAutomationExpandCollapsePattern ec = i.El.GetCurrentPattern(PAT_ExpandCollapse) as IUIAutomationExpandCollapsePattern;
                if (ec != null) { ec.Collapse(); return; }
                IUIAutomationElement btn = i.El.FindFirst(TreeScope.TreeScope_Children, uia.CreatePropertyCondition(P_ControlType, T_Button));
                IUIAutomationInvokePattern ip = btn == null ? null : btn.GetCurrentPattern(PAT_Invoke) as IUIAutomationInvokePattern;
                if (ip != null) ip.Invoke();
            }
            catch (COMException) { }
        }

        static string Scroll(Info i, string direction, int amount)
        {
            IUIAutomationScrollPattern sp = i.El.GetCurrentPattern(PAT_Scroll) as IUIAutomationScrollPattern;
            if (sp == null) throw new HelperException("控件 [" + i.Ref + "] 不能滚动，试试 press PageDown", "unsupported");
            ScrollAmount none = ScrollAmount.ScrollAmount_NoAmount;
            ScrollAmount big = amount > 0 ? ScrollAmount.ScrollAmount_LargeIncrement : ScrollAmount.ScrollAmount_LargeDecrement;
            int times = Math.Max(1, Math.Min(20, Math.Abs(amount)));
            for (int k = 0; k < times; k++)
            {
                if (direction == "down") sp.Scroll(none, ScrollAmount.ScrollAmount_LargeIncrement);
                else if (direction == "up") sp.Scroll(none, ScrollAmount.ScrollAmount_LargeDecrement);
                else if (direction == "right") sp.Scroll(ScrollAmount.ScrollAmount_LargeIncrement, none);
                else if (direction == "left") sp.Scroll(ScrollAmount.ScrollAmount_LargeDecrement, none);
                else sp.Scroll(none, big);
            }
            return "scroll";
        }

        // ------------------------------------------------------------------ 真鼠标键盘

        static void Inject(Native.INPUT[] inputs)
        {
            uint sent = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
            lastInjectTick = (uint)Environment.TickCount;
            // 锁屏时系统不收模拟的键盘鼠标：说清楚，别让模型以为点到了
            if (sent != inputs.Length)
                throw new HelperException(InputDesktopLocked() ? "电脑锁屏了，发不了鼠标键盘" : "系统没让码班发鼠标键盘（前台可能是用管理员权限运行的程序）", "input_blocked");
        }

        /** 锁屏了（或者正显示「是否允许更改」那种安全桌面）：这时发不了鼠标键盘，也切不了前台 */
        static bool InputDesktopLocked()
        {
            IntPtr d = Native.OpenInputDesktop(0, false, 0x0100); // DESKTOP_SWITCHDESKTOP
            if (d == IntPtr.Zero) return true;
            Native.CloseDesktop(d);
            return false;
        }

        static Native.INPUT Key(ushort vk, ushort scan, uint flags)
        {
            Native.INPUT x = new Native.INPUT();
            x.type = 1;
            x.u.ki.wVk = vk;
            x.u.ki.wScan = scan;
            x.u.ki.dwFlags = flags;
            return x;
        }

        static bool Extended(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90;
        }

        static void SendCombo(ushort[] mods, ushort vk)
        {
            List<Native.INPUT> list = new List<Native.INPUT>();
            foreach (ushort m in mods) list.Add(Key(m, 0, Extended(m) ? 1u : 0u));
            list.Add(Key(vk, 0, Extended(vk) ? 1u : 0u));
            list.Add(Key(vk, 0, (Extended(vk) ? 1u : 0u) | 2u));
            for (int k = mods.Length - 1; k >= 0; k--) list.Add(Key(mods[k], 0, (Extended(mods[k]) ? 1u : 0u) | 2u));
            Inject(list.ToArray());
        }

        static void SendText(string text)
        {
            List<Native.INPUT> list = new List<Native.INPUT>();
            foreach (char ch in text)
            {
                if (ch == '\r') continue;
                if (ch == '\n') { list.Add(Key(0x0D, 0, 0)); list.Add(Key(0x0D, 0, 2)); continue; }
                if (ch == '\t') { list.Add(Key(0x09, 0, 0)); list.Add(Key(0x09, 0, 2)); continue; }
                list.Add(Key(0, ch, 4)); // KEYEVENTF_UNICODE
                list.Add(Key(0, ch, 4 | 2));
            }
            for (int k = 0; k < list.Count; k += 200)
            {
                Inject(list.GetRange(k, Math.Min(200, list.Count - k)).ToArray());
                Thread.Sleep(5);
            }
        }

        static readonly Dictionary<string, ushort> KeyNames = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
            {"enter",0x0D},{"return",0x0D},{"tab",0x09},{"esc",0x1B},{"escape",0x1B},{"backspace",0x08},{"delete",0x2E},{"del",0x2E},
            {"insert",0x2D},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},{"up",0x26},{"down",0x28},{"left",0x25},{"right",0x27},
            {"arrowup",0x26},{"arrowdown",0x28},{"arrowleft",0x25},{"arrowright",0x27},{"space",0x20},{"apps",0x5D},{"menu",0x5D},
            {"printscreen",0x2C},{"capslock",0x14},{"numlock",0x90},{"pause",0x13}};

        /** "Ctrl+Shift+S"、"Alt+F4"、"Enter" → 修饰键 + 主键 */
        static void ParseKeys(string spec, out ushort[] mods, out ushort vk)
        {
            List<ushort> m = new List<ushort>();
            vk = 0;
            string[] parts = spec.Split('+');
            for (int k = 0; k < parts.Length; k++)
            {
                string p = parts[k].Trim();
                if (p.Length == 0 && k == parts.Length - 1) p = "+";
                string low = p.ToLowerInvariant();
                if (low == "ctrl" || low == "control") { m.Add(0x11); continue; }
                if (low == "shift") { m.Add(0x10); continue; }
                if (low == "alt") { m.Add(0x12); continue; }
                if (low == "win" || low == "meta" || low == "cmd" || low == "windows") { m.Add(0x5B); continue; }
                ushort named;
                if (KeyNames.TryGetValue(low, out named)) { vk = named; continue; }
                if (low.Length >= 2 && low[0] == 'f')
                {
                    int f;
                    if (int.TryParse(low.Substring(1), out f) && f >= 1 && f <= 24) { vk = (ushort)(0x70 + f - 1); continue; }
                }
                if (p.Length == 1)
                {
                    char c = char.ToUpperInvariant(p[0]);
                    if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) { vk = c; continue; }
                    short scan = Native.VkKeyScan(p[0]);
                    if (scan != -1)
                    {
                        vk = (ushort)(scan & 0xFF);
                        if ((scan & 0x100) != 0 && !m.Contains(0x10)) m.Add(0x10);
                        continue;
                    }
                }
                throw new HelperException("不认识的按键：" + p, "bad_request");
            }
            if (vk == 0 && m.Count > 0) { vk = m[m.Count - 1]; m.RemoveAt(m.Count - 1); }
            if (vk == 0) throw new HelperException("没写要按哪个键", "bad_request");
            mods = m.ToArray();
        }

        static Dictionary<string, object> Keys(Dictionary<string, object> req)
        {
            string spec = Str(req, "keys");
            if (string.IsNullOrEmpty(spec)) throw new HelperException("keys 必填，例如 Ctrl+S、Enter、Alt+F4", "bad_request");
            ushort[] mods; ushort vk;
            ParseKeys(spec, out mods, out vk);
            IntPtr h = RootOf(ResolveWindow(req, false));
            if (!FocusWindow(h)) throw new HelperException("没法把窗口切到前台，按键会按到别的窗口上，所以没按", "foreground");
            List<IntPtr> before = TopWindows(true);
            int times = Math.Max(1, Math.Min(50, Int(req, "repeat", 1)));
            for (int k = 0; k < times; k++) SendCombo(mods, vk);
            // 菜单键、Shift+F10、Alt+字母会弹菜单：多等一会儿菜单
            bool menuKey = vk == 0x5D || (vk == 0x79 && Array.IndexOf(mods, (ushort)0x10) >= 0) || (mods.Length == 1 && mods[0] == 0x12 && ((vk >= 0x41 && vk <= 0x5A) || vk == 0x20));
            Dictionary<string, object> res = Changes(h, before, Int(req, "settleMs", 200), menuKey ? 400 : 0);
            res["ok"] = true;
            res["method"] = "keyboard";
            return res;
        }

        static Dictionary<string, object> TypeText(Dictionary<string, object> req)
        {
            string text = Str(req, "text") ?? "";
            IntPtr h = RootOf(ResolveWindow(req, false));
            if (!FocusWindow(h)) throw new HelperException("没法把窗口切到前台，键盘输入不了", "foreground");
            List<IntPtr> before = TopWindows(true);
            SendText(text);
            if (Bool(req, "submit", false)) SendCombo(new ushort[0], 0x0D);
            Dictionary<string, object> res = Changes(h, before, Int(req, "settleMs", 150));
            res["ok"] = true;
            res["method"] = "keyboard";
            return res;
        }

        static void MouseAt(int x, int y, int button, bool dbl)
        {
            Native.POINT old;
            Native.GetCursorPos(out old);
            Native.SetCursorPos(x, y);
            try
            {
                Thread.Sleep(30);
                uint down = button == 2 ? 0x0008u : 0x0002u, up = button == 2 ? 0x0010u : 0x0004u;
                int clicks = dbl ? 2 : 1;
                for (int k = 0; k < clicks; k++)
                {
                    Native.INPUT a = new Native.INPUT(); a.type = 0; a.u.mi.dwFlags = down;
                    Native.INPUT b = new Native.INPUT(); b.type = 0; b.u.mi.dwFlags = up;
                    Inject(new Native.INPUT[] { a, b });
                    if (dbl && k == 0) Thread.Sleep(40);
                }
                Thread.Sleep(30);
            }
            finally
            {
                // 点完把指针放回原处：用户手边的鼠标不会莫名其妙跑掉
                Native.SetCursorPos(old.X, old.Y);
            }
        }

        /** 真鼠标点下去会不会落在这个窗口上：被别的窗口挡着就先把它切到前台，再看一次（切过去了还挡着就不点） */
        static bool PointOn(Native.POINT pt, IntPtr root)
        {
            if (RootOf(Native.WindowFromPoint(pt)) == root) return true;
            if (!FocusWindow(root)) return false;
            Thread.Sleep(60);
            return RootOf(Native.WindowFromPoint(pt)) == root;
        }

        static string MouseOn(Info i, IntPtr root, int button, bool dbl)
        {
            if (i.W <= 0 || i.H <= 0) throw new HelperException("控件 [" + i.Ref + "] 现在不在屏幕上，先 scrollIntoView 或者把窗口切到前台", "offscreen");
            int x = i.X + i.W / 2, y = i.Y + i.H / 2;
            try
            {
                tagPOINT p;
                if (i.El.GetClickablePoint(out p) != 0) { x = p.x; y = p.y; }
            }
            catch (COMException) { }
            Native.POINT pt = new Native.POINT { X = x, Y = y };
            if (!PointOn(pt, root)) throw new HelperException("那个位置被别的窗口挡着，所以没点", "covered");
            MouseAt(x, y, button, dbl);
            return button == 2 ? "mouse-right" : dbl ? "mouse-double" : "mouse";
        }

        static Dictionary<string, object> ClickAt(Dictionary<string, object> req)
        {
            IntPtr h = RootOf(ResolveWindow(req, true));
            int[] shot;
            if (!lastShot.TryGetValue(h.ToInt64(), out shot)) throw new HelperException("按坐标点之前先对这个窗口 screenshot：坐标按那张图算", "no_shot");
            double scale = shot[2] / 1000.0;
            int x = shot[0] + (int)Math.Round(Int(req, "x", 0) / scale);
            int y = shot[1] + (int)Math.Round(Int(req, "y", 0) / scale);
            Native.RECT r = WindowRect(h);
            if (x < r.Left || x >= r.Right || y < r.Top || y >= r.Bottom) throw new HelperException("坐标在窗口外面", "bad_request");
            Native.POINT pt = new Native.POINT { X = x, Y = y };
            if (!PointOn(pt, h)) throw new HelperException("那个位置被别的窗口挡着，所以没点", "covered");
            List<IntPtr> before = TopWindows(true);
            bool right = Str(req, "button") == "right";
            MouseAt(x, y, right ? 2 : 0, Bool(req, "double", false));
            Dictionary<string, object> res = Changes(h, before, Int(req, "settleMs", 200), right ? 400 : 0);
            res["ok"] = true;
            res["method"] = "mouse";
            return res;
        }

        static Dictionary<string, object> UserActive()
        {
            bool ours;
            long idle = UserIdleMs(out ours);
            Dictionary<string, object> res = Ok();
            res["idleMs"] = idle;
            res["byUs"] = ours;
            res["locked"] = InputDesktopLocked();
            return res;
        }

        // ------------------------------------------------------------------ 截图

        static Dictionary<string, object> Screenshot(Dictionary<string, object> req)
        {
            IntPtr h = RootOf(ResolveWindow(req, false));
            if (Native.IsIconic(h)) throw new HelperException("窗口最小化了，先 focus 把它恢复", "minimized");
            Native.RECT r = WindowRect(h);
            Native.RECT full;
            Native.GetWindowRect(h, out full);
            int w = full.Right - full.Left, hh = full.Bottom - full.Top;
            if (w <= 0 || hh <= 0) throw new HelperException("窗口没有大小", "error");
            int maxW = Math.Max(320, Math.Min(2400, Int(req, "maxWidth", 1280)));
            using (Bitmap bmp = new Bitmap(w, hh, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    IntPtr hdc = g.GetHdc();
                    bool ok = Native.PrintWindow(h, hdc, 2); // PW_RENDERFULLCONTENT
                    g.ReleaseHdc(hdc);
                    if (!ok) throw new HelperException("这个窗口截不了图", "error");
                }
                // 裁掉看不见的阴影边框
                Rectangle crop = new Rectangle(Math.Max(0, r.Left - full.Left), Math.Max(0, r.Top - full.Top), Math.Min(w, r.Right - r.Left), Math.Min(hh, r.Bottom - r.Top));
                double scale = Math.Min(1.0, (double)maxW / crop.Width);
                int outW = Math.Max(1, (int)Math.Round(crop.Width * scale)), outH = Math.Max(1, (int)Math.Round(crop.Height * scale));
                // 不认高分屏的程序按 96 DPI 画、系统再放大显示，PrintWindow 截到的是放大之前那张小图（只占左上角）：
                // 按比例取那一块再放大，图上的位置才和控件的真实位置（物理像素）对得上
                double rs = RenderScale(h);
                Rectangle src = rs > 1.0
                    ? new Rectangle((int)Math.Round(crop.X / rs), (int)Math.Round(crop.Y / rs), Math.Max(1, (int)Math.Round(crop.Width / rs)), Math.Max(1, (int)Math.Round(crop.Height / rs)))
                    : crop;
                using (Bitmap outBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                {
                    using (Graphics g = Graphics.FromImage(outBmp))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.DrawImage(bmp, new Rectangle(0, 0, outW, outH), src, GraphicsUnit.Pixel);
                        if (Bool(req, "marks", true)) DrawMarks(g, h, r.Left, r.Top, scale);
                    }
                    lastShot[h.ToInt64()] = new int[] { r.Left, r.Top, (int)Math.Round(scale * 1000) };
                    using (MemoryStream ms = new MemoryStream())
                    {
                        ImageCodecInfo jpeg = null;
                        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
                        EncoderParameters ep = new EncoderParameters(1);
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
                        outBmp.Save(ms, jpeg, ep);
                        Dictionary<string, object> res = Ok();
                        res["image"] = Convert.ToBase64String(ms.ToArray());
                        res["width"] = outW;
                        res["height"] = outH;
                        res["window"] = WindowInfo(h, Native.GetForegroundWindow());
                        return res;
                    }
                }
            }
        }

        /** 窗口所在显示器的 DPI ÷ 窗口自己画图用的 DPI：不认高分屏的老程序在 125% 的屏幕上是 1.25，认的是 1 */
        static double RenderScale(IntPtr h)
        {
            try
            {
                uint wdpi = Native.GetDpiForWindow(h);
                uint mx, my;
                if (wdpi == 0 || Native.GetDpiForMonitor(Native.MonitorFromWindow(h, 2), 0, out mx, out my) != 0 || mx == 0) return 1.0;
                double s = (double)mx / wdpi;
                return s > 1.01 ? s : 1.0;
            }
            catch (EntryPointNotFoundException) { return 1.0; }
            catch (DllNotFoundException) { return 1.0; }
        }

        /** 把上一次 snapshot 里的控件编号画在图上：看图的模型可以直接说「点 [12]」，不用估坐标 */
        static void DrawMarks(Graphics g, IntPtr h, int left, int top, double scale)
        {
            List<Info> snap;
            if (!lastSnap.TryGetValue(h.ToInt64(), out snap)) return;
            using (Font f = new Font("Segoe UI", 9f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (Pen pen = new Pen(Color.FromArgb(220, 255, 64, 129), 1.5f))
            using (SolidBrush bg = new SolidBrush(Color.FromArgb(230, 255, 64, 129)))
            using (SolidBrush fg = new SolidBrush(Color.White))
            {
                int drawn = 0;
                foreach (Info i in snap)
                {
                    if (i.Ref <= 0 || i.W <= 2 || i.H <= 2 || !i.Listed || i.Offscreen || drawn > 400) continue;
                    bool actionable = i.HasInvoke || i.HasToggle || i.HasSelect || i.HasExpand || i.HasValue;
                    if (!actionable) continue;
                    float x = (float)((i.X - left) * scale), y = (float)((i.Y - top) * scale), w = (float)(i.W * scale), hh = (float)(i.H * scale);
                    g.DrawRectangle(pen, x, y, w, hh);
                    string label = i.Ref.ToString();
                    SizeF sz = g.MeasureString(label, f);
                    g.FillRectangle(bg, x, Math.Max(0, y - sz.Height + 2), sz.Width + 2, sz.Height);
                    g.DrawString(label, f, fg, x + 1, Math.Max(0, y - sz.Height + 2));
                    drawn++;
                }
            }
        }

        // ------------------------------------------------------------------ 等待

        static Dictionary<string, object> WaitOp(Dictionary<string, object> req)
        {
            int timeout = Math.Max(100, Math.Min(30000, Int(req, "timeoutMs", 10000)));
            string text = Str(req, "text");
            Stopwatch sw = Stopwatch.StartNew();
            List<IntPtr> before = TopWindows(true);
            int ms = Int(req, "ms", 0);
            if (string.IsNullOrEmpty(text))
            {
                while (sw.ElapsedMilliseconds < Math.Min(ms > 0 ? ms : 1000, 15000) && !stopRequested) Thread.Sleep(50);
                Dictionary<string, object> plain = Changes(IntPtr.Zero, before, 0);
                plain["ok"] = true;
                return plain;
            }
            IntPtr target = IntPtr.Zero;
            if (Int(req, "window", 0) > 0) target = RootOf(ResolveWindow(req, true));
            // 控件名里含有这段字就算（不分大小写）：「已保存到 D:\报告.docx」也能等到「已保存」。老系统不支持包含匹配就按整段相等
            IUIAutomationCondition nameCond;
            try { nameCond = uia.CreatePropertyConditionEx(P_Name, text, (PropertyConditionFlags)3); }
            catch (ArgumentException) { nameCond = uia.CreatePropertyCondition(P_Name, text); }
            catch (COMException) { nameCond = uia.CreatePropertyCondition(P_Name, text); }
            // 码班自己的窗口不算：对话里写着的字不是程序弹出来的
            HashSet<uint> exclude = PidSet(req, "exclude");
            while (sw.ElapsedMilliseconds < timeout)
            {
                if (stopRequested) throw new HelperException("用户叫停了", "stopped");
                foreach (IntPtr w in TopWindows(false))
                {
                    if (target != IntPtr.Zero && w != target) continue;
                    uint wp;
                    Native.GetWindowThreadProcessId(w, out wp);
                    if (exclude.Contains(wp)) continue;
                    if (WindowTitle(w).IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0) return Found(w, before, "窗口标题里出现了「" + text + "」");
                }
                IntPtr probe = target != IntPtr.Zero ? target : RootOf(Native.GetForegroundWindow());
                uint pp = 0;
                if (probe != IntPtr.Zero) Native.GetWindowThreadProcessId(probe, out pp);
                if (probe != IntPtr.Zero && !exclude.Contains(pp))
                {
                    try
                    {
                        IUIAutomationElement hit = uia.ElementFromHandle(probe).FindFirst(TreeScope.TreeScope_Descendants, nameCond);
                        if (hit != null) return Found(probe, before, "出现了「" + text + "」");
                    }
                    catch (COMException) { }
                }
                Thread.Sleep(120);
            }
            throw new HelperException("等了 " + (timeout / 1000.0).ToString("0.#") + " 秒，「" + text + "」还没出现", "timeout");
        }

        /** 请求里的一组进程号（码班自己的进程） */
        static HashSet<uint> PidSet(Dictionary<string, object> req, string key)
        {
            HashSet<uint> set = new HashSet<uint>();
            object v;
            if (req.TryGetValue(key, out v) && v is System.Collections.IEnumerable && !(v is string))
                foreach (object o in (System.Collections.IEnumerable)v) { try { set.Add(Convert.ToUInt32(o)); } catch { } }
            return set;
        }

        static Dictionary<string, object> Found(IntPtr w, List<IntPtr> before, string why)
        {
            Dictionary<string, object> res = Changes(w, before, 0);
            res["ok"] = true;
            res["found"] = why;
            return res;
        }
    }
}
