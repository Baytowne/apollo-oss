/** @jsxImportSource @oh-my-pi/pi-tui */
// Transcript blocks: one per session entry, drawn with omp's message looks (`omp.user` bubble, `omp.assistant`
// Markdown and thinking, `omp.notice.*`, `omp.custom` frames, `omp.divider`, `omp.error`, `omp.hint.retry`) and the
// tool block (./tools.tsx). Each block is one node under the shell's `omp.block` wrapper.
import { type Accessor, computed, type JSXNode, Show, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { MAGIC_KEYWORDS } from "./omp/modes/magic-keywords";
import { ImageNode } from "./omp/ui/transcript/messages/image";
import type { AttachmentInfo, Item, Thread, ToolCallItem } from "../protocol.ts";
import { type Entry, modelLabel, type Session } from "../session.ts";
import { keyLabel, type Keymap } from "../keys.ts";
import { now } from "./clock.ts";
import { ToolBlock } from "./tools.tsx";

const DECISION_TEXT: Record<string, string> = {
  allow_once: "Approved once",
  allow_session: "Approved for this chat",
  deny: "Denied",
};

export interface BlockContext {
  readonly session: Session;
  readonly keymap: Keymap;
}

/** The node for one entry. */
export function EntryBlock(props: { readonly entry: Entry; readonly ctx: BlockContext }): JSXNode {
  const { entry, ctx } = props;
  switch (entry.kind) {
    case "rule":
      return <rule role="omp.divider" label={[{ t: entry.text, s: "muted" }]} />;
    case "local":
      return <LocalBlock entry={entry} ctx={ctx} />;
    case "agent":
      return <AgentBlock thread={entry.thread} session={ctx.session} />;
    case "failure":
      return <FailureBlock message={entry.message} ctx={ctx} />;
    case "item":
      return <ItemBlock item={entry.item} ctx={ctx} />;
  }
}

function LocalBlock(props: { readonly entry: Extract<Entry, { kind: "local" }>; readonly ctx: BlockContext }): JSXNode {
  const { entry } = props;
  if (entry.level === "warning" || entry.level === "error") {
    return <row role={`omp.notice.${entry.level}`} tone={entry.level} term={{ line: { label: entry.level === "error" ? "Error" : "Warning", message: entry.text } }} />;
  }
  if (entry.markdown) return <md text={entry.text} />;
  return <text spans={[{ t: entry.text, s: entry.level === "muted" ? "muted" : "" }]} wrap="word" />;
}

/** A turn that failed: omp's error rows under the reply, then the retry key. */
function FailureBlock(props: { readonly message: string; readonly ctx: BlockContext }): JSXNode {
  const retry = props.ctx.keymap.keysFor("app.retry")[0] ?? "f5";
  return (
    <col>
      <col role="omp.assistant">
        <row role="omp.error" term={{ preview: props.message }}>
          <text role="omp.error.message" text={props.message} />
        </row>
      </col>
      <row role="omp.hint.retry" gap="sm" align="center" term={{ key: retry }}>
        <text spans={[{ t: keyLabel(retry), s: "dim" }, { t: " to retry", s: "muted" }]} />
      </row>
    </col>
  );
}

function AgentBlock(props: { readonly thread: Accessor<Thread>; readonly session: Session }): JSXNode {
  const s = props.session;
  const status = () => {
    const t = props.thread();
    if (t.agentPaused) return "parked" as const;
    if (t.status === "running" || t.status === "waiting_approval") return "running" as const;
    if (t.status === "error") return "failed" as const;
    return "done" as const;
  };
  return (
    <agent
      name={() => props.thread().title || "Agent"}
      agent={() => props.thread().role ?? "agent"}
      status={status}
      model={() => modelLabel(props.thread().model, s.models().find((m) => m.id === props.thread().model))}
      stats={() => {
        const t = props.thread();
        const started = Date.parse(t.createdAt);
        const ended = status() === "running" ? now() : Date.parse(t.updatedAt);
        return { requests: t.task_v1?.requestsUsed, age: ended - started };
      }}
      badges={() => (props.thread().status === "waiting_approval" ? [{ text: "needs approval", tone: "warning" as const }] : [])}
    />
  );
}

function ItemBlock(props: { readonly item: Signal<Item>; readonly ctx: BlockContext }): JSXNode {
  const s = props.ctx.session;
  const kind = props.item.peek().kind;
  const pick = <K extends Item["kind"]>(k: K) => computed(() => {
    const it = props.item();
    return (it.kind === k ? it : null) as Extract<Item, { kind: K }> | null;
  });
  switch (kind) {
    case "user_message": {
      const it = pick("user_message");
      return (
        <col>
          <card role="omp.user" term={() => ({ steered: !!it()?.steered })}>
            <md text={() => it()?.text ?? ""} term={{ keywords: MAGIC_KEYWORDS }} />
          </card>
          {() => (it()?.attachments ?? []).filter((a) => a.mimeType.startsWith("image/")).map((a) => <Picture attachment={a} session={s} />)}
        </col>
      );
    }
    case "assistant_message": {
      const it = pick("assistant_message");
      return (
        <col role="omp.assistant">
          <md text={() => it()?.text ?? ""} stream={() => !!it() && !it()!.complete} />
        </col>
      );
    }
    case "reasoning": {
      const it = pick("reasoning");
      const streaming = () => !!it() && !it()!.complete;
      return (
        <col role="omp.assistant" term={() => (!s.showThinking() && streaming() ? { thinkingDots: { tokens: Math.round((it()?.text.length ?? 0) / 4), rate: 0 } } : {})}>
          <section role="omp.thinking" term={() => ({ hidden: !s.showThinking() })}>
            <md text={() => it()?.text ?? ""} stream={streaming} />
          </section>
        </col>
      );
    }
    case "tool_call": {
      const expanded = signal(false);
      return <ToolBlock item={props.item as unknown as Accessor<ToolCallItem>} session={s} expanded={expanded} />;
    }
    case "approval_request": {
      const it = pick("approval_request");
      return (
        <text
          spans={(): TspSpan[] => {
            const a = it();
            if (!a) return [];
            if (a.decision) return [{ t: a.decision === "deny" ? "✗ " : "✓ ", s: a.decision === "deny" ? "error" : "success" }, { t: `${DECISION_TEXT[a.decision]}: `, s: "muted" }, { t: a.title }];
            const pending = s.view()?.pendingApprovals.some((p) => p.requestId === a.requestId);
            return pending ? [] : [{ t: "· approval expired: ", s: "muted" }, { t: a.title, s: "muted" }];
          }}
          wrap="word"
        />
      );
    }
    case "question_request": {
      const it = pick("question_request");
      return (
        <text
          spans={(): TspSpan[] => {
            const q = it();
            if (!q) return [];
            if (q.answer !== null) return [{ t: "? ", s: "accent" }, { t: q.question, s: "muted" }, { t: "  → ", s: "dim" }, { t: q.answer, s: "strong" }];
            const pending = s.view()?.pendingQuestions.some((p) => p.requestId === q.requestId);
            return pending ? [] : [{ t: "? ", s: "muted" }, { t: `${q.question} (not answered)`, s: "muted" }];
          }}
          wrap="word"
        />
      );
    }
    case "plan_proposal": {
      const it = pick("plan_proposal");
      return (
        <card role="omp.custom" term={() => ({ tag: `Plan${it()?.title ? ` · ${it()!.title}` : ""}${it()?.decision ? ` · ${it()!.decision!.replace("_", " ")}` : ""}`, border: it()?.decision === "approved" ? "success" : "border", icon: "plan" })}>
          <md text={() => it()?.text ?? ""} />
        </card>
      );
    }
    case "notice": {
      const it = pick("notice");
      return (
        <Show when={() => it()} fallback={null}>
          {() => {
            const n = it()!;
            if (n.advisor) return <card role="omp.custom" term={{ tag: `Advisor${n.advisor.severity ? ` · ${n.advisor.severity}` : ""}`, border: "borderMuted", icon: "advisor" }}><md text={n.text} /></card>;
            if (n.level === "error" || n.level === "warning") return <row role={`omp.notice.${n.level}`} tone={n.level} term={{ line: { label: n.level === "error" ? "Error" : "Warning", message: n.text } }} />;
            return <text spans={[{ t: n.text, s: "muted" }]} wrap="word" />;
          }}
        </Show>
      );
    }
    default:
      return null;
  }
}

/** A picture the core stores (an attachment), fetched once by id and drawn inline where the terminal can. */
function Picture(props: { readonly attachment: AttachmentInfo; readonly session: Session }): JSXNode {
  const data = props.session.attachmentData(props.attachment.id);
  return () => {
    const d = data();
    if (d === undefined) return <text spans={[{ t: `[${props.attachment.name} · loading]`, s: "dim" }]} wrap="none" />;
    if (d === null) return <text spans={[{ t: `[${props.attachment.name}]`, s: "muted" }]} wrap="none" />;
    return <ImageNode image={{ data: d.dataBase64, mimeType: d.mimeType }} alt={props.attachment.name} />;
  };
}
