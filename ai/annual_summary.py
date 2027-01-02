"""
Annual AI Financial Summary — Reports → Year in Review
=====================================================
The year's figures come from the same queries as the other Reports tabs (Net Worth, Income &
Expense, Budget & Spending, Inv. Performance, dividends), so the numbers here always match
theirs. The LLM gets those figures only, as a compact DATA block, and writes the narrative; the
tables and charts on the tab are drawn from the figures, not from the text.

Statements, late dividends and the year's last prices keep arriving in January, so a summary
can be re-run at any time (the tab's Re-run AI, or the scheduler's January runs). Each run
stores the figures it was written from, and the tab says when today's figures differ from them.

Usage:
    python -m ai.annual_summary                 # the year just finished
    python -m ai.annual_summary --year 2026     # any year (a year still running is summarised to date)
"""

import argparse
import json
import logging
import textwrap
import warnings
from datetime import date, datetime, timedelta

warnings.filterwarnings("ignore", message="pandas only supports SQLAlchemy connectable")

from database.connection import get_connection

log = logging.getLogger(__name__)

_CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS AI_Annual_Summaries (
    Year         INTEGER NOT NULL,
    Accounts_Key TEXT NOT NULL DEFAULT '',
    Preset_Id    INTEGER,
    Preset_Name  TEXT,
    Generated_At TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    Summary_Text TEXT NOT NULL,
    Figures      JSONB,
    PRIMARY KEY (Year, Accounts_Key)
);
"""

# The figures the "changed since the AI wrote this" check compares, with the euro difference that counts as a change.
_STALE_KEYS = (("net_worth", "end"), ("cash_flow", "income"), ("cash_flow", "expense"), ("cash_flow", "tax"),
               ("investments", "result"), ("investments", "dividends"))
_STALE_EUR = 1.0


def ensure_table(conn=None):
    own = conn is None
    conn = conn or get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(_CREATE_TABLE_SQL)
            cur.execute("SELECT 1 FROM information_schema.columns WHERE table_name = 'ai_annual_summaries' AND column_name = 'preset_id'")
            if not cur.fetchone():
                cur.execute("ALTER TABLE AI_Annual_Summaries ADD COLUMN IF NOT EXISTS Preset_Id INTEGER")
        conn.commit()
    finally:
        if own:
            conn.close()


def accounts_key(account_ids) -> str:
    """The stored key of a set of accounts: '' for every account (the Full Portfolio), else the sorted ids, e.g. '3,7,12'."""
    if not account_ids:
        return ""
    return ",".join(str(i) for i in sorted({int(x) for x in account_ids}))


def _ids(key: str) -> list[int] | None:
    return [int(x) for x in key.split(",")] if key else None


# ──────────────────────────────────────────────────────────────────────────────
# FIGURES — every part limited to the accounts of an Account Preset when one is given (None = every account)
# ──────────────────────────────────────────────────────────────────────────────

def _f(v) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0.0
    return 0.0 if x != x else x          # NaN → 0


def _year_bounds(year: int) -> tuple[str, str, bool]:
    """(first day, last day counted, still running). A year still running ends today."""
    today = date.today()
    if year > today.year:
        raise ValueError(f"{year} has not started yet")
    end = date(year, 12, 31)
    partial = end > today
    return f"{year}-01-01", (today if partial else end).isoformat(), partial


def _csv(ids: list[int] | None) -> str | None:
    return ",".join(str(i) for i in ids) if ids else None


def _cash_flow(start: str, end: str, ids: list[int] | None = None) -> dict:
    from api.routers.reports import get_income_expense
    months = get_income_expense(start_date=start, end_date=end, account_ids=_csv(ids))
    inc = sum(_f(m["income"]) for m in months)
    intr = sum(_f(m["interest"]) for m in months)
    exp = sum(_f(m["expense"]) for m in months)
    tax = sum(_f(m["tax"]) for m in months)
    net = inc + intr - exp - tax
    return {
        "income": round(inc, 2), "interest": round(intr, 2), "expense": round(exp, 2), "tax": round(tax, 2),
        "net": round(net, 2), "savings_rate": round(net / (inc + intr) * 100, 1) if inc + intr > 0 else None,
        "monthly": [{"month": str(m["month"])[:7], "income": round(_f(m["income"]) + _f(m["interest"]), 2),
                     "expense": round(_f(m["expense"]) + _f(m["tax"]), 2),
                     "net": round(_f(m["income"]) + _f(m["interest"]) - _f(m["expense"]) - _f(m["tax"]), 2)}
                    for m in months],
    }


# Account types → the parts of net worth, as Reports → Net Worth groups them (a margin financing account goes with Investments)
_NW_PART = {"Cash": "cash", "Checking": "cash", "Savings": "cash", "Other": "cash",
            "Brokerage": "investments", "Margin": "investments", "Other Investment": "investments",
            "Pension": "pension", "Real Estate": "assets", "Vehicle": "assets", "Asset": "assets",
            "Credit Card": "liabilities", "Loan": "liabilities", "Liability": "liabilities"}


def _net_worth(year: int, end: str, ids: list[int] | None = None) -> dict:
    """Month-end net worth from the last day of the year before — the sum of Reports → Net Worth's per-account balances,
    so a preset gives the same figures as that tab with the same preset."""
    from api.routers.reports import get_net_worth_by_account
    rows = get_net_worth_by_account(start_date=f"{year - 1}-12-31", end_date=end, grouping="month")
    keep = set(ids) if ids else None
    parts = ("cash", "investments", "pension", "assets", "liabilities")
    by_period: dict[str, dict[str, float]] = {}
    for r in rows:
        if not r.get("is_display_period") or str(r["period"]) < f"{year - 1}-12-31":
            continue
        if keep is not None and int(r["accounts_id"]) not in keep:
            continue
        part = "investments" if r.get("is_margin_financing") else _NW_PART.get(str(r.get("accounts_type")), "cash")
        d = by_period.setdefault(str(r["period"]), {k: 0.0 for k in parts})
        d[part] += _f(r.get("balance_eur"))
    if not by_period:
        return {"start": None, "end": None, "change": None, "series": []}
    series = [{"period": p, **{k: round(v, 2) for k, v in d.items()}, "net_worth": round(sum(d.values()), 2)}
              for p, d in sorted(by_period.items())]
    first, last = series[0], series[-1]
    return {"start": first["net_worth"], "end": last["net_worth"], "change": round(last["net_worth"] - first["net_worth"], 2),
            "start_parts": {k: first[k] for k in parts}, "end_parts": {k: last[k] for k in parts},
            "series": series}


def _investments(year: int, end: str, ids: list[int] | None = None) -> dict:
    """The year's investment result per security — the YTD of Reports → Inv. Performance with the year's last day as "today",
    so the two always agree — and the income from investments received in the year."""
    from api.routers.reports import get_pnl, get_dividends
    try:
        rows = get_pnl(start_date="1900-01-01", end_date=end)
    except Exception:                                    # e.g. a year with no investments at all
        log.exception("Year in Review: P&L for %s failed", year)
        rows = []
    if ids:
        keep = set(ids)
        rows = [r for r in rows if r.get("accounts_id") is not None and int(r["accounts_id"]) in keep]
    by_sec: dict[str, float] = {}
    for r in rows:
        name = r.get("securities_name") or f"#{r.get('securities_id')}"
        by_sec[name] = by_sec.get(name, 0.0) + _f(r.get("pnl_ytd_eur"))
    ranked = sorted(((n, round(v, 2)) for n, v in by_sec.items() if abs(v) >= 0.5), key=lambda x: -x[1])
    divs = get_dividends(start_date=f"{year}-01-01", end_date=end, account_ids=_csv(ids))
    return {
        "result": round(sum(_f(r.get("pnl_ytd_eur")) for r in rows), 2),
        "market": round(sum(_f(r.get("pnl_ytd_market_eur")) for r in rows), 2),
        "fx": round(sum(_f(r.get("pnl_ytd_fx_eur")) for r in rows), 2),
        "realized": round(sum(_f(r.get("realized_pnl_ytd_eur")) for r in rows), 2),
        "dividends": round(sum(_f(d.get("amount_eur")) for d in divs), 2),
        "best": [{"name": n, "pnl": v} for n, v in ranked[:5] if v > 0],
        "worst": [{"name": n, "pnl": v} for n, v in reversed(ranked[-5:]) if v < 0],
    }


def _categories(year: int, end: str, ids: list[int] | None = None) -> dict:
    """The year's 10 largest spending categories (top level, as Budget & Spending shows them) against the year before, and the biggest changes."""
    from api.routers.reports import get_top_categories
    prev_end = f"{year - 1}{end[4:]}"                     # a year still running is compared with the same days of the year before
    if prev_end[5:] == "02-29":
        prev_end = f"{year - 1}-02-28"
    now = {r["category"]: _f(r["total"]) for r in get_top_categories(start_date=f"{year}-01-01", end_date=end, cat_type="Expense", top_n=100, account_ids=_csv(ids))}
    before = {r["category"]: _f(r["total"]) for r in get_top_categories(start_date=f"{year - 1}-01-01", end_date=prev_end, cat_type="Expense", top_n=100, account_ids=_csv(ids))}
    rows = [{"category": c, "total": round(now.get(c, 0.0), 2), "prev_total": round(before.get(c, 0.0), 2),
             "change": round(now.get(c, 0.0) - before.get(c, 0.0), 2)} for c in set(now) | set(before)]
    top = sorted((r for r in rows if r["total"] > 0), key=lambda r: -r["total"])[:10]
    changes = sorted((r for r in rows if abs(r["change"]) >= 1), key=lambda r: -abs(r["change"]))[:6]
    return {"top": top, "changes": changes, "compared_to": f"{year - 1}-01-01 – {prev_end}"}


def _plan(year: int) -> dict:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("""SELECT Status, COUNT(*) FROM Plan_Items
                           WHERE Due_Date BETWEEN %s AND %s AND Owner_Users_Id IS NULL GROUP BY Status""",
                        (f"{year}-01-01", f"{year}-12-31"))
            got = dict(cur.fetchall())
    except Exception:
        conn.rollback()
        got = {}
    finally:
        conn.close()
    return {"done": got.get("done", 0), "skipped": got.get("skipped", 0), "open": got.get("open", 0),
            "total": sum(got.values())}


def _moved_in(start: str, end: str, ids: list[int] | None) -> float:
    """Transfers between the set's accounts and accounts outside it (+ = money that came into the set), in EUR at each day's rate.
    Zero for the full portfolio, where every transfer stays inside."""
    if not ids:
        return 0.0
    from api.routers.reports import day_fx_sql
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"""
            SELECT COALESCE(SUM(t.Total_Amount * {day_fx_sql('t.Date')}), 0)
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %s AND %s AND t.Accounts_Id = ANY(%s)
              AND t.Accounts_Id_Target IS NOT NULL AND NOT (t.Accounts_Id_Target = ANY(%s))""", (start, end, ids, ids))
        return round(_f(cur.fetchone()[0]), 2)
    finally:
        conn.close()


def _part_moves(start: str, end: str, ids: list[int] | None) -> dict:
    """The user's own money that went between the cash accounts and the pension or asset accounts, in EUR, as the cash accounts saw it
    (+ = received). Added to the change in value of those accounts, it leaves what they really gained or lost: a contribution or a payout is no gain or loss.
    A payout is often no transfer but an entry in the bank account under a category that is neither income nor spending: it is recognised
    by the CashOut of a pension account shortly before it and at least as large (the difference is tax or fees taken off)."""
    acct = " AND t.Accounts_Id = ANY(%(ids)s)" if ids else ""
    other = " AND {a}.Accounts_Id = ANY(%(ids)s)" if ids else ""
    from api.routers.reports import day_fx_sql
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"""
            WITH tx AS (
                SELECT t.*, {day_fx_sql('t.Date')} AS rate
                FROM Transactions t
                JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
                WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s{acct}
                  AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
            )
            SELECT CASE WHEN b.Accounts_Type = 'Pension' THEN 'pension' ELSE 'assets' END, SUM(tx.Total_Amount * tx.rate)
            FROM tx JOIN Accounts b ON b.Accounts_Id = tx.Accounts_Id_Target
            WHERE b.Accounts_Type IN ('Pension','Real Estate','Vehicle','Asset'){other.format(a="b")}
            GROUP BY 1
            UNION ALL
            SELECT 'pension', SUM(s.Amount * tx.rate)
            FROM tx
            JOIN Splits s ON s.Transactions_Id = tx.Transactions_Id
            JOIN Categories c ON c.Categories_Id = s.Categories_Id
            WHERE tx.Accounts_Id_Target IS NULL AND c.Categories_Type::text = 'Investment' AND s.Amount > 0
              AND NOT EXISTS (SELECT 1 FROM Investments l WHERE l.Transactions_Id = tx.Transactions_Id)
              AND EXISTS (SELECT 1 FROM Investments i JOIN Accounts p ON p.Accounts_Id = i.Accounts_Id
                          WHERE p.Accounts_Type = 'Pension' AND i.Action = 'CashOut'
                            AND i.Date BETWEEN %(start)s AND %(end)s AND tx.Date BETWEEN i.Date - 7 AND i.Date + 60
                            AND s.Amount <= i.Total_Amount_AccCur + 0.01{other.format(a="p")})""",
                    {"start": start, "end": end, "ids": ids})
        out = {"pension": 0.0, "assets": 0.0}
        for part, amount in cur.fetchall():
            out[part] += _f(amount)
        return {k: round(v, 2) for k, v in out.items()}
    finally:
        conn.close()


def _pension_parts(cur, start: str, end: str, ids: list[int] | None) -> dict:
    """What entered and left the pension accounts, in EUR: `paid` and `off`, a payout and what was withheld from it (tax or fees) before it reached the bank
    (each bank entry belongs to the nearest CashOut, by the same rule as annual_summary._part_moves), and `added`, contributions that did not come from a bank account
    (nor from another pension account: a CashOut that reached no bank account counts against them)."""
    from api.routers.reports import day_fx_sql
    p = {"start": start, "end": end, "ids": ids, "cash": ["Cash", "Checking", "Savings", "Credit Card", "Loan", "Other"]}
    cur.execute(f"""
        WITH got AS (
            SELECT s.Amount * {day_fx_sql('t.Date')} AS eur, o.id
            FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN Categories c ON c.Categories_Id = s.Categories_Id
            JOIN LATERAL (SELECT i.Investments_Id AS id FROM Investments i JOIN Accounts pa ON pa.Accounts_Id = i.Accounts_Id
                          WHERE pa.Accounts_Type = 'Pension' AND i.Action = 'CashOut' AND i.Date BETWEEN %(start)s AND %(end)s AND t.Date BETWEEN i.Date - 7 AND i.Date + 60
                            AND s.Amount <= i.Total_Amount_AccCur + 0.01 AND (%(ids)s::int[] IS NULL OR pa.Accounts_Id = ANY(%(ids)s::int[]))
                          ORDER BY ABS(t.Date - i.Date), i.Investments_Id LIMIT 1) o ON TRUE
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s AND t.Accounts_Id_Target IS NULL AND c.Categories_Type::text = 'Investment' AND s.Amount > 0
              AND a.Accounts_Type::text = ANY(%(cash)s) AND (%(ids)s::int[] IS NULL OR t.Accounts_Id = ANY(%(ids)s::int[]))
              AND NOT EXISTS (SELECT 1 FROM Investments l WHERE l.Transactions_Id = t.Transactions_Id))
        SELECT COALESCE(SUM(x.gross), 0)::float8, COALESCE(SUM(x.gross - x.net), 0)::float8
        FROM (SELECT i.Total_Amount_AccCur * {day_fx_sql('i.Date')} AS gross, (SELECT SUM(eur) FROM got WHERE got.id = i.Investments_Id) AS net
              FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id WHERE i.Investments_Id IN (SELECT id FROM got)) x""", p)
    paid, off = cur.fetchone()
    cur.execute(f"""
        SELECT COALESCE((SELECT SUM(i.Total_Amount_AccCur * {day_fx_sql('i.Date')}) FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
                         WHERE a.Accounts_Type = 'Pension' AND i.Action = 'CashIn' AND i.Date BETWEEN %(start)s AND %(end)s AND (%(ids)s::int[] IS NULL OR a.Accounts_Id = ANY(%(ids)s::int[]))), 0)::float8,
               COALESCE((SELECT SUM(-t.Total_Amount * {day_fx_sql('t.Date')}) FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Accounts b ON b.Accounts_Id = t.Accounts_Id_Target
                         WHERE b.Accounts_Type = 'Pension' AND t.Total_Amount < 0 AND NOT COALESCE(t.Is_Draft, FALSE) AND a.Accounts_Type::text = ANY(%(cash)s) AND t.Date BETWEEN %(start)s AND %(end)s
                           AND (%(ids)s::int[] IS NULL OR (a.Accounts_Id = ANY(%(ids)s::int[]) AND b.Accounts_Id = ANY(%(ids)s::int[])))), 0)::float8,
               COALESCE((SELECT SUM(i.Total_Amount_AccCur * {day_fx_sql('i.Date')}) FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
                         WHERE a.Accounts_Type = 'Pension' AND i.Action = 'CashOut' AND i.Date BETWEEN %(start)s AND %(end)s AND (%(ids)s::int[] IS NULL OR a.Accounts_Id = ANY(%(ids)s::int[]))), 0)::float8,
               COALESCE((SELECT SUM(t.Total_Amount * {day_fx_sql('t.Date')}) FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Accounts b ON b.Accounts_Id = t.Accounts_Id_Target
                         WHERE b.Accounts_Type = 'Pension' AND t.Total_Amount > 0 AND NOT COALESCE(t.Is_Draft, FALSE) AND a.Accounts_Type::text = ANY(%(cash)s) AND t.Date BETWEEN %(start)s AND %(end)s
                           AND (%(ids)s::int[] IS NULL OR (a.Accounts_Id = ANY(%(ids)s::int[]) AND b.Accounts_Id = ANY(%(ids)s::int[])))), 0)::float8""", p)
    put_in, from_bank, out, by_transfer = cur.fetchone()
    return {"paid": paid, "off": max(0.0, off), "added": max(0.0, put_in - from_bank - max(0.0, out - paid - by_transfer))}


def compute_figures(year: int, account_ids=None, preset_name: str | None = None) -> dict:
    """Everything the Year in Review tab and the AI need for *year*, plus the same headline figures for the year before.
    account_ids (an Account Preset) limits every part to those accounts; the Plan, which belongs to no account, is then left out."""
    ids = _ids(accounts_key(account_ids))
    start, end, partial = _year_bounds(year)
    nw = _net_worth(year, end, ids)
    inv = _investments(year, end, ids)
    cf = _cash_flow(start, end, ids)
    if nw["change"] is not None:
        nw["investment_result"] = inv["result"]
        nw["other_change"] = round(nw["change"] - inv["result"], 2)
        # "Everything else", taken apart: what the cash accounts saved, money moved into or out of the set, what the pension and the
        # property and other assets gained or lost, and the rest (currency moves on cash, uncategorised transactions, investment-account
        # cash outside a security)
        nw["saved"] = cf["net"]
        nw["moved_in"] = _moved_in(start, end, ids)
        moves = _part_moves(start, end, ids)
        for part in ("pension", "assets"):
            nw[f"{part}_value_change"] = round(nw["end_parts"][part] - nw["start_parts"][part], 2)
            nw[f"{part}_received"] = moves[part]
            nw[f"{part}_result"] = round(nw[f"{part}_value_change"] + moves[part], 2)
        conn = get_connection()
        try:
            pension = _pension_parts(conn.cursor(), start, end, ids)
        finally:
            conn.close()
        nw["pension_withheld"], nw["pension_paid_out"], nw["pension_added"] = (round(pension[k], 2) for k in ("off", "paid", "added"))
        nw["pension_growth"] = round(nw["pension_result"] + nw["pension_withheld"] - nw["pension_added"], 2)
        nw["rest"] = round(nw["other_change"] - nw["saved"] - nw["moved_in"] - nw["pension_result"] - nw["assets_result"], 2)
    prev_end = f"{year - 1}{end[4:]}" if partial else f"{year - 1}-12-31"
    if prev_end[5:] == "02-29":
        prev_end = f"{year - 1}-02-28"
    prev_cf = _cash_flow(f"{year - 1}-01-01", prev_end, ids)
    prev_nw = _net_worth(year - 1, prev_end, ids)
    prev_inv = _investments(year - 1, prev_end, ids)
    has_prev = bool(prev_cf["monthly"]) or prev_nw["start"] not in (None, 0)
    return {
        "year": year, "start": start, "end": end, "partial": partial,
        "accounts_key": accounts_key(ids), "preset_name": (preset_name or None) if ids else None,
        "net_worth": nw, "cash_flow": cf, "investments": inv,
        "categories": _categories(year, end, ids),
        "plan": _plan(year) if not ids else {"done": 0, "skipped": 0, "open": 0, "total": 0},
        "prev": {
            "year": year - 1, "end": prev_end,
            "income": prev_cf["income"], "interest": prev_cf["interest"], "expense": prev_cf["expense"], "tax": prev_cf["tax"],
            "net": prev_cf["net"], "savings_rate": prev_cf["savings_rate"],
            "net_worth_change": prev_nw["change"], "investment_result": prev_inv["result"], "dividends": prev_inv["dividends"],
            "best": prev_inv["best"][:3], "worst": prev_inv["worst"][:3],
        } if has_prev else None,
    }


def changed_since(stored: dict | None, live: dict) -> list[str]:
    """Which headline figures differ between the figures a summary was written from and today's."""
    if not stored:
        return []
    labels = {("net_worth", "end"): "net worth", ("cash_flow", "income"): "income", ("cash_flow", "expense"): "spending",
              ("cash_flow", "tax"): "tax", ("investments", "result"): "investment result", ("investments", "dividends"): "dividends"}
    out = []
    for a, b in _STALE_KEYS:
        x, y = (stored.get(a) or {}).get(b), (live.get(a) or {}).get(b)
        if x is None and y is None:
            continue
        if x is None or y is None or abs(_f(x) - _f(y)) >= _STALE_EUR:
            out.append(labels[(a, b)])
    return out


# ──────────────────────────────────────────────────────────────────────────────
# LLM
# ──────────────────────────────────────────────────────────────────────────────

def _eur(v) -> str:
    return f"€{_f(v):,.0f}"


def _signed(v) -> str:
    v = _f(v)
    return f"{'+' if v >= 0 else '−'}€{abs(v):,.0f}"


def main_reason(nw: dict) -> tuple[str, float] | None:
    """What moved net worth most in the direction it went: (what, EUR). Worked out here because a small model picks the first figure it reads."""
    change = _f(nw.get("change"))
    if abs(change) < 1 or nw.get("saved") is None:           # figures stored before "saved" was kept
        return None
    saved = _f(nw["saved"])
    parts = [("what was saved out of income, after spending and tax" if saved >= 0 else "spending and tax were more than income and interest", saved),
             ("the investment result", _f(nw.get("investment_result"))),
             ("the pension (growth and employer contributions, less tax and fees taken off a payout)", _f(nw.get("pension_result"))),
             ("the change in value of property and other assets", _f(nw.get("assets_result"))),
             ("money moved " + ("in from" if _f(nw.get("moved_in")) > 0 else "out to") + " accounts outside this set", _f(nw.get("moved_in"))),
             ("other movements (currency moves on cash, entries that are neither income nor spending)", _f(nw.get("rest")))]
    return max(parts, key=lambda x: x[1] if change > 0 else -x[1])


def data_block(fig: dict) -> str:
    """The figures as the plain DATA block the model is given — every number it may use."""
    y, p = fig["year"], fig.get("prev")
    nw, cf, inv = fig["net_worth"], fig["cash_flow"], fig["investments"]
    lines = [f"YEAR: {y}" + (f" (still running — figures to {fig['end']})" if fig["partial"] else " (complete, from January to December)")]
    if fig.get("accounts_key"):
        lines.append(f"ACCOUNTS: only the accounts of the set \"{fig.get('preset_name') or 'chosen accounts'}\", not all of the household's")
    if nw["start"] is not None:
        lines += [f"NET WORTH AT START OF YEAR: {_eur(nw['start'])}", f"NET WORTH AT END: {_eur(nw['end'])}",
                  f"NET WORTH CHANGE OVER THE YEAR: {_signed(nw['change'])}",
                  f"  of which investment result: {_signed(nw.get('investment_result'))}",
                  f"  of which everything else (money saved or spent, asset values, debts): {_signed(nw.get('other_change'))}"]
        for key, what in (("saved", "saved (income + interest − spending − tax)"), ("pension_result", "pension (growth and employer contributions, less tax and fees taken off a payout)"), ("assets_result", "change in value of property and other assets"),
                          ("moved_in", "moved in from or out to accounts outside this set")):
            if abs(_f(nw.get(key))) >= 1:
                lines.append(f"    in it, {what}: {_signed(nw[key])}")
                if key == "pension_result" and _f(nw.get("pension_withheld")) >= 1:
                    lines += [f"      of which tax or fees withheld from the pension payout of {_eur(nw['pension_paid_out'])}: {_signed(-nw['pension_withheld'])}",
                              f"      of which the pension's own growth: {_signed(nw['pension_growth'])}", f"      of which contributions: {_signed(nw['pension_added'])}"]
        reason = main_reason(nw)
        if reason:
            lines.append(f"MAIN REASON NET WORTH {'ROSE' if _f(nw['change']) > 0 else 'FELL'}: {reason[0]}, {_signed(reason[1])}")
        ep = nw.get("end_parts") or {}
        lines.append("NET WORTH AT END BY PART: " + ", ".join(f"{k.title()} {_eur(v)}" for k, v in ep.items() if abs(_f(v)) >= 1))
    money_in, money_out = cf["income"] + cf["interest"], cf["expense"] + cf["tax"]
    lines += [f"INCOME: {_eur(cf['income'])}", f"INTEREST RECEIVED: {_eur(cf['interest'])}", f"SPENDING (tax not included): {_eur(cf['expense'])}",
              f"TAX PAID: {_eur(cf['tax'])}", f"SPENDING AND TAX TOGETHER: {_eur(money_out)}",
              f"SAVED (income + interest − spending − tax): {_signed(cf['net'])}",
              # spelled out, so the model does not have to compare numbers itself (a small model gets it wrong)
              "SPENDING ALONE WAS " + ("LESS" if cf["expense"] < money_in else "MORE") + " THAN INCOME AND INTEREST",
              ("INCOME AND INTEREST COVERED SPENDING AND TAX" if money_in >= money_out
               else f"SPENDING AND TAX TOGETHER WERE MORE THAN INCOME AND INTEREST, BY {_eur(-_f(cf['net']))}")]
    if cf["savings_rate"] is not None:
        lines.append(f"SAVINGS RATE: {cf['savings_rate']:.1f}% of income")
        if p and p.get("savings_rate") is not None:       # which way it went, for the same reason
            now, then = round(cf["savings_rate"], 1), round(p["savings_rate"], 1)
            lines.append("THE SAVINGS RATE " + (f"IMPROVED: IT ROSE FROM {then:.1f}% IN {p['year']} TO {now:.1f}%" if now > then else
                                                 f"GOT WORSE: IT FELL FROM {then:.1f}% IN {p['year']} TO {now:.1f}%" if now < then else f"IS THE SAME AS IN {p['year']}"))
    lines += [f"INVESTMENT RESULT (price moves, currency and income from investments): {_signed(inv['result'])}",
              f"  of which realised by selling: {_signed(inv.get('realized'))}; from currency moves: {_signed(inv.get('fx'))}",
              f"DIVIDENDS AND INTEREST FROM INVESTMENTS: {_eur(inv['dividends'])}"]
    if inv["best"]:
        lines.append("BEST INVESTMENTS: " + "; ".join(f"{b['name']} {_signed(b['pnl'])}" for b in inv["best"][:3]))
    if inv["worst"]:
        lines.append("WORST INVESTMENTS: " + "; ".join(f"{w['name']} {_signed(w['pnl'])}" for w in inv["worst"][:3]))
    elif inv["best"]:
        lines.append(f"WORST INVESTMENTS: none, no investment lost money in {y}")
    cats = fig["categories"]
    if cats["top"]:
        lines.append("LARGEST SPENDING CATEGORIES: " + "; ".join(f"{c['category']} {_eur(c['total'])}" for c in cats["top"][:5]))
    if p:
        grew = [c for c in cats["changes"] if c["change"] > 0][:3]
        fell = [c for c in cats["changes"] if c["change"] < 0][:3]
        if grew:
            lines.append(f"SPENDING THAT GREW MOST AGAINST {p['year']}: " + "; ".join(f"{c['category']} {_signed(c['change'])}" for c in grew))
        if fell:
            lines.append(f"SPENDING THAT FELL MOST AGAINST {p['year']}: " + "; ".join(f"{c['category']} {_signed(c['change'])}" for c in fell))
        lines += [f"{p['year']} FOR COMPARISON" + (f" (same days, to {p['end']})" if fig["partial"] else "") + ":",
                  f"  income {_eur(p['income'])}, spending {_eur(p['expense'])}, tax {_eur(p['tax'])}, saved {_signed(p['net'])}"
                  + (f", savings rate {p['savings_rate']:.1f}%" if p["savings_rate"] is not None else ""),
                  f"  investment result {_signed(p['investment_result'])}, dividends and interest from investments {_eur(p['dividends'])}"
                  + (f", net worth change {_signed(p['net_worth_change'])}" if p["net_worth_change"] is not None else "")]
        # the model compares these with this year's; without them it made the amounts up
        for key in ("best", "worst"):
            if p.get(key):
                lines.append(f"  {key} investments in {p['year']}: " + "; ".join(f"{i['name']} {_signed(i['pnl'])}" for i in p[key]))
    pl = fig["plan"]
    if pl["total"]:
        lines.append(f"PLAN STEPS DUE IN {y}: {pl['total']} — {pl['done']} done, {pl['skipped']} skipped, {pl['open']} still open")
    return "\n".join(lines)


SYSTEM_PROMPT = textwrap.dedent("""\
    You are a personal finance assistant writing a year in review for the owner of these finances.
    Write plain prose addressed to "you". No greeting, no sign-off, no markdown (no headers, bold,
    asterisks or bullet points) — the text is shown as it is.

    Write exactly 5 short paragraphs:
    1. The year in two sentences: how net worth changed and the single most important reason,
       which is the one on the MAIN REASON line, with its amount.
    2. Money in and out: income, spending, tax, what was saved and the savings rate, compared with
       the year before when that year's figures are given.
    3. Investments: the investment result and the income from investments, the best and worst
       investments by name, compared with the year before when given.
    4. Spending: the largest categories and the categories that grew or fell most.
    5. Next year: two or three concrete things worth watching, each following from a figure above
       (for example a category that grew, a large loss, open Plan steps).

    Rules:
    - Use only numbers that appear in the DATA block, written as they appear there. Never calculate,
      estimate or invent a number, a percentage or a comparison that is not in the DATA block.
    - Only if the YEAR line says "still running", say once that the figures are to date. A complete year is over: never call it running.
    - Say that the savings rate rose or fell exactly as the DATA says. If it rose, never call it declining.
    - If an ACCOUNTS line is given, say once, in the first paragraph, which set of accounts the review covers.
    - Never compare tax with spending: do not say which of the two is larger.
    - Tax is not spending. Say that spending was more than income only if the DATA says so.
    - Say nothing about years that are not in the DATA block (no "first time in years").
    - Never give investment advice to buy or sell a particular security.
    - Never copy a DATA line as it is ("NET WORTH AT END: ..."); write sentences.
    - Keep it under 400 words.
""")


def generate_text(fig: dict) -> str:
    from ai.amount_check import checked_text
    from ai.llm import init_llm
    data = data_block(fig)
    prompt = (f"{SYSTEM_PROMPT}\n\n=== DATA ===\n{data}\n=== END OF DATA ===\n\n"
              f"Write the 5 paragraphs now:")
    # The local model needs a long time for a text this size (a monthly summary takes ~15 min), so the request gets up to 45 minutes.
    llm = init_llm(num_predict=900, timeout=2700)
    # A line the model copied straight from the DATA block ("LABEL: value") is dropped.
    labels = tuple(l.split(":")[0].strip().upper() for l in data.splitlines() if ":" in l)

    def write(ask: str) -> str:
        response = llm.invoke(ask)
        text = response.content if hasattr(response, "content") else str(response)
        text = text.strip() if isinstance(text, str) else str(text)
        return "\n".join(l for l in text.splitlines() if not (":" in l and l.split(":")[0].strip().upper() in labels)).strip()

    return checked_text(write, prompt, data)


def _preset_id(cur, name: str | None) -> int | None:
    """The current user's Account Preset of this name (Year in Review uses the Net Worth presets)."""
    if not name:
        return None
    from api.access import owner_now
    cur.execute("SELECT Preset_Id FROM Portfolio_Presets WHERE Report_Scope = 'net_worth' AND Preset_Name = %s AND Owner_Users_Id IS NOT DISTINCT FROM %s",
                (name, owner_now()))
    row = cur.fetchone()
    return row[0] if row else None


# A summary belongs to a preset by the preset's id, so renaming the preset changes nothing. One without an id (written before ids were
# kept) or whose preset was deleted belongs to the preset that has its name. Parameters: preset id, name.
_OF_PRESET = """(s.Preset_Id = %s OR (s.Preset_Name = %s AND NOT EXISTS (SELECT 1 FROM Portfolio_Presets p WHERE p.Preset_Id = s.Preset_Id)))"""


def preset_renamed(cur, preset_id: int, old_name: str, new_name: str) -> None:
    """Called when a Net Worth preset is renamed, inside that transaction: its summaries stay with it under the new name."""
    cur.execute(f"UPDATE AI_Annual_Summaries s SET Preset_Id = %s, Preset_Name = %s WHERE s.Accounts_Key <> '' AND {_OF_PRESET}",
                (preset_id, new_name, preset_id, old_name))


def save(year: int, text: str, fig: dict) -> None:
    conn = get_connection()
    try:
        ensure_table(conn)
        with conn.cursor() as cur:
            preset_id = (fig.get("preset_id") or _preset_id(cur, fig.get("preset_name"))) if fig.get("accounts_key") else None
            name = fig.get("preset_name")
            if preset_id:                                    # renamed while the AI was writing
                cur.execute("SELECT Preset_Name FROM Portfolio_Presets WHERE Preset_Id = %s", (preset_id,))
                name = (cur.fetchone() or [name])[0]
            cur.execute("""
                INSERT INTO AI_Annual_Summaries (Year, Accounts_Key, Preset_Id, Preset_Name, Summary_Text, Figures, Generated_At)
                VALUES (%s, %s, %s, %s, %s, %s::jsonb, CURRENT_TIMESTAMP)
                ON CONFLICT (Year, Accounts_Key) DO UPDATE SET Preset_Id = EXCLUDED.Preset_Id, Preset_Name = EXCLUDED.Preset_Name, Summary_Text = EXCLUDED.Summary_Text,
                                                               Figures = EXCLUDED.Figures, Generated_At = CURRENT_TIMESTAMP
            """, (year, fig.get("accounts_key") or "", preset_id, name, text, json.dumps(fig)))
        conn.commit()
    finally:
        conn.close()


def _stored_keys(key: str, preset_name: str | None = None, allowed=None) -> dict[int, tuple[str, list[int]]]:
    """{year: (the stored key of the summary to show for these accounts, the accounts that make it out of date)}.

    A summary written for exactly these accounts comes first. After accounts were added to or taken out of an Account Preset, the
    preset's earlier summary (see _OF_PRESET) is used: an account that has nothing in a year (its first entry is later, or it was
    empty before the year it is compared with) changes nothing in that year's figures, so the summary stays as it is; the other
    accounts are returned, and the tab says that the summary was written without, or with, them. allowed: the accounts a
    restricted user may see — a summary that covers any other account is never used."""
    conn = get_connection()
    try:
        ensure_table(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT Year FROM AI_Annual_Summaries WHERE Accounts_Key = %s", (key,))
            found = {r[0]: (key, []) for r in cur.fetchall()}
            if not key or not preset_name:
                return found
            now = set(_ids(key))
            cur.execute(f"""SELECT s.Year, s.Accounts_Key FROM AI_Annual_Summaries s
                            WHERE {_OF_PRESET} AND s.Accounts_Key NOT IN ('', %s) ORDER BY s.Generated_At DESC""",
                        (_preset_id(cur, preset_name), preset_name, key))
            older = [(y, k, now ^ set(_ids(k))) for y, k in cur.fetchall()
                     if y not in found and (allowed is None or set(_ids(k)) <= set(allowed))]
            if not older:
                return found
            differ = sorted(set().union(*(d for _, _, d in older)))
            cur.execute("""
                SELECT e.Accounts_Id, MIN(e.Date), MAX(e.Date),
                       ABS(COALESCE((SELECT SUM(t.Total_Amount) FROM Transactions t WHERE t.Accounts_Id = e.Accounts_Id AND NOT COALESCE(t.Is_Draft, FALSE)), 0)) < 0.005
                       AND NOT EXISTS (SELECT 1 FROM Holdings h WHERE h.Accounts_Id = e.Accounts_Id AND ABS(h.Quantity) > 0.000001)
                FROM (SELECT Accounts_Id, Date FROM Transactions WHERE Accounts_Id = ANY(%s) AND NOT COALESCE(Is_Draft, FALSE)
                      UNION ALL SELECT Accounts_Id, Date FROM Investments WHERE Accounts_Id = ANY(%s)) e
                GROUP BY e.Accounts_Id""", (differ, differ))
            life = {r[0]: r[1:] for r in cur.fetchall()}
    finally:
        conn.close()

    def counts(acct: int, year: int) -> bool:
        if acct not in life:
            return False                                     # nothing was ever entered in it
        first, last, empty = life[acct]
        return first <= date(year, 12, 31) and not (empty and last < date(year - 1, 1, 1))      # the year before is compared with

    for y, k, d in older:                                    # newest first; one that the change does not touch wins
        matter = sorted(x for x in d if counts(x, y))
        if y not in found or (found[y][1] and not matter):
            found[y] = (k, matter)
    return found


def load(year: int, key: str = "", preset_name: str | None = None, allowed=None) -> dict | None:
    """The summary to show for these accounts (see _stored_keys); accounts_added / accounts_removed name the accounts the preset
    gained or lost since it was written that count in the year."""
    got = _stored_keys(key, preset_name, allowed).get(year)
    if not got:
        return None
    stored, matter = got
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT Summary_Text, Generated_At, Figures, Preset_Name FROM AI_Annual_Summaries WHERE Year = %s AND Accounts_Key = %s",
                        (year, stored))
            row = cur.fetchone()
            cur.execute("SELECT Accounts_Id, Accounts_Name FROM Accounts WHERE Accounts_Id = ANY(%s) ORDER BY Accounts_Name", (matter,))
            names = cur.fetchall()
    finally:
        conn.close()
    if not row:
        return None
    now = set(_ids(key) or [])
    return {"text": row[0], "generated_at": row[1].isoformat(timespec="minutes") if row[1] else None, "figures": row[2], "preset_name": row[3],
            "accounts_added": [n for i, n in names if i in now], "accounts_removed": [n for i, n in names if i not in now]}


def years_with_summary(key: str = "", preset_name: str | None = None, allowed=None) -> list[int]:
    return sorted(_stored_keys(key, preset_name, allowed), reverse=True)


# ──────────────────────────────────────────────────────────────────────────────
# RUN STATE — in App_Settings, not memory: the API runs several worker processes and the scheduler is a
# process of its own, and a run started in one must be seen (and not started again) by the others.
# One state per year and set of accounts.
# ──────────────────────────────────────────────────────────────────────────────

RUN_LIMIT_MIN = 60          # a run older than this died with its process (a restart) and no longer blocks a new one


def _key(kind: str, year: int, key: str = "") -> str:
    import hashlib
    return f"year_review_{kind}:{year}" + (f":{hashlib.md5(key.encode()).hexdigest()[:12]}" if key else "")


def run_state(year: int, key: str = "") -> tuple[str | None, str | None]:
    """(when the AI run of the year and accounts started, if one is running; the last run's error, if it failed)."""
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT Key, Value FROM App_Settings WHERE Key IN (%s, %s)", (_key("running", year, key), _key("error", year, key)))
            got = dict(cur.fetchall())
    finally:
        conn.close()
    running = got.get(_key("running", year, key))
    if running:
        try:
            if datetime.now() - datetime.fromisoformat(running) > timedelta(minutes=RUN_LIMIT_MIN):
                running = None
        except ValueError:
            running = None
    return running, got.get(_key("error", year, key))


def claim_run(year: int, key: str = "") -> str | None:
    """Mark the AI run as started and clear the last error — None when another run, not yet past its limit, holds it."""
    now = datetime.now().isoformat(timespec="seconds")
    stale = (datetime.now() - timedelta(minutes=RUN_LIMIT_MIN)).isoformat(timespec="seconds")
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("""INSERT INTO App_Settings (Key, Value) VALUES (%s, %s)
                           ON CONFLICT (Key) DO UPDATE SET Value = EXCLUDED.Value WHERE App_Settings.Value < %s
                           RETURNING Value""", (_key("running", year, key), now, stale))
            got = cur.fetchone()
            if got:
                cur.execute("DELETE FROM App_Settings WHERE Key = %s", (_key("error", year, key),))
        conn.commit()
        return now if got else None
    finally:
        conn.close()


def finish_run(year: int, error: str | None, key: str = "") -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM App_Settings WHERE Key = %s", (_key("running", year, key),))
            if error:
                cur.execute("""INSERT INTO App_Settings (Key, Value) VALUES (%s, %s)
                               ON CONFLICT (Key) DO UPDATE SET Value = EXCLUDED.Value""", (_key("error", year, key), error[:300]))
        conn.commit()
    finally:
        conn.close()


def _used_presets(year: int) -> list[tuple[str, list[int]]]:
    """(name, accounts) of the household's Account Presets that have a summary of *year* or of the year before: those the tab is read with.
    The accounts are completed as the tab does it: a Margin account with its cash account brings its financing account."""
    conn = get_connection()
    try:
        ensure_table(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('portfolio_presets') IS NOT NULL")
            if not cur.fetchone()[0]:
                return []
            cur.execute("""SELECT p.Preset_Name, p.Account_Ids FROM Portfolio_Presets p
                           WHERE p.Report_Scope = 'net_worth' AND p.Owner_Users_Id IS NULL AND cardinality(p.Account_Ids) > 0
                             AND EXISTS (SELECT 1 FROM AI_Annual_Summaries s WHERE s.Year IN (%s, %s) AND s.Accounts_Key <> ''
                                         AND (s.Preset_Id = p.Preset_Id OR (s.Preset_Name = p.Preset_Name
                                              AND NOT EXISTS (SELECT 1 FROM Portfolio_Presets q WHERE q.Preset_Id = s.Preset_Id))))
                           ORDER BY p.Preset_Name""", (year, year - 1))
            presets = cur.fetchall()
            cur.execute("""SELECT mo.Accounts_Id, a.Accounts_Id_Linked, mo.Offset_Accounts_Id FROM Margin_Offset_Accounts mo
                           JOIN Accounts a ON a.Accounts_Id = mo.Accounts_Id WHERE a.Accounts_Id_Linked IS NOT NULL""")
            financing = cur.fetchall()
    finally:
        conn.close()
    return [(name, sorted(set(ids) | {off for acct, cash, off in financing if acct in ids and cash in ids})) for name, ids in presets]


def _run_one(year: int, ids: list[int] | None = None, name: str | None = None) -> bool:
    key = accounts_key(ids)
    if claim_run(year, key) is None:
        log.info("Annual AI summary for %s (%s) is already being written — skipped.", year, name or "every account")
        return False
    err = None
    try:
        run(year, ids, name)
    except Exception as e:
        err = str(e) or type(e).__name__
        raise
    finally:
        finish_run(year, err, key)
    return True


def run_claimed(year: int | None = None) -> bool:
    """The scheduler's run: the summary of every account, then those of the Account Presets in use (_used_presets). A run already going
    (started from the tab, say) is skipped, and one that fails does not stop the others. False when nothing was written."""
    year = year or date.today().year - 1
    wrote, failed = False, []
    for name, ids in [(None, None), *_used_presets(year)]:
        try:
            wrote = _run_one(year, ids, name) or wrote
        except Exception as e:
            log.exception("Annual AI summary for %s (%s) failed", year, name or "every account")
            failed.append(f"{name or 'every account'}: {e}")
    if failed:
        raise RuntimeError("; ".join(failed))
    return wrote


def get_alerts() -> list[dict]:
    """The Dashboard's January notice that last year's Year in Review is written (type year_review, group system).
    Shown through January only; dismissing it silences it for that year."""
    today = date.today()
    if today.month != 1:
        return []
    year = today.year - 1
    conn = get_connection()
    try:
        ensure_table(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM AI_Annual_Summaries WHERE Year = %s AND Accounts_Key = ''", (year,))
            if not cur.fetchone():
                return []
    finally:
        conn.close()
    return [{"level": "info", "type": "year_review", "group": "system", "key": f"year_review:{year}", "link": f"/reports?tab=year-review&year={year}",
             "message": f"📅 **Your {year} Year in Review is ready** — Reports → Year in Review. "
                        f"Statements and dividends that arrive later in January are picked up when you re-run the AI there."}]


def run(year: int | None = None, account_ids=None, preset_name: str | None = None) -> str:
    """Write (or re-write) the summary of *year* — the year just finished by default — for every account, or for those of an
    Account Preset, and store it with its figures."""
    year = year or date.today().year - 1
    log.info("Annual AI summary for %s%s…", year, f" ({preset_name or 'chosen accounts'})" if account_ids else "")
    if account_ids and preset_name:                          # now: the preset may be renamed while the AI writes
        conn = get_connection()
        try:
            with conn.cursor() as cur:
                preset_id = _preset_id(cur, preset_name)
        finally:
            conn.close()
    else:
        preset_id = None
    fig = compute_figures(year, account_ids, preset_name)
    if preset_id:
        fig["preset_id"] = preset_id
    text = generate_text(fig)
    if not text:
        raise RuntimeError("the AI returned no text")
    save(year, text, fig)
    log.info("Annual AI summary for %s saved (%d characters).", year, len(text))
    return text


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", type=int)
    print(run(ap.parse_args().year))
