import { useState } from "react";
import { run } from "./ui.jsx";

const types = {
  result: "Результат", question: "Вопрос", check: "Проверка", session: "Чат",
  changes: "Правки", commit: "Коммит", status: "Статус", document: "Документ",
};

export function Events({ events }) {
  if (!events.length) return <div className="empty">Событий по этому фильтру нет.</div>;
  return (
    <div className="journal">
      {events.map(e => {
        const label = e.text;
        const source = e.agent === "codex" ? "Codex" : e.agent === "claude" ? "Claude" : e.source || "Git";
        return (
          <div className="event" key={[e.dir, e.type, e.id, e.at].join(":")}>
            <time dateTime={new Date(e.at).toISOString()} title={new Date(e.at).toLocaleString("ru-RU")}>{e.when}</time>
            <div className="event-label">{e.project && <strong>{e.project}</strong>}<small>{source} · {types[e.type]} {e.hash}</small></div>
            <span>{e.sessionId
              ? <button className="link" title="Открыть чат" onClick={() => run("tokens.openChat", [e.agent, e.sessionId])}>{label}</button>
              : label}</span>
          </div>
        );
      })}
    </div>
  );
}

export function Timeline({ projects }) {
  const [project, setProject] = useState("");
  const [agent, setAgent] = useState("");
  const [type, setType] = useState("");
  const [date, setDate] = useState("");
  const [search, setSearch] = useState("");
  const events = projects.filter(p => !project || p.dir === project)
    .flatMap(p => p.journal.map(e => ({ ...e, project:p.name, dir:p.dir })))
    .filter(e => (!agent || e.agent === agent) && (!type || e.type === type) &&
      (!date || new Date(e.at).toLocaleDateString("sv-SE") === date) &&
      (!search || (e.project + " " + e.text).toLowerCase().includes(search.toLowerCase())))
    .sort((a,b) => b.at - a.at);
  return (
    <section className="timeline">
      <div className="section-head"><h2>Последние события</h2>
        <input type="search" aria-label="Поиск по событиям" placeholder="Поиск по журналу" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      <div className="filters">
        <select aria-label="Проект" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">Все проекты</option>{projects.map(p => <option key={p.dir} value={p.dir}>{p.name}</option>)}
        </select>
        <select aria-label="Агент" value={agent} onChange={e => setAgent(e.target.value)}>
          <option value="">Все агенты</option><option value="claude">Claude</option><option value="codex">Codex</option>
        </select>
        <select aria-label="Тип события" value={type} onChange={e => setType(e.target.value)}>
          <option value="">Все события</option>{Object.entries(types).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <input aria-label="Дата" type="date" value={date} onChange={e => setDate(e.target.value)} />
        {(project || agent || type || date || search) && <button className="link" onClick={() => {
          setProject(""); setAgent(""); setType(""); setDate(""); setSearch("");
        }}>Сбросить</button>}
      </div>
      <Events events={events} />
    </section>
  );
}
