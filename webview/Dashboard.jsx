import { useMemo, useState } from "react";
import { AgentCards } from "./LimitsPanel.jsx";
import { Projects } from "./Projects.jsx";
import { Timeline } from "./Timeline.jsx";
import { DaysChart, ProjectsChart } from "./Charts.jsx";
import { RefreshIcon, Segmented, run, vscode } from "./ui.jsx";

const agentName = (a) => (a === "claude" ? "Claude" : "Codex");

// One clickable chat line: takes you into that chat in Claude Code or Codex.
function ChatRow({ c, sub, latest, state }) {
  return (
    <li className={latest ? "latest" : ""}>
      <button type="button" className="chat-open" disabled={!c.id} onClick={() => run("tokens.openChat", [c.agent, c.id])} title={c.id ? "Перейти в чат" : "Чат ещё не записал сессию"}>
        <i className="dot" style={{ background: `var(--${c.agent})` }} />
        <span className="chat-title">{c.title}<small>{sub}</small></span>
        <span className="chat-state">{state}<span className="go">Перейти</span></span>
      </button>
    </li>
  );
}

const liveState = (c) => (c.working ? <span className="chat-live"><b className="pulse" />работает сейчас</span> : null);

// Open Claude Code / Codex chats; the section exists only while some are open.
function Chats({ chats, projects }) {
  const live = projects.flatMap(p => p.chats.filter(c => c.working).map(c => ({ ...c, project: p.name })));
  if (!chats.length && !live.length) return null;
  return (
    <section className="chats">
      {live.length > 0 && <>
        <div className="section-head"><h2>Сейчас работают · {live.length}</h2></div>
        <ul className="chat-list">{live.map(c => <ChatRow key={c.agent + c.id} c={c} sub={agentName(c.agent) + " · " + c.project} state={liveState(c)} />)}</ul>
      </>}
    {chats.length > 0 && <details>
      <summary>Открытые процессы · {chats.length}</summary>
      <div className="section-head">
        <div className="sub">Codex может объединять несколько чатов в одном процессе.</div>
        <button className="danger-btn" type="button" onClick={() => run("tokens.stopAllChats")}>Остановить все чаты</button>
      </div>
      <ul className="chat-list">
        {chats.map((c) => (
          <ChatRow
            key={c.pid} c={c}
            sub={`${c.agent === "claude" ? "Claude" : `Codex${c.threads > 1 ? `, чатов: ${c.threads}` : ""}`}${c.project ? `, ${c.project}` : ""}, открыт ${c.started}`}
            state={liveState(c) || <span>{c.last ? `ждёт, активность ${c.last}` : "ждёт"}</span>}
          />
        ))}
      </ul>
    </details>}
    </section>
  );
}

// All chats of a project, newest first; the newest is highlighted as the one to continue.
function ProjectChats({ chats }) {
  return (
    <div className="project-chats">
      {chats.length ? (
        <ul className="chat-list nested">
          {chats.map((c, i) => (
            <ChatRow
              key={c.agent + c.id} c={c} latest={i === 0}
              sub={`${agentName(c.agent)}, ${c.last}${i === 0 ? ", последний" : ""}`}
              state={liveState(c) || (c.open ? <span>открыт</span> : null)}
            />
          ))}
        </ul>
      ) : <div className="muted chat-empty">В этом проекте чатов пока нет. Откройте папку проекта в VS Code и начните чат там.</div>}
    </div>
  );
}

export function Dashboard({ data }) {
  const [period, setPeriod] = useState((vscode.getState() || {}).days || 7);
  const [compact, setCompact] = useState(!!vscode.getState()?.compact);
  const choose = (d) => { setPeriod(d); vscode.setState({ days: d, compact }); };
  const toggle = () => { setCompact(!compact); vscode.setState({ days: period, compact: !compact }); };
  const refreshing = data.limits.some((a) => a.refreshing);

  const { byDay, byProjectRows } = useMemo(() => {
    const days = data.days.slice(-period), from = days[0].key;
    const byDay = days.map((d) => ({ key: d.key, label: d.label, claude: 0, codex: 0 }));
    const idx = Object.fromEntries(byDay.map((d, i) => [d.key, i]));
    const byProject = Object.create(null);
    for (const u of data.usage) {
      if (u.day < from) continue;
      if (idx[u.day] !== undefined) byDay[idx[u.day]][u.agent] += u.tokens;
      const id = u.projectId || "__outside";
      const p = byProject[id] || (byProject[id] = { id, name: u.project, outside: u.outside, claude: 0, codex: 0 });
      p[u.agent] += u.tokens;
    }
    const byProjectRows = Object.values(byProject).filter((r) => r.claude + r.codex > 0).sort((a, b) => b.claude + b.codex - a.claude - a.codex);
    return { byDay, byProjectRows };
  }, [data, period]);

  return (
    <>
      <main className={compact ? "page compact" : "page"}>
        <div className="head">
          <h1>Лимиты и проекты</h1>
          <div className="meta">
            {data.synced && <span>Сверено {data.synced}</span>}
            <button type="button" className="icon-btn" aria-pressed={compact} onClick={toggle}>{compact ? "Подробно" : "Компактно"}</button>
            <button className="icon-btn" type="button" onClick={() => run("tokens.refresh")} disabled={refreshing}><RefreshIcon spinning={refreshing} />{refreshing ? "Обновляю" : "Обновить"}</button>
          </div>
        </div>

        <AgentCards limits={data.limits} />
        {data.recommendation && <div className="recommendation">{data.recommendation}</div>}
        <Projects projects={data.projects} renderChats={(chats) => <ProjectChats chats={chats} />} />
        <Chats chats={data.chats} projects={data.projects} />
        <Timeline projects={data.projects} />

        <details className="analytics">
        <summary>Аналитика и расход токенов</summary>
        <div className="section-head">
          <Segmented id="period" value={period} onChange={choose} options={[{ value: 1, label: "Сегодня" }, { value: 7, label: "7 дней" }, { value: 30, label: "30 дней" }]} />
        </div>
        <div className="charts">
          <DaysChart rows={byDay} period={period} />
          <ProjectsChart rows={byProjectRows} period={period} />
        </div>
        </details>

      </main>
    </>
  );
}
