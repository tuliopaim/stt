import { Color } from "@vicinae/api";
import { localDate } from "./history";

const BAR_WIDTH = 14;
const numberFormat = new Intl.NumberFormat("en-US");

export function count(value: number): string {
  return numberFormat.format(value);
}

export function plural(value: number, word: string): string {
  return `${count(value)} ${word}${value === 1 ? "" : "s"}`;
}

/** `410ms`, `2.3s`, `1m 05s`. For pipeline stages, where sub-second detail matters. */
export function seconds(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/** `0:42`, `12:05`. Length of a recording. */
export function clock(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** `3h 12m`, `8m`, `40s`. Totals across many recordings. */
export function span(ms: number): string {
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

/** `24× realtime`, `0.4× realtime`. Seconds of speech transcribed per second of work. */
export function speed(ratio: number): string {
  return `${ratio < 10 ? ratio.toFixed(1) : Math.round(ratio)}× realtime`;
}

/** How long the user waits after pressing stop: green feels instant, red feels broken. */
export function waitColor(ms: number): Color {
  if (ms <= 1500) return Color.Green;
  if (ms <= 4000) return Color.Orange;
  return Color.Red;
}

function parseDate(date: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function dayLabel(date: string, now = new Date()): string {
  if (date === localDate(now)) return "Today";
  if (date === localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "Yesterday";
  return parseDate(date).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/** `Sat 26`, compact enough for chart labels. */
export function shortDay(date: string): string {
  const parsed = parseDate(date);
  return `${parsed.toLocaleDateString("en-US", { weekday: "short" })} ${parsed.getDate()}`;
}

export function shortDate(date: string): string {
  return parseDate(date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function timeOfDay(at: string): string {
  return new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

export function fullTime(at: string): string {
  return new Date(at).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** One line of text, cut at a word boundary. */
export function preview(text: string, length = 90): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= length) return line;
  const cut = line.slice(0, length);
  return `${cut.slice(0, cut.lastIndexOf(" ") > length / 2 ? cut.lastIndexOf(" ") : length)}…`;
}

export interface ChartRow {
  label: string;
  value: number;
  text: string;
}

/** Monospace bar chart for detail markdown, where the list's own layout can't align columns. */
export function chart(rows: ChartRow[]): string {
  const max = Math.max(...rows.map((row) => row.value));
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  const lines = rows.map((row) => {
    const filled = row.value > 0 && max > 0 ? Math.max(1, Math.round((row.value / max) * BAR_WIDTH)) : 0;
    return `${row.label.padEnd(labelWidth)}  ${"▇".repeat(filled).padEnd(BAR_WIDTH)}  ${row.text}`;
  });
  return ["```", ...lines, "```"].join("\n");
}
