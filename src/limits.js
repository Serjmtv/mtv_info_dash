// Remaining usage limits of Claude Code and Codex, read from files the agents write themselves.
const fs = require("fs");
const path = require("path");
const os = require("os");

const HOME = os.homedir();

// A window whose reset time has passed is empty again, whatever the stale snapshot says.
function makeWindow(usedPercent, resetsAt, now) {
  if (typeof usedPercent !== "number") return null;
  if (resetsAt && resetsAt <= now) return { usedPercent: 0, resetsAt: null, reset: true };
  return { usedPercent, resetsAt: resetsAt || null, reset: false };
}

// "claude_pro" -> "pro"; only this one field of the account block is read (no e-mail, no tokens).
function planName(organizationType) {
  return typeof organizationType === "string" && organizationType ? organizationType.replace(/^claude_/, "").replace(/_/g, " ") : null;
}

// Claude Code caches what /usage shows in ~/.claude.json (key cachedUsageUtilization).
function readClaude(now = Date.now(), file = path.join(HOME, ".claude.json")) {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const cache = json.cachedUsageUtilization;
    const u = cache && cache.utilization;
    if (!u) return null;
    const win = (w) => w && makeWindow(w.utilization, w.resets_at ? Date.parse(w.resets_at) : null, now);
    return { agent: "claude", plan: planName(json.oauthAccount && json.oauthAccount.organizationType), observedAt: cache.fetchedAtMs, fiveHour: win(u.five_hour), week: win(u.seven_day) };
  } catch {
    return null;
  }
}

function listRollouts(dir = path.join(HOME, ".codex", "sessions")) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

// Reads at most the last `bytes` of a file: token_count events are frequent, so the tail is enough.
function readTail(file, bytes = 512 * 1024) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

const HOUR = 3600 * 1000;

// Percent per hour within one limit window, from the oldest and newest sample of the last hour.
function pace(samples) {
  if (samples.length < 2) return null;
  const a = samples[0], b = samples[samples.length - 1];
  if (b.ts - a.ts < 10 * 60 * 1000 || a.resetsAt !== b.resetsAt) return null;
  return Math.max(0, (b.pct - a.pct) / ((b.ts - a.ts) / HOUR));
}

// Codex logs rate_limits in every token_count event of its session rollouts.
function readCodex(now = Date.now(), files = listRollouts()) {
  const byMtime = files
    .map((f) => ({ f, t: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(0, 5);
  const events = [];
  for (const { f, t } of byMtime) {
    if (events.length && t < now - HOUR) break;
    for (const line of readTail(f).split("\n")) {
      if (!line.includes('"rate_limits"')) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const rl = ev.payload && ev.payload.rate_limits;
      if (rl && (rl.primary || rl.secondary)) events.push({ ts: Date.parse(ev.timestamp), rl });
    }
  }
  if (!events.length) return null;
  events.sort((a, b) => a.ts - b.ts);
  const latest = events[events.length - 1];
  const recent = events.filter((e) => e.ts >= latest.ts - HOUR);
  const result = { agent: "codex", plan: latest.rl.plan_type || null, observedAt: latest.ts, fiveHour: null, week: null };
  for (const slot of ["primary", "secondary"]) {
    const w = latest.rl[slot];
    if (!w) continue;
    const key = w.window_minutes >= 10080 ? "week" : "fiveHour";
    result[key] = makeWindow(w.used_percent, w.resets_at ? w.resets_at * 1000 : null, now);
    const samples = recent.filter((e) => e.rl[slot]).map((e) => ({ ts: e.ts, pct: e.rl[slot].used_percent, resetsAt: e.rl[slot].resets_at }));
    if (result[key] && !result[key].reset) result[key].pacePerHour = pace(samples);
  }
  return result;
}

// The same numbers as in the logs, from the app-server's account/rateLimits/read (camelCase, resetsAt in seconds).
function codexFromServer(res, observedAt, now = Date.now()) {
  const rl = res && ((res.rateLimitsByLimitId && res.rateLimitsByLimitId.codex) || res.rateLimits);
  if (!rl || !(rl.primary || rl.secondary)) return null;
  const result = { agent: "codex", plan: rl.planType || null, observedAt, fiveHour: null, week: null };
  for (const w of [rl.primary, rl.secondary]) {
    if (w) result[w.windowDurationMins >= 10080 ? "week" : "fiveHour"] = makeWindow(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now);
  }
  return result;
}

// The fresher of two snapshots of one agent; either may be null.
function newest(a, b) {
  return !a || (b && b.observedAt > a.observedAt) ? b : a;
}

// When the window runs out at the current pace; null when it lasts until reset or pace is unknown.
function runsOutAt(w, observedAt) {
  if (!w || !w.pacePerHour || !w.resetsAt) return null;
  const at = observedAt + ((100 - w.usedPercent) / w.pacePerHour) * HOUR;
  return at < w.resetsAt ? at : null;
}

// Keep one point per minute within the current reset cycle. The CLI and log
// sources can alternate, so never compare samples across plans or resets.
function sampleUsage(snapshot, history, now = Date.now()) {
  if (!snapshot?.observedAt || now - snapshot.observedAt > HOUR) return;
  for (const key of ["fiveHour", "week"]) {
    const w = snapshot[key];
    if (!w?.resetsAt || w.reset || w.resetsAt <= now) continue;
    const id = snapshot.agent + ":" + key;
    const sample = { ts: snapshot.observedAt, pct: w.usedPercent, resetsAt: w.resetsAt, plan: snapshot.plan };
    const points = (history[id] || []).filter(p => p.plan === sample.plan && p.resetsAt === sample.resetsAt &&
      p.ts >= now - HOUR && p.ts < sample.ts && p.pct <= sample.pct);
    if (points.length && Math.floor(sample.ts / 60000) === Math.floor(points.at(-1).ts / 60000)) points.pop();
    points.push(sample);
    history[id] = points;
    const rate = pace(points);
    if (rate != null) w.pacePerHour = rate;
  }
}

function recommendation(models) {
  for (const agent of models) {
    if (agent.stale) continue;
    const risk = agent.windows.find(w => w.sev === "critical" || w.runsOut || w.sev === "warning");
    if (!risk) continue;
    const other = models.find(m => m.agent !== agent.agent && !m.stale && m.windows.length &&
      m.windows.every(w => w.sev === "good" && !w.runsOut && w.remaining > risk.remaining));
    if (other) return agent.name + " · " + risk.label.toLowerCase() + " · осталось " + risk.remaining +
      "%. Для следующей задачи больше запаса у " + other.name + ".";
  }
  return "";
}

function maxPercent(limits) {
  if (!limits) return null;
  const values = [limits.fiveHour, limits.week].filter(Boolean).map((w) => w.usedPercent);
  return values.length ? Math.max(...values) : null;
}

function severity(percent, warn = 80, critical = 95) {
  if (percent == null) return "unknown";
  if (percent >= critical) return "critical";
  if (percent >= warn) return "warning";
  return "good";
}

// The cache above goes stale during a long VS Code session: Claude Code rewrites it only at start and on /usage.
// The official CLI runs /usage locally (no model call) and refreshes the cache; we never touch its credentials.
function refreshClaudeUsage(exe, cwd, timeout = 30000) {
  return new Promise((resolve) => {
    require("child_process").execFile(exe, ["-p", "/usage", "--no-session-persistence"], { cwd, timeout, windowsHide: true }, (err) => resolve(!err));
  });
}

// Codex logs limits only while it works on this machine, and the limits are per account: use on another device
// changes them unseen. Its official app-server answers account/rateLimits/read by asking OpenAI with its own login
// (no model call, nothing spent). JSON lines over stdio; closing stdin ends the server. Resolves with the result or null.
function fetchCodexLimits(exe, cwd, onSpawn = () => {}, timeout = 30000) {
  return new Promise((resolve) => {
    let child;
    try { child = require("child_process").spawn(exe, ["app-server"], { cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }); }
    catch { resolve(null); return; }
    let buf = "", settled = false;
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      // it exits on its own once stdin closes; kill it only if it hangs
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); }, 10000);
      resolve(result);
    };
    const timer = setTimeout(() => done(null), timeout);
    child.on("error", () => done(null));
    child.on("exit", () => done(null));
    child.stdin.on("error", () => {}); // EPIPE when the server has already gone
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 0) {
          if (!m.result) return done(null);
          send({ method: "initialized" });
          send({ method: "account/rateLimits/read", id: 1 });
        } else if (m.id === 1) {
          done(m.result || null);
        }
      }
    });
    onSpawn(child.pid);
    send({ method: "initialize", id: 0, params: { clientInfo: { name: "tokens_vscode", title: "Tokens", version: "0" } } });
  });
}

// Refresh when the snapshot is older than the interval, at most once per interval; 0 turns it off.
function needsRefresh(snapshot, now, intervalMs, lastAttemptAt = 0) {
  if (!intervalMs || now - lastAttemptAt < intervalMs) return false;
  return !snapshot || now - snapshot.observedAt >= intervalMs;
}

module.exports = { readClaude, planName, readCodex, codexFromServer, newest, listRollouts, readTail, maxPercent, severity, pace, runsOutAt, sampleUsage, recommendation, refreshClaudeUsage, fetchCodexLimits, needsRefresh, HOME };
