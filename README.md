# Apollo

An agent harness: one local core that runs your chats and agents, with desktop, web, terminal and native iPhone clients
connecting to it. Provider sign-ins and API keys stay on the core; clients never receive them.

This repository is published as-is for reading, learning and forking. **It does not accept contributions**: pull requests
and issues are turned off. See [CONTRIBUTING.md](CONTRIBUTING.md).

## What's here

| Path | What it is |
| --- | --- |
| `packages/core` | The core: chats, agents and subagents, tools, approvals, memory, command jobs, updates |
| `packages/protocol` | The WebSocket JSON-RPC contract every client speaks |
| `packages/plugin-sdk` | The plugin contract (tools, model providers, settings, events) |
| `plugins/` | Bundled plugins: browser tools, MCP bridge, SSH connections, terminal sessions, git worktrees, image generation and more |
| `apps/web` | The web and desktop UI (React) |
| `apps/desktop` | The Electron desktop app |
| `apps/ios` | The native SwiftUI iPhone client |
| `cli/` | The terminal client (its own Bun project; see `cli/README.md`) |

Model providers built into the core: OpenRouter, Anthropic API keys, Ollama, and any OpenAI-compatible endpoint you add.

## Build and run

Needs Node 24 or newer.

```
npm ci
npm run build
npm run core          # starts the core on ws://127.0.0.1:7345
npm run dev:web       # the web UI, in another terminal
```

The first start writes `~/.apollo/config.json`. Clients on the same machine connect without a token; connect accounts
and API keys in Settings.

`npm run typecheck` and `npm test` check everything. Contributor notes for agents working in the tree are in
`AGENTS.md`.

## License

MIT, see [LICENSE](LICENSE). The terminal client adapts code from
[oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); its notices are in `cli/THIRD-PARTY-NOTICES.md`.
