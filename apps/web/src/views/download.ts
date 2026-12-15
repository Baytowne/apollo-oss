import type { Call } from "../client/rpc";

export const DOWNLOAD_CHUNK = 256 * 1024;

function bytes(base64: string): Uint8Array<ArrayBuffer> {
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Saves a file a reply links by absolute path on the Apollo core's computer to this device, through the owner-only
 * `files/info` + `files/chunk` RPCs. The browser saves it to its downloads; the desktop app shows its native Save
 * dialog with the file's own name. Bytes are size-checked and never touch the URL, logs or the event log.
 */
export async function downloadLocalFile(call: Call, path: string, onProgress?: (fraction: number) => void, saveTo?: { folder?: string | null; project?: string | null }): Promise<{ name: string; size: number; host: string }> {
  const info = await call("files/info", { path });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let received = 0;
  for (let offset = 0; offset < info.size; offset += DOWNLOAD_CHUNK) {
    const chunk = bytes((await call("files/chunk", { path, offset, modifiedAt: info.modifiedAt })).dataBase64);
    if (chunk.length === 0 || chunk.length > DOWNLOAD_CHUNK) throw new Error("The file changed while downloading.");
    chunks.push(chunk);
    received += chunk.length;
    onProgress?.(info.size ? received / info.size : 1);
  }
  const blob = new Blob(chunks, { type: info.mimeType });
  if (blob.size !== info.size) throw new Error("The file changed while downloading.");
  // Desktop only: open the Save dialog in the link's suggested folder, else the project's default, else as usual.
  const bridge = window.apollo;
  if (bridge?.prepareDownload) {
    const projectFolder = saveTo?.project ? (await bridge.downloadFolders?.().catch(() => null))?.[saveTo.project] : undefined;
    await bridge.prepareDownload(saveTo?.folder || projectFolder || null).catch(() => {});
  }
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = info.name;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // The download has its own copy once started; release the page's after the click is handled.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return { name: info.name, size: info.size, host: info.host };
}
