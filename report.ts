#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { join } from "path";
import { HOME, setting } from "./runtime";

/**
 * Dictation latency report, aggregated from history.db.
 *
 * Usage: bun report.ts [--days N] [--mode raw|clean|both]
 *
 * Groups by mode and backend and reports median/p90 timings so runs can be
 * compared across setups, for example pi cleanup on versus off.
 */

const STATE_DIR = join(HOME, ".local/state", "macos-stt");
const historyFile = join(STATE_DIR, "history.db");

type Row = {
  at: string;
  mode: string;
  backend: string | null;
  model: string | null;
  outcome: string;
  recorded_ms: number | null;
  transcribe_ms: number | null;
  startup_ms: number | null;
  infer_ms: number | null;
  cleanup_ms: number | null;
  cleanup_model: string | null;
  deliver_ms: number | null;
  total_ms: number | null;
  characters: number | null;
};

function median(values: number[]): number | undefined {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile(values: number[], p: number): number | undefined {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const index = Math.min(sorted.length - 1, Math.ceil((sorted.length * p) / 100) - 1);
  return sorted[Math.max(0, index)];
}

function ms(value: number | undefined): string {
  return value === undefined ? "–" : value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

async function main(): Promise<void> {
  if (!existsSync(historyFile)) {
    console.error("No history.db yet; dictate something first.");
    process.exitCode = 1;
    return;
  }

  const args = process.argv.slice(2);
  const days = Number(args[args.indexOf("--days") + 1] ?? NaN) || 7;
  const modeFlag = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "both";

  const db = new Database(historyFile);
  // The newer columns come from a migration; stale databases need the shim
  // before any SELECT that references them.
  db.exec(`PRAGMA busy_timeout = 2000;`);
  for (const column of ["model", "startup_ms", "infer_ms"] as const) {
    const info = db.query<{ name: string }>("PRAGMA table_info(dictations)").all();
    if (!info.some((row) => row.name === column)) {
      db.exec(`ALTER TABLE dictations ADD COLUMN ${column} ${column === "model" ? "TEXT" : "INTEGER"}`);
    }
  }
  db.close();

  const ro = new Database(historyFile, { readonly: true });
  try {
    const rows = ro
      .query<Row, []>(
        `SELECT at, mode, backend, model, outcome, recorded_ms, transcribe_ms,
                startup_ms, infer_ms, cleanup_ms, cleanup_model, deliver_ms, total_ms,
                length(COALESCE(text, '')) AS characters
         FROM dictations
         WHERE outcome IN ('pasted', 'copied')
           AND at >= datetime('now', ?)
           AND (? = 'both' OR mode = ?)
         ORDER BY at`,
      )
      .all(`-${days} days`, modeFlag, modeFlag);
    if (rows.length === 0) {
      console.error(`No successful dictations in the last ${days} day(s) for mode=${modeFlag}.`);
      return;
    }

    // One group per distinct path so raw/clean across backends and cleanup models stays legible.
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const cleanSuffix = row.mode === "clean" && row.cleanup_model ? ` · ${row.cleanup_model}` : "";
      const key = `${row.mode}` + (row.backend ? `/${row.backend}` : "") + (row.model ? ` (${row.model})` : "") + cleanSuffix;
      const bucket = groups.get(key) ?? [];
      bucket.push(row);
      groups.set(key, bucket);
    }

    const mode = modeFlag === "both" ? "raw+clean" : modeFlag;
    console.log(`\nSuccessful dictations, last ${days} day(s), mode=${mode}: ${rows.length}\n`);
    console.log(
      pad("group", 52) + pad("n", 4) + pad("chars", 6) + pad("rec", 7) + pad("tr-off", 7) + pad("start", 7) + pad("infer", 7) + pad("clean", 7) + pad("dlvr", 6) + pad("total", 7) + "p50/p95"
    );
    for (const [key, bucket] of groups) {
      const transcribes = bucket.map((r) => r.transcribe_ms ?? NaN);
      const totals = bucket.map((r) => r.total_ms ?? NaN);
      const chars = Math.round(Math.max(...bucket.map((r) => r.characters ?? 0)));
      console.log(
        pad(key, 52) +
          pad(String(bucket.length), 4) +
          pad(String(chars), 6) +
          pad(median(bucket.map((r) => r.recorded_ms ?? NaN))?.toFixed(0) ?? "–", 7) +
          pad(median(transcribes)?.toFixed(0) ?? "–", 7) +
          pad(median(bucket.map((r) => r.startup_ms ?? NaN))?.toFixed(0) ?? "–", 7) +
          pad(median(bucket.map((r) => r.infer_ms ?? NaN))?.toFixed(0) ?? "–", 7) +
          pad(median(bucket.map((r) => r.cleanup_ms ?? NaN))?.toFixed(0) ?? "–", 7) +
          pad(median(bucket.map((r) => r.deliver_ms ?? NaN))?.toFixed(0) ?? "–", 6) +
          pad(median(totals)?.toFixed(0) ?? "–", 7) +
          `${ms(percentile(totals, 50))} / ${ms(percentile(totals, 95))}`
      );
    }
    console.log("\n(tr-off = transcribe_ms total, start = helper spawn + model prepare,");
    console.log(" infer = inference only, clean = AI cleanup, dlvr = copy + paste, total = press-to-paste wait)\n");

    const failed = ro
      .query(`SELECT count(*) AS n FROM dictations WHERE outcome NOT IN ('pasted', 'copied') AND at >= datetime('now', ?)`)
      .get(`-${days} days`);
    if (failed && failed.n > 0) console.log(`(${failed.n} failed/empty dictations in the same window are not counted.)`);
  } finally {
    ro.close();
  }
}

function pad(value: string, width: number): string {
  return value.length >= width ? `${value} `.slice(0, width) + " " : value + " ".repeat(width - value.length + 1);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
