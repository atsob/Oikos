# Installing Oikos

| Your system | Start here |
|---|---|
| Linux with Docker | the installer below |
| Windows 10 or 11 with Docker Desktop | [docs/install-windows.md](docs/install-windows.md): one line in PowerShell |
| A NAS (OpenMediaVault, Unraid, Synology, QNAP, Portainer) | [docs/install-nas.md](docs/install-nas.md) |

This page is the detailed install/config reference for **Linux**. If you just want the fastest
path to a running instance there, run the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh
```

The Linux installer does steps 1-alt to 5 below for you: the bundled Postgres, `.env` with a random database password, the
certificate, and the first start. See the [README](./README.md#quick-start) for what it asks —
come back here for anything it glosses over: PostgreSQL setup, the TLS
certificate `docker-compose.yml` expects, the full `.env` reference, backups,
and troubleshooting.

## Architecture at a glance

```
                         ┌─────────────────────────────┐
   :8444 (HTTP)  ───────▶│  oikos_https (nginx:alpine)  │  serves the CA cert
   :8443 (HTTPS) ───────▶│  terminates TLS, proxies to  │  for browsers/OS to
                         │  the app on 127.0.0.1:8080   │  trust it
                         └───────────────┬───────────────┘
                                         │
                         ┌───────────────▼───────────────┐
                         │  oikos (FastAPI + built React) │  network_mode: host
                         │  :8080, 3 uvicorn workers      │
                         └───────────────┬───────────────┘
                                         │
                         ┌───────────────▼───────────────┐      ┌───────────────────┐
                         │  PostgreSQL + pgvector          │◀────▶│ oikos_scheduler    │
                         │  (host-native, or containerized │      │ daily backups, FX/  │
                         │  via --profile full)            │      │ price refresh, etc. │
                         └─────────────────────────────────┘      └───────────────────┘

            (Ollama, if used, sits alongside the same way — host-native
             or containerized via that same --profile full.)
```

Three containers (`oikos`, `oikos_https`, `oikos_scheduler`) all run with
`network_mode: host`, so Postgres — and Ollama, if you use the AI features —
are expected at `localhost` rather than as their own containers. That's a
deliberate, Linux-only choice matching "everything on one server"; see the
comment at the top of `docker-compose.yml` if you're on a
Mac with Docker Desktop and need the bridge-network alternative instead. On
Windows, use the [Windows installer](docs/install-windows.md): it runs one
container with its own database, and none of the steps below are needed.

You've got two ways to get Postgres (required) and Ollama (optional) in
place: install them on the host yourself ([step 1](#1-postgresql-setup) /
[step 1b](#1b-ollama-setup-optional)), or let Compose run both as containers
instead ([step 1 alt](#1-alt-run-postgres--ollama-in-docker-instead)). Pick
one — don't do both, or you'll have two Postgres instances fighting over
port 5432.

## Prerequisites

- A **Linux host** (see the `network_mode: host` note above; for Windows, see
  [docs/install-windows.md](docs/install-windows.md)).
- **Docker** + **Docker Compose plugin** (`docker compose version` should work).
- **PostgreSQL 14+** with the [pgvector](https://github.com/pgvector/pgvector)
  extension installed, reachable at `localhost` (or wherever `DB_HOST` points)
  — either installed on the host yourself, or containerized via the
  `--profile full` alternative below. Oikos doesn't bundle its database into
  its own image; one or the other has to provide it.
- **Ollama**, only if you want the AI-backed features (Dashboard's weekly/monthly
  summaries, the RAG chat) running locally. Same two options as Postgres —
  host-native or containerized. Skip it entirely and those features just won't
  be available; nothing else in the app depends on it. Alternatively, set
  `AI_PROVIDER=anthropic` in `.env` to run summaries/chat on hosted Claude
  instead — no Ollama needed for that part, though the RAG chat's semantic
  search still uses Ollama's embedding model either way (see 1b).

## 1. PostgreSQL setup

Install Postgres and pgvector (Debian/Ubuntu shown; adjust for your distro —
pgvector ships as a package on most current ones):

```bash
sudo apt install postgresql postgresql-contrib postgresql-*-pgvector
```

Create the database and a role for the app:

```bash
sudo -u postgres psql -c "CREATE ROLE admin WITH LOGIN PASSWORD 'pick-a-real-password';"
sudo -u postgres psql -c "CREATE DATABASE \"Oikos\" OWNER admin;"
sudo -u postgres psql -d Oikos -c "CREATE EXTENSION IF NOT EXISTS vector;"
```

Nothing else to do here — the app creates every table itself on first startup
(see [step 4](#4-start-the-app) below). Match `DB_USER`/`DB_PASSWORD`/`DB_NAME`
above to what you put in `.env` in the next step.

## 1b. Ollama setup (optional)

Skip this if you don't want the AI-backed features (Dashboard's AI summaries,
RAG chat) — everything else in the app works without it. Also skip it for
the chat model specifically if you'd rather set `AI_PROVIDER=anthropic` (see
the env var table below) and run summaries/chat on hosted Claude instead —
Ollama is still used for RAG chat's embedding model (`nomic-embed-text`) even
then, since Anthropic has no embeddings API; only skip Ollama altogether if
you don't want RAG semantic search either. Install Ollama directly on the host:

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama pull llama3.2:3b   # or whatever OLLAMA_MODEL you set in .env
```

The install script also sets Ollama up as a systemd service listening on
`localhost:11434` (matching `OLLAMA_IP`/`OLLAMA_PORT`'s defaults), so nothing
further to configure. Verify it's up:

```bash
curl http://localhost:11434/api/tags
```

Ollama itself runs fine on CPU (slower AI summaries) or with an NVIDIA GPU if
one's available — the install script auto-detects and uses one if present.

## 1-alt. Run Postgres & Ollama in Docker instead

If you'd rather not install either on the host, `docker-compose.yml` has both
as opt-in services behind the `full` profile — skip steps 1 and 1b above and
use this instead:

```bash
docker compose --profile full up -d --build
```

This starts `postgres` (image `pgvector/pgvector:pg16`, pgvector already
enabled via `docker/postgres-init/`) and `ollama` (image `ollama/ollama`)
alongside the app, each with its own named volume (`postgres_data`,
`ollama_data`) so data survives container recreation. Because every service
here is `network_mode: host`, they bind straight to `localhost:5432` and
`localhost:11434` — the same defaults `DB_HOST`/`OLLAMA_IP` already use, so
no other `.env` changes are needed versus the host-native path.

Two things the containerized path still needs done manually:

- **Pull a model** — the `ollama/ollama` image doesn't ship one:
  ```bash
  docker exec oikos_ollama ollama pull llama3.2:3b   # or your OLLAMA_MODEL
  ```
- **GPU passthrough** (optional, NVIDIA only) — add this to the `ollama`
  service in `docker-compose.yml` if you want the container to use a GPU
  instead of CPU (requires the [NVIDIA Container
  Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
  installed on the host first):
  ```yaml
      deploy:
        resources:
          reservations:
            devices:
              - driver: nvidia
                count: all
                capabilities: [gpu]
  ```

- **Integrated AMD/Intel GPU** (optional, e.g. a Radeon 680M/780M mini PC) —
  Ollama can use it through Vulkan. Give the `ollama` service the host's
  `/dev/dri` and the groups that own it (`getent group render video` shows
  their ids), and allow integrated GPUs, which Ollama skips by default:
  ```yaml
      devices:
        - /dev/dri:/dev/dri
      group_add:
        - "992"   # render — use your host's ids
        - "44"    # video
      environment:
        - OLLAMA_IGPU_ENABLE=1
  ```
  `docker logs oikos_ollama` should then list the GPU under
  `inference compute … library=Vulkan`, and `ollama ps` show `100% GPU`. The
  GPU shares system RAM, so an 8B model (`OLLAMA_MODEL=llama3.1:8b`, ~5 GB)
  fits easily on a 16 GB+ machine and writes noticeably better summaries than
  the 3B default.

Every `docker compose` command from here on (`up`, `down`, `logs`, etc.) needs
`--profile full` too, or Compose won't know to include these two services.
To run only one of them, use `--profile db` (Postgres alone, what `install.sh` sets) or `--profile ai`
(Ollama alone).

**Managing this through a GUI tool instead of the CLI** (OpenMediaVault,
Portainer, etc.)? Those generally have no way to pass `--profile` on whatever
`docker compose up` they run under the hood — so by default they'll deploy
`oikos`/`oikos_https`/`oikos_scheduler` only, exactly as if the `full` profile
didn't exist, leaving `postgres`/`ollama` off. That's the right outcome if
you already run Postgres/Ollama as their own separate containers elsewhere
(as e.g. OMV's Compose plugin encourages) — just update `docker-compose.yml`
and redeploy as usual, nothing changes. If you *do* want the bundled
`postgres`/`ollama` from a GUI tool with no `--profile` option, add this line
to `.env` instead — Compose reads it automatically, no flag needed:
```
COMPOSE_PROFILES=full
```
Don't set that if you already have separate Postgres/Ollama containers
running — both would try to bind `localhost:5432`/`localhost:11434` and
one will fail to start.

## 2. Get the code & configure `.env`

```bash
git clone https://github.com/atsob/Oikos.git
cd Oikos
cp .env.example .env
```

Edit `.env` — at minimum set `DB_PASSWORD` to match what you created above,
and `ADMIN_USERNAME`/`ADMIN_PASSWORD` for your first login. See the
[environment variable reference](#environment-variable-reference) below for
everything else; all of it is optional.

## 3. Generate a TLS certificate

`docker-compose.yml`'s `oikos_https` service expects three files that aren't
generated automatically — `./ssl/cert.pem`, `./ssl/key.pem`, `./ssl/rootCA.pem`
— because a self-hosted instance needs its own certificate authority (there's
no public domain for Let's Encrypt to validate against). Create them once,
before the first `docker compose up`:

```bash
mkdir -p ssl && cd ssl

# 1. A local certificate authority (valid 10 years — this is what browsers/OS
#    end up trusting, not the leaf cert below)
openssl genrsa -out rootCA.key 4096
openssl req -x509 -new -nodes -key rootCA.key -sha256 -days 3650 \
    -out rootCA.pem -subj "/CN=Oikos Local CA"

# 2. A server certificate signed by that CA. Replace the IPs/hostnames in
#    -addext with whatever you'll actually browse to (LAN IP, hostname, both).
openssl genrsa -out key.pem 2048
openssl req -new -key key.pem -out server.csr -subj "/CN=oikos.local"
openssl x509 -req -in server.csr -CA rootCA.pem -CAkey rootCA.key \
    -CAcreateserial -out cert.pem -days 825 -sha256 \
    -extfile <(printf "subjectAltName=DNS:oikos.local,IP:192.168.1.10")

rm server.csr rootCA.key rootCA.srl
cd ..
```

`ssl/` is gitignored — these files stay local to the host, never committed.
If you'd rather use your own existing CA/cert (e.g. from `mkcert` or an
internal PKI), just drop the three files with those same names into `./ssl/`
instead of running the commands above.

## 4. Start the app

```bash
docker compose up -d --build
# or, if you're using the containerized Postgres/Ollama from step 1-alt:
docker compose --profile full up -d --build
```

This builds the image locally (or set `IMAGE_NAME` in `.env` to pull a
pre-built one instead — see the reference below). First startup creates every
table via `database/Oikos.sql` and seeds generic starter data (currencies,
well-known stocks/ETFs, major institutions, a standard category list, common
payees, and Greek-resident tax rules) — nothing further to run by hand.

Check it came up clean:

```bash
docker compose logs -f oikos
curl -k https://localhost:8443/api/health
```

## 5. First login & trusting the certificate

Open `https://<host>:8443` and log in with the `ADMIN_USERNAME`/`ADMIN_PASSWORD`
from `.env` — that's the only time those two values are used; the account is
created once and `.env` is safe to leave them set afterward.

Your browser/OS won't trust the certificate yet, since it's signed by a CA
nobody knows about. Download and trust it once:

```
http://<host>:8444/ca.crt
```

- **macOS**: double-click the downloaded file → Keychain Access → set
  "Always Trust" on it.
- **Windows**: double-click it → Install Certificate → Local Machine →
  "Place all certificates in the following store" → Trusted Root Certification
  Authorities.
- **Linux (Debian/Ubuntu)**: `sudo cp ca.crt /usr/local/share/ca-certificates/oikos.crt && sudo update-ca-certificates`
- **Android/iOS**: open the downloaded file directly and follow the prompt to
  install a CA certificate (iOS also needs Settings → General → About →
  Certificate Trust Settings → enable full trust for it afterward).

Once trusted, `https://<host>:8443` loads without a warning from that device
going forward. Add more accounts, or change your own password, from the
sidebar's **Account** panel once logged in.

## Optional: Connecting Claude to Oikos (MCP server)

`mcp_server.py` in the repo root is a read-only [MCP](https://modelcontextprotocol.io)
server that lets Claude Desktop or Claude Code answer questions against your
real Oikos data — net worth, accounts, transactions, holdings, market
valuation, and anything else the app's own REST API returns via GET. It's
read-only *by construction*: the one HTTP tool it exposes only ever issues
GET requests (hardcoded, not something a calling agent can change), and every
mutating Oikos endpoint is POST/PUT/DELETE — so nothing reachable through it
can create, edit, or delete a record. It never talks to the database
directly either — it only ever calls Oikos's own REST API over HTTPS, so
there's no DB credential of any kind for it to hold, read-only or otherwise.
It also blanks out anything sensitive before handing a response back to
Claude — IBANs, account/card numbers, passwords, API keys/secrets/refresh
tokens, emails, phone numbers, whatever endpoint they came from — and blocks
the broker-integration settings endpoints (`/api/bank/*`, where those API
keys/secrets live) outright.

This file is fully standalone (only the `mcp` and `requests` packages, no
other Oikos module required), so the machine running Claude Desktop does
**not** need a full Oikos checkout — copy just `mcp_server.py` to it. It talks
to Oikos purely over HTTPS, the same way a browser does, so it doesn't need
to run on the same host as Oikos itself either.

**Important:** `mcp_server.py` always runs on whatever machine is running
Claude Desktop/Code, not wherever Oikos itself is deployed — MCP's stdio
transport spawns it as a *local* child process of that app. So `OIKOS_API_URL`
needs to be an address reachable *from that machine* — your Oikos host's LAN
IP, name or Tailscale IP if you're on a separate device (the common case), or `http://127.0.0.1:8080` (the app port
directly, skipping the nginx/TLS layer and its self-signed cert entirely)
only in the less common case where you're running Claude Desktop/Code
directly on the Oikos host itself.

0. In Oikos, create a user for it: **Account** (bottom of the sidebar) →
   **Users and access** → **Add user**, role **Read-only**, with the accounts it
   should see. Not an admin: admins need two-factor sign-in, which a program
   cannot type. Then edit that user and tick **Sees the household's Plan,
   Retirement plans, Budgets and Goals**, or it reads the user's own Plan,
   which a read-only user can never fill.
1. On the machine running Claude Desktop/Code, install the two dependencies:
   ```bash
   pip install "mcp[cli]" requests
   ```
2. Add it to that app's MCP config — `claude_desktop_config.json` for Claude
   Desktop, or `.mcp.json` (or `claude mcp add oikos -- python mcp_server.py`
   if you're inside the repo checkout) for Claude Code:
   ```json
   {
     "mcpServers": {
       "oikos": {
         "command": "python",
         "args": ["<path-to>/mcp_server.py"],
         "env": {
           "OIKOS_API_URL": "https://<your-host-or-tailscale-ip>:8443",
           "OIKOS_MCP_USERNAME": "<the Read-only user's name>",
           "OIKOS_MCP_PASSWORD": "<its password>"
         }
       }
     }
   }
   ```
   Set `OIKOS_API_URL`: without it the script tries `https://localhost:8443`,
   which only works on the Oikos host itself. Without the username/password vars, `mcp_server.py` falls back to the
   `ADMIN_*` account in a checkout's `.env`, which two-factor sign-in now
   refuses: set them. Since Step 5's
   TLS certificate is self-signed, certificate verification is off by default
   for this script's own requests — set `OIKOS_VERIFY_SSL=true` in that same
   `env` block once the client machine actually trusts it (having gone through
   Step 5's cert-trust steps there too), or point it at a specific CA/cert
   file path instead of the system trust store.
3. Restart Claude Desktop (or reconnect the MCP server in Claude Code). Ask
   it something like "what's my net worth" to confirm it's working — it calls
   `list_endpoints()` first to see what's available, then `oikos_get(path, params)`
   to fetch it.

## Environment variable reference

All variables live in `.env` (copied from `.env.example`). Required ones are
marked; everything else has a working default or is an optional integration.

| Variable | Required | Purpose |
|---|---|---|
| `DB_USER` | | Postgres role (default `admin`) |
| `DB_PASSWORD` | **Yes** | Postgres password — `docker compose up` refuses to start without it |
| `DB_HOST` | | Postgres host (default `localhost`) |
| `DB_PORT` | | Postgres port (default `5432`) |
| `DB_NAME` | | Database name (default `Oikos`) |
| `DB_TIMEZONE` | | Applied to every DB session so timestamps display in local time (default `Europe/Athens`) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | **Yes**, first run only | Creates the first login account if the `Users` table is empty; harmless to leave set afterward |
| `AI_PROVIDER` | | Which LLM backend powers AI summaries/chat — `ollama` (default) or `anthropic` |
| `OLLAMA_IP` / `OLLAMA_PORT` / `OLLAMA_MODEL` | | Local LLM for AI summaries/chat — used when `AI_PROVIDER=ollama` (default), and always for RAG chat's embedding model regardless of `AI_PROVIDER` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | | Hosted Claude for AI summaries/chat — used when `AI_PROVIDER=anthropic`; get a key at [console.anthropic.com](https://console.anthropic.com) |
| `EODHD_API_KEY` | | Market data provider key — get one at [eodhd.com](https://eodhd.com); optional, price/dividend downloads just won't work without it |
| `FRED_API_KEY` | | Free key from [fred.stlouisfed.org](https://fred.stlouisfed.org/docs/api/api_key.html); optional — only for Market Data → Rates series that use the FRED provider (e.g. JPY/GBP rates). The built-in €STR, ECB, SOFR and Fed series need no key |
| `GOCARDLESS_SECRET_ID` / `GOCARDLESS_SECRET_KEY` | | Pre-fills Importers → GoCardless (PSD2 open banking); optional, can be entered manually per session instead |
| `SALTEDGE_APP_ID` / `SALTEDGE_SECRET` | | Not used any more: open banking now goes through Importers → Bank → Enable Banking, set up in the app (application ID and private key) |
| `BACKUP_DIR` | | Host path for scheduled DB backups, bind-mounted into the container (default `./database_backups`, auto-created) |
| `LOG_DIR` | | Host path for the log files (`app.log`, `scheduler.log`) shown in Tools → Logs, bind-mounted at `/app/logs` in both the app and scheduler containers (default `./logs`, auto-created) |
| `OIKOS_DEMO` / `OIKOS_DEMO_USER` | | Public demo only (`docker/demo/`): `1` turns on the one-click read-only sign-in and turns password sign-in off; the demo user (default `demo`) must be a read-only user. Never set it on your own Oikos |
| `IMAGE_NAME` | | Image tag `docker compose pull`/`up` uses (default `atsob/oikos:latest`); override if you're pulling your own pre-built image instead of building locally |

## Updating

```bash
git pull
docker compose up -d --build
```

Startup migrations (schema changes since your last update) run automatically
and are idempotent — safe on every restart. They never touch the starter
seed data or your own entries once the database already exists.

## Backups

The scheduler container runs a `pg_dump` backup daily at 06:00 (server time),
keeping 30 days of history, written to `BACKUP_DIR`. You can also trigger a
manual backup, list/download/delete existing ones, or restore from a file —
all from **Tools → Backup & Restore** in the app itself; no need to shell into
a container for routine backup management.

## Optional: a standby server

The daily backups protect your data, but if the server itself fails, getting
Oikos back means installing it again somewhere and restoring the newest dump.
A **standby** is a second server prepared in advance, so that taking over is a
matter of minutes. There are two ways to keep it supplied; nothing in Oikos
needs either, so skip this if one server is enough.

| | Option 1 — from the daily dumps | Option 2 — live replication |
|---|---|---|
| How the standby gets the data | a copy of the primary's `pg_dump` backups, restored on it | Postgres streams every change to it as it happens |
| What a failover can lose | everything since the last dump (up to a day, unless you take a fresh dump first) | at most the last few seconds |
| Requirements | any server that runs Oikos; another CPU architecture (an ARM board for an x86 primary) is fine | the same Postgres major version **and** CPU architecture on both |
| Setting it up | copy the backup folder across on a schedule | a replication role and slot, and seeding the standby once |
| Monitoring in Oikos | — (check that the copied backups are recent) | Tools → Database → Replication, and alerts |
| Failing over | restore the newest dump on the standby, start Oikos there | promote the standby, start Oikos there |
| Failing back | a dump from the standby, restored on the primary | the old primary becomes a standby of the new one, then the roles are switched |

Both need, on the standby, the same Oikos installation as the primary (steps
1–3 above, or the Docker image) with **copies of the primary's `.env`, `ssl/`
and two-factor key folder** (`SECRETS_DIR`, `./secrets` by default). Without
that key the two-factor secrets in the database cannot be read, and every user
has to have two-factor reset. Copy the folder again whenever it changes (it
holds only the key, which is created once). **Keep Oikos stopped on the
standby** (`oikos` and `oikos_scheduler`) except during a failover: two
running copies would each fetch prices, run jobs and take backups.

Either way, keep the daily dumps: replication copies a mistake (a wrong
`DELETE`) to the standby at once, and only a dump from before it can undo it.

The commands below use the Compose file's containerized Postgres
(`--profile full`; container `oikos_postgres`, `psql -U admin`). For a
host-native Postgres run the same SQL with `sudo -u postgres psql` and
`pg_restore`/`pg_dump` directly; edit `postgresql.conf` / `pg_hba.conf` in its
config folder.

### Option 1 — a standby from the daily dumps

The scheduler writes a dump every day at 06:00 to `BACKUP_DIR`
(`finance_backup_YYYYMMDD_HHMMSS.dump`, Postgres's custom format) and keeps 30
days of them.

#### Setting it up

1. Install Oikos on the standby as above, with the copies of `.env`, `ssl/`
   and the key folder, and Postgres running (it may start empty). Stop Oikos:
   `docker stop oikos oikos_scheduler`.
2. Copy the primary's backup folder to the standby every day after 06:00, for
   example with a cron job on the standby (an SSH key for the primary set up
   once; adjust the paths):
   ```
   30 6 * * *  rsync -a primary:/opt/oikos/database_backups/ /opt/oikos/database_backups/
   ```
   Copying it to a NAS or to another site as well protects the dumps against
   losing the primary's disk.
3. Optionally restore the newest dump on the standby each night too (the
   command-line restore under *Failing over*, in the same cron job), so its
   database is ready and a failover only has to start Oikos. Otherwise the
   restore happens at failover time; it takes well under a minute for a
   typical database.
4. Test it once: fail over as below, look around, and stop Oikos on the
   standby again.

#### Failing over

1. **Get the newest data.** If the primary still runs (a planned move, or a
   failing disk), take a fresh dump there first, so nothing is lost: **Tools →
   Database → Backup & Restore → Create Backup** (a name such as
   `failover` helps to find it), then stop Oikos on the primary
   (`docker stop oikos oikos_scheduler`) and copy the new file from its
   `BACKUP_DIR` to the standby's. If the primary is gone, use the newest dump
   already copied; whatever was entered after it is lost.
2. **Start only the app** on the standby, not the scheduler:
   `docker compose up -d oikos` (and `oikos_https` if you use it).
3. **Sign in.** If the standby's database still holds an earlier restore,
   sign in as usual. If it is empty (a new standby), Oikos creates its tables
   and a first admin from `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env`, and
   asks that admin to set up two-factor sign-in — a temporary account, replaced
   by the restore.
4. **Restore:** **Tools → Database → Backup & Restore → Restore**, pick the
   dump from the list, confirm. It replaces the whole database, and takes
   seconds to a minute. Then sign in again with your usual account (and its
   usual two-factor code, which works because the key folder was copied).
   Pick the file from the list rather than uploading it: a dump with price
   history can run to hundreds of MB, and uploads stop at 500 MB.
5. **Start the scheduler** (`docker compose up -d`) and point your bookmarks or
   local DNS name at the standby.

From the command line instead (Oikos stopped on the standby; works on an
empty database and over an earlier restore alike):

```bash
docker cp ./database_backups/<newest>.dump oikos_postgres:/tmp/oikos.dump
docker exec oikos_postgres pg_restore -U admin -d Oikos --clean --if-exists --no-owner /tmp/oikos.dump
docker exec oikos_postgres rm /tmp/oikos.dump
docker compose up -d
```

and a fresh dump on the primary, in place of Create Backup:

```bash
docker exec oikos_postgres pg_dump -U admin -d Oikos -F c -f /tmp/oikos.dump
docker cp oikos_postgres:/tmp/oikos.dump ./database_backups/finance_backup_failover.dump
```

#### Failing back

Everything entered during the failover is only on the standby, so it goes
back the same way it came:

1. When the primary is back, keep Oikos **stopped** on it: its database is
   out of date, and its scheduler would add to it.
2. At a quiet time, on the standby: **Create Backup**, then stop Oikos there
   (`docker stop oikos oikos_scheduler`). Copy the new dump to the primary's
   `BACKUP_DIR`.
3. On the primary: start only the app, sign in, **Restore** that dump, sign in
   again, start the scheduler, and point bookmarks or DNS back — steps 2–5 of
   *Failing over*, on the primary.
4. Leave Oikos stopped on the standby; the nightly copy of the backups (and
   restore, if you set it up) carries on from the primary's next dump.

If the primary was rebuilt from scratch, install Oikos on it as above (with
the `.env`, `ssl/` and key folder from the standby) before step 3: its empty
database is handled as in *Failing over*, step 3.

### Option 2 — live replication (Postgres streaming replication)

Postgres copies every change to the second server as it happens: its Postgres
runs as a read-only **standby** that follows this one (the **primary**) within
seconds. Oikos shows the replication under **Tools → Database → Replication**
and raises an alert when it stops (see [Checking it](#checking-it) below).

**Requirements**

- The same Postgres **major version** on both (16 with 16, 18 with 18), with pgvector on
  both — the same `pgvector/pgvector:pgNN` image is simplest.
- The same **CPU architecture** (x86-64 with x86-64, or ARM with ARM):
  streaming replication copies the database files as they are, and they differ
  between the two. Between an x86 and an ARM server use Option 1 instead.
- The standby can reach the primary's port 5432 (a LAN, a VPN or a site-to-site
  tunnel; never open 5432 to the internet).

#### 1. Prepare the primary

Create a role for the standby to log in with, and a **replication slot**, which
makes the primary keep the changes a standby has not received yet (so a
standby that is off for a while catches up by itself when it is back):

```bash
docker exec -it oikos_postgres psql -U admin -d postgres -c \
  "CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD 'pick-a-real-password';"
docker exec -it oikos_postgres psql -U admin -d postgres -c \
  "SELECT pg_create_physical_replication_slot('standby1');"
```

Cap how much the slot may keep, so a standby that is gone for good cannot fill
the primary's disk (the default is no limit). Past the cap, the standby can no
longer catch up and has to be seeded again (step 2):

```bash
docker exec -it oikos_postgres psql -U admin -d postgres -c \
  "ALTER SYSTEM SET max_slot_wal_keep_size = '10GB';"
```

`wal_level = replica` and `max_wal_senders = 10` are already Postgres's
defaults; check with `SHOW wal_level;`.

Allow the standby's address to connect for replication: add a line to
`pg_hba.conf` in the data folder (`docker exec oikos_postgres psql -U admin -d
postgres -Atc "SHOW hba_file;"` prints where it is). Allow **both** servers'
addresses (here the primary is 192.168.1.40 and the standby 192.168.1.50):
`pg_hba.conf` lives in the data folder, so the standby gets a copy of it when it
is seeded, and after a failover the roles swap — with both lines in place
either one can follow the other without editing it again.

```
host  replication  replicator  192.168.1.40/32  scram-sha-256
host  replication  replicator  192.168.1.50/32  scram-sha-256
```

Then reload: `docker exec oikos_postgres psql -U admin -d postgres -c "SELECT pg_reload_conf();"`
(`max_slot_wal_keep_size` and `pg_hba.conf` both apply on reload).

#### 2. Seed the standby

On the second server, start from an **empty** data folder and copy the
primary's database into it with `pg_basebackup`, using the same image so the
versions match. `-R` writes the connection settings and a `standby.signal`
file, so Postgres starts as a standby; `-S` uses the slot from step 1:

```bash
docker run --rm -it -v oikos_standby_data:/var/lib/postgresql/data pgvector/pgvector:pg16 \
  pg_basebackup -h <primary-ip> -U replicator -D /var/lib/postgresql/data \
  -R -S standby1 -X stream -P
```

(That is the Compose file's `pgvector/pgvector:pg16`. The pg18 images keep their
data in `/var/lib/postgresql/18/docker` instead: mount the volume at
`/var/lib/postgresql` and give that path to `-D`.)

Then run Postgres on that volume as usual — the same image, the same
`network_mode`/port, and the data volume mounted at the same path. It comes up
read-only and follows the primary. Don't start Oikos itself on the standby
while the primary runs: its startup migrations need a writable database.

#### Checking it

In the app: **Tools → Database → Replication** lists each connected standby
(its address, state, how far behind it is), and each slot with what the
primary keeps for it and the room left under `max_slot_wal_keep_size`. With
replication set up, an alert is raised in the **System** group on the
Dashboard and the Alerts page — and on Telegram if that group is ticked under
Tools → App Settings — when a standby has been disconnected for 30 minutes or
more, is over an hour behind, or is close to the cap or past it. A standby
restarting for an update catches up within minutes and raises nothing.

The page needs Oikos's database user to see other sessions' replication
details. The `admin` role created by this guide is the database owner, not a
superuser, so give it the read-only monitoring role once:

```bash
docker exec -it oikos_postgres psql -U admin -d postgres -c "GRANT pg_monitor TO admin;"
```

(run that as a superuser, e.g. `sudo -u postgres psql` on a host-native
install; the containerized Postgres's `admin` already is one).

From a shell, on the primary:

```sql
SELECT client_addr, state, replay_lag FROM pg_stat_replication;   -- the standby's IP, streaming
SELECT slot_name, active, wal_status FROM pg_replication_slots;   -- standby1, t, reserved
```

and on the standby: `SELECT pg_is_in_recovery();` → `t`, and
`SELECT status, sender_host FROM pg_stat_wal_receiver;` → `streaming`.

#### Failing over

If the standby can't be promoted — it stopped following long ago, or its
slot was lost — restore the newest dump on it instead, as in Option 1.

If the primary is lost for good, **promote** the standby — it stops
following and becomes an ordinary, writable database within seconds:

```bash
docker exec -it <standby-postgres-container> psql -U admin -d postgres -c "SELECT pg_promote();"
```

Then start Oikos with `DB_HOST` pointing at it (on the standby server itself
that is just the default `127.0.0.1`), together with a copy of the old
server's `.env`, `ssl/` and two-factor key folder (`SECRETS_DIR`, `./secrets` by
default) — without that key, two-factor sign-in has to be reset for every user.
Point your bookmarks or local DNS name at the standby server.

To **test** a failover without losing anything, stop Oikos on the primary
first (both `oikos` and `oikos_scheduler`), so nothing is written there after
the promotion; then fail back as below.

#### Failing back

Promotion is one-way. From the moment the standby is promoted, the two
databases go separate ways: everything entered during the failover is only on
the promoted server, and the old primary's database is out of date. It
**cannot simply resume** — never start Oikos on it again as it is, or you have
two diverging copies. Going back takes three moves: the old primary becomes a
standby of the promoted server, the roles are switched in a quiet moment, and
the promoted server becomes a standby again.

Below, **A** is the original primary and **B** the standby that was promoted
and now runs Oikos.

1. **Keep A's old database out of use.** When A is back, its Postgres may
   start with the old data. Stop it, and keep Oikos stopped on A:
   ```bash
   docker stop oikos oikos_scheduler oikos_postgres      # on A
   ```

2. **Give A a slot on B.** Replication slots are not copied by
   `pg_basebackup`, so B has none yet (the `replicator` role and the
   `pg_hba.conf` lines came with B's copy of the data):
   ```bash
   docker exec -it <B-postgres> psql -U admin -d postgres -c \
     "SELECT pg_create_physical_replication_slot('standby_a');"
   ```

3. **Seed A from B.** Move A's old data folder aside (don't delete it until
   the end), then copy B's database into an empty one, as in
   [step 2](#2-seed-the-standby) but from B and with A's slot:
   ```bash
   docker run --rm -it -v oikos_postgres_data:/var/lib/postgresql/data pgvector/pgvector:pg16 \
     pg_basebackup -h <B-ip> -U replicator -D /var/lib/postgresql/data \
     -R -S standby_a -X stream -P
   ```
   Start A's Postgres (`docker start oikos_postgres`, **not** Oikos). It now
   follows B: Tools → Database → Replication on B shows A streaming.

4. **Switch back**, at a quiet time. Stop Oikos on B (`oikos` and
   `oikos_scheduler`) so nothing more is written, and check that A has
   everything — the two numbers must be equal:
   ```sql
   SELECT pg_current_wal_lsn();        -- on B
   SELECT pg_last_wal_replay_lsn();    -- on A
   ```
   Then promote A and start Oikos there:
   ```bash
   docker exec -it oikos_postgres psql -U admin -d postgres -c "SELECT pg_promote();"   # on A
   docker compose up -d                                                                  # on A
   ```
   Point your bookmarks or local DNS name back at A. Backups the scheduler
   wrote on B during the failover stay in B's `BACKUP_DIR`; copy any you want
   to keep.

5. **Make B a standby again.** On A, create the slot for B again (A's copy of
   the database came from B, without slots):
   ```bash
   docker exec -it oikos_postgres psql -U admin -d postgres -c \
     "SELECT pg_create_physical_replication_slot('standby1');"
   ```
   Then stop B's Postgres, move its data folder aside (B's `standby_a` slot
   goes with it), and seed it from A exactly as
   in [step 2](#2-seed-the-standby) (`-h <A-ip> -S standby1`). Start it; on A,
   Tools → Database → Replication shows B streaming and no alert remains.

6. Once both have run cleanly for a day, delete the data folders you moved
   aside.

If A was rebuilt from scratch instead, it has no old data to move aside:
install Docker and the same Postgres image on it (no database or role to
create — everything comes with B's copy), then continue from step 2 above.

## Optional: a public demo

`docker/demo/` runs a separate Oikos with a made-up household, for showing Oikos to people who have not installed it. Visitors
press **Try the demo** on the login page and look around as a read-only user. Nothing can be changed, and Tools, Importers, the
AI Assistant, password sign-in, password changes and two-factor settings are all off. The data is rebuilt every night with
today's dates.

The demo is kept apart from your own Oikos:

- **Its own database and network.** The app and its database sit on an internal Docker network with no route to the internet,
  your LAN or your own Oikos. Only a small nginx proxy (`demo-edge`) can be reached, and it forwards to the demo app alone.
- **No keys.** No bank, broker, Telegram or AI keys are given to it.
- **Public prices only.** Each night `reset.sh` copies the closing prices of the demo's four securities (VWCE.DE, EUNL.DE,
  AAPL, MSFT) and the USD/EUR rate from your database. Nothing else crosses over.

To run it:

1. Copy `docker/demo/` to its own folder on the server, for example `/opt/stacks/oikos-demo`.
2. Run `./reset.sh` there, with your Postgres container's name if it is not `postgres-db-1`. The first run makes `.env` with a
   random database password, starts the stack and fills it.
3. Run `reset.sh` every night, for example from a systemd timer or cron at 04:30.
4. Look at it on the server itself at `http://127.0.0.1:18090`.
5. To publish it, create a Cloudflare tunnel (Docker) and give it a public hostname with the service `http://demo-edge:80`. Save
   its token next to the stack as `tunnel.env`, one line `TUNNEL_TOKEN=…`, mode 600, then run `./reset.sh` again. With that file
   present, the stack also starts `cloudflared`, on the `edge` network only, so it reaches the proxy and never the app or the
   database.

## Troubleshooting

- **`docker compose up` fails immediately with a bind-mount error for `ssl/cert.pem`**
  — you skipped [step 3](#3-generate-a-tls-certificate); those three files
  don't get created automatically.
- **`ModuleNotFoundError: No module named 'bcrypt'` running outside Docker**
  (e.g. `uvicorn api.main:app --reload` directly) — `pip install -r requirements.txt`
  in whatever environment you're running it from; the Docker image already
  has this, this only bites local/dev runs.
- **Browser shows a certificate warning at `https://<host>:8443`** — you
  haven't trusted the CA yet, or trusted it on a different device than the
  one you're browsing from now. Re-download `http://<host>:8444/ca.crt` on
  the device showing the warning and follow the per-OS steps above.
- **`docker compose pull` fails with "pull access denied"** — `IMAGE_NAME`
  points at an image that doesn't exist on any registry you have access to.
  Either build locally (`docker compose up -d --build`, no separate pull
  step needed) or set `IMAGE_NAME` to an image you've actually pushed
  somewhere reachable.
- **First login fails even though `ADMIN_USERNAME`/`ADMIN_PASSWORD` are set**
  — that bootstrap only ever fires once, when the `Users` table is empty. If
  you're re-running against a database that already has a `Users` table
  (e.g. testing against a DB from a previous install), those variables are
  ignored; log in with whatever account already exists there instead, or
  point at a genuinely empty database.
- **AI summaries/chat error out or time out** — Ollama isn't reachable, or
  the model in `OLLAMA_MODEL` hasn't been pulled yet. `curl http://localhost:11434/api/tags`
  should list it; if it's empty, run the `ollama pull`/`docker exec ... ollama pull`
  command from step 1b/1-alt. Everything else in the app works fine without
  Ollama running at all.
- **Ran `docker compose up` without `--profile full`, but meant to use the
  containerized Postgres/Ollama** — the `postgres`/`ollama` services simply
  won't start (no error), and `oikos` will fail to connect to a Postgres
  that isn't there. Re-run with `--profile full`; every subsequent command
  against this install (`down`, `logs`, `pull`, ...) needs that flag too.
- **Two Postgres instances arguing over port 5432** — you have one installed
  on the host *and* ran `--profile full`, which also tries to bind the
  containerized one to `localhost:5432`. Pick one path (step 1 or step
  1-alt), not both.

## Uninstalling / data locations

```bash
docker compose down
# or, if you used the containerized Postgres/Ollama:
docker compose --profile full down          # keeps postgres_data/ollama_data
docker compose --profile full down -v       # also deletes them (irreversible)
```

This stops and removes the containers. If Postgres/Ollama are host-native,
neither is touched — only `./ssl/`/`./database_backups` (bind-mounted from
the host) survive alongside them. If you used the `full` profile instead,
your data lives in the `postgres_data`/`ollama_data` named volumes, which
`docker compose down` (without `-v`) leaves in place across restarts.

To fully remove an install: drop the Postgres database yourself (or
`docker compose --profile full down -v` if it was containerized), and delete
the repo checkout (which takes `ssl/` and `database_backups/` with it, unless
you pointed `BACKUP_DIR` outside the checkout).
