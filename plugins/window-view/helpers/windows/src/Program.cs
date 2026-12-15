// Apollo window-view helper for Windows: serves one explicitly selected application window over the shared
// window-view HTTP v1 contract. It never captures a display and never changes focus on its own.
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace ApolloWindowView;

internal static class Program
{
    static async Task<int> Main(string[] args)
    {
        SetProcessDpiAwarenessContext(-4); // per-monitor v2: window bounds and input coordinates are physical pixels
        IPAddress bind; int port; string token;
        try { (bind, port, token) = ParseArgs(args); }
        catch (ArgumentException e) { Console.Error.WriteLine($"ApolloWindowView: {e.Message}"); return 2; }

        var listener = new TcpListener(bind, port) { ExclusiveAddressUse = true };
        try { listener.Start(); }
        catch (SocketException e) { Console.Error.WriteLine($"ApolloWindowView: cannot listen on {new IPEndPoint(bind, port)}: {e.Message}"); return 1; }
        Console.Error.WriteLine($"ApolloWindowView: listening on {new IPEndPoint(bind, port)}");
        await new Server(token).Run(listener);
        return 0;
    }

    internal static (IPAddress Bind, int Port, string Token) ParseArgs(string[] args)
    {
        const string usage = "usage: ApolloWindowView --bind <exact IP> --port <1-65535> --token-file <private file>";
        var values = new Dictionary<string, string>();
        if (args.Length != 6) throw new ArgumentException(usage);
        for (int i = 0; i < args.Length; i += 2)
            if (args[i] is not ("--bind" or "--port" or "--token-file") || !values.TryAdd(args[i], args[i + 1])) throw new ArgumentException(usage);

        var text = values["--bind"];
        if (!IPAddress.TryParse(text, out var bind) || bind.ToString() != text || bind.Equals(IPAddress.Any) || bind.Equals(IPAddress.IPv6Any))
            throw new ArgumentException("--bind must be one exact IP address, never a wildcard");
        if (!int.TryParse(values["--port"], NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port is < 1 or > 65535)
            throw new ArgumentException("--port must be 1-65535");
        return (bind, port, ReadToken(values["--token-file"]));
    }

    /// The bearer token gates input to the desktop, so only a file no other account can read or replace is accepted.
    internal static string ReadToken(string path)
    {
        var file = new FileInfo(path);
        if (!file.Exists) throw new ArgumentException($"token file not found: {path}");
        if (file.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new ArgumentException("token file must not be a link");
        if (file.Length > 4096) throw new ArgumentException("token file is too large");

        var acl = file.GetAccessControl();
        var me = WindowsIdentity.GetCurrent().User!;
        bool Trusted(IdentityReference? id) => id is SecurityIdentifier sid &&
            (sid == me || sid.IsWellKnown(WellKnownSidType.LocalSystemSid) || sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid));
        if (!Trusted(acl.GetOwner(typeof(SecurityIdentifier)))) throw new ArgumentException("token file must be owned by the current user");
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            if (rule.AccessControlType == AccessControlType.Allow && !Trusted(rule.IdentityReference))
                throw new ArgumentException($"token file is accessible to {rule.IdentityReference}; allow only the current user");

        var token = File.ReadAllText(path).Trim();
        if (token.Length < 32 || token.Any(c => c is < '!' or > '~')) throw new ArgumentException("token must be at least 32 printable ASCII characters");
        return token;
    }

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(nint context);
}
