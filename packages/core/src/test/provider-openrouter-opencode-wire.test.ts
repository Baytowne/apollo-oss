import assert from "node:assert/strict";
import {test} from "node:test";
import {postEvents, OpenCodeError} from "../providers/openrouter/opencode-wire.js";

const KEY = "fixture-key-private";
const fetchOf = (response: Response) => (async()=>response) as typeof fetch;
async function collect(it:AsyncIterable<unknown>) { const result=[]; for await(const v of it) result.push(v);return result; }
test("SSE handles split UTF-8, multiline data, CRLF, comments and final unterminated frames",async()=>{
 const bytes = new TextEncoder().encode(': ping\r\ndata: {"text":\r\ndata: "café"}\r\n\r\ndata: {"last":true}');
 const body = new ReadableStream<Uint8Array>({start(c){for(const b of bytes)c.enqueue(Uint8Array.of(b));c.close();}});
 assert.deepEqual(await collect(postEvents("https://fixture.test/responses",KEY,{},undefined,fetchOf(new Response(body,{headers:{"content-type":"text/event-stream"}})))),[{text:"café"},{last:true}]);
});
test("errors are bounded, key-free and preserve 403 as permission rather than an invalid credential",async()=>{
 for(const status of [401,403,429,503]){
  await assert.rejects(collect(postEvents("https://fixture.test",KEY,{},undefined,fetchOf(Response.json({error:{message:KEY+" restricted model"}},{status})))),(e:unknown)=>{
   assert.ok(e instanceof OpenCodeError);assert.equal(e.status,status);assert.equal(e.retryable,status===429||status>=500);assert.ok(!e.message.includes(KEY));return true;
  });
 }
 await assert.rejects(collect(postEvents("https://fixture.test",KEY,{},undefined,fetchOf(new Response("{}",{headers:{"content-type":"application/json"}})))),/non-streaming/);
 await assert.rejects(collect(postEvents("https://fixture.test",KEY,{},undefined,fetchOf(new Response('data: broken\n\n',{headers:{"content-type":"text/event-stream"}})))),/malformed/);
});
test("oversized frames fail and aborted requests never reach fetch",async()=>{
 await assert.rejects(collect(postEvents("https://fixture.test",KEY,{},undefined,fetchOf(new Response('data: '+ 'x'.repeat(1024*1024+1)+'\n\n',{headers:{"content-type":"text/event-stream"}})))),/exceeds 1 MiB/);
 const ctrl=new AbortController();ctrl.abort();let called=false;
 await assert.rejects(collect(postEvents("https://fixture.test",KEY,{},ctrl.signal,(async()=>{called=true;throw new Error();}) as typeof fetch)),/aborted/);
 assert.equal(called,false);
});
