# Apollo window-view helper for Windows

This helper serves **one explicitly selected application window** to the Apollo window-view plugin using the shared window-view HTTP v1 contract. It never captures a display, never falls back to one, and never moves, raises or focuses a window on its own.

- **Capture:** Windows Graphics Capture records only that HWND, without the cursor. Other windows never contribute pixels, even where they overlap it.
- **Input:** each event is sent as one atomic `SendInput` batch. Input needs an explicit 60-second lease, and is sent only when it will land on that window.

## Requirements

- Windows 11 (build 20348 or later), with the owner signed in. The helper runs in that user's interactive session, not as a service.
- The .NET 10 runtime (`Microsoft.NETCore.App` 10.x). Building also needs a .NET 10 SDK.

## Build and test

```powershell
dotnet build tests/WindowViewTests.csproj
tests/bin/Debug/net10.0-windows10.0.26100.0/WindowViewTests.exe
```

The test starts the real helper binary on `127.0.0.1` and points it at synthetic windows the test creates. These are owned popups with no taskbar button, shown at the bottom of the z-order without activation. The test never captures, clicks or focuses another application's window.

Every refusal path up to `SendInput` is exercised. Actual injection is not, because it would move the owner's pointer or change focus. The run takes about 70 s because it waits out a real 60-second lease.

## Run by hand

```powershell
ApolloWindowView.exe --bind <exact IP> --port <port> --token-file <private file>
```

Startup refuses any of these:
- a wildcard or non-canonical bind address;
- a missing or duplicate argument;
- a token file that is a link, or is owned by or accessible to any account other than the current user, SYSTEM or Administrators;
- a token shorter than 32 printable ASCII characters.

Exit code 2 means a configuration error. Exit code 1 means the helper could not listen.

## Install

Run this from an elevated PowerShell, signed in as the user whose windows are shared. Remove `-WhatIf` to apply:

```powershell
.\install.ps1 -BindIp <this PC's tailnet IP> -ClientIp <Apollo core host's tailnet IP> [-Port 47801] [-Dotnet <dotnet.exe with a .NET 10 SDK>] -WhatIf
```

The script does four things:

1. **Publishes** a Release build to `%LOCALAPPDATA%\Apollo\window-view\bin`.
2. **Creates the token** at `%LOCALAPPDATA%\Apollo\window-view\token`: 32 random bytes as hex, with inheritance removed and only the current user allowed. Inherited profile ACLs can grant other accounts or sandbox groups access. On the development PC, `CodexSandboxUsers` could read `%LOCALAPPDATA%`, and the helper refuses such a file.
3. **Adds the inbound firewall rule** `Apollo window view`. It allows TCP `<port>` on `<BindIp>` only, from `<ClientIp>` only, for the helper executable only.
4. **Registers and starts the logon task** `Apollo window view`. It runs as that user with the Interactive logon type at the Limited run level, so it is not elevated, and it restarts up to 3 times on failure.

Copy the token into the Apollo core host's private window-view configuration. Never put it in chat, logs or URLs.

To uninstall, run these from an elevated PowerShell:

```powershell
Unregister-ScheduledTask -TaskName 'Apollo window view' -Confirm:$false
Remove-NetFirewallRule -DisplayName 'Apollo window view'
Remove-Item -Recurse "$env:LOCALAPPDATA\Apollo\window-view"
```

## Fail-closed behaviour

| Situation | Response |
|---|---|
| Missing or wrong bearer token, on any route | 401 `unauthorized`, returned before routing |
| Capture consent off (Settings > Privacy & security > Screenshots and apps) | `/health` reports `permission:"denied"`; snapshot, open and input return 403 `permission-denied` |
| Window excludes itself from capture (`SetWindowDisplayAffinity`) | 403 `permission-denied` |
| Window closed, or its ID is unknown, forged, or has a reused HWND or PID | 404 `window-not-found`; any lease on it is dropped |
| Window minimized, hidden, cloaked or on another virtual desktop | 409 `window-hidden` |
| Window still has no pixels after one repaint request (it has been covered since it was shown) | 409 `window-hidden`, never a black image |
| Click or scroll point covered by any other window | 409 `window-occluded`, nothing sent |
| Key or text while another window is frontmost | 409 `window-not-focused`, nothing sent |
| Lock screen, UAC prompt, disconnected session, or a target window of a higher-integrity (elevated) process | 403 `input-denied` |
| Replayed or lower `seq` | 409 `stale-seq`. A `seq` is consumed even when its event is invalid |

## Limits

- Elevated windows can be viewed but not controlled, because the helper runs unelevated.
- Popup menus, tooltips and dialogs are separate windows, so they don't appear in a snapshot. Titled dialogs are listed in `/windows` in their own right.
- Before key or text input, click inside the window. A real click activates it, as a physical click would.
- Apps that throttle rendering while covered, such as Chromium and Electron, can show stale content. DRM video appears black.
- Windows 11 draws its yellow capture border around the window while each snapshot is taken.
- `/windows` lists at most 100 windows, front-most first. Titles are clipped to 300 characters and app names to 150, which are the bridge's list limits.
