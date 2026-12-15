// End-to-end checks of the real helper binary against synthetic windows this process owns.
// Safety: no other application's window is captured, clicked or focused. Test windows are owned (no taskbar
// button), shown without activation at the bottom of the z-order, and never become frontmost. Click/scroll
// targets are verified to be covered by the test's own window before they are sent, and key/text targets are not
// frontmost, so the helper refuses before SendInput and nothing is injected.
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using ApolloWindowView;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

Native.SetProcessDpiAwarenessContext(-4);
int failures = 0;
void Check(bool ok, string name)
{
    Console.WriteLine($"{(ok ? "ok  " : "FAIL")} {name}");
    if (!ok) failures++;
}

var dir = Directory.CreateTempSubdirectory("twv-");
var exe = Path.Combine(AppContext.BaseDirectory, "ApolloWindowView.exe");
var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
// Same step the install script performs: inheritance removed, only the current user may open the file.
string WriteFile(string name, string text)
{
    var path = Path.Combine(dir.FullName, name);
    File.WriteAllText(path, text);
    var acl = new FileSecurity();
    acl.SetAccessRuleProtection(true, false);
    acl.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User!, FileSystemRights.FullControl, AccessControlType.Allow));
    new FileInfo(path).SetAccessControl(acl);
    return path;
}
var tokenFile = WriteFile("token", token + "\r\n");

(int Code, string Error) Run(params string[] args)
{
    var start = new ProcessStartInfo(exe) { UseShellExecute = false, RedirectStandardError = true };
    foreach (var a in args) start.ArgumentList.Add(a);
    using var p = Process.Start(start)!;
    var error = p.StandardError.ReadToEnd();
    p.WaitForExit();
    return (p.ExitCode, error);
}

// Startup refuses anything but an exact bind address and a private, strong token file.
var shared = WriteFile("shared-token", token);
var sharedInfo = new FileInfo(shared);
var sharedAcl = sharedInfo.GetAccessControl();
sharedAcl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null), FileSystemRights.Read, AccessControlType.Allow));
sharedInfo.SetAccessControl(sharedAcl);
Check(Run().Code == 2, "startup: refuses missing arguments");
Check(Run("--bind", "0.0.0.0", "--port", "47999", "--token-file", tokenFile).Code == 2, "startup: refuses wildcard bind");
Check(Run("--bind", "127.1", "--port", "47999", "--token-file", tokenFile).Code == 2, "startup: refuses non-canonical bind");
Check(Run("--bind", "127.0.0.1", "--port", "0", "--token-file", tokenFile).Code == 2, "startup: refuses port 0");
Check(Run("--bind", "127.0.0.1", "--port", "47999", "--token-file", Path.Combine(dir.FullName, "missing")).Code == 2, "startup: refuses missing token file");
Check(Run("--bind", "127.0.0.1", "--port", "47999", "--token-file", WriteFile("short", "abc123")) is { Code: 2, Error: var shortError } && shortError.Contains("at least 32"),
    "startup: refuses short token");
Check(Run("--bind", "127.0.0.1", "--port", "47999", "--token-file", shared) is { Code: 2, Error: var shareError } && shareError.Contains("accessible"),
    "startup: refuses token file readable by other accounts");
Check(ApolloWindowView.Program.ReadToken(tokenFile) == token, "startup: accepts private token file (trims newline)");

// Native layout and privilege boundaries the input path relies on.
Check(Marshal.SizeOf<Win32.INPUT>() == (IntPtr.Size == 8 ? 40 : 28), "input: INPUT marshals to the native size");
Check(Native.VirtualDesktopMatchesMonitors(), "input: virtual desktop metrics are physical pixels under per-monitor DPI");
Check(!Win32.InputAllowed(4), "input: refuses a process whose integrity cannot be read (System)");
bool unlocked = Win32.InputAllowed((uint)Environment.ProcessId);
Console.WriteLine($"     session input desktop available: {unlocked}");

// Live helper on loopback with synthetic windows: target (red | blue child) fully covered by a green window.
const int X = 96, Y = 96, W = 320, H = 200;
var title = $"apollo-window-view-test-{Guid.NewGuid():N}";
Ui.Start(title, X, Y, W, H);
Ui.ShowAtBottom(Ui.Cover);
Ui.ShowAtBottom(Ui.Target);
Ui.ShowAtBottom(Ui.Spare);
Ui.ShowAtBottom(Ui.Ghost);
Ui.ShowAtBottom(Ui.Excluded);
Ui.ShowAtBottom(Ui.Long);

int port;
using (var probe = new TcpListener(IPAddress.Loopback, 0)) { probe.Start(); port = ((IPEndPoint)probe.LocalEndpoint).Port; }
var helperStart = new ProcessStartInfo(exe) { UseShellExecute = false, RedirectStandardError = true };
foreach (var a in new[] { "--bind", "127.0.0.1", "--port", port.ToString(CultureInfo.InvariantCulture), "--token-file", tokenFile })
    helperStart.ArgumentList.Add(a);
using var helper = Process.Start(helperStart)!;
var listening = new TaskCompletionSource();
helper.ErrorDataReceived += (_, e) =>
{
    if (e.Data is null) return;
    Console.WriteLine($"     helper: {e.Data}");
    if (e.Data.Contains("listening")) listening.TrySetResult();
};
helper.BeginErrorReadLine();
using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}") };
bool noStore = true;

async Task<Res> Call(string? auth, HttpMethod method, string path, string? json = null)
{
    using var request = new HttpRequestMessage(method, path);
    if (auth is not null) request.Headers.TryAddWithoutValidation("Authorization", auth);
    if (json is not null) request.Content = new StringContent(json, Encoding.UTF8, "application/json");
    using var response = await http.SendAsync(request);
    var bytes = await response.Content.ReadAsByteArrayAsync();
    noStore &= response.Headers.CacheControl?.NoStore == true;
    var type = response.Content.Headers.ContentType?.MediaType;
    return new((int)response.StatusCode, type == "application/json" ? JsonSerializer.Deserialize<JsonElement>(bytes) : default, bytes, type);
}
Task<Res> Get(string path) => Call($"Bearer {token}", HttpMethod.Get, path);
Task<Res> Post(string path, object body) => Call($"Bearer {token}", HttpMethod.Post, path, JsonSerializer.Serialize(body));
Task<Res> Input(string lease, long seq, object input) => Post("/control/input", new { token = lease, seq, @event = input });
async Task<string> Raw(string text)
{
    using var client = new TcpClient();
    await client.ConnectAsync(IPAddress.Loopback, port);
    var stream = client.GetStream();
    await stream.WriteAsync(Encoding.ASCII.GetBytes(text));
    return await new StreamReader(stream).ReadToEndAsync();
}
async Task<List<JsonElement>> Listed() => [.. (await Get("/windows")).Json.GetProperty("windows").EnumerateArray()];

try
{
    await listening.Task.WaitAsync(TimeSpan.FromSeconds(15));

    var r = await Call(null, HttpMethod.Get, "/health");
    Check(r is { Status: 401, Error: "unauthorized" }, "auth: 401 without a bearer token");
    Check((await Call($"Bearer {new string('0', 64)}", HttpMethod.Get, "/health")).Status == 401, "auth: 401 with a wrong token");
    Check((await Call(null, HttpMethod.Get, "/no-such-route")).Status == 401, "auth: checked before routing");
    Check((await Get("/no-such-route")) is { Status: 404, Error: "not-found" }, "routing: 404 for unknown routes");
    Check((await Call($"Bearer {token}", HttpMethod.Post, "/health", "{}")) is { Status: 405, Error: "method-not-allowed" }, "routing: 405 for wrong method");

    r = await Get("/health");
    Check(r.Status == 200 && r.Json.EnumerateObject().Count() == 3 && r.Json.GetProperty("ok").GetBoolean() &&
          r.Json.GetProperty("platform").GetString() == "windows" && r.Json.GetProperty("permission").GetString() == "granted",
        "health: {ok:true, platform:windows, permission:granted}");

    var listed = await Listed();
    var mine = listed.Where(w => w.GetProperty("title").GetString()!.StartsWith(title, StringComparison.Ordinal)).ToList();
    var target = mine.Single(w => w.GetProperty("title").GetString() == title);
    var targetId = target.GetProperty("id").GetString()!;
    string IdOf(string suffix) => mine.Single(w => w.GetProperty("title").GetString() == title + suffix).GetProperty("id").GetString()!;
    var spareId = IdOf(" spare");
    Check(target.EnumerateObject().Select(p => p.Name).SequenceEqual(["id", "app", "title", "width", "height"]) &&
          target.GetProperty("width").GetInt32() == W && target.GetProperty("height").GetInt32() == H &&
          target.GetProperty("app").GetString() is { Length: > 0 },
        $"windows: lists the synthetic window with its pixel size ({listed.Count} windows listed, other titles not printed)");
    Check(mine.Count == 6, "windows: owner window without a title is not listed");
    Check(mine.Any(w => w.GetProperty("title").GetString() is { } t && t.StartsWith(title + " long ", StringComparison.Ordinal) &&
                        t.EnumerateRunes().Count() == 300 && !char.IsHighSurrogate(t[^1])),
        "windows: titles are clipped to 300 Unicode scalars without splitting a surrogate pair");

    // The target has been covered by the green window since it was first shown, so DWM holds no pixels for it
    // until the helper's one repaint; the snapshot must then show only the target's own red/blue pixels.
    r = await Get($"/snapshot?window={targetId}");
    Check(r.Status == 200 && r.Type == "image/jpeg" && r.Bytes.Length is > 0 and <= 1 << 20, $"snapshot: JPEG under 1 MiB ({r.Bytes.Length} bytes)");
    var image = await Image.Decode(r.Bytes);
    Check(image.W == W && image.H == H, "snapshot: native size when narrower than maxWidth");
    Check(image.IsRed(W / 4, H / 2) && image.IsBlue(3 * W / 4, H / 2),
        $"snapshot: the selected window's own pixels although covered since first shown (left {image.At(W / 4, H / 2)}, right {image.At(3 * W / 4, H / 2)})");
    Check(!image.AnyGreen(), "snapshot: no pixels from the window covering it");
    Check((await Get($"/snapshot?window={IdOf(" ghost")}")) is { Status: 409, Error: "window-hidden" }, "snapshot: a window that never drew fails closed, no black image");
    Check((await Get($"/snapshot?window={IdOf(" excluded")}")) is { Status: 403, Error: "permission-denied" }, "snapshot: a window that excludes itself from capture is refused");
    image = await Image.Decode((await Get($"/snapshot?window={targetId}&maxWidth=160")).Bytes);
    Check(image.W == 160 && image.H == 100 && image.IsRed(40, 50) && image.IsBlue(120, 50), "snapshot: maxWidth downscales");
    foreach (var query in new[] { "&maxWidth=63", "&maxWidth=3841", "&maxWidth=abc", "&maxWidth=640&maxWidth=640", "&format=png" })
        Check((await Get($"/snapshot?window={targetId}{query}")) is { Status: 400, Error: "invalid-request" }, $"snapshot: rejects {query[1..]}");
    Check((await Get("/snapshot")).Status == 400, "snapshot: window is required");

    var w = WindowRef.Parse(targetId)!.Value;
    Check((await Get($"/snapshot?window={(w with { Pid = w.Pid + 1 }).Id}")).Error == "window-not-found", "id: another process's PID fails closed");
    Check((await Get($"/snapshot?window={(w with { Started = w.Started + 1 }).Id}")).Error == "window-not-found", "id: reused PID (other start time) fails closed");
    Check((await Get($"/snapshot?window=0{targetId}")).Error == "window-not-found", "id: non-canonical spelling fails closed");
    Check((await Get("/snapshot?window=garbage")).Error == "window-not-found", "id: garbage fails closed");

    Ui.Hide(Ui.Target);
    Check((await Get($"/snapshot?window={targetId}")) is { Status: 409, Error: "window-hidden" }, "hidden: snapshot refused");
    Check((await Listed()).All(x => x.GetProperty("id").GetString() != targetId), "hidden: not listed");
    Check((await Post("/control/open", new { window = targetId })) is { Status: 409, Error: "window-hidden" }, "hidden: no control lease");
    Ui.ShowAtBottom(Ui.Target);
    Check(Native.GetAncestor(Native.WindowFromPoint(Native.Center(Ui.Cover)), 2) != Ui.Target, "setup: target stays covered");

    // A lease on a window that then closes: the stale ID and the lease both fail closed.
    var spareLease = (await Post("/control/open", new { window = spareId })).Json.GetProperty("token").GetString()!;
    Ui.Close(Ui.Spare);
    Check((await Get($"/snapshot?window={spareId}")) is { Status: 404, Error: "window-not-found" }, "stale: closed window's ID fails closed");
    Check((await Listed()).All(x => x.GetProperty("id").GetString() != spareId), "stale: closed window not listed");
    Check((await Input(spareLease, 1, new { type = "key", key = "Enter" })).Error == "window-not-found", "stale: input to a closed window fails closed");
    Check((await Input(spareLease, 2, new { type = "key", key = "Enter" })) is { Status: 403, Error: "lease-invalid" }, "stale: lease dropped with its window");

    if (!unlocked)
        Check((await Post("/control/open", new { window = targetId })) is { Status: 403, Error: "input-denied" }, "control: locked or secure desktop refuses a lease");
    else
    {
        r = await Post("/control/open", new { window = targetId });
        var lease = r.Json.GetProperty("token").GetString()!;
        var expires = DateTime.Parse(r.Json.GetProperty("expiresAt").GetString()!, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal);
        Check(r.Status == 200 && r.Json.EnumerateObject().Count() == 2 && lease.Length == 64 && lease.All(char.IsAsciiHexDigitLower) &&
              Math.Abs((expires - DateTime.UtcNow).TotalSeconds - 60) < 5 && r.Json.GetProperty("expiresAt").GetString()!.EndsWith('Z'),
            "control: open returns a 64-hex token and an ISO expiresAt 60 s ahead");
        Check((await Post("/control/open", new { window = targetId, extra = 1 })).Status == 400, "control: open rejects extra fields");
        Check((await Post("/control/open", new { window = "nope" })).Error == "window-not-found", "control: open needs a listed window");
        Check((await Input(new string('0', 64), 1, new { type = "key", key = "Enter" })) is { Status: 403, Error: "lease-invalid" }, "control: unknown lease refused");
        Check((await Input(lease, 0, new { type = "key", key = "Enter" })).Status == 400, "control: seq must be positive");
        Check((await Post("/control/input", new { token = lease, seq = "1", @event = new { type = "key", key = "Enter" } })).Status == 400, "control: seq must be a number");
        Check((await Call($"Bearer {token}", HttpMethod.Post, "/control/input", "{not json")).Status == 400, "control: malformed JSON refused");

        // Never injected: the target is not frontmost and its centre is covered (both re-checked here first).
        bool frontmost = Native.GetForegroundWindow() == Ui.Target;
        bool covered = Native.GetAncestor(Native.WindowFromPoint(Native.Center(Ui.Target)), 2) != Ui.Target;
        Check(!frontmost && covered, "setup: target is neither frontmost nor uncovered (no input can be injected)");
        if (!frontmost && covered)
        {
            Check((await Input(lease, 1, new { type = "key", key = "Enter" })) is { Status: 409, Error: "window-not-focused" }, "control: key refused unless the window is frontmost");
            Check((await Input(lease, 1, new { type = "key", key = "Enter" })) is { Status: 409, Error: "stale-seq" }, "control: replayed seq refused");
            Check((await Input(lease, 2, new { type = "click", x = 0.5, y = 0.5, button = "left" })) is { Status: 409, Error: "window-occluded" }, "control: click refused where another window covers the point");
            Check((await Input(lease, 3, new { type = "scroll", x = 0.25, y = 0.5, deltaY = 3 })) is { Status: 409, Error: "window-occluded" }, "control: scroll refused where another window covers the point");
            Check((await Input(lease, 4, new { type = "text", text = new string('a', 1000) })).Error == "window-not-focused", "control: 1000-character text passes validation, refused unfocused");
            Check((await Input(lease, 5, new { type = "text", text = string.Concat(Enumerable.Repeat("\U0001F600", 1000)) })).Error == "window-not-focused", "control: text limit counts characters, not UTF-16 units");
        }
        object[] invalid =
        [
            new { type = "click", x = 1.5, y = 0.5, button = "left" },
            new { type = "click", x = 0.5, y = -0.1, button = "left" },
            new { type = "click", x = 0.5, y = 0.5, button = "middle" },
            new { type = "click", x = 0.5, y = 0.5 },
            new { type = "click", x = 0.5, y = 0.5, button = "left", extra = 1 },
            new { type = "click", x = "0.5", y = 0.5, button = "left" },
            new { type = "scroll", x = 0.5, y = 0.5, deltaY = 0 },
            new { type = "scroll", x = 0.5, y = 0.5, deltaY = 11 },
            new { type = "scroll", x = 0.5, y = 0.5, deltaY = 1.5 },
            new { type = "key", key = "F5" },
            new { type = "key", key = "Delete" },
            new { type = "text", text = "" },
            new { type = "text", text = "line\nbreak" },
            new { type = "text", text = new string('a', 1001) },
            new { type = "drag" },
            "click",
        ];
        long seq = 10;
        foreach (var input in invalid)
        {
            r = await Input(lease, ++seq, input);
            Check(r is { Status: 400, Error: "invalid-request" }, $"control: rejects {JsonSerializer.Serialize(input)[..Math.Min(60, JsonSerializer.Serialize(input).Length)]}");
        }
        Check((await Input(lease, seq, new { type = "key", key = "Enter" })).Error == "stale-seq", "control: a rejected event still consumes its seq");

        var extra = new List<string> { lease };
        for (int i = 0; i < 3; i++) extra.Add((await Post("/control/open", new { window = targetId })).Json.GetProperty("token").GetString()!);
        Check((await Post("/control/open", new { window = targetId })) is { Status: 429, Error: "too-many-leases" }, "control: at most 4 live leases");
        foreach (var t in extra) Check((await Post("/control/close", new { token = t })).Json.GetProperty("ok").GetBoolean(), "control: close returns ok");
        Check((await Post("/control/close", new { token = lease })).Status == 200, "control: close is idempotent");
        Check((await Input(lease, 100, new { type = "key", key = "Enter" })) is { Status: 403, Error: "lease-invalid" }, "control: closed lease refused");
    }

    Check((await Raw("NONSENSE\r\n\r\n")).StartsWith("HTTP/1.1 400 ", StringComparison.Ordinal), "http: malformed request line refused");
    Check((await Raw($"POST /control/open HTTP/1.1\r\nAuthorization: Bearer {token}\r\nContent-Length: 16385\r\n\r\n")).StartsWith("HTTP/1.1 413 ", StringComparison.Ordinal), "http: body over 16 KiB refused");
    Check((await Raw($"POST /control/open HTTP/1.1\r\nAuthorization: Bearer {token}\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n")).StartsWith("HTTP/1.1 400 ", StringComparison.Ordinal), "http: chunked body refused");
    Check(noStore, "http: every response carries Cache-Control: no-store");

    // Lease expiry needs real time: open one, close the windows so nothing stays on screen, wait past 60 s.
    string? late = unlocked ? (await Post("/control/open", new { window = targetId })).Json.GetProperty("token").GetString() : null;
    Ui.Close(Ui.Target);
    Ui.Close(Ui.Cover);
    Ui.Close(Ui.Ghost);
    Ui.Close(Ui.Excluded);
    Ui.Close(Ui.Long);
    if (late is not null)
    {
        Console.WriteLine("     waiting 61 s for lease expiry...");
        await Task.Delay(TimeSpan.FromSeconds(61));
        Check((await Input(late, 1, new { type = "key", key = "Enter" })) is { Status: 403, Error: "lease-invalid" }, "control: lease expires after 60 s");
    }
}
finally
{
    if (!helper.HasExited) helper.Kill();
    Ui.Stop();
    dir.Delete(true);
}
Console.WriteLine(failures == 0 ? "all checks passed" : $"{failures} check(s) failed");
return failures == 0 ? 0 : 1;

sealed record Res(int Status, JsonElement Json, byte[] Bytes, string? Type)
{
    public string Error => Json.ValueKind == JsonValueKind.Object && Json.TryGetProperty("error", out var e) ? e.GetString()! : "";
}

sealed record Image(int W, int H, byte[] Bgra)
{
    public static async Task<Image> Decode(byte[] jpeg)
    {
        using var stream = new InMemoryRandomAccessStream();
        using (var writer = new DataWriter(stream.GetOutputStreamAt(0)))
        {
            writer.WriteBytes(jpeg);
            await writer.StoreAsync();
        }
        var decoder = await BitmapDecoder.CreateAsync(stream);
        var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, new BitmapTransform(),
            ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage);
        return new((int)decoder.PixelWidth, (int)decoder.PixelHeight, pixels.DetachPixelData());
    }

    public (int R, int G, int B) At(int x, int y) { int i = (y * W + x) * 4; return (Bgra[i + 2], Bgra[i + 1], Bgra[i]); }
    public bool IsRed(int x, int y) => At(x, y) is { R: > 200, G: < 60, B: < 60 };
    public bool IsBlue(int x, int y) => At(x, y) is { R: < 60, G: < 60, B: > 200 };
    public bool AnyGreen()
    {
        for (int i = 1; i < Bgra.Length; i += 4) if (Bgra[i] > 100) return true;
        return false;
    }
}

/// Owner-drawn-free synthetic windows: each class paints its own solid background through DefWindowProc.
static class Ui
{
    public static nint Target, Cover, Spare, Ghost, Excluded, Long;
    static uint thread;

    public static void Start(string title, int x, int y, int w, int h)
    {
        var ready = new ManualResetEventSlim();
        new Thread(() =>
        {
            thread = GetCurrentThreadId();
            var module = GetModuleHandle(null);
            var defWindowProc = GetProcAddress(GetModuleHandle("user32.dll"), "DefWindowProcW");
            foreach (var (name, rgb) in new[] { ("TwvRed", 0x0000FFu), ("TwvBlue", 0xFF0000u), ("TwvGreen", 0x00FF00u) })
            {
                var c = new WNDCLASS { lpfnWndProc = defWindowProc, hInstance = module, hbrBackground = CreateSolidBrush(rgb), lpszClassName = name };
                RegisterClass(ref c);
            }
            var owner = CreateWindowEx(0, "TwvGreen", "", WS_POPUP, 0, 0, 1, 1, 0, 0, module, 0); // never shown: keeps test windows off the taskbar
            Target = CreateWindowEx(0, "TwvRed", title, WS_POPUP, x, y, w, h, owner, 0, module, 0);
            CreateWindowEx(0, "TwvBlue", "", WS_CHILD | WS_VISIBLE, w / 2, 0, w - w / 2, h, Target, 0, module, 0);
            Cover = CreateWindowEx(0, "TwvGreen", title + " cover", WS_POPUP, x, y, w, h, owner, 0, module, 0);
            Spare = CreateWindowEx(0, "TwvGreen", title + " spare", WS_POPUP, x + w / 4, y + h / 4, w, h, owner, 0, module, 0);
            Ghost = CreateWindowEx(WS_EX_LAYERED, "TwvGreen", title + " ghost", WS_POPUP, x, y, w, h, owner, 0, module, 0); // layered, never given content
            Excluded = CreateWindowEx(0, "TwvGreen", title + " excluded", WS_POPUP, x, y, w, h, owner, 0, module, 0);
            SetWindowDisplayAffinity(Excluded, 0x11 /* WDA_EXCLUDEFROMCAPTURE */);
            Long = CreateWindowEx(0, "TwvGreen", title + " long " + string.Concat(Enumerable.Repeat("\U0001F600", 400)), WS_POPUP, x, y, w, h, owner, 0, module, 0);
            ready.Set();
            while (GetMessage(out var m, 0, 0, 0) > 0) DispatchMessage(ref m);
        }) { IsBackground = true }.Start();
        ready.Wait();
    }

    public static void ShowAtBottom(nint hwnd) => SetWindowPos(hwnd, 1 /* HWND_BOTTOM */, 0, 0, 0, 0, 0x1 | 0x2 | 0x10 | 0x40 /* NOSIZE NOMOVE NOACTIVATE SHOWWINDOW */);
    public static void Hide(nint hwnd) => ShowWindow(hwnd, 0);
    public static void Close(nint hwnd)
    {
        PostMessage(hwnd, 0x10 /* WM_CLOSE */, 0, 0);
        while (IsWindow(hwnd)) Thread.Sleep(10);
    }
    public static void Stop() => PostThreadMessage(thread, 0x12 /* WM_QUIT */, 0, 0);

    const uint WS_POPUP = 0x80000000, WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_EX_LAYERED = 0x80000;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASS { public uint style; public nint lpfnWndProc; public int cbClsExtra, cbWndExtra; public nint hInstance, hIcon, hCursor, hbrBackground; public string? lpszMenuName; public string lpszClassName; }
    [StructLayout(LayoutKind.Sequential)]
    struct MSG { public nint hwnd; public uint message; public nint wParam, lParam; public uint time; public int x, y; public uint lPrivate; }
    [DllImport("user32.dll", EntryPoint = "RegisterClassW", CharSet = CharSet.Unicode)] static extern ushort RegisterClass(ref WNDCLASS c);
    [DllImport("user32.dll", EntryPoint = "CreateWindowExW", CharSet = CharSet.Unicode)]
    static extern nint CreateWindowEx(uint ex, string cls, string title, uint style, int x, int y, int w, int h, nint parent, nint menu, nint instance, nint param);
    [DllImport("user32.dll", EntryPoint = "GetMessageW")] static extern int GetMessage(out MSG m, nint hwnd, uint min, uint max);
    [DllImport("user32.dll", EntryPoint = "DispatchMessageW")] static extern nint DispatchMessage(ref MSG m);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")] static extern bool PostMessage(nint hwnd, uint msg, nint w, nint l);
    [DllImport("user32.dll", EntryPoint = "PostThreadMessageW")] static extern bool PostThreadMessage(uint thread, uint msg, nint w, nint l);
    [DllImport("user32.dll")] static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(nint hwnd, int command);
    [DllImport("user32.dll")] static extern bool IsWindow(nint hwnd);
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(nint hwnd, uint affinity);
    [DllImport("kernel32.dll", EntryPoint = "GetModuleHandleW", CharSet = CharSet.Unicode)] static extern nint GetModuleHandle(string? name);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] static extern nint GetProcAddress(nint module, string name);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("gdi32.dll")] static extern nint CreateSolidBrush(uint color);
}

static class Native
{
    /// Point the helper aims at for x = y = 0.5 (same rounding).
    public static POINT Center(nint hwnd)
    {
        DwmGetWindowAttribute(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out RECT r, Marshal.SizeOf<RECT>());
        return new POINT { X = r.Left + (int)Math.Round(0.5 * (r.Right - r.Left - 1)), Y = r.Top + (int)Math.Round(0.5 * (r.Bottom - r.Top - 1)) };
    }

    public static bool VirtualDesktopMatchesMonitors()
    {
        int left = int.MaxValue, top = int.MaxValue, right = int.MinValue, bottom = int.MinValue;
        EnumDisplayMonitors(0, 0, (nint _, nint _, ref RECT r, nint _) =>
        {
            (left, top, right, bottom) = (Math.Min(left, r.Left), Math.Min(top, r.Top), Math.Max(right, r.Right), Math.Max(bottom, r.Bottom));
            return true;
        }, 0);
        return GetSystemMetrics(76) == left && GetSystemMetrics(77) == top && GetSystemMetrics(78) == right - left && GetSystemMetrics(79) == bottom - top;
    }

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    public delegate bool MonitorProc(nint monitor, nint hdc, ref RECT rect, nint data);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(nint context);
    [DllImport("user32.dll")] public static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] public static extern nint WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern nint GetAncestor(nint hwnd, uint flags);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(nint hdc, nint clip, MonitorProc callback, nint data);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out RECT value, int size);
}
