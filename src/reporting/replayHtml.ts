/**
 * Replay viewer generation.
 *
 * Written into each run directory as replay.html, so the per-step screenshots
 * it references ("steps/003.png") resolve as plain relative paths — no copying,
 * no embedding, no bundle. Opening the file gives a developer the thing the
 * spec asks for: watch exactly what AppBacktest did, scrub the timeline, and
 * land on the failure moment.
 *
 * Deliberately dependency-free and self-contained: one file, inline CSS/JS,
 * no network access, works from file://.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding, RunRecord, TimelineEntry } from "../core/types";
import { buildTimeline, formatOffset } from "../findings/timeline";

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Attach the newest screenshot at or before each entry, for playback. */
function withScreenshots(entries: TimelineEntry[]): Array<TimelineEntry & { shot?: string }> {
  let current: string | undefined;
  return entries.map((e) => {
    if (e.screenshot) current = e.screenshot;
    return { ...e, ...(current ? { shot: current } : {}) };
  });
}

const KIND_COLOR: Record<string, string> = {
  action: "#7dd3fc",
  network: "#fca5a5",
  console: "#fdba74",
  transient: "#86efac",
  dialog: "#c4b5fd",
  error: "#f87171",
  navigation: "#94a3b8",
  finding: "#f472b6",
};

export function renderReplayHtml(
  record: RunRecord,
  findings: Finding[],
  timeline?: TimelineEntry[],
): string {
  const entries = withScreenshots(timeline ?? buildTimeline(record));
  interface Marker {
    id: string;
    title: string;
    atMs: number;
    severity: Finding["severity"];
  }
  const markers: Marker[] = [];
  for (const f of findings) {
    const occ = f.occurrences.find((o) => o.runId === record.runId);
    if (occ?.atMs !== undefined) {
      markers.push({ id: f.id, title: f.title, atMs: occ.atMs, severity: f.severity });
    }
  }

  const data = JSON.stringify({ entries, markers }).replace(/</g, "\\u003c");
  const verdict = record.evaluation.verdict;
  const verdictColor = verdict === "PASS" ? "#4ade80" : verdict === "FAIL" ? "#f87171" : "#c084fc";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Replay · ${esc(record.scenarioKey)} · ${esc(record.runId)}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#0d1017;color:#e6e9ef;font:14px/1.5 "Segoe UI",system-ui,sans-serif}
  header{padding:12px 18px;border-bottom:1px solid #222836;display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}
  h1{font-size:15px;margin:0;font-weight:600}
  .muted{color:#8b95a7;font-size:12px}
  .verdict{font-weight:700;color:${verdictColor}}
  .wrap{display:grid;grid-template-columns:minmax(0,1fr) 420px;gap:0;height:calc(100vh - 58px)}
  .stage{padding:16px;overflow:auto;background:#0a0d13;display:flex;flex-direction:column;gap:12px}
  .shot{width:100%;border:1px solid #222836;background:#fff;border-radius:4px}
  .videobox{display:flex;flex-direction:column;gap:6px}
  .runvideo{width:100%;max-height:52vh;background:#000;border:1px solid #222836;border-radius:4px}
  .dl{color:#7dd3fc;text-decoration:none;margin-right:10px}
  .dl:hover{text-decoration:underline}
  .shot-empty{padding:40px;text-align:center;color:#5c6678;border:1px dashed #222836;border-radius:4px}
  .controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  button{font:inherit;background:#1a2130;color:#e6e9ef;border:1px solid #2b3446;padding:6px 12px;border-radius:4px;cursor:pointer}
  button:hover{background:#222b3d}
  .now{font-variant-numeric:tabular-nums;color:#7dd3fc;font-weight:600}
  .side{border-left:1px solid #222836;overflow:auto;padding:10px 0}
  .row{padding:7px 14px;border-left:3px solid transparent;cursor:pointer;display:grid;grid-template-columns:62px 1fr;gap:10px;align-items:baseline}
  .row:hover{background:#141a25}
  .row.active{background:#18202e;border-left-color:#7dd3fc}
  .row.finding{border-left-color:#f472b6;background:#1d1420}
  .t{font-variant-numeric:tabular-nums;color:#6b7688;font-size:12px}
  .label{word-break:break-word}
  .detail{color:#8b95a7;font-size:12px;margin-top:2px;word-break:break-word}
  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:7px;vertical-align:middle}
  .findings{padding:10px 18px;border-bottom:1px solid #222836;background:#141019}
  .fpill{display:inline-block;margin:3px 6px 3px 0;padding:4px 10px;border:1px solid #4a2c3d;border-radius:99px;background:#231624;color:#f9a8d4;cursor:pointer;font-size:12px}
</style></head><body>
<header>
  <h1>${esc(record.scenarioKey)}</h1>
  <span class="muted">persona ${esc(record.personaKey)} · seed ${esc(record.seed)} · ${record.steps.length} steps</span>
  <span class="verdict">${esc(verdict)}${record.evaluation.failureKind ? ` (${esc(record.evaluation.failureKind)})` : ""}</span>
  ${record.evaluation.discrepancy ? '<span class="muted" style="color:#f87171">⚠ discrepancy: the app reported success, state disagreed</span>' : ""}
</header>
${
  markers.length > 0
    ? `<div class="findings"><span class="muted">jump to finding:</span> ${markers
        .map((m) => `<span class="fpill" data-at="${m.atMs}">${esc(m.title)} · ${formatOffset(m.atMs)}</span>`)
        .join("")}</div>`
    : ""
}
<div class="wrap">
  <div class="stage">
    <div class="controls">
      <button id="prev">‹ prev</button>
      <button id="play">▶ play</button>
      <button id="next">next ›</button>
      <span class="now" id="now">00:00.000</span>
      <span class="muted" id="what"></span>
    </div>
    ${videoBlock(record)}
    <div id="shotbox"></div>
  </div>
  <div class="side" id="side"></div>
</div>
<script>
const DATA = ${data};
const KIND_COLOR = ${JSON.stringify(KIND_COLOR)};
const side = document.getElementById("side");
const shotbox = document.getElementById("shotbox");
const nowEl = document.getElementById("now");
const whatEl = document.getElementById("what");
let index = 0, timer = null;

function fmt(ms){const s=Math.max(0,Math.round(ms));const m=Math.floor(s/60000);const sec=Math.floor((s%60000)/1000);
  return String(m).padStart(2,"0")+":"+String(sec).padStart(2,"0")+"."+String(s%1000).padStart(3,"0");}

DATA.entries.forEach((e,i)=>{
  const row=document.createElement("div");
  row.className="row"+(e.kind==="finding"?" finding":"");
  row.dataset.i=i;
  const color=KIND_COLOR[e.kind]||"#8b95a7";
  row.innerHTML='<div class="t">'+fmt(e.atMs)+'</div><div><div class="label">'+
    '<span class="dot" style="background:'+color+'"></span>'+
    e.label.replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]))+'</div>'+
    (e.detail?'<div class="detail">'+e.detail.replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]))+'</div>':'')+'</div>';
  row.addEventListener("click",()=>show(i));
  side.appendChild(row);
});

function show(i){
  index=Math.max(0,Math.min(i,DATA.entries.length-1));
  const e=DATA.entries[index];
  nowEl.textContent=fmt(e.atMs);
  whatEl.textContent=e.label;
  shotbox.innerHTML = e.shot
    ? '<img class="shot" src="'+e.shot+'" alt="screen at '+fmt(e.atMs)+'">'
    : '<div class="shot-empty">no screenshot captured at this moment</div>';
  [...side.children].forEach((r,j)=>r.classList.toggle("active",j===index));
  const active=side.children[index];
  if(active) active.scrollIntoView({block:"nearest"});
}
function seekTo(ms){
  let best=0;
  DATA.entries.forEach((e,i)=>{ if(e.atMs<=ms) best=i; });
  show(best);
}
document.getElementById("prev").onclick=()=>show(index-1);
document.getElementById("next").onclick=()=>show(index+1);
document.getElementById("play").onclick=function(){
  if(timer){clearInterval(timer);timer=null;this.textContent="▶ play";return;}
  this.textContent="⏸ pause";
  timer=setInterval(()=>{ if(index>=DATA.entries.length-1){clearInterval(timer);timer=null;
    document.getElementById("play").textContent="▶ play";return;} show(index+1); },900);
};
document.querySelectorAll(".fpill").forEach(p=>p.addEventListener("click",()=>seekTo(Number(p.dataset.at))));
addEventListener("keydown",e=>{ if(e.key==="ArrowRight")show(index+1); if(e.key==="ArrowLeft")show(index-1); });
if(location.hash.startsWith("#t=")) seekTo(Number(location.hash.slice(3))); else show(0);
</script></body></html>`;
}

/** Write replay.html beside the run's screenshots. Returns its POSIX path. */
/**
 * The run video, above the step-by-step scrubber.
 *
 * mp4 is listed first because it plays everywhere — the webm is the original,
 * but a recording of a bug usually has to travel to a ticket or a chat window,
 * and webm does not survive that trip. Both are offered as downloads for the
 * same reason: the useful thing to do with a recording is send it to someone.
 */
function videoBlock(record: RunRecord): string {
  const video = record.video;
  if (!video?.webm && !video?.mp4) return "";
  const sources = [
    video.mp4 ? `<source src="${video.mp4}" type="video/mp4">` : "",
    video.webm ? `<source src="${video.webm}" type="video/webm">` : "",
  ].join("");
  const links = [
    video.mp4 ? `<a class="dl" href="${video.mp4}" download>mp4</a>` : "",
    video.webm ? `<a class="dl" href="${video.webm}" download>webm</a>` : "",
  ].join("");
  return `<div class="videobox">
      <video controls preload="metadata" class="runvideo">${sources}</video>
      <div class="muted">full recording of this run &middot; ${links}</div>
    </div>`;
}

export function writeReplayHtml(
  record: RunRecord,
  runDirAbs: string,
  findings: Finding[],
  timeline?: TimelineEntry[],
): string {
  writeFileSync(join(runDirAbs, "replay.html"), renderReplayHtml(record, findings, timeline));
  return "replay.html";
}
