/**
 * One-off and repeatable: recover Claude usage the ledger is missing from Claude Code's session logs (see
 * claude-transcripts.ts). Dry run by default; `--apply` writes, after copying every Claude ledger row to a backup table.
 *
 *   node packages/core/dist/recover-claude-usage.js --db ~/.apollo/apollo.db --dir ~/.claude/projects/<apollo agent cwd> [--apply]
 *
 * Run it against a core that has started once on this release, so the ledger has its `recovered_from` column.
 */
import { DatabaseSync } from "node:sqlite";
import { readTranscriptCalls, recoverClaudeUsage } from "./claude-transcripts.js";

async function main(argv: string[]): Promise<void> {
  const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = arg("--db"), dir = arg("--dir"), apply = argv.includes("--apply");
  if (!dbPath || !dir) throw new Error("usage: recover-claude-usage --db <apollo.db> --dir <claude projects folder> [--apply]");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 15000");
    const columns = new Set((db.prepare("PRAGMA table_info(usage_ledger_v1)").all() as { name: string }[]).map((c) => c.name));
    if (!columns.has("recovered_from") || !columns.has("api_estimate_billed")) throw new Error("the ledger has no recovered_from column yet: start this release's core once first");
    const first = (db.prepare(`SELECT MIN(started_at) AS s FROM usage_ledger_v1 WHERE provider = 'claude' AND input_tokens IS NOT NULL AND recovered_from IS NULL
      AND (model_calls IS NULL OR api_estimate_usd IS NULL)`).get() as { s: string | null }).s;
    if (!first) { console.log(JSON.stringify({ candidates: 0 })); return; }
    const t0 = Date.now();
    const calls = await readTranscriptCalls(dir, Date.parse(first) - 86_400_000);
    if (apply) {
      const backup = `usage_ledger_v1_claude_before_recovery_${new Date().toISOString().slice(0, 19).replace(/\D/g, "")}`;
      db.exec(`CREATE TABLE ${backup} AS SELECT * FROM usage_ledger_v1 WHERE provider = 'claude'`);
      console.error(`backed up Claude ledger rows to ${backup}`);
    }
    const report = recoverClaudeUsage(db, calls, apply);
    console.log(JSON.stringify({ apply, transcriptCalls: calls.length, seconds: Math.round((Date.now() - t0) / 1000), ...report }, null, 1));
  } finally {
    db.close();
  }
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
