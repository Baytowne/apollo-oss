/**
 * The TOML that models.dev's catalog files use: tables, arrays of tables, dotted and quoted keys, strings (basic,
 * literal, multi-line), integers with underscores, floats, booleans, bare dates (kept as strings), arrays and inline
 * tables. Enough to read a local models.dev checkout without a dependency; it throws on anything else.
 */
type Value = string | number | boolean | Value[] | { [k: string]: Value };
type Table = { [k: string]: Value };

export function parseToml(src: string): Table {
  const root: Table = {};
  let current: Table = root;
  let i = 0;
  const err = (msg: string): never => { throw new Error(`TOML ${msg} at ${src.slice(0, i).split("\n").length}`); };
  const ws = () => { while (i < src.length && (src[i] === " " || src[i] === "\t")) i++; };
  const wsnl = () => {
    for (;;) {
      ws();
      if (src[i] === "#") while (i < src.length && src[i] !== "\n") i++;
      if (src[i] === "\n" || src[i] === "\r") { i++; continue; }
      break;
    }
  };
  const basic = (): string => {
    if (src.startsWith('"""', i)) {
      i += 3;
      if (src[i] === "\n") i++;
      const end = src.indexOf('"""', i);
      if (end < 0) err("unterminated string");
      const s = src.slice(i, end).replace(/\\\r?\n\s*/g, "");
      i = end + 3;
      return unescape(s);
    }
    i++;
    let s = "";
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") { s += src.slice(i, i + 2); i += 2; } else s += src[i++];
      if (src[i - 1] === "\n") err("newline in string");
    }
    i++;
    return unescape(s);
  };
  const literal = (): string => {
    if (src.startsWith("'''", i)) {
      i += 3;
      if (src[i] === "\n") i++;
      const end = src.indexOf("'''", i);
      if (end < 0) err("unterminated string");
      const s = src.slice(i, end);
      i = end + 3;
      return s;
    }
    const end = src.indexOf("'", i + 1);
    const s = src.slice(i + 1, end);
    i = end + 1;
    return s;
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      ws();
      if (src[i] === '"') parts.push(basic());
      else if (src[i] === "'") parts.push(literal());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 200));
        if (!m) err("bad key");
        parts.push(m![0]);
        i += m![0].length;
      }
      ws();
      if (src[i] !== ".") return parts;
      i++;
    }
  };
  const value = (): Value => {
    ws();
    const c = src[i];
    if (c === '"') return basic();
    if (c === "'") return literal();
    if (c === "[") {
      i++;
      const arr: Value[] = [];
      for (;;) {
        wsnl();
        if (src[i] === "]") { i++; return arr; }
        arr.push(value());
        wsnl();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === "]") { i++; return arr; }
        err("bad array");
      }
    }
    if (c === "{") {
      i++;
      const t: Table = {};
      ws();
      if (src[i] === "}") { i++; return t; }
      for (;;) {
        const k = key();
        if (src[i] !== "=") err("expected =");
        i++;
        set(t, k, value());
        ws();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === "}") { i++; return t; }
        err("bad inline table");
      }
    }
    const m = /^[^\s,\]}#]+/.exec(src.slice(i, i + 100));
    if (!m) err("bad value");
    const raw = m![0];
    i += raw.length;
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^\d{4}-\d{2}(-\d{2})?([T ][\d:.]+(Z|[+-][\d:]+)?)?$/.test(raw)) return raw;
    const n = Number(raw.replace(/_/g, ""));
    if (raw === "inf" || raw === "+inf") return Infinity;
    if (!Number.isFinite(n) && raw !== "nan") err(`bad value ${raw}`);
    return n;
  };
  const set = (t: Table, path: string[], v: Value) => {
    let at = t;
    for (const p of path.slice(0, -1)) {
      if (!Object.hasOwn(at, p)) at[p] = {};
      const next = at[p];
      if (!next || typeof next !== "object" || Array.isArray(next)) err("key redefined");
      at = next as Table;
    }
    at[path.at(-1)!] = v;
  };
  const table = (path: string[], array: boolean): Table => {
    let at = root;
    path.forEach((p, n) => {
      const last = n === path.length - 1;
      if (last && array) {
        if (!Object.hasOwn(at, p)) at[p] = [];
        const list = at[p];
        if (!Array.isArray(list)) err("not an array of tables");
        const t: Table = {};
        (list as Value[]).push(t);
        at = t;
        return;
      }
      if (!Object.hasOwn(at, p)) at[p] = {};
      let next = at[p]!;
      if (Array.isArray(next)) next = next.at(-1)!;
      if (typeof next !== "object") err("key redefined");
      at = next as Table;
    });
    return at;
  };
  for (;;) {
    wsnl();
    if (i >= src.length) return root;
    if (src[i] === "[") {
      const array = src[i + 1] === "[";
      i += array ? 2 : 1;
      const path = key();
      if (src[i] !== "]" || (array && src[i + 1] !== "]")) err("bad table header");
      i += array ? 2 : 1;
      current = table(path, array);
      continue;
    }
    const k = key();
    if (src[i] !== "=") err("expected =");
    i++;
    set(current, k, value());
    ws();
    if (src[i] === "#") while (i < src.length && src[i] !== "\n") i++;
    if (i < src.length && src[i] !== "\n" && src[i] !== "\r") err("trailing content");
  }
}

function unescape(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e: string) =>
    e.length > 1 ? String.fromCodePoint(Number.parseInt(e.slice(1), 16)) : ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\" } as Record<string, string>)[e] ?? e);
}
