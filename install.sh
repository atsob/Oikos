#!/usr/bin/env bash
# Oikos installer: one command from an empty Linux machine with Docker to a running Oikos over HTTPS.
#
#   curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh
#
# What it does, in a folder of its own (default /opt/oikos as root, ~/oikos otherwise):
#   1. checks Docker, Docker Compose, curl and openssl, and that the ports Oikos uses are free (8080, 8443, 8444, 5432);
#   2. downloads docker-compose.yml, nginx-https.conf, .env.example and the Postgres init file of the chosen release;
#   3. writes .env with a random database password and your first admin account (mode 600);
#   4. makes a local certificate authority and an HTTPS certificate for this machine's names and addresses (ssl/);
#   5. starts Postgres, Oikos, its scheduler and the HTTPS proxy (and Ollama for the local AI, if you choose it);
#   6. waits until Oikos answers, removes the admin password from .env, and prints the address to open.
#
# Options:
#   --dir DIR        where to install (default /opt/oikos as root, ~/oikos otherwise)
#   --version TAG    a release such as v2026-12-20.0 (default: the latest release)
#   --ai / --no-ai   also run Ollama for the local AI assistant (about 2.5 GB more), or not (default: ask, no with --yes)
#   --yes            no questions: defaults everywhere, a generated admin password printed once at the end
#   --upgrade        an existing install: fetch the release's files (keeping .env and ssl/), pull the images, restart
#   -h, --help       this text
# Environment, for unattended installs: OIKOS_ADMIN_USER, OIKOS_ADMIN_PASSWORD, OIKOS_TIMEZONE, OIKOS_HOSTS (extra names or
# addresses for the certificate, comma-separated), OIKOS_SOURCE (a local copy of the repository to install from instead of GitHub).
set -euo pipefail

REPO="atsob/Oikos"
DIR=""; VERSION=""; AI=""; YES=0; UPGRADE=0

say()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31mxx\033[0m %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?--dir needs a folder}"; shift 2 ;;
    --version) VERSION="${2:?--version needs a tag}"; shift 2 ;;
    --ai) AI=1; shift ;;
    --no-ai) AI=0; shift ;;
    --yes|-y) YES=1; shift ;;
    --upgrade) UPGRADE=1; shift ;;
    -h|--help) usage ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

# Questions go to the terminal even when the script itself arrives on stdin.
TTY=/dev/tty
[ "$YES" = 1 ] || { [ -r "$TTY" ] || die "No terminal to ask questions on: run with --yes, or download the script and run it with bash."; }
ask() {                       # ask "Question" default → the answer
  local q="$1" d="$2" a
  if [ "$YES" = 1 ]; then printf '%s' "$d"; return; fi
  read -r -p "$q [$d]: " a < "$TTY"; printf '%s' "${a:-$d}"
}
yesno() {                     # yesno "Question" y|n
  local a; a="$(ask "$1 (y/n)" "$2")"; case "$a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}
randpw() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-24}"; }

# ── 1. prerequisites ──────────────────────────────────────────────────────────────────────────────────────────────────────
[ "$(uname -s)" = Linux ] || die "This installer is for Linux. On other systems follow INSTALL.md."
for c in docker curl openssl; do command -v "$c" >/dev/null || die "$c is needed. Install it first (Docker: https://docs.docker.com/engine/install/)."; done
docker info >/dev/null 2>&1 || die "Docker is installed but not reachable: start it, or run this as a user in the docker group (or as root)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 ('docker compose') is needed: install the docker-compose-plugin package."

if [ -z "$DIR" ]; then
  if [ "$(id -u)" = 0 ]; then DIR=/opt/oikos; else DIR="$HOME/oikos"; fi
  [ "$UPGRADE" = 1 ] || DIR="$(ask "Install folder" "$DIR")"
fi
if [ -f "$DIR/.env" ] && [ "$UPGRADE" = 0 ]; then
  die "$DIR already has an Oikos (.env found). To update it: bash install.sh --upgrade --dir $DIR"
fi
[ "$UPGRADE" = 0 ] || [ -f "$DIR/.env" ] || die "No Oikos in $DIR to upgrade (.env not found)."

port_busy() {
  if command -v ss >/dev/null; then [ -n "$(ss -ltnH "sport = :$1" 2>/dev/null)" ]
  elif command -v netstat >/dev/null; then netstat -ltn 2>/dev/null | awk -v p="$1" '$4 ~ "[:.]" p "$" {f=1} END {exit !f}'
  else return 1; fi
}
if [ "$UPGRADE" = 0 ]; then
  busy=""
  for p in 8080 8443 8444 5432; do port_busy "$p" && busy="$busy $p"; done
  [ -z "$busy" ] || die "Port(s)$busy are already in use on this machine. Oikos runs on the host network and needs 8080, 8443, 8444 and 5432 (its Postgres). Free them, or follow INSTALL.md to use an existing Postgres."
fi

# ── 2. the release's files ────────────────────────────────────────────────────────────────────────────────────────────────
if [ -z "$VERSION" ] && [ -z "${OIKOS_SOURCE:-}" ]; then
  VERSION="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)"
  [ -n "$VERSION" ] || VERSION="$(curl -fsSL "https://api.github.com/repos/$REPO/tags?per_page=1" 2>/dev/null | sed -n 's/.*"name": *"\(v[^"]*\)".*/\1/p' | head -1)"
  [ -n "$VERSION" ] || { warn "Could not find the latest release; using the main branch."; VERSION=main; }
fi
REF="${VERSION:-main}"
if [ -n "${OIKOS_SOURCE:-}" ]; then say "Installing Oikos from $OIKOS_SOURCE into $DIR"; else say "Installing Oikos $REF into $DIR"; fi

mkdir -p "$DIR/docker/postgres-init" "$DIR/ssl" "$DIR/secrets" "$DIR/database_backups" "$DIR/logs"
chmod 700 "$DIR/secrets" "$DIR/ssl"
fetch() {                     # fetch repo/path → DIR/path
  local dst="$DIR/$1" tmp; tmp="$(mktemp)"
  if [ -n "${OIKOS_SOURCE:-}" ]; then cp "$OIKOS_SOURCE/$1" "$tmp"
  else curl -fsSL "https://raw.githubusercontent.com/$REPO/$REF/$1" -o "$tmp" || { rm -f "$tmp"; die "Could not download $1 of $REF."; }
  fi
  [ -s "$tmp" ] || { rm -f "$tmp"; die "$1 came back empty."; }
  mv "$tmp" "$dst"; chmod 644 "$dst"
}
for f in docker-compose.yml nginx-https.conf .env.example docker/postgres-init/01-init-extensions.sql; do fetch "$f"; done

set_env() {                   # set_env KEY value → .env (replaces the line, or adds it)
  local k="$1" v="$2" f="$DIR/.env"
  if grep -q "^$k=" "$f"; then
    K="$k" V="$v" awk 'BEGIN{k=ENVIRON["K"]; v=ENVIRON["V"]} index($0, k "=")==1 {print k "=" v; next} {print}' "$f" > "$f.tmp" \
      && cat "$f.tmp" > "$f" && rm -f "$f.tmp"
  else printf '%s=%s\n' "$k" "$v" >> "$f"; fi
}

# ── 3. .env ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
GENERATED_PW=""
if [ "$UPGRADE" = 0 ]; then
  ( umask 077; cp "$DIR/.env.example" "$DIR/.env" )
  tz="${OIKOS_TIMEZONE:-$( (timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's#.*/zoneinfo/##') | head -1)}"
  tz="$(ask "Time zone" "${tz:-Europe/Athens}")"
  admin="${OIKOS_ADMIN_USER:-$(ask "First admin username" admin)}"
  pw="${OIKOS_ADMIN_PASSWORD:-}"
  if [ -z "$pw" ] && [ "$YES" = 0 ]; then
    while :; do
      read -r -s -p "Password for $admin (at least 8 characters; empty = generate one): " pw < "$TTY"; echo
      [ -z "$pw" ] && break
      [ "${#pw}" -ge 8 ] || { warn "At least 8 characters."; continue; }
      case "$pw" in *"'"*) warn "Please use a password without the ' character."; continue ;; esac
      read -r -s -p "Again: " pw2 < "$TTY"; echo
      [ "$pw" = "$pw2" ] && break || warn "The two did not match."
    done
  fi
  [ -n "$pw" ] || { pw="$(randpw 20)"; GENERATED_PW="$pw"; }
  if [ -z "$AI" ]; then if [ "$YES" = 0 ] && yesno "Run a local AI model with Ollama too (about 2.5 GB)?" n; then AI=1; else AI=0; fi; fi
  set_env DB_PASSWORD "$(randpw 32)"
  set_env DB_HOST 127.0.0.1
  set_env DB_TIMEZONE "$tz"
  set_env ADMIN_USERNAME "$admin"
  set_env ADMIN_PASSWORD "'$pw'"          # single quotes: Docker Compose takes the value literally ($ and # included)
  set_env IMAGE_NAME "atsob/oikos:latest"
  set_env COMPOSE_PROFILES "db$([ "$AI" = 1 ] && printf ',ai')"     # Postgres (db) and Ollama (ai): plain "docker compose up -d" starts them too
  unset pw pw2
else
  [ -z "$AI" ] || set_env COMPOSE_PROFILES "db$([ "$AI" = 1 ] && printf ',ai')"
fi
chmod 600 "$DIR/.env"

# ── 4. HTTPS certificate ──────────────────────────────────────────────────────────────────────────────────────────────────
if [ ! -s "$DIR/ssl/cert.pem" ]; then
  say "Making a local certificate authority and a certificate for this machine"
  host="$(hostname -s 2>/dev/null || hostname)"
  ips="$( (hostname -I 2>/dev/null || ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1) | tr ' ' '\n' | grep -E '^[0-9]+\.' | grep -v '^127\.' | sort -u)"
  san="DNS:localhost,DNS:$host,DNS:$host.local,IP:127.0.0.1"
  for i in $ips; do san="$san,IP:$i"; done
  IFS=',' read -r -a extra <<< "${OIKOS_HOSTS:-}"
  for e in "${extra[@]}"; do e="$(echo "$e" | tr -d ' ')"; [ -n "$e" ] || continue
    if [[ "$e" =~ ^[0-9.]+$ ]]; then san="$san,IP:$e"; else san="$san,DNS:$e"; fi; done
  ( cd "$DIR/ssl" && umask 077
    openssl genrsa -out rootCA.key 4096 2>/dev/null
    openssl req -x509 -new -nodes -key rootCA.key -sha256 -days 3650 -out rootCA.pem -subj "/CN=Oikos Local CA ($host)" 2>/dev/null
    openssl genrsa -out key.pem 2048 2>/dev/null
    openssl req -new -key key.pem -out server.csr -subj "/CN=$host" 2>/dev/null
    printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$san" > ext.cnf
    openssl x509 -req -in server.csr -CA rootCA.pem -CAkey rootCA.key -CAcreateserial -out cert.pem -days 825 -sha256 -extfile ext.cnf 2>/dev/null
    rm -f server.csr rootCA.key rootCA.srl ext.cnf
    chmod 644 cert.pem rootCA.pem; chmod 600 key.pem )
  chmod 755 "$DIR/ssl"          # the key itself stays 600: nginx reads it as root inside its container
  say "Certificate for: ${san//,/, }"
fi

# ── 5. start ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
cd "$DIR"
grep -q '^COMPOSE_PROFILES=' .env || set_env COMPOSE_PROFILES db     # an install from before profiles were split: Postgres in Docker
profiles="$(sed -n 's/^COMPOSE_PROFILES=//p' .env | tail -1)"
say "Downloading the images (the first time takes a few minutes)"
docker compose pull -q
say "Starting Oikos"
docker compose up -d --no-build --remove-orphans

say "Waiting for Oikos to answer"
ok=0
for _ in $(seq 1 90); do
  if curl -fsk --max-time 5 https://127.0.0.1:8443/api/health >/dev/null 2>&1; then ok=1; break; fi
  sleep 4
done
[ "$ok" = 1 ] || die "Oikos did not answer within 6 minutes. See: cd $DIR && docker compose logs oikos"

# The first admin exists once Oikos has started: its password need not stay in .env.
if [ "$UPGRADE" = 0 ]; then set_env ADMIN_PASSWORD ""; fi

if [ "$UPGRADE" = 0 ] && [[ "$profiles" == *ai* ]]; then
  model="$(sed -n 's/^OLLAMA_MODEL=//p' .env | tail -1)"
  say "Downloading the AI model ${model:-llama3.2:3b} (in the background)"
  nohup sh -c "docker exec oikos_ollama ollama pull '${model:-llama3.2:3b}' && echo 'AI model ready'" > logs/ollama-pull.log 2>&1 &
  disown || true
fi

# ── 6. done ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
addr="$( (hostname -I 2>/dev/null || ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1) | tr ' ' '\n' | grep -E '^[0-9]+\.' | grep -v '^127\.' | head -1)"
addr="${addr:-localhost}"
echo
say "Oikos is running: https://$addr:8443"
if [ "$UPGRADE" = 0 ]; then
  echo "    Sign in as: $(sed -n 's/^ADMIN_USERNAME=//p' .env | tail -1)"
  [ -z "$GENERATED_PW" ] || echo "    Password:   $GENERATED_PW   (shown only now: write it down, or change it under Account after signing in)"
  echo "    Admins set up two-factor sign-in at the first sign-in: have an authenticator app ready."
  echo
  echo "    Your browser will warn about the certificate until you trust this install's own authority, once per device:"
  echo "    download http://$addr:8444/ca.crt and install it as a trusted root (INSTALL.md, step 5, has the steps per system)."
  echo
  echo "    Files: $DIR (.env and ssl/ are private to this machine; back up database_backups/ and secrets/)."
  echo "    Update later: bash install.sh --upgrade --dir $DIR"
fi
