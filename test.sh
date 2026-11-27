#!/bin/sh
# Smoke tests for toggle.ts. Everything external is stubbed: no microphone, no
# Parakeet model, no clipboard, and no simulated paste. Run with: sh test.sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

cat >"$TMP/recorder" <<'EOF'
#!/bin/sh
touch "$1"
[ -z "${STT_TEST_RECORDER_PIDS:-}" ] || printf '%s\n' "$$" >>"$STT_TEST_RECORDER_PIDS"
trap 'exit 0' INT TERM
while :; do sleep 1; done
EOF

# Mimics parakeet-cli: record its arguments, then emit a transcript.
cat >"$TMP/parakeet-cli" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"$STT_TEST_ARGS"
echo "First sentence. Second sentence."
EOF

chmod +x "$TMP/recorder" "$TMP/parakeet-cli"
touch "$TMP/model"

export STT_STATE_DIR="$TMP/state"
export STT_AUDIO_DIR="$TMP/audio"
export STT_RECORD_CMD="$TMP/recorder {audio}"
export STT_PARAKEET_BIN="$TMP/parakeet-cli"
export STT_PARAKEET_MODEL="$TMP/model"
export STT_TEST_ARGS="$TMP/parakeet-args"
export STT_TEST_RECORDER_PIDS="$TMP/recorder-pids"
export STT_STATUS_SCRIPT=/nonexistent
# Never reach for a real Hex, daemon, or parakeet-server during stubbed tests.
export STT_HEX=0
export STT_DAEMON=0
export STT_USE_SERVER=0

# Stub the clipboard and paste so tests cannot type into the focused window.
mkdir -p "$TMP/bin"
printf '#!/bin/sh\ncat > %s/pasted.txt\n' "$TMP" >"$TMP/bin/pbcopy"
printf '#!/bin/sh\nexit 0\n' >"$TMP/bin/osascript"
chmod +x "$TMP/bin/pbcopy" "$TMP/bin/osascript"
export STT_COPY_CMD="$TMP/bin/pbcopy"
export STT_PASTE_CMD="$TMP/bin/osascript"

toggle() { bun "$ROOT/toggle.ts" "$@"; }

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

# --- generic settings win, while the former macOS prefix still works --------
export MACOS_STT_COPY_CMD=/nonexistent
printf 'Generic setting' | toggle --correct-stdin --raw >/dev/null 2>&1
grep -qx 'Generic setting' "$TMP/pasted.txt" || fail "STT_COPY_CMD did not beat its legacy alias"
unset STT_COPY_CMD
export MACOS_STT_COPY_CMD="$TMP/bin/pbcopy"
printf 'Legacy setting' | toggle --correct-stdin --raw >/dev/null 2>&1
grep -qx 'Legacy setting' "$TMP/pasted.txt" || fail "legacy MACOS_STT_COPY_CMD was not accepted"
unset MACOS_STT_COPY_CMD
export STT_COPY_CMD="$TMP/bin/pbcopy"

# --- toggle mode: press to start, press again to stop -----------------------
# History written by earlier versions is imported on the next save.
mkdir -p "$TMP/state/macos-stt"
printf '%s\n' '{"at":"2026-01-01T00:00:00.000Z","mode":"raw","outcome":"pasted","text":"Old entry.","totalMs":900}' \
  >"$TMP/state/macos-stt/history.jsonl"
toggle >/dev/null 2>&1
sleep 0.1
output=$(toggle 2>&1 || true)
elapsed=$(printf '%s\n' "$output" | sed -n 's/.*\[timing\] stop recorder: \([0-9][0-9]*\)ms.*/\1/p')
[ -n "$elapsed" ] || fail "no stop-recorder timing reported"
[ "$elapsed" -lt 300 ] || fail "stop took ${elapsed}ms, expected < 300ms"

# Parakeet receives its model and audio input.
grep -qx -- '--model' "$STT_TEST_ARGS" || fail "missing parakeet --model"
grep -qx -- '--input' "$STT_TEST_ARGS" || fail "missing parakeet --input"

# Segments are joined into one block of text.
grep -qx 'First sentence. Second sentence.' "$TMP/pasted.txt" \
  || fail "unexpected transcript: $(cat "$TMP/pasted.txt")"

# The dictation is saved to history with its timings.
history() {
  bun -e 'import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1], { readonly: true });
    for (const row of db.query(process.argv[2]).values()) console.log(row.join("|"));' \
    "$TMP/state/macos-stt/history.db" "$1"
}
rows=$(history "SELECT at, outcome, text, total_ms FROM dictations ORDER BY id")
[ "$(printf '%s\n' "$rows" | wc -l)" -eq 2 ] || fail "expected two history rows: $rows"
printf '%s\n' "$rows" | head -1 | grep -qx '2026-01-01T00:00:00.000Z|pasted|Old entry.|900' \
  || fail "legacy history was not imported: $rows"
[ ! -f "$TMP/state/macos-stt/history.jsonl" ] || fail "legacy history.jsonl was not moved aside"
history "SELECT outcome, text FROM dictations WHERE id = 2" | grep -qx 'pasted|First sentence. Second sentence.' \
  || fail "history row has no pasted transcript: $rows"
history "SELECT transcribe_ms FROM dictations WHERE id = 2" | grep -qx '[0-9][0-9]*' \
  || fail "history row has no transcription time"

# --- state is cleaned up after a stop ---------------------------------------
[ ! -f "$TMP/state/macos-stt/state.json" ] || fail "stop left state behind"

# --- --cancel discards the audio without transcribing -----------------------
rm -f "$TMP/pasted.txt"
toggle >/dev/null 2>&1
[ -f "$TMP/state/macos-stt/state.json" ] || fail "start did not record state"
sleep 0.1
toggle --cancel >/dev/null 2>&1
[ ! -f "$TMP/pasted.txt" ] || fail "--cancel still pasted a transcript"
[ ! -f "$TMP/state/macos-stt/state.json" ] || fail "--cancel left state behind"

# --- a double press must never start two recorders --------------------------
# Two near-simultaneous invocations used to both see "nothing recording", both
# spawn a recorder, and the second overwrite the first's pid in state.json —
# orphaning that recorder, which then held the microphone until killed by hand.
: >"$STT_TEST_RECORDER_PIDS"
toggle >/dev/null 2>&1 &
toggle >/dev/null 2>&1 &
wait
sleep 0.3
running=0
while IFS= read -r pid; do
  if kill -0 "$pid" 2>/dev/null; then running=$((running + 1)); fi
done <"$STT_TEST_RECORDER_PIDS"
[ "$running" -le 1 ] || fail "a double press started $running recorders"
toggle --cancel >/dev/null 2>&1 || true

# --- default ffmpeg input follows the current platform -----------------------
cat >"$TMP/ffmpeg" <<'EOF'
#!/bin/sh
case " $* " in
  *" -list_devices "*)
    cat >&2 <<'DEVICES'
[AVFoundation indev @ 0x1] AVFoundation video devices:
[AVFoundation indev @ 0x1] [0] Capture screen 0
[AVFoundation indev @ 0x1] AVFoundation audio devices:
[AVFoundation indev @ 0x1] [0] G435 Wireless Gaming Headset
[AVFoundation indev @ 0x1] [1] Microsoft Teams Audio
DEVICES
    exit 1
    ;;
esac
trap 'exit 0' INT TERM
while :; do sleep 1; done
EOF
chmod +x "$TMP/ffmpeg"
unset STT_RECORD_CMD
export STT_FFMPEG_BIN="$TMP/ffmpeg"
export STT_AFRECORD_BIN="$TMP/recorder"
output=$(toggle 2>&1)
case $(uname -s) in
  Darwin) expected='ffmpeg avfoundation input=:default' ;;
  Linux) expected='ffmpeg pulse input=default' ;;
  *) expected='recording' ;;
esac
printf '%s\n' "$output" | grep -q "$expected" \
  || fail "did not select the platform default input: $output"
toggle --cancel >/dev/null 2>&1 || true
unset STT_AFRECORD_BIN

# --- direct HTTP cleanup works without spawning pi ---------------------------
cat >"$TMP/mock-llm.ts" <<'EOF'
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { model?: string; messages?: Array<{ content: string }> };
    const userMsg = body.messages?.at(-1)?.content ?? "";
    const match = userMsg.match(/<transcript>\n([\s\S]*?)\n<\/transcript>/);
    const cleaned = (match?.[1] ?? "").replace(/\buh\s+/gi, "").trim();
    return Response.json({ choices: [{ message: { content: cleaned } }] });
  },
});
console.log(server.port);
setTimeout(() => { server.stop(true); process.exit(0); }, 10000);
EOF
bun "$TMP/mock-llm.ts" >"$TMP/mock-port" &
MOCK_PID=$!
i=0
while [ ! -s "$TMP/mock-port" ] && [ "$i" -lt 40 ]; do sleep 0.05; i=$((i + 1)); done
MOCK_PORT=$(cat "$TMP/mock-port")
STT_CLEANUP_BACKEND=http \
STT_CLEANUP_URL="http://127.0.0.1:$MOCK_PORT" \
STT_CLEANUP_API_KEY="test-key" \
STT_CLEANUP_MODEL="mock-flash" \
STT_PI_BIN=/nonexistent \
  printf 'Hello uh world.' | toggle --correct-stdin --clean >/dev/null 2>&1
kill "$MOCK_PID" 2>/dev/null || true
grep -qx 'Hello world.' "$TMP/pasted.txt" \
  || fail "HTTP cleanup did not produce expected transcript: $(cat "$TMP/pasted.txt")"

printf 'ok — stop recorder: %sms\n' "$elapsed"
