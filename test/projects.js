// Isolated project discovery, journal persistence and activity checks. Run with node test/projects.js.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const projects = require("../src/projects");
const activity = require("../src/activity");
const journal = require("../src/journal");
const memory = require("../src/memory");
const limits = require("../src/limits");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokens-projects-"));
const desktop = path.join(home, "Desktop"), root = path.join(desktop, "ПРОЕКТЫ");
const dir = path.join(root, "studio"), side = path.join(desktop, "Music");
const storageDir = path.join(home, "storage");
const now = new Date(2026, 11, 25, 12).getTime();
const touch = (parent, file, content = "") => {
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, file), content);
};

async function test() {
  touch(dir, "AGENTS.md");
  touch(path.join(dir, "web"), "package.json");
  touch(path.join(root, "scratch"), "file.txt");
  touch(path.join(side, "docs"), "PROGRESS.md", "**Статус — этап 03 завершён.**\r\n");
  touch(path.join(desktop, "bot"), "AGENTS.md");
  touch(storageDir, "AGENTS.md");
  const sessions = [
    { cwd: path.join(dir, "web"), last: now },
    { cwd: side, last: now, edits: [path.join(side, "docs")] }, { cwd: side, last: now },
    { cwd: path.join(desktop, "bot"), auto: true, last: now },
    { cwd: storageDir, last: now },
  ];
  const options = { roots: [root], home, sessions, storageDir, now, workspaceFolders: [dir] };
  const found = projects.discoverProjects(options);
  assert.deepEqual(found.map(p => p.dir), [dir, side]);
  assert(found[0].opened);
  assert.equal(projects.matchProject(path.join(dir, "web"), found), found[0]);
  assert.equal(projects.matchProject(dir + "-copy", found), null);
  const patch = success => ({ type: "event_msg", payload: { type: "patch_apply_end", success, changes: { [path.join(dir, "a.js")]: {} } } });
  const edits = activity.parseCodex(JSON.stringify(patch(true)));
  assert.equal(projects.editedProject(edits, found), found[0]);
  assert.equal(projects.editedProject(activity.parseCodex(JSON.stringify(patch(false))), found), null);
  const execPatch = (result) => activity.parseCodex([
    { type: "session_meta", payload: { cwd: side } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "patch",
      input: "text(await tools.apply_patch(`*** Begin Patch\n*** Update File: ../ПРОЕКТЫ/studio/a.js\n@@\n-old\n+new\n*** End Patch`))" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "patch", output: [
      { type: "input_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
      { type: "input_text", text: result },
    ] } },
  ].map(o => JSON.stringify(o)).join("\n"));
  assert.equal(projects.editedProject(execPatch("{}"), found), found[0]);
  assert.equal(projects.editedProject(execPatch("Patch failed"), found), null);
  assert.equal(projects.editedProject({ edits: [dir, side] }, found), null);
  const claude = activity.parseClaude([
    { type: "assistant", cwd: side, message: { content: [{ type: "tool_use", id: "write", name: "Edit", input: { file_path: path.join(dir, "a.js") } }] } },
    { type: "user", cwd: side, message: { content: [{ type: "tool_result", tool_use_id: "write" }] } },
  ].map(o => JSON.stringify(o)).join("\n"));
  assert.equal(projects.editedProject(claude, found), found[0]);
  const old = path.join(desktop, "studio");
  const match = list => projects.matchHistory(old, list, [root, path.join(desktop, "PROJECTS")], home);
  assert.equal(match(found), found[0]);
  assert.equal(match([...found, { dir: path.join(desktop, "PROJECTS", "studio") }]), null);
  fs.mkdirSync(old);
  assert.equal(match(found), null);
  const [music] = await projects.loadProjects([found[1]]);
  assert.deepEqual(music.status.now, ["этап 03 завершён."]);
  touch(path.join(side, "docs"), "PROGRESS.md", "Статус — тест\n- Рабочий репозиторий `ПРОЕКТЫ\\studio`");
  const [studio, other] = await projects.loadProjects(found);
  assert.deepEqual(studio.status.now, ["тест"]);
  assert.equal(other.status, null);
  assert.equal(studio.statusFile, music.statusFile);
  assert.equal(other.redirectedStatusAt, Math.floor(studio.statusAt));
  touch(dir, "STATUS.md", "## Сейчас\n- Локальная задача");
  assert.deepEqual((await projects.loadProjects(found))[0].status.now, ["Локальная задача"]);
  touch(side, "STATUS.md", "---\r\nstage: тест\r\n---\r\n## Сейчас\r\nПроверка\r\n## Дальше\r\n- [x] закрыто\r\n- [ ] релиз\r\n## Блокеры\r\n- нет");
  const [project] = await projects.loadProjects([found[1]]);
  assert.deepEqual(project.status.now, ["Проверка"]);
  assert.deepEqual(project.status.next, ["релиз"]);
  assert.deepEqual(project.status.blockers, []);
  const inactive = { sessions: [{ last: now - 15 * 864e5 }] };
  assert.equal(projects.activityFor(inactive, now).active, false);
  for (const data of [{ opened: true }, { git: { dirty: 2 } }, { statusAt: now }, { git: { date: new Date(now).toISOString() } }, { sessions: [{ last: now }] }]) {
    assert(projects.activityFor({ ...inactive, ...data }, now).active);
  }
  const lines = [now - 864e5, now - 2000, now - 1000].map(t => JSON.stringify({
    timestamp: new Date(t).toISOString(), type: "event_msg", payload: { type: "user_message" }
  }));
  const session = { ...activity.parseCodex(lines.join("\n")), id: "s1", title: "Задача" };
  assert.equal(Object.keys(session.days).length, 2);
  project.statusAt = now - 3000;
  project.git = { modifiedAt: now - 4000, dirty: 2, branch: "main", commits: [
    { oid: "123", hash: "123", date: new Date(now - 5000).toISOString(), subject: "init" }
  ] };
  const collect = () => journal.collect(storageDir, project, [session, { ...session, id: "s2", auto: true }], now);
  const first = collect();
  assert.equal(first.error, false);
  assert.equal(first.events.length, 5);
  assert.deepEqual(first, collect());
  assert.deepEqual(journal.knownProjects(storageDir), [{ dir: side, name: "Music" }]);
  session.days[activity.dayOf(now)] = session.last = now;
  project.statusAt += 500;
  project.status.now[0] = "Готово";
  const updated = collect();
  assert.equal(updated.events.length, 6);
  assert.equal(updated.events[0].at, now);
  assert.equal(updated.events[1].current, "Готово");
  assert.equal(updated.events[2].current, "Проверка");
  assert.deepEqual(journal.collect(storageDir, { dir: side }, [], now), updated);
  const checklist = "- [x] Первый\n<!-- - [x] Пример -->\n~~~\n- [ ] Пример\n~~~\n- [ ] Второй";
  touch(path.join(side, "docs"), "TASKS.md", checklist);
  const [tracked] = await projects.loadProjects([found[1]]);
  assert.deepEqual(tracked.docs.TASKS.tasks.map(t => [t.done, t.line]), [[true, 0], [false, 5]]);
  const file = path.join(side, "app.js");
  const rows = [
    { type: "task_started" },
    { type: "item_completed", item: { type: "FileChange", changes: { [file]: { type: "update" } }, status: "completed" } },
    { type: "item_completed", item: { type: "CommandExecution", command: ["pwsh", "-Command", "npm.cmd run build"], cwd: side, exit_code: 0 } },
    { type: "item_completed", item: { type: "CommandExecution", command: ["node", "test/projects.js"], cwd: side, exit_code: 1 } },
    { type: "task_complete", last_agent_message: "Добавлен экран.\nПодробности проверки" },
  ];
  const parse = parts => activity.parseCodex(parts.map((payload, i) => JSON.stringify({
    type: "event_msg", timestamp: new Date(now - 5000 + i * 1000).toISOString(), payload,
  })).join("\n"));
  const finished = { ...parse(rows), id: "s3", cwd: side, title: "Тест" };
  assert.equal(finished.phase, "finished");
  assert.equal(finished.outcomes[0].changed, true);
  assert.equal(finished.files[0].name, file);
  tracked.sessions = [finished];
  tracked.last = finished.last;
  tracked.statusAt = now - 9000;
  tracked.journal = journal.collect(null, tracked, tracked.sessions, now);
  const evaluate = () => memory.describe(tracked, now, {}, []);
  assert.equal(evaluate().state.key, "blocked");
  assert.equal(evaluate().done, 1);
  tracked.journal.events.find(e => e.kind === "tests").ok = true;
  assert.equal(evaluate().state.key, "review");
  tracked.docs.TASKS.tasks[1].done = true;
  assert.equal(evaluate().state.key, "ready");
  tracked.git = { modifiedAt: now, dirty: 1 };
  tracked.memory = evaluate();
  assert(tracked.memory.health.every(h => h.stale));
  assert.equal(tracked.memory.state.key, "review");
  assert.equal(memory.describe(tracked, now, { review: now }, []).state.key, "changes");
  memory.sync(storageDir, tracked);
  memory.sync(storageDir, tracked);
  const folder = journal.memoryFolder(storageDir, side);
  assert.equal(fs.readdirSync(folder).length, 5);
  assert.match(fs.readFileSync(path.join(folder, "HANDOFF.md"), "utf8"), /Добавлен экран/);
  assert.equal(fs.readFileSync(tracked.docs.TASKS.file, "utf8"), checklist);
  const current = parse(rows.slice(0, 2));
  const parallel = { ...current, agent: "claude" };
  assert.deepEqual(memory.conflicts([current, parallel], now), [file]);
  assert.deepEqual(memory.conflicts([finished, parallel], now), []);
  assert.deepEqual(memory.conflicts([current, parallel], now + 180000), []);
  const ask = JSON.stringify({ type: "response_item", timestamp: new Date(now).toISOString(), payload: {
    type: "function_call", name: "request_user_input_async", call_id: "ask" } });
  const ack = JSON.stringify({ type: "response_item", timestamp: new Date(now).toISOString(), payload: {
    type: "function_call_output", call_id: "ask", output: JSON.stringify({accepted:true}) } });
  assert.equal(activity.parseCodex(ask + "\n" + ack).phase, "waiting");
  const history = {};
  const usage = (ts, pct, reset) => ({ agent: "claude", observedAt: ts, week: { usedPercent: pct, resetsAt: reset } });
  limits.sampleUsage(usage(now - 1800000, 50, now + 86400000), history, now);
  const snapshot = usage(now, 60, now + 86400000);
  limits.sampleUsage(snapshot, history, now);
  assert.equal(snapshot.week.pacePerHour, 20);
  const reset = usage(now, 5, now + 86400001);
  limits.sampleUsage(reset, history, now);
  assert.equal(reset.week.pacePerHour, undefined);
  const models = [
    { name:"Claude", agent:"claude", windows:[{ label:"Неделя", sev:"critical", remaining:3 }] },
    { name:"Codex", agent:"codex", windows:[{ label:"Неделя", sev:"good", remaining:60 }] },
  ];
  assert.match(limits.recommendation(models), /Codex/);
  models[1].stale = true;
  assert.equal(limits.recommendation(models), "");
  console.log("project checks: ok");
}

test().finally(() => fs.rmSync(home, { recursive: true, force: true }));
