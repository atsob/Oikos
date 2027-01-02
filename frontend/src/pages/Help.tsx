import React, { useState, useMemo, useEffect, useRef } from 'react'
import { PageHeader } from '@/components/ui'
import { Search } from 'lucide-react'

// Flattens a React node tree down to its plain text — used both to build the
// Search box's index and to derive a stable anchor id for each heading, so a
// search result can jump straight to the paragraph it matched instead of just
// the top of a whole page.
function textOf(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (React.isValidElement(node)) return textOf((node.props as { children?: React.ReactNode }).children)
  return ''
}
function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
}

// ── Shared prose primitives (no typography plugin — keep it minimal and consistent
// with the rest of the app's Tailwind styling) ────────────────────────────────
function H2({ children }: { children: React.ReactNode }) {
  return <h2 id={slugify(textOf(children))} className="text-lg font-semibold text-slate-800 mt-8 mb-2 first:mt-0">{children}</h2>
}
function H3({ children }: { children: React.ReactNode }) {
  return <h3 id={slugify(textOf(children))} className="text-sm font-semibold text-slate-700 mt-5 mb-1.5">{children}</h3>
}
function P({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-slate-600 leading-relaxed mb-2">{children}</p>
}
function Ul({ children }: { children: React.ReactNode }) {
  return <ul className="list-disc pl-5 text-sm text-slate-600 leading-relaxed space-y-1 mb-3">{children}</ul>
}
function Ol({ children }: { children: React.ReactNode }) {
  return <ol className="list-decimal pl-5 text-sm text-slate-600 leading-relaxed space-y-2 mb-3">{children}</ol>
}
function Note({ children }: { children: React.ReactNode }) {
  return <div className="bg-blue-50 border border-blue-200 text-blue-800 text-sm rounded-lg px-3 py-2 mb-3">💡 {children}</div>
}

// ── Section content ─────────────────────────────────────────────────────────────
const SECTIONS: { id: string; label: string; body: React.ReactNode }[] = [
  {
    id: 'overview',
    label: 'Overview',
    body: (
      <>
        <H2>What is Oikos?</H2>
        <P>
          Oikos is a personal finance manager that tracks cash accounts, credit cards, loans, real assets
          (property, vehicles), investments (stocks, ETFs, bonds, crypto, options), and pensions in one place,
          converts everything to a common reporting currency, and gives you reports on net worth, income and
          expenses, investment performance, and tax.
        </P>
        <P>It's built as a React frontend talking to a FastAPI backend backed by PostgreSQL.</P>

        <H2>Why Oikos?</H2>
        <P>
          Oikos (Ancient Greek: οἶκος, plural: οἶκοι) is the ancient Greek word for three intertwined concepts: 
          a house, the family living inside it, and the family's property or estate. In ancient Greece, 
          the oikos was the fundamental, self-sufficient unit of society and the economy.
        </P>          

        <P>
          Most personal finance tools force a choice: a budgeting app (YNAB, Mint/Credit Karma, EveryDollar,
          Monarch) with little to no investment analytics, or an investment tracker (Personal Capital/Empower,
          Portfolio Performance, Kubera) with little to no cash-flow budgeting — and almost none handle
          multi-currency accounts, non-US tax rules, or manually-tracked assets (crypto wallets, private
          holdings, real estate) well. Oikos covers all of it in one self-hosted place:
        </P>
        <Ul>
          <li>
            <b>You own the data.</b> Everything lives in your own PostgreSQL database, not a vendor's servers —
            no subscription, no "we're shutting down" (Mint's fate in 2024), and no handing your actual bank
            login to a third-party aggregator the way Plaid-based apps require.
          </li>
          <li>
            <b>Multi-currency is a first-class citizen, not an afterthought.</b> Every account and security
            tracks its own native currency; reports convert through actual historical FX rates to whichever
            reporting currency you choose. Most US-built apps barely tolerate a second currency.
          </li>
          <li>
            <b>Investment depth most budgeting apps don't have</b>, in the same app as everyday expense
            tracking: FIFO/LIFO/WAC cost basis (correctly handling short positions and partial-sell episodes),
            realized/unrealized P&amp;L, dividend tracking, corporate actions, TWR/MWR, benchmarking, Monte
            Carlo projections, and risk metrics (Sharpe, VaR, correlation) — the kind of analysis usually
            reserved for a dedicated portfolio tool.
          </li>
          <li>
            <b>Tax rules you configure</b>, not a US-only black box — capital-gains categories, rates, and
            holding-period rules are defined per instrument type in Static Data, built around specifics
            mainstream commercial apps don't support, but general enough to adapt to other jurisdictions.
          </li>
          <li>
            <b>Tracks everything a bank-aggregator can't see</b> — real estate, vehicles, pensions, and
            manually-entered or exchange-imported crypto holdings sit alongside bank/brokerage accounts in the
            same net-worth model.
          </li>
          <li>
            An <b>AI Assistant</b> that answers questions about <i>your actual data</i>, not a generic chatbot
            bolted onto marketing copy — see the AI Assistant section.
          </li>
          <li>
            <b>No product roadmap to wait on.</b> It's your own FastAPI + React + PostgreSQL stack, so a bug or
            a missing report is something you can fix, not a feature request in a vendor's backlog.
          </li>
        </Ul>
        <Note>
          The trade-off is real: you're responsible for hosting, backups, and updates yourself, there's no
          official support line, and a bank-aggregator app will always have a slicker "connect your bank in 10
          seconds" onboarding than manual/CSV/API imports. Oikos is for people who want full control and depth
          and are willing to run their own server for it.
        </Note>

        <H2>Core concepts</H2>
        <H3>Accounts</H3>
        <P>
          Every balance you track lives in an <b>Account</b> — a checking account, a credit card, a brokerage,
          a pension plan, a property, even a "Cash" wallet per currency. Each account has a type (Checking,
          Savings, Credit Card, Brokerage, Pension, Real Estate, …), a currency, and can be marked active or
          inactive (closed) without deleting its history.
        </P>
        <H3>Transactions &amp; Splits</H3>
        <P>
          A <b>Transaction</b> is a dated entry against an account (e.g. a grocery purchase, a salary deposit,
          a transfer between accounts). Each transaction has one or more <b>Splits</b> — the category/amount
          breakdown — so a single supermarket receipt can be split across "Groceries" and "Household" in one
          transaction.
        </P>
        <H3>Categories</H3>
        <P>
          Categories classify splits as Income, Expense, Transfer, Trading, Investment, Dividend, Interest, Tax,
          or Fee. This drives the Income &amp; Expense report and the AI monthly/weekly summaries.
        </P>
        <H3>Securities &amp; Investments</H3>
        <P>
          A <b>Security</b> is a tradable instrument (stock, ETF, bond, crypto, …) with its own price history.
          An <b>Investment</b> row records an action against a security in a brokerage-type account — Buy,
          Sell, Dividend, Reinvest, Split, ShrIn/ShrOut (transfers), and more. Holdings, cost basis, and P&amp;L
          are derived from this history, not entered directly.
        </P>

        <Note>
          This instance carries <b>AllAbout360C</b>'s branding — its logo in the sidebar and as the browser
          favicon/app icon, and its colors throughout. Questions or need support? Reach out at{' '}
          <a href="mailto:info@allabout360c.com" className="underline hover:no-underline">info@allabout360c.com</a>
          {' '}or <a href="https://allabout360c.com" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">allabout360c.com</a>.
        </Note>

        <H3>Learn more about Oikos</H3>
        <Ul>
          <li>Product page: <a href="https://allabout360c.com/oikos/" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">allabout360c.com/oikos</a></li>
          <li>Video tour, 60 seconds: <a href="https://youtu.be/S_TY7MmHlQo" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">watch on YouTube</a></li>
          <li>All Oikos videos (install and feature clips): <a href="https://www.youtube.com/playlist?list=PLNlarPuzczqc" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">YouTube playlist</a></li>
          <li>Live demo with a made-up household: <a href="https://demo.allabout360c.com" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">demo.allabout360c.com</a></li>
          <li>Source code, install guide and release notes: <a href="https://github.com/atsob/Oikos" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">GitHub</a></li>
        </Ul>
      </>
    ),
  },
  {
    id: 'dashboard',
    label: 'Dashboard',
    body: (
      <>
        <H2>Dashboard</H2>
        <P>The landing page — a snapshot of where things stand right now. Top right, <b>Prices updated … ago</b> shows when the scheduler last finished its market-data refresh (grey, amber after 30 minutes, red after 3 hours; hover for the time and whether the run reported problems) — a quick check that prices are current. The same indicator appears wherever market prices are used: the header of <b>Investments</b>, <b>Market Data</b>, every <b>Security</b> and <b>Currency</b> page (on a security it is that security's own last download), and the top bar of the valued Reports (Net Worth, Inv. Positions, Inv. Performance, Securities Analysis, Planning, Custom).</P>
        <H3>Customize the Dashboard</H3>
        <P>
          The <b>Customize</b> button (top right) opens a panel listing every block of the Dashboard — key figures, Insights, Market valuation,
          Market Watch, Local Market Watch, Alerts, Uncategorized transactions, Pending drafts, Net Worth breakdown and trend, Options, Accounts,
          Plan, Upcoming bills, Unusual transactions and the two AI summaries. <b>Tick</b> the ones to show, <b>drag</b> a row (or use its ▲ ▼ arrows,
          which also work on a touch screen) to put it where you want, and choose <b>Full</b> or <b>Half</b> width for each; the Dashboard changes as you go
          and the choice is saved with your preferences, so it follows you across devices. <b>Reset</b> brings back the default. Two <i>Half</i> blocks that
          follow one another share a row (by default Upcoming bills and Unusual transactions, and the two AI summaries); a Half block with no Half neighbour
          takes the whole row, and below 1024 px wide every block stacks at full width. A block that has nothing to show (no alerts, no uncategorized
          transactions) takes no room, and its neighbour then widens to fill the row. Hiding a block only hides it — for example, hiding Options keeps
          the account selection you made.
        </P>
        <H3>KPI cards</H3>
        <P>
          Net Worth, Cash, Investments, Pension &amp; Savings, and Assets, each with a "vs prev month" and
          "YTD" change, plus the "daily" change (against yesterday's value) on the same line as "vs prev month". Net Worth is the sum of the other four. Savings accounts
          are grouped into <b>Pension &amp; Savings</b>, not Cash — same as the Net Worth Breakdown and Trend
          charts below. The "vs prev month", "daily" and "YTD" figures compare with the history of the same accounts; an account that is switched off but now holds nothing (a closed brokerage, matured time deposits) still counts in that history, so money that moved between accounts does not show up as growth.
        </P>
        <Note>
          <b>Net Worth</b> opens Reports → Net Worth. <b>Cash</b>, <b>Investments</b>, <b>Pension &amp; Savings</b> and
          <b>Assets</b> each open a page with the same card for every account that makes the number up — its value, the
          change vs the previous month and today on one line, and YTD below, so the accounts add up to the card. It counts
          the accounts the Dashboard counts (see Options below, including a closed account that held something earlier in
          the year); the accounts are grouped by account type, each type with its own subtotal; an account in a foreign currency also shows its balance in that currency under the EUR value; accounts that are empty and did not move are hidden behind a tick-box, and the Investments page has a
          <b>Performance (P&amp;L)</b> button to the report the card used to open. Click an account to open its transactions —
          Cash Register for cash, savings and asset accounts, Investments → Transactions for brokerage, margin and pension
          accounts — with a <b>Back</b> button to return, same as any other account link (see below).
        </Note>
        <Note>
          The <b>Options &amp; Account Selection</b> panel lets you include/exclude specific accounts and
          toggle "Show Disabled" for closed accounts — both the current totals and the historical baseline used
          for the deltas respect this same selection, so what you see stays internally consistent. Changes only
          take effect once you click <b>Apply</b> — check or uncheck as many accounts as you like first, since
          applying immediately on every click would refetch and reflow the panel mid-selection.
        </Note>
        <Note>
          <b>Cash shortfall ahead</b> is the Cash Flow Forecast's account alert on the Dashboard: an account the
          forecast projects will fall below zero (a credit card: beyond its limit) within the next 30 days,
          with the date, how low it gets, when it recovers and the transfer suggested to cover it (from the
          account earning the least interest). It is the same projection Reports → Cash Flow shows, kept for two
          minutes; an account that is already below the line is covered by <b>Negative Balance</b> instead.
        </Note>
        <Note>
          Any account name shown on the Dashboard — the expanded <b>Accounts</b> panel, <b>Upcoming Bills</b>,
          the <b>Pension</b> KPI card, and a <b>Negative Balance</b>/<b>Credit Limit Nearly Reached</b> financial
          insight (an account marked <b>Exclude from balance alerts</b> in Static Data → Accounts never produces
          either) or a <b>Cash shortfall ahead</b> insight — links into that account's own Cash Register or Investments entry, scoped
          to just it, the same as everywhere else in the app (see Reports for the full explanation). A{' '}
          <b>Back</b> button appears there to bring you straight back to the Dashboard.
        </Note>
        <H3>Insights &amp; Alerts</H3>
        <P>
          Auto-generated observations (unusual spending, upcoming bills, low balances, etc.) and any alert
          rules you've triggered, both collapsible. <b>Bond maturity/coupon, security dividend payment, golden/death
          cross, trailing stop, and Loan payment alerts appear automatically</b> for everything you currently hold
          — no setup needed, unlike price/allocation alerts — bond/dividend/loan once the event is within the lead
          time set under Tools → System → App Settings (7, 3, and 7 days by default).
        </P>
        <Note>
          <b>Dividend Payment alerts say how sure they are.</b> Each held security gets one alert, for its next dividend, from the
          best source there is: <i>confirmed by Interactive Brokers</i> (the dividend accruals in the IB Flex statement Oikos fetched
          last: after the ex-date, with IB's pay date and rate — the Flex query needs its <i>Open Dividend Accruals</i> section);{' '}
          <i>announced</i> (a dividend in the security's Dividends tab with a pay date — entered there, or recorded as a corporate
          action from the company's announcement); an <b>Ex-Dividend</b> alert when only the next ex-date is known (Yahoo's, or a
          Dividends-tab row without a pay date: "payment date not announced yet"); and <i>expected</i>, projected from the last
          ex-date and the payment frequency, only for a security whose ex-dates of the last three years kept to that rhythm — a
          company that pays at irregular times gets no projection. Yahoo's pay date is used only when it falls 1–90 days after the
          ex-date: it is often stale, or just the ex-date again. Amounts other than IB's and an announced dividend's are
          estimates from the yearly dividend rate. Yahoo's dividend history (the Dividends tab, updated every Sunday) lists a
          dividend only once its ex-date has passed, never with a pay date, and its older amounts may be adjusted for later
          capital changes — so it is no confirmation of an upcoming payment.
        </Note>
        <Note>
          The <b>Market Valuation</b> tile (between Insights and Securities Alerts) shows the current U.S. Shiller
          CAPE ratio with a red ▼ / green ▲ and the previous month's reading beside it, its valuation zone, and
          percentile since 1881 — auto-imported monthly, not tied to your own
          holdings. It's context, not a trading signal, and links to Market Data → CAPE Ratios for the full history
          and country-level ratios. Stays hidden until the first import has run.
        </Note>
        <Note>
          The <b>Market Watch</b> tile right below it shows the status of four market-health indicators — hyperscaler
          free cash flow, credit spreads, the 10-year Treasury yield and market breadth — as Healthy / Watch / Warning
          with an improving ▲ / worsening ▼ arrow each, and links to Market Data → Market Watch for the detail.
        </Note>
        <Note>
          A <b>Loan Payment</b> alert shows once a Loan account's Next Payment Due date (set on the account's edit
          modal) is within its lead time. For a Fixed-rate loan that also has Opening Date and Original Length
          set, it estimates the principal/interest split using the exact same math as Reports → Financial
          Planning → Loan Amortization; otherwise it's just the due-date reminder on its own. It isn't clickable
          through to anything (a Loan account has no detail page of its own) — head to Loan Amortization and pick
          the account to see the full schedule or record the payment.
        </Note>
        <Note>
          A <b>Golden Cross</b> (50-day MA crossing above the 200-day — bullish) shows for any actively-priced
          security, held or not, since it's a buy signal worth seeing either way; a <b>Death Cross</b> (bearish) or
          a <b>Trailing Stop</b> trip only shows for a position you actually hold. Both carry your own unrealized
          P&amp;L on that position (e.g. "You're up 4.8% (€120.00) vs cost") — a Trailing Stop trip that's still
          net profitable shows as a milder warning rather than the usual red error, since giving back some gains
          is a very different situation from a real loss. Tools → System → App Settings → Trailing Stop sets how
          far below the trailing 1-year high counts as a trip: by default each security gets its own distance, scaled to its
          volatility — 2 × its 1-year volatility × √(3/12), about two standard deviations of a three-month move, kept between
          15% and 50% — so a broad ETF trips at 15% while silver, crypto or a volatile stock is given up to 50%; or one fixed %
          for all. The alert, the badges and the Trailing Stop column say since when the price has been below the stop, so an
          old trip is told apart from a new one.
        </Note>
        <Note>
          A <b>Financial Health Change</b> alert fires when a stock's Altman <b>Z-Score</b> risk zone
          (Safe/Grey/Distress — see Securities Analysis below) moves to a different zone from where it last stood.
          Checked on the same 30-minute cadence as Signal Change (Z-Score depends on today's market cap as well as
          the monthly-refreshed statements, so a zone can move between fundamentals downloads), and one-off
          acknowledged like Signal Change — it reappears only on the next actual zone move, not just because time
          passes. Moving into a worse zone (e.g. Safe → Grey) shows as a warning or error depending on severity;
          moving into a better one shows as informational good news. Stocks only, and only once financial
          statements are cached — see the Fundamentals note under Securities Analysis below.
        </Note>
        <Note>
          Triggered alerts are shown in <b>groups</b>, each with its own header, count, collapse state and{' '}
          <b>Dismiss</b> / <b>Dismiss all N</b> button that leaves the other groups alone, by default in this order: <b>Price Alerts</b>,{' '}
          <b>Upcoming Events</b> (bond maturities/coupons, dividend and loan payments, instalments and repayments that did not arrive, see Recurring → Missing), <b>Imports</b> (a bank account or broker with transactions to import, update or reconcile, see Importers → Background Checks), <b>Action</b> (a held security's Action verdict moving between Reduce / Sell, Hold and Add), <b>Signals</b> (Signal Change, Golden/Death Cross, Trailing Stop,
          Financial Health Change), <b>Support / Resistance</b>, <b>Portfolio</b> (allocation drift), <b>Corporate Actions &amp; Data</b> (stock splits, split
          mismatches, credit rating news and reminders, what the checks in Tools → Database find) and <b>System</b> (a scheduled task that failed, database replication to a standby that stopped or fell behind). To put them in your own order, use the arrows in
          Tools → System → App Settings → <b>Dashboard Alerts</b>, then save; the Alerts page and Telegram follow it. Within a group the most
          serious alerts come first. Every alert has a <b>Dismiss</b> button, and what it does depends on the kind:
          Signal Change, Stock Split and Financial Health Change are acknowledged until the next real change; a Cross or
          Trailing Stop is silenced while its condition stays true; everything else — price alerts included — is
          silenced for that event only (that threshold, that level, that payment date) and comes back if the event
          happens afresh, e.g. a price that recovers and then falls below your threshold again. An alert tied to a
          security opens its Security Detail when clicked, a currency alert its Currency Detail. Dismissing clears the
          row(s) instantly, without waiting for the server (they reappear only if it refuses); the panel re-syncs in the
          background on its normal 5-minute refresh.
        </Note>
        <Note>
          <b>Support / Resistance alerts</b> cover your <b>holdings</b>, your <b>Watchlist</b> (Market Data → Watchlist —
          add a security there to be told about it without holding it) and the <b>currencies you are exposed to</b>{' '}
          (non-EUR cash or securities), each tagged Holding / Watchlist / Currency. They use the same levels the price
          charts draw, over a fixed 1-year window of daily closes, and only meaningful ones (two or more touches, or the
          1-year high/low). Four events: <b>support broken</b> / <b>resistance broken</b> — two consecutive closes beyond a
          level within the last 10 trading days, still beyond it (the levels are those from before the break, so the alert then says what the level has become — a broken support is resistance now — and names the next level that has held, which can be further away than the nearest, weaker line on the price chart). The two closes are not necessarily the latest two: the alert gives the date the break was confirmed, and if the price is already walking back — falling for days, or more than 1% off its high since the break, after a resistance break; the reverse after a support break — it adds a ⚠️ "already fading / recovering" note — and <b>near support</b> / <b>near resistance</b> — the
          last close within about a quarter of the reversal size (at least 0.75%) of the nearest level. When the price has just crossed that level and the break is not yet confirmed, the alert is <b>testing support</b> (it fell through a support — today's drop takes it just under the level, which is still the support it was, not a resistance) or <b>testing resistance</b> (it rose through one), with the day's move. A level just broken gets the broken alert only, not a second <b>near</b> alert for the same level. For a holding the
          alert carries your unrealized P&amp;L (when the security is held in several accounts, up or down vs cost for each account — an account whose shares have no cost basis says so instead of showing a percentage): a broken support while at a loss is red, near resistance while 30% or more
          up suggests taking profit or rebalancing. A Watchlist security gets entry wording (near support — a possible
          entry; a breakout above resistance), a currency the euro value of your exposure. Holdings and currency
          exposures below Tools → App Settings → Support / Resistance Alerts → minimum (€500 by default) are left out.
          Under Tools → App Settings → <b>Dashboard Alerts</b> you choose which groups the Dashboard shows (all by default) and their order; a group you untick is only hidden there — it is still raised, so Telegram is unaffected, and the <b>Alerts</b> page (sidebar, or <i>All alerts →</i> on the panel) still lists every group, a tab each, marking the ones hidden on the Dashboard. Dismissing works the same there.
          New alerts of any group can also go to <b>Telegram</b> — see <i>Telegram alerts</i> below.
        </Note>
        <Note>
          <b>Telegram alerts — setup and what is sent.</b> Oikos can message your phone through a Telegram bot of your own.
          <b>Set-up (once):</b> (1) in Telegram talk to <b>@BotFather</b>, send <code>/newbot</code> and copy the token it gives you;
          (2) send any message to your new bot, then open <code>https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates</code> in a browser and copy the
          number in <code>"chat":{'{'}"id": …{'}'}</code>; (3) put them in <code>.env</code> as <code>TELEGRAM_BOT_TOKEN</code> and
          <code> TELEGRAM_CHAT_ID</code> (the token is a secret, so it lives only there — never in the database or on screen);
          (4) restart the app and scheduler containers; (5) press <b>Send test message</b> in Tools → App Settings → Telegram Alerts, which
          also tells you whether the bot is configured. Leave both values empty to switch Telegram off. <b>What is sent:</b> (a) when{' '}
          <b>Market Watch</b> or <b>Local Market Watch</b> turns red, with the indicators in Warning and your playbook, and when it leaves red — never
          the daily readings; the checkbox at the top of Telegram Alerts switches this on or off; (b) new <b>Dashboard alerts</b> of the groups you
          tick under <i>Also send new Dashboard alerts from these groups</i> (all off by default, and they need the checkbox above on) — one message
          per run listing the new alerts (the first 15), each alert sent once, on the Signal Notifications job's 30-minute cadence; an alert that
          clears or is dismissed and later fires again is sent again. The groups in a message follow the order you set under Dashboard Alerts. Which groups the Dashboard <i>shows</i> (Tools → App Settings → Dashboard Alerts)
          is separate: hiding a group there does not stop it going to Telegram. (c) The <b>Plan</b> page's morning reminder — see Plan.
        </Note>
        <Note>
          The <b>uncategorized transactions</b> panel lists non-transfer cash transactions with no category —
          click any row to open it directly in the transaction editor and fix it. New transactions can't be
          saved without a category anymore (see Cash Register), so this is mainly for cleaning up ones that
          predate that rule, or came in through an import.
        </Note>
        <H3>Pending Drafts</H3>
        <P>
          Transactions imported or projected but not yet confirmed — confirm or discard them individually or
          all at once.
        </P>
        <Note>
          <b>Already entered.</b> When a recurring template comes due and its entry is already in Oikos (imported
          from the bank, or typed by hand a few days before), Oikos links that transaction to the template instead of
          making a draft copy. A blue line, <i>Already entered on …, linked</i>, says so here and in Recurring → Pending
          Drafts, with the template's amount when the actual one differs: ✓ to acknowledge it, ↶ when it is not the
          same transaction (it is unlinked, never offered for that template again, and the draft is made). To count as
          the entry, a transaction must be in the same account (for a transfer, between the same two accounts), have the
          same sign, come from no template, be dated from a few days before the due date (up to 10, less for weekly and
          monthly templates) and have the same payee with an amount within 25%, or a shared word with an amount within
          5%. Exactly one must fit. A draft already waiting whose entry looks entered shows <i>Looks already entered</i>,
          with <b>Use it, delete the draft</b>. Card payments and instalment series are left out. In Importers, a
          statement row can match a recurring draft: applying confirms the draft (with the bank's date and amount on
          Update) instead of importing the row again.
        </Note>
        <H3>Net Worth Breakdown &amp; Trend</H3>
        <P>A donut chart of current composition, and a historical line/area chart over 1/3/5 years or all time.</P>
        <Note>
          The <b>Kondratieff wave phases</b> checkbox on the Trend chart shades one commonly-cited framework for
          long secular market "seasons" (Spring/Summer/Autumn/Winter, ~40-60 years each) onto the chart, purely
          as historical/educational context. It's off by default and comes with an on-screen disclaimer — this
          is a contested, non-consensus theory with no rigorous way to predict phase changes, so treat it as a
          talking point, not a signal.
        </Note>
        <H3>Recalculate Balances</H3>
        <P>
          The button in the top-right works account balances out again from Oikos's own records — the transactions
          for Bank &amp; Cash, the Investments history for Investments and Pension, the holdings from their trades.
          Nothing is fetched from a bank or broker: use it when a balance looks out of step after editing. Pick one
          category or <b>Recalculate All</b>. The same button also appears, scoped to just the relevant categories, on
          the Cash Register and Investments pages (and in Tools → Recalculate Account Balances).
        </P>
      </>
    ),
  },
  {
    id: 'register',
    label: 'Cash Register',
    body: (
      <>
        <H2>Cash Register</H2>
        <P>
          The transaction ledger. Filter by account, date range, and search text; add, edit, split, clear, and
          reconcile transactions here. Supports transfers between two accounts (including cross-currency),
          scheduled/future-dated entries, and draft transactions awaiting confirmation. The search looks at the payee, the
          description and the category; a parent category finds its subcategories, and in a split transaction every line counts.
        </P>
        <Ul>
          <li><b>Cleared</b> marks a transaction as bank-confirmed — future/pending entries stay unmarked.</li>
          <li><b>Reconciled</b> is set when a transaction is matched during bank-statement import reconciliation.</li>
          <li>
            Splitting a transaction lets one payment cover several categories — the Category column shows
            "Split" for these (instead of just the first category), and hovering it lists every split's
            category and amount.
          </li>
        </Ul>
        <Note>
          <b>Labels</b> group transactions in a second way, next to their category: a trip, a renovation, a family member. A transaction can have several.
          Set them in its window, where an admin can also create one by typing its name. In a split transaction, the tag button next to a line labels that part only.
          For many at once, tick them and choose <b>Labels…</b>, then <b>Add</b> or <b>Remove</b>. The <b>Labels</b> column shows them (hide it under Columns), and <b>All labels</b> above
          the list keeps only the transactions with one label. A recurring template has labels too, for the whole or per split line: they go on every draft and transaction made from it, and on an
          imported entry that is linked to it. Labels change no balance and no category. Reports → Income &amp; Expense → <b>Labels</b> shows what each adds up to.
        </Note>
        <Note>
          <b>Receipts.</b> <b>Attach a file</b> in a transaction's window keeps a PDF or a picture (JPEG, PNG, WebP or HEIC, up to 10 MB, 20 per transaction) with it; a 📎 in the list marks
          the ones that have any. On a phone you can take the photo there and then. Large photos are made smaller before they are sent. The files are kept in the database, so every backup has them and grows with them.
          Deleting a transaction and undoing it brings its files back; deleting a file by itself cannot be undone.
        </Note>
        <P>
          <b>Recalculate Balances</b> (top-right) works Bank &amp; Cash balances out again from their transactions —
          the account types this page manages. It does not contact the bank; <b>Bank Sync</b> does that.
        </P>
        <P>
          <b>Bank Sync</b> (top-right, admin only; under ⋯ on a phone) brings in the account's transactions from the bank
          (Enable Banking) or from a statement file, and matches them in Import &amp; Reconcile. It opens the importer for the selected account: the one
          whose saved settings use it (Revolut Personal or Savings, or a broker for a broker's cash account), otherwise
          Importers → Bank → Import &amp; Reconcile with the account already chosen. <b>Back to Cash Register</b> at the top of Importers returns to the register.
        </P>
        <Note>
          An <b>amount</b> can be typed as a sum, here, in the splits, on a recurring template and when reviewing a pending draft: <b>-50+29</b>, <b>98.28/6</b> or{' '}
          <b>(120-15)*2</b>. The result shows above the field while you type; <b>Enter</b>, or leaving the field, puts it in. × and ÷ go before + and −, and the result is
          rounded to the cent. The <b>calculator button</b> next to the field does the same with keys to tap, or from the keyboard. It starts from the field's amount and shows
          the whole sum; <b>=</b> puts the result in the field.
        </Note>
        <Note>
          Amounts and balances are always shown in <b>that account's own currency</b> — a USD account shows
          "$", a EUR account shows "€", regardless of your reporting-currency setting elsewhere in the app.
        </Note>
        <Note>
          Selecting a <b>Credit Card</b> or <b>Loan</b> account shows an extra info bar above the transaction
          grid: <b>Balance to Date</b> and <b>Balance incl. Future Transactions</b> always; a Credit Card also
          gets <b>Available Credit</b>, <b>Credit Limit</b>, and a <b>Credit Used</b> progress bar (green under
          70% used, amber under 90%, red above) — shown only once that account has a Credit Limit set on its
          Static Data → Accounts edit form.
        </Note>
        <Note>
          Account names shown throughout <b>Reports</b> are links here (or into Investments, for a Brokerage/
          Pension/Other Investment/Margin account) scoped to just that one account. A <b>Back</b> button appears
          at the top when you arrive this way, returning to the exact report and state you came from.
        </Note>
        <Note>
          <b>Search in your own words.</b> Type a sentence in the search box at the top right, for example <i>restaurants last summer over €50</i> or <i>transfers from my savings since March</i>, and press <b>Enter</b> or
          <b> In your own words</b>. Oikos shows what it understood as filters: dates, amount, money in or out, accounts, and the words, looked for in the payee, description, memo and category. Take one off with its cross.
          For a word like <i>restaurants</i> the AI adds the category it stands for; <b>word only</b> removes that. The AI sees your words and the names of your categories, never a transaction, and without it the search still works.
        </Note>
        <Note>
          <b>Read a document.</b> In a new transaction, choose a bill, receipt or order as a PDF or a saved e-mail (.eml). The AI finds the shop, date, total and number, and <b>Fill in the form</b> puts them in; the PDF is attached
          when you save. Check them first: <b>Total</b> also lists the other amounts in the document. When it can be paid in instalments that add up to the total, as with ENFIA, Oikos says so. If a payment of that amount is already there, for instance from the bank, you can attach the file to it
          instead. In a new Home Inventory item it lists the products: use one, or save several as separate items. A scan or a photo has no text in it, so it can be attached but not read. With the local AI the document stays on your server; with a hosted one, its text is sent there.
        </Note>
        <Note>
          <b>Explain.</b> A transaction's window compares it with the earlier ones of that payee: usual amount, last time, the largest so far, a possible double charge, and how its category stands that month. <b>Why?</b> in Budget &amp; Spending, under
          Progress per Category, shows which payees and payments a category is made of and what grew against last year. <b>Why did it change?</b> in Net Worth takes the report's dates, which you can change there, and splits the change into what you saved, investments, pension (with tax withheld from a payout apart) and property.
          These are looked up in your data, not written by an AI.
        </Note>
        <Note>
          <b>Owed to me.</b> When others pay you back for something you bought, open the purchase and choose <b>Owed to me</b>: one person or several, each with their share.
          Oikos finds their repayments and says what is still owed; see Recurring → Owed to me.
        </Note>
        <Note>
          The <b>search box in the top-right header</b> (separate from the account-scoped search below the
          filters) searches every account at once, in the payee, description, memo, category, labels and the names of attached files. Every word
          has to be found, in any order: <i>nordic sofa</i>. Type an amount, as <i>45.50</i> or <i>45,50</i>, to find that exact payment, in or out. Capitals and Greek accents make no difference. When the
          text is in a memo or a file name, the result shows it. The search within one account works the same way. Clicking a result jumps to that account and transaction
          directly — the date range narrows automatically to make sure the transaction is actually on screen,
          and it's scrolled to and highlighted. Above the results, a summary shows the count and
          income/expense/net total for what matched, grouped by currency (each account's own, not converted) —
          with more than 50 matches, <b>Show</b> lets you choose 50, 100, 200, 300 or All (your choice is kept), and a note
          says how many match in all when the totals only cover the ones shown.
        </Note>
        <Note>
          The <b>Transfer To Account</b> field, when recording a transfer, hides inactive accounts by
          default — check <b>Show inactive</b> next to it to bring them back if you need to transfer to one.
          An inactive account already set as the target (when editing an existing transfer) always stays
          visible regardless of the checkbox.
        </Note>
        <Note>
          <b>Installment series</b>: when creating a new transaction, "Create installment series" generates
          every installment immediately, dated forward at whatever frequency you pick, with the description
          suffixed <code>(1/N)</code>, <code>(2/N)</code>, etc. When editing an <i>existing</i> transaction,
          the same option reads "Convert to installment series" — it turns that transaction into installment
          1/N in place and creates the remaining N-1 as new transactions, for when a plain purchase turns out
          to actually be a payment plan after the fact. The series is split into whole cents the way card issuers
          book it: each installment is the total ÷ N rounded half up, and the last one takes what is left (144.35 in
          6 → 5 × 24.06 and 24.05). A template's installment series is split the same way.
        </Note>
        <Note>
          Editing an existing transaction has a <b>Duplicate</b> button — it copies the account, payee,
          description, category/split breakdown, and amount into a new, unsaved transaction dated today, with
          Draft/Cleared/Reconciled all reset, so a similar entry (another purchase from the same payee, say)
          doesn't need retyping from scratch. The original transaction is untouched; Save creates a new row.
          Investment transactions have it too (in Investments and on a security's page): everything is copied, dated today. Set the quantity and price of the new trade before saving. When the security is in another
          currency, the exchange rate and the total in the account's currency follow the date.
        </Note>
        <Note>
          A <b>Payee</b> name in the register is a link: clicking it opens that payee in <b>Static Data → Payees</b>
          with its edit window open (name, Default Category, Track for news). <b>Save</b> or <b>Cancel</b> brings you
          straight back to the Cash Register; if you look around Static Data first, <b>Back to Cash Register</b> at
          the top of the page does the same. Double-click elsewhere on the row still edits the transaction.
        </Note>
        <Note>
          When choosing a payee or category, typing a name with no match shows an inline <b>"+ Add"</b> option.
          Categories can be nested by typing a path like <code>Vacation : Skiing</code> — this reuses whichever
          part of the path already exists and creates only the missing segment(s), rather than requiring you to
          create each level separately.
        </Note>
        <Note>
          A non-transfer transaction now requires a category before it can be saved — otherwise it would
          silently fall out of every spending report. Transfers and drafts (still pending review) are exempt.
          Marking a transaction as a <b>Transfer</b> auto-fills the Payee with a configurable default (see
          System → App Settings → Transfers) whenever none is chosen yet. And for a single-category
          transaction, leaving the split's Memo blank now reuses the transaction's own Description instead of
          saving an empty memo.
        </Note>
        <Note>
          The <b>Transfer</b> column shows the other account of a transfer with its direction: <b>→ Account</b> when
          money left this account for it (red arrow), <b>← Account</b> when money arrived from it (green arrow). Hover the cell to read it in words.
        </Note>
        <Note>
          On a phone, tap <b>Select</b> above the list, tick the transactions, and the same actions appear at the bottom
          of the screen. On a larger screen, select multiple rows with the checkbox column (the actions take the place of the search box; ✕ unticks all) to batch-apply <b>Mark Cleared</b>, <b>Mark Uncleared</b> (which also
          removes Reconciled; a transfer's other leg keeps its own flags), <b>Payee or Category…</b> (see Static Data), <b>Move to Account…</b> or{' '}
          <b>Delete Selected</b> instead of doing each one individually — including <b>Transfers</b>: deleting
          either leg of a transfer removes both, and moving one leg keeps the other leg's "Transfer" account pointing
          at the right account (only the leg you selected actually moves accounts). A row that's the cash side
          of an investment transaction is skipped when deleting (with a reason shown) rather than removed —
          delete it from Investments → Transactions instead, since removing it here would orphan the investment
          row it belongs to. The checkbox in the column header selects <b>every</b> transaction matching your
          current account/search/date filters — not just the ones currently scrolled into view — since this
          table loads rows in blocks as you scroll rather than all at once.
        </Note>
        <Note>
          <b>Deleted or changed something by mistake?</b> The question before a delete names what goes with it (the other side of a transfer) and each
          account's balance after. Afterwards a line at the bottom offers <b>Undo</b> for 15 seconds: it takes back the whole change, whether you deleted, edited, moved, cleared
          or reconciled. <b>History</b> next to it opens the <b>Change History</b>, where any change of the last 90 days (by default) can still be undone; <b>Back</b> there returns to where you were. For
          anything older, an admin can bring single rows back from a backup. See the <b>Tools</b> section.
        </Note>
      </>
    ),
  },
  {
    id: 'investments',
    label: 'Investments',
    body: (
      <>
        <H2>Investments</H2>
        <P>Manage brokerage/investment-account activity directly, in three views (each with its own search box):</P>
        <Ul>
          <li><b>Holdings</b> — current positions, quantity, cost basis, market value, unrealized P&amp;L.</li>
          <li><b>Transactions</b> — the full Buy/Sell/Dividend/Reinvest/etc. history, editable.</li>
          <li><b>Cash</b> — the cash-side movements linked to investment accounts (deposits, withdrawals, fees).</li>
        </Ul>
        <P>
          <b>Broker Sync</b> (top-right, admin only; under ⋯ on a phone) brings in the account's trades and cash from the
          broker, or from a statement file. It opens the importer that uses the selected account —
          Interactive Brokers, Revolut Trading, Saxo (from its account mapping), Coinbase, Crypto.com, Capital.com, FXPro, Alpha Finance or
          Revolut Savings — or the Brokerage section when none uses it yet. <b>Back to Investments</b> at the top of Importers returns to it.
        </P>
        <Note>
          <b>Margin positions (FX Spot, CFDs).</b> A margin product — XAGEUR on Saxo, a CFD on an ETF — does not move its notional through your cash: opening it costs only the spread or commission, closing it
          moves only the profit or loss, and holding it costs the financing charges. Oikos books the cash side that way, so the broker's cash account matches the broker's own cash figure. For every Buy or Sell in a <b>Margin</b> account whose
          Instrument is FX Spot or a CFD type (both conditions: the same trade in an ordinary brokerage account keeps the full amount in cash), the linked cash transaction is the <b>commission</b> (Buy) or the <b>realised profit or loss</b> against the lots closed, first in, first out (Sell); the notional goes to
          a liability account named <i>… (Margin financing)</i>, made automatically, which holds minus the open cost. The position itself is unchanged — quantity, price, cost and market value — so net worth is the same as
          before: cash + positions + Margin financing = the broker's equity. Being part of the investment account, it counts in <b>Investments</b> everywhere the accounts are split into groups — the Dashboard's Investments card and its account list, the net-worth history, Reports → Net Worth and the AI summaries — not in Assets or Other Liabilities, even though its account type is Liability. It is kept up to date whenever you add, change or delete such a trade or an import runs; the cash legs read "— margin: commission" or "— margin: realised P&amp;L". An <b>Account Preset</b> that holds a Margin account together with its linked cash account gets the Margin financing account added automatically (without it the cash would be counted without its offset), so existing presets need no editing; a Limited user mapped to a Margin account gets it with the account. The Margin financing account can be opened in the <b>Cash Register</b> to read how each amount came about, but it is <b>read-only</b>: its entries, and the cash entries of margin trades (marked 🔒), are kept by Oikos from the trades — their amount, date and description cannot be edited, deleted or moved, and nothing is entered in the financing account by hand; change the trade in Investments instead. Flags (cleared, reconciled) and a cash entry's payee and category can still be set.
          <b>Financing on FX Spot (XAGEUR).</b> Saxo rolls a spot FX position over each day and adds the swap points to its opening price, so the position's cost slowly rises and Saxo's unrealised P&amp;L is a little lower than the one Oikos shows from the trade prices (a few cents a day on a small position). The trade prices in Oikos are the facts; the financing reaches your cash when you close, because the closing trade's booked amount already includes it.
          <b>Saxo margin.</b> Choose a Margin account that is mapped to a Saxo account (Importers → Saxo Bank) and a <i>Saxo margin</i> panel appears above the Investments list with Saxo's own figures, read live from Saxo with the login the importer keeps: margin utilization (with a bar — green below 50%, amber to 80%, red above), margin used, margin available, cash available and account value, with the time they were read and a refresh button. Oikos cannot work these out itself, because the margin Saxo requires depends on each instrument's leverage and Saxo's risk rules. The panel is for admins, stores nothing, and says why when Saxo cannot be reached or the login has expired. The cash it quotes is the cash Saxo has booked; Saxo's platform, and Oikos, also count trades that have not settled yet.
          <b>Booked amount.</b> When the broker states the cash it actually booked for a trade, Oikos uses that amount as the trade's cash entry instead of deriving it: the Saxo import does this for every trade (its "Booked amount"), so commissions, currency conversion and the profit or loss of a CFD close come out as the broker has them and the cash matches the broker's own figure to the cent. Editing a trade by hand (quantity, price, amounts, date or action) drops its booked amount, and its cash entry follows the trade again.
        </Note>
        <P>
          <b>Recalculate Balances</b> (top-right) works Investments, Pension, and Holdings out again from their own
          history — the account types this page manages (not Bank &amp; Cash). Nothing is fetched from the broker.
        </P>
        <Note>
          In Transactions, select multiple rows with the checkbox column to batch-apply <b>Move to Account…</b>{' '}
          (reassigns them to a different investment account), <b>Change Cash Account…</b> (repoints their linked
          cash transaction), or <b>Delete Selected</b> — a quick way to fix or remove a batch of rows entered
          against the wrong account, instead of doing each one individually. Move/Change keep account balances
          correct across the whole selection; moving a Sell/Dividend/etc. row into an account with no matching
          prior holding still applies but flags the resulting negative position in a warning. The Cash tab has
          the same <b>Move to Account…</b>/<b>Delete Selected</b> batch actions — same as Cash Register, see the
          Cash Register section for the details on how transfers are handled. On a phone, tap <b>Select</b> above the Transactions or Cash
          list, tick the rows, and the same actions appear at the bottom of the screen.
        </Note>
        <Note>
          Before a delete, Oikos names the linked cash transaction that goes with the trade and the cash account's balance after. <b>Undo</b>, in the line at the bottom
          after a delete or a change, brings back the trade, its cash transaction and the holding together. Later, use the <b>Change History</b> (see
          the <b>Tools</b> section).
        </Note>
        <P>
          <b>Transfer</b> (also available from a security's own page, under Transactions) moves a
          holding from one account to another: the <b>same security</b> — a pure custody transfer, cost basis
          carried over — or a <b>different security</b>, a conversion/swap. An optional fee can be taken in the
          source security, the destination security, or cash from any account. Tick <b>Transfer all</b> to move
          the entire held quantity instead of typing it in — it stays pinned to the full amount if you switch
          which security you're sending.
        </P>
        <Note>
          A same-security transfer with <b>no fee</b> creates zero P&amp;L <i>overall</i> — nothing is gained or
          lost just by moving a position. But it does change each <b>individual account's own</b> figures: the
          source account's contribution drops to zero, while the destination immediately shows the position's
          full accrued Unrealized P&amp;L — inherited from its history, not newly created, but real for that
          account's own numbers. Day/period P&amp;L (DTD, WTD, etc.) stays flat for both accounts on the transfer
          date itself. A <b>fee taken in the security itself</b> (either side), or converting to a{' '}
          <b>different security</b>, is a genuine disposal at market price and does create a real, new gain or
          loss, exactly like an ordinary sale.
        </Note>
        <Note>
          Holdings shows two cost-basis figures: <b>Simple Avg</b>, a running average cost that blends on every
          buy and resets to zero whenever a position is fully closed out (so units sold long ago never drag down
          today's average), and <b>FIFO Avg</b>, the weighted cost of the specific lots still held assuming
          oldest-purchased-first. They usually match — they only diverge when a position was partially sold and
          later topped up at a different price <i>before</i> fully closing out, since FIFO and a blended average
          then disagree on which cost basis remains. Click a ticker or security name to open its full detail
          page (price history, all transactions, corporate actions).
        </Note>
        <Note>
          Price, Commission and Total (sec) are shown in the <b>security's own currency</b> (see the Curr
          column) — e.g. a USD stock inside a EUR-denominated account still shows its price in USD. W. Tax and
          Total (acc) are in the account's currency instead, since that's what was actually withheld/settled.
        </Note>
        <Note>
          In the New/Edit Transaction form, actions that require an already-outstanding position — Sell,
          Dividend, Reinvest, Split, ShrOut, Exercise, Expire, RtrnCap — narrow the Security picker to only what's
          actually held in the selected account. The exception is <b>short selling</b>: check{' '}
          <b>🔻 Short sell</b> to set Action to Sell and list every security again, since opening a short
          position doesn't require holding it first.
        </Note>
        <Note>
          A new trade starts with the account's usual <b>Cash Account</b>, and saving it adds the cash transaction. An existing entry without a cash
          transaction (an imported one, say) stays without one when you edit it: the form says so, and only choosing a Cash Account yourself adds one.
        </Note>
        <Note>
          The <b>Withholding Tax</b> field shows for Dividend, IntInc, RtrnCap, and <b>CashOut</b> — enter it as a{' '}
          <b>negative</b> number. It nets off whatever amount is settled to a linked <b>Cash Account</b>, so a
          full liquidation (e.g. a pension cash-out) can capture the tax withheld at source the same way a
          dividend can. See Tips &amp; Interface → Workflows for the full worked example, including why{' '}
          <b>Cash Account</b> should stay unset for a Pension/Brokerage/Other Investment/Margin account cashing
          out to an external bank account.
        </Note>
        <P>
          For deeper analysis — performance, risk, tax, dividend income, benchmarking — see the <b>Reports</b>{' '}
          section, which has several dedicated investment reports.
        </P>
      </>
    ),
  },
  {
    id: 'recurring',
    label: 'Recurring',
    body: (
      <>
        <H2>Recurring Transactions</H2>
        <P>
          Templates for entries that repeat on a schedule — rent, subscriptions, salary, loan installments.
          Each template defines the account, amount/splits, and frequency; running a template creates the
          actual transaction (as a draft or confirmed, depending on setup). The Dashboard's "Upcoming Bills"
          list and the Cash Flow Forecast report both project forward from these templates.
        </P>
        <Note>
          <b>Subscriptions</b> (third tab) finds the payments that come back on a steady rhythm — weekly to yearly — from the same payee
          and account in the last two years, whether or not a template exists. A <b>subscription</b> keeps one price for many charges and
          changes it only now and then (a price rise, another plan); a <b>regular bill</b> (marked <i>varies</i>) changes most times. Charges within
          5% of the one before count as the same price, so a subscription billed in another currency stays a subscription. A purchase or tax paid in{' '}
          <b>instalments</b> — its descriptions end in a counter that rises each month, such as "(3/8)" or "- 07/10" — is a regular bill with an
          end: the row shows how many are paid and left and the date of the last one, and once the last is paid it counts as ended. Where Oikos gets it
          wrong, set the <b>Type</b> column yourself; <i>Auto</i> goes back to Oikos's choice. The top shows how many are active, what they cost per month and per year in EUR,
          the quarterly to yearly ones that renew in the next 30 days and the ones whose latest charge went up; the ring splits the monthly cost
          by category. Each row shows the next expected payment (with <i>renews in N days</i> for the yearly ones), the latest amount and what it
          was before a price change. <b>+ Template</b> makes a recurring template from the latest charge, with the rhythm and next date found,
          and opens it to check; a row that already has one shows its frequency. When you move to another plan — monthly to yearly, say — and the latest charge is the new plan's, set the template to the new rhythm and amount: the row then follows the template (marked <i>template</i>) for its amount, next payment and cost per month and year, and tells the price change per year, old plan against new. A template that pays each period in parts — a yearly insurance premium in 12 monthly instalments, set with the template's number of instalments and their frequency — shows the whole premium per year, the instalments under it and the next instalment as the next payment. The eye icon hides something that isn't really recurring.
          A payee not charged for a while past its next date counts as <i>stopped</i>. Transfers, card instalments and investment cash are left out.
        </Note>
        <Note>
          When reviewing a Pending Draft, the category dropdown in Splits leads with that payee's most-used
          categories (a "Recent for this payee" group), the same suggestion behavior as the regular New
          Transaction form — handy for filling in a template's splits for the first time. Splits must add up
          to the draft's Amount before you can Save or Save &amp; Confirm — a live "allocated / unallocated"
          line under the splits table tracks it as you go, same as creating a transaction or a template.
        </Note>
        <Note>
          <b>Run</b> makes the next draft of one template straight away, dated today, even when it is not due yet, and moves its next due date on by one period. A line at the top
          says so, with <b>Review draft</b> to open Pending Drafts. <b>Generate Due Drafts</b> there is for every template whose due date has come; Oikos also does it by itself
          every day, so there is no need to press it after a Run.
        </Note>
        <Note>
          <b>Duplicate</b> (the copy button on a template) opens the form filled in with everything from that template: accounts, payee, amount, splits, labels, frequency
          and instalments. Change what is different and press <b>Save</b> to create the new one; the original is not touched, and closing the form creates nothing. A next due
          date already past becomes today, and an end date already past is left empty.
        </Note>
        <Note>
          The New/Edit Template form's Account and Transfer to Account dropdowns hide inactive accounts by
          default (opposite of Net Worth's historical reports, since a new/edited template is a forward-looking
          thing — you're very unlikely to want to point it at a closed account) — tick <b>Show inactive</b> next
          to the Account field to bring them back. A template already pointing at an inactive account keeps
          showing it either way, so opening an existing template never blanks out its current selection.
        </Note>
        <Note>
          A transfer into a <b>credit card</b> can be a <b>credit-card payment</b>: tick <b>Credit card payment —
          calculate the amount automatically</b> and the amount is no longer typed in. The card needs a <b>Statement
          day</b> (Static Data → Accounts: the day of the month its balance to be paid is issued). The payment settles
          the statement issued on or before its due date — the card's balance at the end of that day, less any
          payments made since — and everything bought afterwards belongs to the next one. The amount is recalculated
          every day in the background (the <b>Card Payment and Interest Amounts</b> job in Tools → System), recomputed again
          at the moment the draft is generated (nothing is created if nothing is owed), and used for the template in
          the Cash Flow Forecast's account alerts. Until the statement is issued the figure is the balance so far. A
          card-payment template can't be an installment series.
        </Note>
        <Note>
          The <b>interest</b> a bank pays on a savings or checking account can be calculated too. In a template for that account, tick{' '}
          <b>Interest from the bank — calculate the amount and the tax automatically</b>. The account needs its <b>interest rates</b> (Static Data → Accounts → %).
          Oikos fills in the rest from the last interest the account received: payee, categories, how often it is paid, the tax and the next date.
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li><b>Interest</b>: each day's closing balance at the <b>nominal rate</b> valid on that day, with your rate tiers, over the period that ends on the due date.
              Banks count 360 or 365 <b>days in a year</b>; Oikos picks the one that fits the last payment of the account, or of another one at the same bank, and you can change it.</li>
            <li><b>Tax</b>: the percentage the bank withholds, or 0 when it withholds none. The transaction is the net amount, split into the interest and the tax.</li>
            <li><b>Check</b>: the form works out the last payment the same way and shows it beside what the bank really paid.</li>
            <li>The figure assumes that today's balance stays until the due date. It is recalculated every day by the <b>Card Payment and Interest Amounts</b> job, and
              again when the draft is made. If nothing was earned, no draft is made.</li>
            <li>When the bank's interest and tax arrive, Import &amp; Reconcile matches them to this one entry, and <b>Update</b> corrects a cent of difference.</li>
            <li>The Cash Flow Forecast projects interest by itself, so these templates are not added to it a second time.</li>
          </ul>
        </Note>
        <Note>
          Set a template's <b>Number of installments</b> plus a separate <b>Installment Frequency</b> to turn
          each draft it generates into a fixed-length series — a loan repayment, a 12-month installment
          purchase — instead of a single transaction (mutually exclusive with Auto-confirm, since installments
          are generated on confirm, not up front). This doesn't change what Periodicity/Next Due Date/End Date
          mean: they still govern only when the template fires its next draft, exactly like a plain template.
          Nothing is created when you save the template: the next due draft is generated and reviewed exactly
          like any other. Confirming it is what posts the remaining N-1 installments — spaced by Installment
          Frequency, each one a copy of the draft <i>as you confirm it</i> — so editing the draft first (the
          amount, description, payee, category splits, date) changes every installment, not just the first — and
          each one goes straight in as a real transaction alongside the one you just confirmed,
          rather than landing back in Pending Drafts — while the template itself is untouched and keeps
          recurring on its own schedule, starting a fresh series the next time it comes due. Every installment's
          description gets a "(i/N)" suffix so the series is identifiable in Cash Register; the Templates tab
          additionally badges the template "Installment: N× Frequency" alongside its normal frequency badge.
          Deleting a template mid-series doesn't delete its already-posted or still-pending installments, just
          their installment grouping — you'll be warned first if any are still pending.
        </Note>
        <Note>
          <b>Installments for one draft only</b>: while editing a pending draft, tick or untick <b>Pay in installments</b> to
          turn a plain draft into a series, or a series into a single transaction. The template keeps its own setting for next
          time. Set the number and frequency, and say whether the amount shown is <i>each installment</i> or <i>the total, to
          split</i>; a line below tells what confirming will add. When you switch a series off, the amount is still that of one
          installment: a link puts in the total of all of them. Save keeps the choice for later. Not available for transfers.
        </Note>
        <Note>
          The <b>Missing</b> tab lists what should have arrived and did not. A series counts when its entries are numbered at the end of the
          description, such as <i>Sofa - 03/12</i> or <i>Loan to a friend (3/10)</i>, with the same payee and text; it can be payments or
          repayments to you. Oikos learns the rhythm from the entries and says so 10 days after the next one was due. A payment of the same
          payee and amount near that date counts as the missing one even without a number. A Pending entry whose date passed more than 10
          days ago is listed too, once later entries of that account were cleared. Only the last 12 months are checked. Each is also an
          alert on the Dashboard, under Upcoming Events, with the same choices: <b>Add as Pending</b> enters what is left on future dates,
          copied from the latest entry, so today's balance does not change; <b>Finished early</b> when nothing more is to come;{' '}
          <b>It went through</b> marks a Pending entry cleared; <b>Ignore</b> stops the alert. Those two show the amount that is left and, if you like, keep how it was settled (paid another way, set off, given away, cancelled) with a note. What you closed stays at the bottom of the
          tab, where <b>Watch it again</b> brings it back.
        </Note>
        <H3>Owed to me</H3>
        <P>
          What others are to pay you back, in one or several repayments, and what each person still owes. For admins only. It is a list to keep an eye on: it is not counted in Net
          Worth, and it never changes a transaction.
        </P>
        <Note>
          <b>Enter it from the purchase.</b> Open the purchase in the Cash Register and choose <b>Owed to me</b> at the top of its window. Say who pays you back and how:{' '}
          <b>In equal repayments</b>, with their number, amount and first date, or <b>As they like</b>, an amount in all by one date, paid in as many parts of any size as
          they want. A purchase numbered <i>Glasses - 01/10</i> fills in ten equal repayments by itself, and you can switch. For money you lent, or anything without a
          purchase, use <b>Add</b> in Recurring → Owed to me.
        </Note>
        <Note>
          <b>Several people.</b> For tickets, a dinner or a gift you paid for everyone, choose <b>Add a person</b> for each one and type their shares, or press{' '}
          <b>Split equally</b>; tick <i>with a share for me</i> when a part is your own. A line below shows how much is to be paid back and what your own part is. Each person gets
          a line of their own in the list, with their own repayments and alert. Opening the same purchase again shows who is already there and what they still owe, with <b>Edit</b> to
          change a share, a date or the person: the button carries their number, as in <i>Owed to me (2)</i>.
        </Note>
        <Note>
          <b>Example.</b> You pay 300 in 6 instalments of 50, for two friends: one owes you 200, the other 100, and they pay when they can. Open one of the instalments, choose{' '}
          <b>As they like</b>, set the date by which you want it all, and enter 200 and 100. When the first pays 120, the list shows 80 still owed; the alert comes only when
          the date has passed and something is still missing.
        </Note>
        <Note>
          <b>How repayments are linked.</b> By themselves, both the ones already in Oikos and the ones to come: money that came in from that person (the same payee), from a
          month before the purchase on, with the text of <i>What for</i> in its description, whatever the amount, or with exactly the amount expected. So for parts of any size write the same words in the description, or add them by hand. A transaction counts
          for one debt only. Click the line <i>… received</i> to see them: <b>Not this</b> takes a wrong one off, and <b>Add a repayment</b> lets you pick one that was not found,
          for instance when somebody else paid for them.
        </Note>
        <Note>
          <b>In Reports.</b> <b>Net Worth</b> → Overview shows what you are owed today on a line of its own under the cards, outside every total; untick <i>Show Owed to me</i> to hide it.{' '}
          <b>Cash Flow Forecast</b> adds the repayments still to come on their due dates, unless you untick <i>Owed to me</i>. One already entered as a scheduled transaction or by a
          template counts once, and one whose date has passed is mentioned but not counted. The account alerts do not count on repayments. With an account preset, a debt is
          included when you paid from one of its accounts or are being repaid into one; one with no purchase is always included. The purchase itself is spending in full on the
          day you paid. Give the repayments <b>the same category</b>, and that category's spending comes down to your own share as they arrive.
        </Note>
        <Note>
          <b>Late, paid back, settled.</b> A repayment more than 10 days late is an alert on the Dashboard, under Upcoming Events, also when none ever came; it stays quiet while
          a Pending one is entered ahead. A larger or smaller repayment counts for what it is, and when all has arrived the debt shows <i>Paid back</i>. <b>Settle</b> closes one
          that will not be paid in full and keeps how (paid another way, set off, given away, cancelled) with a note. <b>Delete</b> only takes it off the list.
        </Note>
        <Note>
          The Templates tab has a search box, filtering by template name, account, payee, or frequency.
        </Note>
      </>
    ),
  },
  {
    id: 'plan',
    label: 'Plan',
    body: (
      <>
        <H2>Plan</H2>
        <P>
          A to-do list for money moves that have dates — a rebalancing plan (sell this on Monday, reinvest the maturing T-bill on the 30th), a tax-year
          checklist, a savings schedule — with a <b>Telegram reminder every morning</b>. Each <b>step</b> has a plan name (steps of one plan are shown
          together), a due date, what to do, and optional details (amounts, accounts, limit prices, the reason). The page groups the open steps into
          <i> Overdue</i>, <i>Today</i> and one section per later day; a closed step moves to <i>Done and skipped</i>.
          With one plan chosen in the picker, <b>Rename this plan</b> gives all its steps a new name (the name of another plan moves
          them into that one, after asking), and <b>Delete this plan</b> removes it. A single step moves to another plan by editing its
          Plan field.
        </P>
        <H3>Adding steps</H3>
        <P>
          <b>New step</b> adds one. <b>Import</b> adds a whole plan from text — one step per line as <code>date | what to do | details</code>, with dates such as
          <code> 2026-10-26</code>, <code>26/10/2026</code>, <code>26 Oct</code> or <code>Mon 26 Oct 2026</code>; a line starting with <code>#</code> names the plan for the
          lines after it. Lines it cannot read are listed and the rest are added.
        </P>
        <H3>Ticking them off</H3>
        <P>
          Tick the box when a step is done, or use <b>⏭ Skip</b> for one you decided against — either removes it from the reminders. To <b>reopen</b> one, open <i>Done and skipped</i> at the bottom and untick it (or press ↩ on a skipped one); the Dashboard block offers an <b>Undo</b> right after you tick a step. The
          Dashboard has a <b>Plan</b> block (Customize → Plan) with the overdue steps, today's and the next seven days', each with a tick box (only the box ticks — clicking the text opens the Plan page); it disappears
          when there is nothing to do.
        </P>
        <H3>The reminder</H3>
        <P>
          Every day from 08:00 (change it under Tools → Scheduler → <b>Plan Reminders</b>) one Telegram message lists the steps <b>due today</b> with their details, the
          open steps that are <b>overdue</b> (repeated every day until you tick or skip them), and a heads-up of tomorrow's titles. Nothing is sent on a day with nothing
          to say, and a restart of the scheduler does not send it twice. It uses the Telegram bot set up under <i>Telegram alerts</i> (Dashboard) and its on/off switch;
          <b> Remind me now</b> sends it immediately, which is also a way to test it. Claude, through the connector, can read the steps (<code>plan_items</code>, <code>plan_due</code>)
          to check how far along you are.
        </P>
      </>
    ),
  },
  {
    id: 'reports',
    label: 'Reports',
    body: (
      <>
        <H2>Reports</H2>
        <P>The Reports section has its own left-hand sub-navigation with these report types:</P>

        <H3>📅 Year in Review</H3>
        <P>
          A year at a glance, with an AI summary of it on top. Pick the year; a year still running is shown to date and
          compared with the same days of the year before. The figures come from the same calculations as the other tabs, so they match them:
          net worth at the start and end of the year and what moved it, in figures that add up to the change: what was <b>saved</b>, the <b>investment result</b>, the
          <b>pension</b> (growth and employer contributions; tax or fees withheld from a payout are shown on their own), <b>property and other assets</b>, money moved in from or out to accounts outside an
          Account Preset, and <b>other changes</b> such as currency; income, spending, tax, what was <b>saved</b> and the <b>savings rate</b> month by month, the year against the year before,
          the largest spending categories and the biggest changes, the investment result with its realised and currency parts and the best and worst
          investments, and the Plan steps that were due in the year. Amounts in other currencies count in euros, at the rate of their own day.
        </P>
        <P>
          <b>Click a figure</b> to see what is behind it. <i>Net worth</i> shows every account at the start and at the end; <i>Income</i>, <i>Spending</i> and <i>Tax</i> the
          categories against the year before, and a category its entries; <i>Saved</i> how it adds up and month by month; <i>Investment result</i> every security;
          <i> Pension</i> and <i>Property &amp; other assets</i> the change in value and the money that went to and from your bank accounts; the figure for other accounts the transfers. Click the date of an entry to
          open it; Back returns to the window.
        </P>
        <P>
          <b>Other changes</b> is what no other figure covers. Its window takes it apart into the lines that apply: <b>currency moves</b> on accounts in another currency; <b>stock options and
          share awards</b> exercised, which the investment result does not count; <b>shares moved</b> in or out without a purchase or sale; <b>income paid in units</b>, such as staking rewards; <b>fees and interest
          of the broker</b> that belong to no security; <b>purchases and sales without matching cash</b>, such as a trade paid in the next year; <b>positions valued differently</b> by the two reports, after a share
          split for example; <b>entries that are neither income nor spending</b>, usually without a category; and small differences between the two sides of a <b>transfer</b>. Click a line to see the accounts.
          A large amount in the last three is worth a look: something may be missing or entered on one side only.
        </P>
        <P>
          <b>Which accounts.</b> With <i>Full Portfolio</i> every account counts, open or closed: net worth over all of them (debts subtracted),
          income and spending from the cash, checking, savings, credit-card, loan and other accounts (transfers between your own accounts left out),
          and the investment result and dividends from every account that holds securities. The <b>Account Preset</b> picker above the tab — the same
          presets as Net Worth, with a choice of its own — limits every figure to the preset's accounts; each preset has its own AI summary (in January the scheduler also writes those of the presets that had one the year before), and the
          Plan, which belongs to no account, is shown with Full Portfolio only. When you add an account to a preset or take one out, the summaries of the years in which
          that account has nothing stay as they are; for the other years the tab names the account and suggests <b>Re-run AI</b>. Private funds are not included.
        </P>
        <Note>
          <b>The AI summary and Re-run AI.</b> The AI (your local model, or Claude if <code>AI_PROVIDER</code> is <code>anthropic</code>) writes five short paragraphs
          from the figures on the page only — the year in two sentences, money in and out, investments, spending, and what to watch next year.
          Oikos checks the text before saving it: every amount and percentage must be in the figures the AI was given. If one is not, the AI writes the text again, up to
          twice; a sentence that is still wrong is left out, and if most of the text is wrong nothing is saved and the earlier summary stays.
          The check covers the numbers, not the reasoning, so if a comment looks odd, trust the figures on the page.
          The scheduler writes last year's summary on <b>2 January</b> and again on <b>16 January</b> (Tools → Scheduled Tasks → <i>Annual AI Summary</i>),
          and <b>Re-run AI</b> on the tab writes it again at any time from today's figures, replacing the text — for statements, transactions, dividends
          or prices that came in after it was written. The text keeps the figures it was written from, and the tab tells you when net worth, income,
          spending, tax, the investment result or dividends have changed since. With a local model a run can take up to half an hour; it runs in the
          background, so you can leave the page. The scheduler writes the Full Portfolio summary; a preset's is written when you press the button
          with that preset chosen. In January a Dashboard alert (System group) says when last year's review is ready.
          Only the admin sees this tab.
        </Note>

        <H3>📊 Net Worth</H3>
        <P>
          Historical net worth by Year/Quarter/Month grouping, or YTD mode. Six tabs: <b>Overview</b> (KPI
          cards, each with its change since the Start Date, + trend chart), <b>Account Balances</b> (per-account table with a Total row), <b>Summary per
          Type</b>, <b>Liquid / Illiquid</b>, <b>Credit Rating</b> and <b>Detail Analysis</b> (breakdown for one period with a donut chart).
        </P>
        <Note>
          <b>Credit Rating</b> shows who stands behind your bank accounts and investments on the End Date, and how they are rated: the bank for
          an account, the issuer for a bond, the company for a share, and the bonds inside a bond fund. The lowest of Moody's, S&amp;P and Fitch
          counts. <b>Rate investments by</b> chooses what happens when a company has no rating: use the broker's (the default), leave it without
          one, or look only at the banks and brokers. A bond never takes the broker's rating, because the broker does not pay it back. Click a
          rating, a bank or a broker to see what is behind it. Ratings come from Static Data → <b>Institutions</b> and <b>Issuers</b>; link a
          share or bond to its issuer in the security's Setup tab. Property, vehicles, other assets and what you owe
          (overdrawn accounts too) are left out; <b>From here to your Net Worth</b> adds them back, so the page matches the other tabs. For a past
          date the rating of that day counts, once Oikos has seen it change; the bonds inside a fund always count at today's.
        </Note>
        <Note>
          <b>Liquid / Illiquid</b> splits each period's net worth into what you could turn into cash within days — bank, cash, savings and
          investment accounts, less card balances — what you could not quickly — pensions, property, vehicles and other assets — and debts
          (loans and other liabilities), with the net worth line over them; <b>Show as % of assets</b> shows the liquid share over time.
          The table under the chart lists every account in the latest period: change <b>Counts as</b> to move one between liquid and
          illiquid (a fixed-term deposit, say). That choice is remembered in this browser.
        </Note>
        <Note>
          <b>⚙️ Account Preset</b> lets you save a specific set of accounts under a name and switch between
          them — pick "Full Portfolio" (the default) to include everything, or save your current checkbox
          selection as a named preset to quickly re-apply it later. To rename one, choose it, type the new name and click <b>✏️ Rename</b>: the reports
          that use it keep it, and so do its Year in Review summaries. Presets are shared with Inv. Portfolio
          but each report keeps its own separate list of saved names. <b>Show inactive accounts</b> (on by
          default here, since this is a historical report) controls whether closed accounts' past balances
          count — turning it off will understate historical change if a closed account held real money at some
          point in the range. <b>Show zero-balance accounts</b> just controls whether currently-zero accounts
          are hidden from the table, not the totals.
        </Note>

        <H3>💰 Income &amp; Expense</H3>
        <P>
          Income vs. expense by category and period, with drill-down to the underlying transactions. Filter by
          date range and cash/investment category types.
        </P>
        <Note>
          The Details table is hierarchical — a parent category (e.g. "Vacation") shows the combined total of
          all its subcategories, with an arrow to expand/collapse them. Clicking a period cell on a parent row
          drills into every transaction across all its subcategories, not just ones posted directly to the
          parent.
        </Note>
        <Note>
          <b>Realized Investment P&amp;L</b> (gains/losses from closed trades) is shown as its own KPI figure,
          separate from Net Savings and Savings Rate above it — those stay purely cash-flow-based (salary,
          bills, dividends, interest) since capital gains are lumpy, one-off amounts that would otherwise
          distort a savings rate.
        </Note>

        <P>
          <b>Labels</b> tab: what each label adds up to: spent, received and net, what is scheduled after today, and the first and last date, for all dates, <b>YTD</b>, <b>Last Year</b> or dates of your own (the filters of the other tabs do not apply here). Click a label for its totals by category, account and year,
          and its transactions. Click a category, account or year to see only what belongs to it in the other tables and in the transactions; choices in several tables combine, and a second click takes one off.
          Double-click a transaction, or use its pencil, to edit it here, for example to take the label off; its date opens it in the Cash Register.
          To take the label off several, tick them, or tick all with the box in the table's header, and choose <b>Remove label</b>: only transactions on screen are changed, so choose a category, account or year first to narrow them down. <b>Undo</b> brings the labels back. A split label counts its own part only.
        </P>
        <Note>
          Transfers are listed but not counted, since they move money rather than spend it. So for a label on a car, a home or another asset, <b>Net</b> leaves out its price and counts only the value it lost or gained.
          Two more columns show the rest: <b>Paid with purchase</b> is all you paid, its price included, less what you got back, such as from a sale; <b>Worth now</b> is its value today. Over all dates, the two add up to the net.
          For this, put the label on the entries of the asset's own account too (its opening balance and depreciation); a * marks a label where some lack it. A transaction with two labels counts in both, so the labels do not add up to a total. Amounts are in EUR at the latest rate.
          An admin creates, renames and deletes labels here. Untick <b>In use</b> to archive one: it keeps its transactions but is no longer offered, and is listed only with <b>Show archived</b>. Other users can put the existing labels on their own transactions, and their totals cover their own accounts.
        </Note>

        <H3>🔀 Funds Flow</H3>
        <P>
          One picture of a period's money: income by category flowing into your accounts (green), transfers between them (grey) and
          spending by category flowing out (red), in EUR at each day's rate. Pick the period (year to date, last 12 months, last year
          or your own dates), group the accounts <b>by type</b>, <b>by institution</b> or show them <b>one by one</b>, and how many of the
          largest categories to show (the rest are gathered as <i>Other</i>). <b>Net two-way transfers</b> draws money that went both ways
          between two groups once, as the difference. A category counts on the side its type says, so a refund lowers its spending.
          Dividends and interest earned in investment accounts count as income; buying and selling securities and price changes are not shown.
          Transfers between two accounts of the same group are counted in <b>Moved within a group</b> instead of drawn.
        </P>
        <P>
          Every account box adds up. When more came in than went out, the rest flows to <b>Added to balances</b> (orange): it stayed in the accounts, stayed invested or paid down a card or loan.
          When more went out than came in, the difference comes from <b>Taken from balances</b>: money that was already there, or more owed on a card. Grey boxes at the sides are money that is
          neither income nor spending, so it is not in those totals: categories of type Investment, Transfer or Trading (a pension paid out, for example), refunds larger than the spending of their category,
          and amounts without a category line or a matching account (<i>Other money in / out</i>).
        </P>

        <H3>🔄 Cash Flow Forecast</H3>
        <P>
          Projects future cash flow from several sources, shown separately: <b>explicitly scheduled</b> future
          transactions already entered, <b>active Recurring Templates</b> (see Recurring) projected forward from
          each template's own due date and frequency, <b>statistically-detected patterns</b> — payee/category
          combinations seen in every one of the last few complete months (or, with <b>Most months</b> ticked, in all
          but one of 3 or 4 months, or three quarters of a longer window, so one missed month does not drop a regular bill — useful with YTD), for recurring
          bills you haven't set up a template for — <b>seasonal spending</b> (with <b>Seasonal</b> ticked): categories
          marked Seasonal, projected from the same dates one and two years back and averaged — <b>projected dividend income</b> for currently-held securities, using the same
          same projection as Dividend Tracker's Forecast view (declared dividends first, then Dividend Rate →
          Forward Yield → Dividend History → Trailing 12m),{' '}
          <b>projected interest income</b>: for a Savings or Checking account with a manually-defined rate schedule
          (Static Data → Accounts → the % icon), that balance-tiered schedule; otherwise, for Savings accounts only,
          the same last-real-interest-period APY%/cadence compounding as the Savings tab's own Forecast view — and{' '}
          <b>bond coupon payments &amp; maturity redemptions</b> for currently-held bonds, projected from each
          bond's own Maturity Date, Coupon Rate, and Coupon Frequency. Coupon dates are anchored to the Maturity
          Date and stepped back by the Coupon Frequency (there's no separate issue date to anchor forward from).
          Zero-coupon instruments (Coupon Frequency = "At Maturity", e.g. T-Bills) only contribute their face
          value at maturity, matching Inv. Performance → Bond Schedule — the return is embedded in the discount
          purchase price rather than paid as a separate coupon. For an admin, <b>Owed to me</b> adds what others are still to pay back, on its due dates.
        </P>
        <Note>
          At the top, <b>Account cash-flow alerts</b> look at each checking, savings and credit-card account on its
          own: its balance today is rolled forward through the transactions already dated in the future and pending
          drafts, every Recurring Template occurrence (a template with a target account moves money from one account
          to the other, so credit-card payments and funding transfers are counted on both sides — a{' '}
          <b>card-payment template</b> is projected at what the card will owe on the statement it settles, not at a
          fixed amount), the detected recurring payments that can be tied to the account they usually hit, and
          projected interest. An account marked <b>Exclude from balance alerts</b> (Static Data → Accounts) is shown
          in the table but never alerted. A <b>critical</b>
          alert means the account is already below its limit or will be within a week; a <b>warning</b> is further
          out. Each alert says when it breaks the line, how low it gets, whether and when it recovers (so you can
          tell a short dip before payday from a lasting hole), the biggest outflows before then, and a suggested
          <b> transfer</b> from another checking or savings account that would stay above the line — the one earning
          the <b>lowest interest rate</b> first (a single account that can cover everything is preferred to splitting
          it), never a brokerage "(Cash)" account. Set the line with <b>Alert below (€)</b> (0 = overdrawn); credit cards are
          checked against their own credit limit instead. Dividends, bond payments and unscheduled one-off
          spending aren't attributed to an account, and physical Cash accounts aren't monitored (withdrawals
          aren't predicted), so treat an alert as a prompt to look. <b>Show projected credit-card payments</b> lists
          each simulated payment with the statement it settles. The report loads once per change and stays on
          screen while it refreshes.
        </Note>
        <Note>
          The <b>Include Bonds</b> checkbox next to YTD controls whether bonds are folded into the chart, KPI
          tiles, and Total Net — off by default, since a single maturing bond's face value can be a large lump
          sum that dominates the picture. The Bond Coupons &amp; Maturities table still shows what would be
          projected either way, so you can check before switching it on.
        </Note>
        <Note>
          A Recurring Template with <b>installments</b> set projects every installment in the series, not just
          the one upcoming due date — each row is labeled "Installment i/N" in place of the usual frequency, so
          Template In/Out (and the table) reflect the series' full future cash impact instead of understating
          it as a single payment.
        </Note>
        <Note>
          A bill only ever counts once. A detected pattern is skipped when an active Recurring Template covers the same
          payee + category, and when the same payee + category has scheduled transactions it is projected only after
          the last of them — so a tax paid in scheduled instalments carries on, at its usual amount, once they end
          (marked <i>after scheduled</i> in the table). Other categories of the same payee are detected on their own.
        </Note>
        <Note>
          <b>How much a detected pattern costs</b>: what you really paid that payee in that category over the last 12 complete months (fewer
          for a new one), less refunds, spread over its usual interval — so one month with larger or smaller amounts does not change the whole year. A
          payment that is the same every month, such as a subscription, keeps its latest amount. The <b>Recurring window</b> only decides which payees count
          as recurring and how often they come. A purchase paid in instalments, numbered as in <i>Sofa (3/12)</i>, is not taken for regular shopping and does not
          hold it back: the instalments still to come are in Scheduled, and they end with the last one. A bill that comes back in instalments, such as
          a yearly tax, continues after them.
        </Note>
        <Note>
          A category can be marked <b>Exclude from Cash Flow Forecast</b> (Static Data → Categories) to opt it
          out of the statistically-detected patterns specifically — useful for a category that only recurs when
          an unpredictable event happens (e.g. reimbursed medical expenses), which the pattern detection
          otherwise mistakes for a regular bill. Scheduled Transactions and Recurring Templates are unaffected.
        </Note>
        <Note>
          A category can also be marked <b>Seasonal</b> (Static Data → Categories) for spending that comes back at the
          same time each year but not every month — summer holidays, Christmas gifts. Marking a parent (e.g. Vacation)
          covers every category below it; the Seasonal column shows "From parent" for those. With <b>Seasonal</b> ticked
          on the report, each past transaction in them is moved forward one and two years, and what lands within the
          horizon is averaged over the years of history you have (one or two; for dates more than 12 months ahead only the
          year two back is past, so that one is used). Payee + category pairs with a scheduled transaction, a
          Recurring Template or a detected recurring pattern are left out so nothing is counted twice. Seasonal amounts count in the account alerts, on the account they were usually paid from.
        </Note>
        <Note>
          Each <b>KPI tile</b> at the top (Scheduled/Template/Recurring In-Out, Dividend Income, Interest Income,
          Bond Cash Flow, Total Net) jumps to and briefly highlights the table that number is built from — handy
          on a long horizon where the relevant table might be several scrolls down. Total Net jumps to the chart
          instead, since that's the one place all six sources are combined.
        </Note>
        <Note>
          The <b>Next Year</b> horizon, next to EOY, shows next calendar year only, 1 January to 31 December. The
          account alerts still look at everything from today, since a balance in January depends on what is paid
          before it.
        </Note>
        <Note>
          The <b>⚙️ Account Preset</b> picker here scopes every source down to a saved set of accounts — leave it
          on <b>Full Portfolio</b> to include everything. It shares Net Worth's own saved presets directly (rather
          than keeping a separate set the way Inv. Portfolio/Inv. Performance's presets are separate from each
          other) — a preset saved or edited in either report is immediately available in both.
        </Note>
        <Note>
          The Dashboard's <b>Upcoming Bills</b> panel uses this exact same identification logic (Scheduled +
          Templates + statistically-detected patterns) — the two views always agree on what's coming up.
        </Note>

        <Note>
          <b>What if…</b>, under the alerts, tries a possible purchase or income on the forecast: an amount, a date, once or every month or year, and the account if you know it.
          It shows how low the balance would go and when, with and without it, for that account and for all checking and savings accounts together, and warns when one would fall below the <b>Alert below</b> line.
          Untick an entry to leave it out, or remove it with ×. Entries are kept for your next visit and added to the chart and to Total Net, but they are never saved as transactions and raise no alerts.
        </Note>

        <H3>🎯 Budget &amp; Spending</H3>
        <P>Three tabs: Budget vs. Actual, Spending Trends, and Savings Rate.</P>
        <Note>
          On Budget vs. Actual, the <b>Copy</b> control fills the selected year's budget from another year's
          figures in one step: either that year's <b>budget</b> (e.g. carry 2025's budget into 2026), or its{' '}
          <b>actual</b> spend — including the same year, so you can turn this year's real spending into next
          year's starting budget. It overwrites any existing budget for the categories being copied.
        </Note>
        <Note>
          <b>Compare with</b> sets what each category is measured against. <b>Annual budget</b> is the whole year's budget.
          <b>Prorated to date</b> is each annual budget × the share of the year gone by, today included. With it, the table adds
          <b>Budget to Date</b> and <b>Est. Annual</b> (the spending so far at the same pace to 31 Dec, in red when it would end above the annual budget), and
          Variance and % Used are worked out against the budget to date. That way, a category at 80% of its annual budget in November reads as on track, not as low.
          For a past year the two are the same, and a future year has only Annual.
        </Note>
        <Note>
          <b>Show</b> narrows the table. <b>Over by &gt; 10%</b> keeps the categories whose % Used is above 110% (and those with spending but no budget).
          <b>Used &lt; 80%</b> keeps the budgeted ones below 80%, where the budget may be too generous. Both thresholds can be changed, and
          they follow the Compare with choice. The heading says how many categories match. The choice, the mode and the thresholds are remembered.
        </Note>

        <Note>
          <b>Carry over</b> is off for every category until you tick it. The category then starts the year with what its budget of the year before left over, or less when it was overspent, and so on from year to year.
          Budgets are yearly, so within a year nothing needs carrying from month to month. Variance and % Used are measured against the budget plus the amount carried over, and in the prorated view that amount counts in full from January.
          Turning it on while looking at a year starts with what the year before it left; a year without a budget starts again from zero.
        </Note>

        <H3>💳 Credit Cards</H3>
        <P>
          What your credit cards cost, or would cost. Set each card's rates first in <b>Static Data → Accounts → %</b> (or the
          <b> Rates…</b> button on the tab), as the bank's rate sheet gives them: the nominal rate for purchases and for cash
          withdrawals, the levy added on top (Greece: N. 128/75, 0.60%), the late-payment surcharge in points (Alpha Bank: 2.5)
          and, where the card terms give it, the minimum payment. Each change is kept from the date it applies, so the history stays.
        </P>
        <P>
          <b>What the current statement would cost.</b> For each card, the statement its payment template settles next, with
          its due date and the account that pays it (a statement not issued yet is shown with what the card owes so far). The
          table shows what paying it in full, the minimum (when set), half, or nothing would cost by the next statement, worked
          out both ways, since card terms differ: interest <b>from the statement date</b> on what is left unpaid, or interest
          <b> from each purchase date</b>, on the whole statement up to the due date and on what is left after it. Paying less
          than the minimum counts as late and adds the surcharge. Cash withdrawals bear the cash rate from the day they are taken,
          even when the statement is paid in full. <b>For a year</b> is the same unpaid balance carried for twelve months.
        </P>
        <P>
          <b>Rates</b> lists the cards cheapest first, with the interest and the fees actually charged on each in the last 12
          months (by category: names with <i>Interest</i>, and bank charges such as service charges and card subscriptions).
          Click a figure to see the transactions behind it; click one of them to open it in the Cash Register.
        </P>
        <P>
          <b>Interest charged, checked.</b> Every interest charge of the last 24 months, against what the card's own
          transactions and rates say it should have been. A bank posts a cycle's interest on the statement date, for the
          cycle since the previous statement, so Oikos takes that statement's balance, what was paid by its due date and
          when, and works the interest out both ways: <b>from the statement date</b> (what was left unpaid at the due date,
          for the whole cycle) and <b>from each purchase date</b> (the previous statement's purchases from their own dates,
          the balance owed day by day as payments came in, and the cycle's new purchases from their dates, since a
          statement not paid in full loses the interest-free period). Cash withdrawals bear the cash rate from their date,
          and paying less than the minimum adds the late surcharge. Within 10% (50 cents at least) of either counts as
          <i>As expected</i>, and the basis it matches is in bold. <i>More than expected</i> and <i>Not expected</i>
          (charged although the statement was paid in full by its due date) are worth asking the bank about, and they are
          also a recommendation. A payment made on the due date itself may reach the card a day later. The due date of
          past statements is assumed from the card's payment template, and a charge from before the first rate entered
          uses that first rate: enter older rates (with their dates) for a closer check. Once you have looked into a
          charge (asked the bank, got it refunded), <b>Mark as checked…</b> keeps your note with it and takes it out of
          the warning; <i>undo</i> brings it back. A recommendation can be <b>dismissed</b>: it stays hidden until its
          figure changes (more interest charged, a new rate), and <i>Show … dismissed</i> lists them to restore. A paying
          account that cannot cover a statement cannot be dismissed.
        </P>
        <Note>
          <b>Recommendations</b>: a card without rates; interest paid in the last 12 months, with what the same balance would
          have cost on your cheapest card and against your best savings rate; cash withdrawals made with a card; a card that no
          payment template pays; and a paying account that cannot cover the statements it has to pay by their due dates (one
          account often pays several cards, so they are added up). That last one is also an alert under <b>Upcoming Events</b>
          in the week before the due date, with what the statement would cost if it were not paid. Every figure is an estimate:
          simple interest, actual days over 365. Your card's terms decide the exact charge.
        </Note>

        <H3>📈 Inv. Portfolio</H3>
        <P>Point-in-time holdings snapshot and historical positions detail, with allocation charts.</P>
        <Note>
          The <b>As of date</b> control only applies to <b>Graph</b>, <b>Summary</b>, and <b>Detail Analysis</b> —
          it's hidden on <b>Current Holdings</b>, which always shows live data. <b>Portfolio
          Analysis</b> has its own separate <b>Compare vs</b> control instead (see below) rather than this one.
        </Note>
        <Note>
          <b>Portfolio Analysis</b>'s <b>Compare vs</b> control (with an "End of last month" shortcut) adds an
          "As of [date]" and Δ column to each of its six tabs, showing what's changed since that date — reconstructed
          from your transaction history and historical prices/FX, the same technique Detail Analysis's own As of
          date and Net Worth's history already use. Sector weights, asset mix %, credit ratings, category, and
          expense ratio always reflect today's fund data regardless of the comparison date — Oikos only ever
          stores a fund's current internal composition, not a historical version of it — so the Δ you see reflects
          what you bought/sold and price/FX moves since then, not the fund's own rebalancing. Each table ends in a <b>Total</b> row that also
          totals the as-of column and its change in value.
        </Note>
        <Note>
          <b>⚙️ Account Preset</b> at the top scopes every sub-tab (Graph, Summary, Detail Analysis, Current
          Holdings, Portfolio Analysis) to a saved set of accounts — see the same
          control under Net Worth for how presets work. Here the picker also offers <b>Cash/Bank accounts</b>{' '}
          alongside investment accounts: include one in a preset and Portfolio Analysis → Asset Allocation shows
          its balance as a <b>Cash</b> slice instead of only ever breaking down investment holdings.
        </Note>
        <Note>
          <b>Compare two presets.</b> On the Portfolio Analysis sub-tab, the highlighted <b>⚖️ Compare two presets</b> bar picks a second preset (say a family member's accounts, or a pension
          wrapper against your main brokerage) and shows its Portfolio Analysis next to the first, side by side, with the same view, date and grouping controls
          applied to both — so allocation, sectors and currency can be read across without switching back and forth. The choice is remembered; <b>Stop comparing</b> returns to one.
        </Note>
        <Note>
          <b>Portfolio Analysis</b> looks through held ETFs/Mutual Funds into their underlying composition (sector weights,
          asset mix, top holdings, Morningstar-style category, expense ratio, bond quality/duration — sourced
          from Yahoo Finance, no Morningstar account needed) and blends it with your direct stock/bond holdings:
          True Asset Allocation, Sector Weighting, Style Box, Bond Quality &amp; Duration, Stock Overlap (e.g. how
          much of your total AAPL exposure is direct vs. via each fund you hold), and Weighted Expense Ratio.
          A fund's underlying data isn't downloaded automatically the first time you hold it — use{' '}
          <b>Download Fund Composition (X-Ray)</b> on Market Data → Downloads (or Security Detail → Downloads for
          one fund) to refresh it; it also refreshes monthly on its own. Funds with no cached data yet show up as
          "Uncovered Fund Exposure" rather than being silently left out of the totals. Re-running the download is
          safe for a fund Yahoo has no data for (e.g. some niche domestic-listed ETFs) — it leaves any existing
          composition data (including anything entered for it directly) untouched instead of overwriting it with
          nothing. Asset Allocation, Sector
          Weighting, and Style Box also include any <b>Cash &amp; Savings accounts</b> selected in the current
          Account Preset as a "Cash" bucket. In Asset Allocation, the small cash share an equity or bond fund keeps
          for trading counts with that fund's main class (an MSCI World ETF's 0.4% cash with Stocks, a short-term
          government bond ETF's cash with Bonds), so "Cash" shows real cash: cash accounts, CDs, and funds that are
          mostly cash or have the Cash Asset Class Override. Every Portfolio Analysis view supports click-to-drill-down: click a bucket/row (in
          the chart or the table) to list what's behind it below — securities/accounts for Asset Allocation,
          Style Box, and Bond Quality; a symbol's individual direct-vs-per-fund sources for Stock Overlap. Asset
          Allocation's drill-down also shows each security's <b>Unrealized P&amp;L %</b> (cost basis pooled across
          every account holding it) — a security with no cost basis recorded anywhere shows "—".{' '}
          <b>Sector Weighting</b> goes two levels deep: click a sector to see its <b>Industry</b> breakdown, then
          an industry to see the individual securities in it — industry data only exists for direct holdings (a
          fund's look-through contribution has no industry breakdown from Yahoo, and groups into a{' '}
          "Fund Look-Through (No Industry Data)" bucket instead). Sector Weighting has two further fallbacks so
          "Uncovered Fund Exposure" only means "genuinely no usable data": a fund with an Asset Class Override set
          (see below) uses it for its sector bucket too, and a bond-dominant fund — Yahoo doesn't provide sector
          weightings for bond funds at all, it's an equity-fund concept — lands in a distinct
          "Bonds (No Sector Data)" bucket instead — unless you enter that fund's Sector Weightings by hand on its
          Composition tab as issuer-type slices (Government, Government Related, Corporate, Securitized, Cash,
          Other), in which case those slices appear here instead. <b>Bond Quality</b> has the same kind of fallback: its
          "Uncovered Fund Bond Exposure" bucket only holds funds that actually hold bonds but lack a ratings
          breakdown — a fund already known to hold no bonds at all (an Asset Class Override, or a 0% bond
          allocation from Yahoo, e.g. a physical commodity ETC) is excluded rather than having its whole value
          counted as unrated bond exposure; likewise a fund whose Asset Class Override is anything but Bonds (a swap-based money-market
          or inflation fund, say) is left out of Bond Quality altogether. <b>Avg. Duration</b> of each row is weighted by value, so a few
          long-dated fund slices don't make a row of short T-bills look long. Credit-quality labels from a fund's look-through ratings (e.g. "bbb")
          are normalized onto the same "BBB"/"AA"/"Below B" labels direct bond holdings use, so the same rating
          doesn't show up as two separate rows with different casing. Rows are ordered highest credit quality
          first (AAA → Below B), not by value. Yahoo's fund data also reports a "US Government" figure alongside
          the rating buckets, but it's an issuer-type flag (government vs. corporate), not another rating rung —
          it doesn't sum to 100% together with AAA/AA/A/etc. and can overlap them (e.g. a bond already counted as
          "A" can also be government-issued), so it's excluded from the rating table/chart and shown as a
          separate informational line instead, still click-to-drill like any other row.
        </Note>
        <Note>
          <b>Country Exposure</b> shows where the portfolio is invested, as a tree: <b>country → category (Stocks,
          Government Bonds, Corporate Bonds, Cash &amp; Deposits, Crypto, Commodities …) → instrument</b>, with a stacked
          bar chart of the top countries, a filter, Expand/Collapse all and Copy to Excel. A direct stock takes its
          country from the security's own <b>Country</b> (Security Detail → Setup) or, if blank, from its ISIN's
          two-letter prefix; a direct bond from the security, then its issuer's country (Static Data → Issuers →
          <b>Country</b>), then the ISIN, and it counts as a Government bond when the issuer is marked
          <b>Government issuer</b>, its sector is Government, or the name reads like a state (Republic, Treasury,
          T-Bill …). A <b>fund</b> is spread over the rows entered under Security Detail → Composition →{' '}
          <b>Country Exposure</b>: paste the provider's country table (“France 40.8”, one per line), pick the kind of
          holdings it describes (Stocks / Government Bonds / Corporate Bonds / Other), and add; repeat for another kind,
          then Save. Each row is a share of the fund; whatever they don't cover appears as “Not broken down by
          country”, and a fund with no rows is shown whole under “No country data” (a banner lists them) so totals
          always reconcile. Crypto and commodities sit under “Not country-specific”; a stock or bond with neither
          country nor ISIN under “Country unknown”. It follows the account preset and shows today's prices (no
          compare date). <b>Fund breakdowns update themselves:</b> a scheduled task (<b>Fund Country Exposure</b>, monthly unless you change it in Tools →
          System; also <b>Download Country Exposure</b> on a security's Downloads tab and Market Data → Downloads, and{' '}
          <b>Update now</b> beside the fund's rows) fetches every held fund's breakdown from its provider — an{' '}
          <b>iShares</b> product page → its daily holdings aggregated by country (stocks, and bonds split into
          government / corporate / other), a <b>Vanguard</b> page → its market-allocation table, otherwise{' '}
          <b>justETF</b> by ISIN (top countries only, the fallback). Point a fund at a page with <b>Change source…</b>
          (paste the product page URL). Rows you typed in by hand are never overwritten automatically, and a less
          detailed source (justETF) never replaces a more detailed one; <b>Update now</b> on a hand-entered fund asks
          before replacing it. A fund the provider has no countries for (a commodity ETC, a US-listed ETF) is simply
          skipped.
        </Note>
        <Note>
          <b>Cash accounts</b> in the chosen accounts (Cash, Checking, Savings) are part of Country Exposure under{' '}
          <b>Cash &amp; Deposits</b>, at today's balance and placed by the account's IBAN country, else its bank's BIC;
          physical cash and accounts with neither are “Country unknown”. Credit cards, loans and property are left out.
          <b> Funds outside iShares and Vanguard</b> (VanEck, SPDR, Xtrackers, Amundi, Invesco …) are covered three ways:
          justETF by ISIN, automatically, for any UCITS fund (the top countries only); the product page of a US <b>Invesco</b> or <b>VanEck</b>
          ETF (country weights and currencies straight from the provider; VanEck's UCITS pages too — their currencies are summed
          from the holdings list, and for a VanEck fund Yahoo has no holdings for, that whole list becomes the fund's <b>Top Holdings</b> on its Composition tab, refreshed with the monthly country update); a direct link to the provider's
          CSV/XLSX <b>holdings file</b> under <b>Change source…</b> — any file with a weight column and a country (or ISIN)
          column is read — for the full detail; or by pasting the table by hand. A fund tracking a one-country index
          (S&amp;P 500, FTSE/Athex Large Cap) is set from the index and marked as such. For iShares paste the product page, from any of its country sites; a cash / money-market fund (iShares € Cash) is shown under <b>Other</b> by the country of its counterparties.
        </Note>
        <Note>
          <b>Currency Exposure</b> is the same tree for currencies — <b>currency → category → instrument</b> — looking
          through funds, which replaces the old FX Exposure tab (that counted a fund in the currency it is quoted in). Direct
          stocks and bonds count in their own currency, cash accounts in the account's currency, and <b>crypto and commodities in US
          dollars</b> (they are priced in dollars; a EUR quote is just a conversion). A fund uses its own currency
          rows where it has them — iShares funds download them with the country breakdown (the market currency of each
          holding), or type them under Security Detail → Composition → <b>Currency exposure</b> — and a <i>hedged</i> share
          class is entirely its own currency. Otherwise the currency is <b>derived</b>: stocks by the home currency of each
          country in the fund's country breakdown, bonds in the fund's own currency; a note lists the derived funds. A fund
          with nothing to look through stays in its quoting currency under “Funds (no look-through)”. It is the currency of
          the holdings, not of the underlying earnings. Each currency also shows the <b>amount in that currency</b> and the
          <b>5% FX move</b> — what a 5% change against the euro would add or subtract (not shown for EUR) — and the
          <b>Net of credit cards &amp; loans</b> option adds those accounts as a negative “Liabilities” category, so every
          currency becomes a net position. Expanded rows, the filter and the scroll position are remembered, so coming back from a
          security's page lands where you were.
        </Note>
        <Note>
          <b>Stock Overlap</b> rows link through to Security Detail when the symbol is already a registered
          Security. A fund's top-10 constituent that isn't (not held directly, never imported) shows an{' '}
          <b>Import from Yahoo</b> button instead — since the fund's holdings data already gives the exact ticker,
          it fetches that security's Yahoo metadata and creates the row in one click, no form to fill in.
        </Note>
        <Note>
          <b>Style Box</b> has two views. <b>Style Box</b> shows Morningstar's two 3×3 grids — equity funds by size (large, mid, small) and
          style (value, blend, growth), bond funds by credit quality (high, medium, low) and duration (limited, moderate, extensive) —
          each square with its value, its weight and, with a compare date, the change in points; a table below holds what has no grid
          (direct stocks and bonds, cash, commodities — direct holdings such as Silver/Euro as well as commodity funds — money-market
          funds, funds Morningstar does not cover; crypto and anything else direct is listed as <i>Direct Other</i>). <b>Category</b> shows
          Morningstar's Category of each fund (<i>Global Large-Cap Blend Equity</i>, <i>EUR Corporate Bond</i> …), or its coarser broad
          group with the <b>Broad groups</b> box; direct holdings are listed as <i>Direct Stocks</i>, <i>Direct Bonds</i>,
          <i>Direct Commodities</i> and <i>Direct Other</i>. Click a square, a row or a bar to list the securities in it, with their Style Box and
          Category (a ✎ marks one set by hand). Morningstar's Style Box and Category are fetched by ISIN (Market Data → Downloads →
          <b>Morningstar</b>, a fund's own Downloads tab, or the monthly <b>Morningstar Category &amp; Style Box</b> scheduler job), together with a bond fund's
          <b>Duration</b> and <b>Maturity</b> (effective, in years — Yahoo's figures for these are not used). To set one yourself — for a
          fund Morningstar does not cover — open that fund's Security Detail → <b>Composition</b> tab → <b>Morningstar</b> section: pick a
          Style Box from the dropdown or type a Category; yours wins over Morningstar's and is never overwritten.
          Portfolio Analysis reflects it immediately. The same download fills in an ETF's or fund's empty <b>Sector</b> and <b>Industry</b> from its Category, in the labels Oikos uses for funds: Sector <i>Equity</i>, <i>Fixed Income</i> or <i>Commodities</i>, and Industry what it holds (<i>Broad market</i>, a stock sector such as <i>Utilities</i>, <i>Government bonds</i>, <i>Money market</i>, <i>Gold</i> …), with the fund's name deciding where the Category says too little. A value already there is never changed, and a new ETF or fund saved with an ISIN gets its Category, Sector and Industry within seconds. Where Yahoo has no asset mix or sector weights for a fund, Morningstar's (same download) fills them in, and the equity sector weights Yahoo gives a bond, cash or commodity fund are removed. A commodity fund has no country: Country Exposure counts it under Commodities (Not country-specific) and its country download is skipped. The <b>Asset Mix</b> there (cash, stocks, bonds, preferred, convertible, other) can be entered by hand when Yahoo's is missing or wrong — the six shares must add up to 100, it survives later Yahoo downloads, and <b>Reset to Yahoo</b> undoes it. The same tab also has an <b>Asset Class Override</b> for Asset
          Allocation — useful when Yahoo's generic stock/bond/cash/other split misclassifies a fund (e.g. a
          physical commodity ETC lands 100% in "Other" since Yahoo has no commodity-specific bucket); setting it
          routes the fund's whole value to the class you pick instead. Similarly, direct bonds land in Bond
          Quality's <b>"Direct / Unrated"</b> bucket until you record a real rating: add the issuer under Static
          Data → <b>Issuers</b> (name + Moody's/S&amp;P/Fitch), then link it from that bond's Security Detail →
          Setup tab (<b>Issuer</b> field).
        </Note>
        <Note>
          Every field on a fund's Security Detail → <b>Composition</b> tab is directly editable, not just Category
          and Asset Class Override above — Expense Ratio, Family, Legal Type, Category Avg Expense Ratio, Total Net
          Assets, Holdings Turnover, Bond Duration/Maturity, and Equity P/E, P/B, P/S, P/CF, Median Market Cap, and
          3Y Earnings Growth all take a manual value, for a fund Yahoo has nothing for (or got wrong — e.g. a real
          expense ratio Yahoo reports as 0%). A manual value always overrides Yahoo's own, everywhere the field is
          used (including the <b>Weighted Expense Ratio</b> figure above and its Coverage %), and — unlike editing
          the field's own row directly — a future "Download Fund Composition" re-run can never overwrite it, since
          it's stored separately from the Yahoo-sourced value rather than in place of it. A "Reset to Yahoo" link
          appears once a field is manually set, in case Yahoo's own data improves later.
        </Note>
        <Note>
          <b>Sector Weightings</b> and <b>Bond Ratings</b> (Composition tab) can likewise be entered by hand —
          "Enter breakdown manually" opens the full set of buckets (11 GICS-style sectors, or the 9 credit-rating
          tiers) with a running total, Save/Cancel. Same override protection as the scalar fields above.
        </Note>
        <Note>
          A fund's <b>Top Holdings</b> table (Composition tab) is fully editable — every row's Symbol/Name/Weight
          is a live field (change it and click away to save, no separate edit step), plus <b>+ Add Holding</b> and
          a per-row delete. Not capped at 10: Yahoo's own data sometimes already lists more, and you can add
          further constituents by hand regardless. When a row's Symbol matches a security already in your
          database, its Name becomes a link to that security's page instead of a second, independently-typed copy
          of the name that could drift out of sync with it. Editing or adding a row marks it as manual, which
          (like the fields above) protects it from being wiped or duplicated by a future Yahoo re-download.
        </Note>
        <Note>
          <b>Portfolio Analysis → Asset Allocation</b> has its own <b>⚙️ Edit Target Allocations</b>, an Actual vs. Target
          chart, and a Rebalancing Delta table (Value, Actual %, Target %, Delta %, Rebalance €) built on its
          look-through classes (Stocks/Cash/Bonds/Commodities/Crypto/Other/Preferred/Convertible), so a fund's
          value counts under its actual underlying composition rather than one opaque bucket. There's no
          per-security trade plan — once a fund spans multiple classes there's no longer one clean security to
          buy/sell to fix a specific class's deficit, so this view stops at the class-level Rebalance € figure.
        </Note>
        <Note>
          <b>Costs by Broker</b> totals every investment-related cost — cash-side fees categorised under
          "Investment Expenses" (Service Fees, Custody Fees, VAT on Fees, Transfer Fees, Lawyer Fees, etc.), plus
          charges recorded directly on the investment account itself (broker custody/VAT/financing charges, swap
          fees, etc., which never go through Splits/Categories and are otherwise invisible everywhere else in the
          app) — grouped by the account's Institution, with the standard YTD/3M/6M/1Y/2Y/3Y/5Y/All lookback. Click
          a broker, then a category, to drill down to individual transactions; double-click one to open it (Cash
          Register or Investments, whichever it actually lives in). A reimbursement posted under the same category
          — e.g. someone else's share of a cost you fronted, credited back to you — nets against it rather than
          adding to it, shown in green when a category or broker nets to a credit overall. Fees in other currencies
          are shown in euros, at the rate of the day they were charged.
        </Note>

        <H3>💹 Inv. Performance</H3>
        <P>
          Twelve sub-tabs: <b>P&amp;L</b> (DTD/W/M/Q/YTD/1Y/3Y/5Y/10Y/All, or <b>From–To</b> between two dates — each end T (today), T-1, T-2, T-3
          (weekdays back) or a custom date; per account with drill-down to security level),{' '}
          <b>Performance</b>, <b>Best / Worst Days</b>, <b>Savings</b> (interest/APY on savings-type accounts), <b>Dividend Tracker</b>,{' '}
          <b>Bond Schedule</b>, <b>Benchmark</b> (compare against any number of market indexes and/or other accounts at once),{' '}
          <b>Risk Metrics</b>, <b>Correlation</b>, <b>Monte Carlo</b> projections, <b>Stress Test</b>, and <b>TWR/MWR</b> (time- and
          money-weighted return).
        </P>
        <Note>
          <b>Bond Schedule</b> charts the <b>income by quarter</b> — interest received from the bonds you hold, from bonds you have sold or
          that have matured, and the coupons still to come, worked out from each bond's coupon rate, frequency and maturity. A T-bill or
          zero-coupon bond (Coupon Frequency "At Maturity") pays its income as the discount — what it is repaid less what it cost — so that
          is counted in the quarter it matures, and its Next Coupon is that amount. <b>Annual Coupon Income</b> is a year of income at current
          rates, as if every bill maturing within the year were rolled over at the same yield; <b>Scheduled Income</b> is what the bonds
          you hold actually pay in the next 12 months, with no rollover — and the{' '}
          <b>face value outstanding</b>, stepping down as each bond is repaid. Click a bond in the table to see its transactions with the
          coupons and redemption still expected.
        </Note>
        <Note>
          <b>One Account Preset for the whole report.</b> The <b>⚙️ Account Preset</b> bar above the sub-tabs — the same saved sets of accounts everywhere in Inv. Performance — scopes every
          sub-tab except Savings: <b>P&amp;L</b> and <b>Performance</b> (only the preset's accounts, and the totals follow), <b>Best / Worst Days</b> (the account list is limited to the preset and
          “All” means all of them), <b>Dividend Tracker</b> (income, the cost basis behind the yield and the forecast — the Recommendations view is not account-based) and <b>Bond Schedule</b>, as
          well as Benchmark, Risk Metrics, Correlation, Monte Carlo, Stress Test and TWR/MWR. Pick it once and it stays as you move between tabs; Full Portfolio means every account.
        </Note>
        <Note>
          <b>Best / Worst Days</b> (next to Performance) picks one investment account (or all of them — inactive accounts are hidden unless <b>Show inactive</b> is ticked) and a calendar year and lists the best
          and worst <b>days, weeks or months</b> (the <b>Period</b> switch) — four tables: worst by loss in €, worst by loss in %,
          best by gain in €, best by gain in % — with how many each table shows (default 10, up to 100) and the positions that
          moved the account most in each. A day's P&amp;L is the change in the account's market value at the close, after removing
          money put in or taken out that day; the % is that P&amp;L over the previous close's value plus that day's purchases. A week
          (Monday–Sunday, only the days in the chosen year) or a month is the same over the whole period: its P&amp;L is the change
          from the previous period's last close, and its base is that closing value plus everything bought during the period. Holdings are
          rebuilt from your transactions and priced from Market Data's history (trades count at the price actually paid
          or received, transfers between accounts at the day's close, splits neutralised). Dividends and interest are not
          part of it. The € and % rankings differ because the account's size changes through the year. Days where a trade
          was at a price far from the stored close — a sign the price history carries an adjustment the ledger lacks —
          are left out (a week or month containing such a day is left out whole) and listed under the tables. The
          <b> Price P&amp;L</b> card is the sum of the P&amp;L of the periods measured: price moves only, so it is not the
          account's full return (dividends, interest and fees are not in it), and periods that are left out are not in it either.
        </Note>
        <Note>
          <b>Stress Test</b> follows the account preset and has two what-ifs — not forecasts, with every assumption
          shown and editable. <b>Rate shock</b>: enter a rate change in percentage points and a period in months; it
          shows the price impact, the income impact over the period, and the total, per account, per asset type and
          per security. Bonds, T-bills and bond funds move by −duration × the rate change (T-bills use their time to
          maturity; bond funds their stored duration); stocks and equity funds react by an assumed %-per-point
          sensitivity by sector (e.g. utilities and real estate fall more than energy; financials gain a little), using
          a fund's look-through sector weights when known; gold, other commodities and crypto have their own
          assumptions. Bonds maturing inside the period are rolled at the new rate, which is where income changes.
          <b>Historical crash replay</b> applies the global financial crisis, the Greek/euro-area debt crisis, Covid,
          the 2022 rate shock, or a window you define, to what you hold today. A holding that existed then uses its own
          prices; one that didn't borrows from the index it tracks (S&amp;P 500, Nasdaq 100, Germany 40 for Europe,
          FTSE ATHEX, gold miners, or a stated blend for world funds), from the median of that sector's stocks, or from
          similar securities that did exist; bonds without history use duration × an assumed yield change; and as a last
          resort a rough, editable round-number return. Each row shows which it used, and a coverage bar shows how much of
          the portfolio rests on each. Returns are in euros at the window's own exchange rates; dividends and sovereign
          credit events are not modelled.
        </Note>
        <Note>
          <b>TWR/MWR</b> measures the selected lookback (3M–10Y) both ways. <b>TWR</b> is the time-weighted return;
          the <b>MWR (window)</b> card is your money-weighted return over that same window, and <b>MWR / XIRR
          (Annualised)</b> expresses it as a yearly rate (identical for a 1-year window; for 3M/6M it extrapolates, so
          read it with caution). The windowed MWR opens with the portfolio's value at the window's start — rebuilt
          from past trades, prices, FX and pension balances, since Oikos stores no value history — then every
          deposit, withdrawal and income flow after it, ending at today's value. <b>MWR / XIRR (All-time)</b> still
          uses every recorded cash flow regardless of the lookback. Only real external flows count: buys, expenses
          and incoming share transfers put money in; sales, dividends, interest, capital returns and outgoing
          transfers take it out; for a Pension account (which holds a balance, not securities) a contribution puts
          money in and a withdrawal takes it out, while its interest is return. Cash moved in and out of a
          brokerage account, and dividends reinvested into the same holding, are not flows. <b>Cash Flow Detail
          (MWR inputs)</b> shows exactly these — for the selected window (with the opening and current portfolio
          value rows) or all time.
        </Note>
        <Note>
          <b>P&amp;L</b>'s "P&amp;L (DTD/YTD/etc.)" KPI tile always shows its Market/FX breakdown (e.g. "Mkt: -€150.00
          FX: €60.00"), for every window from D to All and for From–To — the <b>Show Market / FX Split</b> checkbox
          only controls whether the Market/FX columns appear in the account, security and drill-down tables below it. The
          breakdown sits on its own line below the P&amp;L %. <b>Market</b> is the window's gain in each security's
          own currency (its value change minus the money put in or taken out, all in that currency), converted at
          today's rate; <b>FX</b> is the rest of the P&amp;L, so Market + FX always equals the P&amp;L figure itself.
          Each trade, dividend or transfer is converted to EUR at the FX rate of its date — or, on a day with no
          stored rate (a weekend or holiday), at the last rate before it. For a position sold during the window, the
          market part here is converted at today's rate, while Currency Detail → FX Effect uses the sale day's rate, so
          the two can split such a position slightly differently (the P&amp;L is the same).
        </Note>
        <Note>
          <b>P&amp;L</b>'s KPI row and, once you drill into one account, its "Totals:" row both carry a{' '}
          <b>VaR 95% (daily)</b> figure — the same Value at Risk calculation as <b>Risk Metrics</b> below (historical
          daily returns, 95% confidence, 3-year lookback), scoped to the whole portfolio in the KPI row and to just
          that one account once drilled in. Shown as a % and a EUR amount, e.g. "-0.80% · €900" — on a typical day,
          there's only a 5% chance of losing more than that.
        </Note>
        <Note>
          <b>Benchmark</b>'s "Compare vs" is a set of removable chips, not a single dropdown — add as many market
          indexes and/or other accounts as you like via <b>+ Add comparison…</b>, freely mixing both kinds. Each
          comparison gets its own color-coded line on the chart and its own return % card, all indexed to 100 at
          the same start date as your portfolio. Lookback runs YTD/3M/6M/1Y/2Y/3Y/5Y/10Y/All, clamped to whenever the
          account scope actually started investing — <b>All</b> means "since inception," not further back. If a comparison has fewer prices than the
          lookback, every line starts on the latest first price among them (a note says which line set it), so all lines and returns cover the same period.
        </Note>
        <Note>
          <b>Total return</b> (tick box on the Benchmark tab, here and on a security's own Benchmark tab) adds the <b>distributions back</b>, from the Dividends data: each amount per share is added to the price on its ex-date and reinvested there, for every line — securities and accounts alike (for an account, the distributions of what it held the day before). Without it, a distributing fund (IUHE, AETF, EXVM…) is compared on price only and trails an accumulating one by roughly its yield every year; with it the two are on the same footing. Each card says how many distributions were added to its line. A market index has none in the data and stays a price index, so compare a fund with a <i>total-return</i> index if you have one. It is only as good as the Dividends data — a missing distribution is missing here, and a price series that already includes its distributions would be counted twice.
        </Note>
        <Note>
          The <b>portfolio</b> line reflects what you actually held on each day in the window — reconstructed from
          your transaction history and priced day-by-day (a missing quote falls back to the latest one available)
          — not today's holdings projected backward. A security you've since sold still counts for the real return
          it earned while you held it, and one bought recently only starts contributing from the day after you
          bought it; a long lookback can look very different from a short one as a result, since it's now showing
          real history — including any past position that did badly and has since been sold — rather than an
          extrapolation of today's portfolio.
        </Note>
        <Note>
          <b>P&amp;L</b>'s per-account drill-down has its own <b>📊 Benchmark</b> button, opening a YTD-by-default
          performance chart for just that account — same multi-comparison "Compare vs" as the standalone Benchmark
          tab, so you can measure a single account against a market index or against another one of your own
          accounts without leaving the drill-down.
        </Note>
        <Note>
          The drill-down's <b>YOC %</b> (Yield on Cost) column is trailing-12-month dividend/staking income
          divided by cost basis — units that simply <b>arrived</b> in the account (a crypto wallet transfer-in, a
          position moved from another broker) never count as income, only real <b>Dividend</b>/<b>Reinvest</b>{' '}
          events do. A position built <i>entirely</i> from reinvested income with no direct purchase (e.g. a
          crypto reward with no corresponding buy) can still show ~100% — its cost basis and its income are the
          same event, which is mathematically correct but not a meaningful yield figure for that edge case.
        </Note>
        <Note>
          <b>Dividend Tracker → Forecast</b> has a period selector — <b>Till EOY</b>, <b>Next 6 Months</b>, or{' '}
          <b>Next 12 Months</b> — that bounds the projected total, monthly chart, and per-security table to real
          expected payment dates within that window (not a pro-rata slice of the annual rate), so a security due
          to pay outside the window simply doesn't show up. Each row also shows its full annualized rate
          alongside the period amount for reference. <b>YOC of dividend payers</b> is a full year's income over what those securities cost, regardless of period; holdings without a dividend are not counted,
          and "Upcoming payments (next 3 months)" is a separate, fixed near-term view unaffected by the selector.
          A dividend already declared in the security's dividend history (Security → Dividends) but not yet paid
          is forecast at its own amount and pay date, and later payments are projected from it. Where the provider
          gives no rate or yield, the annual amount comes from the security's own last 12 months of dividends
          (Basis <b>Div History</b>); a missing frequency comes from the payments of the past year when the history
          covers a full year, otherwise from another listing of the same ISIN, otherwise Quarterly is assumed.
        </Note>
        <Note>
          The forecast uses the same sources as the Dashboard's <b>Dividend Payment</b> alerts, and <b>Upcoming payments</b> shows
          each one's <b>Status</b>: <i>Confirmed (IB)</i> (Interactive Brokers' dividend accruals, after the ex-date),{' '}
          <i>Announced</i> (a dividend with a pay date in the security's Dividends tab), <i>Ex-date announced</i> (only the next
          ex-date is known; the amount is estimated, and a pay date marked <i>(est.)</i> is the ex-date plus the usual gap), and{' '}
          <i>Expected</i> (projected). A pay date equal to the ex-date is not taken as a pay date. A security whose ex-dates of the
          last three years did not keep to its frequency pays at irregular times: its projected payments still count in the
          period and yearly totals and the monthly chart (and in the Cash Flow Forecast), since a dividend is still likely,
          but their dates are only a guess — the per-security table marks them <i>irregular</i>, and they are left out of
          Upcoming payments and the alerts until a dividend is announced.
        </Note>
        <Note>
          <b>Dividends paid in units.</b> Some dividends come as new units or shares instead of cash: a fund that
          distributes in units, a standing reinvestment plan, or a scrip option you take for one dividend. Set
          <b> Dividends Paid As → Units</b> on the security (Security → Setup) when that is how all its dividends come,
          or set <b>Paid As</b> on a single row of Security → Dividends for one dividend (Default follows the
          security). The Dividend Tracker still counts them as income, tagged <b>units</b>, with the units part shown
          under the projected total; the Cash Flow Forecast leaves them out, since no cash arrives. When one is paid,
          book it on Security → Corporate Actions → Dividend with <b>Paid as: Units</b> and the reinvestment price
          (e.g. the fund's NAV on the pay date): each account gets a <b>Reinvest</b> entry — new units = net amount ÷
          price, its amount the net value reinvested (the new units' cost), any withholding as tax — and no cash
          transaction. Paid As stays the same on the Dividends row and the corporate action; switching it on either
          re-books the transactions (cash Dividends with their cash transactions ⇄ Reinvest entries). A cash
          transaction already reconciled with a bank statement blocks the switch.
        </Note>
        <Note>
          <b>Savings</b> has the same Actual/Forecast/Recommendations structure as Dividend Tracker. <b>Actual</b>{' '}
          has its own period selector, scoping interest/principal/YOC%/APY% to that window; the "Detail for Last
          Interest Period" table below it always shows each account's most recent real interest period,
          regardless of the selected period — both are always based on real transaction history, never a manual
          rate schedule. <b>Forecast</b> (Till EOY / Next 6 Months / Next 12 Months) projects each account's future
          interest: an account with a manually-defined rate schedule (Static Data → Accounts → %) uses that
          balance-tiered rate, anchored to the account's own real posting cadence where one is known. When the bank changes its rate, <b>add</b> a new
          schedule with the date it starts and keep the old one: each day earns the rate valid on that day, on that day's balance. Otherwise it
          compounds the current balance forward at the last real period's APY% and payment cadence — the same
          logic (and the same numbers) also feeds Cash Flow Forecast's Expected Interest Income.{' '}
          <b>Recommendations</b> ranks your savings accounts the same way — a manually-defined rate schedule's
          blended rate where one exists, otherwise last real period APY% — and flags idle balances sitting in
          0%-yield Cash/Checking accounts, estimating the annual gain from moving them into your best-performing
          savings account in the same currency — there's no external market of savings accounts to recommend
          opening, only what you already have. Every ranked account (and every Idle Cash Opportunities target)
          also shows its institution's credit <b>Rating</b> — the most conservative of Moody's/S&amp;P/Fitch,
          wherever set on Static Data → Institutions: green if Investment Grade, red if not, "Unrated" (grey) if no
          agency has rated it at all. Ranking still sorts purely by yield — the app surfaces the rating rather than
          silently re-ranking by it, since how much risk to accept for extra yield is a personal call.
        </Note>
        <Note>
          In the Performance tab, security names in the <b>Top 15 Gainers/Losers</b> tables link to that
          security's Security Detail page, same as every other securities table in the app.
        </Note>
        <Note>
          <b>1Y/3Y/5Y/10Y</b> (P&amp;L and Performance both) are computed on demand — selecting one fetches just that
          window from its own endpoint instead of adding a 7th+ variant to the main P&amp;L query, which already
          computes six windows at once and is kept live-refetched. D/W/M/Q/YTD/All-Time load exactly as before,
          unaffected either way.
        </Note>
        <Note>
          <b>View: By Account / By Security.</b> P&amp;L opens by account: one row per account, click one for its securities. <b>By Security</b> lists each
          security once, totalled over every account that holds it: quantity, value, P&amp;L, Market / FX, unrealized and realized all add up, P&amp;L % is against
          the combined value, Unrealized % against the combined cost, and YOC is weighted by each account's cost. A security held in more than one account shows
          how many and lists them under it, one row each with the same columns; the arrow folds them. A security held in one account names it. Click an account
          name to open that account's positions, and <b>← All Securities</b> to come back. <b>Show Closed Positions</b> also lists securities no longer held
          (with their realized P&amp;L). The choice is remembered.
        </Note>
        <Note>
          <b>Realized %</b> (the column next to Realized, the account Totals and the Realized P&amp;L card) is the realized gain or loss <b>per euro of cost sold</b>:
          the realized P&amp;L against everything ever paid in for the position (buys, fees, transfers in) less the cost of what is still held — the way brokers and
          tax statements work out a realized gain %. Like Realized it is all-time, whatever the window. With repeated trades in the same position each purchase counts,
          so it reads as the <b>average return per trade</b>, not the share of your money gained or lost. For example, ten trades of €30k each, bought and sold
          one after the other, add up to €300k of cost sold, so a €30k loss is <b>−10%</b> — although the most at stake at once was €30k, and all of it was lost. For how much of the money you put in was gained or lost,
          use <b>TWR/MWR</b>: its money-weighted return counts every euro in and out, with its date.
          Realized also counts dividends and interest, so a position never sold — with only income realized — has no cost sold and shows <b>—</b>; so does the odd
          position whose cost sold comes out negative (a transfer or corporate action without its cost). A total is weighted by each position's cost sold. On CFDs and
          other leveraged positions the cost is the full exposure, not the margin put up, so their Realized % is small next to what was actually at stake.
        </Note>
        <Note>
          In the P&amp;L tab, <b>P&amp;L %</b> and <b>Unrealized %</b> are separate, sortable columns at both the
          account and security level, available for every window (D/W/M/Q/YTD/All), shown to two decimal places.
          A fee-free, same-security
          transfer between your own accounts (see Investments → Transfer) keeps <b>P&amp;L %</b> flat for both
          accounts on the transfer date — but <b>Unrealized %</b> relocates: it drops to zero for the source
          account and appears in the destination, reflecting the position's whole accrued history rather than
          new gain or loss. A transfer fee or a cross-security conversion, by contrast, does create real, new
          gain or loss.
        </Note>
        <Note>
          In an account's security drill-down, the <b>Price</b> column is directly editable — type a value and
          press Enter to save it as today's price for that security. This upserts today's row in{' '}
          <b>Historical_Prices</b>, the same table automatic price downloads write to, so it's a same-day
          override rather than a permanent edit: the next automatic refresh overwrites it again. Useful for
          illiquid or manually-tracked securities where you already know today's real price ahead of the next
          scheduled download.
        </Note>

        <H3>🧾 Investment Tax</H3>
        <P>
          Capital gains (by method), dividend income tax, and tax-loss harvesting candidates — based on the tax
          category rules configured in Static Data.
        </P>
        <Note>
          All three cost-basis methods — <b>WAC</b>, <b>FIFO</b>, and <b>LIFO</b> — correctly handle margin/short
          positions and positions that were fully closed and later reopened: cost basis is tracked per lot
          (FIFO/LIFO) or as a running average that resets at zero (WAC), so units sold off long ago never blend
          into the cost basis of a position rebuilt from scratch.
        </Note>
        <Note>
          On both <b>Capital Gains</b> and <b>Interest &amp; Dividend Income</b>, the KPI tiles at the top jump to
          and briefly highlight the section that number is built from — <b>Exempt Net G/L</b> also expands the
          (collapsed by default) Tax-Exempt Sales section on the way there.
        </Note>
        <Note>
          <b>Tax-Loss Harvesting</b> lists the positions you hold at an unrealized loss, grouped by tax category, because a loss only helps against gains of its own taxable category (crypto against crypto, FX Spot against FX Spot…).
          Positions in categories whose gains are exempt (Local Listed, UCITS, foreign listed shares…) are set apart under <i>No tax value</i> — selling them at a loss offsets nothing — and left out of the totals. For each taxable
          category the table shows the loss on offer, the gains realised so far in the tax year (using the cost-basis method chosen above), what is left to offset, and the most tax it could save: the loss, up to those gains, times the
          rate. For Crypto the gain left is the Crypto tab's, after the losses already carried forward — so more crypto losses only add to that pile unless this year has crypto gains. Click a category to list just its positions.
        </Note>
        <Note>
          <b>Crypto</b> does what the <a className="text-blue-600 hover:underline" href="https://taxapps.gr/el/calculators/crypto-tax" target="_blank" rel="noreferrer">TaxApps.gr crypto tax calculator</a> asks you to do by hand,
          from your ledger. For the tax year it pools every wallet and account into one FIFO (or LIFO) queue per coin — Greek tax counts what you disposed of, not where it sat — and leaves out moves between your own
          wallets (the same coin out and in within a few days, allowing for the network fee), so its figures can differ from the Capital Gains tab, which works account by account. Sales, swaps for another coin and
          spending crypto are disposals; fees are inside the cost and the proceeds. It shows the proceeds, the cost and the result; the <b>loss carry-forward</b> — a loss offsets gains for the next five years, oldest first, with
          a year-by-year table of what is used, taxed and still to come; the <b>tax</b> at the rate of the <i>Crypto</i> tax category (Static Data → Tax Categories) or one you type, after an optional yearly exemption; the
          <b>Form E1</b> figures for codes 743 (spent buying crypto), 865–866 (gain) and 781–782 (invested capital returned); and the <b>rewards</b> received (staking, earn), taxed as income when received, with the tax at your
          category's income rate and an estimate on the Greek progressive scale (the calculator's view of mining, staking and lending) — <i>Rewards are income when received</i> switches that off if staking is not
          income until you sell (the rewards then cost nothing, so the whole value is gain when sold). Each disposal row shows its account, and clicking it opens the sale and the lots it used (when and where they were
          acquired, bought or rewarded, how much of each, the cost); a tiny sale is usually dust left in a wallet after a transfer. Cryptocurrency appears only here, not on the Capital Gains tab. Tick the accounts to include — a CFD account such as Capital.com can be left out — and
          set <i>Losses count from</i> if gains were not taxed in the earlier years. Whether, from when and how crypto gains are taxed (and whether there is a yearly exemption, and swaps) is still moving in Greece:
          treat it as an estimate and check it with your accountant.
        </Note>
        <Note>
          <b>Export PDF (All Expanded)</b>, top-right, produces one document covering all four sub-tabs (Capital
          Gains, Interest &amp; Dividend Income, Crypto, Tax-Loss Harvesting) with every row and section forced open —
          regardless of what's currently expanded or collapsed on screen. It opens your browser's own print
          dialog; choose <b>Save as PDF</b> there to get the file. A security or payee with an unusually large
          number of small transactions (e.g. many tiny dividend-reinvestment buys) stays collapsed in the
          export — its total still shows, flagged with a red <b>"too many to list"</b> note — since listing
          every row would flood the document for little benefit.
        </Note>

        <H3>🔍 Securities Analysis</H3>
        <P>Four sub-tabs: Price Changes, Volatility, Investment Signals (risk/reward, Sharpe ratio), and Portfolio Action Signals.</P>
        <Note>
          <b>Portfolio Action Signals</b> is a full ag-Grid table — click a column header to sort, drag headers to
          reorder them, and use the <b>Columns</b> button to show/hide any of them (your layout is saved and
          follows you across devices, same as every other customizable grid in Oikos). Beyond the buy/sell signals
          themselves, it also carries every field from a security's own Overview tab: Symbol, Type, Industry,
          Currency, Exchange; Shares Held, Cost Basis, Avg Cost/Share, Realized P&amp;L; and the full Quote panel
          (Open, Prev Close, Day High/Low, 52-Week High/Low, Volume, Avg Volume, P/E, Market Cap, Ann Div/Share,
          Ex-Div Date, Change/% Change) — most hidden by default to keep the table readable, but a click away via
          Columns. A closed-out security (0 shares held) shows dimmed rather than removed from the list. Shares
          Held/Cost Basis/Realized P&amp;L reflect any transaction you just saved immediately, not after a delay.
        </Note>
        <Note>
          <b>Action</b> turns the whole grid into one verdict — <i>Add / Hold / Reduce / Sell</i> for positions you hold, <i>Buy / Watch / Avoid</i> for those you don't — from points for the trend (regime, MA200, MA50/MA200 direction, crosses, trailing stop), momentum and Sharpe, fair value, analyst target and view, F-Score and Z-Zone; <b>Action Score</b> is the total and <b>Why</b> (hidden by default, also a tooltip) lists every factor. A triggered trailing stop or a Death Cross never reads as a buy. To keep it from flapping, the scheduler works it out from the 5-day average of the score, and a level changes only after the average passes a cut by a full point and stays there three days (so <b>Action Score</b> is that average); a held security that moves between <i>Reduce / Sell</i>, <i>Hold</i> and <i>Add</i> raises an <b>Action Change</b> alert on the Dashboard (its own <b>Action</b> group, so it can be shown, hidden or sent to Telegram separately from Signals). Securities with no trend or valuation data, such as Treasury bills, show no verdict. A fair value more than ±100% from the price is ignored (the reasons say so), and every refresh logs the scores so the verdict can be back-tested as history builds up (<code>python -m data.action_backtest</code>) — a first test of the price-driven points found no edge over VWCE, so treat Action as a screen to look at, not a buy signal. The <b>Shortlist</b> button lists Buy candidates you do not hold, of the instrument types you tick (everything but indexes, CDs and employee options by default), with a score of at least a minimum (6 by default) and at most N per <b>Sector</b>, best first. <b>Reports → Securities Analysis → Action Backtest</b> tests the score against what prices did next — all securities, what you hold, chosen accounts or one security, against a benchmark (default set under Tools → App Settings → Benchmark, VWCE until you choose; any ETF, index or stock, or the average of what is tested, can be picked per run). Reading the result: each row is a group of cases with a similar score, and the numbers are the <i>excess</i> return over the benchmark that followed (+5 = beat it by 5 percentage points) — average / median, and the share of cases that beat it; a score that works shows better numbers in the higher rows. A <b>What this says</b> box answers it in words — comparing scores of 5 or more with scores of 1 or less, plus the ranking correlation between score and outcome (0 = no link, +0.05 or more = a usable signal, negative = high scores did worse) — and, except for a single security, <b>Best / Worst</b> lists the securities that beat or trailed the benchmark most over the horizon, with the score they typically had and have now (how many is set with <b>Show N each</b>, 10 by default). The <b>Score</b> column marks each one <b>✓ called it</b> or <b>⚠ missed</b> (highlighted): the securities are split by their typical score into a lower, a middle and an upper third, and a best performer rated in the lower third, or a worst one rated in the upper third, is a miss — the score would have steered you wrong. Trust the median over the average: a few huge winners (crypto, small caps) lift the average. It is a rules-based screen to review, not advice, and runs alongside the Final Signal and its Signal Change alerts.
        </Note>
        <Note>
          <b>MA50 Direction</b>, <b>MA200 Direction</b> and <b>MA Rising</b> show where the averages are heading — each one's change over the last week (5 trading days),
          ▲ rising, ▼ falling or ▬ flat (within ±0.05%); filter <b>MA Rising</b> (Both rising / MA50 rising / MA200 rising / Neither) to list the securities whose MA50 and/or MA200 points up.
        </Note>
        <Note>
          <b>MA Trend</b>, <b>Cross Event</b>, <b>MA50</b>/<b>MA200</b>, <b>Above MA200</b>, and <b>Trailing Stop</b>
          are trend-following signals, hidden by default except MA Trend and Trailing Stop: MA Trend is Golden
          (bullish — 50-day moving average above the 200-day) or Death (bearish — below); Cross Event is set only on
          the trading day the two actually crossed (a "golden cross" buy signal or "death cross" sell/avoid signal),
          not just the current regime; Trailing Stop triggers once price has fallen its own stop % below its
          trailing 1-year high — scaled to the security's volatility by default (hidden <b>Stop %</b>, <b>Stop Since</b> and
          <b>Stop Price</b> columns; Tools → System → App Settings → Trailing Stop), and shows since when it has been below it. The same figures appear
          on a security's own Analysis tab and its Overview/Prices tab charts (MA50/MA200 and the trailing-stop
          line as chart overlays, MA Trend/Trailing Stop as badges above the chart).
        </Note>
        <Note>
          <b>Math Signal</b> (STRONG BUY/BUY/HOLD/WATCHLIST/SELL) comes purely from trailing risk-adjusted return —
          Sharpe Ratio and a quality score blending 1-month/1-quarter/1-year price change — with no awareness of
          trend. <b>Final Signal</b> combines it with the Analyst View and Upside % (e.g. "🔥 HIGH CONVICTION BUY"
          needs a Math BUY, an analyst "buy"/"strong buy" rating, and &gt;20% upside to target) — <b>except</b> when
          MA Trend is Death or Trailing Stop has triggered, in which case Final Signal shows{' '}
          <b>"⚠️ TREND BREAKDOWN (Math: Buy — &lt;reason&gt;)"</b> instead of any BUY-family label, naming which
          one fired (Death Cross, Trailing Stop, or both) — added after a security showed HIGH CONVICTION BUY
          despite its own Death Cross and triggered Trailing Stop sitting right next to it, since trailing 1-year
          return can stay positive for weeks after a sharp reversal. Math Signal's own BUY/STRONG BUY cutoffs also
          widen slightly (roughly 5-10%) once a security's last committed signal was already in the BUY family, so
          it takes a real move — not a rounding-distance wobble — to fall back out of it.
        </Note>
        <Note>
          <b>F-Score</b> and <b>Z-Score</b> are fundamentals-based, shown for stocks only (not ETFs, funds, or
          bonds — they have no financial statements) once their statements have been downloaded — a manual
          "Download Fundamentals (F-Score/Z-Score)" button on Market Data → Downloads (or Security Detail →
          Downloads for one stock), otherwise it happens automatically once a month, along with the other
          Yahoo-sourced fields. <b>F-Score</b> (Piotroski, 0-9) counts 9 fundamental
          tests across profitability, leverage/liquidity, and operating efficiency, comparing the two most recent
          fiscal years on file — higher is fundamentally stronger; a test whose inputs are missing is left out of
          both the score and the max shown after the slash (e.g. "6/8"), rather than counting as a fail. <b>Z-Score</b>{' '}
          (Altman) is a bankruptcy-risk gauge combining balance-sheet/income-statement ratios with today's market
          cap: above 2.99 is the Safe Zone, 1.81-2.99 the Grey Zone, below 1.81 the Distress Zone — shown as a dash
          when any of its 5 required inputs is missing, since unlike the F-Score's additive points it has no partial
          credit. This is the original formula for public manufacturing companies; treat it with more caution for
          financials, utilities, and other asset-light or heavily-regulated sectors it wasn't designed around.
        </Note>

        <H3>🧾 Tax Report and entity-level tax</H3>
        <Note>
          <b>Account Preset for the whole Investment Tax report.</b> The preset bar above its sub-tabs limits Capital Gains, Interest &amp; Dividend Income, Crypto, Tax-Loss Harvesting
          and the printable export to a saved set of accounts — one person's accounts, a company, a trust — instead of everything. It uses the <b>same presets as Net Worth</b> (interest and dividends come from
          bank and brokerage accounts alike); it remembers its own selection, separate from the other reports, and a banner reminds you when the figures cover only part of your accounts.
        </Note>
        <Note>
          <b>Tax Report</b> (the first Investment Tax sub-tab) gathers the year's figures in the order a tax return asks for them — it prepares the return, it is not the return itself: securities capital gains by tax category (crypto excluded), cryptocurrency,
          dividends, interest including bank interest, and an estimate of the tax. Each line carries the <b>form code</b> where it goes. The codes follow your <b>Country of Usage</b>
          (Tools → App Settings): Greece has a built-in starting set (form E1: 743–744, 865–866, 781–782, 871–872 for losses…); for any other country the codes start empty. <b>Every code can be changed, Greece's included</b> — click
          the code (✎) and type yours; an edited code turns blue and <b>↺</b> brings back the built-in one. Changes are saved for that country and shown whenever it is the Country of Usage; nothing is borrowed from another country. <b>Interest in Greece (E1, Table 4Δ1).</b> With Greece as the Country of Usage, interest on bonds and deposits is reported gross by where it comes from — <b>667–668</b> from a Greek source (Greek corporate bonds, Greek bank deposits), <b>669–670</b> from abroad (foreign corporate or government bonds) — and tax-exempt interest (Greek government bonds and T-bills, the securities marked tax-exempt in Static Data) goes to Table 6, <b>659–660</b>. A security's source is where its issuer is registered — the ISIN prefix — else the Country set on the security in Static Data, else its issuer's country, else the country of the institution holding it; a category with both sources becomes two lines. The tax withheld is reported by who withheld it: <b>675–676</b> by the Greek issuer or bank on Greek-source interest, <b>677–678</b> by a Greek bank or custodian on interest from abroad (the account's institution is Greek by its BIC, or its IBAN), <b>683–684</b> withheld abroad (credited against the Greek 15%; keep the broker's certificate). Where nothing was withheld there is no tax line, so the codes stay empty and the 15% is settled when the return is assessed. These are starting values — every code stays editable. <b>Dividends</b> follow the same split — gross by source (291–292 Greek companies, 295–296 foreign, tax-exempt ones 659–660) and the tax withheld by who withheld it (293–294 the Greek company, 297–298 a Greek bank or custodian on foreign dividends, 683–684 abroad) — with the 2024 and 2025 instructions as the starting values: check them against the E1 instructions of the year you file, and change any code; the ones you already typed are kept. The tax a Greek bank or custodian withholds on a foreign company's dividend goes on 297–298 only when it is about the Greek 5%; the source country's tax (Belgium 30%, Canada 25%) goes on 683–684 and is credited against 5%, never against the category's own rate. <b>Bond interest</b> follows the payment date: interest on listed corporate bonds is at 5% from 12 Apr 2025 and at 15% before it, shown as two lines. <b>Capital gains (Table 4Ε)</b> are split by where the issuer is: <b>829–830</b> for a Greek issuer (enter its tax number), <b>865–866</b> for a foreign one, <b>659–660</b> for categories whose gains are exempt, and the loss of the year on <b>871–872</b>. Losses of the last five years that are not yet offset show on <b>873–874</b> for information; set <i>Securities losses count from</i> (the first year whose losses you declared) and they come off the year's gains in the tax estimate. These codes are kept per category in Static Data → Tax Categories (Gains Code, Gains Code Foreign, Div. Code, Div. Code Foreign) and win over the built-in ones; double-click a cell there to edit it. <b>Bank and savings interest</b> follows the same rules by the country of the bank (from the institution's BIC, else the account's IBAN): a Greek bank's interest is of Greek source (667–668, with the tax it withheld at 675–676), another bank's is from abroad (669–670, withheld abroad 683–684); with banks of both kinds it is two lines. A code you typed earlier on one of these lines (for instance 595–596) is kept — click ↺ to take the built-in one. A category that has both taxable and tax-exempt dividends or interest in the year (bond interest, where some bonds are exempt and others not) is shown as <b>two lines</b> — <i>(taxable)</i> and <i>(tax-exempt)</i> — each with its own code and its own withheld-tax line. <b>Summary by code</b> at the top adds the figures up per code (gains and losses sharing a code net off; codes that differ only in the dash — 659-660, 659 ‑ 660, 659 – 660 — are one code) and opens into the figures it adds up and the accounts each total comes from. A tax-exempt line says so (<i>Bond — interest (tax-exempt)</i>). The <b>Withheld</b> column shows the tax already withheld at source on dividends and interest, and a <i>Tax withheld at source</i> section lists it as figures of their own, each with a code you can set (they start empty), to credit against the tax due. The crypto figures use what is set on the Crypto tab — including <i>Rewards are income when received</i>, the exemption, the rate, the loss start year and the accounts left out — so the two tabs agree; with rewards not taxed on receipt the rewards line is information only and stays out of the tax and the summary. Lines shown <b>for information only</b> (these, and the crypto losses still to carry forward) are shaded amber with an <i>Information only</i> badge; the estimated-tax lines carry an <i>Estimate</i> badge. <b>Export CSV</b> writes everything on the screen in one file: a row per part — the summary by code, each code by account, every figure, and every transaction behind it — with code, account, security, date, proceeds, cost, tax withheld, amount and a status column marking information-only and estimate lines. <b>Click a line</b> to see what it is made of: the accounts, then (click an account) its securities, then (click a security) the transactions — sales with their proceeds, cost and result, dividends and interest with the tax withheld — the same detail as the Capital Gains and Interest &amp; Dividend Income tabs. The estimated-tax lines and the "spent buying crypto" and "losses to carry forward" lines have no transactions of their own. Export PDF prints every line opened.
        </Note>

        <H3>🏛️ Private Funds</H3>
        <P>Private equity, venture, real-estate and other funds that call capital in stages — tracked on their own, outside Net Worth.</P>
        <Note>
          The <b>Private Funds</b> tab of Reports lists each fund with what you committed, what has been <b>paid in</b>, what is still <b>unfunded</b>, its latest <b>NAV</b>, what has been <b>distributed</b>,
          and the usual measures: <b>DPI</b> (distributions ÷ paid-in), <b>RVPI</b> (NAV ÷ paid-in), <b>TVPI</b> (their sum) and the <b>IRR</b> of the dated cash flows. Open a fund to add its events:
          capital calls, distributions and NAV statements, each with a date and amount; a call dated in the future is an <b>expected call</b>, counted as unfunded until it happens.
          An <b>alert</b> (type <i>Fund capital call</i>, in the Events group, 14 days ahead) warns before an expected call falls due. Funds are not part of Net Worth or the investment reports — they are
          valued on the NAV you enter, not on a market price.
        </Note>
        <Note>
          Two charts above the list cover the active funds quarter by quarter: <b>Capital calls</b> by fund (paler bars: calls announced for a
          future date) with the dashed <b>uncalled commitment</b> line, and <b>Distributions</b> by fund with the dashed line of everything
          distributed to date. A fund's commitment counts from its first entry. Amounts in EUR at the latest rate.
        </Note>

        <H3>🏷️ Asset Values</H3>
        <P>
          Your homes, vehicles and other assets (accounts of the type Real Estate, Vehicle or Asset) at the value they have in Net Worth, with the day each was last checked. For admins only.
          An <b>alert</b> on the Dashboard (Events group) reminds you when one was not checked for 12 months; change that in Tools → System → App Settings → <b>Asset Values</b>, or for one asset in its <b>Settings</b>.
          Nothing changes until you accept it: a new value is entered in the account as a <b>Balance Adjustment</b>, which is not income or spending and can be undone in Tools → Database → <b>Change History</b>.
          In the <b>Settings</b> of an asset you can choose a <b>category when the value falls</b>. The entry of a lower value then gets it and counts as a cost in Income &amp; Expense; Net Worth is the same either way.
          It makes sense for what wears out with use (a car, a yacht, equipment: for example Automobile : Depreciation), and less for homes, watches, jewellery or art, whose value follows the market.
        </P>
        <P>
          <b>Real estate</b> — press <b>Check value</b> and type the value from your latest property tax statement (ENFIA in Greece), or the value you prefer to use. If it is the same, <b>Value is right</b> saves only the date.
          In Settings you can also give a <b>market estimate</b>: what the home would have sold for on a date. It then follows the country's house price index (from the European Central Bank's data portal) every quarter.
          It is shown next to the value and is not counted in Net Worth. The index is for homes, so it does not suit land, nor a tax value.
        </P>
        <P>
          <b>Vehicles</b> — Oikos works out how much a vehicle loses a year from its past values and, a year after the last check, suggests a new one: press <b>Use this value</b> to accept it. You can set the percentage yourself.
          <b>Check prices</b> gives a better figure: save a link to a search for similar ones in Settings, open it, and type three to five of the prices asked. Oikos takes the middle one less 10%, since prices asked are usually above prices paid
          (change the percentage in Settings). The next suggestions start from there. <b>Other assets</b>, such as a watch, work the same but get no suggestion unless you give a yearly percentage.
        </P>

        <H3>🏠 Home Inventory</H3>
        <P>
          Your belongings, for an insurance claim or a repair: what they are, the property and the room, price, cost to replace, serial number and the end of the warranty, with receipts and photos. For admins only, and not part of Net Worth.
        </P>
        <Note>
          An item can be linked to the <b>transaction that paid for it</b>: find the purchase in the item's window, and its date and price are filled in and its receipts shown. The link is optional, for gifts and older things,
          and one purchase can have several items. An <b>alert</b> on the Dashboard (Events group) says when a warranty ends within 30 days. When you no longer have an item, change its <b>status</b> (sold, given away, lost, discarded)
          instead of deleting it: it leaves the totals, and <b>Show items no longer owned</b> still lists it.
        </Note>
        <P>
          <b>Bought in instalments?</b> Link any one of them. When their descriptions are numbered, such as <i>Watch - 01/24</i>, Oikos fills in the price of them all, those still to come included, and shows the calculation under Price:
          24 × €10.00 = €240.00. Instalments that are not in Oikos are counted at the usual amount. A price you already gave is not changed; <b>Use as price</b> takes the total instead. If the order had other products too, type the price of this one.
        </P>

        <P>
          <b>Property</b> is the home, holiday house or storage unit an item is in, and <b>Room</b> the room there; both suggest the names you used before. Choose a property above the list to see only its items and its rooms.
          With more than one property, a table shows how many items each has, what you paid and what replacing them would cost, for example to insure each home for the right amount. Click a property in it to see only that one, and again to see them all.
          If you wrote both in one field before, such as <i>Home - Kitchen</i>, they were separated for you; a place without <i> - </i> is now the property, so move it to Room if it was one.
        </P>
        <P>
          <b>Shop prices</b> — give an item a <b>link to a shop that sells it</b> to keep its cost to replace up to date. Where the shop's terms do not forbid it, which for now means Plaisio, Oikos reads the price once a month (Tools → Scheduled Tasks → <i>Asset Values and Shop Prices</i>)
          or when you press <b>Read the price</b>. A new price waits above the list, with an alert on the Dashboard: <b>Use</b> it as the cost to replace, or <b>Keep old</b>. For any other shop Oikos reminds you once a year to open the link and type the price you see.
          The item's window lists the prices found before.
        </P>
        <P>
          Click a <b>column header</b> to sort by it, and use the filter icon in the header to filter, for example a price above 500, a purchase date before 2020, or items <b>Without a receipt</b>. You can combine filters, and the totals at the top follow them.
          Your sorting and column filters are kept for next time; <b>Clear Filters</b> removes the filters. <b>Columns</b> shows or hides columns, including Status and Notes. On a phone, use the search box, the property, room and kind lists and <b>Sort</b>.
        </P>

        <H3>🏖️ Financial Planning</H3>
        <P>A Retirement Planner, goals tracking, a FIRE (Financial Independence) calculator, and loan amortization schedules.</P>
        <Note>
          <b>Retirement Planner</b> projects your money to the age you plan to (90 by default) and asks whether it lasts. It opens pre-filled from your data — what you hold in
          cash and savings, investments (with their cost basis) and pension accounts, what you saved and spent over the last 12 months, and your portfolio's own volatility —
          and every number can be changed; under <b>What you have today</b> an <b>Account Preset</b> — the same presets as the Net Worth report — takes the amounts from just those accounts. You set the <b>year of birth</b>, <b>retirement age</b> (the statutory age of your Country of Usage by default — 67 in Greece), what you <b>save</b> until then (into
          investments, cash and pension pots, with a yearly increase), your <b>spending</b> in retirement, the <b>income</b> that arrives (state and occupational pensions, a pension
          from another EU country, rent — each with the age it starts, how it is indexed and how it is taxed — plus one-off sums such as an inheritance), the <b>returns</b> before and after
          retiring, their volatility, and <b>inflation</b>. Everything is in today's euros, with the year-by-year table switchable to nominal.
        </Note>
        <Note>
          <b>Reading it.</b> The banner answers the question: the share of 1,000 simulated market paths (random yearly returns around your expected return) in which the money lasts to the planning
          age, against your <b>target</b> (80% by default) — <i>on track</i>, <i>close</i> or <i>not on track</i>. Below it: what you will have at retirement, what the plan <i>needs</i> if every
          year returned exactly the expected return (so it can say "surplus" while the chance is under target — a poor run of returns early in retirement is what does the damage), and how long the money
          lasts. The fan chart shows the middle 80% of outcomes by age against the straight-line projection; the next chart the chance the money is still there at each age; the third where each year
          of retirement is paid from (pensions after tax, cash, investments, pension pots) against spending. <b>How could it be fixed?</b> works out, each on its own, the extra monthly saving, the later
          retirement age or the spending cut that reaches the target, and the capital you would want at retirement for it. <b>What if…</b> compares the plan with variants — retiring two years
          earlier or later, saving or spending more or less, lower returns, higher inflation, living longer, no pensions — side by side.
        </Note>
        <Note>
          <b>Saved plans.</b> <b>Save as new…</b> keeps the plan on screen under a name; the first one saved is the <b>base</b> and opens by default (<b>Make base</b> changes it). Open another to compare:
          once there are two, a <b>Saved scenarios</b> table lines them all up. <b>Reset to my data</b> rebuilds the starting point from your accounts.
        </Note>
        <Note>
          <b>Country rules.</b> The planner follows the <b>Country of Usage</b> setting (Tools → App Settings), the same one Local Market Watch uses. Greece has a built-in profile; for any other country the retirement age starts at its statutory age and taxes start at zero, with a warning until you enter the rates — nothing is borrowed from another country. A plan keeps the rules it was saved with, and says so (with a button to switch) if your country is now different. The Greek profile fills the <b>Tax rules</b> section, and every figure is editable: the income-tax scale and the employee / pensioner credit (applied to pensions, with the
          6% health contribution taken first), tax on dividends, interest and gains from securities (0% on gains from listed shares and ETFs by default — some sources say 15% since 2022, so check),
          pension-pot withdrawals (a flat rate or the scale; drawn gradually or paid out as a lump sum at retirement), and the order the pots are drawn in. By default the scale and the credit are
          kept constant in real terms, as Greece adjusts them from time to time. Income tax is national, not EU-wide: for another country change the scale, credit and rates; a pension earned abroad is
          entered as its own income source, <i>withheld at source</i> if it is taxed where it is paid. Pension rights earned in several EU countries add up but each country pays and taxes its own.
          The defaults are a starting point, not tax advice. Not modelled: inflation that varies, wealth and property taxes, partner and survivor benefits, and care costs.
        </Note>
        <Note>
          <b>Loan Amortization</b>'s <b>Loan Account</b> dropdown can pre-fill Loan Amount, Annual Rate, Compounding
          Period, and Payment Schedule from one of your real Loan-type accounts instead of typing them by hand —
          pick "— Manual entry —" (the default) to model a hypothetical loan instead. A Fixed-rate loan pre-fills
          Annual Rate directly; a Variable-rate one shows its Index + Spread definition (e.g. "Euribor 12M +
          1.75%") instead, since no live index value is tracked anywhere in the app — enter the current total rate
          yourself. When the account also has Opening Date and Original Length set, Term is derived too: the
          original number of payments minus however many have already elapsed since the opening date, so what's
          shown is the schedule remaining from today, not the loan's original full length. Every pre-filled field
          can still be overridden by hand.
        </Note>
        <Note>
          Compounding Period and Payment Schedule don't have to match — the calculator uses the standard
          effective-annual-rate method to convert a nominal rate under one compounding frequency into the correct
          rate for each actual payment period, so (for example) a loan that compounds monthly but is paid
          quarterly still computes correctly. When both are left at the default "Monthly", this reduces to the
          plain rate÷12 formula the calculator always used.
        </Note>
        <Note>
          Once a real Loan Account is picked with an Original Balance set, a <b>Principal Paid</b> progress bar
          shows how much of the loan has been paid off. A <b>Payoff Date</b> KPI and a <b>Projected Payoff</b>{' '}
          chart (balance declining to zero over time) are always shown. If the account also has a{' '}
          <b>Linked Asset Account</b> set (Static Data → Accounts), an <b>Equity</b> row shows that asset's own
          value minus the remaining loan balance — e.g. a house's value minus its mortgage.
        </Note>
        <Note>
          The <b>What If…</b> panel models paying a constant extra amount every payment, or a single one-time
          lump-sum payment on a chosen date — recomputed live as you type, plotted as a second line on the same
          chart, with the new payoff date, payments saved, and interest saved shown alongside the original.
        </Note>
        <Note>
          Once a real Loan Account is picked, every schedule row gets a <b>Record</b> button that opens a small
          form — Date, Pay From (any Cash/Checking/Savings/Credit Card account), Principal, Interest, Interest
          Category, Memo — pre-filled from that row but fully editable, so a real payment that doesn't match the
          schedule exactly, or a partial pre-payment, is just as easy to record. Posting creates a genuine{' '}
          <b>Transfer</b> (Pay From → the Loan account) for the Principal amount and a separate categorized{' '}
          <b>expense</b> transaction for the Interest amount — two transactions, not one, since a single
          transaction here can't be part-transfer and part-category at once. The Interest Category defaults to
          one literally named "Loan Interest" if you have one, otherwise your first Interest-type category.
        </Note>

        <Note>
          <b>Debt Plan</b> compares ways to pay off several debts. It lists what your active loans and credit cards owe, with the rate and the monthly payment where Oikos knows them (the loan's terms, the card's rates and minimum payment);
          change any figure, untick a debt or add one by hand. With an <b>extra</b> amount every month, it shows when you would be debt-free and the interest paid with the <b>highest rate first</b> (the cheapest),
          the <b>smallest balance first</b> (the first debts go sooner), and with <b>your own payments only</b>. Once a debt is cleared, its payment goes to the next one. Rates and payments are assumed to stay the same. Nothing here changes your accounts.
        </Note>

        <H3>📋 Custom Reports</H3>
        <P>Build and save your own filtered report views.</P>
      </>
    ),
  },
  {
    id: 'static-data',
    label: 'Static Data',
    body: (
      <>
        <H2>Static Data</H2>
        <P>Master reference data, in eight tabs (Clean-up is for an Admin):</P>
        <Ul>
          <li><b>Payees</b> — who you pay/receive from; supports merging duplicates, and a <b>Set Default Categories</b> button that recomputes every payee's Default Category from its own transaction history.</li>
          <li><b>Categories</b> — the Income/Expense/Transfer/etc. taxonomy; also mergeable.</li>
          <li><b>Institutions</b> — banks, brokers, pension funds, with their credit ratings.</li>
          <li><b>Keeping credit ratings up to date</b> — in an institution's or issuer's window, <b>Last checked</b> and <b>Source</b> say when and where you
            looked. When you change a rating, <b>Changed on</b> is the day the agency changed it; the old one is kept under <b>History</b>. Two alerts help: a
            reminder when ratings were not checked for 90 days (change it in Tools → System → App Settings → <b>Credit Ratings</b>), and <b>Rating news</b> when a
            headline in News says Moody's, S&amp;P, Fitch or DBRS changed the rating or outlook of a bank you use, a share you hold or a state whose bonds you hold.
            When the headline also gives the new rating, the alert shows the change, such as <i>BB → BB+</i>: <b>Use</b> saves it with its date and a link to the article, and <b>Ignore</b> leaves the rating as it is. Open the article
            first if you are not sure: a bank and its parent company, for example, can have different ratings. DBRS is not suggested, since Oikos does not keep its ratings.
            News can miss some. Setting <b>Last checked</b> to the day of the headline or later clears the alert.</li>
          <li><b>Issuers</b> — name + Moody's/S&amp;P/Fitch credit ratings for a security's issuer (bond issuers, fund providers, etc.); link one from a security's Setup tab — for bonds, this resolves Portfolio Analysis's Bond Quality view instead of "Direct / Unrated"; for shares too, it is the rating shown in Net Worth → Credit Rating.</li>
          <li><b>Accounts</b> — the full account list with type, currency, institution, active status, and a free-form <b>Notes</b> field (account type, holders, etc.), hidden by default in the grid. A credit card also has a <b>Statement day</b> (the day of the month its balance to be paid is issued — used by credit-card payment templates), and any cash or credit-card account can be set to <b>Exclude from balance alerts</b>.</li>
          <li><b>Tax Rules</b> — tax treatment per tax category: gains (rate and tax-return codes), dividends (rate, which is also the default when a dividend is entered, and codes) and interest (Interest Tax Rate, also used for crypto rewards). Double-click a cell to edit it.</li>
          <li><b>Instrument Tax</b> — overrides mapping a security's instrument type to a tax category.</li>
        </Ul>
        <Note>
          Every tab here is a full ag-Grid table, same as Reports → Securities Analysis → Portfolio Action
          Signals — click a column header to sort, drag headers to reorder, resize by dragging a column edge,
          filter per-column, and double-click a row to edit. Your chosen sort, column order/width, and hidden
          columns all persist across visits.
        </Note>
        <Note>
          Institutions' <b>Exposure</b> and Accounts' <b>Balance</b> both come with a second, read-only "(your
          reporting currency)" column next to the plain one — hover the ⓘ on either header for what it means.
          For Brokerage/Margin/Other Investment accounts, the plain columns are misleading on their own: an
          account's raw ledger balance there tracks only a residual cash sliver (deposits/withdrawals/dividends
          netted against buys/sells), not what it's actually worth, so it can show near-zero or even negative on
          an account holding a real, substantial portfolio. The second column instead shows the current holdings
          market value (for those account types) or the plain balance converted to your reporting currency
          (everyone else), with any future-dated transactions already entered excluded — the same trustworthy
          figure the Dashboard and Net Worth use everywhere else. Positive figures show in green, negative in red.
        </Note>
        <Note>
          Editing an existing Payee, Category, Account, Institution, or Issuer has a <b>Duplicate</b> button next
          to Delete — same idea as a transaction's Duplicate: it copies every field into a new, unsaved record
          (dropping the id, which is what flips the modal from "Edit" to "New") so a similar entry doesn't need
          retyping from scratch.
        </Note>
        <Note>
          <b>Changing many transactions at once</b>: in Payees or Categories, click the number under <b># Txns</b> (or the list button at the end of the row) to see all the transactions of that payee
          or category, in every account. Each split is a line of its own, and a category includes its subcategories. Narrow the list with the search, account, category or payee, dates and
          amount, tick the lines, choose a <b>new payee</b>, a <b>new category</b> or both, and press <b>Review change</b>: it says what will change before anything does. <b>Undo</b> takes it all back.
          A line hidden by a filter is never changed, even if you ticked it before. A category changes only the ticked split; a payee belongs to the whole transaction, so it changes for all its splits, and for both
          sides of a transfer. Amounts, dates and balances stay the same, so reconciled transactions can be included. Payee rules and recurring templates are not changed: the summary says when some still use
          the old payee or category. To move everything and delete the old payee or category, use <b>Merge</b> instead. In the Cash Register, tick transactions and choose <b>Payee or Category…</b> for the same window.
          <b>Double-click</b> a line, or press its pencil, to edit the whole transaction there; your filters and ticks stay.
        </Note>
        <Note>
          <b>Clean-up</b> looks for two things. <b>Possible double payees</b>: the same name written differently (<i>Shoe Shop</i>, <i>SHOESHOP Ltd</i>), nearly the same
          spelling, or one name that is part of the other. The one used most is chosen to stay; pick the other if you prefer its name, press its transaction count to see them, then <b>Merge</b>.
          <b>Categories to check</b>: a transaction with another category than at least nine in ten of its payee's others. <b>Change</b> gives it the usual one. Many of these are meant, such as a
          present bought at the supermarket, so nothing changes by itself: <b>Not the same</b> and <b>It’s right</b> take a suggestion off the list for good, and <b>Show them again</b> at the bottom brings all of them back.
        </Note>
        <Note>
          Merging payees, here or with <b>Merge Payees</b>, also moves the payee's rules, recurring templates and what Import &amp; Reconcile learned from it. The payee that stays takes over the default category
          and note if it had none. <b>Undo</b>, or Tools → Database → Change History, brings the merged payee back with its transactions, rules and templates; a payee that had no transactions leaves nothing in the history to undo.
        </Note>
        <Note>
          Payees → <b>Set Default Categories</b> sets each payee's Default Category to whichever category its
          transactions actually use most often — a one-click bulk pass instead of editing payees one at a time.
          It asks for confirmation first, since it overwrites any Default Category already set and touches every
          payee at once. Merge Payees' preview table also shows each transaction's Category, so you can see what
          you're moving before confirming.
        </Note>
        <Note>
          A <b>Loan</b>-type account's edit modal gains a full set of extra fields, hidden for every other account
          type and cleared automatically if you switch the account away from Loan: <b>Loan Type</b> (Mortgage,
          Auto Loan, Student Loan, etc.), <b>Opening Date</b>, <b>Original Balance</b>, <b>Original Length</b>{' '}
          (value + Years/Months/Weeks), <b>Next Payment Due</b>, <b>Compounding Period</b>, <b>Payment
          Schedule</b>, <b>Interest Rate</b> — a single Fixed %, or Variable defined as an Index name (free text,
          e.g. "Euribor 12M") plus a Spread % on top, and <b>Linked Asset Account</b> (the Real Estate/Vehicle/
          Asset account the loan financed, e.g. tying a car loan to its car). All of this feeds Reports → Financial
          Planning → Loan Amortization's payoff calculations and the Dashboard's Loan Payment alert. Interest Rate
          and Linked Asset are also available as grid columns (hidden by default).
        </Note>
        <Note>
          Institutions' and Issuers' <b>Moody's/S&amp;P/Fitch</b> fields are dropdowns, not free text — both
          draw from the same underlying ratings scale, so a rating set on either always matches a real notch.
        </Note>
        <Note>
          A category's <b>Exclude from Cash Flow Forecast</b> checkbox opts it out of that report's
          statistically-detected "Projected Recurring Payments" section — useful for a category that only
          recurs when an unpredictable event happens (e.g. reimbursed medical expenses), which the
          pattern-detection algorithm otherwise mistakes for a regular bill. It has no effect on explicitly
          Scheduled Transactions or active Recurring Templates, since those reflect real, already-known future
          cash flows rather than an inferred pattern.
        </Note>
        <Note>
          A Savings or Checking account's row has a <b>% icon</b> opening its <b>Interest Rates</b> editor — enter
          the balance tiers a bank publishes (e.g. "above €50,000: 0.30%, up to €50,000: 0.15%") with the nominal
          rate and effective annual yield for each, dated by an effective-from date so a future announced rate
          change can be entered ahead of time without discarding the current schedule as history. Each schedule
          also picks a <b>Tiering Method</b>: <b>Whole Balance</b> (the entire balance earns whichever single tier
          it falls into) or <b>Marginal</b> (tax-bracket style — each portion of the balance earns its own tier's
          rate) — check the bank's own terms, since this varies by product, even within the same bank. Feeds
          Reports → Cash Flow Forecast's Expected Interest Income, in place of that account's derived-from-history
          APY% once a schedule exists for it.
        </Note>
      </>
    ),
  },
  {
    id: 'market-data',
    label: 'Market Data',
    body: (
      <>
        <H2>Market Data</H2>
        <P>Reference and price data, in eleven tabs: Currencies, Securities, Rates, Downloads (refresh from external sources), Anomalies (price data quality checks), Price Feeds (symbols whose prices fail to download), Watchlist, CAPE Ratios, Market Watch, Local Market Watch, and Alerts. The <b>Anomalies</b> tab lists every jump between two consecutive prices of a security: the price at least doubled or halved. Each jump is one row with both dates and prices, the change, the days in between and where the prices come from. <b>Held</b> marks the jumps that happened while an account held the security; they come first, because only those can affect past values. <b>Possible reason</b> says when prices are missing in between (a move over weeks looks like one jump), or when the two prices come from different sources. A jump that a <b>recorded split or reverse split</b> explains — one dated within 20 days whose ratio fits to within 15% — is hidden by default; tick <i>Show N jumps explained by a recorded split</i> to see it. A missing corporate action still shows its jump. The security's name opens its Security Detail, where the <b>Price Anomalies</b> tab shows the same list for that security, with a threshold of your choice. To remove a wrong price, select its jump and choose <i>Delete price before</i> or <i>Delete price after</i>. The view <b>Compared with your trades</b> lists your buys, sells and reinvestments whose price differs from the stored closing price of that day by more than the percentage you set (25% by default), taking recorded splits into account; it finds wrong prices that make no jump. Either of the two can be wrong: open the security to check, or select the row to delete the stored price. The view <b>Missing prices</b> lists the days you traded a security for which no closing price is stored, next to the closest stored price of that week: select the ones to add with your trade's price. Stored prices are never overwritten.</P>
        <P>The <b>Price Feeds</b> tab lists securities whose price download from Yahoo or TradingView has failed several times in a row: 3 by default, set in Tools → System → App Settings → <b>Price Feeds</b> (0 turns the pausing off; the tab then lists securities that failed 3 times). Such a security is then tried only every 6 hours instead of on every price refresh, until a download works again, which clears it from the list. For each one it shows the symbol, since when it fails, the next try, the last price stored and whether the <i>other source still works</i> (a price in the last 7 days) or there is <i>no working source</i>. Usually the symbol is wrong or the security is no longer listed: fix the Yahoo ticker or TradingView symbol in the security's Setup, or set it inactive: downloads for all securities skip the inactive ones, unless you still hold some. Changing or removing that symbol, or setting the security inactive, clears its row straight away; a changed symbol starts again from zero failures. <b>Retry now</b> downloads that security's prices from that source straight away. A refresh in which most securities fail (the source is down) counts against none of them.</P>
        <P>Below it, <b>Prices that differ from your broker</b> compares Oikos's closing price with the broker's own closing price of the same day. Each Interactive Brokers Flex fetch (Importers → Brokerage) saves IB's mark price of every stock and ETF position, as long as the Flex query includes the <b>Open Positions</b> section with Mark Price, ISIN, Listing Exchange and Report Date. Once Saxo Bank is connected (Importers → Brokerage → Saxo Bank), the Saxo Login Keep-alive job also saves Saxo's daily close of every stock, ETF and fund position for its last three trading days every 3 hours (today's only once its market has closed); and every 6 hours Oikos reads Coinbase's daily close (00:00 UTC, the same day boundary as Yahoo and TradingView) of each crypto you hold in a Coinbase account, from Coinbase's public market data. <b>Refresh broker prices</b> fetches them all now: IB's with the Flex token and Query ID saved in Importers (IB prepares a Flex statement once a day, so the day's statement is reused once fetched), Saxo's and Coinbase's. A gap of more than 0.05% is listed with both prices, the broker and its exchange, and the Yahoo ticker and TradingView symbol Oikos uses. It usually means Oikos takes the price from another exchange than the broker, so values and unrealized P&L differ: choose the symbol on the broker's exchange in the security's Setup and download its prices again, and the row clears by itself. Or press <b>Use</b> on the row to store the broker's price as the security's price for that day: it is saved with the source <i>Broker: …</i>, and the Yahoo and TradingView downloads leave it alone (a full re-download of a security's history replaces it). Positions in another currency than the security's are not compared. The daily Yahoo download also no longer counts a market that has not traded yet today (an Asian exchange at night, a fund before its price is out) as a failure: it looks back a few days first.</P>
        <P>
          Each currency has a <b>Download FX</b> switch: click its checkbox in the Currencies grid (it saves at once) or use the Edit form. When it is off the scheduled FX
          download skips the currency — for one that no longer trades, such as the Cyprus pound (CYP), which Yahoo has no rate
          for. Its stored rates stay, and Downloads → FX can still fetch that one currency on its own. New currencies start
          with it on; CYP starts off.
        </P>
        <Note>
          A currency code is a link wherever it is shown — the <b>Currencies</b> tab, the Securities grid, Investments
          holdings, the account lists in Static Data, Security Detail, and the Reports tables (Currency Exposure, Savings,
          bonds, holdings and others) — opening that currency's <b>Currency Detail</b> page, with a selector to switch
          currency. Rates there are shown in your <b>reporting currency</b> (Tools → App Settings): <b>Overview</b> has
          the rate and its inverse with the 1D / 1M / YTD / 1Y change, your exposure to the currency, its share of your
          exposure across all currencies, the effect of a 5% move, its interest-rate series under Rates, and a rate chart;
          the reporting currency's own page has no rate. <b>Prices</b> holds the rates Oikos stores for the currency
          (always against EUR, the storage base, whatever the reporting currency): chart, table with multi-row delete,{' '}
          <b>Import from File</b> and <b>Manual Entry</b> — this replaces the former Market Data → FX Prices tab; EUR,
          having no stored rates of its own, has no Prices tab. <b>Exposure</b> lists the active accounts holding the
          currency and the securities quoted in it, linking to each — by quoting currency (funds are not looked through — that is
          Portfolio Analysis → Currency Exposure; cash in Brokerage/Margin accounts isn't counted), always over all accounts. <b>FX Effect</b> shows how
          much of your P&amp;L came from the currency moving, over a period you choose (DTD, WTD, MTD, QTD, YTD, 1Y,
          3Y, 5Y, 10Y, All, or <b>From–To</b> between two dates, chosen as in the P&amp;L report). For each account/security quoted in the currency it splits the P&amp;L into <b>realized</b>{' '}
          (units sold in the period) and <b>unrealized</b> (units still held), each into a <b>market</b> part (the price
          move in the currency) and an <b>FX</b> part (the currency's move against EUR), plus income — with an
          Open / Closed filter. Average cost is carried per position in the currency and in EUR, starting from the
          position's value at the start of the period (for All, its real cost); transfers between accounts move units
          at cost and splits only change the unit count. Units sold before they are bought (a short position, as with CFDs)
          count as proceeds minus what buying them back cost, and a sale with no amount as a full loss. A position held at the start but with no price or rate that
          early is measured from its real cost and marked *. Cash in the currency is today's balance revalued at the
          rate change over the period (an estimate assuming the balance didn't change).
        </Note>
        <Note>
          The <b>Securities</b> search box matches any text field — name, ticker, ISIN, Yahoo/TradingView symbols,
          exchange, type, sector, industry, tax category, currency, analyst rating and dividend/coupon frequency —
          so "Consumer Defensive" or "ATHEX" finds securities by sector or exchange, not just by name.
        </Note>
        <Note>
          <b>Rates</b> tracks interest rates — out of the box €STR and the ECB deposit rate (ECB Data Portal), SOFR,
          EFFR and the Fed target range (NY Fed), and for the other main currencies the overnight benchmark and the policy
          rate: <b>GBP</b> SONIA and Bank Rate (Bank of England), <b>CHF</b> SARON and the SNB policy rate (Swiss National Bank),
          <b>CAD</b> CORRA and the target rate (Bank of Canada), <b>JPY</b> TONA and the BoJ basic loan rate (Bank of Japan — it
          moves with the policy rate, which is itself only a target for the call rate), <b>AUD</b> the overnight cash rate and the
          cash rate target (Reserve Bank of Australia). All are free and need no key. Each shows the current value, the last
          policy change, and one chart per currency.
          It refreshes every 2 hours (Tools → Scheduled Tasks → <b>Interest Rates</b>) or on demand from the Downloads
          tab. The same data raises <b>Dashboard insights</b> prompting a portfolio review: a policy-rate change in the
          last 14 days; an overnight rate 0.15 pp or more away from its 30-day average (unless a policy change in the
          same currency already explains it); and a <b>tracked fund lagging its rate</b>. Active alerts are also listed
          at the top of the tab.
        </Note>
        <Note>
          <b>Rates → Configure</b> makes all of this editable. <b>Rate series</b> are definitions, like securities — add
          one to follow another rate in any currency: <b>ECB</b> (an ECB Data Portal key), <b>NYFED</b> (a NY Fed Markets
          API path, optionally a field such as targetRateTo), <b>BOE</b> / <b>SNB</b> / <b>BOC</b> / <b>BOJ</b> / <b>RBA</b> (the
          central banks above — free, no key), <b>FRED</b> (a series id — the route for any other currency, e.g. SEK, NOK or NZD;
          needs a free FRED_API_KEY in the server environment) or <b>MANUAL</b> (type values in with <b>+ value</b>).
          Set a series' type to <b>Policy</b> or <b>Target Upper</b> for a rate that changes at meetings (raises a change
          alert) or <b>Overnight</b> for a daily market rate (raises a move alert); untick <b>Alerts</b> to silence one.
          <b>Tracked funds</b> compares a fund with an overnight rate compounded over the same window, annualised —
          XEON vs €STR (90 days, alert at 0.25 pp behind) is the default, but any fund can be tracked against any
          overnight series, e.g. another money-market ETF vs SOFR, each with its own window and threshold. A fund's name links to its Security Detail, and the fund picker can be narrowed by type (Stock, ETF, Bond, Market Index, …) and a ticker/name search. This check is for cash-like funds: a bond fund with a duration over 1 year moves with bond yields, not an overnight rate, so it is flagged ⚠ and its alert says the comparison isn't meaningful. A healthy
          fund trails its rate only by its fee (~0.02 pp for XEON); a bigger gap points to a stale price or a tracking problem.
        </Note>
        <Note>
          Editing an existing Security or Currency has a <b>Duplicate</b> button next to Delete, copying every
          field into a new, unsaved record. Double-clicking a row on <b>Watchlist</b> or <b>Alerts</b> opens that
          item's edit modal too (previously only the pencil icon did), and both modals now have a <b>Delete</b>{' '}
          button alongside Save, so removing one no longer means closing the modal first to find its trash icon
          in the table.
        </Note>
        <Note>
          <b>CAPE Ratios</b> shows the U.S. Shiller CAPE (cyclically adjusted P/E — S&amp;P 500 price over 10
          years of inflation-adjusted earnings) as a full 1871–present chart (switch it to <b>1Y, 3Y, 5Y, 10Y</b> or <b>All Time</b>
          with the buttons above it; the dotted line stays the long-run median) plus its current value, valuation
          zone, and percentile since 1881 — the same figures as the Dashboard's Market Valuation tile, which links
          straight here. Below it, a <b>Country CAPE Ratios</b> table: 10 countries (US excluded — Shiller_Cape
          above already covers it with far longer history) auto-import from Siblis Research's free API; anything
          outside that set (e.g. Taiwan, Turkey) has no free structured source and is entered by hand — Add/Edit/
          Delete a Country/Date/CAPE/Source snapshot, with a country filter and its own dedicated chart once at
          least two snapshots exist for it. Both auto-imports refresh monthly (Tools → Scheduled Tasks →{' '}
          <b>CAPE Ratios</b>) or on demand from the <b>Market Valuation</b> section of the Downloads tab. Treat a
          high CAPE as long-horizon valuation context, not a timing signal — it describes the next decade's
          starting base rate, not when a correction happens.
        </Note>
        <Note>
          <b>Market Watch</b> follows four indicators that together say whether a rally is healthy, each with a
          status (<b>Healthy / Watch / Warning</b>), a trend arrow, the figures and a chart, and the rule of thumb used:
          <b> Hyperscaler free cash flow</b> (Microsoft, Amazon, Alphabet, Meta, Oracle — does the capex pay back?
          good: rising; warning: persistently negative, or down more than 10% on a year ago; from Yahoo's quarterly
          cash-flow statements) · <b>Credit spreads</b> (the cost of funding; good: stable, warning: a sharp
          widening — the real ICE BofA high-yield and investment-grade spreads when a free <code>FRED_API_KEY</code>
          is set, otherwise a proxy from the high-yield and investment-grade bond ETFs relative to Treasuries) ·
          <b> 10-year Treasury</b> (the cost of capital; good: below 5% and stable; warning: how fast it rises — up 0.75 pp in about 3 months, or above 5.5% and up 0.5 pp — not the level, which meant something else in the 1990s)
          · <b>Market breadth</b> (good: more stocks taking part; warning: a few stocks holding up the index — the
          % of S&amp;P 500 stocks above their 200- and 50-day averages from TradingView, plus equal- vs cap-weight
          S&amp;P 500; if TradingView can't be reached the last good reading is shown, flagged, with a count of the 11 sector
          ETFs above their averages as a cross-check). The banner sums them up: <b>green</b> — healthy (improving together: the market has reason to
          continue); <b>amber</b> — mixed, or all four <i>worsening</i> together (moving toward their red line over the
          last 20 trading days: a late-cycle pattern, not a crisis); <b>red</b> — two or more indicators in Warning,
          the crash rules are on, and your <b>Playbook</b> (editable, shown on the tab) is displayed. Above it Oikos shows, from
          the daily log, <b>Red since</b> (the start of the red episode; red spells less than 10 trading days apart count as one),
          <b>Days out of red</b> (trading days, of the 10 the resume rule asks for) and <b>Latest resume</b> (2 months after
          Red since). Red lines: free cash flow — the five together negative in both of the last two quarters (the card shows
          the last and the previous quarter) or trailing 4 quarters below zero (amber if capex is over 90% of operating cash
          flow, or the last quarter is 10% below a year before; quarters are lined up by calendar quarter, and a sum is
          shown only when all five have that quarter — when Yahoo leaves one out, the card names it and that sum is not
          used, so a gap never turns it red); credit spreads (the card shows how many days in a row it has been red) — high yield up 0.75 pp in 20 days, or at 4.5%, or up 1.0 pp in 60
          days, or investment grade at 1.3%; 10-year — up 0.75 pp in about 3 months, or above 5.5% and up 0.5 pp; breadth — the S&amp;P 500
          within 5% of its high with under 40% of stocks above the 200-day average, or under 25% above the 50-day
          while the 200-day is under 50%. A daily indicator turns red only after 3 trading days in a row, and clears
          only once back past a margin (e.g. high yield under 4.0%), so it does not flip on and off. Two <b>context tiles</b> — the
          France–Germany 10-year spread (amber from 0.9 pp, red at 1.3 pp or +0.4 pp in 3 months; it matters for the
          playbook's French-bond step) and the equity risk premium (1/CAPE minus the 10-year real yield; red below 0)
          — need a free <code>FRED_API_KEY</code> and don't count toward the banner. The Dashboard's Insights show an
          alert only when the banner turns red (while it is red) or leaves red (for a week), and when the France
          spread is red. Each refresh is logged per day, and a <b>Recent changes</b> list shows only changes of status.
          The <b>Back-test</b> card at the bottom of the tab (button <b>Run back-test</b>, needs the FRED key; also <code>python -m data.market_watch_backtest</code>) shows how the credit and 10-year rules behaved around 2000, 2008, 2020, 2022 and March 2026, with every red spell and what the S&amp;P 500 did next. It re-runs by itself (scheduler job <b>Market Watch Back-test</b>) when a rule or threshold changes, on the first Sunday of each month, in mid February/May/August/November after earnings season, and once the daily log has six months — every run is stored with a <b>rule version</b> (a hash of the thresholds) so versions can be compared under <b>Past runs</b>; the Dashboard only mentions a <i>material</i> change (a new red spell, a crash caught or missed differently, red days moving more than 2 points). It never changes a threshold itself — it informs your decisions, it doesn't make them. Refreshed every six hours by
          the scheduler (<b>Market Watch</b> job) or with the Refresh button; the sources are free and public.
        </Note>
        <Note>
          <b>Local Market Watch</b> is the same health check for the market where you live. Choose your <b>Country of
          Usage</b> in Tools → App Settings (built in: Greece, France, Germany, Italy, Spain, the Netherlands, Portugal, the
          United Kingdom, the United States; another country is a few lines in <code>database/local_markets.py</code>) and
          the tab and the Dashboard tile follow it. Four indicators feed its banner — the <b>index trend</b>
          (benchmark index against its 52-week high and 200-day average; red: 15% or more below the high and under the
          200-day), <b>breadth</b> (share of about 20 large caps above their 200- and 50-day averages; same rule as Market
          Watch), the <b>banks</b> (equal-weight basket of the systemic banks; red: 30% or more below its high and under
          its 200-day, or 10 points behind the index over 3 months) and the <b>sovereign spread</b> (the country's 10-year yield minus Germany's, FRED monthly with a
          ~6-week lag, so a slow leg; only the euro era counts; red at 1.8 pp and still rising, or +0.5 pp in 3 months; needs the free <code>FRED_API_KEY</code>; if FRED is down for maintenance the leg keeps its last reading until the next refresh; not
          shown for Germany, the UK or the US) — plus context that doesn't: <b>liquidity</b> (the index's volume, 20 days
          against 120) and <b>your exposure to the country</b> from the Country Exposure report. The index trend and the banks count as <b>one equity indicator</b>; the banner turns red only when
          equity is in Warning <i>and</i> breadth or the sovereign spread confirms it. Same persistence as Market Watch: 3 days in a row to turn red, a margin to clear, ▼ = moving toward red, an
          editable playbook per country, a daily log and a change list, and a Dashboard alert only when the banner turns
          red or leaves red. Once the index trend or the banks are On watch they stay there until clearly back inside the amber line (2 points of drawdown, 1% above the 200-day average, 1.5 points of lag behind the index), so a reading sitting on the line does not flip back and forth. The Market Watch tab's <b>Recent changes</b> lists only the US indicators; the Local Market Watch tab lists its own. The thresholds are starting values to tune with the daily log. The <b>Back-test</b> card at the bottom of
          the tab (button <b>Run back-test</b>) tests the index-trend, bank and sovereign-spread rules — and the banner rule on
          those three (equity and sovereign for the banner) — over every major fall of the country's index, shows when each went red against the peak and how much
          more the index fell, marks a red that was merely carried over from an earlier fall, and keeps every run with its
          rule version; it re-runs by itself when a rule changes, on the first Sunday of the month and when the daily log
          reaches six months, and it never changes a threshold; a run with the same rule version and no new data is not stored.
          Breadth has no free history, so the log will test it. The exposure tile shows the <b>household</b> (all accounts) next to
          your <b>own portfolio</b> (pick a Portfolio Preset).
        </Note>
        <Note>
          <b>Telegram alerts.</b> Market Watch and Local Market Watch can message you when the banner turns red and when it
          leaves red, with the indicators in Warning and your playbook — never the daily readings. Set-up (a bot of your own, two
          lines in <code>.env</code>) and the full list of what is sent are under <b>Dashboard → Insights &amp; Alerts → Telegram alerts</b>.
        </Note>
        <P>
          Clicking a security's name (here or anywhere else it's shown as a link) opens its <b>Security Detail</b>{' '}
          page — Overview (My Holdings, Security Details, Quote at a glance), Setup, Analysis, Prices, — for
          ETFs/ETCs only — <b>Benchmark</b>, Transactions
          (with a <b>New Transaction</b> button and a Tax column for withholding tax), Price
          Anomalies, Dividends, Corporate Actions, News, Alerts, Downloads, and — for ETF/Mutual Fund securities
          only — <b>Composition</b> (that fund's own Portfolio Analysis look-through data); Stock and Bond
          securities instead get an <b>In Funds</b> tab, all for that one security.
        </P>
        <Note>
          <b>Recording a dividend</b> (Security Detail → Corporate Actions; <b>Dividend</b> is the default event type). Give the
          <b>ex-date</b> and the <b>payment date</b>: the dividend goes to every account that held the shares <i>before the ex-date</i>
          (shares bought on the ex-date itself do not get it, shares sold on it still do), and the transactions are booked on the
          payment date. A dividend the <b>Dividends</b> tab already knows (Yahoo's history, or typed there) can be picked from a list —
          the latest one not yet booked is filled in for you — or just type its ex-date to bring its pay date and amount per share.
          The two tabs are kept in step: recording a dividend writes its ex-date, pay date and amount to the Dividends tab, and editing
          a Dividends row (marked ✓ when it is booked) updates its corporate action, the amounts on its transactions and, if the pay date
          changed, their date (a cash transaction already matched in bank reconciliation keeps its date). Older dividend actions got
          their ex-date from the matching Dividends row. The cash moves in whole cents, booked the way brokers do: the gross and the
          withholding are each rounded to cents in the security's currency, then converted and rounded to cents again. When the broker's
          own booked amount is known (from an import), editing the dividend keeps that amount instead of recalculating it.
        </Note>
        <Note>
          A security's <b>Benchmark</b> tab (ETFs/ETCs only) compares that security's own price performance
          against any number of other ETFs/ETCs, Market Indexes, and/or your own Accounts (their holdings-weighted
          performance) — same "Compare vs" chip picker, indexed-to-100 chart, and return % cards as Reports → Inv.
          Performance → Benchmark, just with this one security as the base line instead of a portfolio. ETCs count
          as ETFs for the comparison picker too (e.g. "Invesco Physical Gold ETC"), so gold/commodity trackers show
          up alongside regular index ETFs, split into separate "Market Indexes" and "ETFs / ETCs" groups.
        </Note>
        <Note>
          The <b>Analysis</b> tab shows Signals (Final/Math signal, analyst view, quality score), Risk &amp;
          Volatility (Sharpe ratio plus 1M/3M/1Y/YTD annualized volatility), Price Performance (1D through 3Y and
          YTD % change), 3-Year Range, <b>Trend</b> (MA Trend, Cross Event, MA50/MA200, Above MA200, Trailing Stop —
          see Securities Analysis above for what each means), Valuation (analyst target, upside %, Fair Value
          estimate, forward dividend yield), and — stocks with cached financial statements only — a{' '}
          <b>Fundamentals</b> section with F-Score, Z-Score, and the full 9-criterion F-Score breakdown. Most of
          these are the same figures as Securities Analysis → Portfolio Action Signals / Volatility, at a glance
          without leaving the security. Shows for any security with signal data, even one you don't currently hold.
        </Note>
        <Note>
          The <b>Prices</b> tab chart overlays fixed <b>MA50</b>/<b>MA200</b> lines (blue/pink, in addition to the
          existing user-adjustable "MA Days" line) and a red trailing-stop reference line, plus a "Golden/Death
          Cross" and "Trailing Stop" badge above the chart — all seeded from price history further back than the
          visible window, so the lines are correct from the first date shown instead of needing 50/200 days to
          "warm up" first.
        </Note>
        <Note>
          <b>Show / hide lines</b> — above a security's price chart (<b>Overview</b> and <b>Prices</b> tabs) three checkboxes
          switch whole groups of lines on and off: <b>Moving averages</b> (MA50, MA200 and, on the Prices tab, the adjustable
          MA), <b>Reference lines</b> (average cost, trailing stop and your price alerts) and <b>Support / Resistance</b>.
          A hidden group also leaves the legend, and the choice is remembered and shared by both charts.
        </Note>
        <Note>
          <b>Support / Resistance</b> — the price charts on a security's <b>Overview</b> and <b>Prices</b> tabs, and a
          currency's rate charts on Currency Detail (<b>Overview</b>, in your reporting currency, and <b>Prices</b>, the
          stored rates), draw support (green) and resistance (red) levels for the period shown, with the nearest level on
          each side and its distance from the last price above the chart. Levels come from turning points: a peak or
          trough counts once the price has moved away from it by a real reversal — about 5× the series' average daily move
          (between 1% and 15%, so roughly 2% for a currency and 5–8% for a typical stock), which ignores day-to-day noise.
          Turning points at about the same price (within half that reversal) form one level, and the more of them
          ("touches"), the thicker its line; the period's own high and low always count. Below the last price is support,
          above it resistance, and the three nearest on each side are drawn — each is a legend entry ("S1 … · 2 touches",
          "R1 … · period high") that can be hidden. The legend is laid out in groups under the chart — Price (the close, its moving
          averages, volume, buys and sells) and Reference lines (average cost, trailing stop, your price alerts) on top,
          Support and Resistance side by side below — and the lines are drawn thicker, in distinct colours (the nearest level of each kind the darkest). Securities use their daily high/low where stored, currencies their
          rates. Levels follow the period selected; the <b>Support / Resistance</b> checkbox turns them off on every
          chart. They are computed on the server, the same calculation the Dashboard's Support / Resistance alerts use. They show where the price has turned before — a guide, not a forecast.
        </Note>
        <Note>
          The <b>Prices</b> tab is also where a security's stored prices are maintained: its table (search, filters,
          Columns, Copy to Excel) can delete any selected rows in one go; <b>Import from File</b> loads a
          tab-separated TXT/CSV/TSV price file (the <b>Date</b> header row is found automatically), skipping or
          overwriting dates that already exist; and <b>Manual Entry</b> saves (upserts) or deletes the close price
          for any single date. This replaces the former Market Data → Securities Prices tab. At the top of the page (on every tab), <b>Prices updated … ago</b> shows when this security's prices were last downloaded (amber after 30 minutes, red after 3 hours) — a security with no price feed, whose prices you enter by hand, will naturally show an old time.
        </Note>
        <Note>
          <b>Fair Value (Est.)</b> is Oikos's own approximation of the "reversion to historical trading multiple"
          idea behind services like GuruFocus's GF Value — not a reproduction of any such service's actual,
          undisclosed formula, and not fetched from one. It's this security's own historical median P/E (computed
          from Historical_Prices joined against up to ~4 years of annual EPS — Yahoo's free tier's limit, versus
          the decade-plus those services typically use) times its current normalized EPS (average of trailing and
          forward EPS). Only computed for securities with a Yahoo_Ticker, positive EPS, and enough price history to
          get a trustworthy median — blank otherwise (bonds, ETFs, crypto, loss-making companies). Refreshed on the
          same schedule as the other Yahoo-sourced fields (Sector, Analyst Rating, dividends, etc.).
        </Note>
        <Note>
          <b>Sharpe Ratio</b> (here, Securities Analysis, and the Dashboard's signal-change alerts) is a security's
          1-year return minus a risk-free rate, divided by its 1-year annualized volatility. Which risk-free rate is
          configurable under Tools → System → App Settings → Risk-Free Rate: the <b>EUR Overnight Rate</b> (default —
          €STR, read from the Xtrackers €STR swap ETF's own 1-year return, currency-consistent with this app's
          EUR-denominated figures) or the <b>US 13-Week T-Bill</b> (<code>^IRX</code>, the textbook-standard proxy
          regardless of portfolio currency). Switching it changes every Sharpe Ratio shown across the app.
        </Note>
        <Note>
          Transactions' stat row includes <b>Realized Gain/Loss</b> (value and %) when the security has
          ever been sold — the same all-time figure as Reports → Inv. Performance → P&amp;L, summed across every
          account. The % is against total capital ever invested in the position, not the cost basis of the shares
          actually sold (the app doesn't track that separately once a lot is closed). The <b>Current Value</b> card's
          unrealized P&amp;L is likewise shown as both an amount and a percentage, against total cost basis. Both
          figures update immediately after you save, edit, or delete a transaction for this security — no need to
          reload the page.
        </Note>
        <Note>
          A Stock or Bond's <b>In Funds</b> tab lists every ETF/Mutual Fund in your database that includes it
          among its own top-10 holdings, with rank, weight, <b>Your Position</b> (your own current holding value
          in that fund, "—" if you don't hold it), and <b>Related Amount</b> (the slice of that value attributable
          to this one security — Your Position × Weight), linking through to that fund's own page — the reverse
          of a fund's own Composition → Top Holdings table. Only as complete as each fund's cached top-10 data: a
          fund holding this security outside its own top 10 won't show up here.
        </Note>
        <Note>
          A security's <b>Alerts</b> tab shows the same price-above/price-below alerts as Market Data → Alerts,
          pre-scoped to that security — adding one here skips picking it from a dropdown. Allocation-drift
          alerts (tied to an asset type, not one security) only show up on the Market Data page.
        </Note>
        <Note>
          <b>Currency rate alerts.</b> A currency can have above / below alerts too — <i>sell GBP when GBP/EUR reaches 1.21</i>. Add one on a currency's own <b>Alerts</b> tab (Currency Detail), or under
          Market Data → Alerts with the type <i>Currency Rate Above / Below Threshold</i>, choosing the currency and the currency its rate is quoted in (your reporting currency is offered first). The threshold
          is how many units of the second currency 1 unit of the first buys — the rate shown on the currency's Overview — and it is compared with the latest stored rate. A triggered rate alert appears with
          the <b>Price Alerts</b> on the Dashboard and Alerts page (clicking it opens the currency), is sent to Telegram like the others, and is silenced by Dismiss until the rate crosses back and triggers again. The currency's rate charts (Overview and Prices) draw its active rate alerts as dashed threshold lines — green for above, pink for below, with the note — in the <b>Reference lines</b> group of the legend, switched on and off by the same <i>Reference lines</i> checkbox as on a security chart; a chart shows the alerts quoted in its own currency (Overview: your reporting currency, Prices: the storage base).
        </Note>
        <Note>
          The price charts on <b>Overview</b> and <b>Prices</b> both draw a security's active price alerts as
          horizontal threshold lines (green dashed for Price Above, red dashed for Price Below), plus a violet
          dotted <b>Avg Cost / Share</b> line whenever the security is currently held — so the price's position
          relative to your alerts and your cost basis is visible at a glance, without switching to the Alerts tab
          or doing the math yourself. Each one is a normal legend entry with its value in the name (e.g. "Avg Cost
          355.5550"), just like Close/MA50/MA200 — click it in the legend to toggle that line off if it's in the way.
        </Note>
        <Note>
          <b>Below 52-Week High by %</b> is a price alert (Security Detail → Alerts, or Market Data → Alerts) that works
          out its own level: it triggers when the price falls the given percentage below the highest close of the past
          year, so 20 means 52-week high × 0.8, and the level moves up with a new high. Unlike the Trailing Stop, it works
          for a security you do not hold, and each alert has its own percentage. The Alerts tables show it as
          "20% → level" (hover for the high), and the charts draw the level as a red dashed line.
        </Note>
        <Note>
          The <b>Setup</b> tab shows a read-only <b>Price Scale</b> field (only when non-default) for securities
          quoted in a minor currency unit, e.g. London Stock Exchange shares priced in pence (GBp/GBX) rather than
          pounds — this is what keeps their Market Value, Analyst Target Price, and other price-like figures
          correctly scaled to pounds everywhere in the app, including daily price downloads from both Yahoo and
          TradingView, and the <b>Dividends</b> tab's downloaded dividend history.
        </Note>
        <Note>
          For Greek government bonds/T-bills, the <b>Downloads</b> tab has a <b>Greek Bonds (Solidus)</b> section
          to pull that bond's price from the daily Solidus PDF, matched by ISIN — the same downloader available in
          bulk on Market Data → Downloads, scoped here to just this security.
        </Note>
        <Note>
          A security's <b>Downloads</b> tab can also pull <b>stock split history</b> from Yahoo Finance
          (also available in bulk on Market Data → Downloads, and as the weekly <b>Stock Splits</b> scheduled
          job) — this only creates plain reference records under <b>Corporate Actions</b>, it doesn't touch
          holdings. Editing one of those records there, while it still has no linked transactions, offers a{' '}
          <b>Preview affected holdings</b> step and a <b>Save &amp; Apply</b> button that inserts the resulting
          ShrIn/ShrOut transactions for every account that held the security as of the effective date. Once
          applied, editing it again goes back to updating the record's fields only.
        </Note>
        <Note>
          <b>Splits in downloaded prices.</b> TradingView and Yahoo send price history already adjusted for splits, but a
          price download rewrites only its last few days. So when a download's prices differ from the stored ones by one
          constant split ratio (2-for-1, 8-for-1, 1-for-10, 3-for-2 …) on every earlier day, Oikos treats it as a split:
          it downloads the security's <b>whole history again</b> and replaces the stored prices with it (only once the
          new prices have arrived, so a failed download loses nothing). For TradingView it also records the split under{' '}
          <b>Corporate Actions</b> with the usual dashboard notice, unless one is already on record within a week; for
          Yahoo the record comes from Yahoo's own split history. Applying the split to your holdings stays your step
          (<b>Save &amp; Apply</b>, above). Apart from that, a downloaded close more than <b>5×</b> away from the stored
          one for the same day, or from the last stored close for a new day, is skipped and logged as a wrong quote — unless
          TradingView's own previous day in the same download is at the new level, as on the day of a split.
        </Note>
      </>
    ),
  },
  {
    id: 'news',
    label: 'News',
    body: (
      <>
        <H2>News</H2>
        <P>
          A single feed of news relevant to your finances, filterable by <b>Securities</b>, <b>Institutions</b>, and{' '}
          <b>Companies</b>. Clicking an item marks it read and opens the source article in a new tab. A{' '}
          <b>Refresh</b> button on the page triggers an immediate fetch; otherwise it refreshes automatically in
          the background (see System → Scheduled Tasks, job <b>News Fetch</b>). A <b>Security Detail</b> page's{' '}
          own <b>News</b> tab shows the same feed pre-filtered to just that security.
        </P>
        <Note>
          A news item is kept for a security only if the ticker, or the company's name, appears in its title or summary. A name
          made of several words has to appear as its first two words together (<i>Real Consulting</i>, <i>Performance
          Technologies</i>) unless it has a distinctive word of its own (<i>Metlen</i>, <i>Eurobank</i>, <i>Elecnor</i>) — an everyday
          word on its own (<i>real</i>, <i>performance</i>, <i>energy</i>) matches too much.
        </Note>
        <Note>
          Each item's source badge is its own link, separate from clicking the row (which opens the article) — a{' '}
          <b>Security</b> badge goes to that security's Security Detail page; an <b>Institution</b> or{' '}
          <b>Company</b> badge opens Static Data on the matching tab with that row's edit modal already open.
          Search results with no resolved source aren't linkable.
        </Note>
        <Ul>
          <li><b>Securities</b> — every security currently held or on your Market Data → Watchlist, sourced from Yahoo Finance and filtered to articles that actually mention the security's ticker or name (Yahoo's own per-ticker feed isn't reliably scoped to just that company).</li>
          <li><b>Institutions</b> — every bank/broker/exchange you have an active account with (Static Data → Institutions), sourced from a web news search on the institution's name (DuckDuckGo, Bing, and Yahoo News, combined).</li>
          <li>
            <b>Companies</b> — payees explicitly opted in via a <b>Track for news</b> checkbox on Static Data →{' '}
            Payees (e.g. an employer paying your salary) — nothing is tracked automatically. Also sourced from
            the same web news search.
          </li>
        </Ul>
        <P>
          The <b>search box</b> at the top of the page looks up news for anything, tracked or not — type a
          security, ticker, institution, or company name and press <b>Search</b>. If it matches a known security
          it uses Yahoo Finance (same quality as the tracked feed); otherwise it runs the same live web news
          search on whatever you typed. Search results aren't saved to the tracked feed. <b>Clear</b> returns to
          the normal filtered view.
        </P>
        <Note>
          Institution and company news — and any search that falls back to a web search — comes from a
          name-based query across several general search engines rather than a dedicated news API, so it's
          noisier and less reliable than the ticker-based securities news, and any one of those engines can
          occasionally time out or rate-limit under heavy use (the News Fetch job already paces its own requests
          and retries automatically; a manual search that fails is usually worth just retrying a bit later).
        </Note>
      </>
    ),
  },
  {
    id: 'importers',
    label: 'Importers',
    body: (
      <>
        <H2>Importers</H2>
        <P>Bring in transactions from banks and brokers instead of entering them by hand, grouped into three families:</P>
        <Note>
          <b>Oikos against the broker (Saxo, Interactive Brokers, Revolut Trading).</b> The preview checks every broker record against
          Oikos and shows it once. A record not in Oikos has a tick box to import it. A record already in Oikos has, in
          place of the tick box, what to do with it: <i>🔗 Already in Oikos</i> when an investment in Oikos with no
          broker reference is the same trade (typically entered by hand or from a PDF statement), where{' '}
          <b>Link</b> gives it the broker's reference so the record counts as imported; <i>≈ Amount differs</i> when
          its cash in Oikos differs from the broker's; and <i>✅ In Oikos</i> for an IB deposit, fee or interest entry
          that Oikos already has to the cent. In Revolut Trading a cash top-up or withdrawal shows <i>✅ In Oikos</i> when it is
          the money for a trade that Oikos pays straight from the cash account: a payment or transfer into the brokerage
          account of the same amount, on the day or up to 3 days apart. It is never imported again, since that would count
          the money twice. Revolut's statement has no cash balance, so its cash check takes the cash the Revolut app
          shows in the trading account, typed in. The cash rows follow <i>What to import</i>: with <i>Cash transactions</i>
          unticked none of them is imported. Below the preview, the review lists what the preview has no line for:
          earlier records whose amount differs, and the investments in Oikos in the period that the broker has no record
          of (<i>📒 Only in Oikos</i>, to look into). An investment dated after the last day of an Interactive Brokers statement or a Revolut file, such as one entered today, is listed as <i>⏳ After this statement</i>: check it with the next one. One <b>Apply</b> button applies the actions and imports the ticked
          records together. For Interactive Brokers a trade typed in by hand is also recognised when its amount
          is wrong — the same day, action, quantity and security (by ISIN, or the price) — and the row says what differs,
          such as "commission 0.00 in Oikos, 1.25 at IB". <b>Link &amp; correct</b> then gives it IB's reference and IB's
          commission, price and total, and its cash side IB's cash; the holding's cost follows. Saxo and Revolut trades typed in by hand are recognised the same
          way, even when the cash is a cent off: there <b>Link &amp; correct</b> gives the reference and the broker's cash, and
          keeps the price and commission you typed. For a record already
          imported, <b>Update</b> does the same correction (for Saxo it gives the cash side the broker's amount), also
          when a commission is split over two fills: each row takes its own fill's figures. IB keeps cash in fractions of
          a cent, so a corrected trade can show an amount like −732.2522. Saxo books exact amounts, so all its records are
          compared; IB records in another currency than the cash account are not compared one by one, since IB converts
          them itself. A tick box marks the cash entries that match the broker to the cent as <b>cleared and
          reconciled</b> when you Apply: trades' cash sides, those corrected there, and (IB) deposits, fees, interest and
          the like ("Show them" lists them). At the bottom, a <b>cash check</b> compares the cash account on the period's
          last day with the broker's cash: Saxo's live balance when the period ends today; for IB, its own balance when
          the Flex query includes the <b>Cash Report</b> section and the period ends on the statement's last day, or
          one you type in.
        </Note>
        <Note>
          <b>Last run is remembered.</b> The importers that take a date range — Interactive Brokers, Saxo, Coinbase and Crypto.com — keep the range you used the last time you fetched a preview or imported, with the time it ran, and put it back in the date fields when you open the tab (on any device; with the account and credentials they already remembered). Import &amp; Reconcile opens on the account you last chose there. A line under the dates says when the last run was; if its "To" date is in the past it warns that newer records would be left out. Replace mode is never remembered.
        </Note>
        <Ul>
          <li>
            <b>Bank</b> — Import &amp; Reconcile (a statement file, or the transactions straight from the bank, matched
            against existing transactions — each existing transaction to one bank row only, so two equal charges on the same
            day need two transactions; one the bank lists twice but Oikos has once comes in as new; a recurring draft can be the match, and
            applying confirms it, with the bank's date and amount on Update), Enable Banking, Revolut Personal, Revolut Savings, Import Profiles (define column
            mappings for a bank's export format), Payee Rules (auto-categorize by payee), Import History.
          </li>
          <li>
            <b>Brokerage</b> — Interactive Brokers (Flex), Revolut Trading, Saxo Bank, Coinbase, Crypto.com,
            Capital.com, FXPro, Alpha Finance (order confirmations, Athens and foreign exchanges).
          </li>
          <li><b>QIF</b> — bulk import from a Quicken/QIF file, plus a Transfer Issues tool for fixing unmatched transfer pairs.</li>
        </Ul>
        <Note>
          <b>Enable Banking: transactions straight from your bank.</b> Importers → Bank → <b>Enable Banking</b> reads the
          balances and booked transactions of your own accounts at Alpha Bank, Eurobank, Piraeus, NBG and most European banks
          (PSD2 open banking), through <a href="https://enablebanking.com" target="_blank" rel="noreferrer">Enable Banking</a>,
          which holds the licence a bank's API requires. Set it up once: in Enable Banking's Control Panel register an
          application in the <i>Production</i> environment with <i>Generate in the browser</i> (the browser downloads its
          private key as a .pem file), add the redirect URL the tab shows (the address you open Oikos at, plus
          <code>/importers</code>), and use <i>Activate by linking accounts</i> to link the accounts you want; the application
          then runs in restricted mode and can read only those. A bank or account added later needs the same step first (<i>Link accounts</i> on the
          application's page), then <b>Disconnect</b> and <b>Connect</b> in Oikos; until then the bank's login works but it shares no accounts, and the
          tab warns about it. Some accounts, such as savings accounts at some banks, are not shared through open banking at all. Enter the application ID and the .pem file in the tab (the key
          stays on the server), pick the bank, <b>Connect</b>, approve at the bank, and choose the Oikos account for each bank
          account. In <b>Import &amp; Reconcile</b> (or with <b>Import →</b> next to a linked account in the tab) a linked account then has a <b>Source</b> switch (each account opens on the source and the Import Profile you last used for it): <i>From the bank</i>
          fetches the booked transactions between two dates (from a week before the last fetch, so nothing falls between two
          runs) and goes through the usual matching, payee rules and reconciliation, with the bank's balance as the statement
          balance; a counterparty name that is already one of your payees is used as the payee. Rows take the purchase date when the bank gives a plausible one
          (a card purchase is booked a day or two later), so they match what you entered. If the bank reports a card's
          purchases as credits (Eurobank does), tick <b>Reverse +/−</b> for that account in the tab; amounts and balance then
          change sign. Some banks send no description for card transactions, only the date and amount. Every read also stores the bank's balance, and the daily <b>Bank Balances</b> job reads it each morning; <b>Cash accounts</b> and the <b>Cash Register</b> show it next to Oikos's balance, with its date and ✓ when they agree (or the difference). Oikos's balance is as of today, so the comparison also counts the account's <b>reconciled</b> transactions dated later — ones a bank fetch or statement has shown as booked, such as a payment due on a Monday that the bank took on the Friday before (the tooltip says how much). A transaction only marked <i>cleared</i> ahead of its date, such as a scheduled card payment, does not count: the bank has not booked it yet. Only the next 7 days count. A card's bank balance can also include purchases the bank has authorised but not yet booked; Oikos fetches only booked ones, so those show as a difference until they are booked. Banks allow only a few background reads a day per account (the morning Bank Balances job is one); a <b>Fetch &amp; Match</b> you start tells the bank you are there, so it does not count towards that limit. Right after several fetches in a row a bank (Alpha Bank, for one) can send no transactions for a few minutes; Oikos then shows the ones it sent at the last fetch, within half an hour, and says so. Pending transactions are left
          out until the bank books them. The bank's approval lasts as long as it allows, usually 180 days; the tab shows the
          days left, and connecting the bank again renews it and keeps the account links.
        </Note>
        <Note>
          <b>Background Checks: be told when there is something to import.</b> Importers → <b>Background Checks</b>. Oikos can ask your connected banks
          (Enable Banking), Interactive Brokers, Saxo Bank, Coinbase and Crypto.com for their transactions by itself, compare them with what you have, and show an
          alert on the Dashboard, in the group <b>Imports</b>, for each account with something <i>to import</i> (not in Oikos), <i>to update</i> (another amount or date,
          or a possible duplicate) or <i>to reconcile</i> (the same in both, not reconciled yet). You choose which of the three you want to hear about. It only looks: nothing is imported or
          changed until you open the importer, review and apply. Clicking the alert opens the importer on that account, with the dates it needs.
          <br />Each importer has its own switch, how often to check, the time to start from and how many days to look back. Banks can be checked up to 3 times a day, because they allow only a
          few reads a day; untick the bank accounts you do not want checked. Interactive Brokers makes a new statement once a day, so it is checked daily; the others from hourly to daily.
          <b> Check now</b> does it straight away.
          <br />An alert goes away by itself once you have dealt with it. If you dismiss it, it comes back only when something new turns up. <b>No transactions sent</b> means the bank
          answered with an empty list: some banks do that when they were read too often, so Oikos keeps what it knew before. You also get an alert when the access to a
          bank or broker has expired, or when its check keeps failing. Importers that read a file cannot be checked this way.
        </Note>
        <P>
          Import Profiles and Payee Rules are reusable — set a bank's column mapping or a payee's default
          category once, then every future import uses it automatically.
        </P>
        <Note>
          <b>QIF Importer</b> is a bulk migration tool for a from-scratch move from Quicken, MS Money, or
          similar — a 3-step wizard rather than an incremental connector like the others above. <b>1. Parse</b>:
          upload a file to see a raw preview and a read-only breakdown of every account it contains, grouped as
          Cash/Bank, Credit, Investment, or Asset/Liability. <b>2. Map/Define</b>: for each account, choose to
          skip it, map it onto an existing Oikos account, or create a new one (name and type both editable —
          QIF can't tell Checking from Savings apart, so that's always a manual pick); set a date range to limit
          which transactions come in; and optionally <b>clear existing tables first</b> for a true from-scratch
          reimport (nothing is deleted unless you explicitly check a table — everything defaults to off — with
          per-account exclusion pickers to preserve specific accounts' data even while clearing the rest).
          Clearing a table cascades to every other table that references it — checking a box shows the
          complete, real list of everything that will be wiped, with row counts, computed from the database's
          actual foreign keys rather than a fixed list, and related checkboxes auto-check themselves so the
          selection can't understate the impact. <b>3. Import</b>: review a summary of every choice, then confirm.
        </Note>
        <Note>
          <b>Interactive Brokers (Flex): setting up the query.</b> In the IB Client Portal, under Performance &amp; Reports →
          Flex Queries, create an <b>Activity Flex Query</b> (or edit yours) with these sections, each with all its fields
          (Select All): <b>Trades</b> (buys and sells with IB's commission and exact cash), <b>Cash Transactions</b>{' '}
          (deposits, withdrawals, dividends, withholding tax, interest, fees), <b>Transaction Taxes</b> (taxes on a trade),{' '}
          <b>Cash Report</b> (IB's cash balance, which fills in the cash check), <b>Open Positions</b> (IB's closing prices,
          compared under Market Data) and <b>Open Dividend Accruals</b> (dividends IB confirms after the ex-date, for the
          dividend alerts and forecast). Only Trades and Cash Transactions are needed to import; without the others their
          features just stay empty. Use Format XML, Date Format yyyyMMdd and a period such as the last 365 days, and tick{' '}
          <i>Allow Web Service Access</i>. Then, on the same page, open <i>Flex Web Service Configuration</i> to generate a
          token, and enter the token and the query's numeric ID in the importer (its <i>One-time IB setup</i> box repeats
          these steps). A token expires after the period chosen when it was made; when IB calls it invalid, generate a new
          one. A section added to the query arrives with the next day's statement, or at once with <i>force a fresh
          fetch</i>.
        </Note>
        <Note>
          <b>Coinbase</b>: once the API keys are saved (<i>Remember credentials</i>), the tab connects with them by itself
          when you open it and shows your Coinbase accounts, with the key fields folded away: go straight to{' '}
          <b>Fetch &amp; Preview</b>. <i>Change keys</i> opens the fields to enter new ones; <i>Reconnect</i> tries again.
        </Note>
        <Note>
          <b>Interactive Brokers (Flex)</b>: IB only refreshes an Activity Statement once per day, so a second
          "Fetch &amp; Preview" the same day would normally fail — the app caches that day's statement
          automatically and reuses it, with a link to force a fresh fetch from IB if you really need one.
          "Exclude FX Spot / currency-conversion trades" (on by default) filters out the internal{' '}
          <code>EUR.GBP</code>-style trades IB books to fund foreign-currency purchases — these aren't real
          positions. Interest income
          (including Stock Yield Enhancement Program payments) is booked against one placeholder security per
          settlement currency rather than one per month, so it doesn't spawn a new "security" every time it recurs.
          A fee that names a security — for example an ETC's daily <i>XETRA-GOLD MAINTENANCE FEE</i> — is imported as a <b>MiscExp</b> investment
          transaction on that security (a rebate as MiscInc) instead of a plain Cash Transaction, so it counts in the security's own P&amp;L; the cash
          side follows through the investment account's linked cash account. IB leaves symbol and ISIN empty on these lines, so the security is found
          from the name before the fee wording. A correction of a trade's commission (<i>COMMISS COMPUTED AFTER TRADE REPORTED</i>) is booked on the traded
          security in the same way, found by its ISIN or ticker. A fee that matches no security (market-data charges, say) stays a Cash Transaction, and a fee already
          imported earlier as a Cash Transaction shows as <i>Exists</i> rather than being booked twice. Several entries that agree on date, type, symbol and amount — the three daily fees of a weekend, say, all booked on the Monday for -0.02 — are each imported: the first keeps its usual key and the others get <code>#2</code>, <code>#3</code>, so they are not mistaken for repeats of the first. An order for a fractional quantity (4.25 shares, say) arrives as two fills, the whole shares and the fraction; the statement puts the order's one commission in the fractional fill, but the importer books it on the whole-share fill, as IB's own statement shows it — the order's total cost is the same either way.
          A dividend's withholding tax — which IB reports as its own separate line — is merged into that
          dividend's own row instead of importing as a second, disconnected record; the preview table's
          "Tax (€)" column shows it before you confirm. Tax withheld on interest from your cash ("WITHHOLDING @ 20% ON CREDIT INT
          FOR NOV-2026") names no security, so it is booked against <i>Interactive Brokers Cash Interest</i> in its currency, like the
          interest itself, and never appears under Security Mapping. A dividend's Quantity is filled in from the actual
          position size held on that date (based on already-imported trades) rather than a placeholder of 1 —
          this only applies at the moment of import, so the preview table still shows the placeholder.
          Taxes IB charges on a trade (the Spanish daily trade charge, UK stamp duty) are added to the trade's cost or
          taken off its proceeds, and trades carry IB's exact net cash, fractions of a cent included, so the cash account
          follows IB's balance.
        </Note>
        <Note>
          <b>Saxo Bank → account entries from the API</b>: <b>Fetch &amp; Preview</b> now lists, besides the trades, the
          account's other entries — overnight <b>CFD financing</b>, <b>dividends</b> (net of withholding tax, the two
          bookings of a corporate action added together), <b>CFD dividend adjustments</b>, <b>custody fees</b>,
          <b>VAT</b>, interest/financing cost, depository charges and <b>securities lending income</b> (your share
          of the fee when Saxo lends out shares you hold, booked as income on that holding) — read from Saxo's bookings report, so the
          Transaction and Balance PDF is only needed for periods the API doesn't return. Each entry shows whether it is
          new, already imported, or a likely duplicate (same day and action and the same amount or instrument — e.g.
          something imported earlier from the PDF); only the new ones are ticked. Commissions and exchange fees stay
          with their trades, and deposits/withdrawals with the bank import. A charge or dividend imported from the PDF
          statement is stored under the same reference the connection uses (Saxo's symbol) when that instrument has been
          fetched through the connection before, so the two imports recognise each other's entries instead of offering
          them again as likely duplicates.
        </Note>
        <Note>
          <b>Saxo Bank → Account Charges</b>: account-level charges (VAT, CustodyFee, FinancingCost, …) have no
          underlying security, so they're linked to a single <b>Charge Payee</b> instead — configurable in that
          section, defaulting to auto-creating a "Saxo Bank" payee the first time you import if left unset.
          A dividend's Quantity is filled in from the actual position held on that date, same as Interactive
          Brokers — but Saxo's own dividend figure already has withholding tax deducted before it reaches the
          statement, reported only as a period total rather than per-dividend, so there's no separate tax
          amount to record on the row. When charges come from the <b>Transactions PDF</b>, the instrument is found
          by name: if a dividend or charge lands on the "Saxo Bank (Account Fees)" placeholder instead of its
          security, the name in the PDF didn't match one of yours — check the row's description (the part between
          the third and fourth <code>|</code> is the name the parser read) rather than assuming the dividend is
          real. A charge already imported is recognised by that description, so if you correct one by hand keep
          its format, or the next import will add it again.
        </Note>
        <Note>
          <b>Saxo Bank → Connect</b>: enter your App Key and Secret once and click <b>Connect to Saxo</b>. Saxo's login
          opens in the same tab and returns to Oikos, which finishes the connection by itself — no URL or code to
          copy. The redirect URL is the address you have Oikos open at plus <code>/importers</code> (shown on the
          page); add each address you use (localhost, the LAN address, Tailscale …) to your Saxo app's redirect
          URLs. After that the <b>Saxo Login Keep-alive</b> scheduler job refreshes the token every 10 minutes (and every 3 hours saves Saxo's closing prices for Market Data → Price Feeds), so
          you normally never connect again and go straight to fetching and importing; if the login does lapse
          (the scheduler was down for a while) the page says so and one click reconnects. Saxo accounts are mapped
          to your accounts automatically when your account's name contains the Saxo account id. If Saxo's login page answers <i>Invalid or
          unknown client_id</i>, the App Key is fine but Saxo has deactivated the app after a period without use — it can still be listed as <i>Live App –
          Approved</i>; open the Saxo developer portal → Apps → Live Apps, re-activate it, and connect again.
        </Note>
        <Note>
          A green <b>Authenticated</b> badge only means the OAuth token exchange succeeded — it does not mean
          Saxo has granted this AppKey access to your actual account data. A <b>401 Unauthorized</b> on
          "Fetch Saxo Accounts" right after authenticating usually means a newly-registered Live AppKey is still
          pending Saxo's manual approval for live account/portfolio access (a separate step from OAuth, done on
          Saxo's side), or that the AppKey was actually created for Simulation and needs the "Use Simulation
          environment" checkbox ticked. The error banner shows Saxo's own error message, not just the HTTP status,
          to help tell these apart.
        </Note>
        <Note>
          <b>Alpha Finance</b> reads the order confirmation sent after each trading day, in Athens or on a foreign exchange (<i>Συγκεντρωτική Επιβεβαίωση
          Εκτέλεσης Εντολών</i>, PDF). The confirmation gives the charges once for all the buys, or all the sales, of the day: exchange
          (Έξοδα Χρηματιστηρίου), clearing and transfer (Έξοδα Εκκαθαρίσεως/Μεταβιβαστικά), commission (Προμήθεια) and tax on sales
          (Φόρος). Each is split over those trades in proportion to their value, to the cent, and the parts add up to the confirmation.
          Together they become the trade's <b>Commission</b>, so its total is what you paid or received. A trade you already typed in is
          recognised (same day, quantity and security or price) and <b>Link &amp; correct</b> gives it the charges and the exact price
          instead of adding it again. The PDF names securities without a ticker or ISIN: Oikos finds them by your entry of that day or by
          name (<i>please check</i>), or you choose one, and it remembers the choice. A PDF whose own totals do not add up is refused.
          <br /><b>Which account?</b> Upload the PDF first: Oikos reads whether the trades are from Athens or from a foreign exchange, and in
          which currency, and suggests the account you used last for that kind. The first time you choose it yourself, and you can always
          change it above the trades. Only accounts in the currency of the trades are offered, as a foreign trade is taken in its own
          currency and not in the euro amounts printed next to it. The cash goes to the cash account linked to the brokerage account.
        </Note>
        <Note>
          <b>Security Mapping</b>: on Interactive Brokers, Coinbase, Saxo Bank, Revolut Trading, Capital.com, and
          FxPro, any imported security that isn't found in your database appears in a mapping panel before you
          confirm the import — map it to an existing security (e.g. an imported "ATOM" to your existing
          "ATOMUSD") instead of letting it create a duplicate under a different ticker. The mapping is
          remembered per source, so the same symbol resolves automatically next time.
        </Note>
        <Note>
          <b>Choosing what to import</b>: every Brokerage importer's preview table has a per-row checkbox in
          the "Import" column, so you can include or exclude individual records regardless of how they're
          flagged — even a row marked "New" or "⚠️ Likely Dup". <b>New</b> rows are checked by default;{' '}
          <b>Likely Dup</b> rows start unchecked (opt in only if you're sure it isn't actually a duplicate);
          rows already in the database ("Exists") can't be re-selected. A checkbox in the column header
          selects/deselects everything in that table at once.
        </Note>
        <Note>
          <b>Reconciled or not</b>: a preview row that is already in Oikos ("Exists" in the Revolut and Brokerage
          importers, "Matched" or "Possible Dup" in Import &amp; Reconcile) also shows whether that transaction is
          reconciled — <b>🔒 Reconciled</b>, or <b>Not reconciled</b> in orange. An investment takes the flag of its
          linked cash transaction; one with no cash leg (a transfer of shares, say) shows no tag. Import &amp; Reconcile
          also counts the rows already reconciled at the top of the review.
        </Note>
        <Note>
          <b>Import &amp; Reconcile — differences and Update</b>: a statement row is <i>Matched</i> to a transaction in
          Oikos with the same date and amount, and a <i>Possible Dup</i> of one within 5 days that has the same amount,
          or a word of the name in common and an amount up to 5% off (both limits are set in Tools → System → App
          Settings → Import &amp; Reconcile Matching; 0% turns the name check off). Where the transaction in Oikos
          differs, it is shown under the description (<i>In Oikos: date · amount · payee</i>, what differs in amber), and
          the row's Action list adds <b>Update</b>: the transaction in Oikos takes the statement's date and amount and is
          reconciled. The other leg of a transfer follows. The amount is not changed (you get a message instead) for a
          transaction split over several categories, the cash side of an investment, or a transfer between currencies —
          edit those in the Cash Register. A margin trade's cash side cannot be updated here.
        </Note>
        <Note>
          <b>Import profiles — fee columns</b>: where a statement lists a charge in its own column beside the amount
          (Eurobank's <i>ΕΞΟΔΑ ΣΥΝΑΛΛΑΓΜΑΤΟΣ</i> currency-conversion fee, a cash-withdrawal fee), name that column under
          <b>Fee Columns</b> in the profile (several separated by commas; case and repeated spaces do not matter). Its
          amount is added to the row's, so a purchase in another currency imports at the total the card was charged.
        </Note>
        <Note>
          <b>Import &amp; Reconcile — suggested payees and categories</b>: under a new row that no payee rule filled in, 💡 shows what the same or a similar bank
          text was given before, or a payee whose name is in the text, with the reason. <b>Use</b> takes it, <b>Use all</b> takes all of them, and you can still change both.
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li>Oikos learns from every <b>Apply</b>, also from rows matched to transactions you typed in yourself, so the suggestions get better with time.</li>
            <li><b>Ask the AI</b> is for the rows left over. It says what kind of business the text looks like (✨) and picks from your own payees and categories; when it does not
              know, it says so. It takes a few seconds a row with a local model, and it can be wrong, so check these. With <code>AI_PROVIDER</code> set
              to <code>anthropic</code>, the bank text of these rows and the names of your payees and categories are sent to Claude.</li>
            <li><b>Always do this</b>, after Use, saves a payee rule, so the next import fills the row in by itself.</li>
          </ul>
        </Note>
        <Note>
          <b>Import &amp; Reconcile — both directions in one list</b>: the review also shows the transactions in Oikos,
          inside the statement's dates, that no statement row matched (📒, beside the statement's 🏦 rows), so a
          duplicate or a mistyped entry is seen before it is reconciled. Hovering a row highlights the row it relates to,
          and the counters at the top are filters: click one to see only those rows, again for all.
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li><b>♊ Duplicate in Oikos</b>: the same amount, payee and day (± 1) as a transaction a statement row
              matched, so it looks entered twice. <b>Delete</b> is proposed.</li>
            <li><b>⏳ Not posted yet</b>: in the statement's last three days; the bank may book it later. Kept.</li>
            <li><b>📒 Only in Oikos</b>: nothing explains it. Kept unless you choose Delete.</li>
            <li><b>⏳ After this statement</b>: dated after the statement's last row, up to today. Shown so you know it was
              not checked; nothing is done with it. Check it with the next statement.</li>
            <li><b>≈ Cents off</b>: a statement row and a transaction up to 5 cents apart (even one cent, which used to be
              matched silently). <b>Update</b> gives Oikos the bank's amount.</li>
            <li><b>📅 Other date</b>: the same amount up to 45 days earlier (or later, within the statement), typed with
              another date. Proposed only when it is the one such transaction, and for a round amount only with a word
              of the name in common. <b>Update</b> moves it to the bank's date.</li>
            <li><b>🧩 Split in Oikos</b>: a receipt entered as several items: two to five transactions within the day
              window that add up to the statement row exactly, or to all the statement rows of one day. Reconcile
              reconciles them all. When several statement rows of one day match together, each of them shows the whole
              sum (e.g. "−3.00 + −7.50 = −10.50; in Oikos: … = −10.50") and they are listed next to each other.</li>
            <li><b>🔗 One entry in Oikos</b>: the other way round: two to four statement rows of one day that are one transaction,
              such as interest and the tax on it, which you entered as one amount with two splits. <b>Reconcile</b> reconciles it once and imports
              nothing. When an amount or the date differs, the row says what, and <b>Update</b> gives the transaction and its splits the
              bank's amounts; a row that is no split yet is added as one, with the category you see on its line. Payee, memos and labels stay.</li>
            <li><b>Match…</b>, in the Action of a 📒 row: when Oikos did not see that they belong together, tick the statement rows (up to four) that are this
              transaction. They become <i>🔗</i> rows, with Reconcile or Update as above. <b>Undo this match</b> separates them again. Nothing changes before Apply.
              The amount of a transfer or an investment's cash side cannot be changed from several rows: edit it where it belongs.</li>
          </ul>
          Delete is refused for a transfer, an investment's cash side and a margin entry (delete those in the Cash
          Register). After Apply, <b>Undo the deletes</b> puts the deleted transactions back. The list is then locked, so that nothing
          is applied twice: use <b>Start New Import</b> for the next statement. At the bottom, the{' '}
          <b>balance check</b> compares the statement's closing balance (the bank's, when fetched from the bank, or one
          you type) with the account's balance on that date after what Apply would do, and says when it reconciles to the
          cent.
        </Note>
      </>
    ),
  },
  {
    id: 'tools',
    label: 'Tools',
    body: (
      <>
        <H2>Tools</H2>
        <P>Admin/maintenance utilities, organized into four categories:</P>
        <Note>
          <b>Undo, Change History and Recover Rows</b> — three ways back from a mistake, from the quickest to the furthest:
          <ul className="list-disc ml-5 mt-1 space-y-0.5">
            <li><b>Undo</b>: right after you delete, change, move, clear or reconcile transactions, a line at the bottom says what happened. <b>Undo</b> takes
              the whole change back: both sides of a transfer, the categories, the linked cash transaction, the balances and the holdings. <b>Redo</b> brings it back again.</li>
            <li><b>Change History</b> (Tools → Database; for a limited user, in the menu): every change to transactions, their categories and investment transactions, with
              who made it, from where, and the values before and after. Open one to see what undoing it does to the balances, then <b>Undo this change</b>. If a row was
              changed again since, nothing is changed and Oikos says which row it is: undo the later change first. Imports, scheduled tasks and the SQL Interface
              are recorded too. A limited user sees and undoes only their own changes. It keeps 90 days by default: Tools → System → App Settings → <b>Change History</b>.</li>
            <li><b>Recover Rows</b> (Tools → Database → Backup &amp; Restore; admins only): for anything older. Choose a backup and press <b>Load</b>: it is read into a separate
              area, not into your data. The list shows what was deleted or changed since, by account, dates and text. Tick the rows, press <b>Preview</b> to
              see every row that comes back (the other side of a transfer and a trade's cash transaction come along) and the balances before and after, then save. Everything else
              stays as it is, unlike <b>Restore</b>, which replaces the whole database. <b>Close backup</b> removes the separate area; the daily backup does so too.</li>
          </ul>
        </Note>
        <Ul>
          <li>
            <b>💾 Database</b> — Backup &amp; Restore, Change History, Replication, DB Maintenance (table health, recalculate balances,
            referential integrity), SQL Interface (raw queries), Data Export, and several targeted "Fix …"
            tools for transfer mirrors, sign mismatches, investment cash links, and Split/Reverse Split
            corporate actions recorded but never applied to holdings.
          </li>
          <li>
            <b>⚙️ System</b> — App Settings (decimal/thousands separators, date format, week-start day, reporting
            currency, default transfer payee name, trailing stop %, which alert groups the Dashboard shows and in what order, days of change history to keep) and Scheduled Tasks (cron-style jobs: e.g. the monthly/weekly
            AI summaries). App Settings — and every other saved preference across the app (report filters,
            last-used tabs, account selections, etc.) — are stored server-side, so they follow you across
            browsers, devices, and however you access Oikos (LAN IP, hostname, or remotely), instead of being
            tied to one browser's local storage. The date format applies to every date field too: type the
            date in that format (with <code>/</code>, <code>-</code> or <code>.</code> between the parts;
            a year-first <code>2026-11-03</code> always works), or open the calendar with the icon at the
            right of the field or Alt+↓. On a phone the field opens the number keypad, which has no <code>/</code>: just type
            the digits (<code>13112026</code>) and the separators are added as you go; tapping the calendar icon opens the
            phone's own date picker. A date that does not exist is outlined in red and not used.
          </li>
          <li>
            <b>Scheduled Tasks: when one fails.</b> The Dashboard shows an alert in the group <b>System</b> with the reason; click it to see the log of that task only. The same log
            opens from <b>Log</b> or <b>✗ Error</b> next to the task. A task that runs every few minutes alerts only after failing at least twice, for half an hour, because a single miss
            puts itself right. The alert goes away when the task works again; a dismissed one comes back when it fails anew. To have it on your phone, tick <b>System</b> under App Settings → Telegram Alerts.
            Tasks that run on a day (monthly, weekly or daily) keep to the schedule you set, and a task you switch off does not run until you switch it on again; you can still start it by hand with ▶.
          </li>
          <li><b>Checks in the background.</b> The checks behind the "Fix …" tools, Investment Data Quality and the referential integrity check run every hour (Scheduled Tasks → <b>Data Checks</b>). When one finds something, the Dashboard shows an alert in <b>Corporate Actions &amp; Data</b>; click it to open the tool. Nothing is fixed by itself. The alert goes away once the rows are fixed, and a dismissed one comes back only when a new row turns up. Splits that do not add up have an alert for each transaction.</li>
          <li><b>🩺 Investment Data Quality</b> (under Database) — investment transactions whose quantity × price, totals and exchange rate do not fit together. Double-click one to edit it; its cash transaction and your holdings follow. If one is right as it is, choose <b>Ignore</b>: it is not changed and not raised again (<b>Show ignored</b> brings it back). Checks on prices are in Market Data → Anomalies.</li>
          <li><b>📋 Logs</b> — log viewer for the app (<code>app.log</code>) and the scheduler (<code>scheduler.log</code>), filtered by level and keyword. <b>Show</b> narrows it to one scheduled task: its last run or all runs kept (about the last 1–2 MB), with the result on top. Both files are written to the <code>logs</code> folder (<code>LOG_DIR</code> in Docker, mounted in both containers), up to 5 MB each with three older files kept. The web requests themselves are not logged there. A few <i>HTTP Error 401 … Invalid Crumb</i> lines at the start of the securities info refresh are expected: Yahoo turns away the first parallel requests until it has issued its access token, and those securities are retried on their own a few seconds later (<i>retrying N security(ies) after an Invalid Crumb error</i>); one that still fails is left as it was for that run.</li>
        </Ul>
        <Note>
          <b>Backup &amp; Restore</b> is here — take a backup before running any of the bulk "Fix …" tools,
          since they write directly to the database. The same dumps can keep a second server ready to take
          over (copied there daily and restored on it when needed); INSTALL.md, under <i>A standby server</i>, describes it
          step by step, together with failing back. <b>Restore</b> replaces the whole database, and works on an empty one too
          (a newly installed server: sign in with the first admin from <code>.env</code>, restore, then sign in again with
          your own account). Pick the file from the list where you can — an upload stops at 500 MB.
        </Note>
        <Note>
          <b>Replication</b> shows whether a standby database follows this one live (Postgres streaming replication),
          for a server kept ready to take over. It lists each connected standby (its address, state, how far behind it
          is and its replay lag; a lag shown as <i>none (idle)</i> just means nothing has changed lately) and each
          replication slot (in use, how many changes the database keeps for that standby, and the room left before the{' '}
          <i>max_slot_wal_keep_size</i> limit). It refreshes every 30 seconds. When Oikos runs on the standby itself, it
          shows what it receives from the primary instead. With no replication set up, it says so and raises nothing.
          A problem is raised as an alert in the <b>System</b> group, on the Dashboard and the Alerts page (and on
          Telegram, if the group is ticked there): a standby not connected for 30 minutes or more (an error after a
          day), one more than an hour behind, or the changes kept for it close to the limit or past it — then the
          standby can no longer catch up and must be seeded again from a fresh base backup. A standby that restarts
          briefly (for an update) catches up by itself and raises nothing. Dismissing the alert silences that outage
          only.
          INSTALL.md, under <i>A standby server</i>, describes both ways to keep a second server ready to take over —
          restoring the daily dumps on it, or live replication — each with its setup, failing over and failing back.
        </Note>
      </>
    ),
  },
  {
    id: 'ai-assistant',
    label: 'AI Assistant',
    body: (
      <>
        <H2>AI Assistant</H2>
        <P>
          A chat interface for asking questions about your finances in plain language — e.g. "What was my
          total spending last month?" or "How has my net worth changed over the last 12 months?". It reasons
          over your data using tools (visible via the collapsible "reasoning steps" under each answer) rather
          than guessing. It can also search the web for anything not in your database or its financial
          knowledge base — current stock/crypto prices, recent news, general facts.
        </P>
        <P>
          Twenty-one kinds of question have ready-made tools, so the answer comes from the same query as the Reports rather than
          from SQL the model writes itself: <b>spending vs budget</b> ("Which categories did I overspend in Q1 2026?" —
          each category's annual budget from Reports → Budget pro-rated to the period's days, the ones over it by
          how much, and the totals), <b>spending by category</b> ("Where did my money go last month?", by full path) and
          <b>where spending could be reduced</b> ("Where can I save money?" — taxes and reimbursed business costs left
          out, mostly fixed costs as one total, the largest flexible categories against the same days a year before, the ones
          that grew most and what a 20% cut of the five largest would save a year) and the <b>transactions behind a category</b> ("Show me the Dental spending in Q1 2026") and <b>how your holdings
          performed</b> ("Which were my 10 worst performing investments today?" — today is the latest close against the
          one before; a period such as this month or YTD, the latest close against the last one before it; "since
          purchase", the value against its FIFO cost; in EUR, all accounts together) and <b>portfolio value and net
          worth</b> ("What is my current portfolio value?" — the Dashboard's own figures, by account, with the change
          since yesterday, last month and last year) and <b>how net worth changed</b> ("How has my net worth changed over
          the last 3 months?" — month-end values to today, and the change in cash, investments, pension &amp; savings and
          assets; changes include money moved in or out) and <b>where that change came from</b> ("Where does my net worth
          growth come from, investments or income vs expenses?", "How much did I save this year?" — over the last 12 months
          by default: income less expenses from your categorised transactions, tax counted as an expense, against investment
          gains and the rest — pension &amp; savings growth, asset values, exchange rates, money without a category) and <b>investment P&amp;L</b> ("What's my YTD P&amp;L in total and
          per investment account?" — the figures of Reports → Inv. Performance, realized and unrealized, for today, this
          week, month, quarter, year to date or all time). A question that plainly asks one of these — with words such as
          overspend or budget, total spending, net worth or portfolio value, best or worst performing — goes straight to
          its tool without the AI model, so it is answered in a second or two, and so does a short follow-up such as
          "and my net worth?". Their result is the
          answer, word for word. A period can be a quarter (Q1 2026), a month (March 2026), a year, "last month",
          "this year" or two dates. The chat remembers the last few exchanges, so a follow-up such as "Can you give more
          details?" after a budget answer lists the transactions of the categories most over budget.
        </P>
        <P>
          The others: <b>upcoming bills</b> ("What's due next month?", "Will I have enough on Payroll 0095?" — Reports → Cash
          Flow Forecast: scheduled and recurring payments, usual spending, card payments, dividends and bond maturities, and
          any account that would go below zero, when, by how much and because of which payments), <b>subscriptions</b> ("What
          subscriptions do I pay?" — recurring templates, and payees charged a steady amount in at least 3 of the last 4 months,
          with the yearly cost and any price rise), <b>two periods compared</b> ("October vs September", "Did I spend more this
          month than last?" — a month still running against the same days of the other), <b>spending at a payee</b> ("How much
          did I spend at Sklavenitis this year?", "Top 10 shops"), <b>income</b> (by source and month, against a year before),
          <b>dividends and interest</b> (received, and expected over the next 12 months), <b>taxes</b> (by kind and month, as a
          share of gross income), <b>credit cards</b> (owed, limit, available, statement day, next payment, the bank's figure),
          <b>account balances</b> ("What's the balance of Alpha IRIS?", "Do my accounts match the bank?" — an account named by a
          word or its last 4 digits), <b>unusual transactions</b> (far above a payee's usual amount, large first payments to a
          new payee, possible double charges, categories above their usual), <b>allocation</b> (asset classes against the
          targets of Portfolio Analysis, by currency and by country) and <b>why something is moving</b> ("Why are silver and gold
          falling?" — the price moves of the securities named, held ones and spot prices first, what you hold of them and its
          P&amp;L this month, and the news: what Oikos stored for them over two weeks and a news search of the past week; it lists
          the headlines rather than inventing a cause). The <b>transaction search</b> the model can use looks through your own
          transactions by meaning; it is not a source of market or general knowledge.
        </P>
        <P>
          The same underlying engine also generates the scheduled <b>Monthly</b> and <b>Weekly AI Summary</b>{' '}
          jobs (configurable under Tools → Scheduled Tasks), which write a short plain-English recap of cash
          flow, investment P&amp;L, and net worth — shown on the Dashboard. Both end with numbered lists that Oikos
          writes itself rather than the AI model, so they are always complete and one item per line: the 10 largest
          spending categories by full path (<i>Household : Super Market</i>, net of refunds), then the monthly one's
          top 10 payees and the weekly one's 5 largest transactions (payee, amount, income or expense, date). The amounts in the AI&apos;s own text are checked against your figures, as in Year in Review. <b>Regenerate</b> rewrites a past
          week or month in the current layout. A larger local model (<code>OLLAMA_MODEL</code>, e.g. <code>llama3.1:8b</code>)
          follows the layout more closely than the default <code>llama3.2:3b</code>. The <b>annual</b> summary is in Reports → <b>Year in Review</b>, with the year's figures and a <b>Re-run AI</b> button.
        </P>
        <H3>Claude Desktop / Claude Code (MCP)</H3>
        <P>
          Separate from the in-app chat above: <code>mcp_server.py</code> in the repo root is a read-only{' '}
          <a href="https://modelcontextprotocol.io" target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">MCP</a>{' '}
          server that lets Claude Desktop or Claude Code — running on any machine, not just this one — answer
          questions against your real Oikos data over HTTPS, the same way a browser does. It's read-only by
          construction (the one tool it exposes only ever issues GET requests, hardcoded — every mutating Oikos
          endpoint is POST/PUT/DELETE, so nothing reachable through it can create, edit, or delete a record) and
          never touches the database directly — it only calls Oikos's own REST API over HTTPS, so there's no DB
          credential of any kind involved. It also strips IBANs, account/card numbers, passwords, API
          keys/secrets/tokens, emails, and phone numbers out of every response before Claude sees it, and blocks
          the broker-integration settings endpoints (<code>/api/bank/*</code>) outright. Fully standalone (just
          the <code>mcp</code>/<code>requests</code> Python packages — the machine running Claude Desktop doesn't
          need a full Oikos checkout). Its built-in list of ready-to-use endpoints (<code>list_endpoints</code>) covers the main figures, and
          <code>oikos_get</code> reaches any other GET path — for the Action verdicts, for example, <code>/api/reports/action-signals</code> (add
          <code>held_only=true</code> or <code>action=Reduce,Sell</code> to narrow it). See <b>INSTALL.md</b>'s "Optional: Connecting Claude to Oikos" section for
          setup.
        </P>
        <Note>
          Give it its own <b>Read-only</b> user (Account → Users and access): admins need two-factor sign-in, which a program cannot
          type. Give that user the accounts it should see, and tick <i>Sees the household's Plan, Retirement plans, Budgets and Goals</i>:
          otherwise it reads that user's own Plan, which is always empty.
        </Note>
      </>
    ),
  },
  {
    id: 'tips',
    label: 'Tips & Interface',
    body: (
      <>
        <H2>Tips &amp; Interface</H2>
        <H3>Users and access</H3>
        <P>
          Every person who logs in has a <b>role</b>, set by an admin in <b>Account</b> (bottom of the sidebar → Users and access):
        </P>
        <Note>
          <b>Admin</b> — everything, on every account (the users that existed before roles were added are admins). <b>Limited</b> — reads and changes only the accounts an admin has mapped to the user.
          <b>Read-only</b> — reads those accounts and changes nothing. The accounts of a Limited or Read-only user are picked from a list, or added from a saved Account Preset; an account linked to a
          mapped one (a brokerage's cash account) comes with it, unless other accounts share it too — one cash account behind several people's brokerages goes to none of them, so tick it by hand if it should be shared. To add a user choose the role and the accounts, or edit a user later to change either (or set a new password). Changing a role logs the user out,
          the last admin cannot be demoted or removed, and nobody can remove their own account.
        </Note>
        <Note>
          A Limited or Read-only user uses the whole app <i>over their own accounts</i>: the <b>Dashboard</b> (net worth, accounts, bills, insights, alerts), the <b>Cash Register</b>, <b>Investments</b>,
          <b>Recurring</b>, <b>Reports</b>, <b>Alerts</b>, <b>News</b>, <b>Market Data</b> and <b>Static Data</b>, with <b>Help</b> and the <b>Release Notes</b>. Everything they see is narrowed to the
          accounts mapped to them — balances, net worth, holdings, transactions, reports, forecasts, alerts and the counts in Static Data — and what is not theirs does not show at all. The AI Assistant, Importers and
          Tools are admin-only, and so are the household's AI summaries on the Dashboard, the private funds, the home inventory, the watchlist and dismissing an alert. <b>Static Data</b> and <b>Market Data</b> are read-only for them:
          the buttons that add, edit, delete, merge, save or download are hidden. For a Read-only user the New / Transfer / Clear / Reconcile / Move / Delete controls and the editing of transactions and holdings are
          hidden too. A transfer to or from an account that is not theirs shows as <b>External account</b> (🔒) and cannot be edited or deleted from their side, since the other half of it is somebody else's.
          The limits are enforced by the server, not just hidden — a request for another account, or a change by a Read-only user, is refused with a short notice.
        </Note>
        <Note>
          Each user's <b>Account Presets</b>, saved <b>Custom Reports</b> and the place they left off (the last report and tab, the preset chosen in each report, filters, layout) are their own too: a Limited user does not
          see the admin's presets and can create their own from their accounts.
        </Note>
        <Note>
          A Limited user keeps their <b>own Plan</b> (the dated steps), <b>Retirement plans</b>, <b>Budgets</b> and <b>Goals</b>, apart from the household's and from every other user's: each starts empty,
          the Retirement planner and Budget vs Actual work from their accounts, and the Telegram reminder and the AI summaries stay with the admin. A Read-only user can read but not change them.
          A Read-only user can instead be set to see the <b>household's</b> Plan, Retirement plans, Budgets and Goals (edit the user, tick
          <i>Sees the household's Plan…</i>): useful for the login an MCP server or an assistant uses, which has none of its own. It still
          cannot change them, and their text and saved figures can mention accounts the user is not given.
          Everyone can change their own password under Account.
        </Note>
        <H3>Signing in from the internet</H3>
        <Note>
          After <b>5 failed sign-ins</b> for a username in 15 minutes, that username is refused for 15 minutes from anywhere, with <i>Too many failed sign-ins</i>.
          The lockout also applies to an address that fails 20 times in 15 minutes, whatever usernames it tries. While it lasts, even the right password does not get in.
          A successful sign-in clears that username's failures, so the odd typo never adds up; wrong two-factor codes count as failures too. The API documentation (<code>/api/docs</code>) needs a sign-in too.
          Oikos also tells browsers never to show it inside another site's page, and, at the public address, to use HTTPS only.
          For the strongest protection, put Cloudflare Access (or another login gate) in front of the public address, so only people you list ever reach the sign-in page.
        </Note>
        <H3>Two-factor sign-in</H3>
        <P>
          With two-factor sign-in, signing in asks for a <b>6-digit code</b> from an authenticator app on your phone (Google or Microsoft Authenticator,
          1Password, Bitwarden and the like) after the password, so a stolen or guessed password alone does not get in — at home as well as from the internet.
          It is <b>required for admins</b>: an admin's next sign-in sets it up (scan the QR code, type the first code). Other users can turn it on in <b>Account</b>.
        </P>
        <ul className="list-disc pl-5 text-sm text-slate-600 space-y-1 mb-3">
          <li><b>Recovery codes</b> — ten one-time codes, shown once when you turn it on. Keep them in your password manager or print them: each signs you in once
            if you lose your phone (<i>Lost your phone? Use a recovery code</i> on the sign-in page). <b>New recovery codes</b> in Account replaces them all.</li>
          <li><b>Trust this device for 30 days</b> — tick it when you type the code and that browser skips the code for 30 days. Account lists the trusted devices;
            forget one (a lost phone, a shared computer) and it asks for the code again.</li>
          <li><b>A new phone</b> — Account → Turn off and on again (users), or for an admin: another admin resets it (the shield in Users and access) and the next sign-in sets it up.</li>
          <li><b>Turning it on signs you out elsewhere</b> — your other sessions, opened without the code, end; this one carries on.</li>
        </ul>
        <Note>
          The authenticator secrets are stored encrypted, with a key kept in a folder of its own on the server (the one mounted at <code>/app/secrets</code>, see docker-compose.yml; in the all-in-one image, for Unraid and Windows, <code>secrets</code> in the folder or volume mounted at <code>/data</code>), outside the
          database and its backups. Keep a copy of that folder somewhere safe: without it every user's two-factor has to be reset. If no admin can sign in
          (every admin lost their phone and recovery codes), reset one from the server: <code>docker exec oikos python -m api.mfa_reset &lt;username&gt;</code>, with the name of your container (on Unraid <code>Oikos</code>).
          If that folder is not mounted, two-factor cannot be used: an admin then signs in with the password alone, and the sign-in page says so and why.
          A program that signs in with a username and password (the Claude MCP connector, say) cannot type a code: give it a Read-only user, which does not need two-factor.
        </Note>
        <H3>Sidebar</H3>
        <P>
          Click the panel icon at the top of the sidebar (next to "Oikos") to collapse it to icon-only and
          reclaim horizontal space — the collapsed state is remembered across visits. On a phone or narrow
          window, the sidebar hides behind a hamburger button (top-left) and slides in as an overlay when tapped,
          instead of a permanent icon-only rail.
        </P>
        <H3>On a phone</H3>
        <P>
          Oikos works as a home-screen app (Safari → Share → Add to Home Screen). On a phone it fits the visible screen rather than the full-height
          page, keeps clear of the notch and the home bar, uses tighter margins, and makes buttons, tabs and menu items bigger to hit. Fields use
          16-pixel text so iOS no longer zooms the page in when you tap one. Charts shed their wide side margins and no longer zoom when you drag a
          finger across them, so the page scrolls instead; tap a point for its figure. The wide report tables scroll sideways with their first column pinned.
        </P>
        <P>
          The top of the screen is an app bar with the menu button and the page's title. <b>Cash Register</b> and <b>Investments</b> show their
          transactions, holdings and cash movements as <b>cards</b> (tap one to open or edit it, <i>Load more</i> for older ones), with a floating
          <b> +</b> button for a new transaction and a <b>⋯</b> menu for the less common actions (Clear, Reconcile, Transfer, Sync). The
          <b> Dashboard</b> puts Net Worth across the full width; <b>Security Detail</b> scrolls its tabs sideways and lays its forms out in two
          columns; in Security Detail the holdings by account, transactions, dividends and corporate actions are cards too; and the transaction forms stack their longer fields one under the other. Every grid (Market Data, Static Data, Security Detail, Currency Detail, the Reports grids) becomes a list of cards on a phone — the first column as the title, the next fields in two columns with <i>Show more fields</i>, a Sort choice, and Edit / Delete on the card — and nothing is wider than the screen: button rows and selectors wrap, long names break, and tables scroll with their first column pinned. The tables of the P&amp;L, Income &amp; Expense and Cash Flow Forecast reports are cards too — the first column as the title, each figure under its own small label — and tapping an account, expanding a category or editing a price works as it does in the table. Their headers are hidden there, so the P&amp;L tables have a <b>Sort by</b> list with a ▲/▼ button above the cards instead; it keeps the same sort as the column headers on a computer. The same goes for the rest of the app: any other list-like table (Tools, Importers, Recurring, the report breakdowns, the dialogs) is turned into cards automatically, while true grids of numbers — such as a month-by-month matrix or a correlation table — stay a table that scrolls sideways with its first column pinned. Checkbox and radio rows keep their text beside the box, and the transfer dialogs stack their fields. On a computer none of this changes.
        </P>
        <H3>Theme</H3>
        <P>Light / System / Dark, switchable at the bottom of the sidebar.</P>
        <H3>Currency</H3>
        <P>All figures are converted to a single reporting currency (EUR by default) using historical FX rates as of each date (the last stored rate before it on a day without one), so historical comparisons stay meaningful even if you hold multi-currency accounts.</P>
        <H3>Persisted filters</H3>
        <P>
          Most report filters (date range, grouping, account selection, tab choice) are remembered server-side,
          so returning to a report picks up where you left off — on any browser, device, or however you access
          Oikos (LAN IP, hostname, or remotely).
        </P>
        <H3>Rearranging, hiding, and filtering table columns</H3>
        <P>
          Drag a column header left or right to reorder it in any data table (Cash Register, Investments,
          Static Data, Market Data, Security Detail, and more). The <b>Columns</b> button next to each table
          opens a checklist to show or hide individual columns. The new order, visibility, and any manual
          column width are remembered the same way as other saved view settings, so they follow you across
          reloads and devices.
        </P>
        <P>
          The small 🔻 icon on a column header opens that column's own filter (e.g. "Contains" for text,
          "Equals"/"Greater than" for numbers) — separate from a table's top-of-page Search box, and combinable
          across as many columns at once as you like. Like column order/width, an active column filter is
          remembered too: it survives clicking through to another page (e.g. a filtered Security Name in Market
          Data → Securities → its own Security Detail page) and back, instead of silently resetting to the full
          list. A <b>✕ Clear Filters</b> button appears next to <b>Columns</b> whenever any column filter is
          active, to drop them all in one click.
        </P>
        <H3>Copying a table to Excel</H3>
        <P>
          The <b>Copy to Excel</b> button next to <b>Columns</b> copies that table to the clipboard as
          tab-separated data — paste straight into Excel or Google Sheets and it lands in real columns, not one
          long line of text. It copies exactly what's on screen: current sort, any active search/filter, and
          only the columns you've currently got visible.
        </P>
        <P>
          In <b>Reports</b>, <b>⬇ Export to Excel</b> at the top right saves the open report to one Excel
          file (<code>.xlsx</code>): the figures in the boxes on a first sheet, <b>Key Figures</b>, then one sheet per table, named
          after the table's heading — as on screen, with your
          current filters and options. Amounts, percentages and dates are real numbers and dates in Excel, so they can be
          added up and sorted. Nothing has to be expanded first: collapsed sections and lists cut to their first rows are
          exported in full. Where rows open into transactions, those go on a second sheet whose name ends in <b>detail</b>, and a table
          with groups inside groups gets a <b>Level</b> column: filter it to one level before adding up. The export covers the
          sub-tab you are on, except on <b>Investment Tax</b>, where one file holds all five tabs for the chosen year and accounts.
        </P>
        <Note>
          Cash Register's transaction table loads rows as you scroll (not all at once), so Copy to Excel there
          only copies whichever rows have already loaded — scroll through the range you want first.
        </Note>
        <H3>Version info</H3>
        <P>
          The sidebar footer shows the release version — for example <code>v2026-10-26.0</code>. A version is{' '}
          <code>vYYYY-MM-DD.HF</code>: the date of the release and
          its hot-fix number, <code>0</code> for the first release of a day, then <code>1</code>, <code>2</code> … Hover over it for the
          exact git commit — useful when reporting an issue, since it pins down precisely which code is running (a build
          that is not a release, such as a local build of an untagged commit, shows the commit hash instead). The same
          version is the Docker image tag (<code>atsob/oikos:v2026-10-26.0</code>), so rolling back is pointing the
          compose file at an older tag. The{' '}
          <b>Release Notes</b> page (below Help in the sidebar) lists what's actually changed release to
          release.
        </P>
        <H3>Reasonable defaults, always overridable</H3>
        <P>
          Where a report has to choose a default (e.g. whether closed accounts count), it's chosen to match
          what that specific report is for — a historical report defaults to including closed accounts; a
          current-snapshot view defaults to excluding them. A checkbox is always available to flip it.
        </P>

        <H2>Workflows</H2>
        <P>Step-by-step guides for real-world situations that touch more than one part of the app at once.</P>
        <H3>Workflow: Recording a New Loan (e.g. Buying a House with a Mortgage)</H3>
        <P>
          Taking out a loan involves three things at once — a new asset (if the loan financed one), a new
          liability, and possibly some of your own cash — so it takes a couple of one-time transactions to set
          up correctly. Worked example: borrowing €200,000 from a bank to help buy a €250,000 house, putting down
          €50,000 of your own cash.
        </P>
        <Ol>
          <li>
            <b>Create two accounts</b> (Static Data → Accounts): a <b>Real Estate</b> account for the house
            (leave its balance at 0 for now), and a <b>Loan</b> account for the mortgage — fill in Loan Type,
            Opening Date, Interest Rate, Original Length, Compounding Period, Payment Schedule, Next Payment Due,
            and set <b>Linked Asset Account</b> to the house account (this is what makes the Equity view work
            later).
          </li>
          <li>
            <b>Record the closing as two Transfers</b> (New Transaction → Transfer), both dated the closing date
            — this is what sets the accounts' real balances, since Original Balance alone is just reference
            data for the payoff calculator, not something that moves money on its own:
            <Ul>
              <li>Transfer <b>Mortgage → House, €200,000</b> — sets the loan to −€200,000 owed and adds
                €200,000 to the house's balance in one move.</li>
              <li>Transfer <b>Cash/Checking → House, €50,000</b> (your down payment) — brings the house's
                balance up to its full €250,000 purchase price.</li>
            </Ul>
            End state: House = €250,000, Mortgage = −€200,000, Cash down €50,000 — matching real double-entry
            accounting (assets = liabilities + your own contribution). If the bank paid the seller directly and
            your down payment isn't otherwise being tracked here, the Mortgage → House transfer on its own is
            enough.
          </li>
          <li>
            <b>Going forward, use Loan Amortization's Record button</b> each period to post the payment — it
            handles the Cash → Mortgage principal transfer and the separate Interest expense for you. The house's
            balance doesn't move during regular payments; if you want to reflect market appreciation over time,
            that's a separate manual balance update on the Real Estate account itself.
          </li>
        </Ol>

        <H3>Workflow: Cashing Out a Pension (or Other Investment Account) to a Bank Account</H3>
        <P>
          Pension, Brokerage, Other Investment, and Margin accounts get their balance entirely from their own{' '}
          <b>Investments</b> entries, not from Transactions — so unlike a Loan or Real Estate account, they can't
          safely be one leg of a Transfer or use an Investments transaction's <b>Cash Account</b> field (that
          field is built for a different purpose — an internal cash sub-account funding a Buy/Sell — and produces
          backwards amounts for money leaving to an external account). The money actually arriving in your bank
          account has to be captured as two separate, unlinked entries instead. Worked example: a pension worth
          €80,000 cashed out, €12,000 withheld as tax, €68,000 landing in Checking.
        </P>
        <Ol>
          <li>
            <b>On the Pension account</b> (Investments → New Transaction): action <b>CashOut</b>, Total (acc.
            currency) = €80,000 (the gross value), <b>Withholding Tax</b> = −€12,000 (negative) — and leave{' '}
            <b>Cash Account</b> set to "— none —". This zeroes the pension out correctly on its own; the tax
            amount doesn't need to be entered on the payment amount, it's on this transaction.
          </li>
          <li>
            <b>On the destination account</b> (Cash Register → New Transaction, <i>not</i> Transfer): a plain
            deposit for the net amount, €68,000 — same date, a description that references the event, and a
            category that won't inflate Income & Expense reports as if it were a month of salary (an{' '}
            <b>Investment</b>-type category works well here, e.g. "Pension / Retirement Distribution").
          </li>
        </Ol>
        <Note>
          Because these two entries aren't structurally linked (no shared Transfer, no target account), the
          destination side won't show "Transfer to/from" the way a real transfer does — it just reads as a plain
          deposit. That's the deliberate trade-off for keeping the investment account's balance correct. If a
          Pension/Brokerage/Other Investment/Margin account's balance ever looks wrong after any editing, Investments →{' '}
          <b>Recalculate Balances</b> recomputes it straight from its own Investments history.
        </Note>
      </>
    ),
  },
]

// ── Search index ────────────────────────────────────────────────────────────
// Built once from SECTIONS (a module-level constant, never changes at runtime):
// walks each section's top-level children, grouping everything under whichever
// H2/H3 heading precedes it — so a search result can point at the specific
// paragraph it matched, not just "somewhere in this whole page". Anchor ids
// match what H2/H3 render as their own `id` attribute (see slugify above), so
// jumping to a result is a plain scrollIntoView.
type SearchEntry = { sectionId: string; sectionLabel: string; heading: string; anchorId: string; text: string }

function buildSearchIndex(): SearchEntry[] {
  const entries: SearchEntry[] = []
  for (const section of SECTIONS) {
    const body = section.body as React.ReactElement<{ children?: React.ReactNode }>
    const kids = body.props.children
    const list = Array.isArray(kids) ? kids : [kids]
    let heading = section.label
    let anchorId = ''
    let buffer: string[] = []
    const flush = () => {
      const text = buffer.join(' ').trim()
      if (text) entries.push({ sectionId: section.id, sectionLabel: section.label, heading, anchorId, text })
      buffer = []
    }
    for (const child of list) {
      if (!React.isValidElement(child)) continue
      if (child.type === H2 || child.type === H3) {
        flush()
        heading = textOf(child)
        anchorId = slugify(heading)
      } else {
        buffer.push(textOf(child))
      }
    }
    flush()
  }
  return entries
}
const SEARCH_INDEX = buildSearchIndex()

// Short excerpt centered on the first match, for the results list.
function snippet(text: string, query: string, len = 140): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase())
  if (idx < 0) return text.length > len ? text.slice(0, len) + '…' : text
  const start = Math.max(0, idx - 40)
  const end = Math.min(text.length, idx + query.length + 90)
  return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '')
}

export default function Help() {
  const [active, setActive] = useState(SECTIONS[0].id)
  const [query, setQuery] = useState('')
  const pendingAnchor = useRef<string | null>(null)       // where to scroll once the chosen section is on screen
  const current = SECTIONS.find(s => s.id === active) ?? SECTIONS[0]

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    return SEARCH_INDEX.filter(e => e.text.toLowerCase().includes(q) || e.heading.toLowerCase().includes(q)).slice(0, 25)
  }, [query])

  // Runs after switching `active` re-renders the target section's body, so the
  // anchor element actually exists in the DOM by the time this fires.
  useEffect(() => {
    const id = pendingAnchor.current
    if (!id) return
    pendingAnchor.current = null
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })

  const goToResult = (e: SearchEntry) => {
    setQuery('')
    pendingAnchor.current = e.anchorId
    setActive(e.sectionId)
  }

  const searching = query.trim().length >= 2

  return (
    <div className="flex flex-col md:flex-row h-full">
      <nav className="shrink-0 md:w-52 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50 flex flex-row md:flex-col overflow-x-auto md:overflow-y-auto py-1 md:py-4">
        <p className="hidden md:block px-4 text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">User Guide</p>
        {SECTIONS.map(s => (
          <button key={s.id} onClick={() => { setActive(s.id); setQuery('') }}
            className={`text-left px-4 py-2 text-sm whitespace-nowrap transition-colors border-b-2 md:border-b-0 md:border-r-2 ${active === s.id && !searching ? 'bg-blue-50 text-blue-700 font-semibold border-blue-600' : 'text-slate-600 hover:bg-slate-100 border-transparent'}`}>
            {s.label}
          </button>
        ))}
      </nav>

      <div className="flex-1 min-w-0 overflow-auto">
        <PageHeader title="Help & User Guide" subtitle="How Oikos is organized and how to use it" />
        <div className="px-3 sm:px-6 pt-4">
          <div className="relative max-w-md">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="w-full pl-8 pr-3 py-1.5 text-sm rounded-md border border-slate-300 focus:outline-none focus:ring-1 focus:ring-blue-500"
              placeholder="Search Help…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
        </div>
        <div className="px-3 sm:px-6 py-6 max-w-3xl [overflow-wrap:anywhere]">
          {searching ? (
            <div>
              <p className="text-xs text-slate-400 mb-3">
                {results.length} result{results.length !== 1 ? 's' : ''} for "{query}"
              </p>
              <div className="space-y-2">
                {results.map((r, i) => (
                  <button key={i} onClick={() => goToResult(r)}
                    className="block w-full text-left border border-slate-200 rounded-lg px-3 py-2 hover:bg-slate-50 hover:border-slate-300 transition-colors">
                    <p className="text-xs text-slate-400">{r.sectionLabel}</p>
                    <p className="text-sm font-semibold text-slate-700">{r.heading}</p>
                    <p className="text-xs text-slate-500 mt-0.5">{snippet(r.text, query)}</p>
                  </button>
                ))}
                {results.length === 0 && <p className="text-sm text-slate-400">No matches — try a different word.</p>}
              </div>
            </div>
          ) : current.body}
        </div>
      </div>
    </div>
  )
}
