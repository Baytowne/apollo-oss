using System.Collections.Specialized;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Web;

namespace ApolloWindowView;

/// Reported to the client as {"error": code, "message"?: detail} with the given HTTP status.
internal sealed class ApiError(int status, string code, string? detail = null) : Exception(code)
{
    public int Status => status;
    public string? Detail => detail;
}

/// Minimal HTTP/1.1: one bounded request per connection, bearer token checked before routing.
/// ponytail: no keep-alive or chunked bodies; the plugin bridge is the only client and sends small JSON bodies.
internal sealed class Server(string token)
{
    const int HeadLimit = 8 * 1024, BodyLimit = 16 * 1024;
    readonly byte[] tokenHash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
    readonly SemaphoreSlim connections = new(32);
    readonly Control control = new();

    public async Task Run(TcpListener listener)
    {
        while (true)
        {
            var client = await listener.AcceptTcpClientAsync();
            if (!connections.Wait(0)) { client.Dispose(); continue; }
            _ = Task.Run(async () =>
            {
                try { using (client) await Serve(client.GetStream()); }
                catch (Exception e) when (e is IOException or SocketException or OperationCanceledException) { }
                finally { connections.Release(); }
            });
        }
    }

    async Task Serve(NetworkStream stream)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        (int Status, string Type, byte[] Body) response;
        try { response = await Handle(await Read(stream, deadline.Token)); }
        catch (ApiError e)
        {
            response = Json(e.Detail is null ? new { error = e.Message } : new { error = e.Message, message = e.Detail }, e.Status);
            if (e.Status >= 500) Console.Error.WriteLine($"ApolloWindowView: {e.Message}: {e.Detail}");
        }
        catch (Exception e) when (e is not (IOException or OperationCanceledException))
        {
            response = Json(new { error = "internal" }, 500);
            Console.Error.WriteLine($"ApolloWindowView: {e}");
        }
        var head = $"HTTP/1.1 {response.Status} {(HttpStatusCode)response.Status}\r\nContent-Type: {response.Type}\r\n" +
                   $"Content-Length: {response.Body.Length}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(head), deadline.Token);
        await stream.WriteAsync(response.Body, deadline.Token);
    }

    sealed record Request(string Method, string Path, NameValueCollection Query, string? Authorization, byte[] Body);

    static async Task<Request> Read(NetworkStream stream, CancellationToken ct)
    {
        var buffer = new byte[HeadLimit];
        int length = 0, end;
        while ((end = buffer.AsSpan(0, length).IndexOf("\r\n\r\n"u8)) < 0)
        {
            if (length == HeadLimit) throw Invalid("request head is too large");
            int read = await stream.ReadAsync(buffer.AsMemory(length), ct);
            if (read == 0) throw new IOException("client closed the connection");
            length += read;
        }
        var lines = Encoding.Latin1.GetString(buffer, 0, end).Split("\r\n");
        var start = lines[0].Split(' ');
        if (start.Length != 3 || start[2] is not ("HTTP/1.1" or "HTTP/1.0") || !start[1].StartsWith('/')) throw Invalid("malformed request line");

        string? authorization = null;
        int? contentLength = null;
        foreach (var line in lines.AsSpan(1))
        {
            int colon = line.IndexOf(':');
            if (colon <= 0) throw Invalid("malformed header");
            var name = line[..colon];
            var value = line[(colon + 1)..].Trim();
            if (name.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)) throw Invalid("chunked bodies are not supported");
            if (name.Equals("Authorization", StringComparison.OrdinalIgnoreCase))
                authorization = authorization is null ? value : throw Invalid("duplicate Authorization");
            if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                contentLength = contentLength is null && int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : throw Invalid("bad Content-Length");
        }

        int size = contentLength ?? 0;
        if (size > BodyLimit) throw new ApiError(413, "too-large");
        var body = new byte[size];
        int buffered = Math.Min(length - end - 4, size);
        buffer.AsSpan(end + 4, buffered).CopyTo(body);
        await stream.ReadExactlyAsync(body.AsMemory(buffered), ct);

        var target = start[1];
        int query = target.IndexOf('?');
        return new Request(start[0], query < 0 ? target : target[..query],
            HttpUtility.ParseQueryString(query < 0 ? "" : target[(query + 1)..]), authorization, body);
    }

    async Task<(int, string, byte[])> Handle(Request r)
    {
        if (!Authorized(r.Authorization)) throw new ApiError(401, "unauthorized");
        return (r.Method, r.Path) switch
        {
            ("GET", "/health") => Json(new { ok = true, platform = "windows", permission = Capture.Allowed() ? "granted" : "denied" }),
            ("GET", "/windows") => Json(new { windows = Win32.ListWindows() }),
            ("GET", "/snapshot") => (200, "image/jpeg", await Snapshot(r.Query)),
            ("POST", "/control/open") => Json(control.Open(Body(r, "window"))),
            ("POST", "/control/input") => Json(control.Input(Body(r, "token", "seq", "event"))),
            ("POST", "/control/close") => Json(control.Close(Body(r, "token"))),
            (_, "/health" or "/windows" or "/snapshot" or "/control/open" or "/control/input" or "/control/close") =>
                throw new ApiError(405, "method-not-allowed"),
            _ => throw new ApiError(404, "not-found"),
        };
    }

    bool Authorized(string? header) =>
        header is not null && header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) &&
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(header[7..].Trim())), tokenHash);

    static async Task<byte[]> Snapshot(NameValueCollection query)
    {
        if (query.AllKeys.Any(k => k is not ("window" or "maxWidth") || query.GetValues(k)!.Length != 1) || query["window"] is null)
            throw Invalid("parameters: window (required), maxWidth");
        int maxWidth = 1280;
        if (query["maxWidth"] is { } text && !(int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out maxWidth) && maxWidth is >= 64 and <= 3840))
            throw Invalid("maxWidth must be an integer from 64 to 3840");
        if (!Capture.Allowed()) throw new ApiError(403, "permission-denied");
        return await Capture.Jpeg(Win32.Resolve(query["window"]), maxWidth);
    }

    static (int, string, byte[]) Json(object value, int status = 200) =>
        (status, "application/json", JsonSerializer.SerializeToUtf8Bytes(value, JsonSerializerOptions.Web));

    static JsonElement Body(Request r, params string[] fields)
    {
        JsonElement body;
        try { body = JsonSerializer.Deserialize<JsonElement>(r.Body); }
        catch (JsonException) { throw Invalid("body must be JSON"); }
        return Exact(body, fields) ? body : throw Invalid($"body must be an object with exactly: {string.Join(", ", fields)}");
    }

    internal static bool Exact(JsonElement value, string[] fields)
    {
        if (value.ValueKind != JsonValueKind.Object) return false;
        var seen = new HashSet<string>();
        foreach (var p in value.EnumerateObject())
            if (!fields.Contains(p.Name) || !seen.Add(p.Name)) return false;
        return seen.Count == fields.Length;
    }

    internal static ApiError Invalid(string detail) => new(400, "invalid-request", detail);
}

/// Explicit 60-second control leases. Each binds one window; seq must strictly increase and is consumed on receipt.
internal sealed class Control
{
    sealed class Lease(WindowRef window, DateTime expires)
    {
        public WindowRef Window { get; } = window;
        public DateTime Expires { get; } = expires;
        public long Seq { get; set; }
    }

    static readonly Dictionary<string, ushort> Keys = new()
    {
        ["Enter"] = 0x0D, ["Tab"] = 0x09, ["Escape"] = 0x1B, ["Backspace"] = 0x08,
        ["ArrowLeft"] = 0x25, ["ArrowUp"] = 0x26, ["ArrowRight"] = 0x27, ["ArrowDown"] = 0x28,
    };
    readonly Dictionary<string, Lease> leases = [];

    public object Open(JsonElement body)
    {
        var id = Str(body, "window");
        if (!Capture.Allowed()) throw new ApiError(403, "permission-denied");
        var window = Win32.Resolve(id);
        lock (leases)
        {
            Sweep();
            if (leases.Count >= 4) throw new ApiError(429, "too-many-leases");
            if (!Win32.InputAllowed(window.Pid)) throw new ApiError(403, "input-denied");
            var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            var lease = new Lease(window, DateTime.UtcNow.AddSeconds(60));
            leases[token] = lease;
            return new { token, expiresAt = lease.Expires.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture) };
        }
    }

    public object Input(JsonElement body)
    {
        var token = Str(body, "token");
        var seqValue = body.GetProperty("seq");
        if (seqValue.ValueKind != JsonValueKind.Number || !seqValue.TryGetInt64(out var seq) || seq < 1)
            throw Server.Invalid("seq must be a positive integer");
        lock (leases) // one input at a time
        {
            Sweep();
            if (!leases.TryGetValue(token, out var lease)) throw new ApiError(403, "lease-invalid");
            if (seq <= lease.Seq) throw new ApiError(409, "stale-seq");
            lease.Seq = seq;
            var input = Event(body.GetProperty("event"));
            if (!Capture.Allowed()) throw new ApiError(403, "permission-denied");
            WindowRef window;
            try { window = Win32.Resolve(lease.Window.Id); }
            catch (ApiError e) when (e.Status == 404) { leases.Remove(token); throw; }
            Win32.Send(window, input);
            return new { ok = true };
        }
    }

    public object Close(JsonElement body)
    {
        var token = Str(body, "token");
        lock (leases) leases.Remove(token);
        return new { ok = true };
    }

    void Sweep()
    {
        var now = DateTime.UtcNow;
        foreach (var (token, lease) in leases)
            if (lease.Expires <= now) leases.Remove(token);
    }

    static InputEvent Event(JsonElement e)
    {
        var type = e.ValueKind == JsonValueKind.Object && e.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
        string[] fields = type switch
        {
            "click" => ["type", "x", "y", "button"],
            "scroll" => ["type", "x", "y", "deltaY"],
            "key" => ["type", "key"],
            "text" => ["type", "text"],
            _ => [],
        };
        if (fields.Length == 0 || !Server.Exact(e, fields)) throw Server.Invalid("event must be click, scroll, key or text with exactly its fields");
        return type switch
        {
            "click" => new Click(Fraction(e, "x"), Fraction(e, "y"), Str(e, "button") switch
            {
                "left" => false,
                "right" => true,
                _ => throw Server.Invalid("button must be left or right"),
            }),
            "scroll" => new Scroll(Fraction(e, "x"), Fraction(e, "y"),
                e.GetProperty("deltaY") is { ValueKind: JsonValueKind.Number } d && d.TryGetInt32(out var lines) && lines is >= -10 and <= 10 and not 0
                    ? lines : throw Server.Invalid("deltaY must be a non-zero integer from -10 to 10")),
            "key" => new Key(Keys.TryGetValue(Str(e, "key"), out var vk) ? vk : throw Server.Invalid("unsupported key")),
            _ => new Text(Str(e, "text") is var text && PlainText(text) ? text : throw Server.Invalid("text must be 1-1000 characters without control characters")),
        };
    }

    static double Fraction(JsonElement e, string name) =>
        e.GetProperty(name) is { ValueKind: JsonValueKind.Number } v && v.TryGetDouble(out var f) && f is >= 0 and <= 1
            ? f : throw Server.Invalid($"{name} must be a number from 0 to 1");

    static string Str(JsonElement e, string name)
    {
        if (e.GetProperty(name) is not { ValueKind: JsonValueKind.String } v) throw Server.Invalid($"{name} must be a string");
        try { return v.GetString()!; }
        catch (InvalidOperationException) { throw Server.Invalid($"{name} is not valid UTF-16"); }
    }

    static bool PlainText(string text)
    {
        int count = 0;
        foreach (var rune in text.EnumerateRunes())
            if (++count > 1000 || Rune.IsControl(rune)) return false;
        return count > 0;
    }
}
