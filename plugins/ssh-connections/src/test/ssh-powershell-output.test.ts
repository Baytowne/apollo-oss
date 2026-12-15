// Windows PowerShell output over ssh. Apollo's own wrappers must never put Windows PowerShell 5.1 into its CLIXML stderr
// transport (`#< CLIXML` plus serialized progress, warning, error and information records, batched at exit), which it
// does for any `-EncodedCommand` run whose stderr is redirected. And Apollo never rewrites what the command itself
// wrote, however much it looks like CLIXML: no stripping, no decoding. Shape and pass-through checks run everywhere;
// the real-PowerShell checks run only on win32, through a local cmd.exe standing in for Windows OpenSSH's default
// login shell (captured runs there use %LOCALAPPDATA%\Apollo\command-logs and remove their directory).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, type ExecFileException } from "node:child_process";
import { PassThrough } from "node:stream";
import type { Connection } from "@apollo/protocol";
import { createSshRunnerProvider, PollFeed, psCommand, psPollScript, type SshExec, type SshExecOptions } from "../ssh.js";

const WIN32 = process.platform === "win32";
const WIN: Connection = { id: "c1", kind: "ssh", name: "win", settings: { host: "win", user: "dev", shell: "powershell" }, health: "unknown", lastCheckedAt: null, lastError: null };
const BOOT = /^powershell\.exe -NoProfile -NonInteractive -Command "\. \(\[scriptblock\]::Create\(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)\)\)\)"$/;
const PRELUDE = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; ";

function decode(line: string): string {
  const m = BOOT.exec(line);
  assert.ok(m, `a fixed -Command bootstrap around base64 UTF-8: ${line.slice(0, 120)}`);
  return Buffer.from(m[1]!, "base64").toString("utf8");
}

type Reply = { stdout?: string | Buffer; stderr?: string; err?: Partial<ExecFileException> };
function fakeExec(...replies: Reply[]) {
  const calls: { args: string[]; opts: SshExecOptions; stdin: string }[] = [];
  const exec: SshExec = (_file, args, opts, cb) => {
    const stdin = new PassThrough();
    const chunks: Buffer[] = [];
    stdin.on("data", (c: Buffer) => chunks.push(c));
    stdin.on("end", () => {
      calls.push({ args, opts, stdin: Buffer.concat(chunks).toString() });
      const r = replies.shift() ?? {};
      cb(r.err ? (Object.assign(new Error("Command failed"), r.err) as ExecFileException) : null, Buffer.from(r.stdout ?? ""), Buffer.from(r.stderr ?? ""));
    });
    return { stdin };
  };
  return { exec, calls };
}

// What Windows PowerShell 5.1 wrote to a redirected stderr for an `-EncodedCommand` run (recorded from a real host).
const PROGRESS_ONLY = `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj></Objs>`;
const MIXED = `#< CLIXML\r\ne1\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="warning">w1</S><S S="Error">x1_x000D__x000A_</S><S S="Error">    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException_x000D__x000A_</S><Obj S="information" RefId="1"><TN RefId="1"><T>System.Management.Automation.InformationRecord</T><T>System.Object</T></TN><ToString>h1</ToString><Props><S N="Source">Write-Host</S></Props></Obj><S S="verbose">v1</S></Objs>`;
const LITERAL = `#< CLIXML\n<Objs Version="1.1.0.1"><S S="Error">not a record, just text</S></Objs>\n`;
const MALFORMED = `#< CLIXML\r\n<Objs Version="1.1.0.1"><S S="Error">half a reco`;
const SAMPLES = { PROGRESS_ONLY, MIXED, LITERAL, MALFORMED };

test("every Apollo PowerShell command line is a plain -Command bootstrap, never -EncodedCommand, with progress off first", async () => {
  const { exec, calls } = fakeExec(
    { stdout: "ok" },
    { err: { killed: true, signal: "SIGTERM" } as Partial<ExecFileException> },
    { stderr: "\r\n@@apollo-out 0 0 -\r\n@@apollo-stop killed\r\n" },
    { stdout: "C:\\Users\\dev" },
  );
  const runner = createSshRunnerProvider(exec).createRunner(WIN);
  await runner.exec("Write-Output 'é ✓ 漢'", { cwd: "C:\\a dir" });
  await runner.exec("Start-Sleep 99", { keep: "head_tail", timeoutMs: 50 });
  await runner.home();
  const lines = [...calls.map((c) => c.args.at(-1)!), psCommand(psPollScript("s1", { stdout: 123456789, stderr: 123456789 }, 16384))];
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.ok(!line.includes("-EncodedCommand"));
    assert.ok(line.length < 8191, `under cmd.exe's command-line limit (${line.length})`);
    assert.ok(decode(line).startsWith(PRELUDE), "UTF-8, no progress and stop-on-error before anything else runs");
    // Outside the base64 only the fixed bootstrap remains: nothing cmd.exe or a PowerShell login shell would expand.
    assert.doesNotMatch(line.replace(BOOT.exec(line)![1]!, ""), /[%^|<>&!`$]/);
  }
  assert.match(decode(lines[0]!), /Set-Location -LiteralPath 'C:\\a dir'; .*& \{ Write-Output 'é ✓ 漢' \}/, "non-ASCII text survives the UTF-8 transport");
  const body = Buffer.from(calls[1]!.stdin, "base64").toString("utf8");
  assert.ok(body.startsWith(PRELUDE), "the captured command's own script turns progress off too");
});

test("CLIXML-shaped text the command itself writes reaches the result byte for byte: Apollo never strips or decodes it", async () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    // Direct exec: both streams exactly as written, exit code kept.
    const direct = fakeExec({ stdout: text, stderr: text, err: { code: 3 } });
    const d = await createSshRunnerProvider(direct.exec).createRunner(WIN).exec("& .\\tool.exe");
    assert.deepEqual([d.exitCode, d.stdout, d.stderr], [3, text, text], `${name}: direct`);

    // Captured exec: stdout verbatim; stderr loses only the trailer and keeps its existing CRLF -> LF normalisation.
    const bytes = Buffer.byteLength(text);
    const cap = fakeExec({ stdout: text, stderr: `${text}\r\n@@apollo-out ${bytes} ${bytes} -\r\n`, err: { code: 3 } });
    const c = await createSshRunnerProvider(cap.exec).createRunner(WIN).exec("& .\\tool.exe", { keep: "head_tail" });
    assert.deepEqual([c.exitCode, c.stdout, c.stderr, c.totalBytes], [3, text, text.replace(/\r\n/g, "\n"), { stdout: bytes, stderr: bytes }], `${name}: captured`);

    // Live output: chunks are passed on as they are.
    const seen: string[] = [];
    new PollFeed((stream, t) => seen.push(`${stream}:${t}`)).apply({ stdout: { size: bytes, start: 0, chunk: Buffer.from(text) }, stderr: { size: bytes, start: 0, chunk: Buffer.from(text) } });
    assert.deepEqual(seen, [`stdout:${text}`, `stderr:${text}`], `${name}: live`);
  }
});

/** Windows OpenSSH runs the remote command line with `cmd.exe /c`; this runs it the same way on this machine. */
const cmdExe: SshExec = (_file, args, opts, cb) =>
  execFile(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${args.at(-1)!}"`], { ...opts, windowsVerbatimArguments: true }, (err, stdout, stderr) => cb(err, stdout as Buffer, stderr as Buffer));
const nl = (s: string) => s.replace(/\r\n/g, "\n");
const noClixml = (s: string) => !s.includes("CLIXML") && !s.includes("<Objs");

for (const keep of [undefined, "head_tail"] as const) {
  const how = keep ? "captured" : "direct";

  test(`real Windows PowerShell (${how}): progress, including module preparation, never reaches the output`, { skip: !WIN32 }, async () => {
    const runner = createSshRunnerProvider(cmdExe).createRunner(WIN);
    const r = await runner.exec("Get-Date | Out-Null; Write-Progress -Activity a -Status s; Write-Progress -Activity a -Completed; [Console]::Out.Write('done')", keep ? { keep } : {});
    assert.deepEqual([r.exitCode, r.stdout, r.stderr], [0, "done", ""]);
  });

  test(`real Windows PowerShell (${how}): warnings, errors and information stay plain text in their usual streams and order`, { skip: !WIN32 }, async () => {
    const runner = createSshRunnerProvider(cmdExe).createRunner(WIN);
    const r = await runner.exec(
      "Write-Output o1; Write-Warning w1; [Console]::Error.WriteLine('e1'); Write-Error x1 -ErrorAction Continue; Write-Information i1 -InformationAction Continue; Write-Host h1; Write-Verbose v1 -Verbose; Write-Output 'é ✓ 漢'",
      keep ? { keep } : {},
    );
    assert.equal(r.exitCode, 0);
    assert.ok(noClixml(r.stdout) && noClixml(r.stderr), `no CLIXML transport:\n${r.stdout}\n${r.stderr}`);
    const out = nl(r.stdout).split("\n");
    assert.deepEqual(out.slice(0, 6), ["o1", "WARNING: w1", "i1", "h1", "VERBOSE: v1", "é ✓ 漢"], "the console host's own text, in order");
    const err = nl(r.stderr);
    assert.ok(err.startsWith("e1\n"), err);
    assert.match(err, /: x1\n[\s\S]*WriteErrorException/, "the non-terminating error as PowerShell's ordinary error text, after e1");
  });

  test(`real Windows PowerShell (${how}): literal CLIXML text and a malformed payload from the command are kept as written`, { skip: !WIN32 }, async () => {
    const runner = createSshRunnerProvider(cmdExe).createRunner(WIN);
    const r = await runner.exec(
      `[Console]::Out.Write('#< CLIXML' + [char]10 + '<Objs Version="1.1.0.1"><S S="Error">not a record, just text</S></Objs>' + [char]10); [Console]::Error.Write('#< CLIXML' + [char]13 + [char]10 + '<Objs Version="1.1.0.1"><S S="Error">half a reco'); exit 3`,
      keep ? { keep } : {},
    );
    assert.equal(r.exitCode, 3);
    assert.equal(r.stdout, LITERAL);
    assert.equal(r.stderr, keep ? nl(MALFORMED) : MALFORMED);
  });
}
