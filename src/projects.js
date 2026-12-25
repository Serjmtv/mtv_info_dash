// Project discovery, Git facts and the handoff status.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { normPath } = require("./activity");

const STAGES = ["идея", "разработка", "тест", "прод"];
const RECENT_MS = 14 * 864e5;

function contains(dir, candidate) {
  const parent = normPath(dir), child = normPath(candidate);
  const sep = parent.startsWith("/") ? "/" : "\\";
  return !!parent && !!child && (child === parent || child.startsWith(parent + sep));
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function hasGit(dir) {
  return fs.existsSync(path.join(dir, ".git"));
}

function isStatusFolder(dir) {
  return path.basename(dir).toLowerCase() === "docs" && !hasGit(dir) && !!findStatusFile(path.dirname(dir));
}

function hasProjectMarker(dir) {
  return hasGit(dir) || !!findStatusFile(dir) || ["AGENTS.md", "CLAUDE.md", "package.json", "pyproject.toml", "docker-compose.yml"].some((f) => fs.existsSync(path.join(dir, f)));
}

function listProjects(root, explicit = true) {
  const ws = path.join(root, "projects.code-workspace");
  try {
    const text = fs.readFileSync(ws, "utf8").replace(/^\uFEFF/, "")
      .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (part) => part.startsWith('"') ? part : " ")
      .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (part) => part === "," ? "" : part);
    return JSON.parse(text).folders.filter((f) => typeof f?.path === "string")
      .map((f) => ({ name: f.name || path.basename(f.path), dir: path.resolve(root, f.path) }));
  } catch {
    if (hasProjectMarker(root)) return [{ name: path.basename(root), dir: root }];
    try { return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, dir: path.join(root, e.name) }))
      .filter((p) => explicit || hasProjectMarker(p.dir)); }
    catch { return []; }
  }
}

function discoverProjects({ roots, explicit = false, workspaceFolders = [], sessions = [], knownProjects = [], home, storageDir, now = Date.now() }) {
  const found = new Map();
  const blocked = new Set([home, path.join(home, "Desktop"), path.join(home, "Documents"), ...roots].map(normPath));
  const add = (p) => {
    const key = normPath(p.dir);
    if (!found.has(key) && !contains(storageDir, p.dir) && isDirectory(p.dir)) found.set(key, p);
  };
  for (const root of roots) for (const p of listProjects(root, explicit)) add(p);
  const fixedList = explicit && roots.some((root) => fs.existsSync(path.join(root, "projects.code-workspace")));
  if (!explicit) {
    for (const p of knownProjects) if (!isStatusFolder(p.dir) && hasProjectMarker(p.dir)) add(p);
  }
  const seen = new Set();
  for (const cwd of fixedList ? [] : [
    ...workspaceFolders,
    ...sessions.filter((s) => !s.auto && s.last >= now - RECENT_MS).flatMap((s) => [s.cwd, ...(s.edits || [])]),
  ]) {
    if (!cwd || !path.isAbsolute(cwd) || contains(storageDir, cwd)) continue;
    if (explicit && !roots.some((root) => contains(root, cwd))) continue;
    let dir = path.normalize(cwd), fallback;
    while (dir !== path.dirname(dir)) {
      if (isStatusFolder(dir)) {
        dir = path.dirname(dir);
        continue;
      }
      const key = normPath(dir);
      if (blocked.has(key) || seen.has(key)) break;
      seen.add(key);
      if (found.has(key)) break;
      if (hasGit(dir) || findStatusFile(dir)) {
        fallback = dir;
        break;
      }
      if (!fallback && hasProjectMarker(dir)) fallback = dir;
      dir = path.dirname(dir);
    }
    if (fallback && (hasGit(fallback) || findStatusFile(fallback) || !matchProject(fallback, found.values()))) {
      add({ name: path.basename(fallback), dir: fallback });
    }
  }
  if (!explicit) {
    for (const dir of workspaceFolders) {
      if (blocked.has(normPath(dir)) || matchProject(dir, found.values()) || !isDirectory(dir)) continue;
      const children = listProjects(dir, false);
      if (children.length) children.forEach(add);
      else add({ name: path.basename(dir), dir });
    }
  }
  const opened = new Set(workspaceFolders.map((dir) => matchProject(dir, found.values())));
  return [...found.values()].map((p) => ({ ...p, opened: opened.has(p) }));
}

function activityFor(project, now = Date.now()) {
  const { statusAt, git, sessions, opened } = project;
  const last = Math.max(statusAt || 0, project.docsAt || 0, git?.modifiedAt || 0, Date.parse(git?.date) || 0, sessions[0]?.last || 0);
  return { last, active: !!opened || last >= now - RECENT_MS || git?.dirty > 0 };
}

function git(dir, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], { timeout: 5000, windowsHide: true }, (err, out) => resolve(err ? null : out.trimEnd()));
  });
}

async function gitInfo(dir) {
  if (!hasGit(dir)) return null;
  const [log, branch, status] = await Promise.all([
    git(dir, ["log", "-20", "--format=%H%x09%h%x09%cI%x09%s"]),
    git(dir, ["symbolic-ref", "--short", "HEAD"]),
    git(dir, ["--no-optional-locks", "status", "--porcelain=v1", "-z"]),
  ]);
  if (log == null && branch == null && status == null) return null;
  const commits = log ? log.split(/\r?\n/).map((line) => {
    const [oid, hash, date, ...subject] = line.split("\t");
    return { oid, hash, date, subject: subject.join("\t") };
  }) : [];
  let dirty = 0, modifiedAt = 0, latestFile;
  const files = [];
  const entries = (status || "").split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    dirty++;
    if (files.length < 20) files.push(entry.slice(3));
    if (dirty <= 500) {
      try {
        const file = entry.slice(3);
        const at = fs.lstatSync(path.join(dir, file)).mtimeMs;
        if (at > modifiedAt) { modifiedAt = at; latestFile = file; }
      } catch { /* deleted */ }
    }
    if (/[RC]/.test(entry.slice(0, 2))) i++; // -z gives the old path separately
  }
  return { ...commits[0], commits, branch: branch || (commits.length ? "detached HEAD" : ""), dirty: status == null ? null : dirty, modifiedAt: Math.floor(modifiedAt), latestFile, files };
}

function findStatusFile(dir) {
  for (const name of ["STATUS.md", "PROGRESS.md"]) {
    for (const parent of [path.join(dir, "docs"), dir]) {
      const file = path.join(parent, name);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// Reads the STATUS.md format from the project-handoff skill: frontmatter + «Сейчас», «Дальше», «Блокеры».
function parseStatus(text) {
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const field = (name) => {
    const m = front && new RegExp(`^${name}:[ \\t]*(.+)$`, "m").exec(front[1]);
    return m ? m[1].trim() : null;
  };
  const body = text.replace(/<!--[\s\S]*?-->/g, "");
  const section = (title) => {
    const m = new RegExp(`^##[ \\t]+${title}:?[ \\t]*\\r?$([\\s\\S]*?)(?=^##?\\s|(?![\\s\\S]))`, "im").exec(body);
    if (!m) return [];
    return m[1].split("\n")
      .map((l) => l.trim().replace(/^(?:[-*]|\d+\.)(?:\s+|$)/, "").replace(/\*\*/g, "").trim())
      .filter((l) => l && !/^\[[xх]\]/i.test(l))
      .map((l) => l.replace(/^\[ \]\s*/, ""));
  };
  const stage = field("stage");
  const now = section("Сейчас");
  const summary = /^\s*(?:\*\*)?Статус\s*[:—–-]\s*(.+)$/im.exec(body);
  if (!now.length && summary) now.push(summary[1].replace(/\*\*/g, "").trim());
  const agentMatch = now.map((l) => /\[(Claude|Codex)\]/i.exec(l)).find(Boolean);
  return {
    stage: STAGES.includes(stage) ? stage : stage || null,
    updated: field("updated"),
    state: field("status"),
    backup: field("backup") || /^(?:[-*]\s+)?Резервная копия[^\r\n:—]*[:—]\s*\x60([^\x60\r\n]+)\x60/im.exec(body)?.[1],
    result: section("Результат")[0] || section("Сделано")[0] || summary?.[1].replace(/\*\*/g, "").trim(),
    checks: section("Проверки"),
    decisions: section("Решения"),
    repository: /^(?:[-*]\s+)?Рабочий репозиторий\s*:?\s*\x60([^\x60\r\n]+)\x60/im.exec(body)?.[1],
    now,
    next: section("Дальше"),
    blockers: section("Блокеры").filter((b) => !/^(?:нет|отсутствуют|[-—])\.?$/i.test(b)),
    agent: agentMatch ? agentMatch[1].toLowerCase() : null,
  };
}

async function loadProjects(input) {
  const list = typeof input === "string" ? listProjects(input) : input;
  const loaded = await Promise.all(list.map(async (p) => {
    const statusFile = findStatusFile(p.dir);
    let status = null, statusAt = 0;
    if (statusFile) {
      try {
        status = parseStatus(fs.readFileSync(statusFile, "utf8"));
        statusAt = fs.statSync(statusFile).mtimeMs;
      } catch { /* retry on the next refresh */ }
    }
    return { ...p, statusFile, status, statusAt, git: await gitInfo(p.dir) };
  }));
  // A handoff can live outside the repository it explicitly names. Resolve it only
  // against known projects and never follow a path supplied by a Markdown file.
  const handoffs = [];
  for (const p of loaded) {
    const repo = p.status?.repository;
    if (!repo || path.basename(p.statusFile).toLowerCase() !== "progress.md") continue;
    const named = normPath(repo.replace(/[\\/]/g, path.sep));
    const matches = loaded.filter(({ dir }) => normPath(dir) === named || normPath(dir).endsWith(path.sep + named));
    if (matches.length !== 1 || matches[0] === p) continue;
    handoffs.push({ target: matches[0], status: p.status, statusFile: p.statusFile, statusAt: p.statusAt });
    p.redirectedStatusAt = Math.floor(p.statusAt);
    Object.assign(p, { status: null, statusFile: null, statusAt: 0 });
  }
  for (const { target, ...handoff } of handoffs.sort((a, b) => b.statusAt - a.statusAt)) {
    if (!target.statusFile) Object.assign(target, handoff);
  }
  for (const p of loaded) {
    p.docs = readDocuments(p);
    p.docsAt = Math.max(0, ...Object.values(p.docs).map(d => d.at));
  }
  return loaded;
}

function parseTasks(text) {
  const tasks = [];
  let fence = "";
  const lines = text.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, "")).split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xх])\]\s+(.+)/i.exec(line);
    if (!item) continue;
    const title = item[2].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|\x60/g, "").trim();
    if (title) tasks.push({ line: index, done: item[1] !== " ", title });
  }
  return tasks;
}

function readDocuments(p) {
  const docs = {};
  const dirs = [path.join(p.dir, "docs"), p.dir];
  if (p.statusFile) dirs.push(path.dirname(p.statusFile));
  for (const name of ["TASKS", "DECISIONS", "CHANGELOG", "HANDOFF"]) {
    for (const dir of new Set(dirs)) {
      if (p.redirectedStatusAt && name === "TASKS" && dir === path.join(p.dir, "docs")) continue;
      const file = path.join(dir, name + ".md");
      if (!fs.existsSync(file)) continue;
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
        const text = fs.readFileSync(file, "utf8");
        const at = Math.floor(stat.mtimeMs);
        if (name === "TASKS") docs[name] = { file, at, tasks: parseTasks(text) };
        else {
          const lines = text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/).map(s => s.trim())
            .filter(s => s && !/^(?:#|---|\x60\x60\x60)/.test(s)).slice(0, 4)
            .map(s => s.replace(/^[-*]\s+/, "").slice(0, 240));
          docs[name] = { file, at, lines };
        }
      } catch { docs[name] = { file, at: 0, error: true }; }
      break;
    }
  }
  if (!docs.TASKS && p.statusFile && p.status) {
    try {
      const tasks = parseTasks(fs.readFileSync(p.statusFile, "utf8"));
      if (tasks.length) docs.TASKS = { file: p.statusFile, at: Math.floor(p.statusAt), tasks };
    } catch { /* a later refresh will pick up a file being replaced */ }
  }
  return docs;
}

// Longest project path that contains cwd; null when the session ran outside every project.
function matchProject(cwd, projects) {
  let best = null;
  for (const p of projects) {
    if (contains(p.dir, cwd) && (!best || normPath(p.dir).length > normPath(best.dir).length)) best = p;
  }
  return best;
}

// Recognise Desktop/X -> Desktop/ПРОЕКТЫ/X only when the old folder is gone.
function matchHistory(cwd, projects, roots, home) {
  const direct = matchProject(cwd, projects);
  if (direct || !cwd || !path.isAbsolute(cwd)) return direct;
  const desktop = path.join(home, "Desktop");
  if (!contains(desktop, cwd)) return null;
  const [name] = path.relative(desktop, cwd).split(path.sep);
  if (!name || name.startsWith(".") || fs.existsSync(path.join(desktop, name))) return null;
  const matches = projects.filter((p) => roots.some((root) =>
    normPath(path.dirname(root)) === normPath(desktop) && normPath(path.join(root, name)) === normPath(p.dir)));
  return matches.length === 1 ? matches[0] : null;
}

function editedProject(session, projects) {
  const matches = new Set();
  for (const dir of session.edits || []) {
    const project = matchProject(dir, projects);
    if (project) matches.add(project);
    if (matches.size > 1) return null;
  }
  return matches.values().next().value || null;
}

const STATUS_TEMPLATE = `---
stage: разработка
updated: {{now}}
---

# Статус

## Сейчас

## Дальше

1.

## Блокеры

`;

module.exports = { listProjects, discoverProjects, activityFor, loadProjects, parseStatus, parseTasks, matchProject, matchHistory, editedProject, contains, gitInfo, STAGES, STATUS_TEMPLATE, RECENT_MS };
