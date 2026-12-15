// Isolated real Composer + progress UI over synthetic durable records. No live core connection.
import { createRoot } from "react-dom/client";
import { Store } from "../client/store";
import { AppContext } from "../context";
import type { Call } from "../client/rpc";
import { Composer } from "../views/Composer";
import { AgentGroup } from "../views/TaskCard";
import type { ApolloEvent, Item, Thread, ThreadSnapshot, ToolCallItem } from "@apollo/protocol";
import { presentationParent as base, presentationChild as child, presentationTask as task, presentationTurn as turn, presentationRequest as request } from "./fixtures/presentation";
import "../styles.css";
const ago=(s:number)=>new Date(Date.now()-s*1000).toISOString();
const params=new URLSearchParams(location.search);
const three=params.has("three");
const multi=params.has("multi") || three;
const store=new Store();
const parent:Thread={...base,title:"Review progress",model:"fixture/next",createdAt:ago(500),updatedAt:ago(180),todos:Array.from({length:8},(_,i)=>({id:String(i),text:"Old completed parent step",status:"done"}))};
const own:Item={kind:"user_message",id:"owner",threadId:parent.id,turnId:"owner-turn",createdAt:ago(180),text:"Implement the approved progress overview"};
const calls:ToolCallItem[]=[];
const snapshots:Record<string,ThreadSnapshot>={};
const configs=[{id:"a",title:"Persistent progress overview",status:"running",done:2,total:5},...(multi?[{id:"b",title:"Verify reconnect",status:"paused",done:1,total:4},{id:"c",title:"Review the source changes",status:"waiting_approval",done:0,total:0},{id:"d",title:"Native compilation",status:"error",done:1,total:3}]:[])];
if(three) { configs.splice(3); configs.forEach(c=>c.status="running"); }
configs.forEach((c,index)=>{
 const t=child(c.id,{parentThreadId:three && index>0?configs[index-1]!.id:parent.id,title:c.title,model:"fixture/next",status:c.status==="error"?"idle":c.status==="waiting_approval"?"waiting_approval":"running",agentPaused:c.status==="paused",connectionId:"pc",projectLabel:"Apollo",projectRoot:"D:/Projects/Apollo",createdAt:ago(170),updatedAt:ago(5)});
 const tr=turn(c.id,{status:c.status==="error"?"error":"running",startedAt:ago(168),endedAt:c.status==="error"?ago(4):null,error:c.status==="error"?"Compiler reported an error":null});
 const launch=task(c.id,{createdAt:ago(171),startedAt:ago(170),endedAt:ago(169),input:{title:c.title,task:`Complete ${c.title.toLowerCase()}`,detached:true},output:`Detached agent thread ${c.id} is running (job job-${c.id}).`});calls.push(launch);
 const items:Item[]=[{...request(c.id),model:"fixture/actual",createdAt:ago(60),startedAt:ago(60),endedAt:ago(40)}];
 if(c.total)items.push(task("todo-"+c.id,{name:"todo",title:"Update saved checklist",threadId:c.id,turnId:tr.id,createdAt:ago(30),startedAt:ago(30),endedAt:ago(29),output:`Todos (${c.done}/${c.total} done):\n`+Array.from({length:c.total},(_,i)=>`${i+1}. [${i<c.done?"x":i===c.done?"~":" "}] ${["Inspect current UI","Add the persistent strip","Run regression checks","Verify compact layouts","Prepare the focused patch"][i]}`).join("\n")}));
 if(c.status==="running")items.push(task("tool-"+c.id,{name:"bash",title:"Run the web regression suite",threadId:c.id,turnId:tr.id,status:"in_progress",createdAt:ago(5),startedAt:ago(5),endedAt:null,input:{command:"npm test -w apps/web",cwd:"D:/Projects/Apollo"},output:null,content:[{type:"terminal",command:"npm test -w apps/web",output:"451 tests passed",exitCode:null}]}));
 snapshots[t.id]={thread:t,turns:[tr],items,pendingApprovals:[],pendingQuestions:[],seq:100};store.applySnapshot(snapshots[t.id]!);
});
for(let i=0;i<2;i++){
 const t=child("old-"+i,{status:"idle",title:"Earlier task "+(i+1),createdAt:ago(86400),updatedAt:ago(86300)});
 const snapshot={thread:t,turns:[turn(t.id,{status:"error" as const,startedAt:ago(86400),endedAt:ago(86300),error:"Earlier failure"})],items:[],pendingApprovals:[],pendingQuestions:[],seq:100};snapshots[t.id]=snapshot;store.applySnapshot(snapshot);
}
snapshots[parent.id]={thread:parent,items:[own,...calls],turns:[turn(parent.id,{id:"owner-turn",startedAt:ago(180),endedAt:ago(160)})],pendingApprovals:[],pendingQuestions:[],seq:100};store.applySnapshot(snapshots[parent.id]!);
store.patch({connState:"open",modelsLoaded:true,models:[{id:"fixture/next",displayName:"Review model",provider:"fixture",contextWindow:200000},{id:"fixture/actual",displayName:"Recorded review model",provider:"fixture",contextWindow:200000}],connections:[{id:"local",name:"Mac core",kind:"local",settings:{},health:"ok",lastCheckedAt:null,lastError:null},{id:"pc",name:"Windows PC",kind:"ssh",settings:{},health:"ok",lastCheckedAt:null,lastError:null}]});
let seq=100;
const emit=(event:ApolloEvent)=>store.apply({seq:++seq,threadId:null,at:new Date().toISOString(),event});
Object.assign(window,{liveFixture:{
 add:()=>{const t=child("new-task",{title:"New live task",status:"running",parentThreadId:"c",updatedAt:new Date().toISOString()});snapshots[t.id]={thread:t,turns:[],items:[],pendingApprovals:[],pendingQuestions:[],seq};emit({type:"thread/updated",thread:t});},
 nextOwner:()=>emit({type:"item/started",item:{...own,id:"new-owner",turnId:"new-owner-turn",createdAt:new Date().toISOString(),text:"Where are you working?"}}),
 finish:()=>configs.forEach(c=>{const v=store.getState().threads[c.id]!;emit({type:"turn/ended",turn:{...v.turns[0]!,status:"completed",endedAt:new Date().toISOString(),error:null}});emit({type:"thread/updated",thread:{...v.thread,status:"idle",agentPaused:false,updatedAt:new Date().toISOString()}});}),
 reconnect:()=>{const current=store.getState().threads;for(const [id,v]of Object.entries(current))snapshots[id]={...v,seq};store.patch({connState:"connecting"});store.resync(seq);store.setThreads(Object.values(current).map(v=>v.thread));store.applySnapshot(snapshots[parent.id]!);store.patch({connState:"open"});}
}});
const call=(async(method:string,p:any)=>method==="thread/get"?snapshots[p.threadId]:method==="subagents/list"?{threads:Object.values(snapshots).map(s=>s.thread).filter(t=>t.parentThreadId===p.threadId)}:method==="thread/workspace"?{repositoryRoot:"D:/Projects/Apollo",worktreePath:"D:/Projects/Apollo/.worktrees/progress-review",branch:"progress",staged:0,unstaged:2,untracked:0,pr:null}:method==="profile/skills"?{skills:[]}:{} ) as Call;
createRoot(document.getElementById("root")!).render(<AppContext value={{store,call,openSettings:()=>{},openThread:id=>{document.getElementById("action")!.textContent="Open "+id;}}}>
 <style>{`body { overflow: hidden; } #root { height: 100%; } .fixture-shell { height: 100dvh; display: flex; flex-direction: column; max-width: 940px; margin: auto; } .fixture-header { flex:none; padding: 16px 24px; border-bottom: 1px solid var(--line); color:var(--muted); font-size:13px; } .fixture-scroll { flex:1; min-height:0; overflow:auto; padding:24px; } .fixture-old-message { padding:16px 0; color:var(--fg-2); font-size:14px; line-height:1.7; } .fixture-shell > .composer { flex:none; } #action { display:none; } @media(max-width:560px){.fixture-header{padding:12px}.fixture-scroll{padding:16px}}`}</style>
 <div className="fixture-shell"><div className="fixture-header">Review progress · isolated synthetic records</div><main className="fixture-scroll"><AgentGroup items={calls}/>{Array.from({length:32},(_,i)=><div className="fixture-old-message" key={i}>{i%2===0?"Earlier conversation":"Prior completed response"}<p>The original task card is above this conversation. Current work remains visible beside the composer.</p></div>)}<div className="fixture-old-message">Where are you working?</div></main><Composer thread={parent}/><output id="action"/></div>
 </AppContext>);
