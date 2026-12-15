"""The next dividend of each held security, from the most reliable source there is — the Dividend
Payment alerts (Upcoming Events) on the Dashboard and the Alerts page.

Sources, best first:

  broker     Interactive Brokers' dividend accruals (the Flex query's "Open Dividend Accruals" section, in the
             statement Oikos last fetched): after the ex-date IB lists each dividend it will pay, with its pay
             date and rate. Exact, but only from the ex-date on.
  announced  A row of the security's Dividends tab with a pay date: entered there, or written by recording the
             dividend as a corporate action — taken from the company's announcement. Yahoo's history never has a
             pay date, so a row with one was put there by hand.
  ex_date    An ex-date still to come, without a pay date: a Dividends-tab row, or the provider's (Yahoo's) next
             ex-date. Yahoo's pay date is used only when it falls 1–90 days after that ex-date; it is often stale
             (decades old) or just the ex-date again. The amount is an estimate from the yearly rate.
  expected   Nothing announced: projected from the last ex-date and the payment frequency — only for a security
             whose past ex-dates kept to that rhythm. A company that pays at irregular times gets no projection.

One alert per security: its next dividend within the alert window (Tools → App Settings → Dividend Alerts).
"""
from __future__ import annotations

import logging
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta

import pandas as pd

from database.connection import get_connection

log = logging.getLogger(__name__)

PERIOD_MONTHS = {"Monthly": 1, "Quarterly": 3, "Semi-Annual": 6, "Annual": 12}
# How far a past ex-date may stray from the rhythm (days) for the security still to count as regular.
RHYTHM_TOLERANCE = {1: 10, 3: 20, 6: 30, 12: 45}
SOURCE_RANK = {"broker": 0, "announced": 1, "ex_date": 2, "expected": 3}


def _add_months(d: date, n: int) -> date:
    import calendar
    m = d.month - 1 + n
    y, m = d.year + m // 12, m % 12 + 1
    return d.replace(year=y, month=m, day=min(d.day, calendar.monthrange(y, m)[1]))


def _d(v) -> date | None:
    if v is None or (isinstance(v, float) and pd.isna(v)):
        return None
    try:
        return pd.Timestamp(v).date() if not pd.isna(pd.Timestamp(v)) else None
    except Exception:
        return None


# ── Interactive Brokers ──────────────────────────────────────────────────────────

def parse_ib_dividend_accruals(xml_text: str) -> list[dict]:
    """The open dividend accruals of an IB Flex statement: dividends past their ex-date, not paid yet."""
    from data.ib_flex_connector import _parse_ib_date
    out = []
    root = ET.fromstring(xml_text)
    for el in root.iter("OpenDividendAccrual"):
        g = el.attrib.get
        pay, ex = _parse_ib_date(g("payDate", "")), _parse_ib_date(g("exDate", ""))
        if not pay:
            continue
        try:
            rate = float(g("grossRate") or 0)
        except ValueError:
            rate = 0.0
        out.append({"isin": g("isin", "") or "", "symbol": g("symbol", "") or "", "name": g("description", "") or "",
                    "ex_date": ex, "pay_date": pay, "gross_rate": rate, "currency": g("currency", "") or ""})
    return out


def ib_dividend_accruals() -> dict[int, list[dict]]:
    """{securities_id: [accrual…]} from every IB Flex statement Oikos keeps (the one fetched last per query),
    matched by the saved Interactive Brokers mapping, then ISIN. Only those still to be paid."""
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT Value FROM App_Settings WHERE Key LIKE 'ib_flex_cache_xml_%%'")
            xmls = [r[0] for r in cur.fetchall() if r[0]]
    finally:
        conn.close()
    recs = []
    for x in xmls:
        try:
            recs.extend(parse_ib_dividend_accruals(x))
        except Exception as e:
            log.warning("IB Flex statement not readable for dividend accruals: %s", e)
    today = date.today()
    recs = [r for r in recs if r["pay_date"] >= today]
    if not recs:
        return {}
    from database.queries import get_security_mappings
    mapping = get_security_mappings("Interactive Brokers")
    out: dict[int, list[dict]] = {}
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            for r in recs:
                sid = mapping.get(r["isin"]) or mapping.get(r["name"])
                if not sid and r["isin"]:
                    cur.execute("SELECT Securities_Id FROM Securities WHERE ISIN = %s ORDER BY Is_Active DESC LIMIT 1", (r["isin"],))
                    row = cur.fetchone()
                    sid = row[0] if row else None
                if sid:
                    out.setdefault(int(sid), []).append(r)
    finally:
        conn.close()
    return out


# ── Rhythm ───────────────────────────────────────────────────────────────────────

def keeps_rhythm(ex_dates: list[date], months: int, today: date) -> bool:
    """Whether the ex-dates of the last three years came at the stated rhythm: at least three of them, and every
    gap within RHYTHM_TOLERANCE of `months`. Irregular payers (a return of capital one month, a dividend the next)
    are not projected."""
    # a set: the provider's latest ex-date is usually also in the history, and a repeat is no 0-day gap
    recent = sorted({d for d in ex_dates if d and d >= today - timedelta(days=3 * 366) and d <= today})
    if len(recent) < 3:
        return False
    expected, tol = months * 30.44, RHYTHM_TOLERANCE.get(months, 30)
    return all(abs((b - a).days - expected) <= tol for a, b in zip(recent, recent[1:]))


# ── The next dividend per security ───────────────────────────────────────────────

def next_dividends(lead_days: int, today: date | None = None) -> list[dict]:
    """The next dividend of every held security whose date (pay date, or ex-date when the pay date is not known)
    falls within lead_days: {securities_id, securities_name, source, ex_date, pay_date, when, amount_eur, frequency}."""
    from api.access import scope_sql
    today = today or date.today()
    conn = get_connection()
    try:
        held = pd.read_sql(f"""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
            SELECT s.Securities_Id AS securities_id, s.Securities_Name AS securities_name, SUM(h.Quantity) AS quantity,
                   s.Dividend_Rate AS dividend_rate, s.Dividend_Frequency AS dividend_frequency,
                   s.Ex_Dividend_Date AS ex_dividend_date, s.Dividend_Pay_Date AS dividend_pay_date,
                   COALESCE(fx.FX_Rate, 1) AS fx_rate
            FROM Holdings h
            JOIN Securities s ON s.Securities_Id = h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
            WHERE h.Quantity > 0 {scope_sql('h.Accounts_Id')}
            GROUP BY s.Securities_Id, s.Securities_Name, s.Dividend_Rate, s.Dividend_Frequency, s.Ex_Dividend_Date,
                     s.Dividend_Pay_Date, fx.FX_Rate
        """, conn)
        if held.empty:
            return []
        ids = [int(i) for i in held["securities_id"]]
        hist = pd.read_sql("""SELECT Securities_Id AS securities_id, Ex_Date AS ex_date, Pay_Date AS pay_date, Amount AS amount
                              FROM Securities_Dividends WHERE Securities_Id = ANY(%(ids)s) ORDER BY Ex_Date""", conn, params={"ids": ids})
    finally:
        conn.close()
    try:
        accruals = ib_dividend_accruals()
    except Exception as e:
        log.warning("IB dividend accruals unavailable: %s", e)
        accruals = {}

    by_sec = {sid: g for sid, g in hist.groupby("securities_id")} if not hist.empty else {}
    horizon = today + timedelta(days=lead_days)
    out = []
    for r in held.itertuples():
        sid, qty, fx = int(r.securities_id), float(r.quantity), float(r.fx_rate or 1)
        freq = r.dividend_frequency if isinstance(r.dividend_frequency, str) else None
        months = PERIOD_MONTHS.get(freq or "", 12)
        rate = float(r.dividend_rate) if pd.notna(r.dividend_rate) and float(r.dividend_rate) > 0 else None
        est_per_share = rate * months / 12 if rate else None
        h = by_sec.get(sid)
        rows = [] if h is None else [(_d(x.ex_date), _d(x.pay_date), float(x.amount) if pd.notna(x.amount) else None)
                                     for x in h.itertuples()]
        cands = []

        for a in accruals.get(sid, []):                                   # 1. IB: past the ex-date, pay date and rate known
            cands.append({"source": "broker", "ex_date": a["ex_date"], "pay_date": a["pay_date"],
                          "per_share": a["gross_rate"] or est_per_share})
        for ex, pay, amt in rows:                                         # 2./3. the Dividends tab: not paid yet
            if pay and pay >= today:
                cands.append({"source": "announced", "ex_date": ex, "pay_date": pay, "per_share": amt})
            elif not pay and ex and ex >= today:
                cands.append({"source": "ex_date", "ex_date": ex, "pay_date": None, "per_share": amt})
        yex, ypay = _d(r.ex_dividend_date), _d(r.dividend_pay_date)       # 3. the provider's next ex-date
        good_pay = ypay if yex and ypay and 1 <= (ypay - yex).days <= 90 else None
        if yex and (yex >= today or (good_pay and good_pay >= today)):   # still to go ex, or gone ex and not paid yet
            cands.append({"source": "ex_date", "ex_date": yex, "pay_date": good_pay, "per_share": est_per_share,
                          "provider_pay": True})
        if not cands and freq in PERIOD_MONTHS:                           # 4. projection, for regular payers only
            past = [ex for ex, _, _ in rows if ex] + ([yex] if yex else [])
            if past and keeps_rhythm(past, months, today):
                nxt = max(past)
                while nxt < today:
                    nxt = _add_months(nxt, months)
                # the usual gap between ex-date and pay date, from the dividends with both known
                # the gap between ex-date and pay date: Yahoo's when plausible, else the usual one of the dividends with both
                # dates (as the Dividend Tracker's forecast does)
                lags = sorted((p - e).days for e, p, _ in rows if e and p and 1 <= (p - e).days <= 90)
                lag = (good_pay - yex).days if good_pay else (lags[len(lags) // 2] if lags else None)
                cands.append({"source": "expected", "ex_date": nxt,
                              "pay_date": nxt + timedelta(days=lag) if lag is not None else None,
                              "per_share": est_per_share or (rows[-1][2] if rows else None), "pay_estimated": True})
        if not cands:
            continue

        for c in cands:
            c["when"] = c["pay_date"] or c["ex_date"]
        # the same dividend from several sources (same ex-date): keep the best source, but its pay date if another knows it
        best: dict = {}
        for c in sorted(cands, key=lambda c: SOURCE_RANK[c["source"]]):
            k = c["ex_date"] or c["when"]
            if k not in best:
                best[k] = c
            elif not best[k]["pay_date"] and c["pay_date"] and not c.get("pay_estimated"):
                best[k] = {**best[k], "pay_date": c["pay_date"], "when": c["pay_date"]}
        nxt = min(best.values(), key=lambda c: (c["when"], SOURCE_RANK[c["source"]]))
        if not (today <= nxt["when"] <= horizon):
            continue
        ps = nxt["per_share"]
        out.append({"securities_id": sid, "securities_name": r.securities_name, "source": nxt["source"],
                    "ex_date": nxt["ex_date"], "pay_date": nxt["pay_date"], "when": nxt["when"],
                    "pay_estimated": bool(nxt.get("pay_estimated")),
                    "amount_eur": round(qty * float(ps) * fx, 2) if ps else None, "frequency": freq})
    return out


def _fmt(d: date) -> str:
    return d.strftime("%d %b %Y")


def _in(days: int) -> str:
    return "today" if days == 0 else f"in {days} day{'s' if days != 1 else ''}"


def dividend_alerts(lead_days: int) -> list[dict]:
    """next_dividends() as Upcoming Events alerts, each saying how sure it is."""
    today = date.today()
    out = []
    for n in next_dividends(lead_days, today):
        amt = f"≈€{n['amount_eur']:,.2f}" if n["amount_eur"] is not None else "amount not known"
        name, src = n["securities_name"], n["source"]
        if src == "broker":
            msg = (f"💵 **Dividend Payment** — {name} pays a dividend {_in((n['pay_date'] - today).days)} ({_fmt(n['pay_date'])}), {amt} "
                   f"— confirmed by Interactive Brokers.")
        elif src == "announced":
            ex = f", ex-dividend {_fmt(n['ex_date'])}" if n["ex_date"] else ""
            msg = (f"💵 **Dividend Payment** — {name} pays a dividend {_in((n['pay_date'] - today).days)} ({_fmt(n['pay_date'])}), {amt} "
                   f"— announced{ex}.")
        elif src == "ex_date" and n["pay_date"]:
            msg = (f"💵 **Dividend Payment** — {name} pays a dividend {_in((n['pay_date'] - today).days)} ({_fmt(n['pay_date'])}), {amt} "
                   f"— ex-dividend {_fmt(n['ex_date'])}, dates from Yahoo; amount estimated.")
        elif src == "ex_date":
            msg = (f"💵 **Ex-Dividend** — {name} goes ex-dividend {_in((n['ex_date'] - today).days)} ({_fmt(n['ex_date'])}); "
                   f"payment date not announced yet, {amt} estimated.")
        else:
            when = n["pay_date"] or n["ex_date"]
            what = "pays a dividend" if n["pay_date"] else "goes ex-dividend"
            msg = (f"💵 **Dividend Payment (expected)** — {name} usually {what} around now: {_in((when - today).days)} "
                   f"({_fmt(when)}), {amt} — not announced, projected from its {n['frequency']} payments.")
        out.append({"level": "info", "message": msg, "securities_id": n["securities_id"], "type": "dividend_payment",
                    "source": src,
                    # one dividend keeps its key whatever source describes it, so a dismissal holds when it moves from
                    # "expected" to "announced" to "confirmed by IB"
                    "key": f"dividend_payment:{n['securities_id']}:{(n['ex_date'] or n['when']).isoformat()}"})
    return out
