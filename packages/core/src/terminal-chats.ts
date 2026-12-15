// Terminal chats: a chat made in the terminal client stays in the terminal until its owner sends it to the app
// (`/send` there, `thread/update { terminal_v1: false }`). The core withholds it from every other client, so the
// desktop, web and iPhone apps need no change: they neither list it nor receive its events.
import type { Thread, ThreadId } from "@apollo/protocol";

type Lookup = (id: ThreadId) => Thread | null | undefined;

/** Is this chat, or a chat it descends from (a fork's source, an agent's parent), a terminal chat not yet sent? */
export function terminalOnly(get: Lookup, id: ThreadId | null | undefined): boolean {
  for (let t = id ? get(id) : null, hops = 0; t && hops < 64; t = t.parentThreadId ? get(t.parentThreadId) : null, hops++) if (t.terminal_v1) return true;
  return false;
}

/**
 * The same answer, remembered per chat: the event fan-out asks once per event and socket, and a lookup reads and
 * parses the thread. A chat's answer changes only when it is sent over; `clear` then.
 */
export class TerminalChats {
  private readonly known = new Map<ThreadId, boolean>();
  constructor(private readonly get: Lookup) {}

  hides(id: ThreadId | null | undefined): boolean {
    if (!id) return false;
    let hidden = this.known.get(id);
    if (hidden === undefined) this.known.set(id, (hidden = terminalOnly(this.get, id)));
    return hidden;
  }

  clear(): void {
    this.known.clear();
  }
}
