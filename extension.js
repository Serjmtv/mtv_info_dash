// Tokens: remaining Claude Code / Codex limits, token usage and project status inside VS Code.
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const limits = require("./src/limits");
const activity = require("./src/activity");
const projects = require("./src/projects");
const format = require("./src/format");
const html = require("./src/html");
const chats = require("./src/chats");
const journal = require("./src/journal");
const memory = require("./src/memory");

const NAMES = { claude: "Claude", codex: "Codex" };
// What to do when automatic refresh is off or fails
const HINTS = {
  claude: "Обновить: /usage в Claude Code.",
  codex: "Цифры обновятся при следующем запросе Codex.",
};
const STALE_MS = 30 * 60 * 1000;

let state = { claude: null, codex: null, projects: [], scan: { sessions: [], usage: [] }, at: 0 };
const listeners = new Set();
let storageDir = null; // cwd of the refreshers, so they never land in a project's history
let preferences;
let history = {};

const preferenceKey = (dir) => "tokens.project." + activity.normPath(dir);
function visibility(p) {
  const mode = preferences?.get(preferenceKey(p.dir)) || "auto";
  const paused = ["paused", "done"].includes(p.memory?.state.key);
  return { mode, active: mode === "auto" ? p.active && !paused : mode === "pin" };
}

// Background refresh through each agent's own official binary: no model call, and we never touch its credentials.
// claude: `claude -p /usage` rewrites ~/.claude.json; codex: its app-server answers with the account's limits.
const auto = {
  claude: {
    via: "Claude CLI", setting: "claudeRefreshMinutes", find: findClaudeExe, exe: null, attemptAt: 0, running: false, failed: false,
    run: (exe) => limits.refreshClaudeUsage(exe, storageDir),
  },
  codex: {
    via: "Codex", setting: "codexRefreshMinutes", find: findCodexExe, exe: null, attemptAt: 0, running: false, failed: false,
    result: null, fetchedAt: 0, pid: null, // last answer, and the pid of the last refresher, which is not a chat
    run: async (exe) => {
      const res = await limits.fetchCodexLimits(exe, storageDir, (pid) => { auto.codex.pid = pid; });
      if (!limits.codexFromServer(res, Date.now())) return false;
      Object.assign(auto.codex, { result: res, fetchedAt: Date.now() });
      return true;
    },
  },
};

// The CLI bundled with the official Claude Code extension; null when that extension is missing.
function findClaudeExe() {
  const ext = vscode.extensions.getExtension("anthropic.claude-code");
  if (!ext) return null;
  const exe = path.join(ext.extensionPath, "resources", "native-binary", process.platform === "win32" ? "claude.exe" : "claude");
  return fs.existsSync(exe) ? exe : null;
}

// The binary bundled with the official Codex extension, in bin/<platform>/; null when that extension is missing.
function findCodexExe() {
  const ext = vscode.extensions.getExtension("openai.chatgpt");
  if (!ext) return null;
  const bin = path.join(ext.extensionPath, "bin");
  const name = process.platform === "win32" ? "codex.exe" : "codex";
  try {
    for (const dir of fs.readdirSync(bin)) {
      const exe = path.join(bin, dir, name);
      if (fs.existsSync(exe)) return exe;
    }
  } catch {}
  return null;
}

function refreshHint(agent, cfg) {
  const a = auto[agent], minutes = cfg[a.setting];
  if (a.failed) return `Автообновление через ${a.via} не удалось. ${HINTS[agent]}`;
  return a.exe && minutes ? `Обновляется само раз в ${minutes} мин.` : HINTS[agent];
}

function config() {
  const c = vscode.workspace.getConfiguration("tokens");
  const root = c.get("projectsRoot")?.trim();
  return {
    roots: root ? [path.resolve(root)] : ["ПРОЕКТЫ", "PROJECTS"].map((name) => path.join(limits.HOME, "Desktop", name)),
    explicit: !!root,
    warn: c.get("warnPercent"),
    critical: c.get("criticalPercent"),
    notify: c.get("notifications"),
    claudeRefreshMinutes: c.get("claudeRefreshMinutes"),
    codexRefreshMinutes: c.get("codexRefreshMinutes"),
  };
}

// --- view model shared by status bar, sidebar and dashboard ---

function windowModel(w, label, cfg, now, observedAt, stale) {
  if (!w) return null;
  const pct = Math.round(w.usedPercent);
  const sev = limits.severity(pct, cfg.warn, cfg.critical);
  const spent = pct >= 100;
  const word = spent ? "исчерпан" : { warning: "мало", critical: "почти исчерпан" }[sev] || "";
  let resetShort, resetLong;
  if (w.reset) { resetShort = "сброшен"; resetLong = "Время сброса прошло"; }
  else if (!w.resetsAt) { resetShort = "не начато"; resetLong = "Окно ещё не начато"; }
  else { resetShort = "до " + format.when(w.resetsAt, now); resetLong = `Сброс ${format.when(w.resetsAt, now)} · ${format.until(w.resetsAt, now)}`; }
  let note = spent ? "Лимит исчерпан" : sev === "good" ? "" : sev === "warning" ? "Мало запаса" : "Почти исчерпан";
  // the pace of an old snapshot says nothing about now, and its forecast may already lie in the past
  const out = stale || spent ? null : limits.runsOutAt(w, observedAt);
  const runsOut = !!out && out > now;
  if (runsOut) note = `При таком темпе закончится ${format.until(out, now)}`;
  else if (!out && !spent && !stale && w.resetsAt && w.pacePerHour > 0) note = "При таком темпе хватит до сброса";
  // noteSev colours only the forecast line; sev stays tied to the percent for the bar and notifications.
  // Compare elapsed time with the percentage spent.
  const spanMs = label === "Неделя" ? 7 * 864e5 : 5 * 3600e3;
  return { label, pct, remaining: Math.max(0, Math.min(100, 100 - pct)), sev, noteSev: runsOut && sev === "good" ? "warning" : sev, word, resetShort, resetLong, resetsAt: w.resetsAt, spanMs, note, runsOut };
}

function agentModel(agent, cfg, now) {
  const l = state[agent];
  const stale = !!l && now - l.observedAt > STALE_MS;
  const windows = l ? [windowModel(l.fiveHour, "5 часов", cfg, now, l.observedAt, stale), windowModel(l.week, "Неделя", cfg, now, l.observedAt, stale)].filter(Boolean) : [];
  return {
    agent,
    working: state.scan.sessions.filter(s => s.agent === agent && chats.isWorking(s, now)).length,
    name: NAMES[agent],
    plan: l && l.plan ? l.plan.charAt(0).toUpperCase() + l.plan.slice(1) : "",
    observed: l ? format.when(l.observedAt, now) : "",
    stale,
    hint: !l ? "Нет данных. " + refreshHint(agent, cfg) : stale ? "Данные старше 30 минут. " + refreshHint(agent, cfg) : "",
    refreshing: auto[agent].running,
    windows,
  };
}

function lastDays(n, now) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now - i * 864e5);
    out.push({ key: activity.dayOf(d.getTime()), label: `${d.getDate()} ${format.MONTHS[d.getMonth()]}` });
  }
  return out;
}

function projectFor(cwd, agent, id) {
  const p = state.bySession?.get(`${agent}:${id}`) || state.byCwd?.get(activity.normPath(cwd));
  return p ? { projectId: p.dir, project: p.name, outside: false } : { projectId: null, project: "Вне проектов", outside: true };
}

function dashboardModel() {
  const cfg = config(), now = Date.now();
  const opened = openChats(now);
  const models = ["claude", "codex"].map((a) => agentModel(a, cfg, now));
  const openClaude = new Set(opened.filter((c) => c.agent === "claude").map((c) => c.sessionId));
  return {
    type: "data",
    limits: models,
    recommendation: limits.recommendation(models),
    synced: state.at ? format.when(state.at, now) : "",
    days: lastDays(30, now),
    usage: state.scan.usage.map((u) => ({ day: u.day, agent: u.agent, tokens: u.tokens, ...projectFor(u.cwd, u.agent, u.id) })),
    projects: state.projects.map((p) => ({
      name: p.name,
      dir: p.dir,
      statusFile: p.statusFile,
      status: p.status && { ...p.status, source: path.basename(p.statusFile), observed: format.ago(p.statusAt, now) },
      git: p.git && {
        hash: p.git.hash, date: format.date(p.git.date), subject: p.git.subject, dirty: p.git.dirty, branch: p.git.branch,
        latestFile: p.git.modifiedAt === p.last ? p.git.latestFile : null,
        latestCommit: Date.parse(p.git.date) === p.last,
      },
      ...visibility(p),
      memory: p.memory,
      documents: Object.keys(p.docs),
      count: p.sessions.length,
      opened: p.opened,
      last: format.ago(p.last, now),
      recent: p.sessions[0] && { agent: p.sessions[0].agent, title: p.sessions[0].title, last: format.ago(p.sessions[0].last, now) },
      journal: p.journal.events.map((e) => ({ ...e, when: format.when(e.at, now), text: memory.eventText(e) })),
      journalError: p.journal.error,
      chats: p.sessions.map((s) => ({
        agent: s.agent, id: s.id, title: s.title || "Без названия", last: format.ago(s.last, now),
        open: s.agent === "claude" && openClaude.has(s.id), working: chats.isWorking(s, now),
      })),
    })),
    chats: opened.map((c) => ({
      agent: c.agent, pid: c.pid, id: c.sessionId, title: c.title, working: c.working, threads: c.threads,
      project: c.cwd ? projectFor(c.cwd, c.agent, c.sessionId).project : "",
      started: format.when(c.startedAt, now), last: c.last ? format.ago(c.last, now) : "",
    })),
  };
}

function openChats(now = Date.now()) {
  return chats.describeChats(state.procs || [], state.scan.sessions, now);
}

// --- refresh ---

// Codex: whichever is fresher, its logs on this machine or the app-server's last answer.
function readLimits() {
  state.claude = limits.readClaude();
  let fromLogs = null;
  try { fromLogs = limits.readCodex(); } catch {}
  state.codex = limits.newest(fromLogs, limits.codexFromServer(auto.codex.result, auto.codex.fetchedAt));
  const before = JSON.stringify(history);
  for (const agent of ["claude", "codex"]) limits.sampleUsage(state[agent], history);
  if (preferences && before !== JSON.stringify(history)) preferences.update("tokens.usageHistory", history);
}

async function refreshState(force) {
  const cfg = config();
  readLimits();
  autoRefresh("claude", cfg, force);
  autoRefresh("codex", cfg, force);
  const scan = activity.scan(), now = Date.now();
  const candidates = projects.discoverProjects({
    roots: cfg.roots, explicit: cfg.explicit, sessions: scan.sessions, now,
    home: limits.HOME, storageDir, knownProjects: journal.knownProjects(storageDir),
    workspaceFolders: (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath),
  });
  const [list, procs] = await Promise.all([projects.loadProjects(candidates), chats.listAgentProcesses()]);
  const byCwd = new Map(), bySession = new Map();
  for (const p of list) p.sessions = [];
  for (const cwd of [...scan.sessions.map((s) => s.cwd), ...scan.usage.map((u) => u.cwd)]) {
    const key = activity.normPath(cwd);
    if (!byCwd.has(key)) byCwd.set(key, projects.matchHistory(cwd, list, cfg.roots, limits.HOME));
  }
  for (const s of scan.sessions) {
    if (s.auto || !s.id) continue;
    const key = `${s.agent}:${s.id}`;
    const p = projects.editedProject(s, list) || byCwd.get(activity.normPath(s.cwd));
    if (p && !bySession.has(key)) {
      p.sessions.push(s);
      bySession.set(key, p);
    }
  }
  const overlaps = memory.conflicts(scan.sessions, now);
  for (const p of list) {
    Object.assign(p, projects.activityFor(p, now));
    p.journal = journal.collect(storageDir, p, p.sessions, now);
    p.journal.events = p.journal.events.filter((e) => {
      if (e.type === "status" && e.at === p.redirectedStatusAt) return false;
      const owner = e.sessionId && bySession.get(`${e.agent}:${e.sessionId}`);
      return !owner || owner === p;
    });
    const reviewed = preferences?.get("tokens.reviewed." + activity.normPath(p.dir), {}) || {};
    p.memory = memory.describe(p, now, reviewed, overlaps.filter(file => projects.matchProject(file, list) === p));
    try { memory.sync(storageDir, p); } catch { p.journal.error = true; }
  }
  list.sort((a, b) => b.last - a.last || a.name.localeCompare(b.name, "ru"));
  state = { ...state, at: Date.now(), scan, projects: list, byCwd, bySession, procs: procs.filter((p) => p.pid !== auto.codex.pid) };
  for (const fn of listeners) fn();
}

let refreshing = null, pending = false, forcePending = false;
function refresh(force = false) {
  pending = true;
  forcePending ||= force === true;
  if (!refreshing) {
    refreshing = Promise.resolve().then(async () => {
      while (pending) {
        const runNow = forcePending;
        pending = forcePending = false;
        await refreshState(runNow);
      }
    }).finally(() => { refreshing = null; });
  }
  return refreshing;
}

// Runs in the background: the status bar shows the old snapshot until the agent has answered.
function autoRefresh(agent, cfg, force) {
  const a = auto[agent];
  // the extension's folder name carries its version, so re-resolve after it updates
  if (a.exe && !fs.existsSync(a.exe)) a.exe = a.find();
  const interval = (cfg[a.setting] || 0) * 60 * 1000;
  if (!a.exe || a.running) return;
  if (!(force && interval) && !limits.needsRefresh(state[agent], Date.now(), interval, a.attemptAt)) return;
  a.running = true;
  a.attemptAt = Date.now();
  for (const fn of listeners) fn(); // show the spinner: Claude's CLI takes 5–9 s, Codex about 1 s
  a.run(a.exe).then((ok) => {
    a.running = false;
    a.failed = !ok;
    readLimits();
    for (const fn of listeners) fn();
  });
}

// --- status bar ---

function createStatusBar(context) {
  const items = {};
  for (const [i, agent] of ["claude", "codex"].entries()) {
    const item = vscode.window.createStatusBarItem(`tokens.${agent}`, vscode.StatusBarAlignment.Right, 100 - i);
    item.name = `Tokens: ${NAMES[agent]}`;
    item.command = "tokens.openDashboard";
    item.show();
    items[agent] = item;
    context.subscriptions.push(item);
  }
  return () => {
    const cfg = config(), now = Date.now();
    for (const agent of ["claude", "codex"]) {
      const m = agentModel(agent, cfg, now), item = items[agent];
      const parts = m.windows.map((w) => `${w.label === "Неделя" ? "7д" : "5ч"} ${w.remaining}%`);
      const icon = m.refreshing ? "$(sync~spin)" : parts.length ? "$(dashboard)" : "$(question)";
      item.text = parts.length ? `${icon} ${m.name} ${parts.join(" · ")}` : `${icon} ${m.name} —`;
      const sev = m.windows.reduce((s, w) => (w.sev === "critical" || (w.sev === "warning" && s !== "critical") ? w.sev : s), "good");
      item.backgroundColor = sev === "critical" ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : sev === "warning" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
      const md = new vscode.MarkdownString(`**${m.name}${m.plan ? " · " + m.plan : ""} · остаток лимита**\n\n`);
      md.isTrusted = { enabledCommands: ["tokens.openDashboard", "tokens.refresh"] };
      if (m.windows.length) {
        md.appendMarkdown("| | | |\n|---|---|---|\n");
        for (const w of m.windows) md.appendMarkdown(`| ${w.label} | **${w.remaining}%** | ${w.resetLong} |\n`);
      }
      md.appendMarkdown(`\n${m.observed ? "Обновлено " + m.observed + ". " : ""}${m.hint}\n\n[Открыть дашборд](command:tokens.openDashboard) · [Обновить](command:tokens.refresh)`);
      item.tooltip = md;
    }
  };
}

// --- notifications: once per threshold per limit window ---

function createNotifier(context) {
  return () => {
    const cfg = config();
    if (!cfg.notify) return;
    const seen = context.globalState.get("tokens.notified", {});
    let changed = false;
    for (const agent of ["claude", "codex"]) {
      for (const w of agentModel(agent, cfg, Date.now()).windows) {
        if (!w.resetsAt || (w.sev !== "warning" && w.sev !== "critical")) continue;
        const key = `${agent}:${w.label}:${w.resetsAt}`;
        const level = w.sev === "critical" ? 2 : 1;
        if ((seen[key] || 0) >= level) continue;
        seen[key] = level;
        changed = true;
        const msg = `${NAMES[agent]}: ${w.label === "Неделя" ? "недельный лимит" : "лимит на 5 часов"} использован на ${w.pct}%. ${w.resetLong}.`;
        vscode.window.showWarningMessage(msg, "Открыть дашборд").then((pick) => pick && vscode.commands.executeCommand("tokens.openDashboard"));
      }
    }
    // A window we warned about has reset: say so once, then forget it.
    for (const k of Object.keys(seen)) {
      const [agent, label, resetsAt] = k.split(":");
      if (Number(resetsAt) > Date.now()) continue;
      delete seen[k];
      changed = true;
      vscode.window.showInformationMessage(`${NAMES[agent]}: ${label === "Неделя" ? "недельный лимит" : "лимит на 5 часов"} сброшен.`);
    }
    if (changed) context.globalState.update("tokens.notified", seen);
  };
}

// --- trees ---

class ProjectsTree {
  constructor() { this.emitter = new vscode.EventEmitter(); this.onDidChangeTreeData = this.emitter.event; }
  update() { this.emitter.fire(); }
  getTreeItem(e) { return e; }
  getChildren(parent) {
    if (!parent) {
      return state.projects.filter((p) => visibility(p).active).map((p) => {
        const s = p.status;
        const item = new vscode.TreeItem(p.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.description = [p.memory.state.label, p.sessions[0] && NAMES[p.sessions[0].agent]].filter(Boolean).join(" · ");
        item.iconPath = new vscode.ThemeIcon("folder");
        item.contextValue = s ? "project" : "project-nostatus";
        item.tooltip = p.dir;
        item.project = p;
        if (p.statusFile) item.command = { command: "tokens.openStatus", title: "Открыть " + path.basename(p.statusFile), arguments: [p.statusFile] };
        return item;
      });
    }
    const p = parent.project, s = p.status, out = [];
    const leaf = (label, icon, description) => { const i = new vscode.TreeItem(label); i.iconPath = new vscode.ThemeIcon(icon); if (description) i.description = description; return i; };
    if (s) {
      for (const n of s.now) out.push(leaf(n, "play"));
      if (s.next[0]) out.push(leaf("Дальше: " + s.next[0], "arrow-right"));
      for (const b of s.blockers) out.push(leaf("Блокер: " + b, "circle-slash"));
    } else {
      const c = leaf("Создать STATUS.md по шаблону", "new-file");
      c.command = { command: "tokens.createStatus", title: "Создать STATUS.md", arguments: [p.dir] };
      out.push(c);
    }
    if (p.git) out.push(leaf([p.git.branch, p.git.hash, p.git.date && format.date(p.git.date)].filter(Boolean).join(" · "), "git-branch", p.git.dirty == null ? "" : p.git.dirty ? `${p.git.dirty} изм.` : "чисто"));
    else out.push(leaf("нет git-репозитория", "git-branch"));
    return out;
  }
}

class ActivityTree {
  constructor() { this.emitter = new vscode.EventEmitter(); this.onDidChangeTreeData = this.emitter.event; }
  update() { this.emitter.fire(); }
  getTreeItem(e) { return e; }
  getChildren() {
    return state.scan.sessions.filter((s) => !s.auto && s.id).slice(0, 15).map((s) => {
      const item = new vscode.TreeItem(s.title || "(без названия)");
      const where = projectFor(s.cwd, s.agent, s.id);
      item.description = `${NAMES[s.agent]}${s.auto ? " · авто" : ""} · ${format.when(s.last)}`;
      item.tooltip = `${NAMES[s.agent]} · ${where.project}\n${s.cwd}\nПоследняя активность: ${new Date(s.last).toLocaleString("ru-RU")}`;
      item.iconPath = new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor(s.agent === "claude" ? "charts.orange" : "charts.blue"));
      return item;
    });
  }
}

// --- webviews ---

const nonce = () => crypto.randomBytes(16).toString("base64");
const ALLOWED = new Set(["tokens.refresh", "tokens.openStatus", "tokens.createStatus", "tokens.stopAllChats", "tokens.openChat", "tokens.projectVisibility", "tokens.projectAction"]);

let mediaUri = null; // set in activate: the React bundle lives in media/
function wire(webview, build) {
  webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
  const asset = (name) => webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, name)).toString();
  webview.html = build({ nonce: nonce(), cspSource: webview.cspSource, scriptUri: asset("webview.js"), styleUri: asset("webview.css") });
  const post = () => {
    if (build === html.limitsView) {
      const now = Date.now(), cfg = config();
      return webview.postMessage({ type: "data", limits: ["claude", "codex"].map(a => agentModel(a, cfg, now)) });
    }
    return webview.postMessage(dashboardModel());
  };
  const sub = webview.onDidReceiveMessage((m) => {
    if (m.type === "ready") post();
    if (m.type === "command" && ALLOWED.has(m.command)) vscode.commands.executeCommand(m.command, ...(m.args || []));
  });
  listeners.add(post);
  return { dispose() { listeners.delete(post); sub.dispose(); } };
}

let panel = null;
function openDashboard(context) {
  if (!refreshing && Date.now() - state.at > 15000) refresh();
  if (panel) { panel.reveal(); return; }
  panel = vscode.window.createWebviewPanel("tokens.dashboard", "Tokens: дашборд", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "gauge.svg");
  const w = wire(panel.webview, html.dashboard);
  panel.onDidDispose(() => { w.dispose(); panel = null; });
}

// --- commands ---

// Brings up a chat in its own extension (D-014): Claude by command, Codex by its deep link to /local/<thread>.
async function openChat(agent, id) {
  if (!id) return;
  try {
    if (agent === "claude") await vscode.commands.executeCommand("claude-vscode.editor.open", id);
    else await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://openai.chatgpt/local/${id}`));
  } catch (e) {
    vscode.window.showErrorMessage(`Не удалось открыть чат ${NAMES[agent] || agent}: ${e.message}. Проверьте, что расширение ${agent === "claude" ? "Claude Code" : "Codex"} установлено и включено.`);
  }
}

// Ends every open Claude Code / Codex chat process after a modal confirmation (D-013).
async function stopAllChats() {
  await refresh(); // act on the current processes, not the last minute's picture
  const list = openChats();
  if (!list.length) { vscode.window.showInformationMessage("Открытых чатов Claude и Codex нет."); return; }
  const detail = list.map((c) => `• ${NAMES[c.agent]}: ${c.title}${c.working ? " (работает сейчас)" : ""}`).join("\n")
    + "\n\nИдущие ответы прервутся. История сохранится: чат Claude можно продолжить из списка прошлых сессий, Codex может попросить перезагрузить окно.";
  const pick = await vscode.window.showWarningMessage(`Остановить все открытые чаты (${list.length})?`, { modal: true, detail }, "Остановить все");
  if (pick !== "Остановить все") return;
  const stopped = await chats.stopProcesses(list.map((c) => c.pid));
  vscode.window.showInformationMessage(stopped === list.length ? `Остановлено чатов: ${stopped}.` : `Остановлено ${stopped} из ${list.length}: остальные уже завершились или не дали себя остановить.`);
  refresh();
}

async function projectAction(dir, action, arg, detail) {
  const project = state.projects.find(p => p.dir === dir);
  if (!project) return;
  try {
    if (action === "folder") return await vscode.commands.executeCommand("tokens.openProjectWindow", { project });
    if (action === "review") {
      const event = project.memory.alerts.find(a => a.at === arg && a.kind === detail && ["review", "waiting", "changes"].includes(a.kind));
      if (!event) return;
      const key = "tokens.reviewed." + activity.normPath(dir);
      const previous = preferences.get(key, {});
      await preferences.update(key, { ...previous, [event.kind]: Math.max(event.at, previous[event.kind] || 0) });
      return await refresh();
    }
    if (action === "document") {
      const source = project.docs[arg];
      if (!source?.file) return;
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(source.file));
      const line = detail;
      if (Number.isInteger(line) && line >= 0 && line < editor.document.lineCount) {
        const range = editor.document.lineAt(line).range;
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
      return;
    }
    if (action === "memory" && ["STATUS", "DECISIONS", "CHANGELOG", "TASKS", "HANDOFF"].includes(arg)) {
      const uri = vscode.Uri.from({ scheme: "tokens-memory", path: "/" + arg + ".md", query: dir });
      return await vscode.window.showTextDocument(uri, { preview: true });
    }
    if (action !== "handoff" || !["claude", "codex", "copy"].includes(arg)) return;
    const text = memory.documents(project).HANDOFF;
    await vscode.env.clipboard.writeText(text);
    if (arg === "copy") {
      vscode.window.showInformationMessage("Контекст проекта скопирован.");
      return;
    }
    const command = arg === "claude" ? "claude-vscode.newConversation" : "chatgpt.newCodexPanel";
    try {
      await vscode.commands.executeCommand(command);
      vscode.window.showInformationMessage("Контекст скопирован. Вставьте его в новый чат " + NAMES[arg] + " через Ctrl+V.");
    } catch {
      vscode.window.showWarningMessage("Контекст скопирован. Не удалось открыть " + NAMES[arg] + ". Проверьте расширение агента.");
    }
  } catch (e) {
    vscode.window.showErrorMessage("Tokens · " + e.message);
  }
}

async function createStatus(dir) {
  if (!state.projects.some(p => p.dir === dir)) return;
  const target = fs.existsSync(path.join(dir, "docs")) ? path.join(dir, "docs", "STATUS.md") : path.join(dir, "STATUS.md");
  if (fs.existsSync(target)) return vscode.window.showTextDocument(vscode.Uri.file(target));
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  const stamp = `${activity.dayOf(d.getTime())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  try { fs.writeFileSync(target, projects.STATUS_TEMPLATE.replace("{{now}}", stamp), { flag: "wx" }); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
  await vscode.window.showTextDocument(vscode.Uri.file(target));
  refresh();
}

function activate(context) {
  preferences = context.globalState;
  history = preferences.get("tokens.usageHistory", {});
  auto.claude.exe = findClaudeExe();
  auto.codex.exe = findCodexExe();
  storageDir = context.globalStorageUri.fsPath;
  mediaUri = vscode.Uri.joinPath(context.extensionUri, "media");
  fs.mkdirSync(storageDir, { recursive: true });
  const updateBar = createStatusBar(context);
  const notify = createNotifier(context);
  const projectsTree = new ProjectsTree();
  const activityTree = new ActivityTree();
  const memoryChanges = new vscode.EventEmitter();
  context.subscriptions.push(memoryChanges, vscode.workspace.registerTextDocumentContentProvider("tokens-memory", {
    onDidChange: memoryChanges.event,
    provideTextDocumentContent(uri) {
      const project = state.projects.find(p => p.dir === uri.query);
      return project ? memory.documents(project)[path.basename(uri.path, ".md")] || "" : "";
    },
  }));
  listeners.add(() => {
    for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === "tokens-memory") memoryChanges.fire(doc.uri);
  });
  listeners.add(updateBar);
  listeners.add(notify);
  listeners.add(() => projectsTree.update());
  listeners.add(() => activityTree.update());

  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg("tokens.refresh", () => refresh(true));
  reg("tokens.openDashboard", () => openDashboard(context));
  reg("tokens.projectAction", projectAction);
  reg("tokens.projectVisibility", async (dir, mode) => {
    if (!state.projects.some((p) => p.dir === dir) || !["pin", "hide", "auto", "archive"].includes(mode)) return;
    await preferences.update(preferenceKey(dir), mode === "auto" ? undefined : mode);
    for (const fn of listeners) fn();
  });
  reg("tokens.openStatus", (file) => vscode.window.showTextDocument(vscode.Uri.file(file)));
  reg("tokens.createStatus", (arg) => createStatus(arg && arg.project ? arg.project.dir : arg));
  reg("tokens.openProjectWindow", (item) => vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(item.project.dir), { forceNewWindow: true }));
  reg("tokens.stopAllChats", stopAllChats);
  reg("tokens.openChat", openChat);
  reg("tokens.openTerminal", (item) => vscode.window.createTerminal({ name: item.project.name, cwd: item.project.dir }).show());

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("tokens.projects", projectsTree),
    vscode.window.registerTreeDataProvider("tokens.activity", activityTree),
    vscode.window.registerWebviewViewProvider("tokens.limits", { resolveWebviewView(view) { const w = wire(view.webview, html.limitsView); view.onDidDispose(() => w.dispose()); } }),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("tokens") && refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => refresh()),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "file" && /^(?:(?:STATUS|PROGRESS|TASKS|HANDOFF|DECISIONS|CHANGELOG)\.md|projects\.code-workspace)$/i.test(path.basename(doc.uri.fsPath))) refresh();
    }),
  );

  // Logs grow while agents work; a minute is fresh enough for limits measured in hours.
  const timer = setInterval(refresh, 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  refresh();
}

function deactivate() {}

// _internals: for test/preview.js, which renders the dashboard outside VS Code.
module.exports = { activate, deactivate, _internals: { refresh, dashboardModel } };
