// One file per status or commit, plus daily snapshots of sessions and local changes.
const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { dayOf, normPath } = require("./activity");
const { contains } = require("./projects");

const HISTORY_MS = 30 * 864e5;
const MAX_VISIBLE = 120;
const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const bucket = (storageDir) => path.join(storageDir, "project-journal");

function eventsFor(project, sessions, now) {
  const events = [];
  for (const [source, doc] of Object.entries(project.docs || {})) {
    if (!doc.at || doc.file === project.statusFile) continue;
    const title = doc.tasks?.length ? "Выполнено " + doc.tasks.filter(t => t.done).length + " из " + doc.tasks.length : doc.lines?.[0] || "Файл обновлён";
    events.push({ type: "document", id: source, at: doc.at, source: path.basename(doc.file), title });
  }
  if (project.status && project.statusAt) {
    const { stage, now: current, next, blockers } = project.status;
    events.push({
      id: "status", at: Math.floor(project.statusAt), type: "status", source: path.basename(project.statusFile || "STATUS.md"),
      stage, current: current[0] || null, next: next[0] || null, blocker: blockers[0] || null, result: project.status.result || null,
    });
  }
  const { modifiedAt, dirty, branch } = project.git || {};
  if (dirty && modifiedAt) {
    events.push({ type: "changes", id: branch || "HEAD", day: dayOf(modifiedAt), at: modifiedAt, branch, dirty });
  }
  for (const [i, commit] of (project.git?.commits || []).entries()) {
    const at = Date.parse(commit.date);
    if (Number.isFinite(at) && (i === 0 || at >= now - HISTORY_MS)) {
      events.push({ id: commit.oid, at, type: "commit", hash: commit.hash, title: commit.subject });
    }
  }
  for (const s of sessions) {
    if (!s.id || s.auto || s.last < now - HISTORY_MS) continue;
    for (const event of [...(s.outcomes || []), ...(s.checks || [])]) {
      if (event.at < now - HISTORY_MS || (event.cwd && !contains(project.dir, event.cwd))) continue;
      const { cwd, ...facts } = event;
      events.push({ ...facts, id: [s.agent, s.id, event.kind || event.type].join(":"), agent: s.agent, sessionId: s.id });
    }
    for (const [day, at] of Object.entries(s.days || { [dayOf(s.last)]: s.last })) {
      if (!Number.isFinite(at) || at < now - HISTORY_MS) continue;
      events.push({ id: `${s.agent}:${s.id}:${day}`, at, day, type: "session", agent: s.agent, sessionId: s.id, title: s.title });
    }
  }
  return events;
}

function storeEvent(file, value) {
  if (fs.existsSync(file)) {
    if (!value.day) return;
    try {
      const previous = read(file);
      if (previous.at > value.at || JSON.stringify(previous) === JSON.stringify(value)) return;
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx" });
    if (value.day) fs.renameSync(temp, file);
    else {
      try { fs.linkSync(temp, file); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function knownProjects(storageDir) {
  if (!storageDir) return [];
  const root = bucket(storageDir);
  let entries;
  try { entries = fs.readdirSync(root); } catch { return []; }
  return entries.flatMap((id) => {
    try {
      const p = read(path.join(root, id, "project.json"));
      return typeof p.name === "string" && typeof p.dir === "string" && path.isAbsolute(p.dir) ? [p] : [];
    } catch { return []; }
  });
}

function eventFile(event) {
  // Repeat refreshes in the same day share one file per session, even as the chat gets new messages.
  const dayOrTime = event.day || String(event.at);
  return `${dayOrTime}-${hash(event.type + event.id)}.json`;
}

function collect(storageDir, project, sessions, now = Date.now()) {
  const events = eventsFor(project, sessions, now);
  const current = new Map(events.map((e) => [eventFile(e), e]));
  let error = false;
  const result = () => [...current.values()].sort((a, b) => b.at - a.at).slice(0, MAX_VISIBLE);
  if (!storageDir || (!events.length && !fs.existsSync(bucket(storageDir)))) return { events: result(), error: false };
  try {
    const folder = path.join(bucket(storageDir), hash(normPath(project.dir)));
    if (events.length) {
      fs.mkdirSync(folder, { recursive: true });
      storeEvent(path.join(folder, "project.json"), { dir: project.dir, name: project.name });
      for (const [file, event] of current) {
        try { storeEvent(path.join(folder, file), event); } catch { error = true; }
      }
    }
    if (fs.existsSync(folder)) {
      // Filenames carry a date or epoch time, so read only the newest files on each refresh.
      const fileTime = (file) => file[4] === "-" ? Date.parse(file.slice(0, 10) + "T23:59:59.999") : Number(file.split("-")[0]);
      const files = fs.readdirSync(folder).filter((file) => file !== "project.json" && file.endsWith(".json"))
        .map((file) => ({ file, time: fileTime(file) })).filter(({ time }) => Number.isFinite(time))
        .sort((a, b) => b.time - a.time);
      const cutoff = (files[MAX_VISIBLE - 1]?.time || 0) - 25 * 3600e3;
      for (const { file, time } of files) {
        if (time < cutoff) break;
        if (current.has(file)) continue;
        try {
          const event = read(path.join(folder, file));
          if (Number.isFinite(event.at) && Number.isFinite(new Date(event.at).getTime())) current.set(file, event);
          else error = true;
        } catch { error = true; }
      }
    }
    return { events: result(), error };
  } catch {
    return { events: result(), error: true };
  }
}

function memoryFolder(storageDir, dir) {
  return path.join(bucket(storageDir), hash(normPath(dir)), "memory");
}

module.exports = { collect, knownProjects, memoryFolder };
