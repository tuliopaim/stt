#!/usr/bin/env bun
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { HOME, setting } from "./runtime";

/**
 * Dictation A/B: transcribe one recording with several Hex models side by side.
 *
 * Usage: bun compare-models.ts [recording.wav] [models...]
 * Default models: the production default (cohere_transcribe_2_nano) plus
 * parakeet_v3 and parakeet_unified_en.
 *
 * Recordings to compare live in the state dir; recordings are also kept there
 * when STT_KEEP_AUDIO is enabled on the hotkey context (launchctl setenv).
 */

const HEX = "/Applications/Hex.app/Contents/MacOS/hex";
const STATE_DIR = join(HOME, ".local/state/macos-stt");
const DEFAULT_MODELS = ["parakeet_v3", "parakeet_unified_en", "cohere_transcribe_2_nano"];

function newestRecording(): string | undefined {
  try {
    const wavs = readdirSync(STATE_DIR)
      .filter((name) => /^recording-.*\.wav$/.test(name))
      .map((name) => {
        const path = join(STATE_DIR, name);
        return { path, mtimeMs: statSync(path).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return wavs[0]?.path;
  } catch {
    return undefined;
  }
}

/** This toggle's model default, so comparisons cover what production uses. */
function productionModel(): string {
  return setting("HEX_MODEL") || "cohere_transcribe_2_nano";
}

async function transcribeWith(Hex: typeof import("@kitlangton/hex"), model: string, wav: Uint8Array): Promise<{ ms: number; transcript: string } | { error: string }> {
  const startedAt = Date.now();
  const host = await Hex.create({ command: [HEX, "service", "--embedded"] });
  try {
    await host.client.models.prepare(model, {
      onProgress(progress) {
        if (progress.type === "downloading" && progress.downloadedBytes === 0) {
          console.error(`[hex] downloading ${model} (${progress.totalBytes} bytes)…`);
        }
      },
    });
    const result = await host.client.transcribe({
      audio: { data: wav, contentType: "audio/wav" },
      model,
      signal: AbortSignal.timeout(Number(setting("HEX_TIMEOUT_MS") || 300_000)),
    });
    console.error(`[hex] model=${model} ms=${Date.now() - startedAt} chars=${result.transcript.length}`);
    return { ms: Date.now() - startedAt, transcript: result.transcript };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await host.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wavPath = args[0] && !args[0].startsWith("--") ? args[0] : newestRecording();
  if (!wavPath) {
    console.error("No recordings under ~/.local/state/macos-stt and no wav argument. Run a dictation with STT_KEEP_AUDIO enabled first.");
    process.exitCode = 1;
    return;
  }
  const models = args.slice(1).length > 0 ? args.slice(1) : Array.from(new Set([productionModel(), ...DEFAULT_MODELS]));

  console.log(`\n=== ${wavPath.split("/").pop()} ${new Date().toISOString()} ===\n`);
  const wav = new Uint8Array(readFileSync(wavPath));

  const Hex = await import("@kitlangton/hex");
  for (const model of models) {
    const outcome = await transcribeWith(Hex, model, wav);
    console.log(`\n--- ${model} ---`);
    if ("error" in outcome) console.log(`(error) ${outcome.error}`);
    else console.log(`(${outcome.ms} ms) ${outcome.transcript === "" ? "(empty transcript)" : outcome.transcript}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
