# AGENTS.md

STT toggle (F9 via skhd, active config `~/dotfiles/skhd/aerospace.skhdrc`): press to record, again to
transcribe → copy → paste → history.db. Worktree is `main/` (bare layout).

## Runtime dependency: Hex

Primary transcription backend is the **Hex app** (`brew cask anomalyco/tap/hex`),
spawned as `hex service --embedded` via the `@kitlangton/hex` SDK (pinned in
`package.json`). The desktop app version and the SDK version move
independently. Fallback backends (`parakeet-server`/`parakeet-cli`) are NOT
installed on this machine. Hex's model store (~740 MB/model) is managed by Hex — never delete.

## Update playbook

```bash
brew upgrade --cask anomalyco/tap/hex        # app
cd main && bun add @kitlangton/hex@latest    # SDK
bun build --no-bundle toggle.ts
say -v Samantha -o /tmp/c.aiff "OpenCode is an open source agent."
ffmpeg -y -i /tmp/c.aiff -ar 16000 -ac 1 /tmp/c.wav
bun compare-models.ts /tmp/c.wav             # expect word-for-word + punctuation from parakeet_v3
bun report.ts --days 7                       # history tooling still works
```

Commit `toggle.ts`, `compare-models.ts`, `report.ts`, `package.json`,
`bun.lock`. Never commit `node_modules/`.

## Quirks

- Do not call `models.list()` — SDK decoder rejects new Hex catalogs; use `models.prepare(id)` (see toggle.ts).
- bun:sqlite: `.query(sql, [args]).all()` binds params as NULL — use `.all(...args)` spread.
- New history column → update CREATE TABLE *and* the ALTER shim in `openHistory()`, plus any reader.
- Language auto-detection (Portuguese) needs the low-level client; the model-bound transcriber always pins a language.
- `parakeet_unified_en` is English-only and unpunctuated raw — expected, not a bug.
- pi cleanup model benchmarked with `pi-bench.ts` / `pt-check.ts` (real history transcripts): `opencode-go/glm-5.3-flash` ~2s and faithful; minimax/gpt-6-luna faster-but-drifting; avoid.

## Conventions

- Hotkeys: launchd `com.koekeishiya.skhd.plist` runs `skhd -c aerospace.skhdrc` — that file is authoritative for bindings (F9 raw, `alt - f9` pi-clean). Keep `skhd/.skhdrc` (the `~/.config/skhd/skhdrc` mirror) in sync; edits there alone do nothing. Reload: `killall skhd`.
- Backends return `BackendResult {text, model, startupMs, inferMs}`; `transcribe()` picks the first defined `text` and records `backend`/`model`/timings in history.db. New timings go in history rows, not just stderr logs.
- Safe E2E test without a mic: state.json with a live pid + WAV path, then `STT_KEEP_AUDIO=1 STT_AUTO_PASTE=0 STT_COPY_CMD="/usr/bin/tee /tmp/out.txt" bun toggle.ts`; check /tmp/out.txt and the last history row.
