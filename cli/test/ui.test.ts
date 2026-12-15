// The redesigned screen's riskier logic: image headers and attachments (what reaches the core), pasted paths, command
// dispatch, theme loading (Apollo's built-ins and a custom file), and the diff a card draws.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { compactDiffText } from "@oh-my-pi/pi-tui/text/diff";
import { computed, createRoot } from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { Resvg } from "@resvg/resvg-js";
import { completions, findCommand, runCommand } from "../src/commands.ts";
import { MAX_ATTACHMENT_BYTES, Session } from "../src/session.ts";
import { imageFile, splitPaths } from "../src/ui/app.tsx";
import { readImageHeaderDimensions } from "../src/ui/omp/utils/image-resize.ts";
import { APOLLO_DARK, registerApolloThemes } from "../src/ui/theme.ts";
import { diffHunks } from "../src/ui/tools.tsx";
import { FakeCore, until } from "./fake-core.ts";

const root = join(tmpdir(), `apollo-cli-ui-${process.pid}`);
mkdirSync(root, { recursive: true });
const core = new FakeCore().start();
afterAll(() => {
  core.stop();
  rmSync(root, { recursive: true, force: true });
});

function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

test("image headers give the size the chip and the inline picture are laid out at", () => {
  expect(readImageHeaderDimensions(png(1280, 720))).toEqual({ width: 1280, height: 720, mimeType: "image/png" });
  // JPEG: SOI, an APP0 segment, then SOF0 with height 480 and width 640.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03]);
  expect(readImageHeaderDimensions(jpeg)).toEqual({ width: 640, height: 480, mimeType: "image/jpeg" });
  const gif = new Uint8Array([...new TextEncoder().encode("GIF89a"), 0x40, 0x01, 0xf0, 0x00]);
  expect(readImageHeaderDimensions(gif)).toEqual({ width: 320, height: 240, mimeType: "image/gif" });
  // WebP extended (VP8X): 24-bit width-1 and height-1.
  const webp = new Uint8Array(30);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
  webp.set([0x7f, 0x07, 0x00, 0x37, 0x04, 0x00], 24);
  expect(readImageHeaderDimensions(webp)).toEqual({ width: 1920, height: 1080, mimeType: "image/webp" });
  expect(readImageHeaderDimensions(new Uint8Array([1, 2, 3]))).toBeUndefined();
});

test("pasted and dropped paths become attachments only when every one is an image file here", () => {
  const shot = join(root, "my shot.png");
  writeFileSync(shot, png(8, 8));
  writeFileSync(join(root, "notes.txt"), "hi");
  expect(splitPaths(`"${shot}" ${join(root, "notes.txt")}`)).toEqual([shot, join(root, "notes.txt")]);
  expect(imageFile(shot, "/")).toBe(shot);
  expect(imageFile("my shot.png", root)).toBe(shot);
  expect(imageFile(join(root, "notes.txt"), "/")).toBeNull();
  expect(imageFile(join(root, "missing.png"), "/")).toBeNull();
  expect(splitPaths("just some words")).toEqual(["just", "some", "words"]);
});

test("an attached image is uploaded once and its id rides with the next prompt; oversize and odd types are refused first", async () => {
  const s = new Session({ url: core.url, token: core.token, coreLabel: "local", remote: false, cwd: root, stateDir: null, maxAttempts: 0 });
  await s.start();
  await expect(s.attachImage(new Uint8Array(MAX_ATTACHMENT_BYTES + 1), "image/png")).rejects.toThrow(/10 MiB/);
  await expect(s.attachImage(new Uint8Array(10), "image/tiff")).rejects.toThrow(/PNG, JPEG, GIF and WebP/);
  expect(core.calls.filter((c) => c.method === "attachment/put")).toHaveLength(0);
  const att = await s.attachImage(png(4, 4), "image/png", "shot.png", { width: 4, height: 4 });
  expect(core.calls.filter((c) => c.method === "attachment/put")).toHaveLength(1);
  expect(s.attachments().map((a) => a.id)).toEqual([att.id]);
  await s.send("what is in this picture?");
  await until(() => core.calls.some((c) => c.method === "thread/prompt"), 3000, "prompt");
  const prompt = core.calls.find((c) => c.method === "thread/prompt")!;
  expect(prompt.params.attachmentIds).toEqual([att.id]);
  expect(s.attachments()).toHaveLength(0);
  // The picture's bytes for the inline image come from the core by id (here, the copy kept at upload).
  expect(s.attachmentData(att.id)()?.mimeType).toBe("image/png");
  s.close();
});

test("commands: omp's names and aliases, prefix completions first, and no throw without a core", async () => {
  expect(findCommand("ssh")?.name).toBe("computer");
  expect(findCommand("QUIT")?.name).toBe("quit");
  expect(completions("/sw")[0]?.name).toBe("switch");
  expect(completions("/re").map((c) => c.name)).toEqual(expect.arrayContaining(["resume", "rename", "retry", "restart"]));
  expect(completions("/model x")).toEqual([]);
  // Before a core answers, a command that needs one says so rather than failing.
  expect(await runCommand(null, "/model", root, null)).toBe(true);
  expect(await runCommand(null, "not a command", root, null)).toBe(false);
});

test("themes: Apollo's load by name, and a custom file in <home>/cli/themes loads in omp's format", () => {
  registerApolloThemes();
  const dark = loadThemeSync("apollo");
  expect(dark.name).toBe("apollo");
  expect(dark.hex("accent").toLowerCase()).toBe("#f2b544");
  expect(loadThemeSync("apollo-light").dark).toBe(false);
  const home = join(root, "home");
  mkdirSync(join(home, "cli", "themes"), { recursive: true });
  writeFileSync(join(home, "cli", "themes", "mine.json"), JSON.stringify({ ...APOLLO_DARK, name: "mine", colors: { ...APOLLO_DARK.colors, accent: "#00ff88" } }));
  setAgentDir(join(home, "cli"));
  expect(loadThemeSync("mine").hex("accent").toLowerCase()).toBe("#00ff88");
});

test("an edit's diff keeps the unchanged head and tail as context around the change", () => {
  const before = "a\nb\nc\nd\ne\nf";
  const after = "a\nb\nC\nd\ne\nf";
  const hunks = diffHunks(before, after, 10, 1);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.oldStart).toBe(11);
  expect(hunks[0]!.lines).toEqual([" b", "-c", "+C", " d"]);
  expect(compactDiffText(hunks)).toContain("C");
  expect(diffHunks("same", "same")).toEqual([]);
});

test("an attached picture reaches the terminal as kitty, SIXEL or iTerm2 sequences, and as a text chip without a protocol", async () => {
  // A real 64x32 PNG, the bytes an attachment carries.
  const bytes = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#f2b544"/></svg>').render().asPng();
  const dims = readImageHeaderDimensions(bytes)!;
  expect(dims).toMatchObject({ width: 64, height: 32 });
  const source = { key: "shot", data: Buffer.from(bytes).toString("base64"), mime: "image/png", widthPx: dims.width, heightPx: dims.height };
  const request = { fallback: "[image shot.png 64x32]", maxColumns: 40, maxRows: 10 };
  const draw = async (images: "kitty" | "sixel" | "iterm" | null) => {
    const caps = { truecolor: true, colors: 16_777_216, synchronizedOutput: true, hyperlinks: false, images, kittyKeyboard: false, bracketedPaste: true, background: null, dark: true, cell: { w: 9, h: 18 }, multiplexer: null, textSizing: false, tsp: false, emoji: { vs16Wide: false, bareFits: false }, styledUnderlines: false, italics: true } as never;
    const store = new TerminalImages({ capabilities: () => caps });
    // rows() must run inside a painting computation, as the image painter calls it; the computation stays alive
    // (holding the image) while a SIXEL encode finishes off-thread and while the frame's sequences are taken.
    let release = () => {};
    const rows = createRoot((dispose) => {
      release = dispose;
      return computed(() => store.rows(source, request));
    });
    let out = rows();
    for (let i = 0; i < 60 && out.state === "pending"; i++) {
      await Bun.sleep(50);
      out = rows();
    }
    store.settle();
    const all = store.takeSequences("main") + out.rows.join("\n");
    release();
    return { ...out, all };
  };
  const kitty = await draw("kitty");
  expect(kitty.state).toBe("image");
  expect(kitty.all).toMatch(/\x1b_G[^\x1b]*f=100/); // PNG transmitted
  const sixel = await draw("sixel");
  expect(sixel.state).toBe("image");
  expect(sixel.all).toContain("\x1bP"); // DCS … q sixel data
  expect(sixel.all).toContain("\x1b\\");
  const iterm = await draw("iterm");
  expect(iterm.all).toContain("\x1b]1337;File=");
  const none = await draw(null);
  expect(none.state).toBe("fallback");
  expect(none.rows[0]).toBe("[image shot.png 64x32]");
});