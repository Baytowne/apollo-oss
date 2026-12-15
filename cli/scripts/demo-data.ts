// Demo catalog and chats for screenshots of the model hub and the chat picker (scripts/shoot.ts --fake-core welcome).
// Made-up but realistic: subscription providers, API providers with list prices, a local runtime; three projects.
import type { ModelInfo } from "../src/protocol.ts";
import type { FakeCore } from "../test/fake-core.ts";

type Row = [id: string, name: string, ctx: number, price?: [number, number], levels?: string[]];
const L = ["low", "medium", "high"];
const LX = ["low", "medium", "high", "xhigh", "max"];

const PROVIDERS: Array<[provider: string, rows: Row[]]> = [
  ["claude", [["opus", "Opus 5.5", 200_000, undefined, LX], ["opus-1m", "Opus 5.5 (1M)", 1_000_000, undefined, LX], ["sonnet", "Sonnet 5", 200_000, undefined, LX], ["haiku", "Haiku 5", 200_000, undefined, L], ["fable", "Fable 1", 400_000, undefined, LX]]],
  ["codex", [["gpt-6.1-sol", "GPT-6.1 Sol", 400_000, undefined, LX], ["gpt-6-astra", "GPT-6 Astra", 400_000, undefined, LX], ["gpt-6-luna", "GPT-6 Luna", 272_000, undefined, L], ["gpt-6-luna-mini", "GPT-6 Luna mini", 272_000, undefined, L], ["codex-max", "Codex Max", 400_000, undefined, LX]]],
  ["grok", [["grok-5", "Grok 5", 256_000, undefined, L], ["grok-5-fast", "Grok 5 Fast", 2_000_000, undefined, L], ["grok-code", "Grok Code", 256_000, undefined, L]]],
  ["antigravity", [["gemini-4-pro", "Gemini 4 Pro", 1_000_000, undefined, L], ["gemini-4-flash", "Gemini 4 Flash", 1_000_000, undefined, L], ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (high)", 1_000_000, undefined, L], ["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (medium)", 1_000_000, undefined, L]]],
  ["openrouter", [
    ["kimi", "Kimi K3", 256_000, [0.6, 2.5], L], ["deepseek-v4", "DeepSeek V4", 128_000, [0.27, 1.1], L], ["qwen-4-coder", "Qwen 4 Coder", 262_000, [0.4, 1.6]],
    ["glm-5", "GLM 5", 200_000, [0.6, 2.2], L], ["minimax-m3", "MiniMax M3", 1_000_000, [0.3, 1.2]], ["llama-5-maverick", "Llama 5 Maverick", 1_000_000, [0.2, 0.6]],
    ["mistral-large-3", "Mistral Large 3", 128_000, [2, 6]], ["command-a", "Command A", 256_000, [2.5, 10]], ["nemotron-ultra", "Nemotron Ultra", 128_000, [0.6, 1.8]],
    ["gpt-oss-240b", "gpt-oss 240B", 128_000, [0.1, 0.5], L],
  ]],
  ["groq", [["llama-5-scout", "Llama 5 Scout", 128_000, [0.11, 0.34]], ["qwen-4-32b", "Qwen 4 32B", 128_000, [0.29, 0.59]], ["kimi-k3-instant", "Kimi K3 Instant", 256_000, [1, 3]], ["gpt-oss-120b", "gpt-oss 120B", 128_000, [0.15, 0.75], L]]],
  ["deepseek", [["deepseek-flash", "DeepSeek Flash", 128_000, [0.07, 0.28]], ["deepseek-reasoner", "DeepSeek Reasoner", 128_000, [0.55, 2.19], L]]],
  ["mistral", [["devstral-2", "Devstral 2", 256_000, [0.4, 2]], ["codestral-3", "Codestral 3", 256_000, [0.3, 0.9]], ["magistral-medium", "Magistral Medium", 128_000, [2, 5], L]]],
  ["ollama", [["gemma-4-12b", "Gemma 4 12B", 64_000], ["qwen-4-14b", "Qwen 4 14B", 32_000], ["llama-5-8b", "Llama 5 8B", 128_000], ["phi-6", "Phi 6", 16_000]]],
];

export const DEMO_MODELS: ModelInfo[] = PROVIDERS.flatMap(([provider, rows]) =>
  rows.map(([id, name, ctx, price, levels]): ModelInfo => ({
    id: `${provider}/${id}`,
    provider,
    displayName: name,
    contextWindow: ctx,
    ...(levels ? { thinkingLevels: levels as ModelInfo["thinkingLevels"] } : {}),
    ...(price ? { catalog_v1: { provider, inputPerMTok: price[0], outputPerMTok: price[1] } } : {}),
  })),
);

export const DEMO_ROLES = [
  { name: "fast_scout", description: "", model: "claude/haiku", thinking: "low" },
  { name: "fast_work", description: "", model: "claude/sonnet" },
  { name: "builder", description: "", model: "claude/opus", thinking: "high" },
  { name: "review_model", description: "", model: "codex/gpt-6.1-sol", thinking: "high" },
  { name: "designer", description: "", model: "codex/gpt-6.1-sol" },
  { name: "plan", description: "", model: "claude/fable", thinking: "xhigh" },
  { name: "cheap_builder", description: "", model: "codex/gpt-6-luna" },
];

const H = 3_600_000;
const D = 24 * H;

/** Thirteen chats across three projects, with messages, a pinned one and one still running. */
export function seedDemoChats(core: FakeCore, root: (project: string) => string): void {
  const chat = (project: string, title: string, ago: number, messages: string[], extra: Record<string, unknown> = {}) =>
    core.seedChat({ title, projectRoot: root(project), projectLabel: project, ...extra }, messages, ago);
  chat("Colosseum", "Lobby music fades in too late", 25 * 60_000, [
    "The lobby music starts about two seconds after the map loads. Can it fade in with the loading screen instead?",
    "The music waits for `PlayerGui` to finish replicating. I moved the fade into `LoadingScreen.client.luau` so it starts with the first frame of the loading screen and ramps over 1.5 s.",
    "Nice. Does it still respect the music volume setting?",
    "Yes: the target volume comes from `Settings.MusicVolume`, so a muted player still hears nothing. I also stopped it from restarting when you respawn.",
  ], { pinned: true });
  chat("Colosseum", "Parry window feels off on mobile", 2 * H, [
    "Players on phones say parries feel late compared to PC.",
    "Touch input arrives one frame later than keyboard input on most devices, and the parry window is measured from the server's receipt. I widened the client-side buffer to 80 ms on touch and kept PC at 50 ms.",
  ]);
  chat("Colosseum", "Roster card art", 5 * H, [
    "Render the new character cards for the roster screen.",
    "Rendered 12 cards at 512×768 and uploaded them as decals. The roster now reads their asset ids from `CardArt.luau`.",
  ]);
  chat("Colosseum", "Arena camera shake too strong", 1 * D + 3 * H, [
    "The camera shake on heavy hits is making people motion sick.",
    "I halved the amplitude and added a 'Reduced camera shake' toggle under Accessibility, on by default for new players.",
  ]);
  chat("Colosseum", "Weekly player suggestions digest", 3 * D, [
    "What are players suggesting this week?",
    "Top three: a spectator mode for duels (14 mentions), cosmetic helmet crests (9), and a ranked queue for 2v2 (7).",
  ]);
  chat("Apollo", "CLI redesign on omp's UI layer", 40 * 60_000, [
    "Redesign the terminal client so it looks and moves like omp.",
    "The screen now runs on omp's UI layer: the welcome card with the Apollo mark, the composer with the status line in its border, omp's tool cards, and docked approvals.",
    "Port the model hub and the session picker too.",
    "Working on it: the hub gets omp's sidebar of providers and the picker a preview pane.",
  ], { status: "running" });
  chat("Apollo", "Usage page shows stale balances", 7 * H, [
    "The Usage page still shows yesterday's OpenRouter balance.",
    "The balance cache ignored the refresh flag. It now refetches when you press Refresh and marks values older than an hour as stale.",
  ]);
  chat("Apollo", "iPhone Home groups chats by state", 2 * D, [
    "On the phone, chats waiting on me should be at the top.",
    "Home now groups chats as Needs you, Working and Recent, the same way the desktop rail does.",
  ]);
  chat("Apollo", "Fallback chains for roles", 4 * D, [
    "Let roles fall back to another model when Claude is out of quota.",
    "Each role can have an ordered fallback chain; a retry-safe failure or a usage limit switches to the next model and shows a notice.",
  ]);
  chat("Apollo", "Artifacts pane version picker", 9 * D, [
    "Can artifacts keep their versions?",
    "Publishing with the same id adds a version; the pane has a version picker and links open the newest one.",
  ]);
  chat("MusicVideo", "Concert clip trim", 6 * H, [
    "Cut the concert video from 0:05 to 0:23.",
    "Wrote `concert_clip_5-23.mp4` beside the master (18.0 s, audio aligned); the original and the master are unchanged.",
  ]);
  chat("MusicVideo", "Group scene casting check", 1 * D + 8 * H, [
    "Does every performer keep their source role through the scene?",
    "Yes for verses 1 to 4. Verse 5 swapped two performers at 1:42; I regenerated only that interval with the casting sheet's bindings.",
  ]);
  chat("MusicVideo", "Backing vocals drift", 12 * D, [
    "The backing vocals drift out of sync after a minute.",
    "The backing track was resampled at 44.1 kHz against a 48 kHz master. Resampling once at 48 kHz fixed the drift.",
  ]);
}
