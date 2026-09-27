import { existsSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

/** One dictation as written by toggle.ts. Durations are in ms. */
export interface Entry {
  at: string;
  mode: "raw" | "clean";
  outcome: "pasted" | "copied" | "no-speech" | "failed";
  recordedMs?: number;
  stopMs?: number;
  transcribeMs?: number;
  backend?: "server" | "cli";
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
  cliFallbacks: number;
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
  return join(expandHome(stateDir), "history.jsonl");
}

/** Newest first. Lines that fail to parse are skipped rather than failing the whole view. */
export function loadHistory(path: string): Entry[] {
  if (!existsSync(path)) {
    return [];
  }
  const entries: Entry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Entry;
      if (entry.at) entries.push(entry);
    } catch {
      // A partial line from an interrupted write.
    }
  }
  return entries.reverse();
}

export function removeEntry(path: string, at: string): void {
  const kept = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => {
      if (!line.trim()) return false;
      try {
        return (JSON.parse(line) as Entry).at !== at;
      } catch {
        return true;
      }
    });
  writeFileSync(path, kept.map((line) => `${line}\n`).join(""), { mode: 0o600 });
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

  return {
    count: entries.length,
    delivered: ok.length,
    failed: entries.length - ok.length,
    cleaned: ok.filter((entry) => entry.mode === "clean").length,
    cliFallbacks: entries.filter((entry) => entry.backend === "cli").length,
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
