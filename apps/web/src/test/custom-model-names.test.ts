import { expect, it } from "vitest";
import type { ModelInfo } from "@apollo/protocol";
import { modelOptions, providerLabel } from "../views/Composer";

const models: ModelInfo[] = [
  { id: "custom-56988e84/abliterated-model", provider: "custom-56988e84", contextWindow: null, displayName: "UncensoredLLM · abliterated-model", providerName: "UncensoredLLM" },
  { id: "custom-9dafafa1/kimi-k3.1-pro", provider: "custom-9dafafa1", contextWindow: null, displayName: "Refuseless · kimi-k3.1-pro", providerName: "Refuseless" },
  { id: "custom-old/x", provider: "custom-old", contextWindow: null },
  { id: "openrouter/a/b", provider: "openrouter", contextWindow: null },
];

it("a custom API is headed by its own name, never its internal id", () => {
  expect(providerLabel("custom-56988e84", models)).toBe("UncensoredLLM");
  expect(providerLabel("custom-9dafafa1", models)).toBe("Refuseless");
  expect(providerLabel("custom-old", models)).toBe("Custom API");
  expect(providerLabel("openrouter", models)).toBe("OpenRouter");
});

it("rows drop the repeated provider name; a list across providers names it in the detail instead", () => {
  const one = modelOptions(models.slice(0, 1), "");
  expect(one.map((o) => [o.label, o.detail])).toEqual([["abliterated-model", undefined]]);
  const mixed = modelOptions(models, "");
  const row = mixed.find((o) => o.value === "custom-9dafafa1/kimi-k3.1-pro")!;
  expect(row.label).toBe("kimi-k3.1-pro");
  expect(row.detail).toBe("Refuseless");
});
