// Token usage per day and recent sessions of both agents, parsed from their local logs.
const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
const { HOME, listRollouts } = require("./limits");
const { tracker } = require("./signals");

const cache = new Map(); // file -> { mtimeMs, size, result }

function dayOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function normPath(p) {
  if (!p) return "";
  let s = String(p);
  if (s.startsWith("file:///")) {
    try { s = fileURLToPath(s).replace(/^\/(?=[a-z]:\/)/i, ""); } catch { return ""; }
  }
  if (process.platform !== "win32" && !/^[a-z]:[/\\]/i.test(s)) return s.replace(/[/]+$/, "");
  return s.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function cached(file, parse) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result;
  let result = null;
  try { result = parse(fs.readFileSync(file, "utf8")); } catch { /* unreadable or mid-write: skip this round */ }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

function addUsage(usage, day, tokens) {
  if (tokens > 0) usage[day] = (usage[day] || 0) + tokens;
}

function recordActivity(days, ts) {
  if (!Number.isFinite(ts)) return;
  const day = dayOf(ts);
  days[day] = Math.max(days[day] || 0, ts);
}

// Claude transcript: one line per event; an answer may repeat over several lines with the same message id.
function parseClaude(text) {
  const signals = tracker();
  const usage = {}, days = {};
  const seen = new Set();
  let cwd = "", title = "", last = 0, id = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    const isMessage = line.includes('"assistant"') || line.includes('"user"');
    const isTitle = line.includes('"ai-title"') || line.includes('"custom-title"');
    if (!isMessage && !isTitle && cwd) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.cwd && !o.isSidechain) cwd = o.cwd;
    if (o.sessionId) id = o.sessionId;
    if (o.type === "ai-title" && o.aiTitle) title = o.aiTitle;
    if (o.type === "custom-title" && o.customTitle) title = o.customTitle;
    const ts = Date.parse(o.timestamp);
    signals.claude(o, cwd, ts);
    if (!o.isSidechain && !o.isMeta && (o.type === "assistant" || o.type === "user")) {
      recordActivity(days, ts);
      if (ts > last) last = ts;
    }
    if (o.type !== "assistant" || !o.message || !o.message.usage) continue;
    if (!Number.isFinite(ts)) continue;
    const key = o.message.id || o.requestId || o.uuid;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const u = o.message.usage;
    addUsage(usage, dayOf(ts), (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0));
  }
  return { agent: "claude", id, title, cwd, last, usage, days, ...signals.snapshot() };
}

// Code-mode rollouts pair a literal patch with the result of the enclosing exec call.
// Only accept direct, successful calls. Never evaluate code from a transcript.
function codeModePatch(p, cwd, pending, signals, at) {
  if (p.type === "custom_tool_call" && p.name === "exec" && p.call_id && typeof p.input === "string") {
    const match = /^\s*text\(await tools\.apply_patch\(\x60\*\*\* Begin Patch\r?\n([\s\S]*?)\r?\n\*\*\* End Patch\x60\)\)\s*;?\s*$/.exec(p.input);
    if (!match) return;
    const files = [];
    for (const header of match[1].matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm)) {
      if (!header[1].includes("${")) files.push(header[1].trim().replace(/\\\\/g, "\\"));
    }
    if (files.length) pending.set(p.call_id, { cwd, files });
  }
  if (p.type !== "custom_tool_call_output" || !pending.has(p.call_id)) return;
  const patch = pending.get(p.call_id);
  pending.delete(p.call_id);
  const result = Array.isArray(p.output) ? p.output.map((part) => part?.text).join("") : p.output;
  if (typeof result === "string" && /^Script completed\s+Wall time [\d.]+ seconds\s+Output:\s*\{\}\s*$/.test(result)) {
    for (const file of patch.files) signals.file(patch.cwd, file, at);
  }
}

// Codex rollout: token_count totals grow during a session, so each day gets the growth seen that day.
function parseCodex(text) {
  const signals = tracker();
  const usage = {}, days = {};
  const pending = new Map();
  let cwd = "", id = "", last = 0, auto = false, prev = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const isMeta = line.includes('"session_meta"');
    const isCount = line.includes('"token_count"') && line.includes('"total_token_usage"');
    const isTurn = line.includes('"turn_context"');
    const isActivity = /"(?:task_started|task_complete|turn_aborted|user_message|agent_message|patch_apply_end)"/.test(line);
    const isPatch = line.includes("tools.apply_patch(") || (pending.size && line.includes('"custom_tool_call_output"'));
    const isSignal = /"(?:item_completed|request_user_input(?:_async)?|request_permissions|function_call_output)"/.test(line);
    if (!isMeta && !isCount && !isTurn && !isActivity && !isPatch && !isSignal) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload || {};
    const ts = Date.parse(o.timestamp);
    if (isPatch && o.type === "response_item") codeModePatch(p, cwd, pending, signals, ts);
    signals.codex(o, cwd, ts);
    if (o.type === "session_meta") {
      cwd = p.cwd || cwd;
      id = p.id || p.session_id || id;
      auto ||= !!p.source?.subagent;
    }
    if (o.type === "turn_context") {
      cwd = p.cwd || cwd;
      auto ||= String(p.model || "").includes("auto-review");
    }
    if (o.type === "event_msg" && ["task_started", "task_complete", "turn_aborted", "user_message", "agent_message", "token_count", "item_completed"].includes(p.type)) {
      recordActivity(days, ts);
      if (ts > last) last = ts;
    }
    if (o.type === "event_msg" && p.type === "token_count" && p.info?.total_token_usage && Number.isFinite(ts)) {
      const t = p.info.total_token_usage;
      const total = (t.input_tokens || 0) - (t.cached_input_tokens || 0) + (t.output_tokens || 0);
      addUsage(usage, dayOf(ts), total - prev);
      prev = Math.max(prev, total);
    }
  }
  return { agent: "codex", id, title: "", cwd, last, auto, usage, days, ...signals.snapshot() };
}

function listClaudeTranscripts(dir = path.join(HOME, ".claude", "projects")) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function codexTitles(file = path.join(HOME, ".codex", "session_index.jsonl")) {
  const titles = {};
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try { const o = JSON.parse(line); titles[o.id] = o.thread_name; } catch { /* skip broken line */ }
    }
  } catch { /* no index yet */ }
  return titles;
}

// Returns { sessions, usage }: sessions newest first; usage rows { agent, day, cwd, tokens }.
function scan() {
  const sessions = [];
  const usage = [];
  const collect = (r, file, isSubagent) => {
    if (!r) return;
    for (const [day, tokens] of Object.entries(r.usage)) usage.push({ agent: r.agent, id: r.id, day, cwd: r.cwd, tokens });
    if (!isSubagent && r.last) sessions.push({ ...r, file });
  };
  for (const f of listClaudeTranscripts()) collect(cached(f, parseClaude), f, f.includes(`${path.sep}subagents${path.sep}`));
  const titles = codexTitles();
  for (const f of listRollouts()) {
    const r = cached(f, parseCodex);
    collect(r && { ...r, title: titles[r.id] || "" }, f, false);
  }
  sessions.sort((a, b) => b.last - a.last);
  return { sessions, usage };
}

module.exports = { scan, normPath, dayOf, parseClaude, parseCodex };
