// Windows UI Automation and Win32 input, hosted outside Electron's UI thread.
// No shell evaluation or clipboard access. Only the foreground window can receive input.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Text;

public static class MaliangDesktop {
    [StructLayout(LayoutKind.Sequential)]
    struct Pixel { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    struct WindowRect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct LastInput { public uint size, time; }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y, data; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)]
    struct Key { public ushort code, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)]
    struct Event {
        [FieldOffset(0)] public Mouse mouse;
        [FieldOffset(0)] public Key key;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint type; public Event data; }

    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out WindowRect bounds, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out WindowRect bounds);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);

    public sealed class Request {
        public string method, kind, value, name;
        public int x, y, pid;
        public bool keyboard;
    }
    sealed class Target {
        public int pid;
        public string app, window, role, name, identity; // Local UIA runtime ID, never sent to the model.
        public bool secure, focused, newDocument, readOnly;
        // Private details are retained for one recheck, never serialized.
        internal Rect bounds;
        internal InvokePattern invoke;
        internal int x, y;
        internal bool keyboard;
    }
    static int self;
    static IntPtr previous;
    static Target pending;
    // Per-task only. A tab title cannot establish the path of a document.
    static Target created;

    static int Owner(IntPtr window) {
        int pid;
        return window != IntPtr.Zero && GetWindowThreadProcessId(window, out pid) != 0 && pid != self ? pid : 0;
    }
    static IntPtr At(int x, int y) {
        return GetAncestor(WindowFromPoint(new Pixel { x = x, y = y }), 2); // GA_ROOT
    }
    static bool Active(IntPtr hwnd) {
        return Owner(hwnd) != 0 && hwnd == GetForegroundWindow() && IsWindowVisible(hwnd) &&
            IsWindowEnabled(hwnd) && !IsIconic(hwnd);
    }
    static string App(int pid, bool path) {
        if (pid <= 0) return "";
        try {
            using (var process = Process.GetProcessById(pid))
                return path ? process.MainModule.FileName : process.ProcessName;
        } catch { return ""; }
    }
    static bool SystemNotepad(string path) {
        if (String.Equals(path, Path.Combine(Environment.SystemDirectory, "notepad.exe"), StringComparison.OrdinalIgnoreCase)) return true;
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps") + "\\";
        return path.StartsWith(root, StringComparison.OrdinalIgnoreCase) &&
            Regex.IsMatch(path.Substring(root.Length), @"^Microsoft\.WindowsNotepad_[\w.]+__8wekyb3d8bbwe\\Notepad\\Notepad\.exe$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }
    static string Role(AutomationElement element, AutomationElement.AutomationElementInformation info, out bool readOnly) {
        readOnly = false;
        var type = info.ControlType;
        // Most Document nodes (including web pages) are not input fields.
        // Only promote a writable RichEdit from the system Notepad process.
        if (type == ControlType.Document && info.ClassName == "RichEditD2DPT" && info.IsKeyboardFocusable &&
            !info.IsPassword && SystemNotepad(App(info.ProcessId, true))) {
            object value;
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out value)) {
                readOnly = ((ValuePattern)value).Current.IsReadOnly;
                if (!readOnly) return "AXTextArea";
            }
        }
        if (type == ControlType.Edit) {
            object value;
            if (!info.IsPassword && element.TryGetCurrentPattern(ValuePattern.Pattern, out value))
                readOnly = ((ValuePattern)value).Current.IsReadOnly;
            return readOnly ? "WindowPoint" : "AXTextField";
        }
        if (type == ControlType.ComboBox) return "AXComboBox";
        if (type == ControlType.Button) return "AXButton";
        if (type == ControlType.ListItem || type == ControlType.DataItem || type == ControlType.TreeItem) return "AXRow";
        if (type == ControlType.Text) return "AXStaticText";
        if (type == ControlType.Pane || type == ControlType.Window || type == ControlType.Document ||
            type == ControlType.Custom || type == ControlType.Group) return "WindowPoint";
        return type.ProgrammaticName;
    }
    static bool Editor(string role) {
        return role == "AXTextField" || role == "AXComboBox" || role == "AXTextArea";
    }
    static bool Usable(AutomationElement.AutomationElementInformation info, int pid) {
        return info.ProcessId == pid && info.IsEnabled && !info.IsOffscreen && !info.BoundingRectangle.IsEmpty;
    }
    static object FocusedField() {
        var window = GetForegroundWindow();
        if (!Active(window)) return null;
        var element = AutomationElement.FocusedElement;
        if (element == null) return null;
        var info = element.Current;
        if (!info.HasKeyboardFocus || info.IsPassword || !Usable(info, Owner(window))) return null;
        bool readOnly;
        var role = Role(element, info, out readOnly);
        if (!Editor(role)) return null;
        var box = info.BoundingRectangle;
        // Anchor the visual change check near the insertion point, not in
        // the middle of a large blank document. Never fetch text or names.
        object pattern;
        if (role == "AXTextArea" && element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
            var selection = ((TextPattern)pattern).GetSelection();
            if (selection.Length == 1) {
                var lines = selection[0].GetBoundingRectangles();
                if (lines.Length > 0 && box.Contains(lines[0])) box = lines[0];
            }
        }
        int x = (int)(box.X + box.Width / 2), y = (int)(box.Y + box.Height / 2);
        if (At(x, y) != window || !Active(window)) return null;
        return new { x, y, role };
    }
    static object Find(string name) {
        var window = GetForegroundWindow();
        if (!Active(window) || String.IsNullOrWhiteSpace(name)) return null;
        var root = AutomationElement.FromHandle(window);
        var matches = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, name));
        if (matches.Count > 32) return null;
        var result = new List<object>();
        foreach (AutomationElement item in matches) {
            var info = item.Current;
            if (!Usable(info, Owner(window)) || info.IsPassword || info.Name != name) continue;
            var rect = info.BoundingRectangle;
            int x = (int)(rect.X + rect.Width / 2), y = (int)(rect.Y + rect.Height / 2);
            if (At(x, y) != window) continue;
            if (result.Count >= 4) return null;
            result.Add(new { x, y, name });
        }
        return Active(window) ? result : null;
    }
    static Target Inspect(int x, int y, bool keyboard, bool click = false) {
        var window = GetForegroundWindow();
        int pid = Owner(window);
        if (!Active(window) || At(x, y) != window) return null;
        var point = new Point(x, y);
        var element = keyboard ? AutomationElement.FocusedElement : AutomationElement.FromPoint(point);
        if (element == null) return null;
        var info = element.Current;
        if (!Usable(info, pid) || !info.BoundingRectangle.Contains(point)) return null;
        object pattern;
        var invoke = click && info.ControlType == ControlType.Button &&
            element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern) ? (InvokePattern)pattern : null;
        bool readOnly;
        var role = Role(element, info, out readOnly);
        bool secret = info.IsPassword;
        // Do not ask for an editor's contents, even when an accessibility
        // provider exposes them as its accessible name.
        var name = secret || Editor(role) || role == "WindowPoint" ? "" : info.Name ?? "";
        if (name.Length > 120) name = "";
        var id = element.GetRuntimeId();
        if (id == null || id.Length == 0 || !Active(window) || At(x, y) != window) return null;
        var identity = String.Join(".", id);
        return new Target { pid = pid, app = App(pid, false), window = window.ToString(), role = role,
            name = name, secure = secret, readOnly = readOnly, focused = info.HasKeyboardFocus, bounds = info.BoundingRectangle,
            newDocument = created != null && created.pid == pid && created.window == window.ToString() &&
                created.identity == identity && role == "AXTextArea",
            x = x, y = y, keyboard = keyboard, identity = identity, invoke = invoke };
    }

    static object NewNotepadTab(IntPtr window, Target original) {
        if (original.role != "AXTextArea" || created != null) return false;
        if (!Send(window, new [] { Stroke(17, false), Stroke(84, false), Stroke(84, true), Stroke(17, true) })) return false;
        // Bind the new tab while it opens. Only compare endpoints, never read
        // document text. An unchanged tab must never inherit save permission.
        for (int i = 0; i < 20 && Active(window); i++) {
            System.Threading.Thread.Sleep(50);
            try {
                var field = AutomationElement.FocusedElement;
                if (field == null || field.Current.ControlType != ControlType.Document) continue;
                var box = field.Current.BoundingRectangle;
                var tab = Inspect((int)(box.X + box.Width/2), (int)(box.Y + box.Height/2), true);
                if (tab == null || tab.role != "AXTextArea" || !tab.focused || tab.secure || tab.pid != original.pid ||
                    tab.window != original.window || tab.identity == original.identity ||
                    tab.identity != String.Join(".", field.GetRuntimeId())) continue;
                var range = ((TextPattern)field.GetCurrentPattern(TextPattern.Pattern)).DocumentRange;
                if (range.CompareEndpoints(TextPatternRangeEndpoint.Start, range, TextPatternRangeEndpoint.End) != 0) continue;
                created = tab;
                return true;
            } catch (ElementNotAvailableException) { }
        }
        return "unverified";
    }

    static bool Released() {
        // Do not turn a normal action into a modified click or a global shortcut.
        foreach (int key in new int[] { 1, 2, 4, 16, 17, 18, 27, 91, 92 })
            if (GetAsyncKeyState(key) < 0) return false;
        return true;
    }
    static Input Stroke(ushort code, bool up, ushort unicode = 0) {
        uint flags = up ? 2u : 0u;
        if (unicode != 0) flags |= 4; // KEYEVENTF_UNICODE
        if (code == 38 || code == 40) flags |= 1; // KEYEVENTF_EXTENDEDKEY
        return new Input { type = 1, data = new Event { key = new Key { code = code, scan = unicode, flags = flags } } };
    }
    static Input Pointer(uint flags, int x = 0, int y = 0, int data = 0) {
        return new Input { data = new Event { mouse = new Mouse { x = x, y = y, data = data, flags = flags } } };
    }
    static bool Send(IntPtr window, Input[] events) {
        if (!Released() || !Active(window)) return false;
        return SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) == events.Length;
    }
    static bool Shortcut(Request r) {
        var window = GetForegroundWindow();
        if (r.pid <= 0 || Owner(window) != r.pid) return false;
        ushort key;
        switch (r.value) {
            case "ctrl+l": key = 76; break;
            case "ctrl+t": key = 84; break;
            case "ctrl+f": key = 70; break;
            default: return false;
        }
        return Send(window, new [] { Stroke(17, false), Stroke(key, false), Stroke(key, true), Stroke(17, true) });
    }
    static object Perform(Request r) {
        var expected = pending;
        pending = null;
        bool keyboard = r.kind == "type" || r.kind == "key";
        if (expected == null || expected.keyboard != keyboard || expected.x != r.x || expected.y != r.y) return "changed";
        var window = GetForegroundWindow();
        bool click = r.kind == "click" && r.value == "";
        var actual = Inspect(r.x, r.y, keyboard, click);
        if (actual == null || actual.secure || expected.secure || expected.window != actual.window ||
            actual.pid != expected.pid || actual.identity != expected.identity || actual.role != expected.role ||
            actual.name != expected.name || actual.bounds != expected.bounds || actual.focused != expected.focused ||
            (keyboard && !actual.focused) || !Active(window) || At(r.x, r.y) != window) return "changed";
        if (r.kind == "type") {
            if (!Editor(actual.role) || String.IsNullOrWhiteSpace(r.value) || r.value.Length > 200) return false;
            var keys = new List<Input>();
            foreach (char c in r.value) {
                if (Char.IsControl(c)) return false;
                keys.Add(Stroke(0, false, c));
                keys.Add(Stroke(0, true, c));
            }
            return Send(window, keys.ToArray());
        }
        if (r.kind == "key") {
            ushort code;
            switch (r.value) {
                case "ctrl+t": return NewNotepadTab(window, actual);
                case "ctrl+s":
                    if (actual.role != "AXTextArea" || (created != null && !actual.newDocument)) return false;
                    created = null;
                    return Send(window, new [] { Stroke(17, false), Stroke(83, false), Stroke(83, true), Stroke(17, true) });
                case "enter": code = 13; break;
                case "tab": code = 9; break;
                case "up": code = 38; break;
                case "down": code = 40; break;
                default: return false;
            }
            return Send(window, new [] { Stroke(code, false), Stroke(code, true) });
        }
        // Invoke only the live button that passed the second hit test. The app
        // may have acted even if UIA loses the reply, so never click again.
        if (click && actual.invoke != null) {
            if (!Released() || !Active(window)) return "changed";
            try {
                actual.invoke.Invoke();
                return true;
            } catch { return "unverified"; }
        }
        // Physical pixels to the centre of a virtual-desktop absolute pixel.
        int x = (int)((r.x - GetSystemMetrics(76) + .5) * 65536 / GetSystemMetrics(78));
        int y = (int)((r.y - GetSystemMetrics(77) + .5) * 65536 / GetSystemMetrics(79));
        if (x < 0 || x > 65535 || y < 0 || y > 65535) return false;
        var move = Pointer(0xC001, x, y); // ABSOLUTE | VIRTUALDESK | MOVE
        if (click)
            return Send(window, new [] { move, Pointer(2), Pointer(4) });
        int delta;
        if (r.kind != "scroll" || !Int32.TryParse(r.value, out delta) || Math.Abs(delta) < 120 || Math.Abs(delta) > 700) return false;
        return Send(window, new [] { move, Pointer(0x800, 0, 0, (int)Math.Round(delta / 120.0) * 120) });
    }

    static object Handle(Request request) {
        var window = GetForegroundWindow();
        int pid = Owner(window);
        switch (request.method) {
            case "ready": return true;
            case "front":
                if (pid > 0) previous = window;
                return pid;
            case "previous": return Owner(previous);
            case "restore":
                return pid == 0 && request.pid > 0 && Owner(previous) == request.pid && SetForegroundWindow(previous);
            case "frontName": return App(pid, false);
            case "frontPath":
                var path = App(pid, true);
                // The Notepad launcher can hand off to the Store package.
                return SystemNotepad(path) ? Path.Combine(Environment.SystemDirectory, "notepad.exe") : path;
            case "frontBounds":
                WindowRect rect;
                // DWMWA_EXTENDED_FRAME_BOUNDS excludes the invisible resize border.
                if (!Active(window) || (DwmGetWindowAttribute(window, 9, out rect, 16) != 0 &&
                    !GetWindowRect(window, out rect)) || !Active(window)) return null;
                return new { x = rect.left, y = rect.top, width = rect.right - rect.left, height = rect.bottom - rect.top };
            case "inputCount":
                var last = new LastInput { size = (uint)Marshal.SizeOf(typeof(LastInput)) };
                if (!GetLastInputInfo(ref last)) throw new InvalidOperationException();
                return last.time;
            case "windowAt":
                var at = At(request.x, request.y);
                int owner = Owner(at);
                if (owner == 0) return null;
                return new { pid = owner, window = at.ToString(), app = App(owner, false) };
            case "inspect":
                pending = null;
                return pending = Inspect(request.x, request.y, request.keyboard);
            case "focusedField": return FocusedField();
            case "find": return Find(request.name);
            case "perform": return Perform(request);
            case "shortcut": return Shortcut(request);
            default: throw new InvalidOperationException();
        }
    }

    public static void Run(int parent) {
        self = parent;
        if (parent <= 0 || SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
            throw new InvalidOperationException();
        var json = new JavaScriptSerializer();
        var utf8 = new UTF8Encoding(false);
        using (var reader = new StreamReader(Console.OpenStandardInput(), utf8))
        using (var writer = new StreamWriter(Console.OpenStandardOutput(), utf8)) {
            writer.AutoFlush = true;
            string line;
            while ((line = reader.ReadLine()) != null && line.Length <= 8192) {
                var request = json.Deserialize<Request>(line);
                object result = null;
                try { result = Handle(request); }
                catch {
                    pending = null;
                    // A provider may lose the element between reads. Never
                    // fabricate a valid foreground PID or retry a failed write.
                    if (request.method != "focusedField" && request.method != "inspect" && request.method != "find") return;
                }
                writer.WriteLine(json.Serialize(new { result }));
            }
        }
    }
}
