// Read explicit lifecycle and verification events. Store compact facts, never shell output.
const path = require("path");

function excerpt(value) {
  if (typeof value !== "string") return "";
  const line = value.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith("~~~"));
  if (!line || /password|парол[ья]|secret|api[_ -]?key|bearer |(?:sk-|ghp_)[\w-]{12,}|:\/\/[^/ ]+@/i.test(line)) return "";
  return line.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*#\x60]/g, "").slice(0, 240);
}

function checkType(command) {
  if (typeof command !== "string") return null;
  const text = command.trim().replace(/^&\s+/, "");
  if (/[\n;|&]/.test(text)) return null;
  if (/^(?:(?:npm(?:\.cmd)?|yarn|pnpm|bun) (?:run )?(?:test|check|lint)(?:\s|:|$)|(?:python3? -m )?(?:pytest|unittest)\b|node (?:--test\b|test[/\\])|(?:cargo|go|dotnet) test\b|npx (?:vitest|jest|playwright test)\b)/i.test(text)) return "tests";
  if (/^(?:(?:npm(?:\.cmd)?|yarn|pnpm|bun) (?:run )?build(?:\s|:|$)|(?:cargo|go|dotnet) build\b)/i.test(text)) return "build";
  return null;
}

function tracker() {
  const facts = { phase: "", phaseAt: 0, files: [], checks: [], outcomes: [] };
  const writes = new Map(), pending = new Map();
  let changed = false;
  function phase(name, at) {
    if (!Number.isFinite(at) || at < facts.phaseAt) return;
    if (name === "running" && facts.phase !== "running" && facts.phase !== "waiting") changed = false;
    facts.phase = name;
    facts.phaseAt = at;
  }
  function finish(text, at) {
    const title = excerpt(text);
    const question = typeof text === "string" && /\?\s*$/.test(text);
    phase(question ? "waiting" : "finished", at);
    if (!Number.isFinite(at) || !title) return;
    const event = { type: question ? "question" : "result", title, at, changed };
    facts.outcomes.push(event);
    if (facts.outcomes.length > 30) facts.outcomes.shift();
    pending.clear();
  }
  function file(cwd, name, at) {
    if (typeof name !== "string" || (!cwd && !path.isAbsolute(name))) return;
    writes.set(path.resolve(cwd || "", name), Number.isFinite(at) ? at : 0);
    changed = true;
  }
  function check(command, ok, at, cwd) {
    const kind = checkType(command);
    if (!kind || !Number.isFinite(at) || typeof ok !== "boolean") return;
    facts.checks.push({ type: "check", kind, ok, at, cwd });
    if (facts.checks.length > 30) facts.checks.shift();
  }
  function codex(o, cwd, at) {
    const p = o.payload || {};
    if (o.type === "response_item") {
      if (p.type === "function_call" && ["request_user_input", "request_user_input_async", "request_permissions"].includes(p.name)) {
        pending.set(p.call_id, p.name);
        phase("waiting", at);
      }
      if (p.type === "function_call_output" && pending.has(p.call_id)) {
        const accepted = pending.get(p.call_id) === "request_user_input_async" && /"accepted"\s*:\s*true/.test(p.output);
        pending.delete(p.call_id);
        if (!accepted) phase("running", at);
      }
      return;
    }
    if (o.type !== "event_msg") return;
    if (["task_started", "user_message"].includes(p.type)) phase("running", at);
    if (p.type === "turn_aborted") phase("stopped", at);
    if (p.type === "task_complete") finish(p.last_agent_message, at);
    if (p.type === "patch_apply_end" && p.success === true) {
      for (const name of Object.keys(p.changes || {})) file(cwd, name, at);
    }
    if (p.type !== "item_completed") return;
    const item = p.item || {};
    if (item.type === "UserMessage") phase("running", at);
    if (item.type === "FileChange" && item.status === "completed") {
      for (const [name, change] of Object.entries(item.changes || {})) file(cwd, change?.move_path || name, at);
    }
    if (item.type === "CommandExecution" && Number.isInteger(item.exit_code)) {
      const args = item.command;
      const cmd = Array.isArray(args) ? (/^(?:-command|-c|-lc)$/i.test(args.at(-2)) ? args.at(-1) : args.join(" ")) : args;
      check(cmd, item.exit_code === 0, at, item.cwd || cwd);
    }
  }
  function claude(o, cwd, at) {
    if (o.isSidechain || o.isMeta || !["assistant", "user"].includes(o.type)) return;
    const message = o.message || {};
    const content = Array.isArray(message.content) ? message.content : [];
    phase("running", at);
    for (const part of content) {
      if (!part) continue;
      if (part.type === "tool_use") {
        pending.set(part.id, { name: part.name, command: part.input?.command, file: part.input?.file_path });
        if (part.name === "AskUserQuestion") phase("waiting", at);
      }
      if (part.type === "tool_result") {
        const tool = pending.get(part.tool_use_id);
        if (!tool) continue;
        pending.delete(part.tool_use_id);
        if (!part.is_error && ["Edit", "Write", "MultiEdit"].includes(tool.name)) file(cwd, tool.file, at);
        if (tool.name === "Bash") check(tool.command, !part.is_error, at, cwd);
      }
    }
    if (o.type === "assistant" && ["end_turn", "stop_sequence"].includes(message.stop_reason)) {
      finish(content.filter(c => c?.type === "text").map(c => c.text).join("\n"), at);
    }
  }
  function snapshot() {
    facts.files = Array.from(writes, ([name, at]) => ({ name, at })).sort((a, b) => b.at - a.at);
    facts.edits = [...new Set(facts.files.map(f => path.dirname(f.name)))];
    return facts;
  }
  return { codex, claude, file, snapshot };
}

module.exports = { tracker, checkType, excerpt };
