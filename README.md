# Oikos by A²360C – self hosted personal finance

*A development of [ALL ABOUT 360 CONSULTING](https://github.com/atsob).*

A self-hosted personal finance app for one household: bank and cash accounts,
credit cards, loans, pensions, property and multi-currency investments (stocks,
ETFs, funds, bonds, crypto, options, CFDs) in one place, with bank imports and
reconciliation, cash-flow forecasting, budgeting, portfolio analysis, tax
reporting and an AI assistant that answers questions about your own data.
FastAPI + React/TypeScript, backed by PostgreSQL.

Your data stays in your own database: no subscription, no third-party
aggregator holding your bank login. Every account and security keeps its own
currency, and reports convert through historical FX rates into the reporting
currency you choose.

[![Oikos in 60 seconds: watch the tour on YouTube](docs/marketing/youtube/oikos-tour-thumbnail.png)](https://youtu.be/S_TY7MmHlQo)

▶ **[Watch the 60-second tour](https://youtu.be/S_TY7MmHlQo)** · [all Oikos videos](https://www.youtube.com/playlist?list=PLNlarPuzczqc)

**[Try the live demo](https://demo.allabout360c.com)**: one click, no sign-up. It shows a made-up household, rebuilt
every night, and is read-only. Product page: **[allabout360c.com/oikos](https://allabout360c.com/oikos/)**.

For the full walkthrough (PostgreSQL setup, the TLS certificate step, every
`.env` variable, backups, troubleshooting), see [INSTALL.md](./INSTALL.md).
This page is the fast path.

## Features

**Everyday money**
- **Dashboard** you can arrange: net worth, cash, investments, pension and
  savings, and assets, with daily, monthly and year-to-date changes; insights,
  alerts, upcoming bills, unusual transactions, pending drafts and the net
  worth trend.
- **Cash Register**: a ledger per account with splits, transfers (also across
  currencies), scheduled and future-dated entries, cleared/reconciled status,
  and the bank's own balance shown next to Oikos's. Credit cards show
  available credit and credit used.
- **Labels** across categories, accounts and years (a trip, a renovation), and
  **receipts** attached to transactions.
- **Home inventory** for insurance: value, warranty end and receipts, linked to
  the purchase.
- **Recurring templates** for rent, subscriptions, salary and loan instalments,
  feeding the forecast and the upcoming bills. An entry already imported or
  typed before its template comes due is linked to the template instead of
  being entered twice.
- **Missing payments**: an alert when a numbered instalment or repayment series
  stops early, or a pending entry never went through.
- **Owed to me**: split a purchase among the people who pay you back. Their
  repayments are found by themselves, and an alert says when one is late.
- **Plan**: a dated to-do list for money moves (rebalancing, tax-year steps),
  with a daily Telegram reminder.

**Importing**
- **Import & Reconcile**: load a CSV or Excel statement, or fetch the
  transactions straight from the bank. Rows are matched against what is
  already in Oikos (a recurring draft included, which is then confirmed),
  near-duplicates are flagged, new ones are imported with payee rules, and
  everything is marked reconciled.
- **Open banking (PSD2)** through [Enable Banking](https://enablebanking.com):
  balances and booked transactions from most European banks.
- **Background checks** of the connected banks and brokers: an alert says when
  there is something to import, update or reconcile. Nothing is imported by itself.
- **Brokers and exchanges**: Interactive Brokers (Flex), Saxo Bank, Revolut
  (Personal, Savings, Trading), Coinbase, Crypto.com, Capital.com, FXPro,
  Alpha Finance (order confirmations, PDF).
- **QIF** import from Quicken and similar apps.

**Investments**
- Holdings, cost basis (FIFO, LIFO, WAC, including short positions), realized
  and unrealized P&L, dividends, corporate actions, bonds with coupons and
  maturities, and margin products (FX spot, CFDs) booked the way the broker
  books them.
- **Performance**: P&L over any period, TWR/MWR, benchmarks against indexes or
  other accounts, best and worst days, dividend tracker, bond schedule.
- **Portfolio X-Ray**: look-through asset allocation against targets, sector
  weighting, Morningstar style box, bond quality, stock overlap between funds,
  expense ratios and currency exposure.
- **Signals and alerts**: price alerts, golden/death cross, trailing stops
  scaled to each security's volatility, 52-week-high drops, bond and dividend
  dates.
- **Private funds** with commitments, capital calls, NAV, DPI/RVPI/TVPI and IRR.

**Reports and planning**
- **Year in Review**: a year at a glance, with an AI-written summary you can
  re-run when late transactions arrive.
- **Credit Cards**: each card's rates, what not paying a statement in full
  would cost (interest from the statement date and from each purchase date),
  every interest charge checked against what it should have been, the
  interest and fees behind each figure, and recommendations, with an alert
  when the paying account cannot cover a statement.
- Net worth history, income and expense by category with drill-down,
  budget vs actual with optional carry-over, spending trends, savings rate.
- **Cash flow forecast** from scheduled entries, recurring templates and
  detected payment patterns, with a what-if for a planned purchase.
- **Tax**: capital gains, dividend and interest income, tax-loss harvesting,
  with tax rules you configure per instrument type. Greek-resident rules are
  seeded, and others can be added.
- **Financial planning**: retirement planner with Monte Carlo projections,
  goals, FIRE calculator, loan amortization, debt payoff plan.
- **Custom reports** and account presets (one person, a company, a trust).

**Market data and news**
- Prices and FX from Yahoo Finance, TradingView, Morningstar, ECB and FRED,
  with scheduled downloads, a data-quality check, watchlists, CAPE ratios and
  market watch panels.
- A news feed filtered to the securities and institutions you hold.

**AI**
- **AI Assistant**: a chat that answers questions such as "Where did my money
  go last month?" or "Which holdings did worst this year?" using ready-made
  queries over your data, and can search the web. It runs on a local model
  through [Ollama](https://ollama.com) or on Anthropic's Claude.
- Weekly and monthly AI summaries on the Dashboard.
- A read-only [MCP](https://modelcontextprotocol.io) server
  (`mcp_server.py`) so Claude Desktop or Claude Code can query your Oikos
  over HTTPS, signed in as a Read-only user of its own.

**Running it**
- Users with roles: Admin, Limited (only the accounts mapped to them) and
  Read-only, enforced by the server. A Read-only user can be set to see the
  household's Plan, Retirement plans, Budgets and Goals (for an MCP login).
- Two-factor sign-in (required for admins) with recovery codes and trusted
  devices.
- Sign-in lockout after repeated failures, HTTPS, and settings and filters
  stored on the server so they follow you across devices.
- Works on a phone and can be added to the home screen.
- Undo for deleted and changed transactions, a change history to look back in,
  and recovering single rows from a backup.
- Backup and restore, database maintenance tools and scheduled jobs from the
  Tools page.
- Optional standby server, kept up to date from the daily dumps or by live
  Postgres streaming replication (with its status under Tools → Database →
  Replication and an alert when it stops); setup, failover and failback in
  [INSTALL.md](./INSTALL.md#optional-a-standby-server).

## Screenshots

*(All figures below are from a seeded demo instance with made-up data, not a
real household's finances.)*

| | |
|---|---|
| ![Dashboard](./docs/screenshots/dashboard.png) | ![Cash Register](./docs/screenshots/cash-register.png) |
| Dashboard: net worth by group, insights, market watch and alerts | Cash Register: one account's ledger with cleared and reconciled status |
| ![Investment holdings](./docs/screenshots/holdings.png) | ![Income & Expense](./docs/screenshots/income-expense.png) |
| Investments: holdings with cost basis and gain/loss in the reporting currency | Income & Expense: income, spending and savings rate by month |
| ![Cash Flow Forecast](./docs/screenshots/cash-flow-forecast.png) | ![Portfolio X-Ray asset allocation](./docs/screenshots/portfolio-xray.png) |
| Cash Flow Forecast: projected income and spending, with low-balance alerts | Portfolio X-Ray: look-through asset allocation against targets |

## Prerequisites

| Where | What you need |
|---|---|
| **Linux**, with the installer | Docker and Docker Compose; the installer brings PostgreSQL |
| **Windows 10 or 11** (64-bit) | [Docker Desktop](https://www.docker.com/products/docker-desktop/); the database is included |
| **A NAS** | its Docker or Compose app; the database is included |

The rest of this section is for setting it up [by hand](#by-hand) on Linux:

- **PostgreSQL** (with the [pgvector](https://github.com/pgvector/pgvector)
  extension installed and available) — reachable from wherever the app
  containers run. Install it on the host yourself (see
  [INSTALL.md § PostgreSQL setup](./INSTALL.md#1-postgresql-setup)), or skip
  that and run `docker compose --profile full up -d --build` instead to let
  Compose containerize it for you.
- **Docker** + **Docker Compose**.
- A Linux host — `docker-compose.yml` uses `network_mode: host` throughout, so
  Postgres (and optionally [Ollama](https://ollama.com), if you use the
  Ollama-backed AI features — see [INSTALL.md §
  1b](./INSTALL.md#1b-ollama-setup-optional)) are assumed reachable at
  `localhost`. On Windows, use the [Windows installer](#windows) instead.
  Docker Desktop on a Mac doesn't support host networking the same way; see
  the comment at the top of `docker-compose.yml` for the bridge-network
  alternative.

## Quick start

### Linux

On a Linux machine with Docker, one command installs everything: Postgres, Oikos, its scheduler and the HTTPS proxy.

```bash
curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh
```

It asks for a time zone, your first admin username and password, and whether to run a local AI model too. Then it
makes the HTTPS certificate, starts Oikos and prints the address to open. It installs into `/opt/oikos` (as root) or
`~/oikos`, and `bash install.sh --upgrade` updates it later. `bash install.sh --help` lists the options, including
`--yes` for an install without questions. Read the script before running it if you like: it's short, and changes
nothing outside its own folder.

### Windows

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) on 64-bit Windows 10 or 11 and start it. Then paste this
line into PowerShell (not as administrator):

```powershell
irm https://raw.githubusercontent.com/atsob/Oikos/main/install-windows.ps1 -OutFile "$env:TEMP\install-oikos.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\install-oikos.ps1"
```

It asks for your time zone, whether other devices at home may open Oikos, whether to update it automatically, and your first admin
username and password. Then it starts Oikos and opens it at `https://localhost:8443`. To update by hand, paste the same line again.
Prices, alerts and backups run only while the PC is on and you are signed in to Windows. One install is enough for
[everyone who uses the PC](docs/install-windows.md#several-people-on-one-pc), and it can also
[start with Windows](docs/install-windows.md#start-with-windows-for-everyone-on-the-pc). Settings, updates, backups and removal:
[docs/install-windows.md](docs/install-windows.md).

*The Windows install is new and not yet widely tested: if something doesn't work, please open an
[issue](https://github.com/atsob/Oikos/issues).*

### NAS

On **Unraid**, install **Oikos** from the **Apps** tab. On OpenMediaVault, Portainer, Synology and QNAP, paste a ready compose file.
HTTPS and the database are built in: see [docs/install-nas.md](docs/install-nas.md).

### By hand

If you'd rather set it up yourself, or already run Postgres:

```bash
git clone https://github.com/atsob/Oikos.git
cd Oikos
cp .env.example .env
# edit .env: at minimum set DB_PASSWORD (to your Postgres password) and
# ADMIN_USERNAME/ADMIN_PASSWORD (your first login — see below)
docker compose up -d --build
```

`docker-compose.yml` also expects a TLS certificate at `./ssl/{cert,key,rootCA}.pem`
that isn't generated automatically — see [INSTALL.md § Generate a TLS
certificate](./INSTALL.md#3-generate-a-tls-certificate) for the one-time
`openssl` commands before your first `up`.

The schema is created automatically on first startup — no manual `psql` step.
Point `docker compose up` at any empty Postgres database and it self-initializes,
seeded with generic starter data (currencies, well-known US stocks/ETFs, major
international institutions, a standard expense/income category list, common
payees, and Greek-resident tax rules) so Static Data isn't empty on day one.

Open `https://<host>:8443` and log in with the `ADMIN_USERNAME`/`ADMIN_PASSWORD`
from `.env` (only used once, to create that first account — safe to leave set
afterward). The self-signed cert's CA is downloadable from
`http://<host>:8444/ca.crt` if you want your browser/OS to trust it directly.
Add more accounts, or change your password, from the sidebar's **Account** panel
once logged in.

See `.env.example` for every other optional integration (market data, open
banking imports, local LLM) — all are optional and the app runs fine without
them; unset ones just show up empty or need entering manually in the relevant
import tab.

## Updating

- **Linux installer:** `bash install.sh --upgrade`
- **Windows:** paste the install line again, or let it [update by itself](docs/install-windows.md#update)
- **NAS:** see [docs/install-nas.md](docs/install-nas.md)
- **Set up by hand:**

```bash
git pull
docker compose up -d --build
```

Startup migrations (schema changes since your last update) run automatically
and are idempotent — safe to run on every restart.

## What's new

See [CHANGELOG.md](./CHANGELOG.md), also browsable in-app under **Release Notes**.

## Support

Oikos is free and open source. If it's useful to you, consider
[sponsoring its development on GitHub](https://github.com/sponsors/atsob) —
every bit helps keep it maintained.

## License

Copyright © 2026 All About 360 Consulting.

GNU AGPLv3 — see [LICENSE](./LICENSE). In short: you're free to self-host,
modify, and share Oikos under those terms, but if you run a modified version
as a network service for others, the AGPL requires you to make that
modified source available to those users too.

Want to use Oikos somewhere the AGPL's terms don't fit — embedding it in a
closed-source product, or offering it as a hosted service without the
source-disclosure obligation — a separate commercial license is available;
[open an issue](https://github.com/atsob/Oikos/issues) or contact the
maintainer directly.
