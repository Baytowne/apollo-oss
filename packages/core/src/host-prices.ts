import type { ModelInfo } from "@apollo/protocol";
import type { FlatRates } from "./api-prices.js";
import type { Store } from "./store.js";

interface Connection { id: string; name: string; baseUrl: string }

/** What the custom-API plugin and the model catalog expose here; a narrow seam so tests need no registry. */
export interface HostPriceSources {
  connections(): Promise<Connection[]>;
  models(): Promise<ModelInfo[]>;
}

/**
 * The per-token prices each custom API publishes in its own model list (input, cache-hit input, output), by its model id.
 * A model listed without both an input and an output price is left out: it is never priced from a guess.
 */
export function publishedPrices(connectionId: string, models: readonly ModelInfo[]): Record<string, FlatRates> {
  const book: Record<string, FlatRates> = {};
  const prefix = `${connectionId}/`;
  for (const m of models) {
    const c = m.catalog_v1;
    if (m.provider !== connectionId || !m.id.startsWith(prefix) || !c) continue;
    if (typeof c.inputPerMTok !== "number" || typeof c.outputPerMTok !== "number" || c.inputPerMTok < 0 || c.outputPerMTok < 0) continue;
    book[m.id.slice(prefix.length)] = {
      input: c.inputPerMTok,
      output: c.outputPerMTok,
      ...(typeof c.cachedInputPerMTok === "number" && c.cachedInputPerMTok >= 0 ? { cached: c.cachedInputPerMTok } : {}),
    };
  }
  return book;
}

/**
 * Keeps the store's host price lists current, then prices every ledger row that can now be priced (rows recorded before
 * a card existed included). Returns how many rows it priced. A failed read of the connections leaves the lists as they
 * were and still re-prices with the static rate cards.
 */
export async function refreshHostPrices(store: Store, sources: HostPriceSources | null): Promise<number> {
  if (sources) {
    const [connections, models] = await Promise.all([sources.connections(), sources.models()]);
    for (const c of connections) {
      const book = publishedPrices(c.id, models);
      if (Object.keys(book).length) store.updateHostPrices(c.id, c.name, book, `${c.baseUrl.replace(/\/+$/, "")}/models`);
    }
  }
  return store.repriceLedger();
}
