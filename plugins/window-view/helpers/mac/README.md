# Apollo window-view helper (macOS)

Captures and controls one explicitly selected application window for the window-view plugin over the helper HTTP v1
contract. It never captures a display, never prompts for permission and never moves focus itself. Swift with
ScreenCaptureKit, Accessibility and CGEvent; no dependencies; macOS 14 or later.

## Build and test on the Mac

    cd plugins/window-view/helpers/mac
    swift test      # also shows two inert 48 pt test windows bottom-left for about a second; never activated or captured
    bash build.sh   # .build/ApolloWindowView.app, bundle id com.example.apollo.window-view

`build.sh` signs ad hoc. macOS ties privacy grants to the signature, so every ad hoc rebuild must be granted again.
For grants that survive rebuilds, sign from a GUI Terminal with an identity listed by
`security find-identity -v -p codesigning`:

    SIGN_IDENTITY="Apple Development: <name> (<id>)" bash build.sh

## Permissions

macOS checks privacy grants against the process that launched the helper, so it must run as its own process, from
launchd or `open`. As a child of node or a terminal it would be checked against that parent instead. At the Mac, in
System Settings > Privacy & Security, use + to add `ApolloWindowView.app` and enable it under:

- Screen & System Audio Recording, for `/windows` and `/snapshot`;
- Accessibility, for `/control/*`.

Restart the helper after granting. Without the grants `/health` reports `"permission":"denied"`, capture returns 403
`permission-denied`, and control returns 403 `permission-denied` or `input-denied`.

## Run

The token file must be an absolute path to a regular file owned by the user, mode 0600, holding at least 32 printable
characters. `--bind` takes an exact IP address; wildcards and hostnames are refused.

    umask 077; openssl rand -hex 32 > "$TOKEN_FILE"
    open -g -j -n .build/ApolloWindowView.app --args --bind 127.0.0.1 --port 47811 --token-file "$TOKEN_FILE"
    curl -H "Authorization: Bearer $(cat "$TOKEN_FILE")" http://127.0.0.1:47811/health

For a supervised helper, use a LaunchAgent in the `gui/<uid>` domain with `LimitLoadToSessionType` set to `Aqua`, and
`ProgramArguments` set to `<path>/ApolloWindowView.app/Contents/MacOS/apollo-window-view --bind 127.0.0.1 --port <port>
--token-file <path>`. The helper logs `listening on port <port>` to stderr when ready and exits on listener failure.

## macOS behaviour

- Window IDs are `<CGWindowID>-<pid>`. A closed window, a different owner or a reused number never matches.
- `/windows` lists up to 100 visible, titled, normal-level windows of named apps, front-most first. App names are
  clipped to 150 Unicode scalars and titles to 300.
- A snapshot is the selected window alone, without shadow or cursor. A frame without a single non-transparent pixel
  returns 409 `window-hidden`, never a black JPEG. Sheets, menus and popovers are separate windows, so a click where one
  covers the window is refused.
- A click or scroll goes through only if the window server's hit test at that point returns this window. A covered
  point or a transparent rounded corner returns 409 `window-occluded`.
- Keys and text go only to a window that already has focus and is its app's frontmost normal window (otherwise 409
  `window-not-focused`). They are posted to its process, so a focus change after the check cannot redirect them to
  another app. Events never carry modifiers.
- Input returns 403 `input-denied` without Accessibility or event-posting access, or while the session is locked or
  switched away from the console.
