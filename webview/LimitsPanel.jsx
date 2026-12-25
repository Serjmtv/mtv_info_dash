import { paceOf } from "./pace.mjs";
import { stateColor } from "./ui.jsx";

function Limit({ agent, label, window: w, stale }) {
  if (!w) return (
    <div className="limit missing">
      <div className="limit-label">{label}</div>
      <span className="muted">Нет данных за этот период</span>
    </div>
  );
  const { remaining } = w;
  const pace = stale ? null : paceOf(w);
  const warning = w.noteSev !== "good";
  return (
    <div className="limit">
      <div className="limit-label"><strong>{label}</strong><span>Осталось <b className="num">{remaining}%</b></span></div>
      <div className="meter" role="meter" aria-label={`Остаток за период «${label}»`} aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={100}>
        <div style={{ width: remaining + "%", background: stateColor(w.sev, agent) }} />
      </div>
      <div className="reset">{w.resetLong}</div>
      {(w.note || pace) && <div className={warning ? "limit-alert" : "pace"}>{w.note || pace.label}</div>}
    </div>
  );
}

export function AgentCards({ limits }) {
  return (
    <div className="agents">
      {limits.map((a) => (
        <section key={a.agent} className="agent" style={{ "--agent": `var(--${a.agent})` }} aria-label={a.name}>
          <div className="agent-head">
            <h2><i className="dot" />{a.name}</h2>
            {a.plan && <span>{a.plan}</span>}
            {a.working > 0 && <span className="chat-live"><i className="pulse" />В работе · {a.working}</span>}
            <span className="observed">{a.refreshing ? "Обновляю…" : a.observed && `Обновлено ${a.observed}`}</span>
          </div>
          {a.windows.length > 0 && <div className="windows">
            {["5 часов", "Неделя"].map((label) => (
              <Limit key={label} agent={a.agent} label={label} window={a.windows.find((w) => w.label === label)} stale={a.stale} />
            ))}
          </div>}
          {a.hint && <div className="hint">{a.hint}</div>}
        </section>
      ))}
    </div>
  );
}

export function LimitsPanel({ data }) {
  return <div className="side"><AgentCards limits={data.limits} /></div>;
}
