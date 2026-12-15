# Apollo

- `packages/protocol/src/index.ts` and `packages/plugin-sdk/src/types.ts` are the contract; keep every consumer (core, web, desktop, iOS) in step.
- `packages/core/src/harness-context.ts` is the agent-facing runtime guide. A tool, interaction, client-capability or event change updates the tool description and that guide in the same change, gated on the offered tool and tested in `harness-context.test.ts`.
- Check desktop/web and iPhone separately. Never call a proposal, held build or mock-tested UI deployed or seen.
- Never launch a browser (headless Edge/Chrome included) from scripts, tests or tooling on a Windows dev machine: it locks the Windows account.
- Preserve unrelated changes in this shared working tree; inspect files before editing.
- A build or source sync is not a deployment; publishing and restarts keep their own authorization.
- Use `ask_user` for selectable questions; only a returned owner answer counts.

Build: `npm run build`, `npm run typecheck`. Tests: `npm run build -w <pkg>`, then `node --test <pkg>/dist/test/<name>.test.js`.
