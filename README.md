# STT: desktop speech-to-text toggle

A hotkey-activated speech-to-text workflow for macOS and Linux. Press once to
record, press again to stop, transcribe locally with Hex's embedded Parakeet
model (parakeet.cpp as fallback), optionally clean the text with pi, then copy
and paste it into the focused application.

## How it works

```text
F9 -> skhd (or any hotkey launcher) -> bun toggle.ts

press 1: start recording
  ffmpeg records a mono 16 kHz WAV
  state.json keeps the recorder pid and audio path
  decision lock makes a double press harmless
  menu-bar item shows recording and processing state

press 2: stop and process
  1. stop the recorder (SIGINT, escalating to SIGTERM and SIGKILL)
  2. transcribe with the first backend that answers:
       a. Hex helper: the Hex app binary spawned directly with
          `service --embedded` (@kitlangton/hex SDK). Models are
          prepared, downloaded, and verified by Hex; parakeet_v3 by
          default: multilingual English/Portuguese with auto
          detection, emits punctuation, keeps repeated words.
       b. parakeet-server: warm local HTTP daemon, model resident
       c. parakeet-cli: cold single-thread run
     Output is the raw model text; nothing edits it unless --clean.
  3. copy to the clipboard, then simulate paste into the focused app
     (the two steps fail independently; the copy is kept either way)
  4. append one row to history.db (SQLite): at, mode, outcome,
     backend, model, and per-stage timings - recorded, stop,
     transcribe, helper startup, inference, pi cleanup, delivery,
     total wait - plus the raw and final text
  5. the Vicinae "STT History" widget (vicinae/) reads the same db
```

On macOS, a menu-bar item shows recording and processing state with the
elapsed time (`● 0:42`, `⏳ 3s`). Left-click it while recording for a menu:
Finish, Finish with AI cleanup, or Discard recording. Right-click finishes
straight away. Linux runs without a status indicator.

## Code layout

- `toggle.ts` owns state, locking, transcription, and cleanup.
- `desktop.ts` owns recording, clipboard delivery, auto-paste, and the macOS
  status indicator.
- `runtime.ts` resolves configuration and executables, then runs child
  processes with a predictable locale and `PATH`.
- `compare-models.ts` transcribes one recording through several Hex models
  side by side for A/B comparisons.
- `report.ts` aggregates history.db into a latency report
  (`bun report.ts --days 7 --mode raw|clean`).
- `vicinae/` is a Vicinae extension that shows past dictations and timings.

## Dependencies

| Tool | Purpose |
|------|---------|
| Bun | Runs the TypeScript entry point |
| Hex app | Primary local transcription (`service --embedded` helper) |
| `@kitlangton/hex` | TypeScript client for the Hex helper, installed via `bun install`. Requires Node >= 20 or a compatible runtime |
| `parakeet-cli` / `parakeet-server` | Legacy fallback transcription |
| Parakeet gguf model | Fallback model weights |
| pi | Optional transcript cleanup |
| `afrecord`, FFmpeg, or `arecord` | Audio recording |
| Platform clipboard tools | Copy and automatic paste |

Linux clipboard tools:

- Wayland: `wl-copy`; optionally `wtype` for automatic paste
- X11: `xclip` or `xsel`; optionally `xdotool` for automatic paste

## Hex setup

Install the Hex app; the first dictation downloads the model and starts
immediately afterwards:

```bash
brew install --cask anomalyco/tap/hex
```

Model selection defaults to `parakeet_v3` (multilingual). Use
`STT_HEX_MODEL=parakeet_unified_en` for the English-only curated model, or
`STT_HEX_MODEL=whisper_large_v3_turbo` (among others) to experiment.

## Parakeet fallback setup

The parakeet.cpp backends are optional. Install `parakeet-cli` and
`parakeet-server`, then place a model under `~/.local/share/parakeet-cpp/`:

```bash
mkdir -p ~/.local/share/parakeet-cpp
curl -L -o ~/.local/share/parakeet-cpp/tdt-0.6b-v3-q8_0.gguf \
  https://huggingface.co/mudler/parakeet-cpp-gguf/resolve/main/tdt-0.6b-v3-q8_0.gguf
```

The tool searches for these models in order:

1. `tdt-0.6b-v3-q8_0.gguf`
2. `tdt-0.6b-v3-f16.gguf`
3. `parakeet-tdt-0.6b-v3-q8_0.gguf`
4. `tdt-0.6b-v2-q8_0.gguf`
5. `tdt_ctc-110m-f16.gguf`

Use `STT_PARAKEET_MODEL` if the model lives elsewhere.

## Warm server (fallback only)

Keeping Parakeet resident avoids loading the model for every dictation. Only
relevant when the Hex helper is disabled (`STT_HEX=0`) or unavailable.

On macOS:

```bash
./install.sh
```

On Linux with systemd:

```bash
./install-linux.sh
```

## Usage

Run directly or bind the same command through skhd, desktop keyboard settings,
your Wayland compositor, or `sxhkd`:

```bash
bun /absolute/path/to/toggle.ts
```

Options:

| Flag | Description |
|------|-------------|
| `--raw` | Skip pi cleanup |
| `--clean` | Clean and translate mixed Portuguese/English into US English with pi |
| `--portuguese` | Skip cleanup; Parakeet auto-detects Portuguese |
| `--cancel` | Cancel recording and delete the partial audio |
| `--correct-stdin` | Clean, copy, and paste text read from stdin |
| `--serve` | Run `parakeet-server` in the foreground |

## History

Each dictation is saved as a row in `history.db`, a SQLite database in the
state directory: the text, the text before cleanup when pi changed it, the
recording length, and how long each stage took. The database is readable only
by you. Set `STT_HISTORY=0` to stop writing it. A `history.jsonl` from an older
version is imported on the next dictation and renamed to
`history.jsonl.imported`.

Query it with any SQLite client. Times are stored in UTC:

```bash
sqlite3 ~/.local/state/macos-stt/history.db "
  SELECT date(at, 'localtime') AS day, count(*) AS dictations,
         backend, model,
         sum(recorded_ms) / 1000 AS speech_s, avg(total_ms) AS avg_wait_ms
  FROM dictations WHERE outcome IN ('pasted', 'copied')
  GROUP BY day, backend ORDER BY day DESC"
```

For an aggregate latency report (including the pi-cleanup timing):

```bash
bun report.ts --days 7            # mode filter: --mode raw or --mode clean
```

To browse it in Vicinae:

```bash
cd vicinae
npm install
npm run build
```

Then run **STT History**. It lists dictations by day, with the wait after
pressing stop on each one, and an overview of today, the last 7 days, and all
time: words, speech time, median and p90 waits, transcription speed, and which
backend (Hex or a Parakeet fallback) last transcribed. `Enter` copies a
dictation, `Cmd+Enter` pastes it, and `Ctrl+X` deletes it from history.

## Linux recording

FFmpeg defaults to the PulseAudio-compatible `default` source, which works with
most PipeWire desktops. To use ALSA directly:

```bash
export STT_FFMPEG_FORMAT=alsa
export STT_FFMPEG_INPUT=default
```

To copy without simulated paste:

```bash
export STT_AUTO_PASTE=0
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `STT_HEX` | `1` | Set to `0` to skip the Hex backend |
| `STT_HEX_BIN` | `/Applications/Hex.app/Contents/MacOS/hex` | Hex executable for `service --embedded` |
| `STT_HEX_MODEL` | `parakeet_v3` | Hex model id |
| `STT_HEX_LANGUAGE` | none | BCP-47 language hint; unset lets Parakeet auto-detect |
| `STT_HEX_TIMEOUT_MS` | `300000` | Hex transcription timeout |
| `STT_PARAKEET_BIN` | searched on `PATH` | `parakeet-cli` path |
| `STT_PARAKEET_SERVER_BIN` | searched on `PATH` | `parakeet-server` path |
| `STT_PARAKEET_MODEL` | auto-detected | Parakeet gguf model path |
| `STT_PARAKEET_SERVER_URL` | `http://127.0.0.1:8911` | Warm server URL |
| `STT_PARAKEET_TIMEOUT_MS` | `300000` | CLI timeout |
| `STT_USE_SERVER` | `1` | Set to `0` to always use the CLI |
| `STT_SERVER_ARGS` | none | Extra `parakeet-server` arguments |
| `STT_SERVER_TIMEOUT_MS` | `300000` | Server request timeout |
| `STT_PI_BIN` | searched on `PATH` | pi path |
| `STT_PI_MODEL` | `opencode-go/glm-5.3-flash` | pi cleanup model |
| `STT_PI_THINKING` | `off` | pi thinking level |
| `STT_RAW` | `false` | Skip cleanup by default |
| `STT_CLEAN` | `false` | Enable cleanup by default |
| `STT_RECORD_CMD` | platform default | Recorder command; `{audio}` is replaced |
| `STT_COPY_CMD` | platform default | Clipboard command; text arrives on stdin |
| `STT_PASTE_CMD` | platform default | Paste command; use `none` for copy only |
| `STT_AUTO_PASTE` | `true` | Enable simulated paste |
| `STT_FFMPEG_BIN` | searched on `PATH` | FFmpeg path |
| `STT_FFMPEG_FORMAT` | `pulse` on Linux | Linux FFmpeg input format |
| `STT_FFMPEG_INPUT` | platform-dependent | Audio input device |
| `STT_STATE_DIR` | `$XDG_STATE_HOME` or `~/.local/state` | State parent directory |
| `STT_AUDIO_DIR` | state directory | Recording directory |
| `STT_MAX_RECORDING_SECONDS` | `1800` | Recording limit |
| `STT_KEEP_AUDIO` | `false` | Keep audio after successful delivery |
| `STT_HISTORY` | `true` | Save transcripts and timings to `history.db` |
| `STT_PASTE_DELAY_MS` | `150` | Delay before automatic paste |

Former `MACOS_STT_*` names remain accepted. `STT_*` takes precedence.

## Testing

```bash
sh test.sh
```

The tests stub the recorder, Parakeet, clipboard, and paste commands.

## Troubleshooting

### No speech detected

On macOS, list AVFoundation devices and set the desired audio input:

```bash
ffmpeg -f avfoundation -list_devices true -i ""
export STT_FFMPEG_INPUT=:1
```

On Linux, check `STT_FFMPEG_FORMAT` and `STT_FFMPEG_INPUT` against your
PulseAudio, PipeWire, or ALSA setup.

### Automatic paste fails

The transcript remains on the clipboard. On macOS, grant Accessibility
permission to the hotkey launcher. On Linux, install the matching Wayland or
X11 paste tool, or set `STT_AUTO_PASTE=0`.

### A recorder is stuck

Run `toggle.ts --cancel`. The tool also reaps orphaned recorder processes on
the next start and caps FFmpeg recordings at 30 minutes by default.
