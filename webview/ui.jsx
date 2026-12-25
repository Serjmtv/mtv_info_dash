// Shared bits of both webviews: VS Code bridge, number formatting, small animated controls.
import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";

export const vscode = acquireVsCodeApi();
export const run = (command, args) => vscode.postMessage({ type: "command", command, args });

export const fmt = (n) =>
  n >= 1e6 ? (n / 1e6).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " млн"
  : n >= 1e3 ? Math.round(n / 1e3).toLocaleString("ru-RU") + " тыс."
  : String(n);

export const agentColor = (agent) => `var(--${agent})`;
export const stateColor = (sev, agent) => (sev === "critical" ? "var(--critical)" : sev === "warning" ? "var(--warning)" : agentColor(agent));

export function RefreshIcon({ spinning }) {
  return (
    <motion.svg viewBox="0 0 16 16" animate={spinning ? { rotate: 360 } : { rotate: 0 }} transition={spinning ? { repeat: Infinity, duration: 1, ease: "linear" } : { duration: 0 }}>
      <path d="M13 8a5 5 0 1 1-1.5-3.55 M13 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </motion.svg>
  );
}

// Segmented control: the highlight slides to the chosen option (shared layoutId).
export function Segmented({ id, options, value, onChange }) {
  return (
    <span className="seg" role="group">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.value === value && <motion.span className="pill" layoutId={`pill-${id}`} transition={{ type: "spring", stiffness: 420, damping: 34 }} />}
          {o.label}
        </button>
      ))}
    </span>
  );
}

// Width of an element, kept current on resize (charts draw to it).
export function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}
