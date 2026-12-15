# Third-party notices

## oh-my-pi

The Apollo terminal client uses `@oh-my-pi/pi-tui`, `@oh-my-pi/pi-natives`, `@oh-my-pi/pi-utils` and `@oh-my-pi/pi-wire` (version 19.4.1), and adapts code from oh-my-pi's coding agent: keybinding action ids, defaults and chord normalization (`packages/coding-agent/src/config/keybindings/`), and the general look and control scheme of its interactive mode. Source: https://github.com/can1357/oh-my-pi

`src/ui/omp/` holds files copied from oh-my-pi's `packages/coding-agent/src/` at tag v19.4.1 (commit 4d358eb), under the same relative paths: the terminal looks (`ui/styles/`), the app shell (`ui/shell/`), the welcome card (`ui/welcome/`), the status line (`ui/status/`, `modes/view-model/status-line/`), the tool presenters (`ui/tools/`, `tools/details/`), the dock rows (`ui/dock/`), the approval, question and hotkeys panels (`ui/overlays/panels/`), and the helpers they import. Each file starts with a line naming its source path; files Apollo changed say what changed on the next line (for example the Apollo mark and wordmark in `ui/welcome/logo.ts`, the info and notice rows of the welcome card, one accent for every chat in `ui/status/accent.ts`, the steered badge in `ui/styles/messages/user.ts`). Files headed "Apollo shim" are Apollo's own small stand-ins for omp modules the copied files import but Apollo does not use (omp's settings, agent session and form types).

```
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The native add-on (`pi_natives.<platform>.node`) bundles further open-source components; their licenses are listed in `node_modules/@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt`, which ships with the package.

## jose

The Apollo terminal client uses `jose` (version 6.2.12) to verify the Bay ID sign-in. Source: https://github.com/panva/jose

```
The MIT License (MIT)

Copyright (c) 2018 Filip Skokan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
