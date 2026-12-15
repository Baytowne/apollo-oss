// OpenSSH signatures (`ssh-keygen -Y sign`, PROTOCOL.sshsig) checked with Node's crypto only. The release channel pins
// one FIDO2 key (`sk-ssh-ed25519@openssh.com`, PROTOCOL.u2f); plain `ssh-ed25519` is also understood so tests and the
// release script's dry runs can use a throwaway key. Which key is accepted is always the caller's pinned one.
import { createHash, createPublicKey, verify } from "node:crypto";

/** The owner's release signing key (YubiKey 5, touch only): SHA256:SAyL8JfFs2WBY8ls8b0Axjn86d394a/DBtiics5FNpY. */
export const RELEASE_KEY =
  "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIHDQBPijn8rxaBnrHlm0ESmdnGzFiYWImKHDO9d5/IEFAAAABHNzaDo= apollo-release-signing";
export const RELEASE_NAMESPACE = "apollo-release";

const MAGIC = Buffer.from("SSHSIG");
const ED25519 = "ssh-ed25519";
const SK_ED25519 = "sk-ssh-ed25519@openssh.com";
/** FIDO user presence: the key was touched for this signature. */
export const SK_USER_PRESENT = 0x01;
const MAX_ARMORED = 16 * 1024;

export class SshSigError extends Error {}

/** Reads SSH wire `string`s and integers; any overrun throws. */
class Reader {
  private at = 0;
  private readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  bytes(n: number): Buffer {
    if (n < 0 || this.at + n > this.buf.length) throw new SshSigError("signature is truncated");
    const out = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  u8(): number {
    return this.bytes(1)[0]!;
  }
  u32(): number {
    return this.bytes(4).readUInt32BE(0);
  }
  string(): Buffer {
    return this.bytes(this.u32());
  }
  text(): string {
    return this.string().toString("utf8");
  }
  end(what: string): void {
    if (this.at !== this.buf.length) throw new SshSigError(`${what} has trailing bytes`);
  }
}

const sshString = (b: Buffer | string) => {
  const body = typeof b === "string" ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
};

/** A public key: its wire blob, plus the ed25519 point and (sk keys) application it carries. */
export interface SshPublicKey {
  type: string;
  blob: Buffer;
  key: Buffer;
  application: string | null;
}

export function parsePublicKeyBlob(blob: Buffer): SshPublicKey {
  const r = new Reader(blob);
  const type = r.text();
  if (type !== ED25519 && type !== SK_ED25519) throw new SshSigError(`unsupported key type ${type}`);
  const key = r.string();
  if (key.length !== 32) throw new SshSigError("ed25519 key is not 32 bytes");
  const application = type === SK_ED25519 ? r.text() : null;
  r.end("public key");
  return { type, blob, key, application };
}

/** An authorized_keys / .pub line: `<type> <base64> [comment]`. */
export function parsePublicKey(line: string): SshPublicKey {
  const [type, b64] = line.trim().split(/\s+/);
  if (!type || !b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new SshSigError("not an OpenSSH public key line");
  const key = parsePublicKeyBlob(Buffer.from(b64, "base64"));
  if (key.type !== type) throw new SshSigError("public key line names another type than its blob");
  return key;
}

/** `SHA256:<base64 without padding>`, as `ssh-keygen -l` prints. */
export function fingerprint(key: SshPublicKey): string {
  return `SHA256:${createHash("sha256").update(key.blob).digest("base64").replace(/=+$/, "")}`;
}

export interface SshSignature {
  publicKey: Buffer;
  namespace: string;
  hashAlgorithm: "sha256" | "sha512";
  sigType: string;
  signature: Buffer;
  /** sk keys only. */
  flags: number | null;
  counter: number | null;
}

/** The armored `-----BEGIN SSH SIGNATURE-----` text `ssh-keygen -Y sign` writes. */
export function parseSignature(armored: string | Buffer): SshSignature {
  const text = typeof armored === "string" ? armored : armored.toString("utf8");
  if (text.length > MAX_ARMORED) throw new SshSigError("signature is too large");
  const m = /^-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END SSH SIGNATURE-----\s*$/.exec(text.trimStart());
  if (!m) throw new SshSigError("not an armored SSH signature");
  const b64 = m[1]!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) throw new SshSigError("signature is not valid base64");
  const r = new Reader(Buffer.from(b64, "base64"));
  if (!r.bytes(MAGIC.length).equals(MAGIC)) throw new SshSigError("not an SSHSIG blob");
  const version = r.u32();
  if (version !== 1) throw new SshSigError(`unsupported SSHSIG version ${version}`);
  const publicKey = r.string();
  const namespace = r.text();
  r.string(); // reserved
  const hash = r.text();
  if (hash !== "sha256" && hash !== "sha512") throw new SshSigError(`unsupported hash ${hash}`);
  const inner = new Reader(r.string());
  r.end("SSHSIG blob");
  const sigType = inner.text();
  const signature = inner.string();
  let flags: number | null = null;
  let counter: number | null = null;
  if (sigType === SK_ED25519) {
    flags = inner.u8();
    counter = inner.u32();
  }
  inner.end("signature");
  return { publicKey, namespace, hashAlgorithm: hash, sigType, signature, flags, counter };
}

/** What the key signs for SSHSIG: MAGIC ‖ string(namespace) ‖ string(reserved="") ‖ string(hash) ‖ string(H(message)). */
export function signedData(namespace: string, hashAlgorithm: "sha256" | "sha512", message: Buffer): Buffer {
  const digest = createHash(hashAlgorithm).update(message).digest();
  return Buffer.concat([MAGIC, sshString(namespace), sshString(""), sshString(hashAlgorithm), sshString(digest)]);
}

/**
 * Throws unless `armored` is a valid SSHSIG over `message` by exactly `pinned` in `namespace`. For an sk key the
 * ed25519 signature covers SHA256(application) ‖ flags ‖ uint32 counter ‖ SHA256(signed data), and the user-presence
 * flag must be set.
 */
export function verifySshSig(opts: { message: Buffer; armored: string | Buffer; pinned: string; namespace: string }): SshSignature {
  const pinned = parsePublicKey(opts.pinned);
  const sig = parseSignature(opts.armored);
  if (!sig.publicKey.equals(pinned.blob)) throw new SshSigError("signed by another key");
  if (sig.namespace !== opts.namespace) throw new SshSigError(`signature namespace is ${JSON.stringify(sig.namespace)}, not ${JSON.stringify(opts.namespace)}`);
  if (sig.sigType !== pinned.type) throw new SshSigError("signature type does not match the key");
  if (sig.signature.length !== 64) throw new SshSigError("ed25519 signature is not 64 bytes");
  const data = signedData(sig.namespace, sig.hashAlgorithm, opts.message);
  let covered = data;
  if (pinned.type === SK_ED25519) {
    if (((sig.flags ?? 0) & SK_USER_PRESENT) === 0) throw new SshSigError("the security key was not touched (user-presence flag clear)");
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(sig.counter!);
    covered = Buffer.concat([
      createHash("sha256").update(pinned.application!).digest(),
      Buffer.from([sig.flags!]),
      counter,
      createHash("sha256").update(data).digest(),
    ]);
  }
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pinned.key.toString("base64url") }, format: "jwk" });
  if (!verify(null, covered, key, sig.signature)) throw new SshSigError("signature does not verify");
  return sig;
}
