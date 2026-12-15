// What fal says the saved key spent, by UTC day, from fal's own usage API (GET <api>/models/usage, documented at
// docs.fal.ai/platform-apis/v1/models/usage). It covers every request on the key, made by Apollo or anything else.

export interface FalSpend {
  /** USD by UTC day (YYYY-MM-DD); days with nothing spent are left out. */
  days: Record<string, number>;
  fetchedAt: number;
}

/** Reads `days` days back to now, following fal's pages. Throws with fal's status when the read fails. */
export async function readFalSpend(apiUrl: string, key: string, days = 400, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<FalSpend> {
  const out: Record<string, number> = {};
  const start = new Date(now - days * 86_400_000).toISOString().slice(0, 10) + "T00:00:00Z";
  const end = new Date(now + 86_400_000).toISOString().slice(0, 10) + "T00:00:00Z";
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ start, end, timeframe: "day", expand: "time_series" });
    if (cursor) q.set("cursor", cursor);
    const res = await fetchImpl(`${apiUrl}/models/usage?${q}`, { headers: { authorization: `Key ${key}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`fal usage read failed: HTTP ${res.status}`);
    const body = (await res.json()) as { time_series?: { bucket?: unknown; results?: { cost?: unknown; currency?: unknown }[] }[]; next_cursor?: unknown; has_more?: unknown };
    for (const b of body.time_series ?? []) {
      const day = typeof b.bucket === "string" ? b.bucket.slice(0, 10) : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      for (const r of b.results ?? []) {
        if (typeof r.cost !== "number" || !Number.isFinite(r.cost) || r.cost <= 0 || (r.currency !== undefined && r.currency !== "USD")) continue;
        out[day] = (out[day] ?? 0) + r.cost;
      }
    }
    if (body.has_more !== true || typeof body.next_cursor !== "string" || !body.next_cursor) break;
    cursor = body.next_cursor;
  }
  return { days: out, fetchedAt: now };
}
