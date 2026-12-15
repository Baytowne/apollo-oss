import { useCallback, useEffect, useRef, useState, type FormEvent as ReactFormEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { RedzoneAgent, RedzoneContent, RedzoneFeed, RedzoneLane, RedzonePicture, Thread } from "@apollo/protocol";
import { useApp } from "../context";
import { useNow } from "../ticker";
import { imageUrl, localImageUrl } from "./attachments";
import { countsLine, modelTag, newDirector, observe, pinAgent, STATUS_LABEL, swarmMixLine, swipe, tick, togglePin, type Director } from "./redzoneModel";
import { SOURCE_REPO_KEY, type SourceRepo } from "./SourceControl";
import { usePersisted } from "./Tabs";
import "./redzone.css";

const POLL_MS = 3_000;
const SWIPE_PX = 45;

/** A picture by attachment or path: every view of it shares one cached object URL. */
function usePicture(picture: RedzonePicture | undefined): { url: string | null; failed: boolean } {
  const { call } = useApp();
  const [state, setState] = useState<{ id: string; url: string | null; failed: boolean } | null>(null);
  const id = picture?.id;
  useEffect(() => {
    if (!picture) return;
    let live = true;
    const load = picture.attachment ? imageUrl(call, picture.attachment) : picture.path ? localImageUrl(call, picture.path) : Promise.reject(new Error("no source"));
    load.then((url) => { if (live) setState({ id: picture.id, url, failed: false }); }, () => { if (live) setState({ id: picture.id, url: null, failed: true }); });
    return () => { live = false; };
    // The picture's id names its bytes.
  }, [call, id]); // eslint-disable-line react-hooks/exhaustive-deps
  return state?.id === id ? { url: state?.url ?? null, failed: !!state?.failed } : { url: null, failed: false };
}

function Picture({ picture, fit, onOpen }: { picture: RedzonePicture; fit: "cover" | "contain"; onOpen?: () => void }) {
  const { url, failed } = usePicture(picture);
  if (!url) return <span className={`rz-pic-slot${failed ? " is-failed" : ""}`}>{failed ? "Picture unavailable" : "Loading…"}</span>;
  if (fit === "cover") return <img className="rz-pic-cover" src={url} alt="" />;
  return (
    <>
      <img className="rz-pic-blur" src={url} alt="" aria-hidden="true" />
      <button type="button" className="rz-pic-open" aria-label={`Open ${picture.name} full screen`} onClick={onOpen}><img src={url} alt={picture.caption} /></button>
    </>
  );
}

function Lines({ content }: { content: RedzoneContent }) {
  return (
    <div className="rz-code">
      {content.heading && <div className="rz-code-head">{content.heading}</div>}
      {content.kind === "message" ? <div className="rz-line">{content.caption}</div> : (content.lines ?? []).map((l, i) => <div key={i} className={`rz-line is-${l.kind}`}>{l.text}</div>)}
    </div>
  );
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`;
}

function Elapsed({ agent }: { agent: RedzoneAgent }) {
  const now = useNow();
  return <>{clock((agent.endedAt ? Date.parse(agent.endedAt) : now) - Date.parse(agent.startedAt))}</>;
}

const steps = (a: RedzoneAgent) => (a.total ? `${a.done}/${a.total}` : null);

function laneAge(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((Date.now() - t) / 60_000));
  return m < 1 ? "just now" : m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

/** The repository's branches as lanes: who is on each, how far it is over the base, and a pulse when its head moved. */
function Lanes({ lanes, base, error, onOpen }: { lanes: RedzoneLane[]; base: string | null; error: string | null; onOpen: (agentId: string) => void }) {
  if (error && !lanes.length) return <div className="rz-lanes" aria-label="Lanes"><span className="rz-lab">LANES</span><span className="rz-lane-err">{error}</span></div>;
  return (
    <div className="rz-lanes" aria-label="Lanes">
      <span className="rz-lab">LANES{base ? ` · over ${base}` : ""}</span>
      <div className="rz-strip">
        {lanes.map((l) => {
          const body = (
            <>
              <span className="rz-lane-name"><i className="rz-dot" />{l.branch}{l.agentName ? <span className="rz-lane-who"> · {l.agentName}</span> : null}</span>
              <span className="rz-lane-num">{l.base ? "base" : <>{l.ahead !== null ? `+${l.ahead}` : "?"}{l.behind ? ` −${l.behind}` : ""}{l.files !== null ? ` · ${l.files} file${l.files === 1 ? "" : "s"}` : ""}</>}</span>
              <span className="rz-lane-sub" title={l.subject}>{l.subject || l.head}{l.when ? ` · ${laneAge(l.when)}` : ""}</span>
            </>
          );
          const cls = `rz-lane${l.moved ? " is-moved" : ""}${l.base ? " is-base" : ""}${l.agentId ? " has-agent" : ""}`;
          return l.agentId
            ? <button key={l.branch} type="button" className={cls} aria-label={`Show ${l.agentName} on the main screen`} onClick={() => onOpen(l.agentId!)}>{body}</button>
            : <span key={l.branch} className={cls}>{body}</span>;
        })}
      </div>
    </div>
  );
}
/** A message would only repeat the activity line, so its tile is text alone. */
const hasPreview = (a: RedzoneAgent) => !!a.content?.picture || !!a.content?.lines?.length;

function Lightbox({ picture, onClose }: { picture: RedzonePicture; onClose: () => void }) {
  const { url, failed } = usePicture(picture);
  const view = useRef<HTMLDivElement>(null);
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="rz-lightbox" role="dialog" aria-modal="true" aria-label={picture.caption}>
      <div className="rz-lightbox-bar">
        <button type="button" onClick={onClose} autoFocus>Close</button>
        <span className="rz-lightbox-title">{picture.agentName}: {picture.caption}</span>
        {url && <a className="rz-lightbox-save" href={url} download={picture.name}>Save</a>}
      </div>
      <div ref={view} className={`rz-lightbox-view${zoomed ? " is-zoomed" : ""}`}>
        {url ? (
          <img
            src={url} alt={picture.caption}
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              const x = (e.clientX - box.left) / box.width, y = (e.clientY - box.top) / box.height;
              const image = e.currentTarget;
              setZoomed((z) => !z);
              requestAnimationFrame(() => {
                const v = view.current;
                if (!v) return;
                const now = image.getBoundingClientRect();
                v.scrollLeft = x * now.width - v.clientWidth / 2;
                v.scrollTop = y * now.height - v.clientHeight / 2;
              });
            }}
          />
        ) : <span className="rz-pic-slot">{failed ? "Picture unavailable" : "Loading…"}</span>}
      </div>
    </div>
  );
}

/** A chat's agents as a broadcast: one on the main screen, the rest as tiles, cutting to whatever is worth seeing. */
export function RedzoneTab({ thread }: { thread: Thread }) {
  const { call, openThread } = useApp();
  const [feed, setFeed] = useState<RedzoneFeed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [director, setDirector] = useState<Director>(newDirector);
  const [viewing, setViewing] = useState<RedzonePicture | null>(null);
  const [steerText, setSteerText] = useState("");
  const [steering, setSteering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const known = useRef<number | undefined>(undefined);
  const knownLanes = useRef<number | undefined>(undefined);
  const [chosen] = usePersisted<Record<string, SourceRepo>>(SOURCE_REPO_KEY, {});
  // Lanes come from the chat's project, or the repository chosen for it in the Source tab.
  const picked = chosen[thread.id];
  const repo = picked ? { connectionId: picked.connectionId, projectRoot: picked.projectRoot } : thread.projectRoot ? { connectionId: thread.connectionId, projectRoot: thread.projectRoot } : null;
  const repoKey = repo ? `${repo.connectionId}\n${repo.projectRoot}` : "";
  const swipeStart = useRef<number | null>(null);
  const swiped = useRef(false);

  useEffect(() => {
    let live = true;
    const load = () => {
      if (document.hidden) return;
      call("redzone/feed", { threadId: thread.id, ...(known.current === undefined ? {} : { knownVersion: known.current }), ...(repo ? { repo, ...(knownLanes.current === undefined ? {} : { knownLanes: knownLanes.current }) } : {}) }).then(
        (r) => {
          if (!live) return;
          setError(null);
          known.current = r.version;
          if ("unchanged" in r) return;
          knownLanes.current = r.lanes?.epoch;
          setFeed(r);
          setDirector((d) => observe(d, r.agents, Date.now()));
        },
        (e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); },
      );
    };
    known.current = undefined;
    knownLanes.current = undefined;
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { live = false; clearInterval(timer); };
    // The repo is part of the request; its key stands in for the object.
  }, [call, thread.id, repoKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const timer = setInterval(() => setDirector((d) => tick(d, Date.now())), 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!director.moment) return;
    const timer = setTimeout(() => setDirector((d) => ({ ...d, moment: null })), 1_800);
    return () => clearTimeout(timer);
  }, [director.moment]);

  const closeViewer = useCallback(() => setViewing(null), []);
  const agents = feed?.agents ?? [];
  const main = agents.find((a) => a.id === director.mainId) ?? agents[0];
  if (!feed) return <section className="rz rz-empty" aria-busy={!error}>{error ?? "Loading Redzone…"}</section>;
  if (!main) return <section className="rz rz-empty"><strong>No agents working right now</strong><span>Agents show up here while they work, and for 30 minutes after they finish.</span>{error && <span role="status">{error}</span>}</section>;
  const needing = agents.find((a) => a.status === "waiting");
  const others = agents.filter((a) => a.id !== main.id);
  const liveAgents = agents.filter((a) => a.status === "running" || a.status === "waiting" || a.status === "blocked");
  const mainLive = main.status === "running" || main.status === "waiting" || main.status === "blocked";
  const mainTag = modelTag(main.model, main.role);
  const mix = swarmMixLine(agents);
  const picture = main.content?.kind === "picture" ? main.content.picture : undefined;
  const onSteer = async (e: ReactFormEvent) => {
    e.preventDefault();
    const text = steerText.trim();
    if (!text || steering) return;
    setSteering(true);
    try {
      await call("thread/steer", { threadId: main.id, text });
      setSteerText("");
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSteering(false);
    }
  };
  const onStopOne = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await call("thread/abort", { threadId: main.id, pressedAt: new Date().toISOString() });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };
  const onStopAll = async () => {
    if (stopping || !liveAgents.length) return;
    setStopping(true);
    try {
      const pressedAt = new Date().toISOString();
      await Promise.allSettled(liveAgents.map((a) => call("thread/abort", { threadId: a.id, pressedAt })));
    } finally {
      setStopping(false);
    }
  };
  const onDown = (e: ReactPointerEvent) => { swipeStart.current = e.clientX; };
  const onUp = (e: ReactPointerEvent) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    if (start === null || Math.abs(e.clientX - start) < SWIPE_PX) return;
    swiped.current = true;
    setDirector((d) => swipe(d, agents, e.clientX < start ? 1 : -1, Date.now()));
  };
  return (
    <section className="rz" aria-label="Redzone">
      {needing && (
        <div className="rz-need" role="status">
          <span className="rz-need-text"><b>{needing.name}</b> {needing.activity}</span>
          <button type="button" onClick={() => openThread?.(needing.id)}>Answer ›</button>
        </div>
      )}
      <div className="rz-grid">
        <div className={`rz-stagebox is-${main.status}`}>
          <div className="rz-stage" onPointerDown={onDown} onPointerUp={onUp} onClickCapture={(e) => { if (swiped.current) { swiped.current = false; e.stopPropagation(); } }}>
            <div key={director.cut} className="rz-screen">
              {picture ? <Picture picture={picture} fit="contain" onOpen={() => setViewing(picture)} /> : main.content ? <Lines content={main.content} /> : <div className="rz-code"><div className="rz-line">{main.activity}</div></div>}
            </div>
            <div className="rz-badges">
              <span className={`rz-live${director.pinned ? " is-pinned" : ""}`}><i />{director.pinned ? "PINNED" : "LIVE"}</span>
              <span className="rz-counts">{countsLine(agents)}{mix ? ` · ${mix}` : ""}</span>
              {liveAgents.length >= 2 && (
                <button type="button" className="rz-round is-danger" disabled={stopping} onClick={() => void onStopAll()}>Stop all</button>
              )}
              <button type="button" className="rz-round" aria-pressed={director.pinned} onClick={() => setDirector((d) => togglePin(d, Date.now()))}>{director.pinned ? "Back to live" : "Pin"}</button>
            </div>
            {director.queue.length > 0 && !director.pinned && <div key={director.holdUntil} className="rz-hold" style={{ animationDuration: `${Math.max(0, director.holdUntil - Date.now())}ms` }} />}
            {director.moment && <div key={director.moment.key} className={`rz-moment is-${director.moment.kind}`}>{director.moment.kind === "needs" ? "NEEDS YOU" : director.moment.kind === "failed" ? "FAILED" : "FINISHED"}</div>}
          </div>
          <div className="rz-lower">
            <div className="rz-who">
              <span>{main.name}</span>
              <span className="rz-badge">{STATUS_LABEL[main.status]}</span>
              {mainTag && <span className={`rz-model is-${mainTag.kind}`} title={main.model}>{mainTag.label}</span>}
            </div>
            <div className="rz-caption">{main.content?.caption ?? main.activity}</div>
            <div className="rz-stat">{steps(main) && <>{steps(main)} steps · </>}<Elapsed agent={main} />{main.branch ? <> · ⎇ {main.branch}</> : null}{main.content?.caption !== main.activity && <> · {main.activity}</>}</div>
            <div className="rz-actions">
              {mainLive && <button type="button" className="rz-stop" disabled={stopping} onClick={() => void onStopOne()}>Stop</button>}
              <button type="button" className={`rz-open${main.status === "waiting" ? " is-urgent" : ""}`} onClick={() => openThread?.(main.id)}>{main.status === "waiting" ? "Answer" : "Open chat"}</button>
            </div>
            <form className="rz-steer" onSubmit={(e) => void onSteer(e)}>
              <input
                type="text"
                value={steerText}
                disabled={steering}
                placeholder={`Steer ${main.name}…`}
                aria-label={`Steer ${main.name}`}
                onChange={(e) => setSteerText(e.target.value)}
              />
              <button type="submit" disabled={steering || !steerText.trim()}>Send</button>
            </form>
          </div>
          <div className="rz-dots" aria-hidden="true">{agents.map((a) => <i key={a.id} className={a.id === main.id ? "is-on" : ""} />)}</div>
        </div>
        <div className="rz-tiles" aria-label="Other agents">
          {others.map((a) => {
            const tag = modelTag(a.model, a.role);
            return (
              <button key={a.id} type="button" className={`rz-tile is-${a.status}${director.fresh.includes(a.id) ? " is-new" : ""}${hasPreview(a) ? "" : " is-text"}`} aria-label={`Show ${a.name} on the main screen`} onClick={() => setDirector((d) => pinAgent(d, a.id, Date.now()))}>
                {hasPreview(a) && (
                  <span className="rz-preview">
                    {a.content?.picture ? <Picture picture={a.content.picture} fit="cover" /> : <span className="rz-mini">{a.content?.lines?.slice(0, 6).map((l, i) => <span key={i} className={`is-${l.kind}`}>{l.text}{"\n"}</span>)}</span>}
                  </span>
                )}
                <span className="rz-meta">
                  <span className="rz-name"><i className="rz-dot" /><span>{a.name}</span></span>
                  <span className="rz-act">{a.activity}</span>
                  {a.total ? <span className="rz-prog"><span style={{ width: `${((a.done ?? 0) / a.total) * 100}%` }} /></span> : null}
                  <span className="rz-num">{steps(a) && <>{steps(a)} · </>}<Elapsed agent={a} />{tag ? <> · {tag.label}</> : null}{a.branch ? <> · ⎇ {a.branch}</> : null}</span>
                </span>
              </button>
            );
          })}
        </div>
        {feed.lanes && (feed.lanes.lanes.length > 0 || feed.lanes.error) && (
          <Lanes lanes={feed.lanes.lanes} base={feed.lanes.base} error={feed.lanes.error} onOpen={(id) => setDirector((d) => pinAgent(d, id, Date.now()))} />
        )}
        {feed.highlights.length > 0 && (
          <div className="rz-film">
            <span className="rz-lab">HIGHLIGHTS</span>
            <div className="rz-strip">
              {feed.highlights.map((h) => (
                <button key={h.id} type="button" className="rz-frame" aria-label={`${h.agentName}: ${h.caption}`} title={h.caption} onClick={() => setViewing(h)}>
                  <Picture picture={h} fit="cover" /><em>{h.agentName}</em>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="rz-score" aria-label="Scoreboard">
          {agents.map((a) => (
            <button key={a.id} type="button" className={`rz-cell is-${a.status}${a.id === main.id ? " is-on" : ""}`} onClick={() => setDirector((d) => pinAgent(d, a.id, Date.now()))}>
              <span className="rz-name"><i className="rz-dot" /><span>{a.name}</span></span>
              <span className="rz-num">{a.status === "done" ? "Final" : a.status === "failed" ? "Failed" : a.status === "waiting" ? "Needs you" : steps(a) ?? STATUS_LABEL[a.status]} · <Elapsed agent={a} /></span>
            </button>
          ))}
        </div>
      </div>
      {error && <p className="rz-error" role="status">Could not refresh: {error}</p>}
      {viewing && <Lightbox picture={viewing} onClose={closeViewer} />}
    </section>
  );
}
