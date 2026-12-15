import type { BigIntStats } from "node:fs";
import { lstat, readdir, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

/** A Apollo home's credentials: its env file, its config (which holds the dev token) and its secrets tree. */
export function credentialPaths(home: string): string[] {
  return [join(home, ".env"), join(home, "config.json"), join(home, "secrets")];
}

const WIN = process.platform === "win32";
/** Windows and default macOS volumes match names ignoring case. */
const FOLD = WIN || process.platform === "darwin";
const MAX_LINKS = 40;
/** Bounds on the walk of protected directories behind hard-link checks; the secrets tree holds a few files. */
const MAX_FILES = 2_000;
const MAX_DEPTH = 8;
/** Entries per directory visited before spilling to a second pass, so one huge sibling folder cannot starve others. */
const FAIR_DIR_ENTRIES = 128;

/** A guarded file operation was refused. */
export class ProtectedPathError extends Error {
  readonly code = "EACCES";
}

/** Comparable form of a path: on Windows each name loses an alternate-stream suffix (`name:stream`); case and Unicode folded where the file system folds them. */
function comparable(path: string): string {
  let p = resolve(path);
  if (WIN) p = p.split(sep).map((name, i) => (i === 0 ? name : name.replace(/:.*/s, ""))).join(sep);
  return FOLD ? p.normalize("NFC").toLowerCase() : p;
}

const covers = (bases: readonly string[], at: string) => bases.some((b) => at === b || at.startsWith(b.endsWith(sep) ? b : b + sep));

/** File identity across names (hard links, junctions, case, macOS firmlinks, Windows loopback shares); file systems without inode numbers report 0 and match nothing. */
const identity = (s: BigIntStats) => (s.ino === 0n ? "" : `${s.dev}:${s.ino}`);

/** Whether `path` or an existing directory above it has one of `ids`: a protected directory reached under another name. */
async function under(path: string, ids: ReadonlySet<string>): Promise<boolean> {
  if (ids.size === 0) return false;
  for (let at = path; ; at = dirname(at)) {
    const s = await stat(at, { bigint: true }).catch(() => null);
    if (s && ids.has(identity(s))) return true;
    if (dirname(at) === at) return false;
  }
}

/** Where an operation on `path` lands: every symbolic link or junction followed, dangling ones too; a missing tail is kept as named. */
export async function locate(path: string): Promise<string> {
  let p = resolve(path);
  for (let hops = 0; hops <= MAX_LINKS; hops++) {
    const real = await realpath(p).catch(() => null);
    if (real !== null) return real;
    const parent = dirname(p);
    if (parent === p) return p;
    const at = join(await locate(parent), basename(p));
    const link = await lstat(at)
      .then((s) => (s.isSymbolicLink() ? readlink(at) : null))
      .catch(() => null);
    if (link === null) return at;
    p = resolve(dirname(at), link);
  }
  return p;
}

/**
 * Keeps tool file access off Apollo credentials. `secret` files and directories are neither read nor written; `sealed`
 * directories are readable but never written, except inside any `writable` subdirectories (where `secret` paths and
 * links leaving `writable` into `sealed` stay refused). Paths are compared where they really lead, so symbolic links,
 * junctions, `..`, case and Windows stream names do not slip past; files and directories are also matched by identity,
 * so hard links, macOS firmlinks and Windows loopback shares do not either. It covers file operations only: a shell
 * command can still read anything its user can.
 */
export class PathGuard {
  constructor(
    private readonly secret: readonly string[],
    private readonly sealed: readonly string[] = [],
    private readonly writable: readonly string[] = [],
  ) {}

  /** Rejects reading `path` when it leads to a credential; `checkOpened` then vets the file actually opened. */
  async checkRead(path: string): Promise<void> {
    if (this.secret.length > 0 && covers(await this.bases(this.secret), comparable(await locate(path))))
      throw new ProtectedPathError(`${path} is an Apollo credential file; tools cannot read it`);
  }

  /** Where a write to `path` lands, links followed, once it is known to stay out of credentials and sealed directories. */
  async checkWrite(path: string): Promise<string> {
    const target = await locate(path);
    const at = comparable(target);
    const ids = await this.identities();
    if (
      covers(await this.bases(this.secret), at) ||
      (await under(target, ids.dirs)) ||
      (ids.files.size > 0 && (await stat(target, { bigint: true }).then((s) => !s.isDirectory() && ids.files.has(identity(s)), () => false)))
    )
      throw new ProtectedPathError(`${path} is an Apollo credential file; tools cannot write it`);
    if (covers(await this.bases(this.sealed), at) || (await under(target, await this.dirIds(this.sealed)))) {
      const allowed =
        this.writable.length > 0 &&
        (covers(await this.bases(this.writable), at) || (await under(target, await this.dirIds(this.writable))));
      if (!allowed) throw new ProtectedPathError(`${path} is inside the Apollo home, which only Apollo itself writes`);
    }
    return target;
  }

  /** Rejects an opened file that is a credential under another name: a hard link, an alias, or a link swapped in after the path check. */
  async checkOpened(file: FileHandle, path: string): Promise<void> {
    if (this.secret.length === 0) return;
    const id = identity(await file.stat({ bigint: true }));
    if (id && (await this.identities()).files.has(id)) throw new ProtectedPathError(`${path} is an Apollo credential file; tools cannot read or write it`);
  }

  /** The members of `paths` that lead to a credential file or directory, by where they lead or by identity. */
  async protectedAmong(paths: readonly string[]): Promise<Set<string>> {
    const hits = new Set<string>();
    if (this.secret.length === 0 || paths.length === 0) return hits;
    const [bases, ids] = await Promise.all([this.bases(this.secret), this.identities()]);
    await Promise.all(
      [...new Set(paths)].map(async (p) => {
        if (covers(bases, comparable(await locate(p)))) return void hits.add(p);
        const s = await stat(p, { bigint: true }).catch(() => null);
        if (s && (s.isDirectory() ? ids.dirs : ids.files).has(identity(s))) hits.add(p);
      }),
    );
    return hits;
  }

  /** Protected paths both as named and where they really lead: a home or env file may itself be a link. */
  private async bases(paths: readonly string[]): Promise<string[]> {
    const located = await Promise.all(paths.map(locate));
    return [...new Set([...paths, ...located].map(comparable))];
  }

  /** Identities of every credential file and of the directories holding them, links followed (fair BFS so one large subtree cannot starve sibling secrets). */
  private async identities(): Promise<{ files: Set<string>; dirs: Set<string> }> {
    const files = new Set<string>();
    const dirs = new Set<string>();
    let budget = MAX_FILES;
    const primary: [string, number][] = this.secret.map((p) => [p, 0]);
    const overflow: [string, number][] = [];
    const drain = async (queue: [string, number][]): Promise<void> => {
      for (let i = 0; i < queue.length && budget > 0; i++) {
        const [p, depth] = queue[i]!;
        budget--;
        const s = await stat(p, { bigint: true }).catch(() => null);
        if (!s) continue;
        const id = identity(s);
        if (!s.isDirectory()) {
          if (id) files.add(id);
          continue;
        }
        if (id) dirs.add(id);
        if (depth < MAX_DEPTH) {
          const entries = await readdir(p).catch(() => [] as string[]);
          const limit = depth === 0 ? entries.length : FAIR_DIR_ENTRIES;
          for (let j = 0; j < entries.length; j++) {
            const next: [string, number] = [join(p, entries[j]!), depth + 1];
            (j < limit ? primary : overflow).push(next);
          }
        }
      }
    };
    await drain(primary);
    if (budget > 0 && overflow.length > 0) await drain(overflow);
    return { files, dirs };
  }

  /** Identities of directories, to recognize them under another name. */
  private async dirIds(paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const found = await Promise.all(paths.map((p) => stat(p, { bigint: true }).catch(() => null)));
    return new Set(found.flatMap((s) => (s && s.isDirectory() ? [identity(s)] : [])).filter(Boolean));
  }
}
