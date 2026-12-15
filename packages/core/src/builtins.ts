// Plugins built into the core. Each keeps its old plugin id, so provider ids, `plugin/<id>/...` RPCs,
// `plugins.settings[<id>]` and `<home>/secrets/<id>/` are unchanged and nothing is migrated. A folder with the same id
// (an old plugins/<id> checkout, a stale dist, a plugins.paths entry) is ignored at discovery. Listed in activation
// order. model-litellm is off for a new home (`offByDefault`), as the plugin was. The grantee relay provider
// (providers/granted) lists nothing until the desktop app hands the core its sign-in token.
import type { BuiltinPlugin } from "./builtin-plugin.js";
import { MODEL_ANTHROPIC } from "./providers/anthropic/index.js";
import { MODEL_GRANTED } from "./providers/granted/index.js";
import { MODEL_LITELLM } from "./providers/litellm/index.js";
import { MODEL_OLLAMA } from "./providers/ollama/index.js";
import { MODEL_OPENROUTER } from "./providers/openrouter/index.js";

export const BUILTIN_PLUGINS: readonly BuiltinPlugin[] = [MODEL_OLLAMA, MODEL_ANTHROPIC, MODEL_LITELLM, MODEL_OPENROUTER, MODEL_GRANTED];
