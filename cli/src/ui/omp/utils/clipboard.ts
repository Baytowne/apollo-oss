// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's utils/clipboard.ts (copying a transcript selection).
// The native add-on writes the system clipboard; over SSH that would be the remote machine's, so OSC 52 asks the
// terminal instead.
import { copyToClipboard as nativeCopy } from "@oh-my-pi/pi-natives/clipboard";

export function isClipboardTerminalLocal(): boolean {
  return !process.env.SSH_CONNECTION && !process.env.SSH_TTY;
}

export function copyToClipboard(text: string, options: { terminalOnly?: boolean; passthrough?: boolean } = {}): void {
  if (!options.terminalOnly) {
    try {
      nativeCopy(text);
      return;
    } catch {
      /* fall back to OSC 52 */
    }
  }
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
}
