`models-dev.json` and the `modelsDev` marks in `logos.json` are generated from models.dev (https://github.com/sst/models.dev), MIT License, copyright (c) 2025 models.dev; see `LICENSE-models.dev`. Snapshot taken 2026-11-10 from a local checkout (236 providers, 8546 provider models, 576 lab models, 221 provider logos).

The `apollo` marks in `logos.json` are Apollo's vendored LobeHub provider marks (apps/web/src/assets/providers, LobeHub Icons, MIT; see that folder's NOTICE.md) reduced to the same plain-path form for clients that do not bundle the SVGs.

Every logo was reduced by `packages/core/src/svg-glyph.ts` to plain path data and colours (no markup survives); a few catalog logos that are only a wrapped PNG keep the PNG bytes after a signature check. Brand marks remain trademarks of their owners and identify each provider only.

Regenerate with `node scripts/models-dev/generate.ts --checkout <models.dev clone>` (or `--api-json <api.json>`), then review the diff. Nothing is fetched at build or stage time.
