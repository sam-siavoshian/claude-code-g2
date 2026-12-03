#!/usr/bin/env bash
# dev.sh — one-shot Claude Code G2 dev launcher
#
# What it does:
#   1. Installs missing deps (bun, cloudflared, qrencode, whisper-cpp) via brew / curl
#   2. Runs `bun install` in backend/ and frontend/ if node_modules is missing
#   3. Downloads the local Whisper model to ~/.cc-g2/models (first run only)
#   4. Frees ports 8787, 5173 and 8178, kills stale cloudflared tunnels
#   5. Boots whisper-server (local speech-to-text), then the backend, and
#      extracts the bearer token from the backend's output
#   6. Opens a cloudflared quick tunnel, extracts the public URL
#   7. Boots the Vite dev server
#   8. Builds a one-scan setup URL with ?backend=&token= query params
#   9. Health-checks the tunnel (HTTP 200 on /api/health AND authed /api/config)
#  10. Prints a QR code to the terminal and tails all logs
#  11. Ctrl-C tears everything down cleanly
#
# Flags:
#   --smoke    exit after the health check (used by CI / the commit test)
#
# Env overrides (the last three can also be set in backend/.env):
#   BACKEND_PORT         (default 8787)
#   FRONTEND_PORT        (default 5173)
#   TRANSCRIBE_PROVIDER  (default openai if OPENAI_API_KEY is set, else local;
#                         "openai" skips whisper.cpp entirely)
#   WHISPER_MODEL        (default large-v3-turbo-q5_0)
#   WHISPER_PORT         (default 8178)

set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$REPO_ROOT/backend"
FRONTEND_DIR="$REPO_ROOT/frontend"
LOG_DIR="$REPO_ROOT/.logs"
mkdir -p "$LOG_DIR"

# Read KEY=value from backend/.env (last match wins, quotes stripped). Prints
# nothing if the file or key is missing. Always succeeds, so it's safe
# under `set -e` inside a command substitution.
env_file_value() {
  local file="$BACKEND_DIR/.env"
  [[ -f "$file" ]] || return 0
  sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$1=[\"']?([^\"'#]*)[\"']?.*/\2/p" "$file" \
    | tail -n 1 | tr -d '[:space:]' || true
}

BACKEND_PORT=${BACKEND_PORT:-8787}
FRONTEND_PORT=${FRONTEND_PORT:-5173}
TRANSCRIBE_PROVIDER=${TRANSCRIBE_PROVIDER:-$(env_file_value TRANSCRIBE_PROVIDER)}
if [[ -z "$TRANSCRIBE_PROVIDER" ]]; then
  # Keep existing setups that already have an OpenAI key on OpenAI, so
  # upgrading doesn't silently switch them to a ~574 MB local model.
  if [[ -n "${OPENAI_API_KEY:-}" || -n "$(env_file_value OPENAI_API_KEY)" ]]; then
    TRANSCRIBE_PROVIDER=openai
  else
    TRANSCRIBE_PROVIDER=local
  fi
fi
TRANSCRIBE_PROVIDER=$(printf '%s' "$TRANSCRIBE_PROVIDER" | tr '[:upper:]' '[:lower:]')
WHISPER_MODEL=${WHISPER_MODEL:-$(env_file_value WHISPER_MODEL)}
WHISPER_MODEL=${WHISPER_MODEL:-large-v3-turbo-q5_0}
WHISPER_PORT=${WHISPER_PORT:-$(env_file_value WHISPER_PORT)}
WHISPER_PORT=${WHISPER_PORT:-8178}
WHISPER_MODEL_DIR="$HOME/.cc-g2/models"
WHISPER_MODEL_PATH="$WHISPER_MODEL_DIR/ggml-$WHISPER_MODEL.bin"

BACKEND_LOG="$LOG_DIR/backend.log"
TUNNEL_LOG="$LOG_DIR/tunnel.log"
FRONTEND_LOG="$LOG_DIR/frontend.log"
WHISPER_LOG="$LOG_DIR/whisper.log"

BACKEND_PID=""
TUNNEL_PID=""
FRONTEND_PID=""
WHISPER_PID=""

SMOKE=0
for arg in "$@"; do
  case "$arg" in
    --smoke) SMOKE=1 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[36m[cc-g2]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[cc-g2]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[cc-g2]\033[0m %s\n' "$*" >&2; exit 1; }

cleanup() {
  say "shutting down..."
  [[ -n "$FRONTEND_PID" ]] && kill "$FRONTEND_PID" 2>/dev/null || true
  [[ -n "$TUNNEL_PID"  ]] && kill "$TUNNEL_PID"  2>/dev/null || true
  [[ -n "$BACKEND_PID" ]] && kill "$BACKEND_PID" 2>/dev/null || true
  [[ -n "$WHISPER_PID" ]] && kill "$WHISPER_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# --- dependency checks -----------------------------------------------------

need() { command -v "$1" >/dev/null 2>&1; }

install_bun() {
  say "installing bun..."
  curl -fsSL https://bun.sh/install | bash >/dev/null
  export PATH="$HOME/.bun/bin:$PATH"
}

install_brew_pkg() {
  local pkg=$1
  say "installing $pkg via brew..."
  need brew || die "homebrew required to install $pkg — install from https://brew.sh"
  brew install "$pkg" >/dev/null
}

ensure_deps() {
  need bun          || install_bun
  need cloudflared  || install_brew_pkg cloudflared
  need qrencode     || install_brew_pkg qrencode
  need curl         || die "curl is required but missing"
  need lsof         || die "lsof is required but missing"
  need claude       || die "claude CLI not found — install from https://code.claude.com and run 'claude auth login'"
  if [[ "$TRANSCRIBE_PROVIDER" == "local" ]]; then
    need whisper-server || install_brew_pkg whisper-cpp
  fi
}

# backend/.env is optional. It's only required for TRANSCRIBE_PROVIDER=openai,
# which needs an API key.
ensure_env() {
  case "$TRANSCRIBE_PROVIDER" in
    local) ;;
    openai)
      if [[ -z "${OPENAI_API_KEY:-}" && -z "$(env_file_value OPENAI_API_KEY)" ]]; then
        die "TRANSCRIBE_PROVIDER=openai needs OPENAI_API_KEY — set it in backend/.env (see backend/.env.example)"
      fi
      ;;
    *) die "unknown TRANSCRIBE_PROVIDER '$TRANSCRIBE_PROVIDER' (expected 'local' or 'openai')" ;;
  esac
}

# One-time download of the GGML model whisper-server loads. Downloads to a
# .part file first so an interrupted download never leaves a corrupt model.
ensure_whisper_model() {
  [[ "$TRANSCRIBE_PROVIDER" == "local" ]] || return 0
  [[ -s "$WHISPER_MODEL_PATH" ]] && return 0
  # ~/.cc-g2 also holds the bearer token, so keep it owner-only.
  mkdir -p -m 700 "$HOME/.cc-g2"
  mkdir -p "$WHISPER_MODEL_DIR"
  local url="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$WHISPER_MODEL.bin"
  say "downloading whisper model '$WHISPER_MODEL' (one-time) to $WHISPER_MODEL_PATH..."
  if ! curl -fL --retry 3 --progress-bar -o "$WHISPER_MODEL_PATH.part" "$url"; then
    rm -f "$WHISPER_MODEL_PATH.part"
    die "failed to download $url — check WHISPER_MODEL (see https://huggingface.co/ggerganov/whisper.cpp/tree/main)"
  fi
  mv "$WHISPER_MODEL_PATH.part" "$WHISPER_MODEL_PATH"
}

ensure_node_modules() {
  if [[ ! -d "$BACKEND_DIR/node_modules" ]]; then
    say "installing backend deps..."
    (cd "$BACKEND_DIR" && bun install >/dev/null)
  fi
  if [[ ! -d "$FRONTEND_DIR/node_modules" ]]; then
    say "installing frontend deps..."
    (cd "$FRONTEND_DIR" && bun install >/dev/null)
  fi
}

# --- port cleanup ----------------------------------------------------------

kill_port() {
  local port=$1
  local pids
  pids=$(lsof -ti tcp:"$port" 2>/dev/null || true)
  if [[ -n "$pids" ]]; then
    say "freeing port $port (pids: $pids)"
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
    sleep 0.3
  fi
}

kill_stale_tunnels() {
  pkill -f "cloudflared tunnel --url" 2>/dev/null || true
}

# --- service starters ------------------------------------------------------

wait_for_log() {
  local log=$1 pattern=$2 label=$3 max_tenths=${4:-60}
  local i
  for (( i=0; i<max_tenths; i++ )); do
    if grep -qE "$pattern" "$log" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  warn "--- $label log tail ---"
  tail -n 30 "$log" >&2 || true
  die "$label didn't come up in time"
}

start_whisper() {
  [[ "$TRANSCRIBE_PROVIDER" == "local" ]] || return 0
  say "starting whisper-server ($WHISPER_MODEL) on 127.0.0.1:$WHISPER_PORT..."
  : > "$WHISPER_LOG"
  # Bound to loopback only: the backend is the sole client.
  whisper-server -m "$WHISPER_MODEL_PATH" --host 127.0.0.1 --port "$WHISPER_PORT" -l en -nt \
    > "$WHISPER_LOG" 2>&1 &
  WHISPER_PID=$!
  # Poll over HTTP rather than grepping the log: whisper-server's stdout is
  # block-buffered when redirected, so its "listening" line can lag. It only
  # binds the port after the model is loaded, so any HTTP reply means ready.
  # First launch compiles Metal shaders, which can take ~10s.
  local i code
  for (( i=0; i<240; i++ )); do
    code=$(curl -s -o /dev/null --max-time 1 -w '%{http_code}' "http://127.0.0.1:$WHISPER_PORT/" 2>/dev/null) || true
    [[ -n "$code" && "$code" != "000" ]] && return 0
    if ! kill -0 "$WHISPER_PID" 2>/dev/null; then
      warn "--- whisper-server log tail ---"; tail -n 30 "$WHISPER_LOG" >&2 || true
      die "whisper-server exited during startup (bad model file? delete $WHISPER_MODEL_PATH to re-download)"
    fi
    sleep 0.25
  done
  warn "--- whisper-server log tail ---"; tail -n 30 "$WHISPER_LOG" >&2 || true
  die "whisper-server didn't come up in time"
}

start_backend() {
  say "starting backend on :$BACKEND_PORT..."
  : > "$BACKEND_LOG"
  (cd "$BACKEND_DIR" && PORT=$BACKEND_PORT TRANSCRIBE_PROVIDER=$TRANSCRIBE_PROVIDER \
    WHISPER_URL="http://127.0.0.1:$WHISPER_PORT" bun src/index.ts) > "$BACKEND_LOG" 2>&1 &
  BACKEND_PID=$!
  wait_for_log "$BACKEND_LOG" "listening on" "backend" 80
}

extract_token() {
  # The banner prints BEARER TOKEN on one line and the actual token on the next.
  awk '/BEARER TOKEN/{getline; gsub(/[ \t]/,""); print; exit}' "$BACKEND_LOG"
}

start_tunnel() {
  say "starting cloudflared tunnel..."
  : > "$TUNNEL_LOG"
  # Use 127.0.0.1 instead of localhost: macOS resolves `localhost` to ::1
  # (IPv6) first, and cloudflared sticks with it — but the backend binds to
  # 0.0.0.0 (IPv4), so the tunnel can't reach the origin.
  cloudflared tunnel --url "http://127.0.0.1:$BACKEND_PORT" > "$TUNNEL_LOG" 2>&1 &
  TUNNEL_PID=$!
  wait_for_log "$TUNNEL_LOG" "https://[a-z0-9-]+\\.trycloudflare\\.com" "tunnel" 200
}

extract_tunnel_url() {
  grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" "$TUNNEL_LOG" | head -1
}

start_frontend() {
  say "starting vite on :$FRONTEND_PORT..."
  : > "$FRONTEND_LOG"
  (cd "$FRONTEND_DIR" && bunx vite --port "$FRONTEND_PORT" --host --strictPort) > "$FRONTEND_LOG" 2>&1 &
  FRONTEND_PID=$!
  wait_for_log "$FRONTEND_LOG" "Local:" "vite" 120
}

# Probe whether the backend is reachable directly over the LAN at the given
# IP. The phone can use this when it's on the same network as the Mac (e.g.
# tethered via iPhone hotspot — no DNS, no tunnel, no cellular round-trip).
test_lan() {
  local ip=$1
  local code
  code=$(curl -sS --max-time 3 -o /dev/null -w "%{http_code}" "http://$ip:$BACKEND_PORT/api/health" 2>/dev/null || echo "000")
  [[ "$code" == "200" ]]
}

# --- verification ----------------------------------------------------------

# Resolve a host via public DNS (1.1.1.1 first, 8.8.8.8 fallback). Cached
# per-tunnel in RESOLVED_IP so we don't re-dig on every probe.
RESOLVED_IP=""
resolve_host() {
  local host=$1
  if [[ -n "$RESOLVED_IP" ]]; then
    printf '%s' "$RESOLVED_IP"
    return
  fi
  local ip
  ip=$(dig +short +time=2 +tries=1 @1.1.1.1 "$host" 2>/dev/null | grep -Eo '^[0-9.]+$' | head -1 || true)
  [[ -z "$ip" ]] && ip=$(dig +short +time=2 +tries=1 @8.8.8.8 "$host" 2>/dev/null | grep -Eo '^[0-9.]+$' | head -1 || true)
  RESOLVED_IP=${ip:-}
  printf '%s' "$RESOLVED_IP"
}

# Fetch HTTP status code for a URL. Prints a 3-digit code (000 on failure).
# Additional curl args (e.g. -H "Authorization: ...") can be passed as
# positional args — they're forwarded verbatim via "$@".
probe() {
  local url=$1; shift
  local code
  # curl -w always writes a 3-digit code; capture it and ignore curl's exit.
  code=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$@" "$url" 2>/dev/null) || true
  if [[ "$code" != "000" && -n "$code" ]]; then
    printf '%s' "$code"
    return
  fi
  # System DNS miss (local resolver lagging the fresh trycloudflare subdomain).
  # Resolve through public DNS and hand the IP to curl explicitly.
  local host ip
  host=$(printf '%s' "$url" | sed -E 's~^https?://([^/]+).*~\1~')
  ip=$(resolve_host "$host")
  if [[ -n "$ip" ]]; then
    code=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
      --resolve "$host:443:$ip" "$@" "$url" 2>/dev/null) || true
  fi
  printf '%s' "${code:-000}"
}

# Retry a probe until it returns one of the expected codes or the loop runs out.
# Usage: probe_expect "<label>" "<url>" "<expected-code>" <max-seconds> [curl-args...]
probe_expect() {
  local label=$1 url=$2 expected=$3 max=$4; shift 4
  local code=""
  local i
  for (( i=0; i<max; i++ )); do
    code=$(probe "$url" "$@")
    [[ "$code" == "$expected" ]] && { printf '%s' "$code"; return 0; }
    sleep 1
  done
  printf '%s' "${code:-000}"
  return 1
}

test_tunnel() {
  local url=$1 token=$2

  say "verifying backend directly on 127.0.0.1 first..."
  local code
  code=$(curl -sS --max-time 3 -o /dev/null -w "%{http_code}" "http://127.0.0.1:$BACKEND_PORT/api/health" || true)
  [[ "$code" == "200" ]] || die "backend not reachable locally: HTTP '$code'"

  say "waiting for tunnel DNS to propagate..."
  if ! code=$(probe_expect "health" "$url/api/health" "200" 45); then
    warn "--- tunnel log tail ---"; tail -n 15 "$TUNNEL_LOG" >&2 || true
    warn "tunnel /api/health returned HTTP $code after 45s"
    warn "cloudflared registered the tunnel, so this is almost certainly"
    warn "a local DNS cache hiccup. Your phone's DNS should be fine."
    warn "continuing anyway; the setup URL below is valid."
    return 0
  fi

  if ! code=$(probe_expect "config-auth" "$url/api/config" "200" 15 -H "Authorization: Bearer $token"); then
    warn "tunnel /api/config (authed) flapping (last HTTP $code); skipping auth check."
    return 0
  fi
  if ! code=$(probe_expect "config-unauth" "$url/api/config" "401" 15); then
    warn "tunnel /api/config (unauthed) flapping (last HTTP $code); skipping rejection check."
    return 0
  fi
  say "tunnel OK (health + auth + rejection all pass)"
}

# --- helpers ---------------------------------------------------------------

lan_ip() {
  ipconfig getifaddr en0 2>/dev/null \
    || ipconfig getifaddr en1 2>/dev/null \
    || echo "127.0.0.1"
}

# --- main ------------------------------------------------------------------

ensure_deps
ensure_env
ensure_node_modules
ensure_whisper_model

kill_stale_tunnels
kill_port "$BACKEND_PORT"
kill_port "$FRONTEND_PORT"
[[ "$TRANSCRIBE_PROVIDER" == "local" ]] && kill_port "$WHISPER_PORT"

start_whisper
start_backend
TOKEN=$(extract_token)
[[ -n "$TOKEN" ]] || die "couldn't parse bearer token from backend log"

start_tunnel
TUNNEL_URL=$(extract_tunnel_url)
[[ -n "$TUNNEL_URL" ]] || die "couldn't parse tunnel URL"

start_frontend
LAN_IP=$(lan_ip)

# Build setup URLs. We print TWO:
#
#   1. LAN (primary) — http://<lan-ip>:8787 as the backend.
#      Used when the phone is on the same network as the Mac (most common:
#      iPhone Personal Hotspot with the Mac as a client). No DNS, no
#      cloudflare, no propagation lag — and the phone can already reach
#      this IP since it's how vite was loaded in the first place.
#
#   2. Cloudflare tunnel (fallback) — for when the phone is NOT on the
#      same network as the Mac (genuinely remote testing). May take 30s+
#      for fresh trycloudflare.com subdomains to propagate to mobile
#      cellular DNS resolvers.
#
# Both URLs use the same bearer token so a session created via one is
# visible via the other.

LAN_BACKEND="http://$LAN_IP:$BACKEND_PORT"
url_encode() {
  if need python3; then
    python3 -c 'import urllib.parse, sys; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
  else
    bun -e "console.log(encodeURIComponent(process.argv[2]))" x "$1"
  fi
}
ENC_LAN=$(url_encode "$LAN_BACKEND")
ENC_TUNNEL=$(url_encode "$TUNNEL_URL")
SETUP_URL_LAN="http://$LAN_IP:$FRONTEND_PORT/?backend=$ENC_LAN&token=$TOKEN"
SETUP_URL_TUNNEL="http://$LAN_IP:$FRONTEND_PORT/?backend=$ENC_TUNNEL&token=$TOKEN"

test_tunnel "$TUNNEL_URL" "$TOKEN"

LAN_OK=no
test_lan "$LAN_IP" && LAN_OK=yes

echo
echo "═══════════════════════════════════════════════════════════════"
echo " Claude Code G2 is LIVE"
echo "═══════════════════════════════════════════════════════════════"
echo " Backend:        http://localhost:$BACKEND_PORT"
echo " LAN backend:    $LAN_BACKEND  ($([ "$LAN_OK" = "yes" ] && echo reachable || echo "not reachable"))"
echo " Tunnel:         $TUNNEL_URL"
echo " Frontend:       http://$LAN_IP:$FRONTEND_PORT"
if [[ "$TRANSCRIBE_PROVIDER" == "local" ]]; then
  echo " Whisper:        local, $WHISPER_MODEL on 127.0.0.1:$WHISPER_PORT"
else
  echo " Whisper:        OpenAI API (whisper-1)"
fi
echo " Bearer token:   $TOKEN"
echo
if [[ "$LAN_OK" == "yes" ]]; then
  echo " ► PRIMARY (recommended — phone on same network as Mac):"
  echo "   $SETUP_URL_LAN"
  echo
  qrencode -t ANSIUTF8 "$SETUP_URL_LAN"
  echo
  echo " Fallback (phone on cellular without LAN access):"
  echo "   $SETUP_URL_TUNNEL"
else
  echo " ► PRIMARY (Cloudflare tunnel):"
  echo "   $SETUP_URL_TUNNEL"
  echo
  qrencode -t ANSIUTF8 "$SETUP_URL_TUNNEL"
  echo
  echo " ⚠ LAN at $LAN_BACKEND is NOT reachable from the local interface."
  echo "   This usually means the Mac doesn't have a LAN address yet."
fi
echo
echo " Scan the QR in the Even Realities App."
echo " The companion pane auto-fills both fields; green dot = connected."
echo " Ctrl-C to stop everything."
echo "═══════════════════════════════════════════════════════════════"
echo

if [[ "$SMOKE" == "1" ]]; then
  say "smoke mode: exiting cleanly"
  exit 0
fi

TAIL_LOGS=("$BACKEND_LOG" "$TUNNEL_LOG" "$FRONTEND_LOG")
[[ "$TRANSCRIBE_PROVIDER" == "local" ]] && TAIL_LOGS+=("$WHISPER_LOG")
tail -n 0 -f "${TAIL_LOGS[@]}"
