# AGENTS.md

Hotkey speech-to-text: the first run of `toggle.ts` starts recording, the next
transcribes, copies, pastes, and appends a row to `history.db`. Setup steps for
users live in `README.md` ("Quick start"); follow them when asked to install it.

## Runtime dependency: Hex

The primary transcription backend is the **Hex app**
(`brew install --cask anomalyco/tap/hex`), spawned as `hex service --embedded`
through the `@kitlangton/hex` SDK (pinned in `package.json`). The app and the
SDK are versioned independently. `parakeet-server` and `parakeet-cli` are
optional fallbacks and are often not installed. Hex manages its own model store
(hundreds of MB per model); never delete it.

## Update playbook

```bash
brew upgrade --cask anomalyco/tap/hex        # app
bun add @kitlangton/hex@latest               # SDK
bun build --no-bundle toggle.ts
say -v Samantha -o /tmp/c.aiff "OpenCode is an open source agent."
ffmpeg -y -i /tmp/c.aiff -ar 16000 -ac 1 /tmp/c.wav
bun compare-models.ts /tmp/c.wav             # expect word-for-word + punctuation from the default model
bun report.ts --days 7                       # history tooling still works
sh test.sh
```

Commit `package.json` and `bun.lock` with any code change they need. Never
commit `node_modules/`.

## Quirks

- Do not call `models.list()`. The SDK decoder rejects newer Hex catalogs; use `models.prepare(id)` (see `toggle.ts`).
- bun:sqlite: `.query(sql, [args]).all()` binds params as NULL. Use `.all(...args)` spread.
- New history column: update CREATE TABLE *and* the ALTER shim in `openHistory()`, plus every reader (`report.ts`, `vicinae/src/history.ts`).
- Language auto-detection (Portuguese) needs the low-level client; the model-bound transcriber always pins a language.
- `parakeet_unified_en` is English-only and unpunctuated. Expected, not a bug.
- Cleanup models were benchmarked with `pi-bench.ts` / `pt-check.ts` against real history transcripts: `glm-5.3-flash` is ~2s and faithful; faster models drifted from the speaker's words.

## Conventions

- Hotkey bindings live in the user's hotkey launcher config (skhd, Raycast, a compositor), outside this repo. Do not hard-code bindings or user paths here.
- Settings are `STT_*` environment variables read through `setting()` in `runtime.ts`; old `MACOS_STT_*` names stay accepted. Document new ones in `README.md` and the `usage()` text in `toggle.ts`.
- Backends return `BackendResult {text, model, startupMs, inferMs}`; `transcribe()` picks the first defined `text` and records backend, model, and timings in `history.db`. New timings go in history rows, not only stderr logs.
- Safe end-to-end test without a mic: write `state.json` with a live pid and a WAV path, then run `STT_KEEP_AUDIO=1 STT_AUTO_PASTE=0 STT_COPY_CMD="/usr/bin/tee /tmp/out.txt" bun toggle.ts`; check `/tmp/out.txt` and the last history row.
