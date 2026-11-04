# AGENTS.md — STT toggle

Hotkey-activated speech-to-text for macOS/Linux (F9 via skhd; see
`~/dotfiles/skhd/.skhdrc`). Press once to record, again to transcribe, paste,
and log. Run everything from the repo root (`main/` in the bare layout).

## Runtime dependency: Hex

Transcription's primary backend is the **Hex app** (by Anomaly, the OpenCode
team), spawned headlessly as `hex service --embedded`. The TypeScript SDK
`@kitlangton/hex` (see `package.json`, currently `0.3.1`) starts and talks to
it; the desktop app itself must not be running for the toggle flow to work,
but its helper process is what does the work. Fallback backends
(`parakeet-server`, `parakeet-cli`) are optional and **not installed on this
machine** as of Nov 2026; deleting or breaking the Hex path leaves no fallback
here.

Two moving parts have independent versions:

- the Hex **app** (`brew install --cask anomalyco/tap/hex`,
  `/Applications/Hex.app/Contents/MacOS/hex`) — installs its own models,
  managed in Hex's model store (do not delete; ~740 MB per model)
- the **SDK dependency** pinned by `package.json` + `bun.lock`

## Update playbook ("let's update Hex")

1. Check current versions:
   - app: `brew info --cask anomalyco/tap/hex`, and the running binary's
     behavior via a quick transcription test below
   - SDK: `npm view @kitlangton/hex version` vs the version in
     `package.json`
2. Upgrade the app: `brew upgrade --cask anomalyco/tap/hex`
3. Upgrade the SDK: `cd <repo>/main && bun add @kitlangton/hex@latest`
4. Validate (do this after any upgrade):
   - `bun build --no-bundle toggle.ts`
   - Generate a known clip, transcribe it through the helper:
     ```bash
     say -v Samantha -o /tmp/stt-check.aiff "OpenCode is an open source agent."
     ffmpeg -y -i /tmp/stt-check.aiff -ar 16000 -ac 1 /tmp/stt-check.wav
     cd main && bun compare-models.ts /tmp/stt-check.wav
     ```
     Expect word-for-word transcript with punctuation from `parakeet_v3`.
     Note: `parakeet_unified_en` is English-only and unpunctuated raw — that
     is expected, not a bug (see compare-models output).
   - Latency report still renders: `bun report.ts --days 7`
5. Commit `toggle.ts`, `report.ts`, `compare-models.ts`, `package.json`,
   `bun.lock` as one commit. Never commit `node_modules/`.

## Known quirks

- **SDK `models.list()` decoder**: rejects model-catalog entries the current
  Hex app emits (`invalid model catalog entry`). Do not use `models.list()`;
  call `models.prepare(modelId)` directly as `toggle.ts` does.
- **bun:sqlite param binding**: `.query(sql, [args]).all()` silently binds
  array-packed params to NULL; use `.all(...args)` spread instead (already
  the pattern in `toggle.ts` and `report.ts`).
- **History schema migrations**: `openHistory()` adds new columns via
  idempotent `ALTER TABLE`; adding a column means updating both the CREATE
  TABLE and the migration shim there (and any reader, e.g. `report.ts`).
- The low-level Hex client cannot auto-detect language while the model-bound
  transcriber always pins one; `toggle.ts` uses the low-level client for this
  reason (Portuguese must auto-detect).
- Hex's desktop app updates itself on some channels (engine may change
  without an SDK release); the validation step in the playbook catches drift.

## Conventions for changes in this repo

- Backends plug in via `BackendResult` `{text, model, startupMs, inferMs}`;
  `transcribe()` picks the first backend whose `text` is defined and records
  `backend`, `model`, and the two timing splits in history.db.
- Any new timing must be stored per-dictation in history.db, not only logged
  to stderr — history rows are the source of truth for latency questions.
- Hotkey bindings live in `~/dotfiles/skhd/.skhdrc` (symlinked through
  home-manager into `~/.config/skhd/skhdrc`; edits are live after
  `killall skhd`). F9 raw, `alt - f9` pi-clean, `cmd+shift+alt space` cancel.
- Safe end-to-end test without a live mic: write a `state.json` whose pid is
  any live process and whose `audioPath` points at a WAV, then run
  `STT_KEEP_AUDIO=1 STT_AUTO_PASTE=0 STT_COPY_CMD="/usr/bin/tee /tmp/out.txt"
  bun toggle.ts`. Verify the captured file and the last history row, then
  clean up.
