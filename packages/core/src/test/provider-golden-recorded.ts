// Recorded on 2026-11-17 from the pre-change spawned plugins (plugins/model-openrouter and plugins/model-litellm at
// e51e0fe plus phases 1-4) against the fixture in provider-golden-fixture.ts, with the port normalized to <base>. The
// built-ins must reproduce it exactly. Catalog model lists are locked by count, first id and the sha256 of their JSON.
export const GOLDEN = {
 "openrouter": {
  "providers": [
   "openrouter",
   "opencode",
   "opencode-go",
   "openai-compatible",
   "cline-pass",
   "firepass",
   "minimax-code-cn",
   "minimax-code",
   "synthetic",
   "umans",
   "xiaomi-token-plan-cn",
   "xiaomi-token-plan-ams",
   "xiaomi-token-plan-sgp",
   "zai",
   "zhipu-coding-plan",
   "abliteration",
   "aiand",
   "aimlapi",
   "baseten",
   "cerebras",
   "commandcode",
   "coreweave",
   "deepinfra",
   "deepseek",
   "fireworks",
   "gmi-cloud",
   "google",
   "groq",
   "helmcode",
   "huggingface",
   "meta",
   "minimax",
   "mistral",
   "moonshot",
   "nanogpt",
   "novita",
   "nvidia",
   "openai",
   "qianfan",
   "qwen-portal",
   "sakana",
   "stepfun",
   "together",
   "venice",
   "vercel-ai-gateway",
   "wafer-serverless",
   "xai",
   "yolo-auto",
   "zenmux"
  ],
  "secretRefs": [
   "APOLLO_OPENROUTER_API_KEY",
   "APOLLO_OPENCODE_API_KEY",
   "APOLLO_OPENAI_COMPATIBLE_API_KEY",
   "APOLLO_OPENCODE_GO_API_KEY"
  ],
  "settings": [
   "baseUrl",
   "compatBaseUrl",
   "compatName",
   "homeDir",
   "imageDescriptionModel",
   "compatManagedExternally"
  ],
  "modelCount": 3349,
  "models": {
   "openrouter": {
    "count": 2,
    "first": "openrouter/openai/gpt-tools",
    "sha256": "a205f49446196d08f78db36db81f9113da7d47f70c3ae8c2c07fec7e6e637562"
   },
   "cline-pass": {
    "count": 18,
    "first": "cline-pass/cline-free/deepseek-v4.1-flash",
    "sha256": "480e9fdde8a336ee73f006a3f6d1d404647dbd9d7265fdbb5131fddf689d891b"
   },
   "firepass": {
    "count": 2,
    "first": "firepass/glm-5.2-fast",
    "sha256": "e7d1660023aa206a92d47fe78a6666f05a4399eef090652a1d969b79cc891e9b"
   },
   "minimax-code-cn": {
    "count": 10,
    "first": "minimax-code-cn/MiniMax-M2",
    "sha256": "6be65e8f79537e093892dfbb25400c9ec418bd8ab14ee5331321fed77986f002"
   },
   "minimax-code": {
    "count": 10,
    "first": "minimax-code/MiniMax-M2",
    "sha256": "ee582f07d974708e949485abb0c97e2375d34f690b3f10098419921ce33d6510"
   },
   "synthetic": {
    "count": 12,
    "first": "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "sha256": "4dcc75b1cd765bbe25a77c8653864b83899ca7b412c5bda206735726f6ced466"
   },
   "umans": {
    "count": 10,
    "first": "umans/umans-coder",
    "sha256": "1f98afb977170d7796606748891dec030623d81f957570ce3107df1b9d6df989"
   },
   "xiaomi-token-plan-cn": {
    "count": 7,
    "first": "xiaomi-token-plan-cn/mimo-v2-omni",
    "sha256": "642ae971fbe70ccdaf958cead3ed276fe3d2a722d363a199b2ef3f2b44cde83a"
   },
   "xiaomi-token-plan-ams": {
    "count": 6,
    "first": "xiaomi-token-plan-ams/mimo-v2-omni",
    "sha256": "9935078cc27951a5c9db2d76f11b0dfacd37aa103e51dc650ac5f9d7a2cd43f4"
   },
   "xiaomi-token-plan-sgp": {
    "count": 6,
    "first": "xiaomi-token-plan-sgp/mimo-v2-omni",
    "sha256": "cc830c6684c7a55062f1096e5d23738456d821ffbc2b6ce26279a325a17edc53"
   },
   "zai": {
    "count": 18,
    "first": "zai/glm-4.5",
    "sha256": "79913dc1976559099e46ceddc71c5b7e66086e48314e7c894d00633bb86ccbba"
   },
   "zhipu-coding-plan": {
    "count": 15,
    "first": "zhipu-coding-plan/glm-4.5",
    "sha256": "61685240ac48c01392f58308c479392d8c74f79f0418fcd6c2339b004bebebf8"
   },
   "abliteration": {
    "count": 3,
    "first": "abliteration/abliterated-model",
    "sha256": "4c0e5fba8a3aeb828dcdc88acf6e74cf46299ab4054aba1b3b314888db978c18"
   },
   "aiand": {
    "count": 13,
    "first": "aiand/deepseek-ai/deepseek-v4-flash",
    "sha256": "d8e8b6aff2ae95b0e71bbd564725f54a5dbbc64fdc4ebb30e4dec084bc78224e"
   },
   "aimlapi": {
    "count": 349,
    "first": "aimlapi/act_two",
    "sha256": "92909ba6249f161fde8a7ef0d0d1e1a8bf172f08756860621d5c7ac11e0b41b4"
   },
   "baseten": {
    "count": 11,
    "first": "baseten/deepseek-ai/DeepSeek-V4-Flash-0731",
    "sha256": "95ced92568d7de91c1db82454d027b0ae4a3f89cd058c32f200f0a6745f9679f"
   },
   "cerebras": {
    "count": 8,
    "first": "cerebras/gemma-4-31b",
    "sha256": "58df129a4d24e0a53fbd9c6649d1b9bd0707b72904beddb7608694fd069e9c7b"
   },
   "commandcode": {
    "count": 85,
    "first": "commandcode/claude-fable-5",
    "sha256": "c734aace826feda64d95fd5fe5c445067747e2deaad285026568e8860b3fcf8b"
   },
   "coreweave": {
    "count": 41,
    "first": "coreweave/deepseek-ai/DeepSeek-V3.1",
    "sha256": "dff05e3d2bbb334030ccc4c2038af0e9cb289d818294898cfdfb64aab127b3c2"
   },
   "deepinfra": {
    "count": 99,
    "first": "deepinfra/anthropic/claude-fable-5",
    "sha256": "09ef2dbdab9037269e7fbd4271a39fd2bb90fefdeed303d418303daad516b557"
   },
   "deepseek": {
    "count": 4,
    "first": "deepseek/deepseek-flash",
    "sha256": "97a5c7fd5491445617ea5a8f22eb48bae09116f893704b56376e0194d9c8549e"
   },
   "fireworks": {
    "count": 35,
    "first": "fireworks/deepseek-v4-flash",
    "sha256": "c6a3b9b7512b3031b66212518199fa64610f76fda175dce48e2d1aeb85375f97"
   },
   "gmi-cloud": {
    "count": 1,
    "first": "gmi-cloud/deepseek-ai/DeepSeek-V4-Flash",
    "sha256": "41b52829a89bf62368e2fe90435f766d35cfc89adfc3e16f514eeac71646e825"
   },
   "google": {
    "count": 49,
    "first": "google/deep-research-max-preview-04-2026",
    "sha256": "7c30d9da4fd8919dea5357862bd8e79ee7785d8a447182ea88f50b201348cff6"
   },
   "groq": {
    "count": 20,
    "first": "groq/deepseek-r1-distill-llama-70b",
    "sha256": "c18fed9c5d168a570fb2c61ce9f71ba4efcff7a5679b07e210071d8dd217783b"
   },
   "helmcode": {
    "count": 4,
    "first": "helmcode/deepseek-v4-flash",
    "sha256": "ed2d16c5db6616383c79c64eb805418d111244e114914e6366380a660b671be5"
   },
   "huggingface": {
    "count": 77,
    "first": "huggingface/deepseek-ai/DeepSeek-R1",
    "sha256": "6039a142bac1c324ca3283011d8685924919a7a455000b3fd2cdeb72e93fed05"
   },
   "meta": {
    "count": 6,
    "first": "meta/muse-spark-1.1",
    "sha256": "0286a3f6bc5b57c3f20729de25c401b815773220fa92fde37426b4ca07e848e0"
   },
   "minimax": {
    "count": 8,
    "first": "minimax/MiniMax-M2",
    "sha256": "bb53a8358f87a23200aa216254dc36d1ca4aac68fa225d54023b0f4ec1936d60"
   },
   "mistral": {
    "count": 32,
    "first": "mistral/codestral-latest",
    "sha256": "db663319cfa16911a137984347486abc4b37d28293f194dc79a2d4e311504d0a"
   },
   "moonshot": {
    "count": 17,
    "first": "moonshot/kimi-k2-0711-preview",
    "sha256": "9bc643fca52317d194f30c0174690b0d390325e94990c3eeb41eeb05a61449a0"
   },
   "nanogpt": {
    "count": 1128,
    "first": "nanogpt/~typesafe/jev-latest",
    "sha256": "9668662499ba3769d7a9a61d26eeb782ef3d39810854318c7b0b356486fec022"
   },
   "novita": {
    "count": 119,
    "first": "novita/apodex/apodex-1.1-mini",
    "sha256": "cba696e07df85ab537aba0c075f8b2b457cdebbba45fd2b207b4c01f7dec2aa2"
   },
   "nvidia": {
    "count": 172,
    "first": "nvidia/01-ai/yi-large",
    "sha256": "4932010e89283ecc70912c1671c30c764eef5b6b8d0a80fe6dd916b7d0f36fe4"
   },
   "openai": {
    "count": 65,
    "first": "openai/chatgpt-image-latest",
    "sha256": "0beefdf2c809dfec32ceba49d8dbb92a4096fd767911d78971768c9839881516"
   },
   "qianfan": {
    "count": 1,
    "first": "qianfan/deepseek-v3.2",
    "sha256": "2b3d67a70ad7e3b9473fd12cb644957ca05fb53b9398d2ca2b4092e1017ef212"
   },
   "qwen-portal": {
    "count": 2,
    "first": "qwen-portal/coder-model",
    "sha256": "d5aca8fb50b7316d4edee881fbe7bf173e986bd3f84267080750ccdc7bbff924"
   },
   "sakana": {
    "count": 3,
    "first": "sakana/fugu",
    "sha256": "90dc26bea754b1868b817507dd8cb78c22b8971d2b2e23d9dff177869de40695"
   },
   "stepfun": {
    "count": 4,
    "first": "stepfun/step-3.5-flash",
    "sha256": "008bd2144662f9f61f717b172a539a7c6ddc7f5d5c22956f7d38316cdcc5e89f"
   },
   "together": {
    "count": 39,
    "first": "together/deepseek-ai/DeepSeek-R1",
    "sha256": "9abcd779edf23195c00d1cda1e657cc91d55c2239f20ad01e467935392b84e0f"
   },
   "venice": {
    "count": 167,
    "first": "venice/abliteration-abliterated-model-large-v2",
    "sha256": "ee08b0a05d20a3a4d2ded8538389ac6ad597da242f303678368f054cfcf588c5"
   },
   "vercel-ai-gateway": {
    "count": 332,
    "first": "vercel-ai-gateway/alibaba/qwen-3-14b",
    "sha256": "cabf824087076abdddd8c334477c3cab5631a13f4f68ff56bb9c54be845654c7"
   },
   "wafer-serverless": {
    "count": 21,
    "first": "wafer-serverless/deepseek-v4-flash",
    "sha256": "f9632fdfd140743244bb529281c78d9e7025d3cf5d90194791718baeb4ebbbb2"
   },
   "xai": {
    "count": 32,
    "first": "xai/grok-2",
    "sha256": "7b414cf94fd481ec058ddfbe3f78d59a63133eac4165dbfa5854d6ebc86fd5e2"
   },
   "yolo-auto": {
    "count": 3,
    "first": "yolo-auto/deepseek-flash-v4",
    "sha256": "6d50dd87d961a68d04c2677b61a30ddd49aaaa2a6a927c3d08aefd85253c3b35"
   },
   "zenmux": {
    "count": 282,
    "first": "zenmux/alibaba/wan3.0-video",
    "sha256": "d2c60ba89a9e455ab5c93f2ed17dafa57e2a3b5fb25b946a928ddf2678bf7b65"
   },
   "openai-compatible": {
    "count": 1,
    "first": "openai-compatible/org/compat",
    "sha256": "6491d5a50d29667a892182dae8c05c054d3eabe10730c429a83b635b7f0e553e"
   }
  },
  "openrouterModels": [
   {
    "id": "openrouter/openai/gpt-tools",
    "provider": "openrouter",
    "contextWindow": 400000,
    "thinkingLevels": [
     "low",
     "medium",
     "high"
    ]
   },
   {
    "id": "openrouter/google/vision",
    "provider": "openrouter",
    "contextWindow": 1000,
    "inputModalities": [
     "text",
     "image"
    ]
   }
  ],
  "compatModels": [
   {
    "id": "openai-compatible/org/compat",
    "provider": "openai-compatible",
    "contextWindow": 8192
   }
  ],
  "catalogList": "6a5f22bb0ddca3cb66956ab0723bbb433430af3cd61e057117e98d8453278b7b",
  "usageAccounts": "9944e4d02ff391a1b9ff6c5939573e9b419c605baee5080ba239c1f1fdfb7314",
  "authStatus": {
   "openrouter": "connected",
   "opencode": "signed_out",
   "opencode-go": "signed_out",
   "openai-compatible": "signed_out",
   "cline-pass": "connected",
   "firepass": "connected",
   "minimax-code-cn": "connected",
   "minimax-code": "connected",
   "synthetic": "connected",
   "umans": "connected",
   "xiaomi-token-plan-cn": "connected",
   "xiaomi-token-plan-ams": "connected",
   "xiaomi-token-plan-sgp": "connected",
   "zai": "connected",
   "zhipu-coding-plan": "connected",
   "abliteration": "connected",
   "aiand": "connected",
   "aimlapi": "connected",
   "baseten": "connected",
   "cerebras": "connected",
   "commandcode": "connected",
   "coreweave": "connected",
   "deepinfra": "connected",
   "deepseek": "connected",
   "fireworks": "connected",
   "gmi-cloud": "connected",
   "google": "connected",
   "groq": "connected",
   "helmcode": "connected",
   "huggingface": "connected",
   "meta": "connected",
   "minimax": "connected",
   "mistral": "connected",
   "moonshot": "connected",
   "nanogpt": "connected",
   "novita": "connected",
   "nvidia": "connected",
   "openai": "connected",
   "qianfan": "connected",
   "qwen-portal": "connected",
   "sakana": "connected",
   "stepfun": "connected",
   "together": "connected",
   "venice": "connected",
   "vercel-ai-gateway": "connected",
   "wafer-serverless": "connected",
   "xai": "connected",
   "yolo-auto": "connected",
   "zenmux": "connected"
  }
 },
 "litellm": {
  "providers": [
   "litellm"
  ],
  "secretRefs": [
   "APOLLO_LITELLM_KEY",
   "APOLLO_OPENAI_COMPATIBLE_API_KEY"
  ],
  "settings": [
   "baseUrl",
   "exclude",
   "imageDescriptionModel",
   "compatBaseUrl",
   "compatName"
  ],
  "offByDefault": true,
  "models": [
   {
    "id": "litellm/gpt-sol",
    "provider": "litellm",
    "contextWindow": null
   },
   {
    "id": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11/vendor/found",
    "provider": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11",
    "contextWindow": null,
    "displayName": "Golden API · vendor/found",
    "providerName": "Golden API"
   },
   {
    "id": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11/manual/model",
    "provider": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11",
    "contextWindow": null,
    "displayName": "Golden API · manual/model",
    "providerName": "Golden API"
   }
  ],
  "connections": {
   "connections": [
    {
     "id": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11",
     "name": "Golden API",
     "baseUrl": "<base>/custom/v1",
     "modelIds": [
      "manual/model"
     ],
     "hasKey": true,
     "format": "openai-chat-completions",
     "modelPrefix": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11/"
    }
   ]
  },
  "usageAccounts": {
   "accounts": [
    {
     "id": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11",
     "name": "Golden API",
     "params": {
      "provider": "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11"
     },
     "plan": "pay-as-you-go",
     "usage": "unsupported"
    }
   ]
  },
  "authStatus": {
   "phase": "unavailable",
   "account": null,
   "flow": null,
   "message": "This custom API connection is no longer configured."
  }
 }
};
