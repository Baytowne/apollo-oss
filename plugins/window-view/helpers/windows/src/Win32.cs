using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace ApolloWindowView;

/// A top-level window bound to the process instance that owns it, so a reused HWND or PID never matches a stale ID.
internal readonly record struct WindowRef(nint Hwnd, uint Pid, long Started)
{
    public string Id => string.Create(CultureInfo.InvariantCulture, $"{Hwnd:x}.{Pid}.{Started:x}");

    public static WindowRef? Parse(string? id)
    {
        if (id?.Split('.') is not [var h, var p, var s]
            || !long.TryParse(h, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var hwnd)
            || !uint.TryParse(p, NumberStyles.None, CultureInfo.InvariantCulture, out var pid)
            || !long.TryParse(s, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var started)) return null;
        var window = new WindowRef((nint)hwnd, pid, started);
        return started != 0 && window.Id == id ? window : null; // one canonical spelling per window
    }
}

internal sealed record WindowInfo(string Id, string App, string Title, int Width, int Height);

internal abstract record InputEvent;
internal sealed record Click(double X, double Y, bool Right) : InputEvent;
internal sealed record Scroll(double X, double Y, int DeltaY) : InputEvent;
internal sealed record Key(ushort VirtualKey) : InputEvent;
internal sealed record Text(string Value) : InputEvent;

internal static class Win32
{
    /// Visible, unminimized, titled top-level app windows of other processes; never the desktop, taskbar or shell flyouts.
    /// Front-most first, at most 100, with app clipped to 150 and title to 300 Unicode scalars (the bridge's list limits).
    public static List<WindowInfo> ListWindows()
    {
        var windows = new List<WindowInfo>();
        EnumWindows((hwnd, _) =>
        {
            if (GetWindowThreadProcessId(hwnd, out var pid) != 0 && IsAppWindow(hwnd, pid) && IsShown(hwnd) &&
                Title(hwnd) is { Length: > 0 } title && Started(pid) is var started and not 0 && App(pid) is { Length: > 0 } app)
            {
                var bounds = Bounds(hwnd);
                windows.Add(new(new WindowRef(hwnd, pid, started).Id, Clip(app, 150), Clip(title, 300), bounds.Width, bounds.Height));
            }
            return windows.Count < 100;
        }, 0);
        return windows;
    }

    static string Clip(string text, int max)
    {
        int units = 0, scalars = 0;
        foreach (var rune in text.EnumerateRunes())
        {
            if (++scalars > max) return text[..units];
            units += rune.Utf16SequenceLength;
        }
        return text;
    }

    public static WindowRef Resolve(string? id)
    {
        if (WindowRef.Parse(id) is not { } w || !IsWindow(w.Hwnd) || GetWindowThreadProcessId(w.Hwnd, out var pid) == 0 ||
            pid != w.Pid || Started(pid) != w.Started || !IsAppWindow(w.Hwnd, pid))
            throw new ApiError(404, "window-not-found");
        return IsShown(w.Hwnd) ? w : throw new ApiError(409, "window-hidden");
    }

    /// Windows silently drops input to a higher-integrity process (UIPI) and to a secure or locked desktop, so both are refused up front.
    public static bool InputAllowed(uint pid) => OnInputDesktop() && Integrity(pid) is { } target && OwnIntegrity is { } own && target <= own;

    /// Injects one event as a single atomic SendInput batch. Pointer events must land on the window itself and
    /// key/text needs it frontmost; the helper never activates or raises a window.
    public static void Send(WindowRef window, InputEvent input)
    {
        if (!InputAllowed(window.Pid)) throw new ApiError(403, "input-denied");
        if (input is Key or Text && GetForegroundWindow() != window.Hwnd) throw new ApiError(409, "window-not-focused");
        INPUT[] inputs = input switch
        {
            Click c => [MoveTo(Point(window, c.X, c.Y)), Mouse(Button(c.Right, up: false)), Mouse(Button(c.Right, up: true))],
            Scroll s => [MoveTo(Point(window, s.X, s.Y)), Mouse(MOUSEEVENTF_WHEEL, -s.DeltaY * WHEEL_DELTA / WheelLines())],
            Key k => [Keyboard(k.VirtualKey, 0), Keyboard(k.VirtualKey, KEYEVENTF_KEYUP)],
            Text t => [.. t.Value.SelectMany(c => new[] { Unicode(c, 0), Unicode(c, KEYEVENTF_KEYUP) })],
            _ => throw new UnreachableException(),
        };
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>()) != inputs.Length)
            throw Marshal.GetLastPInvokeError() == 5 ? new ApiError(403, "input-denied") : new ApiError(500, "input-failed");
    }

    static bool IsAppWindow(nint hwnd, uint pid) =>
        pid != Environment.ProcessId && GetAncestor(hwnd, GA_ROOT) == hwnd &&
        (GetWindowLongPtr(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) == 0 && ClassName(hwnd) != "Windows.UI.Core.CoreWindow";

    static bool IsShown(nint hwnd) =>
        IsWindowVisible(hwnd) && !IsIconic(hwnd) &&
        !(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out int cloaked, sizeof(int)) == 0 && cloaked != 0) &&
        Bounds(hwnd) is { Width: > 0, Height: > 0 };

    /// Visible frame in physical pixels, without the invisible resize borders; the same area Windows Graphics Capture returns.
    static RECT Bounds(nint hwnd) =>
        DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out RECT r, Marshal.SizeOf<RECT>()) == 0 ? r : GetWindowRect(hwnd, out r) ? r : default;

    static string Title(nint hwnd)
    {
        var buffer = new char[GetWindowTextLength(hwnd) + 1];
        return new string(buffer, 0, GetWindowText(hwnd, buffer, buffer.Length));
    }

    static string ClassName(nint hwnd)
    {
        var buffer = new char[256];
        return new string(buffer, 0, GetClassName(hwnd, buffer, buffer.Length));
    }

    static long Started(uint pid)
    {
        using var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        return !process.IsInvalid && GetProcessTimes(process, out var created, out _, out _, out _) ? created : 0;
    }

    static string App(uint pid)
    {
        using var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        var buffer = new char[1024];
        int size = buffer.Length;
        if (process.IsInvalid || !QueryFullProcessImageName(process, 0, buffer, ref size)) return "";
        var path = new string(buffer, 0, size);
        try
        {
            if (FileVersionInfo.GetVersionInfo(path).FileDescription?.Trim() is { Length: > 0 } description) return description;
        }
        catch (IOException) { }
        return Path.GetFileNameWithoutExtension(path);
    }

    static readonly int? OwnIntegrity = Integrity((uint)Environment.ProcessId);

    /// Mandatory integrity RID of a process; null when unreadable, which callers treat as higher privilege.
    static int? Integrity(uint pid)
    {
        using var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process.IsInvalid || !OpenProcessToken(process, TOKEN_QUERY, out var token)) return null;
        using (token)
        {
            GetTokenInformation(token, TokenIntegrityLevel, 0, 0, out var size);
            var buffer = Marshal.AllocHGlobal(Math.Max(size, 1));
            try
            {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, size, out _)) return null;
                var sid = new SecurityIdentifier(Marshal.ReadIntPtr(buffer)); // TOKEN_MANDATORY_LABEL.Label.Sid = S-1-16-<rid>
                var bytes = new byte[sid.BinaryLength];
                sid.GetBinaryForm(bytes, 0);
                return BitConverter.ToInt32(bytes, bytes.Length - 4);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    /// False on the lock screen, a UAC prompt or a disconnected session, where SendInput cannot reach the user's desktop.
    static bool OnInputDesktop()
    {
        var input = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (input == 0) return false;
        try { return DesktopName(input) is { } name && name == DesktopName(GetThreadDesktop(GetCurrentThreadId())); }
        finally { CloseDesktop(input); }
    }

    static string? DesktopName(nint desktop)
    {
        var buffer = new char[256];
        return GetUserObjectInformation(desktop, UOI_NAME, buffer, buffer.Length * 2, out var bytes) ? new string(buffer, 0, Math.Max(0, bytes / 2 - 1)) : null;
    }

    /// Screen pixel for a window-relative fraction; refuses points where any other window would receive the event.
    static POINT Point(WindowRef window, double fx, double fy)
    {
        var b = Bounds(window.Hwnd);
        var p = new POINT { X = b.Left + (int)Math.Round(fx * (b.Width - 1)), Y = b.Top + (int)Math.Round(fy * (b.Height - 1)) };
        return GetAncestor(WindowFromPoint(p), GA_ROOT) == window.Hwnd ? p : throw new ApiError(409, "window-occluded");
    }

    static INPUT MoveTo(POINT p)
    {
        int left = GetSystemMetrics(SM_XVIRTUALSCREEN), top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int width = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN)), height = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        // Absolute input is normalised to 0..65535 across the whole virtual desktop.
        return Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, 0,
            (int)Math.Round((p.X - left) * 65535.0 / (width - 1)), (int)Math.Round((p.Y - top) * 65535.0 / (height - 1)));
    }

    /// "left" means the primary button, also with swapped (left-handed) mouse buttons.
    static uint Button(bool right, bool up) => (right ^ (GetSystemMetrics(SM_SWAPBUTTON) != 0), up) switch
    {
        (false, false) => MOUSEEVENTF_LEFTDOWN,
        (false, true) => MOUSEEVENTF_LEFTUP,
        (true, false) => MOUSEEVENTF_RIGHTDOWN,
        (true, true) => MOUSEEVENTF_RIGHTUP,
    };

    /// deltaY counts lines; one wheel notch scrolls the user's configured number of lines.
    static int WheelLines() => SystemParametersInfo(SPI_GETWHEELSCROLLLINES, 0, out uint lines, 0) && lines is > 0 and <= 100 ? (int)lines : 3;

    static INPUT Mouse(uint flags, int data = 0, int x = 0, int y = 0) =>
        new() { Type = INPUT_MOUSE, Data = new() { Mouse = new() { X = x, Y = y, Data = data, Flags = flags } } };

    static INPUT Keyboard(ushort vk, uint flags) => new()
    {
        Type = INPUT_KEYBOARD,
        Data = new() { Keyboard = new() { Vk = vk, Scan = (ushort)MapVirtualKey(vk, 0), Flags = flags | (vk is >= 0x25 and <= 0x28 ? KEYEVENTF_EXTENDEDKEY : 0) } },
    };

    static INPUT Unicode(char c, uint flags) =>
        new() { Type = INPUT_KEYBOARD, Data = new() { Keyboard = new() { Scan = c, Flags = KEYEVENTF_UNICODE | flags } } };

    [StructLayout(LayoutKind.Sequential)] internal struct INPUT { public uint Type; public InputUnion Data; }
    [StructLayout(LayoutKind.Explicit)] internal struct InputUnion { [FieldOffset(0)] public MOUSEINPUT Mouse; [FieldOffset(0)] public KEYBDINPUT Keyboard; }
    [StructLayout(LayoutKind.Sequential)] internal struct MOUSEINPUT { public int X, Y, Data; public uint Flags, Time; public nint Extra; }
    [StructLayout(LayoutKind.Sequential)] internal struct KEYBDINPUT { public ushort Vk, Scan; public uint Flags, Time; public nint Extra; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; public readonly int Width => Right - Left; public readonly int Height => Bottom - Top; }

    const int GWL_EXSTYLE = -20, DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14, TokenIntegrityLevel = 25, UOI_NAME = 2, WHEEL_DELTA = 120;
    const int SM_SWAPBUTTON = 23, SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
    const uint GA_ROOT = 2, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x8, DESKTOP_READOBJECTS = 0x1, SPI_GETWHEELSCROLLLINES = 0x68;
    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1, KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4;
    const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4, MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10;
    const uint MOUSEEVENTF_WHEEL = 0x800, MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
    const nint WS_EX_TOOLWINDOW = 0x80;

    delegate bool EnumWindowsProc(nint hwnd, nint lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, nint lParam);
    [DllImport("user32.dll")] static extern bool IsWindow(nint hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(nint hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("user32.dll", EntryPoint = "GetWindowTextLengthW")] static extern int GetWindowTextLength(nint hwnd);
    [DllImport("user32.dll", EntryPoint = "GetWindowTextW", CharSet = CharSet.Unicode)] static extern int GetWindowText(nint hwnd, char[] text, int max);
    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode)] static extern int GetClassName(nint hwnd, char[] name, int max);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern nint GetWindowLongPtr(nint hwnd, int index);
    [DllImport("user32.dll")] static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(nint hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern nint WindowFromPoint(POINT point);
    [DllImport("user32.dll")] static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")] static extern bool SystemParametersInfo(uint action, uint param, out uint value, uint winIni);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll", EntryPoint = "MapVirtualKeyW")] static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll")] static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll")] static extern nint GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(nint handle, int index, char[] info, int length, out int needed);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] static extern SafeProcessHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(SafeProcessHandle process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, char[] name, ref int size);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(SafeAccessTokenHandle token, int infoClass, nint info, int length, out int returned);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out RECT value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out int value, int size);
}
