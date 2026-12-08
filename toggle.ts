#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { spawn } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanWithHttp, correctionPrompt, httpCleanupEnabled } from "./cleanup";
import { cleanViaDaemon, daemonEnabled, ensureDaemonStarted, stopDaemon, transcribeViaDaemon } from "./daemon";
import { DeliveryResult, DesktopIntegration } from "./desktop";
import { CHILD_ENV, HOME, findExecutable, findFile, run, setting, splitArgs } from "./runtime";

/**
 * Cross-platform speech-to-text toggle for desktop hotkeys.
 *
 * Press once to start recording, press again to stop. Transcription prefers the
 * Hex `@kitlangton/hex` embedded helper (`hex service --embedded`) and falls
 * back to parakeet-server, then parakeet-cli. The transcript is copied to the
 * clipboard and pasted; --clean additionally cleans it with pi.
 */

type State = {
  pid: number;
  audioPath: string;
  startedAt: string;
  logPath?: string;
};

/** One dictation, saved to history.db as a row with snake_case columns. Durations are in ms. */
type HistoryEntry = {
  at: string;
  mode: "raw" | "clean";
  outcome: "pasted" | "copied" | "no-speech" | "failed";
  recordedMs?: number;
  stopMs?: number;
  transcribeMs?: number;
  backend?: "hex" | "server" | "cli";
  /** Transcription model, when the backend can name it (Hex model id or Parakeet gguf). */
  model?: string;
  /** Backend startup outside inference: Hex helper create + model prepare. */
  startupMs?: number;
  /** Inference itself, excluding startup and delivery. */
  inferMs?: number;
  cleanupMs?: number;
  cleanupModel?: string;
  deliverMs?: number;
  totalMs?: number;
  raw?: string;
  text?: string;
  audioPath?: string;
};

const APP_TITLE = "STT";

// Deliberately not $TMPDIR. macOS runs com.apple.bsd.dirhelper daily at 03:35
// and deletes anything under /var/folders/.../T untouched for 3 days. state.json
// is written once when recording starts and never touched again, so a recording
// left running across that sweep loses its state file — which orphans the
// recorder process. It then holds the microphone open indefinitely, writing to
// an unlinked file that `ls` cannot show and whose disk space is never
// reclaimed. Observed in the wild: one ffmpeg alive for 9 days, 702 MB written.
const stateRoot = setting("STATE_DIR") || process.env.XDG_STATE_HOME || join(HOME, ".local/state");
// Keep the existing directory name so active installations do not lose state.
const stateDir = join(stateRoot, "macos-stt");
const stateFile = join(stateDir, "state.json");
const lockDir = join(stateDir, "processing.lock");
const lockPidFile = join(lockDir, "pid");
const decisionLockDir = join(stateDir, "decision.lock");
const decisionLockPidFile = join(decisionLockDir, "pid");
const statusPidFile = join(stateDir, "status.pid");
const historyFile = join(stateDir, "history.db");
const audioDir = setting("AUDIO_DIR") || stateDir;
const desktop = new DesktopIntegration(stateFile, lockDir, statusPidFile);

function usage(): string {
  return `Usage: toggle.ts [--help] [--raw] [--clean] [--portuguese]
                   [--stop] [--cancel] [--correct-stdin] [--serve] [--daemon-stop]

Toggle speech-to-text recording. The first invocation starts recording; the next
stops, transcribes, optionally cleans with HTTP LLM (or pi), copies, and pastes the result.

Options:
  --help             Show this help.
  --raw              Skip AI cleanup.
  --clean            Clean the English transcript (or translate PT->EN).
  --portuguese       Skip cleanup; Parakeet auto-detects Portuguese.
  --stop             Stop and transcribe an active recording; never start one.
  --cancel           Cancel an active recording, delete its partial audio, and
                     do not transcribe or paste it.
  --correct-stdin    Read transcript text from stdin, clean it if available,
                     copy it, and paste it. Does not record audio.
  --serve            Run the configured warm transcription server in the foreground.
  --daemon-stop      Stop the background warm Hex/HTTP daemon if running.

Environment:
  STT_DAEMON           Set to 0 to disable the warm Hex/HTTP background daemon.
  STT_DAEMON_IDLE_SECONDS  Seconds before the idle daemon exits (default: 1800).
  STT_HEX              Set to 0 to skip the Hex backend.
  STT_HEX_BIN          Hex executable; otherwise /Applications/Hex.app/Contents/MacOS/hex.
  STT_HEX_MODEL        Hex model id (default: cohere_transcribe_2_nano, multilingual).
                       Use parakeet_v3 for the previous default, or
                       parakeet_unified_en for English-only dictation.
  STT_HEX_LANGUAGE     BCP-47 language hint for Hex; empty lets Parakeet detect it.
  STT_HEX_TIMEOUT_MS   Hex transcription timeout (default: 300000).
  STT_CLEANUP_BACKEND  Cleanup backend: auto (default, HTTP then pi), http, or pi.
  STT_CLEANUP_PROVIDER HTTP provider order: fireworks (default) or opencode-go.
  STT_CLEANUP_MODEL    Override model for the primary HTTP cleanup provider.
  STT_CLEANUP_URL      Custom OpenAI-compatible base URL (requires STT_CLEANUP_API_KEY + STT_CLEANUP_MODEL).
  STT_NATIVE_PASTE     Set to 0 on macOS to use osascript instead of native CGEvent paste.
  STT_PARAKEET_BIN     parakeet-cli path; otherwise searched on PATH.
  STT_PARAKEET_MODEL   parakeet gguf model path.
  STT_USE_SERVER       Set to 0 to always use the transcription CLI.
  STT_PI_BIN           pi path; otherwise searched on PATH.
  STT_STATE_DIR        State directory parent (default: XDG_STATE_HOME or ~/.local/state).
  STT_AUDIO_DIR        Recording directory (default: the state directory).
  STT_KEEP_AUDIO       Keep audio after successful delivery when true.
  STT_HISTORY          Set to 0 to stop saving transcripts and timings to history.db.
  STT_RECORD_CMD       Recorder command template; {audio} is replaced with the WAV path.
  STT_COPY_CMD         Clipboard command. Transcript text is passed on stdin.
  STT_PASTE_CMD        Auto-paste command, or "none" to copy only.
  STT_AUTO_PASTE       Set to 0 to copy without simulating a paste.
  STT_PASTE_DELAY_MS   Delay before auto-paste (default: 30 native, 150 osascript).
  STT_FFMPEG_INPUT     macOS AVFoundation input (:default) or Linux input (default).
  STT_FFMPEG_FORMAT    Linux ffmpeg input format (default: pulse; use alsa if needed).

The old MACOS_STT_* names remain accepted for compatibility.

Model setup example (outside this repo):
  export STT_PARAKEET_MODEL=~/.local/share/parakeet-cpp/tdt-0.6b-v3-q8_0.gguf
`;
}

function ensureDirs(): void {
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(audioDir, { recursive: true });
}

function notify(title: string, message: string): void {
  console.error(`${title}: ${message}`);
}

function resolveParakeetBin(): string | undefined {
  return findExecutable([
    setting("PARAKEET_BIN"),
    "parakeet-cli",
    join(HOME, ".local/bin/parakeet-cli"),
    "/opt/homebrew/bin/parakeet-cli",
    "/usr/local/bin/parakeet-cli",
    join(HOME, ".nix-profile/bin/parakeet-cli"),
    "/run/current-system/sw/bin/parakeet-cli",
  ]);
}

function resolveParakeetServerBin(): string | undefined {
  return findExecutable([
    setting("PARAKEET_SERVER_BIN"),
    "parakeet-server",
    join(HOME, ".local/bin/parakeet-server"),
    "/opt/homebrew/bin/parakeet-server",
    "/usr/local/bin/parakeet-server",
    join(HOME, ".nix-profile/bin/parakeet-server"),
    "/run/current-system/sw/bin/parakeet-server",
  ]);
}

function resolveParakeetModel(): string | undefined {
  // Ordered best-first. tdt-0.6b-v3 is NVIDIA's multilingual TDT transducer
  // (25 European languages incl. Portuguese); q8_0 is WER 0 vs NeMo. The
  // ~/.cache paths are where parakeet-server stashes alias downloads.
  return findFile([
    setting("PARAKEET_MODEL"),
    join(HOME, ".local/share/parakeet-cpp/tdt-0.6b-v3-q8_0.gguf"),
    join(HOME, ".local/share/parakeet-cpp/tdt-0.6b-v3-f16.gguf"),
    join(HOME, ".local/share/parakeet-cpp/parakeet-tdt-0.6b-v3-q8_0.gguf"),
    join(HOME, ".local/share/parakeet-cpp/tdt-0.6b-v2-q8_0.gguf"),
    join(HOME, ".local/share/parakeet-cpp/tdt_ctc-110m-f16.gguf"),
    join(HOME, ".cache/parakeet.cpp/models/tdt-0.6b-v3-f16.gguf"),
    join(HOME, ".cache/parakeet.cpp/models/tdt_ctc-110m-f16.gguf"),
  ]);
}

function resolvePiBin(): string | undefined {
  return findExecutable([
    setting("PI_BIN"),
    "pi",
    join(HOME, ".nix-profile/bin/pi"),
    "/run/current-system/sw/bin/pi",
    "/opt/homebrew/bin/pi",
    "/usr/local/bin/pi",
  ]);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
    } catch {
      // Ignore already-exited processes and platforms that do not support groups.
    }
  }
}

function readState(): State | undefined {
  if (!existsSync(stateFile)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as State;
    if (typeof parsed.pid === "number" && parsed.audioPath && parsed.startedAt) return parsed;
  } catch (error) {
    console.error(`Invalid state file ${stateFile}: ${String(error)}`);
  }
  rmSync(stateFile, { force: true });
  return undefined;
}

function writeState(state: State): void {
  writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function removeState(): void {
  rmSync(stateFile, { force: true });
}

function processing(): boolean {
  if (!existsSync(lockDir)) return false;
  try {
    const ownerPid = Number(readFileSync(lockPidFile, "utf8"));
    if (Number.isFinite(ownerPid) && isPidAlive(ownerPid)) return true;
  } catch {
    // Locks from older versions have no owner and are safe to reclaim.
  }
  console.error(`Removing stale processing lock: ${lockDir}`);
  rmSync(lockDir, { recursive: true, force: true });
  return false;
}

/**
 * Serialises the read-state/start-recorder/write-state decision.
 *
 * Without it two near-simultaneous invocations (a double tap, or skhd firing
 * twice) both observe "nothing is recording", both spawn a recorder, and the
 * second writeState() overwrites the first's pid — orphaning that recorder
 * permanently. It then holds the microphone until it is killed by hand. This is
 * separate from the processing lock: it is held for milliseconds and must not
 * make the indicator show "transcribing".
 */
async function withDecisionLock<T>(fn: () => T): Promise<T | undefined> {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      mkdirSync(decisionLockDir);
      break;
    } catch {
      let stale = false;
      try {
        const owner = Number(readFileSync(decisionLockPidFile, "utf8"));
        stale = Number.isFinite(owner)
          ? !isPidAlive(owner)
          : Date.now() - statSync(decisionLockDir).mtimeMs > 250;
      } catch {
        // mkdir and writing the owner file are separate operations. Another
        // process can observe the directory during that tiny gap. Only reclaim
        // an ownerless lock after it has had time to finish initialization.
        try {
          stale = Date.now() - statSync(decisionLockDir).mtimeMs > 250;
        } catch {
          continue;
        }
      }
      if (stale) {
        rmSync(decisionLockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        console.error(`Timed out waiting for ${decisionLockDir}`);
        return undefined;
      }
      await sleep(20);
    }
  }

  try {
    writeFileSync(decisionLockPidFile, String(process.pid), { mode: 0o600 });
    return fn();
  } finally {
    rmSync(decisionLockDir, { recursive: true, force: true });
  }
}

/**
 * Kills recorders writing into our audio directory that the current state file
 * does not know about. Cleans up orphans left by older versions, or by a crash
 * between spawning the recorder and writing the state file.
 */
function reapOrphanRecorders(keepPid?: number): void {
  const prefix = join(audioDir, "recording-");
  const ps = findExecutable(["ps", "/bin/ps", "/usr/bin/ps"]);
  if (!ps) return;
  const listing = run(ps, ["-eo", "pid=,command="], undefined, 5000);
  if (listing.status !== 0) return;

  for (const line of listing.stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!match[2].includes(prefix)) continue;
    if (pid === keepPid || pid === process.pid) continue;
    console.error(`Reaping orphaned recorder pid=${pid}`);
    signalProcessTree(pid, "SIGINT");
    signalProcessTree(pid, "SIGTERM");
  }
}

async function withLock<T>(fn: () => Promise<T>): Promise<T | undefined> {
  ensureDirs();
  if (processing()) {
    notify(APP_TITLE, "Already processing a recording; please wait.");
    console.error(`Lock exists: ${lockDir}`);
    return undefined;
  }
  try {
    mkdirSync(lockDir);
    writeFileSync(lockPidFile, String(process.pid), { mode: 0o600 });
  } catch {
    notify(APP_TITLE, "Already processing a recording; please wait.");
    console.error(`Lock exists: ${lockDir}`);
    return undefined;
  }
  try {
    return await fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "unknown";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function logTiming(label: string, startedAtMs: number): void {
  console.error(`[timing] ${label}: ${formatDuration(Date.now() - startedAtMs)}`);
}

function maxRecordingSeconds(): number {
  const parsed = Number(setting("MAX_RECORDING_SECONDS") || 1800);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1800;
}

function startRecording(): void {
  ensureDirs();
  const audioPath = join(audioDir, `recording-${timestamp()}.wav`);
  const logPath = join(stateDir, `recording-${timestamp()}.log`);
  const recorder = desktop.startRecorder(audioPath, maxRecordingSeconds());
  if ("error" in recorder) {
    notify(APP_TITLE, recorder.error);
    process.exitCode = 1;
    return;
  }
  writeState({ pid: recorder.pid, audioPath, startedAt: new Date().toISOString(), logPath });
  desktop.showStatus();
  // Warm Hex, cleanup TLS, and native paste helper while the user is speaking.
  if (hexEnabled()) ensureDaemonStarted(stateDir);
  desktop.precompilePasteHelper();
  notify(APP_TITLE, "Recording started. Press the hotkey again to transcribe.");
  console.error(`Recording started: pid=${recorder.pid} audio=${audioPath}`);
}

async function terminateRecorder(state: State): Promise<void> {
  if (!isPidAlive(state.pid)) return;
  signalProcessTree(state.pid, "SIGINT");
  if (await waitForPidExit(state.pid, 700)) return;
  signalProcessTree(state.pid, "SIGTERM");
  if (await waitForPidExit(state.pid, 500)) return;
  signalProcessTree(state.pid, "SIGKILL");
  await waitForPidExit(state.pid, 200);
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) await sleep(20);
  return !isPidAlive(pid);
}

async function stopRecording(state: State, raw = true): Promise<void> {
  const stopStartedAtMs = Date.now();
  const recordingStartedAtMs = Date.parse(state.startedAt);
  const entry: HistoryEntry = { at: new Date(stopStartedAtMs).toISOString(), mode: raw ? "raw" : "clean", outcome: "failed" };
  removeState();
  await terminateRecorder(state);
  logTiming("stop recorder", stopStartedAtMs);
  entry.stopMs = Date.now() - stopStartedAtMs;
  if (Number.isFinite(recordingStartedAtMs)) {
    entry.recordedMs = stopStartedAtMs - recordingStartedAtMs;
    console.error(`[timing] recorded audio: ${formatDuration(Date.now() - recordingStartedAtMs)}`);
  }
  desktop.showStatus();
  notify(APP_TITLE, raw ? "Transcribing recording…" : "Transcribing and cleaning recording…");
  console.error(`Processing audio: ${state.audioPath}${raw ? " (no AI cleanup)" : ""}`);
  await processAudio(state.audioPath, raw, entry);
  entry.totalMs = Date.now() - stopStartedAtMs;
  if (existsSync(state.audioPath)) entry.audioPath = state.audioPath;
  saveHistory(entry);
}

function saveHistory(entry: HistoryEntry): void {
  if (/^(0|false|no)$/i.test(setting("HISTORY") || "1")) return;
  try {
    const db = openHistory();
    insertHistory(db, entry);
    db.close();
  } catch (error) {
    console.error(`Failed to write history: ${String(error)}`);
  }
}

function openHistory(): Database {
  const created = !existsSync(historyFile);
  const db = new Database(historyFile);
  // Transcripts are private; SQLite gives its -wal and -shm files the same mode.
  if (created) chmodSync(historyFile, 0o600);
  db.exec(`
    PRAGMA busy_timeout = 2000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS dictations (
      id            INTEGER PRIMARY KEY,
      at            TEXT NOT NULL,
      mode          TEXT NOT NULL,
      outcome       TEXT NOT NULL,
      recorded_ms   INTEGER,
      stop_ms       INTEGER,
      transcribe_ms INTEGER,
      backend       TEXT,
      model         TEXT,
      startup_ms    INTEGER,
      infer_ms      INTEGER,
      cleanup_ms    INTEGER,
      cleanup_model TEXT,
      deliver_ms    INTEGER,
      total_ms      INTEGER,
      raw           TEXT,
      text          TEXT,
      audio_path    TEXT
    );
    CREATE INDEX IF NOT EXISTS dictations_at ON dictations (at);
  `);
  for (const [column, definition] of [["model", "TEXT"], ["startup_ms", "INTEGER"], ["infer_ms", "INTEGER"]] as const) {
    const info = db.query<{ name: string }>("PRAGMA table_info(dictations)").all();
    if (!info.some((row) => row.name === column)) {
      db.exec(`ALTER TABLE dictations ADD COLUMN ${column} ${definition}`);
    }
  }
  importLegacyHistory(db);
  return db;
}

/** Moves entries from the history.jsonl that earlier versions wrote. */
function importLegacyHistory(db: Database): void {
  const legacyFile = join(stateDir, "history.jsonl");
  if (!existsSync(legacyFile)) return;
  const lines = readFileSync(legacyFile, "utf8").split("\n").filter((line) => line.trim());
  db.transaction(() => {
    for (const line of lines) {
      try {
        insertHistory(db, JSON.parse(line) as HistoryEntry);
      } catch {
        // A partial line from an interrupted write.
      }
    }
  })();
  renameSync(legacyFile, `${legacyFile}.imported`);
}

function insertHistory(db: Database, entry: HistoryEntry): void {
  const fields = Object.entries(entry).filter(([, value]) => value !== undefined);
  const columns = fields.map(([key]) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
  db.query(`INSERT INTO dictations (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...fields.map(([, value]) => value as string | number));
}

async function cancelRecording(): Promise<void> {
  if (processing()) {
    notify(APP_TITLE, "Cancellation is only available while recording; processing will continue.");
    console.error(`Lock exists: ${lockDir}`);
    return;
  }

  // Claim the recording under the same lock the start/stop decision uses.
  const state = await withDecisionLock((): State | undefined => {
    const current = readState();
    if (!current || !isPidAlive(current.pid)) {
      if (current) removeState();
      return undefined;
    }
    removeState();
    return current;
  });

  if (!state) {
    notify(APP_TITLE, "No recording to cancel.");
    console.error("No active recording to cancel.");
    reapOrphanRecorders();
    return;
  }

  await terminateRecorder(state);
  rmSync(state.audioPath, { force: true });
  desktop.showStatus();
  notify(APP_TITLE, "Recording cancelled.");
  console.error(`Recording cancelled; deleted partial audio: ${state.audioPath}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parakeetServerUrl(): string {
  return (setting("PARAKEET_SERVER_URL") || "http://127.0.0.1:8911").replace(/\/+$/, "");
}

function serverEnabled(): boolean {
  return !/^(0|false|no)$/i.test(setting("USE_SERVER") || "1");
}

function hexEnabled(): boolean {
  return !/^(0|false|no)$/i.test(setting("HEX") || "1");
}

function resolveHexBin(): string | undefined {
  return findExecutable([
    setting("HEX_BIN"),
    "/Applications/Hex.app/Contents/MacOS/hex",
    "hex",
    join(HOME, ".nix-profile/bin/hex"),
    "/run/current-system/sw/bin/hex",
    "/opt/homebrew/bin/hex",
    "/usr/local/bin/hex",
  ]);
}

/** Hex model id. Defaults to Cohere Transcribe 2 Nano (Hex 3.7+): multilingual
 * with auto-detection, faster than parakeet_v3 in local benchmarks. */
function hexModel(): string {
  return setting("HEX_MODEL") || "cohere_transcribe_2_nano";
}

/**
 * Transcribe with Hex's native helper (`hex service --embedded`, spawned directly;
 * Hex's desktop app is not needed). Uses the low-level client because the
 * model-bound transcriber always binds a language, while the low-level
 * transcribe request lets parakeet_v3 auto-detect, matching parakeet-server.
 * `models.prepare` handles first-run model download and is fast when installed.
 * The SDK's models.list() is avoided: its catalog decoder rejects entries new
 * Hex apps emit.
 */
async function transcribeViaHex(audioPath: string): Promise<BackendResult> {
  const model = hexModel();
  const language = setting("HEX_LANGUAGE");
  const timeoutMs = Number(setting("HEX_TIMEOUT_MS") || 300_000);

  if (daemonEnabled()) {
    const startedAtMs = Date.now();
    const daemonResult = await transcribeViaDaemon(stateDir, audioPath, model, language, timeoutMs);
    if (daemonResult) {
      logTiming(
        `hex transcription via daemon (${daemonResult.model}: startup ${formatDuration(daemonResult.startupMs)}, infer ${formatDuration(daemonResult.inferMs)})`,
        startedAtMs,
      );
      return daemonResult;
    }
  }

  const hex = resolveHexBin();
  if (!hex) throw new Error("Hex executable not found");

  let Hex: typeof import("@kitlangton/hex");
  try {
    Hex = await import("@kitlangton/hex");
  } catch (error) {
    throw new Error(`@kitlangton/hex unavailable (${error instanceof Error ? error.message : String(error)})`);
  }

  const startedAtMs = Date.now();
  const host = await Hex.create({ command: [hex, "service", "--embedded"] });
  try {
    await host.client.models.prepare(model, {
      onProgress(progress) {
        if (progress.type === "downloading" && progress.downloadedBytes === 0) {
          console.error(`[hex] downloading model ${model} (${progress.totalBytes} bytes)`);
        }
      },
    });
    const startupMs = Date.now() - startedAtMs;
    const inferStartedAtMs = Date.now();
    const result = await host.client.transcribe({
      audio: { data: new Uint8Array(readFileSync(audioPath)), contentType: "audio/wav" },
      model,
      language,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const inferMs = Date.now() - inferStartedAtMs;
    logTiming(`hex transcription (${model}: startup ${formatDuration(startupMs)}, infer ${formatDuration(inferMs)})`, startedAtMs);
    console.error(`[hex] model=${model} ms=${Date.now() - startedAtMs} audio=${result.durationMs}ms chars=${result.transcript.length}`);
    return {
      text: result.transcript ? [result.transcript] : [],
      model,
      startupMs,
      inferMs,
    };
  } finally {
    await host.close();
  }
}

/** What a transcription backend returns. text is undefined on recoverable
 * failure (the caller falls back); an empty array means the backend heard
 * no speech. startupMs/inferMs split half of transcribeMs: startup is
 * process spawn + model prepare, inference is the recognition itself. */
type BackendResult = {
  text?: string[];
  model?: string;
  startupMs?: number;
  inferMs?: number;
};

/**
 * Parakeet server uses an OpenAI-compatible endpoint and keeps the model
 * resident. It emits punctuation and auto-detects the spoken language.
 */
async function transcribeViaServer(audioPath: string): Promise<BackendResult | undefined> {
  if (!serverEnabled()) return undefined;
  const startedAtMs = Date.now();
  const url = `${parakeetServerUrl()}/v1/audio/transcriptions`;

  try {
    const form = new FormData();
    form.append("file", new Blob([readFileSync(audioPath)]), "audio.wav");
    form.append("response_format", "verbose_json");

    const response = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(Number(setting("SERVER_TIMEOUT_MS") || 300_000)),
    });
    if (!response.ok) {
      console.error(`[parakeet] ${url} returned ${response.status}; falling back to parakeet-cli`);
      return undefined;
    }

    const payload = (await response.json()) as { text?: string };
    logTiming("parakeet transcription (server)", startedAtMs);
    return payload.text
      ? { text: [payload.text], inferMs: Date.now() - startedAtMs }
      : { text: [], inferMs: Date.now() - startedAtMs };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[parakeet] ${url} unavailable (${reason}); falling back to parakeet-cli`);
    return undefined;
  }
}

function transcribeViaCli(audioPath: string): BackendResult | undefined {
  const startedAtMs = Date.now();
  const cli = resolveParakeetBin();
  const model = resolveParakeetModel();
  if (!cli || !model) {
    const missing = !cli ? "parakeet-cli binary" : "parakeet model";
    notify(APP_TITLE, `Missing ${missing}; audio left at ${audioPath}`);
    console.error(
      `Missing ${missing}. Install parakeet.cpp and set STT_PARAKEET_MODEL, or download a gguf to ~/.local/share/parakeet-cpp/. Audio: ${audioPath}`
    );
    return undefined;
  }

  const result = run(
    cli,
    ["transcribe", "--model", model, "--input", audioPath],
    undefined,
    Number(setting("PARAKEET_TIMEOUT_MS") || 300_000)
  );
  logTiming("parakeet transcription (cli)", startedAtMs);

  if (result.status !== 0) {
    console.error(`parakeet failed with status ${result.status}`);
    if (result.stderr.trim()) console.error(result.stderr.trim());
    return undefined;
  }
  const text = result.stdout.trim();
  return text
    ? { text: [text], model: model.split("/").pop(), inferMs: Date.now() - startedAtMs }
    : { text: [], model: model.split("/").pop(), inferMs: Date.now() - startedAtMs };
}

async function transcribe(audioPath: string, entry: HistoryEntry, language?: string): Promise<string | undefined> {
  const startedAtMs = Date.now();
  const hex = hexEnabled()
    ? await transcribeViaHex(audioPath).catch((error) => {
        console.error(`[hex] ${error instanceof Error ? error.message : String(error)}; falling back to parakeet`);
        return undefined;
      })
    : undefined;
  const server = hex ? undefined : await transcribeViaServer(audioPath);
  const cli = hex || server ? undefined : transcribeViaCli(audioPath);
  const chosen = hex ?? server ?? cli;
  entry.backend = hex ? "hex" : server ? "server" : "cli";
  if (chosen) {
    if (chosen.model) entry.model = chosen.model;
    if (chosen.startupMs !== undefined) entry.startupMs = chosen.startupMs;
    if (chosen.inferMs !== undefined) entry.inferMs = chosen.inferMs;
  }
  const segments = chosen?.text;
  entry.transcribeMs = Date.now() - startedAtMs;
  if (!segments) {
    notify(APP_TITLE, `Transcription failed; audio left at ${audioPath}`);
    return undefined;
  }

  const transcript = segmentsToText(segments);

  if (!transcript || /^\[(BLANK_AUDIO|MUSIC|SILENCE)\]$/i.test(transcript)) {
    entry.outcome = "no-speech";
    notify(APP_TITLE, `No speech detected; audio left at ${audioPath}`);
    const inputHelp = process.platform === "darwin"
      ? 'Try STT_FFMPEG_INPUT=:1 (list devices with: ffmpeg -f avfoundation -list_devices true -i "").'
      : "Check STT_FFMPEG_INPUT and STT_FFMPEG_FORMAT for your PulseAudio, PipeWire, or ALSA source.";
    console.error(`Parakeet returned no speech; likely silent or wrong microphone input. ${inputHelp}`);
    return undefined;
  }

  return transcript;
}

/** Join transcript segments into a single normalized block of text. */
function segmentsToText(segments: string[]): string {
  return segments
    .map(stripAnnotations)
    .filter((text) => text.length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripAnnotations(text: string): string {
  return text
    .replace(/\[(BLANK_AUDIO|MUSIC|SILENCE|INAUDIBLE|NOISE)\]/gi, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}


function previewText(text: string, maxLength = 1000): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
}

function piModel(): string {
  // Benchmark (pi-bench.ts, 2026-11): glm-5.3-flash ~2s vs luna ~4.5s, always
  // faithful (incl. PT->EN). minimax/gpt-6-luna were faster-but-drifting.
  return setting("PI_MODEL") || "opencode-go/glm-5.3-flash";
}

function cleanWithPi(raw: string): string {
  const startedAtMs = Date.now();
  const pi = resolvePiBin();
  if (!pi) {
    notify(APP_TITLE, "pi not found; using raw transcript.");
    console.error("pi not found; set STT_PI_BIN to enable cleanup.");
    return raw;
  }

  const model = piModel();
  const thinking = setting("PI_THINKING") || "off";
  console.error(`[pi] before cleanup: model=${model} thinking=${thinking} chars=${raw.length}`);
  console.error(`[pi] raw transcript: ${previewText(raw)}`);
  const result = run(pi, ["--model", model, "--thinking", thinking, "-nt", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "-nc", "--print"], correctionPrompt(raw), Number(setting("PI_TIMEOUT_MS") || 120_000));
  logTiming("pi cleanup", startedAtMs);
  const cleaned = result.stdout.trim();
  console.error(`[pi] after cleanup: status=${result.status} chars=${cleaned.length}`);
  if (cleaned) console.error(`[pi] cleaned transcript: ${previewText(cleaned)}`);
  if (result.status !== 0 || !cleaned) {
    notify(APP_TITLE, "pi cleanup failed; using raw transcript.");
    console.error(`pi failed with status ${result.status}`);
    if (result.stderr.trim()) console.error(result.stderr.trim());
    return raw;
  }
  return cleaned;
}

async function cleanTranscript(raw: string): Promise<{ text: string; model: string }> {
  if (httpCleanupEnabled()) {
    const startedAtMs = Date.now();
    const viaDaemon = daemonEnabled() ? await cleanViaDaemon(stateDir, raw) : undefined;
    if (viaDaemon) {
      logTiming(`http cleanup via daemon (${viaDaemon.model})`, startedAtMs);
      return { text: viaDaemon.text, model: viaDaemon.model };
    }
    const direct = await cleanWithHttp(raw);
    if (direct) {
      logTiming(`http cleanup (${direct.model})`, startedAtMs);
      return { text: direct.text, model: direct.model };
    }
    if ((setting("CLEANUP_BACKEND") || "auto").toLowerCase() === "http") {
      notify(APP_TITLE, "HTTP cleanup failed; using raw transcript.");
      return { text: raw, model: "http/failed" };
    }
    console.error("[cleanup] direct HTTP unavailable; falling back to pi");
  }
  return { text: cleanWithPi(raw), model: piModel() };
}

async function copyAndPaste(text: string): Promise<DeliveryResult> {
  const delivery = await desktop.deliverText(text);
  if (!delivery.copied) {
    notify(APP_TITLE, "Failed to copy transcript to clipboard.");
    if (delivery.error) console.error(delivery.error);
    process.exitCode = 1;
    return delivery;
  }

  if (!delivery.pasted) {
    notify(APP_TITLE, delivery.pasteAttempted
      ? "Transcript copied. Automatic paste failed; paste manually."
      : "Transcript copied to the clipboard.");
    if (delivery.error) console.error(delivery.error);
    return delivery;
  }
  notify(APP_TITLE, "Transcript pasted.");
  return delivery;
}

async function processAudio(audioPath: string, raw: boolean, entry: HistoryEntry): Promise<void> {
  const totalStartedAtMs = Date.now();
  if (!existsSync(audioPath)) {
    notify(APP_TITLE, `Audio file not found: ${audioPath}`);
    process.exitCode = 1;
    return;
  }

  const transcript = await transcribe(audioPath, entry);
  if (!transcript) {
    process.exitCode = 1;
    return;
  }
  let finalText = transcript;
  if (!raw) {
    const cleanupStartedAtMs = Date.now();
    const cleaned = await cleanTranscript(transcript);
    finalText = cleaned.text;
    entry.cleanupMs = Date.now() - cleanupStartedAtMs;
    entry.cleanupModel = cleaned.model;
  }
  entry.text = finalText;
  if (finalText !== transcript) entry.raw = transcript;

  const deliverStartedAtMs = Date.now();
  const delivery = await copyAndPaste(finalText);
  entry.deliverMs = Date.now() - deliverStartedAtMs;
  if (delivery.copied) entry.outcome = delivery.pasted ? "pasted" : "copied";

  if (delivery.copied && !/^(1|true|yes)$/i.test(setting("KEEP_AUDIO") || "")) {
    rmSync(audioPath, { force: true });
  }

  logTiming("total processing", totalStartedAtMs);
}

/** Start parakeet-server with the resolved model and configured URL. */
function serve(): never | void {
  const server = resolveParakeetServerBin();
  if (!server) {
    console.error("Missing parakeet-server binary; cannot start the transcription server.");
    process.exitCode = 1;
    return;
  }
  const url = new URL(parakeetServerUrl());
  // A local gguf if available; otherwise parakeet-server downloads this alias.
  const model = resolveParakeetModel() ?? "tdt-0.6b-v3";
  const args = [
    "--model", model,
    "--host", url.hostname,
    "--port", url.port || "8911",
    ...splitArgs(setting("SERVER_ARGS") || ""),
  ];
  console.error(`Starting parakeet-server: ${server} ${args.join(" ")}`);
  const child = spawn(server, args, { stdio: "inherit", env: CHILD_ENV });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

async function correctStdin(raw = false): Promise<void> {
  const input = readFileSync(0, "utf8").trim();
  if (!input) {
    console.error("No stdin transcript provided.");
    process.exitCode = 1;
    return;
  }
  const finalText = raw ? input : (await cleanTranscript(input)).text;
  await copyAndPaste(finalText);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(usage());
    return;
  }
  const explicitRaw = args.includes("--raw");
  const portuguese = args.includes("--portuguese");
  const clean = args.includes("--clean") || /^(1|true|yes)$/i.test(setting("CLEAN") || "");
  const raw = explicitRaw || portuguese || !clean || /^(1|true|yes)$/i.test(setting("RAW") || "");
  // The menu-bar item finishes with --stop, so a stale click cannot start a recording.
  const stopOnly = args.includes("--stop");
  if (args.includes("--serve")) {
    serve();
    return;
  }
  if (args.includes("--daemon-stop")) {
    const stopped = await stopDaemon(stateDir);
    console.error(stopped ? "Daemon stopped." : "No running daemon found.");
    return;
  }
  if (args.includes("--cancel")) {
    ensureDirs();
    await cancelRecording();
    return;
  }
  if (args.includes("--correct-stdin")) {
    await correctStdin(raw);
    return;
  }

  ensureDirs();

  // Decide start-vs-stop under a lock, so a double press cannot start two
  // recorders. The lock is released before any transcription work.
  const pending = await withDecisionLock((): State | undefined => {
    const state = readState();
    const recording = state !== undefined && isPidAlive(state.pid);

    if (state && !recording) {
      console.error(`Removing stale state for dead pid ${state.pid}`);
      removeState();
    }

    if (!recording) {
      if (stopOnly) {
        console.error("No active recording to stop.");
        return undefined;
      }
      if (processing()) {
        notify(APP_TITLE, "Already processing a recording; please wait.");
        console.error(`Lock exists: ${lockDir}`);
        return undefined;
      }
      reapOrphanRecorders();
      startRecording();
      return undefined;
    }

    // Claim the stop by clearing the state now, so a concurrent invocation
    // cannot also try to stop the same recording.
    removeState();
    return state;
  });

  if (pending) await withLock(() => stopRecording(pending, raw));
}

main().catch((error) => {
  notify(APP_TITLE, `Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
  process.exitCode = 1;
});
