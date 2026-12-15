// Never answers `init`: the listener keeps the IPC channel (and the process) alive.
process.on("message", () => {});
