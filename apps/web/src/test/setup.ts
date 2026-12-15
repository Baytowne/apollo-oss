// jsdom 26 has <dialog> but neither showModal() nor close(). Tests get the open state only: the top layer, the inert
// page behind, Escape and focus going back to the opener belong to the browser and are checked in a real one.
if (typeof HTMLDialogElement !== "undefined") {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
}

// Node's native localStorage can shadow jsdom without --localstorage-file.
// Tests need origin-local storage, never the developer's on-disk storage.
if (typeof window !== "undefined" && !globalThis.localStorage) {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(String(key)) ?? null,
    setItem: (key: string, value: string) => { values.set(String(key), String(value)); },
    removeItem: (key: string) => { values.delete(String(key)); },
    clear: () => values.clear(),
  } });
}
