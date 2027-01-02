# Oikos launch content (drafts)

Tone: warm and personal, a maker telling people about something built for their own household.
Two audiences, written separately: **self-hosters** (Docker at home, privacy, no subscription) and
**investors with many accounts** (brokers, crypto, pensions, several currencies, outgrown spreadsheets).

Placeholders in `[brackets]` are yours to fill: your name, your own story in your words, quotes.
Nothing here invents users, numbers or testimonials.

Links used throughout:
- Demo: https://demo.allabout360c.com
- Code: https://github.com/atsob/Oikos
- Install: `curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh`

Videos (in `docs/marketing/video/`, made from the demo's made-up household; narrated by a synthetic voice (Piper,
local) over a generated music bed, with captions so they also work muted):
- `oikos-tour.mp4`: 66 s tour, for the README, posts and Docker Hub
- `oikos-clip-xray.mp4`, `oikos-clip-forecast.mp4`, `oikos-clip-retirement.mp4`, `oikos-clip-performance.mp4`: 12–18 s clips
- YouTube titles, descriptions, chapters, subtitles and thumbnails: `youtube.md` and `youtube/`
- `oikos-install.mp4`: 33 s, the real one-command install from GitHub on a clean machine, then the first sign-in

---

## 1. Reddit, r/selfhosted (self-hosters)

History: the August 2026 r/selfhosted post was removed by a moderator, who pointed to **rule 6: new projects go in the
current "New Project Megathread"**, not in a post of their own (the r/eupersonalfinance post was removed too). So:
1. **Use the megathread.** Search r/selfhosted for "New Project Megathread -", sorted by new, and add the comment below
   to the current one. Read rule 6 in the sidebar on the day for anything it asks of a megathread entry (format,
   AI disclosure, how often), and whether a project can later get a post of its own.
2. Keep the account active: it had 1 karma. Genuine comments elsewhere in r/selfhosted help any later post.
3. Stay around for the first hours to answer replies.

### 1a. New Project Megathread comment (use this first)

**Oikos — self-hosted personal finance with real multi-currency investment tracking** (AGPL-3.0, Docker)

I couldn't find a self-hosted finance app that tracks a real multi-currency portfolio, so I built one for my household.
Bank and cash accounts, cards, loans, pensions and investments (stocks, ETFs, bonds, crypto) in one ledger; every
account keeps its own currency, and reports convert through historical FX rates.

- Imports: CSV/Excel, QIF, open banking via Enable Banking (most EU banks), Interactive Brokers, Saxo, Revolut,
  Coinbase and more, with reconciliation and duplicate checks
- Investments: FIFO/LIFO/average cost, dividends, TWR/MWR, ETF look-through; cash-flow forecast, budgets,
  retirement planner (Monte Carlo), tax reports; optional local AI via Ollama
- One-command install on Linux + Docker (own Postgres, HTTPS, backups), amd64/arm64, no telemetry, user roles + 2FA

Demo (made-up household, no sign-up): https://demo.allabout360c.com · 60-s tour: https://youtu.be/S_TY7MmHlQo ·
Code: https://github.com/atsob/Oikos

[AI note, if rule 6 asks for one — check the wording: AI coding assistants wrote part of the code; design, finance
logic and testing are mine.] Feedback welcome, especially which banks or brokers you'd want imported.

### 1b. A post of its own (only if rule 6 allows it later)

**Title** (pick one)
1. Oikos: self-hosted personal finance that tracks a multi-currency portfolio properly (AGPL, Docker, one-command install)
2. I couldn't find a self-hosted finance app that handles investments in several currencies, so I built one
3. Oikos — bank accounts, cards and multi-currency investments on your own server, with a live demo

**Flair:** the one for new projects / releases, whatever the sidebar says.

**Attach:** `docs/marketing/video/oikos-tour.mp4` (66 s, made-up data) or the screenshots in `docs/screenshots/`.

**Post**

Hi r/selfhosted. I built Oikos because I couldn't find a self-hosted finance tool that tracks a real multi-currency
investment portfolio. Firefly III and Actual Budget are both great for cash accounts, but I also needed holdings in
several currencies with cost basis, dividends and tax treatment, and reports through historical FX rates. Quicken
doesn't really do multi-currency either. [One line of your own: e.g. what you ran before, how long you've used Oikos
at home.]

**What it does**
- Bank and cash accounts, credit cards, loans, pensions, property and investments (stocks, ETFs, bonds, crypto) in
  one place; every account keeps its own currency, and reports convert through historical FX rates
- Imports: CSV/Excel statements, QIF, open banking via Enable Banking (most European banks), and brokers — Interactive
  Brokers, Saxo, Revolut, Coinbase and more — with reconciliation and duplicate checks
- Investments: FIFO/LIFO/average cost, realised and unrealised P&L, dividends, TWR/MWR, benchmarks, ETF look-through
  (sectors, countries, style box)
- Cash-flow forecast, budgets, a retirement planner with Monte Carlo, tax reports, a credit-card cost check
- Optional AI assistant on a local model through Ollama (or Claude, if you'd rather)

**The self-hosting part**
- One command on a Linux box with Docker: it asks a few questions, makes its own HTTPS certificate and starts
  Postgres, the app and a scheduler (backups, price updates). `bash install.sh --upgrade` updates it later
- Your data stays in your own Postgres. No telemetry, no account with me
- Users with roles (admin, limited, read-only), two-factor sign-in, nightly backups
- amd64 and arm64 images (`atsob/oikos` on Docker Hub)
- One household per install; Linux-first, since the compose file uses host networking

**Try it before installing**
- Live demo with a made-up household, read-only, no sign-up: https://demo.allabout360c.com
- 60-second video tour: https://youtu.be/S_TY7MmHlQo
- Code, install guide and release notes: https://github.com/atsob/Oikos (AGPL-3.0)

**On AI:** [Check this matches how you'd describe it.] I used AI coding assistants for part of the code. The
design, the finance logic and the testing are mine, and every change goes through the same release checks
(type-check, build, secret scans on the image) before it ships.

I'd love to hear what's missing for your setup, which banks or brokers you'd want imported, and what breaks.

**Answers worth having ready**
- *Why not Firefly III / Actual / Ghostfolio?* Firefly and Actual are cash-first; Ghostfolio is portfolio-first.
  Oikos does both in one ledger, in several currencies, with the tax side.
- *Does my bank login go to a third party?* Only if you turn on open banking, which goes through Enable Banking
  (a licensed PSD2 provider) with your own application keys. CSV/QIF/broker-file imports never leave your server.
- *Can I run it without host networking / on Unraid / on a NAS?* [Your answer.]
- *Why AGPL?* So improvements to hosted copies come back; a commercial licence exists for other uses.

---

## 2. Reddit, r/eupersonalfinance (investors with many accounts)

Check the subreddit's self-promotion rules first. Many finance subreddits allow it only in a weekly thread, or
not at all. r/personalfinance doesn't allow it.

**Title**
I got tired of tracking ETFs, pensions and two currencies in a spreadsheet, so I built a free tool for it

**Post**

[One or two lines in your own words: your situation, e.g. accounts in several countries or currencies.]

What I wanted and couldn't find in one place:
- The real picture across a bank, a broker, a pension and a card, in my own currency but with each account
  kept in its own
- Gains done properly: cost basis, dividends, currency effects split from market effects
- "Will it last?": a retirement projection that shows a range rather than one hopeful number
- What's coming in the next months: bills, salary, card payments

That became Oikos, a free and open-source app you run on your own computer or home server. Nothing goes to a
company's cloud, and there's no subscription.

There's a demo with a made-up household if you want a look: https://demo.allabout360c.com
(It's read-only; the Retirement planner is under Reports → Financial Planning.)

Setting it up needs Docker, on a Linux machine, a NAS or a Windows PC. If that's new to you, tell me, it helps me decide how to
make it easier.

---

## 3. Hacker News, Show HN

**Title** (80 characters max)
Show HN: Oikos – Self-hosted personal finance for one household

**Text**

Hi HN. Oikos is the personal finance app I wrote for my own household and have now open-sourced (AGPL-3.0).
It's FastAPI + React/TypeScript on PostgreSQL, deployed with Docker Compose.

Demo (made-up household, read-only, one click): https://demo.allabout360c.com
Code: https://github.com/atsob/Oikos

It covers bank and card accounts, investments in several currencies, imports (CSV/QIF, PSD2 open banking via
Enable Banking, several brokers), a cash-flow forecast and a Monte Carlo retirement planner. Some
details HN might find interesting:

- Multi-currency is per account, with historical FX for every report, and P&L split into market and FX parts
- Cost basis in FIFO, LIFO and weighted average, including short positions and margin products booked the
  way the broker books them
- The AI assistant answers questions with ready-made queries over your own data rather than free-form SQL,
  and can run on a local model via Ollama. There's also a read-only MCP server
- The install script is about 200 lines of bash: it checks ports, writes `.env` with a random DB password,
  makes a local CA and certificate for the machine's names and addresses, and removes the admin password from
  `.env` once the account exists
- The demo runs as a separate, isolated stack: its app and database have no route out, and it's rebuilt
  every night

It's deliberately single-tenant: one install per household, not a SaaS. Feedback on the install, the
import formats you'd need, and anything confusing in the UI is very welcome.

[A sentence on why you built it, in your words.]

---

## 4. LinkedIn (both audiences, as a maker)

**Post**

For [N] years, our household finances lived in a spreadsheet that only I understood. 📊

[Your accounts, e.g. bank accounts, a card, a brokerage account in two currencies, pensions.] Every app I tried either wanted my
bank password on someone else's server or a monthly fee, and none of them handled the investments properly.

So I built my own. It's called Oikos (Greek for "household"), and today it's open source.

It brings everything into one place, in your own currency, without your data ever leaving your own server:
↳ accounts, cards, loans, pensions and investments
↳ imports from banks (open banking) and brokers
↳ a cash-flow forecast and a retirement planner that shows the range of outcomes, not one number
↳ an optional AI assistant that can run entirely on your own machine

You can try it in one click with a made-up household: https://demo.allabout360c.com
And if you run a home server, it installs with one command: https://github.com/atsob/Oikos

[One line on what building it taught you, or what you'd like to hear from people.]

#OpenSource #PersonalFinance #SelfHosted #Privacy #FinTech

Attach `oikos-tour.mp4` (LinkedIn starts it muted; the captions carry it until someone turns the sound on).

---

## 5. Landing page copy

**Meta title:** Oikos – Self-hosted personal finance for your household
**Meta description (≤160):** Accounts, investments, pensions and forecasts in one place, on your own server.
Free and open source. Try the demo in one click. (151 characters)
**Primary keyword:** self-hosted personal finance · related: open source budgeting app, portfolio tracker
multi-currency, personal finance app without bank login sharing

### Hero
**Headline:** Your household's money, on your own server
**Subheadline:** Oikos brings your accounts, investments and pensions into one place, in your own
currency, with forecasts you can trust. Free, open source, and your data never leaves home.

**Primary CTA:** Try the demo → https://demo.allabout360c.com
**Secondary CTA:** Install it → GitHub
(Hero visual: `oikos-tour.mp4`, muted, looping.)

### Why I built it
[Two or three sentences in your own voice: the spreadsheet years, the apps that wanted your bank login,
building it for your own family first.]

### Value propositions
**Everything in one place.** Bank accounts, cards, loans, pensions, property and investments, each in its own
currency, converted with historical rates into the one you report in.

**Investments done properly.** Cost basis, realized and unrealized gains, dividends, currency effects, and
performance against benchmarks, from brokers and exchanges you already use.

**See what's coming.** A cash-flow forecast from your bills and income, budgets, and a retirement planner that
runs a thousand simulated markets to show how likely your plan is to last.

**Private by design.** It runs on your own computer or home server. No subscription, no aggregator holding your
bank login, no data sent to anyone. Open source, so you can check.

### Two kinds of people use it (section with two columns)
**If you self-host:** one command on Linux or Windows with Docker, Postgres included, its own HTTPS certificate, nightly
backups, roles and two-factor sign-in. [link: install guide]
**If you have accounts everywhere:** brokers, crypto, pensions and banks in several currencies, finally in one
view, with the tax and performance reports a spreadsheet can't give you. [link: demo]

### Social proof (placeholder)
[GitHub stars badge] · [Docker Hub pulls badge] · [One quote from an early user, with their permission]

### FAQ
- **Is it really free?** Yes. Oikos is open source under the AGPL-3.0 licence. [If you plan paid support or a
  hosted option, say so here.]
- **Where is my data?** In a PostgreSQL database on your own machine. Oikos doesn't send it anywhere.
- **Do I need to be technical?** A little. You need Docker on a Linux machine or a NAS, or Docker Desktop on a Windows PC; the installer does the rest.
  [Future: a hosted option?]
- **Which banks and brokers work?** CSV/Excel and QIF from anywhere, open banking for most European banks via
  Enable Banking, and direct imports from Interactive Brokers, Saxo, Revolut, Coinbase, Crypto.com,
  Capital.com and FXPro.
- **Does the AI see my data?** Only if you turn it on. It can run fully on your own machine through Ollama, or
  use Claude with your own API key.
- **Can my partner use it too?** Yes: add users as admin, limited to certain accounts, or read-only.

### Final CTA
**Try it with a made-up household. No sign-up.** → https://demo.allabout360c.com

---

## 6. Press release

**FOR IMMEDIATE RELEASE**

**All About 360 Consulting releases Oikos, an open-source personal finance app that keeps household data at
home**

*Self-hosted app brings bank accounts, investments and pensions together, with a one-command install and a
public demo*

[CITY], [Country], [Date], All About 360 Consulting today released Oikos, a free and open-source personal finance
application that households run on their own computer or home server. Oikos brings bank and card accounts,
loans, pensions, property and multi-currency investments into one place, and offers cash-flow forecasting,
budgeting, tax reports and a Monte Carlo retirement planner, without sending financial data to a third-party
cloud or requiring a subscription.

Oikos imports statements in CSV, Excel and QIF, connects to most European banks through open banking (PSD2) via
Enable Banking, and imports from brokers and exchanges including Interactive Brokers, Saxo Bank, Revolut and
Coinbase. Each account keeps its own currency, and reports convert through historical exchange rates. An
optional AI assistant answers questions about the household's own data and can run entirely on the user's
machine.

"[Quote from you: why you built it, in your own words, e.g. the problem with apps that hold your bank login.]"
said [Your name], [title], All About 360 Consulting.

Oikos installs with a single command on a Linux machine or a Windows PC with Docker, which sets up the database, an HTTPS
certificate and the application. A public demo with a made-up household is available at
https://demo.allabout360c.com, and the source code is at https://github.com/atsob/Oikos under the AGPL-3.0
licence.

"[Optional second quote: what's next, e.g. who you hope will use it or contribute.]"

**About All About 360 Consulting**
[Two or three sentences about the company: what it does, where it is based, website allabout360c.com.]

**Media contact**
[Name] · [email] · [phone]

###

Notes: send it to open-source and self-hosting outlets (e.g. newsletters such as selfh.st's weekly and It's FOSS)
rather than general finance press. Keep the claims to what the software does today.
