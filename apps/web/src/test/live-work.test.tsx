// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApolloEvent, Item, Thread, ToolCallItem, Turn } from "@apollo/protocol";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import { AppContext } from "../context";
import { RunPanels } from "../views/RunPanels";
import { Composer } from "../views/Composer";
import { FAILED_VISIBLE_MS, liveWorkRows, nestedWorkRows, workDescendants, workSummary } from "../views/liveWork";
import { instant as at, presentationParent as parent, presentationChild as child, presentationTask as task, presentationTurn as turn, presentationSnapshot as snap, presentationRequest as request } from "./fixtures/presentation";

Reflect.set(globalThis,"IS_REACT_ACT_ENVIRONMENT",true);
let root: Root|null=null;
afterEach(()=>{act(()=>root?.unmount());root=null;document.body.innerHTML="";localStorage.clear();});
const owner: Item={id:"owner",threadId:"parent",turnId:"parent-turn",kind:"user_message",createdAt:at(0),text:"Implement progress"};
const launch=(id="a",extra:Partial<ToolCallItem>={})=>task(id,{status:"completed",input:{title:id,task:"Inspect the source",detached:true},output:`Detached agent thread ${id} is running (job j-${id}).`,...extra});
const tool=(id="a",extra:Partial<ToolCallItem>={})=>task(`tool-${id}`,{name:"read_file",title:"Read apps/web/src/views/RunPanels.tsx",threadId:id,turnId:`${id}-turn`,status:"in_progress",createdAt:at(10),startedAt:at(10),endedAt:null,output:null,...extra});
const todo=(id="a",done=1,total=3,extra:Partial<ToolCallItem>={})=>tool(id,{id:`todo-${id}`,name:"todo",title:"Update checklist",status:"completed",endedAt:at(8),output:`Todos (${done}/${total} done):\n`+Array.from({length:total},(_,i)=>`${i+1}. [${i<done?"x":i===done?"~":" "}] ${["Inspect source","Wire persistent strip","Run regression checks","Verify reconnect"][i]}`).join("\n"),...extra});
function setup() {
 const store=new Store();store.patch({connState:"open"});
 const t=child("a",{title:"Subagent: Progress overview",status:"running",projectRoot:"D:/Projects/Apollo",projectLabel:"Apollo",connectionId:"pc",updatedAt:at(10)});
 const p={...parent,todos:[{id:"old",text:"Old completed owner checklist",status:"done" as const}]};
 store.applySnapshot(snap(p,[owner,launch()],[turn("parent",{id:"parent-turn"})]));
 store.applySnapshot(snap(t,[todo(),tool()],[turn("a",{status:"running",endedAt:null})]));
 return {store,t,p};
}
async function mount(store:Store,p=parent,chat=false,composer=false,expanded=true) {
 const opened:string[]=[];
 const call=vi.fn(async(method:string,params:any)=>method==="subagents/list"?{threads:Object.values(store.getState().threads).map(v=>v.thread).filter(t=>t.parentThreadId===p.id)}:method==="thread/get"?{...store.getState().threads[params.threadId],seq:100}:method==="thread/workspace"?{repositoryRoot:"D:/Projects/Apollo",worktreePath:"D:/Projects/Apollo/.worktrees/current-task",branch:"progress",staged:0,unstaged:1,untracked:0,pr:null}:{});
 const el=document.createElement("div");document.body.append(el);root=createRoot(el);
 await act(async()=>root!.render(<AppContext value={{store,call:call as Call,openSettings:()=>{},openThread:id=>opened.push(id)}}>{composer?<Composer thread={p} chat={chat}/>:<RunPanels thread={p}/>}</AppContext>));
 if(expanded && el.querySelector(".live-work-toggle")) await act(async()=>el.querySelector<HTMLElement>(".live-work-toggle")!.click());
 let seq=100;
 const emit=async(event:ApolloEvent)=>act(async()=>{store.apply({seq:++seq,threadId:null,at:at(seq),event});});
 return {el,opened,call,emit,click:async(selector:string)=>act(async()=>el.querySelector<HTMLElement>(selector)!.click())};
}

describe("persistent current work",()=>{
 // Owner decision, 11 Dec 2026: the strip above the composer lists only background commands. Agents at work show in the
 // chat's agents card, the live status line and the activity panel's Nested sessions; each opens the agent's session,
 // whose header has its live step and checklist.
 it("lists no agents above the composer, and the idle parent's composer stays editable, Chat mode included",async()=>{
  const {store,p}=setup();
  const ui=await mount(store,p,true,true);
  expect(ui.el.querySelector(".live-work-strip")).toBeNull();
  expect(ui.el.querySelector(".live-work-toggle")).toBeNull();
  expect(ui.el.textContent).not.toContain("Progress overview");
  expect(ui.el.querySelector("textarea")?.disabled).toBe(false);
  expect(ui.el.querySelector(".subagent-panel")).toBeNull();
  const plain=await (async()=>{act(()=>root!.unmount());root=null;return mount(store,p);})();
  expect(plain.el.querySelector(".live-work-strip")).toBeNull();
 });
 it("keeps an agent's live step and checklist one click away: its session's header",async()=>{
  const {store,t}=setup();
  const {AgentHeader}=await import("../views/AgentView");
  const el=document.createElement("div");document.body.append(el);root=createRoot(el);
  await act(async()=>root!.render(<AppContext value={{store,call:(async()=>({})) as unknown as Call,openSettings:()=>{},openThread:()=>{}}}><AgentHeader view={store.getState().threads[t.id]!}/></AppContext>));
  expect(el.querySelector(".agent-step")?.textContent).toBe("Wire persistent strip");
  expect(el.querySelector("progress")?.value).toBe(1);
 });
 it("tracks descendants at every depth, excludes forks and guards cycles",()=>{
  const {store}=setup();const views=store.getState().threads;
  store.setThreads([...Object.values(views).map(v=>v.thread),child("nested",{parentThreadId:"a",status:"running"}),child("fork",{lineageKind:"fork",status:"running"})]);
  expect(workDescendants(store.getState().threads,"parent").map(v=>v.thread.id).sort()).toEqual(["a","nested"]);
  expect(liveWorkRows(store.getState().threads,"parent").map(r=>r.thread.id).sort()).toEqual(["a","nested"]);
  const cycle=new Store();cycle.setThreads([child("a",{parentThreadId:"b",status:"running"}),child("b",{parentThreadId:"a",status:"running"})]);
  expect(workDescendants(cycle.getState().threads,"a")).toHaveLength(1);
 });
 it("uses active and latest recorded tool activity when there is no checklist",()=>{
  const {store,t}=setup();store.applySnapshot(snap(t,[tool()],[turn("a",{status:"running",endedAt:null})]));
  expect(liveWorkRows(store.getState().threads,"parent")[0]?.step).toBe("Read apps/web/src/views/RunPanels.tsx");
  store.applySnapshot(snap(t,[tool("a",{status:"completed",endedAt:at(11)})],[turn("a",{status:"running",endedAt:null})]));
  expect(liveWorkRows(store.getState().threads,"parent")[0]?.step).toBe("Last tool: Read apps/web/src/views/RunPanels.tsx");
 });
 it("clears the strip on completion even if the checklist is unfinished",async()=>{
  const {store,p,t}=setup();const ui=await mount(store,p);
  await ui.emit({type:"turn/ended",turn:turn("a",{status:"completed",endedAt:at(70)})});
  await ui.emit({type:"thread/updated",thread:{...t,status:"idle",updatedAt:at(70)}});
  expect(ui.el.querySelector(".live-work-strip")).toBeNull();
  expect(ui.el.querySelector(".subagent-history-toggle")).toBeNull();
  expect(ui.el.querySelector(".todo-panel")).toBeNull();
 });
 it("keeps input, pause and provider failures obvious without calling them healthy work",()=>{
  const {store,t}=setup();
  for(const state of ["waiting_approval","running"] as const){
   store.applySnapshot(snap({...t,status:state,agentPaused:state==="running"},[todo()],[turn("a",{status:"running",endedAt:null})]));
   const rows=liveWorkRows(store.getState().threads,"parent");
   expect(rows[0]?.status).toBe(state==="waiting_approval"?"waiting":"paused");
   expect(workSummary(rows)).toBe(state==="waiting_approval"?"1 needs input":"1 paused");
  }
  store.applySnapshot(snap(t,[{...request("a"),error:"429 rate limited"}],[turn("a",{status:"running",endedAt:null})]));
  expect(liveWorkRows(store.getState().threads,"parent")[0]).toMatchObject({status:"blocked",step:"429 rate limited"});
 });
 it("keeps a late failure of an older task visible after a newer dispatch",()=>{
  const {store,t}=setup();store.applySnapshot(snap(parent,[owner,launch(),launch("b",{createdAt:at(40),startedAt:at(40)})]));
  const recent=new Date(Date.now()-60_000).toISOString();
  store.applySnapshot(snap(t,[],[turn("a",{status:"error",endedAt:recent,error:"Late failure"})]));
  expect(liveWorkRows(store.getState().threads,"parent").some(r=>r.thread.id==="a"&&r.status==="failed")).toBe(true);
 });
 it("does not nest a failed subagent under its chat in the rail, however recent the failure",()=>{
  const {store,t}=setup();
  const recent=new Date(Date.now()-60_000).toISOString();
  store.applySnapshot(snap(t,[],[turn("a",{status:"error",endedAt:recent,error:"Fable unavailable"})]));
  // The strip may still name the failure for the dispatch it belongs to…
  expect(liveWorkRows(store.getState().threads,"parent").some(r=>r.thread.id==="a"&&r.status==="failed")).toBe(true);
  // …but the rail only nests work in flight, so the ended agent leaves no row behind under the chat.
  expect(nestedWorkRows(store.getState().threads,"parent")).toEqual([]);
 });
 it("drops a failed subagent once the failure is old, so it stops sitting under the chat",()=>{
  const {store,t}=setup();
  const longAgo=new Date(Date.now()-FAILED_VISIBLE_MS-60_000).toISOString();
  store.applySnapshot(snap(t,[],[turn("a",{status:"error",endedAt:longAgo,error:"Fable unavailable"})]));
  expect(liveWorkRows(store.getState().threads,"parent").some(r=>r.thread.id==="a")).toBe(false);
 });
});
