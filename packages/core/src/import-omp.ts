#!/usr/bin/env node
import { parseArgs } from "node:util";
import { importProfile } from "./profile-import.js";

const USAGE = "usage: import-omp --source <omp-agent-dir> --home <apollo-home> [--dry-run] [--agents-skills <dir>]";

try {
  const { values } = parseArgs({
    options: { source: { type: "string" }, home: { type: "string" }, "dry-run": { type: "boolean" }, "agents-skills": { type: "string" } },
  });
  if (!values.source || !values.home) {
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    const report = await importProfile(values.source, values.home, { dryRun: values["dry-run"], agentsSkills: values["agents-skills"] });
    console.log(JSON.stringify(report, null, 2));
  }
} catch (e) {
  console.error(`import-omp: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
