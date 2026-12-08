#!/usr/bin/env bun
import { spawn } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanWithHttp, prewarmCleanupEndpoint } from "./cleanup";
import { CHILD_ENV, HOME, findExecutable, setting } from "./runtime";

/**
 * Warm local STT daemon over a Unix domain socket.
 *
 * Keeps Hex's native helper (`hex service --embedded`) and model resident plus
 * warm HTTP keep-alive connections to the cleanup provider, cutting ~600ms of
 * Hex startup and cold TLS handshakes on every dictation. Auto-starts when
 * recording begins and exits cleanly after an idle timeout.
 */

export type DaemonTranscribeResult = {
  text: string[];
  model: string;
  startupMs: number;
  inferMs: number;
};

export type DaemonCleanResult = {
  text: string;
  model: string;
  provider: string;
  ms: number;
};

export function daemonEnabled(): boolean {
  return !/^(0|false|no)$/i.test(setting("DAEMON") || "1");
}

export function daemonSocketPath(stateDir: string): string {
  return join(stateDir, "daemon.sock");
}

export function daemonPidPath(stateDir: string): string {
  return join(stateDir, "daemon.pid");
}

function defaultStateDir(): string {
  const root = setting("STATE_DIR") || process.env.XDG_STATE_HOME || join(HOME, ".local/state");
  return join(root, "macos-stt");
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

function defaultHexModel(): string {
  return setting("HEX_MODEL") || "cohere_transcribe_2_nano";
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function daemonFetch<T>(
  socketPath: string,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T | undefined> {
  if (!existsSync(socketPath)) return undefined;
  const { timeoutMs = 5_000, ...rest } = init;
  try {
    const response = await fetch(`http://localhost${path}`, {
      ...rest,
      unix: socketPath,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
    if (!response.ok) return undefined;
    return (await response.json()) as T;
  } catch {
    return undefined;
  }
}

export async function isDaemonHealthy(stateDir: string): Promise<boolean> {
  const health = await daemonFetch<{ ok?: boolean }>(daemonSocketPath(stateDir), "/health", { timeoutMs: 400 });
  return health?.ok === true;
}

/**
 * Fire-and-forget daemon boot. Safe to call when recording starts so Hex and
 * TLS finish warming in the background while the user is still speaking.
 */
export function ensureDaemonStarted(stateDir: string): void {
  if (!daemonEnabled()) return;
  const pidPath = daemonPidPath(stateDir);
  if (existsSync(pidPath)) {
    try {
      const pid = Number(readFileSync(pidPath, "utf8"));
      if (Number.isFinite(pid) && isPidAlive(pid) && existsSync(daemonSocketPath(stateDir))) {
        return;
      }
    } catch {
      // Stale or unreadable pid file; proceed to spawn.
    }
  }

  mkdirSync(stateDir, { recursive: true });
  const script = join(import.meta.dir, "daemon.ts");
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: "ignore",
    env: {
      ...CHILD_ENV,
      STT_STATE_DIR: setting("STATE_DIR") || process.env.XDG_STATE_HOME || join(HOME, ".local/state"),
    },
  });
  child.unref();
}

export async function stopDaemon(stateDir: string): Promise<boolean> {
  const socketPath = daemonSocketPath(stateDir);
  const res = await daemonFetch<{ ok?: boolean }>(socketPath, "/shutdown", { method: "POST", timeoutMs: 1_500 });
  if (res?.ok) return true;
  const pidPath = daemonPidPath(stateDir);
  if (existsSync(pidPath)) {
    try {
      const pid = Number(readFileSync(pidPath, "utf8"));
      if (Number.isFinite(pid) && isPidAlive(pid)) process.kill(pid, "SIGTERM");
    } catch {
      // Ignore already-dead process.
    }
  }
  rmSync(socketPath, { force: true });
  rmSync(pidPath, { force: true });
  return false;
}

export async function transcribeViaDaemon(
  stateDir: string,
  audioPath: string,
  model: string,
  language: string | undefined,
  timeoutMs: number,
): Promise<DaemonTranscribeResult | undefined> {
  if (!daemonEnabled()) return undefined;
  const socketPath = daemonSocketPath(stateDir);
  if (!existsSync(socketPath)) return undefined;
  return await daemonFetch<DaemonTranscribeResult>(socketPath, "/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audioPath, model, language }),
    timeoutMs,
  });
}

export async function cleanViaDaemon(
  stateDir: string,
  raw: string,
  opts?: { provider?: string; model?: string; timeoutMs?: number },
): Promise<DaemonCleanResult | undefined> {
  if (!daemonEnabled()) return undefined;
  const socketPath = daemonSocketPath(stateDir);
  if (!existsSync(socketPath)) return undefined;
  return await daemonFetch<DaemonCleanResult>(socketPath, "/clean", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw, provider: opts?.provider, model: opts?.model }),
    timeoutMs: opts?.timeoutMs ?? 25_000,
  });
}

// --- Daemon server process ---------------------------------------------------

async function runDaemonServer(): Promise<void> {
  const stateDir = defaultStateDir();
  mkdirSync(stateDir, { recursive: true });
  const socketPath = daemonSocketPath(stateDir);
  const pidPath = daemonPidPath(stateDir);

  if (await isDaemonHealthy(stateDir)) {
    return;
  }
  rmSync(socketPath, { force: true });

  type HexModule = typeof import("@kitlangton/hex");
  type HexHost = Awaited<ReturnType<HexModule["create"]>>;

  let hexMod: HexModule | undefined;
  let host: HexHost | undefined;
  const preparedModels = new Set<string>();
  let readyPromise: Promise<void> | undefined;
  let hexQueue: Promise<unknown> = Promise.resolve();
  let inFlight = 0;
  let shuttingDown = false;

  const idleSeconds = Number(setting("DAEMON_IDLE_SECONDS") || 1800);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  function touchIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    if (!Number.isFinite(idleSeconds) || idleSeconds <= 0) return;
    idleTimer = setTimeout(() => {
      if (inFlight === 0) void shutdown();
      else touchIdle();
    }, idleSeconds * 1000);
  }

  async function closeHost(): Promise<void> {
    const current = host;
    host = undefined;
    preparedModels.clear();
    if (!current) return;
    try {
      await current.close();
    } catch {
      // Ignore cleanup errors on exit.
    }
  }

  async function ensureHexReady(model: string): Promise<number> {
    if (host && preparedModels.has(model)) return 0;

    const startedAt = Date.now();
    if (!readyPromise) {
      readyPromise = (async () => {
        const hexBin = resolveHexBin();
        if (!hexBin) throw new Error("Hex executable not found");
        if (!hexMod) hexMod = await import("@kitlangton/hex");
        if (!host) {
          host = await hexMod.create({ command: [hexBin, "service", "--embedded"] });
        }
        if (!preparedModels.has(model)) {
          await host.client.models.prepare(model);
          preparedModels.add(model);
        }
      })().finally(() => {
        readyPromise = undefined;
      });
    }
    await readyPromise;

    // If a different model was requested while the initial warm-up prepared another:
    if (host && !preparedModels.has(model)) {
      await host.client.models.prepare(model);
      preparedModels.add(model);
    }
    return Date.now() - startedAt;
  }

  function enqueueHex<T>(work: () => Promise<T>): Promise<T> {
    const next = hexQueue.then(work, work);
    hexQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function transcribeAudio(
    audioPath: string,
    model: string,
    language?: string,
  ): Promise<DaemonTranscribeResult> {
    const wav = new Uint8Array(readFileSync(audioPath));
    const timeoutMs = Number(setting("HEX_TIMEOUT_MS") || 300_000);

    const attempt = async (): Promise<DaemonTranscribeResult> => {
      const startupMs = await ensureHexReady(model);
      if (!host) throw new Error("Hex host unavailable");
      const inferStartedAt = Date.now();
      const result = await host.client.transcribe({
        audio: { data: wav, contentType: "audio/wav" },
        model: model as import("@kitlangton/hex").ModelId,
        language,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const inferMs = Date.now() - inferStartedAt;
      return {
        text: result.transcript ? [result.transcript] : [],
        model,
        startupMs,
        inferMs,
      };
    };

    try {
      return await attempt();
    } catch (firstError) {
      console.error(`[daemon] hex failed, recreating host: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
      await closeHost();
      return await attempt();
    }
  }

  const server = Bun.serve({
    unix: socketPath,
    async fetch(req) {
      touchIdle();
      const url = new URL(req.url);

      if (url.pathname === "/health" && req.method === "GET") {
        return Response.json({
          ok: true,
          pid: process.pid,
          ready: host !== undefined && preparedModels.size > 0,
          models: [...preparedModels],
        });
      }

      if (url.pathname === "/shutdown" && req.method === "POST") {
        setTimeout(() => void shutdown(), 20);
        return Response.json({ ok: true });
      }

      if (url.pathname === "/transcribe" && req.method === "POST") {
        inFlight++;
        try {
          const body = (await req.json()) as { audioPath?: string; model?: string; language?: string };
          if (!body.audioPath) return Response.json({ error: "missing audioPath" }, { status: 400 });
          const model = body.model || defaultHexModel();
          const result = await enqueueHex(() => transcribeAudio(body.audioPath!, model, body.language));
          return Response.json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[daemon] transcribe error: ${message}`);
          return Response.json({ error: message }, { status: 500 });
        } finally {
          inFlight--;
          touchIdle();
        }
      }

      if (url.pathname === "/clean" && req.method === "POST") {
        inFlight++;
        try {
          const body = (await req.json()) as { raw?: string; provider?: string; model?: string };
          if (!body.raw) return Response.json({ error: "missing raw" }, { status: 400 });
          const result = await cleanWithHttp(body.raw, { provider: body.provider, model: body.model });
          if (!result) return Response.json({ error: "cleanup failed" }, { status: 502 });
          return Response.json(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[daemon] clean error: ${message}`);
          return Response.json({ error: message }, { status: 500 });
        } finally {
          inFlight--;
          touchIdle();
        }
      }

      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  chmodSync(socketPath, 0o600);
  writeFileSync(pidPath, String(process.pid), { mode: 0o600 });

  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    try {
      server.stop(true);
    } catch {
      // Ignore server stop error.
    }
    await closeHost();
    rmSync(socketPath, { force: true });
    rmSync(pidPath, { force: true });
    process.exit(0);
  }

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  touchIdle();
  // Warm Hex and primary cleanup TLS in parallel right on boot.
  void enqueueHex(() => ensureHexReady(defaultHexModel())).catch((err) => {
    console.error(`[daemon] initial hex warm-up failed: ${err instanceof Error ? err.message : String(err)}`);
  });
  void prewarmCleanupEndpoint();
}

if (import.meta.main) {
  runDaemonServer().catch((error) => {
    console.error(`[daemon] fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
