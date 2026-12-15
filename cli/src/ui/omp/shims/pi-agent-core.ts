// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's @oh-my-pi/pi-agent-core types.
// The vendored looks only pass these through; Apollo never builds omp agent messages.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AgentMessage = any;
export type ThinkingLevel = string;
export type ToolTier = string;
