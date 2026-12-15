# Apollo

An agent harness: one local core that runs your chats and agents, with desktop, web, terminal and native iPhone clients
connecting to it. Provider sign-ins and API keys stay on the core; clients never receive them.

This repository is published as-is for reading, learning and forking. **It does not accept contributions**: pull requests
and issues are turned off. See [CONTRIBUTING.md](CONTRIBUTING.md).

![A chat in the desktop app: the agent found the bug and three subagents are working on it](media/readme/chat.png)

One chat splits work across subagents. The title bar counts the ones running and the ones waiting on you, and a
background command keeps its own Stop button above the composer.

![The agents view: each subagent's model, current step and tool count](media/readme/agents.png)

Every subagent has its own thread you can open, steer or stop. (Screenshots are from a demo project with made-up chats.)

![The iPhone app: answering an agent's question, and a session's nested agents](media/readme/iphone.png)

The iPhone app is a native SwiftUI client on the same core, not a web view. When an agent stops to ask something, you
answer from the phone and the run continues on your computer; the activity sheet lists every nested agent and the files
they changed. (Drawn by the app's own snapshot tests from a fake core.)

## How it fits together

```mermaid
flowchart LR
  subgraph Clients
    D[Desktop<br/>Electron]
    W[Web<br/>React]
    I[iPhone<br/>SwiftUI]
    T[Terminal<br/>Bun]
  end
  subgraph Core["Apollo core (Node)"]
    R[WebSocket JSON-RPC<br/>event log with replay]
    A[Chats, agents<br/>and subagents]
    P[Approvals and<br/>tool policies]
    J[Command jobs<br/>that outlive a turn]
    S[(SQLite store)]
    K[Credentials<br/>never leave the core]
  end
  subgraph Plugins["Plugins (plugin SDK)"]
    G[Git worktrees]
    B[Browser and MCP]
    X[Terminal sessions]
  end
  M[Model providers<br/>OpenRouter, Anthropic API,<br/>Ollama, OpenAI-compatible]
  H[Other machines<br/>over SSH]
  D & W & I & T <--> R
  R --- A
  A --- P
  A --- J
  A --- S
  A --> K --> M
  A <--> Plugins
  A --> H
```

- **One core, many clients.** Every chat, agent and approval lives in the core. A client that reconnects replays the event
  log from where it left off, so you can start a task on the desktop and approve a command from the phone.
- **Agents in parallel.** A chat can launch subagents on whichever models you have connected, each in its own thread and,
  optionally, its own git worktree. Their results come back to the chat that started them.
- **Work that survives.** Long commands run as jobs that keep going across turns and core restarts and report back when
  they end. Agents cut off by an update restart resume on their own.
- **Credentials stay put.** Sign-ins and API keys are stored on the core; clients only ever see which accounts are
  connected.

## Long chats: context and prompt caching

Agent runs get long, and most of the cost of a long run is the history the model reads again on every turn. The core
works to keep that history small and, just as much, stable, so a provider's prompt cache keeps paying off.

- **Old tool output is pruned in batches, not turn by turn.** Large results from older tool calls are swapped for a
  placeholder in the copy sent to the model; the stored transcript never changes. The pruned set only moves forward in
  batches of a minimum size and stays put in between. An earlier version pruned a little more on most turns: on one long
  chat, 25 of 39 turns rewrote about 170k tokens of cached prompt. Now the cache breaks only when a whole batch goes.
- **Compaction that never loses the newest work.** When a chat nears its context window, older turns are summarized and
  a recent stretch is always kept word for word. The summarizer reads the real tool outputs, not the pruned
  placeholders. If the provider says the summary request is too large, that part is split smaller and retried, so
  nothing is dropped. The trigger uses the provider's own token count whenever it is higher than Apollo's estimate, so a
  low estimate can't hide a full window. The threshold is a setting.
- **A request-wide image budget.** Screenshots stay in a chat's history and are resent every turn. Past a fixed total, the
  oldest images are left out of the request with a note (the newest is always kept), so a chat full of screenshots
  doesn't start failing on size.
- **Local models get smaller requests.** Tool results sent to a local model are capped to a share of its context window,
  keeping the start and end, and local chats compact earlier. Otherwise the runtime would cut the front of the prompt
  and lose the user's message.
- **The store stays lean.** Streaming fragments and very large diffs are pruned from the database once a turn finishes,
  so opening an old chat stays fast.

## Case studies

### Checking museum coin records

A research session screened 898 Roman silver coins from public museum and university collections (49,721 coin pairs)
for die links: coins struck from the same engraved die. Agents gathered the catalogue images and metadata, ran an
automated matcher calibrated on a known reference set, and every candidate was audited visually against negative
controls.

The result was 11 confirmed die links across collections, and two links that contradict a museum's listed mint. One
collection checked the finding and corrected its catalogue. The write-up, data tables and comparison plates are public:
[Cross-collection die links in AD 253 Roman silver coins](https://bayuniverse.com/research/ad253-coin-die-links).

### A swarm that reports its own negative results

A second run pointed a swarm of agents at the Herculaneum scrolls, the papyri carbonized by Vesuvius and now read from
X-ray scans. It was split into lanes, each with its own checklist and evidence for every item:

- a recon lane that read the current prize rules and data documentation and recorded where the held-out test data
  begins, so no other lane could train on it;
- a data lane that streams scan volumes and refuses reads from that held-out region (with unit tests for it);
- inference lanes split across a Mac and a Windows PC's GPU, reporting progress to shared files;
- a checking lane that tested the swarm's own results against controls.

The checks came back mostly negative, and the swarm said so. Its line-spacing method failed on patches already known to
hold text, so it could not be used to find text. Its ink maps added nothing that public models did not already show. It
also caught that its plan was out of date: letters had already been announced for two of its target scrolls. Nothing
was submitted. This run is a demonstration of the harness, not a discovery.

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
