import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "@apollo/protocol";
import { toProviderMessages } from "../agent.js";
import { stripLeakedToolMarkup } from "../tool-markup.js";

// Verbatim replies from the Frum Bot Overhaul chat (DeepSeek V4.1 Flash), 2026-11-10.
const CLOSING = "`parseActionFn` isn't a parameter and `refreshSelfParts` may not exist. Adding the parameter and checking:\n\n</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>";
const OPENING = "Finishing it — adding the missing parameter and wiring, then testing.\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name=\"bash\">\n";

test("the leaked DSML from the Frum chat is cut, and the prose before it kept", () => {
  assert.deepEqual(stripLeakedToolMarkup(CLOSING), { leaked: true, text: "`parseActionFn` isn't a parameter and `refreshSelfParts` may not exist. Adding the parameter and checking:" });
  assert.deepEqual(stripLeakedToolMarkup(OPENING), { leaked: true, text: "Finishing it — adding the missing parameter and wiring, then testing." });
});

test("a whole written-out call goes, parameter text included, in the other common syntaxes too", () => {
  const full = 'Running it:\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">cd /x\nls</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';
  assert.deepEqual(stripLeakedToolMarkup(full), { leaked: true, text: "Running it:" });
  for (const leak of ['<tool_call>\n{"name":"bash","arguments":{}}\n</tool_call>', "<|tool_calls_section_begin|><|tool_call_begin|>x<|tool_call_end|>", '<function_calls>\n<invoke name="bash">\n</invoke>\n</function_calls>', "<｜tool▁calls▁begin｜>x<｜tool▁calls▁end｜>"])
    assert.deepEqual(stripLeakedToolMarkup(`Doing it.\n${leak}`), { leaked: true, text: "Doing it." }, leak);
});

test("markup quoted in code or mentioned with prose after it is left alone", () => {
  for (const ok of [
    "Plain answer.",
    "It wrote `</｜DSML｜ invoke>` as text.",
    "Here is the leak:\n```\n</｜DSML｜ invoke>\n```",
    "The model printed\n</｜DSML｜ invoke>\nin its reply, which is what this fix handles.",
  ]) assert.deepEqual(stripLeakedToolMarkup(ok), { leaked: false, text: ok }, ok);
});

test("leaked markup never goes back to the model in the history", () => {
  const at = new Date().toISOString();
  const items: Item[] = [
    { id: "u", threadId: "t", turnId: "x", createdAt: at, kind: "user_message", text: "go" },
    { id: "a", threadId: "t", turnId: "x", createdAt: at, kind: "assistant_message", text: CLOSING, complete: true } as Item,
  ];
  const sent = toProviderMessages(items).find((m) => m.role === "assistant")!;
  assert.ok(!String(sent.content).includes("DSML"));
  assert.match(String(sent.content), /Adding the parameter and checking:$/);
});
