// Desk commands and instruction files: discovery, precedence, namespaces, arguments, save/delete, sending a command,
// and CLAUDE.md read beside AGENTS.md with dedupe, listing, reading and saving.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Runner } from "@apollo/plugin-sdk";
import type { CommandInfo_v1, InstructionFile_v1, UserMessageItem } from "@apollo/protocol";
import { commandRoots, expandCommand, listCommands, parseCommand, splitArgs, unsupportedIn } from "../commands.js";
import { CLAUDE_READ_ONLY } from "../instructions.js";
import { loadProjectContext } from "../project-context.js";
import { boot, repo, until, write } from "./desk-harness.js";

/** Runner over an in-memory file map (directories implied by paths). */
function memRunner(files: Record<string, string>, home: string): Runner {
  return {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async (path, opts) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      const max = opts?.maxBytes ?? Infinity;
      return { text: text.slice(0, max), truncated: text.length > max };
    },
    writeFile: async (path, text) => { files[path] = text; },
    stat: async (path) => (Object.hasOwn(files, path) ? { kind: "file", size: files[path]!.length } : Object.keys(files).some((f) => f.startsWith(`${path}/`)) ? { kind: "dir", size: 0 } : null),
    listDir: async (path) => {
      const names = new Map<string, "dir" | "file">();
      for (const f of Object.keys(files)) if (f.startsWith(`${path}/`)) {
        const rest = f.slice(path.length + 1);
        names.set(rest.split("/")[0]!, rest.includes("/") ? "dir" : "file");
      }
      if (!names.size) throw new Error(`ENOENT ${path}`);
      return [...names].map(([name, kind]) => ({ name, kind, size: null }));
    },
    home: async () => home,
  };
}

test("commands: Apollo's project, personal, then Claude Code's project and personal; subfolders are namespaces", async () => {
  const thread = memRunner({
    "/p/.apollo/commands/review.md": "---\ndescription: Review the diff\nargument-hint: <path>\n---\nReview $ARGUMENTS",
    "/p/.apollo/commands/frontend/component.md": "Make a component named $1 in $2",
    "/p/.claude/commands/review.md": "claude review",
    "/p/.claude/commands/fix.md": "---\nmodel: claude-opus\nallowed-tools: Bash\n---\nFix it. !`git status` and @src/a.ts",
    "/h/.claude/commands/deploy.md": "# Deploy\nShip $1",
    "/h/.claude/commands/fix.md": "personal claude fix",
  }, "/h");
  const local = memRunner({ "/apollo/commands/review.md": "personal review", "/apollo/commands/standup.md": "Standup notes" }, "/x");
  const roots = await commandRoots({ home: "/apollo", local, thread: { runner: thread, projectRoot: "/p" } });
  assert.deepEqual(roots.map((r) => r.source), ["project", "personal", "claude-project", "claude-personal"]);
  const { commands, shadowed, errors } = await listCommands(roots);
  assert.deepEqual(errors, []);
  const byName = Object.fromEntries(commands.map((c) => [c.name, c] as [string, CommandInfo_v1]));
  assert.deepEqual(Object.keys(byName), ["deploy", "fix", "frontend:component", "review", "standup"]);
  assert.equal(byName.review!.source, "project");
  assert.equal(byName.review!.description, "Review the diff");
  assert.equal(byName.review!.argumentHint, "<path>");
  assert.equal(byName.standup!.source, "personal");
  assert.equal(byName.standup!.location, "core");
  assert.equal(byName.fix!.source, "claude-project");
  assert.equal(byName.fix!.editable, false);
  assert.deepEqual(byName.fix!.unsupported, ["model", "allowed-tools", "shell lines (!`…`)", "file references (@path)"]);
  assert.equal(byName.deploy!.source, "claude-personal");
  assert.equal(byName.deploy!.description, "Deploy", "without a description the first line is used");
  assert.equal(byName["frontend:component"]!.path, "/p/.apollo/commands/frontend/component.md");
  assert.deepEqual(shadowed.map((c) => `${c.name}:${c.source}`).sort(), ["fix:claude-personal", "review:claude-project", "review:personal"]);
  // Without a thread: personal commands only.
  const own = await listCommands(await commandRoots({ home: "/apollo", local }));
  assert.deepEqual(own.commands.map((c) => c.name), ["review", "standup"]);
});

test("command arguments: $ARGUMENTS, $1–$9 with quotes, and appended when the body has neither", () => {
  assert.deepEqual(splitArgs(`one "two words" 'three' four\\ x`), ["one", "two words", "three", "four\\", "x"]);
  assert.equal(expandCommand("Review $ARGUMENTS now", "  src/a.ts  "), "Review src/a.ts now");
  assert.equal(expandCommand("Name $1 in $2, not $3.", `Card "src/ui kit"`), "Name Card in src/ui kit, not .");
  assert.equal(expandCommand("Tidy up.", "the tests"), "Tidy up.\n\nARGUMENTS: the tests");
  assert.equal(expandCommand("Tidy up.", ""), "Tidy up.");
  assert.deepEqual(parseCommand("---\ndescription: \"a: b\"\nargument-hint: '<x>'\n---\nbody"), { meta: { description: "a: b", "argument-hint": "<x>" }, body: "body" });
  assert.deepEqual(unsupportedIn({ description: "d" }, "email me at a@b and run tests"), []);
});

test("commands over RPC: save, rename and delete project and personal commands; run one, idle and queued", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const thread = await f.thread(checkout);
    const saved = (await f.call("commands/save", { threadId: thread.id, scope: "project", name: "ui:card", body: "Build a card called $1.", description: "Card: build one", argumentHint: "<name>" })).command as CommandInfo_v1;
    assert.equal(saved.path, `${checkout}/.apollo/commands/ui/card.md`);
    assert.equal(readFileSync(saved.path, "utf8"), "---\ndescription: \"Card: build one\"\nargument-hint: \"<name>\"\n---\n\nBuild a card called $1.\n");
    assert.equal(saved.description, "Card: build one");
    const personal = (await f.call("commands/save", { scope: "personal", name: "standup", body: "Write my standup." })).command as CommandInfo_v1;
    assert.equal(personal.path, join(f.home, "commands", "standup.md"));
    assert.equal(personal.location, "core");
    // A Claude Code command in the project is listed; an Apollo one of the same name wins.
    write(join(checkout, ".claude/commands/standup.md"), "claude standup");
    const listed = await f.call("commands/list", { threadId: thread.id });
    assert.deepEqual(listed.commands.map((c: CommandInfo_v1) => `${c.name}:${c.source}`), ["standup:personal", "ui:card:project"]);
    assert.deepEqual(listed.shadowed.map((c: CommandInfo_v1) => `${c.name}:${c.source}`), ["standup:claude-project"]);
    const got = await f.call("commands/get", { threadId: thread.id, name: "ui:card" });
    assert.equal(got.body.trim(), "Build a card called $1.");
    // A shadowed command opens by its source: Claude Code's /standup behind the personal one, read-only.
    const winner = await f.call("commands/get", { threadId: thread.id, name: "standup" });
    assert.equal(winner.command.source, "personal");
    const hidden = await f.call("commands/get", { threadId: thread.id, name: "standup", source: "claude-project" });
    assert.deepEqual([hidden.command.source, hidden.command.editable, hidden.command.path, hidden.raw], ["claude-project", false, `${checkout}/.claude/commands/standup.md`, "claude standup"]);
    assert.equal((await f.call("commands/get", { threadId: thread.id, name: "standup", source: "personal" })).command.path, personal.path);
    const noSuch = await f.fails("commands/get", { threadId: thread.id, name: "ui:card", source: "claude-project" });
    assert.deepEqual([noSuch.code, noSuch.message], ["not_found", "No Claude Code project command named /ui:card here."]);
    assert.match((await f.fails("commands/get", { threadId: thread.id, name: "standup", source: "claude" })).message, /source must be one of project, personal, claude-project, claude-personal/);

    // The new-session screen: no thread yet, the picked folder on a computer lists that project's commands.
    const picked = await f.call("commands/list", { connectionId: f.localId, projectRoot: checkout });
    assert.deepEqual(picked.commands.map((c: CommandInfo_v1) => `${c.name}:${c.source}`), listed.commands.map((c: CommandInfo_v1) => `${c.name}:${c.source}`));
    assert.deepEqual(picked.shadowed.map((c: CommandInfo_v1) => `${c.name}:${c.source}`), ["standup:claude-project"]);
    const pickedGet = await f.call("commands/get", { connectionId: f.localId, projectRoot: checkout, name: "standup", source: "claude-project" });
    assert.equal(pickedGet.raw, "claude standup");
    // Without them, personal only, as before; a folder needs its computer, and a thread excludes both.
    assert.deepEqual((await f.call("commands/list", {})).commands.map((c: CommandInfo_v1) => c.name), ["standup"]);
    assert.match((await f.fails("commands/list", { projectRoot: checkout })).message, /projectRoot needs the connectionId/);
    assert.match((await f.fails("commands/list", { threadId: thread.id, connectionId: f.localId, projectRoot: checkout })).message, /give threadId, or connectionId and projectRoot, not both/);
    assert.equal((await f.fails("commands/list", { connectionId: "nope", projectRoot: checkout })).code, "not_found");
    // Rename: the old file goes.
    await f.call("commands/save", { threadId: thread.id, scope: "project", name: "ui:tile", previousName: "ui:card", body: "Build a tile called $1." });
    assert.equal(existsSync(saved.path), false);
    assert.ok(existsSync(join(checkout, ".apollo/commands/ui/tile.md")));
    // Bad names and missing projects are refused in plain words.
    assert.match((await f.fails("commands/save", { scope: "personal", name: "../x", body: "b" })).message, /A command name is letters/);
    assert.match((await f.fails("commands/save", { scope: "project", name: "x", body: "b" })).message, /needs a session with a project folder/);

    // Running a command: expanded in core, the message shows where it came from.
    const run = await f.call("thread/command/run", { threadId: thread.id, name: "ui:tile", arguments: "Hero" });
    assert.equal(run.text, "Build a tile called Hero.");
    assert.ok(run.turnId);
    await f.agent.whenIdle(thread.id);
    const msg = f.userItems(thread.id).at(-1) as UserMessageItem;
    assert.equal(msg.text, "Build a tile called Hero.");
    assert.deepEqual(msg.command_v1, { name: "ui:tile", arguments: "Hero", source: "project" });
    // While a reply runs it is queued with its marker, and sent with it after.
    await f.call("thread/prompt", { threadId: thread.id, text: "hang" });
    const queued = await f.call("thread/command/run", { threadId: thread.id, name: "standup" });
    assert.equal(queued.turnId, null);
    assert.deepEqual(queued.queued.command_v1, { name: "standup", arguments: "", source: "personal" });
    f.gate.resolve();
    await until(() => (f.userItems(thread.id).at(-1) as UserMessageItem).command_v1?.name === "standup", "the queued command to be sent");
    assert.equal((await f.fails("thread/command/run", { threadId: thread.id, name: "nope" })).code, "not_found");

    await f.call("commands/delete", { threadId: thread.id, scope: "project", name: "ui:tile" });
    await f.call("commands/delete", { scope: "personal", name: "standup" });
    const left = await f.call("commands/list", { threadId: thread.id });
    assert.deepEqual(left.commands.map((c: CommandInfo_v1) => `${c.name}:${c.source}`), ["standup:claude-project"]);
    assert.equal((await f.fails("commands/delete", { scope: "personal", name: "standup" })).code, "not_found");
  } finally {
    await f.close();
  }
});

test("instruction files: CLAUDE.md beside AGENTS.md (AGENTS wins), identical and import-only copies skipped", async () => {
  const runner = memRunner({
    "/w/CLAUDE.md": "OUTER CLAUDE",
    "/w/p/CLAUDE.md": "@AGENTS.md",
    "/w/p/AGENTS.md": "ROOT AGENTS",
    "/w/p/.claude/CLAUDE.md": "ROOT  AGENTS\n",
    "/w/p/CLAUDE.local.md": "LOCAL\n@docs/x.md",
    "/w/p/docs/x.md": "IMPORTED",
    "/w/p/.omp/RULES.md": "RULES",
  }, "/home/u");
  const { files, details, prompt } = await loadProjectContext(runner, "/w/p");
  assert.deepEqual(files.map((f) => f.path), ["/w/CLAUDE.md", "/w/p/CLAUDE.local.md", "/w/p/AGENTS.md", "/w/p/.omp/RULES.md"]);
  assert.ok(prompt.indexOf("LOCAL") < prompt.indexOf("ROOT AGENTS"), "in one folder AGENTS.md comes later, so it wins");
  assert.match(prompt, /IMPORTED/);
  const d = Object.fromEntries(details.map((x) => [x.path, x]));
  assert.equal(d["/w/CLAUDE.md"]!.scope, "ancestor");
  assert.equal(d["/w/CLAUDE.md"]!.kind, "claude");
  assert.equal(d["/w/p/AGENTS.md"]!.kind, "apollo");
  assert.deepEqual([d["/w/p/CLAUDE.md"]!.loaded, d["/w/p/CLAUDE.md"]!.reason, d["/w/p/CLAUDE.md"]!.duplicateOf], [false, "duplicate", "/w/p/AGENTS.md"]);
  assert.deepEqual([d["/w/p/.claude/CLAUDE.md"]!.reason, d["/w/p/.claude/CLAUDE.md"]!.duplicateOf], ["duplicate", "/w/p/AGENTS.md"]);
  assert.equal(d["/w/p/docs/x.md"]!.scope, "import");
  assert.equal(d["/w/p/AGENTS.md"]!.chars, "ROOT AGENTS".length);
  assert.equal(d["/w/p/AGENTS.md"]!.size, "ROOT AGENTS".length);
  // Loaded files first in prompt order (an import right after the file that pulled it in), then the skipped ones.
  assert.deepEqual(details.map((x) => x.path), ["/w/CLAUDE.md", "/w/p/CLAUDE.local.md", "/w/p/docs/x.md", "/w/p/AGENTS.md", "/w/p/.omp/RULES.md", "/w/p/.claude/CLAUDE.md", "/w/p/CLAUDE.md"]);
});

test("instruction files over RPC: list, read, create AGENTS.md, save a listed file, refuse anything else", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    write(join(checkout, "CLAUDE.md"), "Use tabs.\n");
    write(join(checkout, ".claude/CLAUDE.md"), "Claude only.\n");
    write(join(checkout, ".omp/RULES.md"), "Omp rules.\n");
    const thread = await f.thread(checkout);
    let list = await f.call("instructions/list", { threadId: thread.id });
    // Claude Code's files are read for compatibility and read-only, with the reason the clients show; .omp stays editable.
    assert.deepEqual(list.files.map((x: InstructionFile_v1) => [x.path, x.scope, x.kind, x.loaded, x.editable, x.location, x.readOnlyReason_v1]), [
      [`${checkout}/CLAUDE.md`, "project", "claude", true, false, "thread", CLAUDE_READ_ONLY],
      [`${checkout}/.claude/CLAUDE.md`, "project", "claude", true, false, "thread", CLAUDE_READ_ONLY],
      [`${checkout}/.omp/RULES.md`, "project", "apollo", true, true, "thread", undefined],
    ]);
    assert.match(CLAUDE_READ_ONLY, /^This is Claude Code's file\. Apollo reads it for compatibility but never edits it/);
    assert.equal(list.usedChars, "Use tabs.\nClaude only.\nOmp rules.\n".length);
    const missing = await f.call("instructions/read", { threadId: thread.id });
    assert.deepEqual(missing, { path: `${checkout}/AGENTS.md`, text: "", exists: false, truncated: false });
    const saved = await f.call("instructions/save", { threadId: thread.id, text: "Use spaces.\n" });
    assert.deepEqual([saved.path, saved.created, saved.size], [`${checkout}/AGENTS.md`, true, 12]);
    assert.match(saved.note, /applies from the next message/);
    list = await f.call("instructions/list", { threadId: thread.id });
    assert.deepEqual(list.files.map((x: InstructionFile_v1) => [x.path, x.editable]), [[`${checkout}/CLAUDE.md`, false], [`${checkout}/.claude/CLAUDE.md`, false], [`${checkout}/AGENTS.md`, true], [`${checkout}/.omp/RULES.md`, true]]);
    // Saving Claude Code's files is refused in plain words and writes nothing; they still read.
    for (const path of [`${checkout}/CLAUDE.md`, `${checkout}/.claude/CLAUDE.md`]) {
      const refused = await f.fails("instructions/save", { threadId: thread.id, path, text: "Use tabs, always.\n" });
      assert.equal(refused.message, CLAUDE_READ_ONLY);
    }
    assert.equal(readFileSync(join(checkout, "CLAUDE.md"), "utf8"), "Use tabs.\n");
    assert.equal((await f.call("instructions/read", { threadId: thread.id, path: `${checkout}/CLAUDE.md` })).text, "Use tabs.\n");
    // Apollo's own files save: AGENTS.md and .omp.
    const edited = await f.call("instructions/save", { threadId: thread.id, path: `${checkout}/.omp/RULES.md`, text: "Omp, always.\n" });
    assert.equal(edited.created, false);
    assert.equal((await f.call("instructions/read", { threadId: thread.id, path: `${checkout}/.omp/RULES.md` })).text, "Omp, always.\n");
    assert.match((await f.fails("instructions/save", { threadId: thread.id, path: `${checkout}/a.txt`, text: "x" })).message, /not one of this session's instruction files/);
    assert.match((await f.fails("instructions/read", { threadId: thread.id, path: "/etc/hosts" })).message, /not one of this session's instruction files/);
    // The next turn's prompt carries the saved files.
    await f.turn(thread.id, "hello");
    const chat = await f.thread(null);
    assert.match((await f.fails("instructions/save", { threadId: chat.id, text: "x" })).message, /no project folder/);
  } finally {
    await f.close();
  }
});

test("save_command: an agent saves a command the owner asked for, through normal tool handling", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const thread = await f.thread(checkout);
    await f.turn(thread.id, `call save_command ${JSON.stringify({ scope: "project", name: "ship", body: "Ship $ARGUMENTS.", description: "Ship it" })}`);
    const call = f.store.snapshot(thread.id).items.find((i) => i.kind === "tool_call" && i.name === "save_command");
    assert.ok(call && call.kind === "tool_call");
    assert.equal(call.status, "completed");
    assert.match(call.output ?? "", /Saved \/ship \(project\) at .*\.apollo\/commands\/ship\.md/);
    assert.equal(readFileSync(join(checkout, ".apollo/commands/ship.md"), "utf8"), "---\ndescription: Ship it\n---\n\nShip $ARGUMENTS.\n");
    await f.turn(thread.id, `call save_command ${JSON.stringify({ scope: "personal", name: "bad/name", body: "x" })}`);
    const refused = f.store.snapshot(thread.id).items.filter((i) => i.kind === "tool_call" && i.name === "save_command").at(-1);
    assert.ok(refused && refused.kind === "tool_call");
    assert.match(refused.output ?? "", /A command name is letters.*Nothing was saved\./);
  } finally {
    await f.close();
  }
});
