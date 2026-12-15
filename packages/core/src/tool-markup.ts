// Some models (DeepSeek's DSML above all) sometimes write a tool call as plain text instead of making it, so nothing
// runs and the reply reads as finished. Once that text is in the history the model copies it on later turns. The core
// cuts it from what is shown and replayed, and asks the model to make the call properly.

/** A line that opens or closes a model's native tool-call syntax: DeepSeek DSML and tool tokens, Kimi, Hermes/Qwen, XML calls. */
const MARKUP_LINE = /^\s*<\/?\s*(?:[｜|]\s*DSML\s*[｜|]|[｜|]\s*tool[▁_ ]|\|tool_call|tool_call\b|function_calls\b|invoke\s+name=|invoke>|parameter\s+name=|parameter>)/i;

/**
 * Cuts leaked tool-call markup from the end of a reply: when its last line is markup outside a code block, everything
 * from the first such markup line (a call's parameter text between the tags goes too). Markup quoted in code or inline
 * backticks, or mentioned with prose after it, is left alone.
 */
export function stripLeakedToolMarkup(text: string): { text: string; leaked: boolean } {
  const lines = text.split("\n");
  let fenced = false;
  let first = -1;
  let endsOnMarkup = false;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      endsOnMarkup = false;
      continue;
    }
    endsOnMarkup = !fenced && MARKUP_LINE.test(line);
    if (endsOnMarkup && first < 0) first = i;
  }
  if (!endsOnMarkup) return { text, leaked: false };
  return { text: lines.slice(0, first).join("\n").trimEnd(), leaked: true };
}

/** Told to the model after a reply that ended in leaked markup. It names no syntax, so it can't teach the model to write it. */
export const LEAKED_TOOL_MARKUP_NOTE =
  "Your previous reply ended with a tool call written out as plain text, so no tool ran and nothing changed. Make the call with the tool-calling interface, as a real function call, never as text in your reply. Then continue the work.";
