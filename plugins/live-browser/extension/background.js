// Apollo Browser: the bridge between Apollo's live-browser helper on this computer and the owner's own tabs.
// It connects out to ws://127.0.0.1:47318 (the helper checks this extension's id from the Origin header), then runs
// what the helper asks: list, open, focus and close tabs, and DevTools commands in a tab through chrome.debugger.
// No remote-debugging switch is needed. It never connects anywhere else.
const URL = "ws://127.0.0.1:47318/extension";
let ws = null;
let retry = null;

function connect() {
  if (ws && ws.readyState <= 1) return;
  clearTimeout(retry);
  try {
    ws = new WebSocket(URL);
  } catch {
    ws = null;
    return;
  }
  ws.onopen = async () => {
    // A stable id per browser profile, so Apollo keeps each profile's link apart and can name the profile.
    let instance = null;
    try {
      instance = (await chrome.storage.local.get("instance")).instance || null;
      if (!instance) {
        instance = crypto.randomUUID();
        await chrome.storage.local.set({ instance });
      }
    } catch { /* an older Brave without storage: Apollo numbers the profile instead */ }
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ hello: true, brave: !!navigator.brave, ua: navigator.userAgent, instance }));
  };
  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (typeof m.id !== "number") return;
    let reply;
    try { reply = { id: m.id, result: (await handle(m)) ?? null }; }
    catch (e) { reply = { id: m.id, error: String((e && e.message) || e) }; }
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(reply));
  };
  ws.onclose = () => {
    ws = null;
    // While the worker is awake, try again soon; the alarm covers the rest.
    retry = setTimeout(connect, 3000);
  };
  ws.onerror = () => {};
}

const attached = new Set();
async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    if (!/already attached/i.test(String((e && e.message) || e))) throw e;
  }
  attached.add(tabId);
}

async function handle(m) {
  switch (m.op) {
    case "tabs":
      return (await chrome.tabs.query({})).map((t) => ({ id: t.id, title: t.title || "", url: t.url || t.pendingUrl || "", active: t.active }));
    case "create": {
      const t = await chrome.tabs.create({ url: m.url, active: !!m.active });
      return { id: t.id };
    }
    case "close":
      await chrome.tabs.remove(m.tabId);
      attached.delete(m.tabId);
      return {};
    case "activate": {
      const t = await chrome.tabs.update(m.tabId, { active: true });
      if (t && t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
      return {};
    }
    case "attach":
      await attach(m.tabId);
      return {};
    case "cdp":
      await attach(m.tabId);
      return await chrome.debugger.sendCommand({ tabId: m.tabId }, m.method, m.params || {});
    default:
      throw new Error(`unknown op ${m.op}`);
  }
}

chrome.debugger.onDetach.addListener((source) => {
  attached.delete(source.tabId);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ event: "detached", tabId: source.tabId }));
});
chrome.tabs.onRemoved.addListener((tabId) => attached.delete(tabId));

// An open, active socket keeps the worker alive; the ping keeps it active, and the alarm reconnects after a sleep.
setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"ping":1}'); }, 20000);
chrome.alarms.create("apollo-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
