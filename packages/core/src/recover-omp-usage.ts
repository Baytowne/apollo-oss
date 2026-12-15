/**
 * Reads OMP's session logs on this machine and writes their calls' token counts (no content) for the core to import:
 *
 *   node packages/core/dist/recover-omp-usage.js --dir ~/.omp/agent/sessions --host pc --out pc.omp-calls.jsonl
 *
 * Put the file in the core host's `~/.apollo/usage-imports/`; the core imports it within half an hour (and at start),
 * on its own database connection, and renames it `.imported`. A summary of what it holds is printed here.
 */
import { writeFileSync } from "node:fs";
import { callsFile, ompRows, readOmpCalls } from "./omp-usage.js";

async function main(argv: string[]): Promise<void> {
  const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = arg("--dir"), host = arg("--host"), out = arg("--out");
  if (!dir || !host || !out || !/^[\w-]+$/.test(host)) throw new Error("usage: recover-omp-usage --dir <omp sessions folder> --host <name> --out <host>.omp-calls.jsonl");
  const calls = await readOmpCalls(dir);
  writeFileSync(out, callsFile(calls));
  const rows = ompRows(calls, host);
  const by = new Map<string, { requests: number; priced: number; usd: number; billedUsd: number }>();
  for (const r of rows) {
    const b = by.get(r.provider) ?? { requests: 0, priced: 0, usd: 0, billedUsd: 0 };
    b.requests++;
    if (r.apiEstimateUsd !== null) { b.priced++; b.usd += r.apiEstimateUsd; if (r.apiEstimateBilled) b.billedUsd += r.apiEstimateUsd; }
    by.set(r.provider, b);
  }
  const gaps: Record<string, number> = {};
  for (const r of rows) if (r.apiEstimateGap) gaps[r.apiEstimateGap] = (gaps[r.apiEstimateGap] ?? 0) + 1;
  const span = calls.length ? [new Date(calls.reduce((m, c) => Math.min(m, c.at), Infinity)).toISOString(), new Date(calls.reduce((m, c) => Math.max(m, c.at), 0)).toISOString()] : [];
  console.log(JSON.stringify({ calls: calls.length, requests: rows.length, span, gaps, byProvider: Object.fromEntries([...by].map(([k, v]) => [k, { ...v, usd: Math.round(v.usd * 100) / 100, billedUsd: Math.round(v.billedUsd * 100) / 100 }])) }, null, 1));
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
