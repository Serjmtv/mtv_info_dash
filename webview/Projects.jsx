import { useState } from "react";
import { run, Segmented } from "./ui.jsx";
import { Events } from "./Timeline.jsx";

const agents = { claude: "Claude", codex: "Codex" };
const time = at => at ? new Date(at).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
const act = (p, action, arg, line) => run("tokens.projectAction", [p.dir, action, arg, line]);
const chat = c => run("tokens.openChat", [c.agent, c.id]);
const tabs = { active: "Активные", paused: "На паузе", all: "Все", archive: "Архив" };
const order = ["conflict", "blocked", "failed", "error", "waiting", "review", "changes"];

function Attention({ projects, reveal }) {
  const [all, setAll] = useState(false);
  const items = projects.filter(p => !["hide", "archive"].includes(p.mode))
    .flatMap(p => p.memory.alerts.map(a => ({ p, a })))
    .sort((x, y) => order.indexOf(x.a.kind) - order.indexOf(y.a.kind) || y.a.at - x.a.at);
  if (!items.length) return null;
  return (
    <section className="attention">
      <div className="section-head">
        <h2>Требует внимания · {items.length}</h2>
        {items.length > 3 && <button className="link" onClick={() => setAll(!all)}>{all ? "Свернуть" : "Показать все"}</button>}
      </div>
      {(all ? items : items.slice(0, 3)).map(({ p, a }, i) => (
        <div className={"notice " + a.kind} key={p.dir + a.kind + i}>
          <button className="notice-body" onClick={() => a.id ? chat(a) : reveal(p, a.kind === "changes" ? "history" : "summary")}>
            <strong>{p.name}</strong>
            <span title={a.title}>{a.kind === "review" && "На проверку · "}{a.title}</span>
            <small>{a.source} · {time(a.at)}</small>
          </button>
          {["review", "changes", "waiting"].includes(a.kind) && <button className="link" onClick={() => act(p, "review", a.at, a.kind)}>Просмотрено</button>}
        </div>
      ))}
    </section>
  );
}

function Tasks({ p }) {
  return (
    <div className="tasks">
      {p.memory.tasks.map(t => (
        <button key={t.line} className={t.done ? "done" : ""} title="Перейти к строке в файле" onClick={() => act(p, "document", "TASKS", t.line)}>
          <span>{t.done ? "✓" : "○"}</span>{t.title}
        </button>
      ))}
      {!p.memory.tasks.length && <span className="muted">{p.memory.next || "Для подсчёта прогресса добавьте чек-лист в TASKS.md."}</span>}
    </div>
  );
}

function Health({ p }) {
  const m = p.memory;
  return (
    <>
      <div className="health">
        {m.health.map(h => <div key={h.kind}>
          <strong>{h.name}</strong>
          <span className={h.ok === false && !h.stale ? "failure" : ""}>{!h.at ? "Нет данных" : h.ok ? "Успешно" : "Ошибка"}</span>
          {h.at > 0 && <small>{agents[h.agent]} · {time(h.at)}{h.stale && " · После проверки были правки"}</small>}
        </div>)}
        <div><strong>Последний коммит</strong><span>{p.git?.hash ? p.git.hash + " · " + p.git.date : "Нет данных"}</span><small>{p.git?.branch}</small></div>
        <div><strong>Резервная копия</strong><span>{m.backup || "Нет данных"}</span>{m.backup && <small>По файлу статуса</small>}</div>
      </div>
      {p.git?.subject && <span>Git · {p.git.subject}</span>}
      {m.files.length > 0 && <details><summary>Недавние файлы · {m.files.length}</summary>{m.files.map(f => <div key={f}><code>{f}</code></div>)}</details>}
      {p.status && <div className="status-lines">
        {[[p.status.now, "Сейчас"], [p.status.next, "Дальше"], [p.status.blockers, "Блокеры"], [p.status.checks, "Проверки"]].map(([items, label]) => items?.length > 0 && (
          <div key={label}><strong>{label}</strong>{items.map((item, i) => <div key={i}>{item}</div>)}</div>
        ))}
      </div>}
      <div className="facts">
        {p.statusFile ? <button className="link" onClick={() => run("tokens.openStatus", [p.statusFile])}>{p.status?.source || "Статус"} · {p.status?.observed}</button>
          : <button className="link" onClick={() => run("tokens.createStatus", [p.dir])}>Создать STATUS.md</button>}
        {p.documents.map(name => <button className="link" key={name} onClick={() => act(p, "document", name)}>{name}.md</button>)}
      </div>
      <div className="facts">Память Tokens
        {["STATUS", "TASKS", "CHANGELOG", "DECISIONS", "HANDOFF"].map(name => (
          <button key={name} className="link" onClick={() => act(p, "memory", name)}>{name}.md</button>
        ))}
      </div>
    </>
  );
}

function Details({ p, tab, choose, chats }) {
  const m = p.memory;
  const options = [{value:"summary",label:"Состояние"}, {value:"tasks",label:"Задачи"}, {value:"history",label:"Журнал"}, {value:"chats",label:"Чаты · " + p.count}, {value:"handoff",label:"Передать"}];
  return (
    <div className="project-details">
      <Segmented id="project-detail" value={tab} onChange={choose} options={options} />
      {p.journalError && <span role="alert">Не удалось сохранить или прочитать часть памяти проекта.</span>}
      {tab === "tasks" && <Tasks p={p} />}
      {tab === "summary" && <Health p={p} />}
      {tab === "history" && <Events events={p.journal} />}
      {tab === "chats" && chats}
      {tab === "handoff" && <>
        <span>Контекст включает текущую задачу, результаты, проверки, файлы и следующие шаги. Выберите агента, чтобы скопировать текст и открыть новый чат. Вставьте текст через Ctrl+V.</span>
        {m.decisions.length > 0 && <div>Решения · {m.decisions.join(" · ")}</div>}
        <div className="actions">
          <button className="link" onClick={() => act(p, "memory", "HANDOFF")}>Посмотреть текст</button>
          <button className="icon-btn" onClick={() => act(p, "handoff", "copy")}>Скопировать</button>
          {Object.entries(agents).map(([id, name]) => <button className="icon-btn" key={id} onClick={() => act(p, "handoff", id)}>Передать в {name}</button>)}
        </div>
      </>}
      <div className="project-tools">
        <span className="muted">{p.dir}</span>
        <label>В списке
          <select value={p.mode} onChange={e => run("tokens.projectVisibility", [p.dir, e.target.value])}>
            <option value="auto">Автоматически</option><option value="pin">Закрепить</option>
            <option value="hide">Скрыть из активных</option><option value="archive">В архив</option>
          </select>
        </label>
      </div>
    </div>
  );
}

function Card({ p, open, tab, toggle, choose, renderChats }) {
  const m = p.memory, state = m.state;
  const first = p.chats[0];
  const evidence = [state.source, time(state.at)].filter(Boolean).join(" · ");
  const lines = [
    ["Задача", m.task],
    ["Результат", m.result?.title, m.result && m.result.source + " · " + time(m.result.at)],
    ["Дальше", m.next !== m.task && m.next],
  ];
  return (
    <article className={"project " + state.key} data-project={p.dir}>
      <button type="button" className="project-toggle" aria-expanded={open} onClick={toggle}>
        <strong className="project-name">{p.name}</strong>
        <span className="badge" title={evidence}>{state.label}</span>
        <span className="project-time">{p.last}</span>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <div className="project-body">
        {lines.map(([label, text, source]) => text && <div className="brief" key={label}>
          <span>{label}</span><div title={[source, text].filter(Boolean).join(" · ")}>{text}{source && <small> · {source}</small>}</div>
        </div>)}
        {m.tasks.length > 0 && <button className="progress" onClick={() => choose("tasks")}>
          <progress value={m.done} max={m.tasks.length} /> {m.done} из {m.tasks.length} задач
        </button>}
        <div className="project-foot">
          <div className="facts">
            {p.mode !== "auto" && <span>{{pin:"Закреплён",archive:"Архив",hide:"Скрыт"}[p.mode]}</span>}
            {p.opened && <span>Открыт</span>}
            {evidence && <span>{evidence}</span>}
            {p.git?.dirty > 0 && <span>Правок Git · {p.git.dirty}</span>}
          </div>
          <div className="actions">
            {first && <button className="icon-btn" title={first.title} onClick={() => chat(first)}>Продолжить · {agents[first.agent]}</button>}
            {p.count > 0 && <button className="link" onClick={() => choose("chats")}>Чаты · {p.count}</button>}
            <button className="link" onClick={() => choose("history")}>Журнал</button>
            <button className="link" onClick={() => choose("handoff")}>Передать</button>
            <button className="link" onClick={() => act(p, "folder")}>Открыть проект</button>
          </div>
        </div>
      </div>
      {open && <Details p={p} tab={tab} choose={choose} chats={renderChats(p.chats)} />}
    </article>
  );
}

export function Projects({ projects, renderChats }) {
  const [filter, setFilter] = useState("active");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(null);
  const [tab, select] = useState("summary");
  const groups = {
    active: projects.filter(p => p.active),
    paused: projects.filter(p => p.memory.state.key === "paused" && p.mode !== "archive"),
    all: projects,
    archive: projects.filter(p => p.mode === "archive"),
  };
  const query = search.trim().toLowerCase();
  const visible = groups[filter].filter(p => !query || [
    p.name, p.memory.task, p.memory.next, p.memory.result?.title,
    ...p.memory.tasks.map(t => t.title), ...p.journal.map(e => e.text),
  ].some(text => text?.toLowerCase().includes(query)))
    .sort((a, b) => Number(b.mode === "pin") - Number(a.mode === "pin") || Number(b.active) - Number(a.active));
  const choose = (p, key) => { setOpen(p.dir); select(key); };
  function reveal(p, key) {
    setSearch("");
    setFilter(p.active ? "active" : "all");
    choose(p, key);
    requestAnimationFrame(() => document.querySelector('[data-project="' + CSS.escape(p.dir) + '"]')?.scrollIntoView({ block: "nearest" }));
  }
  return (
    <>
      <Attention projects={projects} reveal={reveal} />
      <section className="work">
        <div className="section-head">
          <h2>Мои проекты</h2>
          <input type="search" aria-label="Поиск по проектам, задачам и журналу" placeholder="Проект, задача или событие" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <Segmented id="projects" value={filter} onChange={setFilter} options={Object.entries(tabs).map(([value,label]) => ({value, label: label + " · " + groups[value].length}))} />
        {!visible.length && <div className="empty">{query ? "Совпадений в этой вкладке нет." : !projects.length ? "Откройте проект или укажите tokens.projectsRoot." : "В этой вкладке пока нет проектов."}</div>}
        {visible.map(p => <Card key={p.dir} p={p} open={open === p.dir} tab={tab} renderChats={renderChats}
          toggle={() => open === p.dir ? setOpen(null) : choose(p, "summary")} choose={key => choose(p, key)} />)}
      </section>
    </>
  );
}
