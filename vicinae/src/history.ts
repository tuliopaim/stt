import { existsSync } from "fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "os";
import { join } from "path";

/** Which transcription path produced the text. Hex is primary; the rest are fallbacks. */
export type Backend = "hex" | "server" | "cli";

/** One dictation as written by toggle.ts. Durations are in ms. */
export interface Entry {
  id: number;
  at: string;
  mode: "raw" | "clean";
  outcome: "pasted" | "copied" | "no-speech" | "failed";
  recordedMs?: number;
  stopMs?: number;
  transcribeMs?: number;
  backend?: Backend;
  /** Hex model id or Parakeet gguf name, when the backend reports one. */
  model?: string;
  /** Backend startup outside inference: Hex helper spawn + model prepare. */
  startupMs?: number;
  /** Recognition itself, excluding startup. */
  inferMs?: number;
  cleanupMs?: number;
  cleanupModel?: string;
  deliverMs?: number;
  totalMs?: number;
  /** Transcript before cleanup; only present when cleanup changed it. */
  raw?: string;
  text?: string;
  audioPath?: string;
}

export interface Stats {
  count: number;
  delivered: number;
  failed: number;
  cleaned: number;
  /** Dictations per backend, in descending count order. Empty when none ran. */
  backends: { backend: Backend; count: number }[];
  words: number;
  speechMs: number;
  /** Median wait from pressing stop to the text arriving. */
  waitMedian?: number;
  waitP90?: number;
  transcribeMedian?: number;
  cleanupMedian?: number;
  /** Seconds of speech transcribed per second of transcription. */
  realtime?: number;
}

export function expandHome(path: string): string {
  return path.trim().replace(/^~(?=$|\/)/, homedir());
}

export function historyPath(stateDir: string): string {
  return join(expandHome(stateDir), "history.db");
}

function withHistory<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return use(db);
  } finally {
    db.close();
  }
}

/** Columns are snake_case; empty ones are left out, as they were in the JSON. */
function toEntry(row: Record<string, unknown>): Entry {
  const entry: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    if (value !== null) entry[column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value;
  }
  return entry as unknown as Entry;
}

/** Newest first. */
export function loadHistory(path: string): Entry[] {
  if (!existsSync(path)) {
    return [];
  }
  return withHistory(path, (db) => db.prepare("SELECT * FROM dictations ORDER BY at DESC, id DESC").all().map(toEntry));
}

export function removeEntry(path: string, id: number): void {
  withHistory(path, (db) => db.prepare("DELETE FROM dictations WHERE id = ?").run(id));
}

export function succeeded(entry: Entry): boolean {
  return entry.outcome === "pasted" || entry.outcome === "copied";
}

export function wordCount(text = ""): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export function localDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function entryDate(entry: Entry): string {
  return localDate(new Date(entry.at));
}

function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function defined(values: (number | undefined)[]): number[] {
  return values.filter((value): value is number => value !== undefined);
}

export function stats(entries: Entry[]): Stats {
  const ok = entries.filter(succeeded);
  const transcribed = ok.filter((entry) => entry.recordedMs && entry.transcribeMs);
  const transcribedSpeech = transcribed.reduce((sum, entry) => sum + (entry.recordedMs ?? 0), 0);
  const transcribeTime = transcribed.reduce((sum, entry) => sum + (entry.transcribeMs ?? 0), 0);
  const backendCounts = new Map<Backend, number>();
  for (const entry of entries) {
    if (entry.backend) backendCounts.set(entry.backend, (backendCounts.get(entry.backend) ?? 0) + 1);
  }

  return {
    count: entries.length,
    delivered: ok.length,
    failed: entries.length - ok.length,
    cleaned: ok.filter((entry) => entry.mode === "clean").length,
    backends: [...backendCounts].map(([backend, count]) => ({ backend, count })).sort((a, b) => b.count - a.count),
    words: ok.reduce((sum, entry) => sum + wordCount(entry.text), 0),
    speechMs: ok.reduce((sum, entry) => sum + (entry.recordedMs ?? 0), 0),
    waitMedian: percentile(defined(ok.map((entry) => entry.totalMs)), 0.5),
    waitP90: percentile(defined(ok.map((entry) => entry.totalMs)), 0.9),
    transcribeMedian: percentile(defined(ok.map((entry) => entry.transcribeMs)), 0.5),
    cleanupMedian: percentile(defined(ok.map((entry) => entry.cleanupMs)), 0.5),
    realtime: transcribeTime > 0 ? transcribedSpeech / transcribeTime : undefined,
  };
}

/** Entries grouped by local date, keeping their order. */
export function groupByDate(entries: Entry[]): Map<string, Entry[]> {
  const byDate = new Map<string, Entry[]>();
  for (const entry of entries) {
    const date = entryDate(entry);
    const day = byDate.get(date);
    if (day) day.push(entry);
    else byDate.set(date, [entry]);
  }
  return byDate;
}

/** The last `count` calendar days, newest first, including days with no dictations. */
export function lastDays(entries: Entry[], count: number, now = new Date()): { date: string; entries: Entry[] }[] {
  const byDate = groupByDate(entries);
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index);
    const date = localDate(day);
    return { date, entries: byDate.get(date) ?? [] };
  });
}
