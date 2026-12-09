# STT: hotkey speech-to-text

Press a hotkey to record, press it again to stop. The audio is transcribed
locally, copied to the clipboard, and pasted into the focused app. Optional AI
cleanup fixes punctuation and grammar and translates Portuguese into English.

- Local transcription with the Hex app's models (Cohere Transcribe 2 Nano by default, multilingual with auto
  detection). No audio leaves your machine.
- A menu-bar item shows recording and processing time (macOS).
- Every dictation is saved to a local SQLite history with per-stage timings.

macOS is the main target. Linux works too, with Hex or with the parakeet.cpp
fallback (see [Linux](#linux)). Windows is not supported: Hex runs there, but
this repo's recorder, clipboard, and paste are implemented for macOS and Linux
only.

## What you need and what you can skip

Required on macOS: Bun, the Hex app, and any way to bind a hotkey.

Everything else is optional and off the critical path. Skip any of these and
dictation still works:

| Part | Skip it by |
|------|------------|
| Swift (menu-bar item, native paste) | not installing it; paste falls back to `osascript` |
| AI cleanup (`--clean`) | not passing `--clean`; no API key is needed otherwise |
| History database | leaving it on (it is local and small) or setting `STT_HISTORY=0` |
| Vicinae extension (`vicinae/`) | ignoring the folder; nothing else uses it |
| skhd, AeroSpace | using Raycast or any other hotkey launcher |
| Reports and benchmarks (`report.ts`, `compare-models.ts`, `pi-bench.ts`, `pt-check.ts`) | not running them |
| Parakeet fallback, `install.sh`, `install-linux.sh` | not installing them; only Linux without Hex needs them |

Agents setting this up: follow the Quick start and do not install the optional
parts unless the user asks for them.

## Quick start (macOS)

These steps are written so a person or a coding agent can follow them top to
bottom. Each step ends with a check.

### 1. Install the dependencies

```bash
brew install oven-sh/bun/bun               # runtime
brew install --cask anomalyco/tap/hex      # transcription engine
xcode-select --install                     # swift/swiftc, skip if already installed
```

Check:

```bash
bun --version
ls /Applications/Hex.app/Contents/MacOS/hex
swift --version
```

Swift is only needed for the menu-bar item and fast native paste. Without it,
STT still works and pastes through `osascript`.

### 2. Clone and install

```bash
git clone https://github.com/tuliopaim/stt.git ~/stt
cd ~/stt
bun install
```

Check: `sh test.sh` prints `ok` lines and exits 0. The tests stub the
microphone, transcription, and clipboard, so they need no permissions.

### 3. Try it from a terminal

```bash
STT_AUTO_PASTE=0 bun ~/stt/toggle.ts    # starts recording; say something
STT_AUTO_PASTE=0 bun ~/stt/toggle.ts    # stops, transcribes, copies
pbpaste
```

The first run asks for microphone access for your terminal; allow it. The
first transcription also downloads the model (about 530 MB), so it takes a
while. Later ones take about a second.

Check: `pbpaste` shows what you said.

### 4. Bind a hotkey

Bind `bun ~/stt/toggle.ts` to a key in any hotkey launcher: skhd, Raycast,
Hammerspoon, BetterTouchTool, or a Shortcuts quick action. Use absolute paths,
because launchers usually run with a minimal `PATH`. Find Bun's path with
`command -v bun`. Pick one launcher; the two examples below are alternatives.

**Raycast.** Save this as `stt-toggle.sh` in a folder of your choice and make it
executable (`chmod +x stt-toggle.sh`):

```bash
#!/bin/bash
# @raycast.schemaVersion 1
# @raycast.title STT Toggle
# @raycast.mode silent
/opt/homebrew/bin/bun "$HOME/stt/toggle.ts"
```

In Raycast Settings > Extensions, add that folder as a Script Commands
directory, then give **STT Toggle** a hotkey. For AI cleanup, make a second
script that passes `--clean`. Raycast is the app that needs Microphone and
Accessibility permission in step 5.

**skhd.** This is the setup we use: [AeroSpace](https://github.com/nikitabobko/AeroSpace)
for windows and [skhd](https://github.com/koekeishiya/skhd) just for STT. If
AeroSpace already owns your shortcuts, give skhd only the STT keys so the two
never fight over a binding:

```bash
brew install koekeishiya/formulae/skhd
skhd --start-service
```

`~/.config/skhd/skhdrc` (replace the paths with yours):

```text
# F9: record / stop and paste the raw transcript
f9 : /opt/homebrew/bin/bun /Users/you/stt/toggle.ts

# Option+F9: record / stop, clean it with AI, then paste
alt - f9 : /opt/homebrew/bin/bun /Users/you/stt/toggle.ts --clean

# Cmd+Shift+Option+Space: discard the current recording
cmd + shift + alt - space : /opt/homebrew/bin/bun /Users/you/stt/toggle.ts --cancel
```

Reload with `skhd --restart-service`. On many Mac keyboards F9 is a media key;
either hold `fn`, or turn on "Use F1, F2, etc. keys as standard function keys"
in System Settings > Keyboard.

### 5. Grant permissions

In System Settings > Privacy & Security, allow your hotkey launcher (for
example `skhd`) under:

- **Microphone**, to record.
- **Accessibility**, to paste into the focused app.

macOS usually prompts on the first hotkey press. If paste does not happen, the
transcript is still on the clipboard; see [Troubleshooting](#troubleshooting).

Check: press the hotkey, speak, press it again. The text appears where your
cursor is, and the menu bar shows `●` while recording and `⏳` while
processing.

### 6. Optional: AI cleanup

`--clean` sends the transcript (text only, never audio) to an LLM that fixes
recognition errors, punctuation, and fillers, and translates Portuguese or
mixed Portuguese/English into US English. It needs one of these:

| Option | Setup |
|--------|-------|
| [Fireworks](https://fireworks.ai) (default, fastest) | set `FIREWORKS_API_KEY` |
| [OpenCode Go](https://opencode.ai) | set `OPENCODE_GO_API_KEY` |
| Any OpenAI-compatible API | set `STT_CLEANUP_URL`, `STT_CLEANUP_API_KEY`, `STT_CLEANUP_MODEL` |
| [pi](https://github.com/badlogic/pi-mono) CLI | install `pi`; used when no HTTP key is found |

Keys are also read from pi's `~/.pi/agent/auth.json` when pi is set up.

Hotkey launchers do not read your shell profile, so set keys where the
launcher can see them, for example inline in the skhd binding:

```text
alt - f9 : FIREWORKS_API_KEY=fw_... /opt/homebrew/bin/bun /Users/you/stt/toggle.ts --clean
```

or once per login session with `launchctl setenv FIREWORKS_API_KEY fw_...`.
If cleanup fails, STT pastes the raw transcript instead.

Check: `echo "so um I think we should like ship it tomorrow" | bun ~/stt/toggle.ts --correct-stdin`
pastes a cleaned sentence.

## Usage

```bash
bun toggle.ts [--raw | --clean | --portuguese] [--stop] [--cancel]
```

| Flag | Description |
|------|-------------|
| none | Start recording, or stop and paste the raw transcript |
| `--clean` | Clean with AI and translate Portuguese into US English |
| `--raw` | Skip cleanup even when `STT_CLEAN=1` |
| `--portuguese` | Skip cleanup; the model auto-detects Portuguese |
| `--stop` | Stop and transcribe an active recording; never start one |
| `--cancel` | Discard the active recording without transcribing |
| `--correct-stdin` | Clean, copy, and paste text read from stdin |
| `--serve` | Run `parakeet-server` in the foreground (fallback backend only) |
| `--daemon-stop` | Stop the warm background daemon |
| `--help` | Show every option and setting |

While recording on macOS, left-click the menu-bar item for Finish, Finish with
AI cleanup, or Discard. Right-click finishes straight away.

## How it works

```text
hotkey -> bun toggle.ts

press 1: start recording
  afrecord (macOS) or FFmpeg/arecord records a mono 16 kHz WAV
  the warm daemon starts in the background and loads the Hex model
  state.json keeps the recorder pid and audio path
  a decision lock makes a double press harmless

press 2: stop and process
  1. stop the recorder (SIGINT, escalating to SIGTERM and SIGKILL)
  2. transcribe with the first backend that answers:
       a. Hex, through the warm daemon (model already in memory), or a
          one-off `hex service --embedded` helper if the daemon is off
       b. parakeet-server: warm local HTTP server
       c. parakeet-cli: cold run
  3. with --clean: clean over HTTP (Fireworks, then OpenCode Go), or with pi
  4. copy to the clipboard, then paste into the focused app
     (a paste failure keeps the text on the clipboard)
  5. append a row to history.db with the text and per-stage timings
```

The daemon listens on a Unix socket in the state directory, keeps the Hex model
and cleanup HTTPS connections warm, and exits after 30 idle minutes. Set
`STT_DAEMON=0` to disable it.

## Code layout

- `toggle.ts`: entry point. State, locking, transcription, cleanup, history.
- `daemon.ts`: warm background daemon for Hex and HTTP cleanup.
- `cleanup.ts`: the cleanup prompt and HTTP providers.
- `desktop.ts`: recording, clipboard, paste, and the macOS status item.
- `runtime.ts`: settings, executable lookup, and child process environment.
- `status.swift`: macOS menu-bar item. `paste.swift`: native Cmd+V helper,
  compiled once into the state directory.
- `report.ts`: latency report from history (`bun report.ts --days 7`).
- `compare-models.ts`: transcribe one recording with several Hex models.
- `pi-bench.ts`, `pt-check.ts`: benchmarks used to pick the cleanup model.
- `vicinae/`: a [Vicinae](https://github.com/vicinaehq/vicinae) extension that
  shows history.
- `install.sh`, `install-linux.sh`: install the parakeet-server fallback as a
  launchd agent or systemd user service.

## History

Each dictation is a row in `~/.local/state/macos-stt/history.db` (readable only
by you): the text, the text before cleanup, the recording length, and how long
each stage took. Set `STT_HISTORY=0` to stop saving it. Times are UTC.

```bash
bun report.ts --days 7                  # latency report; --mode raw|clean filters
sqlite3 ~/.local/state/macos-stt/history.db "
  SELECT date(at, 'localtime') AS day, count(*) AS dictations,
         sum(recorded_ms) / 1000 AS speech_s, avg(total_ms) AS avg_wait_ms
  FROM dictations WHERE outcome IN ('pasted', 'copied')
  GROUP BY day ORDER BY day DESC"
```

Optional: to browse it in [Vicinae](https://github.com/vicinaehq/vicinae)
(a launcher; not needed for dictation), build the extension and run
**STT History**:

```bash
cd vicinae && npm install && npm run build
```

It lists dictations by day with an overview of words, speech time, and waits.
`Enter` copies a dictation, `Cmd+Enter` pastes it, and `Ctrl+X` deletes it.

## Models

The default Hex model is `cohere_transcribe_2_nano` (Hex 3.7+, 14 languages
with auto detection). Others:

- `STT_HEX_MODEL=parakeet_v3`: the previous multilingual default.
- `STT_HEX_MODEL=parakeet_unified_en`: English only, no punctuation.
- `STT_HEX_MODEL=whisper_large_v3_turbo`: larger Whisper model.

`bun compare-models.ts [recording.wav]` runs one recording through several
models side by side. Keep recordings with `STT_KEEP_AUDIO=1`.

## Linux

Hex ships for Linux (x86_64 and ARM64, X11 and Wayland), so installing it is
the default path there: `toggle.ts` tries Hex before the parakeet.cpp fallback,
and the default model is Cohere Transcribe 2 Nano, the same as on macOS. Install
Hex with its install script or a distro package, and make sure `hex` is on
`PATH`; set `STT_HEX_BIN` if it lives elsewhere.

Without Hex, Linux uses the parakeet.cpp fallback. Install `parakeet-cli` and
`parakeet-server`, download a model, and install the warm server:

```bash
mkdir -p ~/.local/share/parakeet-cpp
curl -L -o ~/.local/share/parakeet-cpp/tdt-0.6b-v3-q8_0.gguf \
  https://huggingface.co/mudler/parakeet-cpp-gguf/resolve/main/tdt-0.6b-v3-q8_0.gguf
./install-linux.sh        # systemd user service; ./install.sh is the macOS launchd version
```

Other models are found automatically in `~/.local/share/parakeet-cpp/`
(`tdt-0.6b-v3-f16.gguf`, `tdt-0.6b-v2-q8_0.gguf`, `tdt_ctc-110m-f16.gguf`, and
others); set `STT_PARAKEET_MODEL` for any other path.

Either way, you need:

- FFmpeg or `arecord` to record. FFmpeg uses the PulseAudio `default` source,
  which works on most PipeWire desktops. For ALSA, set `STT_FFMPEG_FORMAT=alsa`.
- Wayland: `wl-copy`, plus `wtype` for paste.
- X11: `xclip` or `xsel`, plus `xdotool` for paste.

Bind `bun /path/to/stt/toggle.ts` in your desktop's keyboard settings, your
compositor, or `sxhkd`. There is no status indicator on Linux.

## Configuration

All settings are environment variables. Old `MACOS_STT_*` names still work;
`STT_*` wins.

| Variable | Default | Description |
|----------|---------|-------------|
| `STT_HEX` | `1` | `0` skips the Hex backend |
| `STT_HEX_BIN` | `/Applications/Hex.app/Contents/MacOS/hex`, then `hex` on `PATH` | Hex executable |
| `STT_HEX_MODEL` | `cohere_transcribe_2_nano` | Hex model id |
| `STT_HEX_LANGUAGE` | none | BCP-47 language hint; unset auto-detects |
| `STT_HEX_TIMEOUT_MS` | `300000` | Hex transcription timeout |
| `STT_DAEMON` | `1` | `0` disables the warm background daemon |
| `STT_DAEMON_IDLE_SECONDS` | `1800` | Idle time before the daemon exits |
| `STT_CLEAN` | `false` | Clean every dictation, as if `--clean` were passed |
| `STT_RAW` | `false` | Never clean |
| `STT_CLEANUP_BACKEND` | `auto` | `auto` (HTTP, then pi), `http`, or `pi` |
| `STT_CLEANUP_PROVIDER` | `fireworks` | Try `fireworks` or `opencode-go` first |
| `STT_CLEANUP_MODEL` | provider default | Model for the first provider |
| `STT_CLEANUP_URL` | none | OpenAI-compatible base URL; needs `STT_CLEANUP_API_KEY` and `STT_CLEANUP_MODEL` |
| `STT_CLEANUP_TIMEOUT_MS` | 12000 to 20000 | HTTP cleanup timeout |
| `FIREWORKS_API_KEY` | none | Fireworks key |
| `STT_FIREWORKS_MODEL` | `accounts/fireworks/models/glm-5p3-flash` | Fireworks model |
| `OPENCODE_GO_API_KEY` | none | OpenCode Go key |
| `STT_OPENCODE_GO_MODEL` | `glm-5.3-flash` | OpenCode Go model |
| `STT_PI_AUTH_PATH` | `~/.pi/agent/auth.json` | pi auth file to read keys from |
| `STT_PI_BIN` | searched on `PATH` | pi path |
| `STT_PI_MODEL` | `opencode-go/glm-5.3-flash` | pi cleanup model |
| `STT_PI_THINKING` | `off` | pi thinking level |
| `STT_RECORD_CMD` | platform default | Recorder command; `{audio}` is replaced with the WAV path |
| `STT_FFMPEG_BIN` | searched on `PATH` | FFmpeg path |
| `STT_FFMPEG_FORMAT` | `pulse` on Linux | Linux FFmpeg input format |
| `STT_FFMPEG_INPUT` | `:default` (macOS), `default` (Linux) | Audio input device |
| `STT_MAX_RECORDING_SECONDS` | `1800` | Recording limit |
| `STT_COPY_CMD` | platform default | Clipboard command; text arrives on stdin |
| `STT_PASTE_CMD` | platform default | Paste command; `none` copies only |
| `STT_AUTO_PASTE` | `true` | `0` copies without pasting |
| `STT_NATIVE_PASTE` | `1` | `0` pastes with `osascript` instead of the Swift helper (macOS) |
| `STT_PASTE_DELAY_MS` | `30` native, `150` osascript | Delay before pasting |
| `STT_STATE_DIR` | `$XDG_STATE_HOME` or `~/.local/state` | Parent of the `macos-stt` state directory |
| `STT_AUDIO_DIR` | state directory | Recording directory |
| `STT_KEEP_AUDIO` | `false` | Keep audio after a successful paste |
| `STT_HISTORY` | `true` | Save transcripts and timings to `history.db` |
| `STT_PARAKEET_BIN` | searched on `PATH` | `parakeet-cli` path |
| `STT_PARAKEET_SERVER_BIN` | searched on `PATH` | `parakeet-server` path |
| `STT_PARAKEET_MODEL` | auto-detected | Parakeet gguf model path |
| `STT_PARAKEET_SERVER_URL` | `http://127.0.0.1:8911` | Warm server URL |
| `STT_PARAKEET_TIMEOUT_MS` | `300000` | CLI timeout |
| `STT_USE_SERVER` | `1` | `0` always uses `parakeet-cli` |
| `STT_SERVER_ARGS` | none | Extra `parakeet-server` arguments |
| `STT_SERVER_TIMEOUT_MS` | `300000` | Server request timeout |

## Troubleshooting

**Nothing is pasted.** The text is still on the clipboard. Give your hotkey
launcher Accessibility permission (System Settings > Privacy & Security), then
restart the launcher. On Linux, install `wtype` or `xdotool`, or set
`STT_AUTO_PASTE=0`.

**"No speech detected" or an empty result.** Check the launcher's Microphone
permission. To record from a specific device, install FFmpeg
(`brew install ffmpeg`), list devices, and set the input:

```bash
ffmpeg -f avfoundation -list_devices true -i ""
export STT_FFMPEG_INPUT=:1
```

On Linux, check `STT_FFMPEG_FORMAT` and `STT_FFMPEG_INPUT` against your
PulseAudio, PipeWire, or ALSA setup.

**The hotkey does nothing.** Run the same command in a terminal to see errors,
and use absolute paths for `bun` and `toggle.ts` in the launcher config.

**A recording is stuck.** Run `bun toggle.ts --cancel`. Orphaned recorders are
also cleaned up on the next start, and recordings stop after 30 minutes.

**Cleanup is skipped.** The launcher cannot see your API key. Set it inline in
the binding or with `launchctl setenv` (see [AI cleanup](#6-optional-ai-cleanup)).

## Testing

```bash
sh test.sh
```

The tests stub the recorder, transcription, clipboard, and paste commands.

## License

[MIT](LICENSE)
