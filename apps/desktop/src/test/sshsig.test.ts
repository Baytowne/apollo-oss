import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fingerprint, parsePublicKey, parseSignature, RELEASE_KEY, RELEASE_NAMESPACE, verifySshSig } from "../sshsig.js";

// The real signature: the owner's YubiKey signed test.txt with `ssh-keygen -Y sign -n apollo-release`.
const FIXTURES = resolve(__dirname, "../../src/test/fixtures/sshsig");
const pub = readFileSync(join(FIXTURES, "release-key.pub"), "utf8");
const message = readFileSync(join(FIXTURES, "test.txt"));
const armored = readFileSync(join(FIXTURES, "test.txt.sig"), "utf8");

const unarmor = (text: string) => Buffer.from(text.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
const armor = (blob: Buffer) => `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").replace(/.{1,70}/g, "$&\n")}-----END SSH SIGNATURE-----\n`;
const check = (over: { message?: Buffer; armored?: string; pinned?: string; namespace?: string } = {}) =>
  verifySshSig({ message: over.message ?? message, armored: over.armored ?? armored, pinned: over.pinned ?? RELEASE_KEY, namespace: over.namespace ?? RELEASE_NAMESPACE });

/** Offsets of the SSHSIG fields, walked the same way the format defines them. */
function layout(blob: Buffer) {
  let at = 6 + 4; // "SSHSIG", version
  const str = () => {
    const len = blob.readUInt32BE(at);
    const start = at + 4;
    at = start + len;
    return { start, len };
  };
  const publicKey = str();
  const namespace = str();
  str(); // reserved
  str(); // hash
  const sig = str();
  // inner: string type, string sig, byte flags, uint32 counter
  let inner = sig.start;
  inner += 4 + blob.readUInt32BE(inner);
  const sigBytes = inner + 4;
  inner += 4 + blob.readUInt32BE(inner);
  return { publicKey, namespace, sigBytes, flags: inner, counter: inner + 1 };
}

test("the pinned key is the owner's release key", () => {
  assert.equal(RELEASE_KEY.split(" ").slice(0, 2).join(" "), pub.trim().split(" ").slice(0, 2).join(" "));
  assert.equal(fingerprint(parsePublicKey(RELEASE_KEY)), "SHA256:SAyL8JfFs2WBY8ls8b0Axjn86d394a/DBtiics5FNpY");
  assert.equal(parsePublicKey(RELEASE_KEY).application, "ssh:");
});

test("the real YubiKey signature verifies: sk-ssh-ed25519, sha512, user presence set", () => {
  const sig = check();
  assert.equal(sig.sigType, "sk-ssh-ed25519@openssh.com");
  assert.equal(sig.hashAlgorithm, "sha512");
  assert.equal(sig.namespace, "apollo-release");
  assert.equal((sig.flags ?? 0) & 0x01, 0x01);
  assert.equal(typeof sig.counter, "number");
});

test("a tampered message fails", () => {
  const tampered = Buffer.from(message);
  tampered[0] ^= 0x01;
  assert.throws(() => check({ message: tampered }), /does not verify/);
  assert.throws(() => check({ message: Buffer.concat([message, Buffer.from(" ")]) }), /does not verify/);
});

test("a wrong namespace fails, whether asked for or rewritten in the blob", () => {
  assert.throws(() => check({ namespace: "file" }), /namespace/);
  const blob = unarmor(armored);
  const { namespace } = layout(blob);
  const forged = Buffer.from(blob);
  forged[namespace.start + namespace.len - 1] ^= 0x01; // "apollo-releasd"
  assert.throws(() => check({ armored: armor(forged) }), /namespace/);
  assert.throws(() => check({ armored: armor(forged), namespace: parseSignature(armor(forged)).namespace }), /does not verify/);
});

test("a different key fails: another pinned key, or another key named in the signature", () => {
  const key = parsePublicKey(RELEASE_KEY).blob;
  const other = Buffer.from(key);
  other[other.length - 10] ^= 0x01; // a byte of the ed25519 point
  assert.throws(() => check({ pinned: `sk-ssh-ed25519@openssh.com ${other.toString("base64")}` }), /another key/);
  const blob = unarmor(armored);
  const { publicKey } = layout(blob);
  const forged = Buffer.from(blob);
  forged[publicKey.start + publicKey.len - 10] ^= 0x01;
  assert.throws(() => check({ armored: armor(forged) }), /another key/);
  // Even pinning the forged key, the signature does not hold for it.
  assert.throws(() => check({ armored: armor(forged), pinned: `sk-ssh-ed25519@openssh.com ${forged.subarray(publicKey.start, publicKey.start + publicKey.len).toString("base64")}` }), /does not verify/);
});

test("a truncated or padded signature fails", () => {
  const blob = unarmor(armored);
  for (const cut of [1, 4, 5, 64, blob.length - 20]) assert.throws(() => check({ armored: armor(blob.subarray(0, blob.length - cut)) }), /truncated|trailing|not/);
  assert.throws(() => check({ armored: armor(Buffer.concat([blob, Buffer.from([0])])) }), /trailing/);
  assert.throws(() => check({ armored: armored.replace("-----END SSH SIGNATURE-----", "") }), /armored/);
});

test("a cleared user-presence flag fails, and the flags and counter are covered by the signature", () => {
  const blob = unarmor(armored);
  const { flags, counter, sigBytes } = layout(blob);
  assert.equal(blob[flags]! & 0x01, 0x01);
  const noTouch = Buffer.from(blob);
  noTouch[flags] = blob[flags]! & ~0x01;
  assert.throws(() => check({ armored: armor(noTouch) }), /user-presence/);
  const otherFlags = Buffer.from(blob);
  otherFlags[flags] = blob[flags]! | 0x04;
  assert.throws(() => check({ armored: armor(otherFlags) }), /does not verify/);
  const otherCounter = Buffer.from(blob);
  otherCounter[counter + 3] ^= 0x01;
  assert.throws(() => check({ armored: armor(otherCounter) }), /does not verify/);
  const badSig = Buffer.from(blob);
  badSig[sigBytes + 5] ^= 0x01;
  assert.throws(() => check({ armored: armor(badSig) }), /does not verify/);
});

test("the version and hash algorithm are checked", () => {
  const blob = unarmor(armored);
  const v2 = Buffer.from(blob);
  v2.writeUInt32BE(2, 6);
  assert.throws(() => check({ armored: armor(v2) }), /version 2/);
  assert.throws(() => check({ armored: armor(Buffer.concat([Buffer.from("SSHSIH"), blob.subarray(6)])) }), /not an SSHSIG/);
  const sha384 = Buffer.from(blob);
  sha384.write("sha384", blob.indexOf("sha512"));
  assert.throws(() => check({ armored: armor(sha384) }), /unsupported hash sha384/);
});
