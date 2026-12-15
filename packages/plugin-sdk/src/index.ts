export * from "./types.js";
export { definePlugin } from "./plugin.js";
export { toolConnection } from "./connection-identity.js";
export { spawnPlugin, loadManifest } from "./host.js";
export { credentialPaths, locate, PathGuard, ProtectedPathError } from "./path-guard.js";
export { changedSections, continuityFields, historyReason, sectionDigests, shortDigest, type ContinuityReason, type HistoryDigest, type HistoryMark } from "./continuity.js";
export { APOLLO_USER_AGENT, APOLLO_VERSION, withUserAgent } from "./http.js";
export { checkImage, imageName, MAX_IMAGE_BYTES, sniffImage, type CheckedImage } from "./image.js";
export { checkExpectation, isStaleWrite, sha256Hex, STALE_WRITE_PREFIX, staleWriteError } from "./write.js";
export { allocate, boundOutput, excerpt, StreamWindow, utf8End, utf8Start, type BoundedOutput } from "./output.js";
export {
  COMMAND_JOB_OP_TIMEOUT_MS,
  commandJobDriver,
  commandTargetFor,
  decodeCursor,
  encodeCursor,
  parseSnapshot,
  posixWrapper,
  windowsWrapper,
  winArg,
  WINDOWS_OP_MAX_CHARS,
  type CommandJobCancelResult,
  type CommandJobDriver,
  type CommandJobRange,
  type CommandJobSnapshot,
  type WindowsDriverOptions,
} from "./command-jobs.js";
