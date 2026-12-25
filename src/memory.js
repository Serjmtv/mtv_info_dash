const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { contains, RECENT_MS } = require("./projects");
const { normPath } = require("./activity");
const { isWorking, ACTIVE_MS } = require("./chats");
const { memoryFolder } = require("./journal");

const agents = { claude: "Claude", codex: "Codex" };
const checks = { tests: "Тесты", build: "Сборка" };
const stamp = at => new Date(at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });

function conflicts(sessions, now) {
  const files = new Map(), matches = new Set();
  for (const s of sessions) {
    if (!isWorking(s, now)) continue;
    for (const f of s.files || []) {
      if (now - f.at > ACTIVE_MS) continue;
      const key = normPath(f.name);
      if (files.has(key) && files.get(key) !== s.agent) matches.add(f.name);
      files.set(key, s.agent);
    }
  }
  return [...matches];
}

function describe(p, now, reviewedAt, overlaps) {
  const events = p.journal.events;
  const docs = p.docs || {}, status = p.status;
  const tasks = docs.TASKS?.tasks || [];
  const done = tasks.filter(t => t.done).length;
  const next = status?.next[0] || tasks.find(t => !t.done)?.title;
  const active = p.sessions.filter(s => isWorking(s, now));
  const recent = p.sessions[0];
  const waiting = p.sessions.find(s => s.phase === "waiting" && now - s.phaseAt < RECENT_MS);
  const review = events.find(e => e.type === "result" && e.changed && e.at > (reviewedAt.review || 0) && now - e.at < RECENT_MS &&
    e.sessionId === recent?.id && recent?.phase === "finished" && e.at === recent.phaseAt);
  const result = [
    { at: p.statusAt, title: status?.result, source: p.statusFile && path.basename(p.statusFile) },
    { at: docs.CHANGELOG?.at, title: docs.CHANGELOG?.lines?.[0], source: "CHANGELOG.md" },
    ...events.filter(e => (e.type === "result" && e.changed) || e.type === "commit")
      .map(e => ({ at: e.at, title: e.title, source: e.agent ? agents[e.agent] : "Git" })),
  ].filter(e => e.title).sort((a, b) => b.at - a.at)[0];
  const edits = p.sessions.flatMap(s => s.files || []).filter(f => contains(p.dir, f.name)).sort((a, b) => b.at - a.at);
  const latestEdit = Math.max(p.git?.modifiedAt || 0, edits[0]?.at || 0, Date.parse(p.git?.date) || 0);
  const files = [...new Set([...(p.git?.files || []), ...edits.map(f => path.relative(p.dir, f.name))])].slice(0, 20);
  const health = Object.entries(checks).map(([kind, name]) => {
    const event = events.find(e => e.type === "check" && e.kind === kind);
    return { kind, name, at: event?.at, ok: event?.ok, stale: !!event && event.at < latestEdit, agent: event?.agent };
  });
  const conflicts = overlaps.filter(file => contains(p.dir, file)).map(file => path.relative(p.dir, file));
  const alerts = [];
  const add = (kind, title, source, at, chat) => alerts.push({ kind, title, source, at, agent: chat?.agent, id: chat?.id });
  for (const file of conflicts) add("conflict", "Оба агента меняли " + file, "Claude и Codex", edits.find(f => path.relative(p.dir, f.name) === file)?.at);
  const doc = p.statusFile && path.basename(p.statusFile);
  for (const blocker of status?.blockers || []) add("blocked", blocker, doc, p.statusAt);
  for (const h of health) {
    if (h.ok === false && !h.stale) add("failed", h.kind === "build" ? "Сборка завершилась с ошибкой" : "Тесты завершились с ошибкой", agents[h.agent], h.at);
  }
  if (waiting && waiting.phaseAt > (reviewedAt.waiting || 0)) add("waiting", "Проверьте вопрос агента", agents[waiting.agent], waiting.phaseAt, waiting);
  if (review) add("review", review.title, agents[review.agent], review.at, recent);
  if (p.journal.error) add("error", "Проверьте запись журнала", "Tokens", now);
  if (p.git?.dirty && !active.length && !review && p.git.modifiedAt > (reviewedAt.changes || 0))
    add("changes", "Изменений без коммита · " + p.git.dirty, "Git", p.git.modifiedAt);

  const declared = (status?.state || status?.stage || "").trim().toLowerCase();
  const state = (key, label, source, at) => ({ key, label, source, at });
  function resolve() {
    const issue = alerts.find(a => ["blocked", "failed", "conflict"].includes(a.kind));
    if (issue) return state("blocked", issue.kind === "conflict" ? "Пересечение правок" : "Заблокирован", issue.source, issue.at);
    if (waiting) return state("waiting", "Ждёт ответа", agents[waiting.agent], waiting.phaseAt);
    if (active.length) return state("working", "В работе", [...new Set(active.map(s => agents[s.agent]))].join(" + "), active[0].last);
    if (/^(заверш[её]н[оы]?|completed|done)$/.test(declared)) return state("done", "Завершён", doc, p.statusAt);
    if (/^(пауза|на паузе|paused)$/.test(declared)) return state("paused", "На паузе", doc, p.statusAt);
    if (tasks.length && done === tasks.length && health.every(h => h.ok && !h.stale))
      return state("ready", "Готов к релизу", "Задачи и проверки", Math.max(docs.TASKS.at, ...health.map(h => h.at)));
    if (review) return state("review", "На проверку", agents[review.agent], review.at);
    if (p.last && now - p.last >= RECENT_MS) return state("paused", "На паузе", "Последняя активность", p.last);
    if (recent?.phase === "stopped" && recent.last === p.last) return state("stopped", "Прерван", agents[recent.agent], recent.phaseAt);
    if (p.git?.dirty) return state("changes", "Есть правки", "Git", p.git.modifiedAt);
    if (status?.stage) return state("document", status.stage, doc, p.statusAt);
    return state("unknown", "Нет статуса", "", 0);
  }
  const task = waiting?.title || active[0]?.title || (status?.now[0] !== result?.title && status?.now[0]) || recent?.title || p.git?.latestFile || next;
  return { state: resolve(), alerts, task, next, result, health, tasks, done, files,
    decisions: [...(status?.decisions || []), ...(docs.DECISIONS?.lines || [])],
    handoff: docs.HANDOFF?.lines || [], backup: status?.backup || null };
}

function eventText(e) {
  let text = e.title || e.current || e.stage;
  if (e.type === "changes") text = "Изменений · " + e.dirty;
  if (e.type === "status") text = [e.stage, e.current || e.result, e.next && "Дальше — " + e.next, e.blocker && "Блокер — " + e.blocker].filter(Boolean).join(" · ");
  if (e.type === "check") text = checks[e.kind] + (e.ok ? " · Успешно" : " · Ошибка");
  if (e.type === "session") text = e.title || "Активность в чате";
  return text || "Обновление";
}

function documents(p) {
  const m = p.memory;
  const status = [
    "# " + p.name, "", p.dir, "",
    [m.state.label, m.state.source, m.state.at && stamp(m.state.at)].filter(Boolean).join(" · "),
    m.task && "Текущая задача — " + m.task,
    m.result && "Результат · " + m.result.source + " · " + stamp(m.result.at) + " — " + m.result.title,
    m.next && "Дальше — " + m.next,
    ...m.alerts.map(a => "Требует внимания — " + a.title),
    p.git && ["Git", p.git.branch, p.git.hash, p.git.dirty != null && "изменений " + p.git.dirty].filter(Boolean).join(" · "),
    m.files.length && "Недавние файлы — " + m.files.join(", "),
    ...m.health.filter(h => h.at).map(h => [h.name, h.ok ? "успешно" : "ошибка", stamp(h.at), h.stale && "после проверки были правки"].filter(Boolean).join(" · ")),
    ...(p.status?.checks || []),
    m.backup && "Резервная копия по данным проекта — " + m.backup,
  ].filter(Boolean);
  const tasks = m.tasks.map(t => "- [" + (t.done ? "x" : " ") + "] " + t.title);
  const history = p.journal.events.map(e => ["- " + stamp(e.at), agents[e.agent] || e.source || "Git", eventText(e)].join(" · "));
  const handoff = [...status, ...m.handoff, ...m.decisions.map(t => "Решение — " + t),
    ...tasks.filter(t => t.startsWith("- [ ]")).slice(0, 5), ...history.slice(0, 6)];
  return {
    STATUS: status.join("\n\n"),
    TASKS: ["# Задачи", "", ...tasks, ...(!tasks.length && m.next ? ["- " + m.next] : [])].join("\n"),
    DECISIONS: ["# Решения", "", ...m.decisions].join("\n"),
    CHANGELOG: ["# История", "", ...history].join("\n"),
    HANDOFF: handoff.join("\n\n"),
  };
}

// Generated snapshots are separate from the author's documents. Replace only changed files.
function sync(storage, p) {
  if (!storage) return;
  const folder = memoryFolder(storage, p.dir);
  fs.mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(documents(p))) {
    const file = path.join(folder, name + ".md");
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) continue;
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, content, { flag: "wx" });
      fs.renameSync(tmp, file);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
}

module.exports = { describe, conflicts, documents, sync, eventText };
