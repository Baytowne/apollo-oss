import { defaultUrlTransform } from "react-markdown";
import { parseArtifactLink } from "./artifactLinks";

const DRIVE = /^[a-z]:[\\/]/i;
const CONTROL = /[\x00-\x1f\x7f]/;

/** Decode once, and refuse network paths even when encoded or written with Windows separators. */
function decodedLink(href: string): string | null {
  let value: string;
  try { value = decodeURIComponent(href); } catch { return null; }
  if (CONTROL.test(value) || /^[\\/]{2}/.test(value.trim())) return null;
  return value;
}

/** Strip source-line hints, then resolve document links without interpreting them as browser URLs. */
export function localDocumentPath(href: string, basePath?: string): string | null {
  const decoded = decodedLink(fileUrlPath(href) ?? href);
  if (!decoded) return null;
  let path = decoded.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, "");
  const absolute = path.startsWith("/") || DRIVE.test(path);
  if (!absolute) {
    if (!basePath || path.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith("\\")) return null;
    const separator = basePath.lastIndexOf("/") > basePath.lastIndexOf("\\") ? "/" : "\\";
    path = basePath.slice(0, Math.max(basePath.lastIndexOf("/"), basePath.lastIndexOf("\\")) + 1) + path.replace(/[\\/]/g, separator);
  }
  // Resolve dot segments for either platform, preserving the root/drive.
  const windows = DRIVE.test(path);
  const prefix = windows ? path.slice(0, 3) : "/";
  const separator = windows ? path[2]! : "/";
  const segments: string[] = [];
  for (const part of path.slice(prefix.length).split(windows ? /[\\/]/ : /\//)) {
    if (!part || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return prefix + segments.join(separator);
}

/**
 * `file:///Users/x/REPORT.md` (or `file:///C:/x/a.png`), as agents often write links, read as the plain absolute path,
 * which opens through the core like any local link. The window never loads a file:// URL itself, and a file URL naming
 * another host (`file://server/share`) is not local: null, so it stays blocked.
 */
export function fileUrlPath(url: string): string | null {
  const m = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(url.trim());
  if (!m) return null;
  const path = m[1]!;
  return /^\/[a-z]:[\\/]/i.test(path) || /^\/[a-z]:(?:%5c|%2f)/i.test(path) ? path.slice(1) : path;
}

/** Keep react-markdown's safe scheme policy; only anchor hrefs gain native absolute drive paths. */
export function markdownUrlTransform(url: string, key: string): string {
  url = fileUrlPath(url) ?? url;
  const decoded = decodedLink(url);
  if (decoded === null) return "";
  if ((key === "href" || key === "src") && localDocumentPath(url)) return url;
  // Apollo's own artifact links open the Artifacts pane (ProseLink); no other apollo: link survives.
  if (key === "href" && parseArtifactLink(url)) return url;
  if (!defaultUrlTransform(decoded)) return "";
  return defaultUrlTransform(url);
}

const LOCAL_TARGET = /^(?:\/|~\/|[a-z]:[\\/])/i;

/**
 * CommonMark forbids spaces in a link destination, so `![shot](/Volumes/Samsung SSD/a.png)` would print as text. Local
 * absolute paths with spaces get angle brackets, the spelling CommonMark accepts; code spans and fences stay untouched.
 */
export function spaceSafeLinks(text: string): string {
  if (!text.includes("](")) return text;
  let fence: string | null = null;
  return text.split("\n").map((line) => {
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (opener && opener[0] === fence[0] && opener.length >= fence.length) fence = null; return line; }
    if (opener) { fence = opener; return line; }
    // Odd parts are inline code spans.
    return line.split(/(`+[^`]*`+)/).map((part, i) => i % 2 ? part : part.replace(/\]\(([^()<>"\n]+)\)/g, (all, dest: string) =>
      dest.trim() === dest && /\s/.test(dest) && LOCAL_TARGET.test(dest) ? `](<${dest}>)` : all)).join("");
  }).join("\n");
}

/** A local image a reply shows inline: an absolute path ending in a picture extension. */
export function localImagePath(src: string, basePath?: string): string | null {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(src)) return null;
  const path = localDocumentPath(src, basePath);
  return path && /\.(png|jpe?g|gif|webp)$/i.test(path) ? path : null;
}

/** Whether a local file plays in the reply, and as what. Mirrors the video and audio entries of MEDIA_TYPES in core's rpc.ts. */
export function mediaKind(path: string): "video" | "audio" | null {
  if (/\.(mp4|m4v|mov|webm)$/i.test(path)) return "video";
  if (/\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(path)) return "audio";
  return null;
}

/** `![clip](/abs/path.mp4)` (or .mp3): a local video or audio file a reply shows as a player, as images show inline. */
export function localMediaPath(src: string, basePath?: string): string | null {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(src)) return null;
  const path = localDocumentPath(src, basePath);
  return path && mediaKind(path) ? path : null;
}

// Mirrors TEXT_EXTENSIONS in packages/core/src/documents.ts: what `documents/read` previews. Anything else downloads.
const READABLE = new Set((
  "md markdown mdx txt text log json jsonl yaml yml toml ini cfg conf csv tsv xml html htm svg css scss sass js jsx ts " +
  "tsx mjs cjs sql py sh bash zsh ps1 bat cmd rs go java c cpp h hpp cs swift kt lua luau rb php r vue svelte"
).split(" "));

/** Whether a local link opens in the text reader (as documents/read allows) rather than downloading. */
export function isReadableDocument(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 || READABLE.has(name.slice(dot + 1).toLowerCase());
}
