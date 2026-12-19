"""Credit-card interest: each card's rates, what it would cost not to pay a statement in full, the interest and
fees actually charged, recommendations, and the heads-up before a statement falls due unpaid.
Reports → Credit Cards (api/routers/reports.py: /credit-cards) and the 'card_due' alert (database/queries.py).

Rates (Card_Interest_Rates, one row per card and Effective_From, kept as a history): the nominal annual rate for
purchases and for cash withdrawals as the bank's rate sheet gives them, the levy added on top (Greece: N. 128/75,
0.60%), the late-payment surcharge in percentage points (Alpha Bank: 2.5) and, where the card terms give them, the
minimum payment (a % of the statement, at least a sum).

What a statement costs if it is not paid in full depends on the card's terms, so both ways are worked out:
    from the statement date   interest on what is left unpaid after the due date, from the statement date
                              to the next statement
    from each purchase date   interest on each purchase of the statement from its own date, on the whole
                              statement up to the due date, and on what is left unpaid after it up to the next
                              statement
Paying the statement in full by the due date costs nothing either way. Paying less than the minimum (or nothing)
counts as late: the surcharge is added from the due date. Cash withdrawals bear the cash rate from the day they
are taken, whatever is paid. Day count actual/365, simple interest over one statement period.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta

from database.card_statements import amount_owed, issue_date_after, issue_date_on_or_before
from database.connection import get_connection

log = logging.getLogger(__name__)

# A cash withdrawal on a card: a transfer to a Cash account, or a description that says so
_CASH_WITHDRAWAL = r"(\mATM\M|ΑΝΑΛΗΨ|ανάληψ|cash advance|cash withdrawal)"
# Interest and fees charged by the card issuer, by the category's full path
_INTEREST_PATH = r"(interest|τόκ)"
_FEE_PATH = r"(bank charge|service charge|card subscription|annual fee|payment fee|τραπεζ|συνδρομή κάρτας|προμήθ)"
LEAD_DAYS = 7


def _f(x) -> float:
    try:
        return float(x or 0)
    except (TypeError, ValueError):
        return 0.0


# ── Rates ─────────────────────────────────────────────────────────────────────

def list_rates(card_id: int) -> list[dict]:
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""SELECT Card_Interest_Rates_Id, Effective_From::text, Purchase_Rate_Pct, Cash_Rate_Pct, Levy_Pct,
                              Late_Surcharge_Pct, Min_Payment_Pct, Min_Payment_Amount, Notes
                       FROM Card_Interest_Rates WHERE Accounts_Id = %s ORDER BY Effective_From DESC""", (card_id,))
        cols = ["id", "effective_from", "purchase_rate_pct", "cash_rate_pct", "levy_pct", "late_surcharge_pct",
                "min_payment_pct", "min_payment_amount", "notes"]
        return [{k: (float(v) if k not in ("id", "effective_from", "notes") and v is not None else v)
                 for k, v in zip(cols, r)} for r in cur.fetchall()]
    finally:
        conn.close()


def save_rate(data: dict) -> int:
    """Add or change a rate row (by id, else by card and Effective_From)."""
    card, eff = int(data["accounts_id"]), str(data["effective_from"])[:10]
    vals = []
    for k, lo, hi in (("purchase_rate_pct", 0, 100), ("cash_rate_pct", 0, 100), ("levy_pct", 0, 10),
                      ("late_surcharge_pct", 0, 20), ("min_payment_pct", 0, 100), ("min_payment_amount", 0, 1e7)):
        v = data.get(k)
        if v in (None, ""):
            if k == "purchase_rate_pct":
                raise ValueError("The purchase rate is required.")
            vals.append(None)
            continue
        v = float(v)
        if not lo <= v <= hi:
            raise ValueError(f"{k.replace('_', ' ')} must be between {lo} and {hi:g}.")
        vals.append(v)
    p, c, levy, late, mpct, mamt = vals
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT 1 FROM Accounts WHERE Accounts_Id = %s AND Accounts_Type = 'Credit Card'", (card,))
        if not cur.fetchone():
            raise ValueError("Not a credit card account.")
        args = (eff, p, c, 0.60 if levy is None else levy, 0.0 if late is None else late, mpct, mamt, data.get("notes") or None)
        if data.get("id"):
            cur.execute("""UPDATE Card_Interest_Rates SET Effective_From=%s, Purchase_Rate_Pct=%s, Cash_Rate_Pct=%s, Levy_Pct=%s,
                                  Late_Surcharge_Pct=%s, Min_Payment_Pct=%s, Min_Payment_Amount=%s, Notes=%s
                           WHERE Card_Interest_Rates_Id=%s AND Accounts_Id=%s RETURNING Card_Interest_Rates_Id""",
                        (*args, int(data["id"]), card))
        else:
            cur.execute("""INSERT INTO Card_Interest_Rates (Accounts_Id, Effective_From, Purchase_Rate_Pct, Cash_Rate_Pct, Levy_Pct,
                                  Late_Surcharge_Pct, Min_Payment_Pct, Min_Payment_Amount, Notes)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)
                           ON CONFLICT (Accounts_Id, Effective_From) DO UPDATE SET Purchase_Rate_Pct=EXCLUDED.Purchase_Rate_Pct,
                                  Cash_Rate_Pct=EXCLUDED.Cash_Rate_Pct, Levy_Pct=EXCLUDED.Levy_Pct,
                                  Late_Surcharge_Pct=EXCLUDED.Late_Surcharge_Pct, Min_Payment_Pct=EXCLUDED.Min_Payment_Pct,
                                  Min_Payment_Amount=EXCLUDED.Min_Payment_Amount, Notes=EXCLUDED.Notes
                           RETURNING Card_Interest_Rates_Id""", (card, *args))
        row = cur.fetchone()
        if not row:
            raise ValueError("Rate not found.")
        conn.commit()
        return int(row[0])
    finally:
        conn.close()


def delete_rate(rate_id: int) -> None:
    conn = get_connection()
    try:
        conn.cursor().execute("DELETE FROM Card_Interest_Rates WHERE Card_Interest_Rates_Id = %s", (rate_id,))
        conn.commit()
    finally:
        conn.close()


def _rate_on(cur, card_id: int, day: date) -> dict | None:
    cur.execute("""SELECT Effective_From, Purchase_Rate_Pct, Cash_Rate_Pct, Levy_Pct, Late_Surcharge_Pct,
                          Min_Payment_Pct, Min_Payment_Amount
                   FROM Card_Interest_Rates WHERE Accounts_Id = %s AND Effective_From <= %s
                   ORDER BY Effective_From DESC LIMIT 1""", (card_id, day))
    r = cur.fetchone()
    if not r:
        return None
    return {"effective_from": r[0].isoformat(), "purchase": _f(r[1]), "cash": None if r[2] is None else _f(r[2]),
            "levy": _f(r[3]), "late": _f(r[4]), "min_pct": None if r[5] is None else _f(r[5]),
            "min_amount": None if r[6] is None else _f(r[6])}


# ── One statement: what not paying it in full would cost ─────────────────────────

def statement_cost(owed: float, s: date, due: date, s_next: date, purchases: list[tuple[date, float]],
                   rate: dict, paid: float) -> dict:
    """Interest for one statement period when `paid` of `owed` is paid on the due date, both ways (module docstring).
    purchases: (date, amount > 0) of the statement's purchases."""
    unpaid = max(0.0, owed - paid)
    if unpaid < 0.005:
        return {"paid": round(paid, 2), "unpaid": 0.0, "late": False, "from_statement": 0.0, "from_purchase": 0.0}
    day = (rate["purchase"] + rate["levy"]) / 100 / 365
    minimum = min_payment(owed, rate)
    late = paid + 0.005 < (minimum if minimum is not None else 0.01)
    surcharge = (rate["late"] / 100 / 365) * unpaid * max(0, (s_next - due).days) if late else 0.0
    from_statement = unpaid * day * max(0, (s_next - s).days) + surcharge
    from_purchase = (sum(a * day * max(0, (s - d).days) for d, a in purchases)
                     + owed * day * max(0, (due - s).days) + unpaid * day * max(0, (s_next - due).days) + surcharge)
    return {"paid": round(paid, 2), "unpaid": round(unpaid, 2), "late": late,
            "from_statement": round(from_statement, 2), "from_purchase": round(from_purchase, 2)}


def min_payment(owed: float, rate: dict) -> float | None:
    if rate.get("min_pct") is None and rate.get("min_amount") is None:
        return None
    return round(min(owed, max(owed * (rate.get("min_pct") or 0) / 100, rate.get("min_amount") or 0)), 2)


# ── The report ─────────────────────────────────────────────────────────────────

def _cards(cur, ids: list[int] | None = None) -> list[dict]:
    cur.execute("""
        SELECT a.Accounts_Id, a.Accounts_Name, a.Statement_Day, a.Credit_Limit, c.Currencies_ShortName,
               COALESCE(a.Accounts_Balance, 0) - COALESCE((SELECT SUM(t.Total_Amount) FROM Transactions t
                   WHERE t.Accounts_Id = a.Accounts_Id AND t.Date > CURRENT_DATE AND NOT COALESCE(t.Is_Draft, FALSE)), 0),
               rt.Next_Due_Date, rt.Accounts_Id, pa.Accounts_Name,
               COALESCE(pa.Accounts_Balance, 0) - COALESCE((SELECT SUM(t.Total_Amount) FROM Transactions t
                   WHERE t.Accounts_Id = pa.Accounts_Id AND t.Date > CURRENT_DATE AND NOT COALESCE(t.Is_Draft, FALSE)), 0)
        FROM Accounts a
        JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
        LEFT JOIN LATERAL (SELECT Next_Due_Date, Accounts_Id FROM Recurring_Templates r
                           WHERE r.Accounts_Id_Target = a.Accounts_Id AND r.Is_Card_Payment AND r.Active
                           ORDER BY r.Next_Due_Date LIMIT 1) rt ON TRUE
        LEFT JOIN Accounts pa ON pa.Accounts_Id = rt.Accounts_Id
        WHERE a.Accounts_Type = 'Credit Card' AND a.Is_Active AND (%s::int[] IS NULL OR a.Accounts_Id = ANY(%s::int[]))
        ORDER BY a.Accounts_Name""", (ids, ids))
    keys = ["id", "name", "statement_day", "credit_limit", "currency", "balance", "next_due", "pay_from_id",
            "pay_from_name", "pay_from_balance"]
    return [dict(zip(keys, r)) for r in cur.fetchall()]


def _statement(cur, card: dict, today: date) -> dict | None:
    """The statement the card's payment template settles next, with its due date and its purchases. When that
    statement is not issued yet, it is built from what the card owes so far (issued: False)."""
    sd = card["statement_day"]
    if not sd:
        return None
    sd = int(sd)
    due = card["next_due"] if card["next_due"] and card["next_due"] >= issue_date_on_or_before(sd, today) else None
    s = issue_date_on_or_before(sd, due) if due else issue_date_on_or_before(sd, today)
    issued = s <= today
    upto = s if issued else today
    if due and issued:
        owed = _f(amount_owed(cur, card["id"], due, sd)["owed"])
    else:
        cur.execute("""SELECT COALESCE(SUM(Total_Amount), 0) FROM Transactions
                       WHERE Accounts_Id = %s AND Date <= %s AND NOT COALESCE(Is_Draft, FALSE)""", (card["id"], upto))
        owed = max(0.0, -_f(cur.fetchone()[0]))
    s_prev = issue_date_on_or_before(sd, s - timedelta(days=1))
    cur.execute("""SELECT t.Date, -t.Total_Amount,
                          (t.Accounts_Id_Target IN (SELECT Accounts_Id FROM Accounts WHERE Accounts_Type = 'Cash')
                           OR COALESCE(t.Description, '') ~* %s) AS cash
                   FROM Transactions t
                   WHERE t.Accounts_Id = %s AND t.Date > %s AND t.Date <= %s AND t.Total_Amount < 0
                     AND NOT COALESCE(t.Is_Draft, FALSE)""", (_CASH_WITHDRAWAL, card["id"], s_prev, upto))
    rows = cur.fetchall()
    return {"statement_date": s, "due_date": due, "next_statement": issue_date_after(sd, s), "owed": round(owed, 2),
            "issued": issued,
            "purchases": [(d, _f(a)) for d, a, c in rows if not c], "withdrawals": [(d, _f(a)) for d, a, c in rows if c]}


def _charged(cur, ids: list[int], since: date) -> dict:
    """Interest and fees the issuer charged each card since `since`, and the cash withdrawals taken."""
    cur.execute(f"""
        WITH RECURSIVE ch AS (SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
                              UNION ALL SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name
                              FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)
        SELECT t.Accounts_Id,
               SUM(CASE WHEN ch.path ~* %s THEN -s.Amount ELSE 0 END),
               SUM(CASE WHEN ch.path !~* %s AND ch.path ~* %s THEN -s.Amount ELSE 0 END)
        FROM Transactions t JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN ch ON ch.Categories_Id = s.Categories_Id
        WHERE t.Accounts_Id = ANY(%s) AND t.Date >= %s AND NOT COALESCE(t.Is_Draft, FALSE)
        GROUP BY 1""", (_INTEREST_PATH, _INTEREST_PATH, _FEE_PATH, ids, since))
    out = {int(a): {"interest": round(_f(i), 2), "fees": round(_f(f), 2)} for a, i, f in cur.fetchall()}
    cur.execute("""SELECT t.Accounts_Id, COUNT(*), SUM(-t.Total_Amount)
                   FROM Transactions t
                   WHERE t.Accounts_Id = ANY(%s) AND t.Date >= %s AND t.Total_Amount < 0 AND NOT COALESCE(t.Is_Draft, FALSE)
                     AND (t.Accounts_Id_Target IN (SELECT Accounts_Id FROM Accounts WHERE Accounts_Type = 'Cash')
                          OR COALESCE(t.Description, '') ~* %s)
                   GROUP BY 1""", (ids, since, _CASH_WITHDRAWAL))
    for a, n, amt in cur.fetchall():
        out.setdefault(int(a), {"interest": 0.0, "fees": 0.0}).update({"withdrawals": int(n), "withdrawn": round(_f(amt), 2)})
    return out


# ── Interest charged: was it right? ───────────────────────────────────────────────
# An issuer posts a cycle's interest on the statement date S, for the cycle since the previous statement P. Oikos
# recomputes it from the card's own transactions, both ways (as the forecast above): from the statement date
# (what was left unpaid at the due date, for the whole cycle) and from each purchase date (the previous statement's
# purchases from their own dates, then the balance owed day by day as payments came in). Cash withdrawals bear the
# cash rate from their date. Paying less than the minimum by the due date adds the late surcharge.

CHECK_MONTHS = 24


def _rate_or_first(cur, card_id: int, day: date) -> tuple[dict | None, bool]:
    """The rate in force on `day`; before the first one entered, the earliest (flagged as assumed)."""
    r = _rate_on(cur, card_id, day)
    if r:
        return r, False
    cur.execute("SELECT MIN(Effective_From) FROM Card_Interest_Rates WHERE Accounts_Id = %s", (card_id,))
    first = cur.fetchone()[0]
    return (_rate_on(cur, card_id, first), True) if first else (None, False)


def _due_offset(card: dict) -> int:
    sd, nd = card["statement_day"], card["next_due"]
    if sd and nd:
        off = (nd - issue_date_on_or_before(int(sd), nd)).days
        if 10 <= off <= 40:
            return off
    return 25


def _interest_charges(cur, card_id: int, since: date) -> list[tuple]:
    cur.execute("""
        WITH RECURSIVE ch AS (SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
                              UNION ALL SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name
                              FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)
        SELECT t.Transactions_Id, t.Date, SUM(-s.Amount), MAX(t.Description)
        FROM Transactions t JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN ch ON ch.Categories_Id = s.Categories_Id
        WHERE t.Accounts_Id = %s AND t.Date >= %s AND ch.path ~* %s AND NOT COALESCE(t.Is_Draft, FALSE)
        GROUP BY 1, 2 ORDER BY 2""", (card_id, since, _INTEREST_PATH))
    return cur.fetchall()


def check_charge(cur, card: dict, tx_id: int, charged_on: date, actual: float) -> dict:
    """One interest charge against what the card's transactions and rates say it should have been."""
    sd = int(card["statement_day"])
    s = issue_date_on_or_before(sd, charged_on)
    p = issue_date_on_or_before(sd, s - timedelta(days=1))
    pp = issue_date_on_or_before(sd, p - timedelta(days=1))
    due = p + timedelta(days=_due_offset(card))
    rate, assumed = _rate_or_first(cur, card["id"], s)
    out = {"transaction_id": tx_id, "card_id": card["id"], "card": card["name"], "date": charged_on.isoformat(),
           "statement_date": s.isoformat(), "previous_statement": p.isoformat(), "due_date": due.isoformat(),
           "actual": round(actual, 2), "rate_assumed": assumed, "rate": None}
    if not rate:
        out.update({"verdict": "no_rate"})
        return out
    out["rate"] = {"purchase": rate["purchase"] + rate["levy"], "cash": (rate["cash"] if rate["cash"] is not None else rate["purchase"]) + rate["levy"],
                   "late": rate["late"], "effective_from": rate["effective_from"]}
    day = (rate["purchase"] + rate["levy"]) / 100 / 365
    cash_day = out["rate"]["cash"] / 100 / 365
    # the balance owed at the previous statement (without this charge), what came in after it, and the cycle's cash withdrawals
    cur.execute("""SELECT COALESCE(SUM(Total_Amount), 0) FROM Transactions
                   WHERE Accounts_Id = %s AND Date <= %s AND NOT COALESCE(Is_Draft, FALSE)""", (card["id"], p))
    owed = max(0.0, -_f(cur.fetchone()[0]))
    cur.execute("""SELECT Date, Total_Amount FROM Transactions
                   WHERE Accounts_Id = %s AND Date > %s AND Date <= %s AND Total_Amount > 0 AND NOT COALESCE(Is_Draft, FALSE)
                   ORDER BY Date""", (card["id"], p, s))
    credits = [(d, _f(a)) for d, a in cur.fetchall()]
    cur.execute("""SELECT t.Date, -t.Total_Amount,
                          (t.Accounts_Id_Target IN (SELECT Accounts_Id FROM Accounts WHERE Accounts_Type = 'Cash')
                           OR COALESCE(t.Description, '') ~* %s)
                   FROM Transactions t
                   WHERE t.Accounts_Id = %s AND t.Date > %s AND t.Date <= %s AND t.Total_Amount < 0
                     AND t.Transactions_Id <> %s AND NOT COALESCE(t.Is_Draft, FALSE)""", (_CASH_WITHDRAWAL, card["id"], pp, s, tx_id))
    rows = cur.fetchall()
    prev_purchases = [(d, _f(a)) for d, a, c in rows if d <= p and not c]
    new_purchases = [(d, _f(a)) for d, a, c in rows if d > p and not c]
    cash = [(d, _f(a)) for d, a, c in rows if d > p and c]
    paid = sum(a for d, a in credits if d <= due)
    unpaid = max(0.0, owed - paid)
    minimum = min_payment(owed, rate)
    late = owed >= 0.01 and paid + 0.005 < (minimum if minimum is not None else 0.01)
    surcharge = unpaid * rate["late"] / 100 / 365 * max(0, (s - due).days) if late else 0.0
    cash_int = sum(a * cash_day * max(1, (s - d).days) for d, a in cash)
    if unpaid < 0.005:
        from_stmt = from_purch = cash_int
    else:
        from_stmt = unpaid * day * (s - p).days + surcharge + cash_int
        debt, acc, k = owed, 0.0, 0
        for i in range(1, (s - p).days + 1):
            d = p + timedelta(days=i)
            while k < len(credits) and credits[k][0] <= d:
                debt = max(0.0, debt - credits[k][1]); k += 1
            acc += debt * day
        # with the statement not paid in full, the cycle's own purchases bear interest from their dates too
        from_purch = (sum(a * day * max(0, (p - d).days) for d, a in prev_purchases) + acc
                      + sum(a * day * max(0, (s - d).days) for d, a in new_purchases) + surcharge + cash_int)
    last_pay = max((d for d, a in credits if d <= due), default=None)
    on_due_day = last_pay == due and paid + 0.005 >= owed
    late_pay = min((d for d, a in credits if d > due), default=None)
    exp = sorted([from_stmt, from_purch])
    tol = max(0.50, 0.10 * exp[1])
    if exp[1] < 0.005 and actual >= 0.01:
        verdict = "not_expected"           # statement paid in full by the due date, no cash: no interest was due
    elif actual > exp[1] + tol:
        verdict = "higher"
    elif actual < exp[0] - tol:
        verdict = "lower"
    else:
        verdict = "matches"
    basis = None
    if verdict == "matches":
        basis = "statement" if abs(actual - from_stmt) <= abs(actual - from_purch) else "purchase"
    out.update({"owed": round(owed, 2), "paid_by_due": round(paid, 2), "unpaid": round(unpaid, 2), "minimum": minimum,
                "late": late, "last_payment": last_pay.isoformat() if last_pay else None,
                "first_payment_after_due": late_pay.isoformat() if late_pay else None,
                "cash_withdrawn": round(sum(a for _, a in cash), 2), "cash_interest": round(cash_int, 2),
                "from_statement": round(from_stmt, 2), "from_purchase": round(from_purch, 2),
                "difference": round(actual - (from_stmt if basis == "statement" else from_purch if basis == "purchase" else exp[1]), 2),
                "verdict": verdict, "basis": basis, "paid_on_due_day": on_due_day})
    return out


def _checked(cur) -> dict:
    try:
        cur.execute("SELECT Transactions_Id, Note, Checked_At FROM Card_Interest_Checks")
        return {r[0]: {"note": r[1], "at": r[2].isoformat()} for r in cur.fetchall()}
    except Exception:
        cur.connection.rollback()
        return {}


def mark_checked(tx_id: int, note: str | None) -> None:
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""INSERT INTO Card_Interest_Checks (Transactions_Id, Note) VALUES (%s, %s)
                       ON CONFLICT (Transactions_Id) DO UPDATE SET Note = EXCLUDED.Note, Checked_At = CURRENT_TIMESTAMP""",
                    (tx_id, (note or "").strip()[:255] or None))
        conn.commit()
    finally:
        conn.close()


def unmark_checked(tx_id: int) -> None:
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Card_Interest_Checks WHERE Transactions_Id = %s", (tx_id,))
        conn.commit()
    finally:
        conn.close()


# Recommendations you dismiss (their keys), kept in App Settings; a key carries the figure it is about, so a recommendation
# whose figure changes comes back. Critical ones (a paying account short) cannot be dismissed.
_DISMISSED_KEY = "card_recs_dismissed"


def _dismissed() -> list[str]:
    import json
    from database.queries import get_app_setting
    try:
        return list(json.loads(get_app_setting(_DISMISSED_KEY) or "[]"))
    except Exception:
        return []


def set_dismissed(key: str, dismissed: bool) -> None:
    import json
    from database.queries import save_app_setting
    keys = [k for k in _dismissed() if k != key]
    if dismissed:
        keys.append(key)
    save_app_setting(_DISMISSED_KEY, json.dumps(keys[-200:]))


def check_charges(cur, cards: list[dict], today: date) -> list[dict]:
    since = today - timedelta(days=CHECK_MONTHS * 31)
    marks = _checked(cur)
    out = []
    for c in cards:
        if not c["statement_day"]:
            continue
        for tx_id, d, amt, _desc in _interest_charges(cur, c["id"], since):
            if _f(amt) < 0.005:
                continue                    # a refunded interest charge
            x = check_charge(cur, c, tx_id, d, _f(amt))
            x["checked"] = marks.get(tx_id)
            out.append(x)
    out.sort(key=lambda r: r["date"], reverse=True)
    return out


def _charge_items(cur, ids: list[int], since: date) -> dict:
    """{card id: [the interest and fee transactions since `since`]}, for the figures in the Rates table to open."""
    cur.execute("""
        WITH RECURSIVE ch AS (SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
                              UNION ALL SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name
                              FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)
        SELECT t.Accounts_Id, t.Transactions_Id, t.Date, t.Description, p.Payees_Name,
               SUM(CASE WHEN ch.path ~* %s THEN -s.Amount ELSE 0 END),
               SUM(CASE WHEN ch.path !~* %s AND ch.path ~* %s THEN -s.Amount ELSE 0 END),
               STRING_AGG(DISTINCT ch.path, ', ') FILTER (WHERE ch.path ~* %s OR ch.path ~* %s)
        FROM Transactions t JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN ch ON ch.Categories_Id = s.Categories_Id
        LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
        WHERE t.Accounts_Id = ANY(%s) AND t.Date >= %s AND NOT COALESCE(t.Is_Draft, FALSE)
        GROUP BY 1, 2, 3, 4, 5
        HAVING SUM(CASE WHEN ch.path ~* %s OR ch.path ~* %s THEN 1 ELSE 0 END) > 0
        ORDER BY t.Date DESC""", (_INTEREST_PATH, _INTEREST_PATH, _FEE_PATH, _INTEREST_PATH, _FEE_PATH, ids, since, _INTEREST_PATH, _FEE_PATH))
    out: dict = {}
    for acc, tx, d, desc, payee, i, f, cat in cur.fetchall():
        for kind, amt in (("interest", _f(i)), ("fees", _f(f))):
            if abs(amt) >= 0.005:
                out.setdefault(int(acc), []).append({"id": tx, "date": d.isoformat(), "description": desc, "payee": payee,
                                                     "amount": round(amt, 2), "kind": kind, "category": cat})
    return out


def _best_savings_rate(cur) -> float | None:
    """The best nominal rate any active savings or checking account's current schedule offers (for comparison)."""
    try:
        cur.execute("""SELECT MAX(t.Nominal_Rate_Pct) FROM Account_Interest_Rate_Tiers t
                       JOIN Account_Interest_Rate_Schedules s ON s.Account_Interest_Rate_Schedules_Id = t.Account_Interest_Rate_Schedules_Id
                       JOIN Accounts a ON a.Accounts_Id = s.Accounts_Id AND a.Is_Active
                       WHERE s.Effective_From = (SELECT MAX(s2.Effective_From) FROM Account_Interest_Rate_Schedules s2
                                                 WHERE s2.Accounts_Id = s.Accounts_Id AND s2.Effective_From <= CURRENT_DATE)""")
        v = cur.fetchone()[0]
        return None if v is None else float(v)
    except Exception:
        return None


def report(today: date | None = None, ids: list[int] | None = None) -> dict:
    today = today or date.today()
    conn = get_connection()
    try:
        cur = conn.cursor()
        cards = _cards(cur, ids)
        if not cards:
            return {"cards": [], "recommendations": [], "as_of": today.isoformat()}
        year_ago = today - timedelta(days=365)
        charged = _charged(cur, [c["id"] for c in cards], year_ago)
        ytd = _charged(cur, [c["id"] for c in cards], date(today.year, 1, 1))
        best_save = _best_savings_rate(cur)
        items = _charge_items(cur, [c["id"] for c in cards], year_ago)
        out = []
        for c in cards:
            rate = _rate_on(cur, c["id"], today)
            st = _statement(cur, c, today)
            row = {"id": c["id"], "name": c["name"], "currency": c["currency"], "statement_day": c["statement_day"],
                   "credit_limit": _f(c["credit_limit"]) or None, "balance": round(_f(c["balance"]), 2),
                   "pay_from": c["pay_from_name"], "pay_from_balance": None if c["pay_from_id"] is None else round(_f(c["pay_from_balance"]), 2),
                   "rate": rate, "last_12m": charged.get(c["id"], {"interest": 0.0, "fees": 0.0}),
                   "ytd": ytd.get(c["id"], {"interest": 0.0, "fees": 0.0}), "statement": None, "scenarios": [],
                   "charges": items.get(c["id"], [])}
            if st:
                row["statement"] = {"statement_date": st["statement_date"].isoformat(),
                                    "due_date": st["due_date"].isoformat() if st["due_date"] else None,
                                    "next_statement": st["next_statement"].isoformat(), "owed": st["owed"],
                                    "withdrawn": round(sum(a for _, a in st["withdrawals"]), 2), "issued": st["issued"]}
                if rate and st["owed"] >= 0.01:
                    due = st["due_date"] or (st["statement_date"] + timedelta(days=20))   # no template: a usual 20 days
                    cash_day = ((rate["cash"] if rate["cash"] is not None else rate["purchase"]) + rate["levy"]) / 100 / 365
                    cash_int = round(sum(a * cash_day * max(1, (due - d).days) for d, a in st["withdrawals"]), 2)
                    minimum = min_payment(st["owed"], rate)
                    plans = [("In full", st["owed"])]
                    if minimum is not None and minimum < st["owed"]:
                        plans.append(("Minimum", minimum))
                    plans += [("Half", round(st["owed"] / 2, 2)), ("Nothing", 0.0)]
                    for label, paid in plans:
                        sc = statement_cost(st["owed"], st["statement_date"], due, st["next_statement"], st["purchases"], rate, paid)
                        sc["plan"] = label
                        sc["cash_interest"] = cash_int
                        # carrying the same unpaid balance for a year, at the rate (plus the surcharge while late)
                        sc["per_year"] = round(sc["unpaid"] * (rate["purchase"] + rate["levy"] + (rate["late"] if sc["late"] else 0)) / 100, 2)
                        row["scenarios"].append(sc)
                    row["statement"]["due_assumed"] = st["due_date"] is None
                    row["statement"]["minimum"] = minimum
            out.append(row)
        # One account often pays several cards: it has to cover every statement it pays by each due date
        by_payer: dict = {}
        for row in out:
            st = row["statement"]
            if row["pay_from"] and st and st["due_date"] and st["owed"] >= 0.01:
                by_payer.setdefault(row["pay_from"], []).append(row)
        for rows in by_payer.values():
            rows.sort(key=lambda r: r["statement"]["due_date"])
            total = 0.0
            for r in rows:
                total += r["statement"]["owed"]
                r["statement"]["pay_from_needs"] = round(total, 2)
                r["statement"]["pay_from_short"] = r["pay_from_balance"] is not None and r["pay_from_balance"] < total - 0.005
        checks = check_charges(cur, cards, today)
        recs = _recommendations(out, best_save)
        wrong = [x for x in checks if x["verdict"] in ("higher", "not_expected") and not x.get("checked")]
        if wrong:
            extra = sum(x["actual"] - (x["from_purchase"] if x["verdict"] == "higher" else 0) for x in wrong)
            recs.insert(0, {"level": "warning", "card": None, "key": "check:" + ",".join(str(x["transaction_id"]) for x in wrong),
                            "title": f"{len(wrong)} interest charge{'s' if len(wrong) > 1 else ''} to check with the bank",
                            "detail": (f"More than Oikos works out from your transactions and the card's rates, by about €{extra:,.2f} in all"
                                       " (or charged although the statement was paid in full by its due date). See Interest charged, checked, below;"
                                       " a payment recorded late or a rate that changed can explain it too."),
                            "saving": None})
        gone = set(_dismissed())
        for r in recs:
            r["dismissible"] = r["level"] != "critical" and bool(r.get("key"))
        dismissed = [r for r in recs if r["dismissible"] and r["key"] in gone]
        recs = [r for r in recs if not (r["dismissible"] and r["key"] in gone)]
        return {"cards": out, "recommendations": recs, "dismissed_recommendations": dismissed, "as_of": today.isoformat(),
                "best_savings_rate": best_save, "interest_checks": checks}
    finally:
        conn.close()


def _eff(rate: dict | None, kind: str = "purchase") -> float | None:
    if not rate:
        return None
    r = rate.get(kind) if kind == "cash" else rate["purchase"]
    return None if r is None else round(r + rate["levy"], 2)


def _recommendations(cards: list[dict], best_save: float | None) -> list[dict]:
    recs: list[dict] = []
    rated = [c for c in cards if c["rate"]]
    for c in cards:
        if not c["rate"]:
            recs.append({"level": "info", "card": c["name"], "key": f"no_rate:{c['id']}", "title": f"No interest rate for {c['name']}",
                         "detail": "Set the card's rates in Static Data → Accounts → % (purchases, cash withdrawals), as the bank's rate sheet gives them, so its cost can be worked out."})
    cheapest = min(rated, key=lambda c: _eff(c["rate"])) if rated else None
    for c in cards:
        paid = c["last_12m"]["interest"]
        if paid >= 0.5:
            r = _eff(c["rate"])
            carried = paid / (r / 100) if r else None
            detail = f"€{paid:,.2f} of interest was charged on {c['name']} in the last 12 months"
            detail += f" — as if about €{carried:,.0f} had been left unpaid all year." if carried else "."
            saving = None
            if cheapest and cheapest is not c and r and _eff(cheapest["rate"]) < r:
                saving = round(paid * (1 - _eff(cheapest["rate"]) / r), 2)
                detail += (f" On {cheapest['name']} ({_eff(cheapest['rate']):.2f}% against {r:.2f}%) the same balance would have cost "
                           f"€{paid - saving:,.2f}, €{saving:,.2f} less.")
            if best_save is not None and r:
                detail += (f" Paying it off from savings instead saves about {r - best_save:.2f}% a year: your best savings rate is "
                           f"{best_save:.2f}%, the card's {r:.2f}%.")
            recs.append({"level": "warning", "card": c["name"], "key": f"interest:{c['id']}:{paid:.2f}", "title": f"Interest paid on {c['name']}", "detail": detail,
                         "saving": saving})
        w = c["last_12m"].get("withdrawals")
        if w:
            r = _eff(c["rate"], "cash") or _eff(c["rate"])
            est = round(c["last_12m"]["withdrawn"] * (r or 0) / 100 * 30 / 365, 2) if r else None
            recs.append({"level": "warning", "card": c["name"], "key": f"cash:{c['id']}:{w}:{c['last_12m']['withdrawn']:.2f}", "title": f"Cash withdrawals with {c['name']}",
                         "detail": (f"{w} cash withdrawal{'s' if w != 1 else ''} (€{c['last_12m']['withdrawn']:,.2f}) in the last 12 months. "
                                    f"A card charges interest on cash from the day it is taken, even when the statement is paid in full"
                                    + (f" — at {r:.2f}%, about €{est:,.2f} for a month" if est is not None else "")
                                    + ", plus the withdrawal fee. A debit card from a current account costs nothing in interest.")})
        st = c["statement"]
        if st and st["owed"] >= 0.01 and not c["pay_from"]:
            recs.append({"level": "warning", "card": c["name"], "key": f"no_template:{c['id']}", "title": f"No automatic payment for {c['name']}",
                         "detail": "There is no card-payment template paying this card, so nothing makes sure the statement is paid in full by its due date. Add one in Recurring (a transfer into the card, marked as a card payment)."})
        elif st and st.get("pay_from_short"):
            also = st["pay_from_needs"] - st["owed"]
            recs.append({"level": "critical", "card": c["name"], "title": f"{c['pay_from']} cannot cover {c['name']}'s statement",
                         "detail": (f"The statement of {st['statement_date']} is €{st['owed']:,.2f}, due {st['due_date']}"
                                    + (f"; with the other cards {c['pay_from']} pays by then, €{st['pay_from_needs']:,.2f}" if also >= 0.01 else "")
                                    + f". {c['pay_from']} has €{c['pay_from_balance']:,.2f} today. Move money in before the due date, or the card charges interest.")})
    if len(rated) > 1:
        order = sorted(rated, key=lambda c: _eff(c["rate"]))
        lo, hi = order[0], order[-1]
        if _eff(hi["rate"]) > _eff(lo["rate"]):
            recs.append({"level": "info", "card": None, "key": f"cheapest:{lo['id']}:{hi['id']}:{_eff(lo['rate']):.2f}:{_eff(hi['rate']):.2f}", "title": "Cheapest card to carry a balance",
                         "detail": (f"If a balance ever has to be carried, carry it on {lo['name']} ({_eff(lo['rate']):.2f}% with the levy); "
                                    f"{hi['name']} is the dearest at {_eff(hi['rate']):.2f}%. Paid in full by the due date, every card costs nothing.")})
    if not any(r["level"] in ("warning", "critical") for r in recs) and rated:
        recs.insert(0, {"level": "ok", "card": None, "key": "ok", "title": "No interest paid",
                        "detail": "No card was charged interest in the last 12 months and no cash was withdrawn with a card: every statement was paid in full."})
    return recs


# ── Alert ──────────────────────────────────────────────────────────────────────

def get_alerts(today: date | None = None) -> list[dict]:
    """A statement due within LEAD_DAYS that its paying account cannot cover today, or that no payment template pays,
    with what it would cost not to pay it in full."""
    today = today or date.today()
    from api.access import scope_now
    mine = scope_now()
    rep = report(today)
    out = []
    for c in rep["cards"]:
        if mine is not None and c["id"] not in mine:
            continue
        st = c["statement"]
        if not st or st["owed"] < 0.01 or not st["due_date"] or st.get("due_assumed") or not st.get("issued"):
            continue
        due = date.fromisoformat(st["due_date"])
        days = (due - today).days
        short = bool(st.get("pay_from_short"))
        if not (0 <= days <= LEAD_DAYS) or not short:
            continue
        when = "today" if days == 0 else f"in {days} day{'s' if days != 1 else ''}"
        nothing = next((s for s in c["scenarios"] if s["plan"] == "Nothing"), None)
        cost = (f" Not paid, it would cost about €{nothing['from_statement']:,.2f} (interest from the statement date) "
                f"to €{nothing['from_purchase']:,.2f} (from each purchase date) by the next statement.") if nothing else ""
        out.append({
            "level": "warning" if days > 2 else "critical",
            "message": (f"💳 **Card statement** — {c['name']}: €{st['owed']:,.2f} due {when} ({due.strftime('%d %b %Y')}); "
                        f"{c['pay_from']} has €{c['pay_from_balance']:,.2f}"
                        + (f" and has €{st['pay_from_needs']:,.2f} of card statements to pay by then." if st["pay_from_needs"] - st["owed"] >= 0.01 else ".")
                        + cost),
            "type": "card_due", "accounts_id": c["id"], "key": f"card_due:{c['id']}:{st['due_date']}",
            "link": "/reports?tab=credit-cards",
        })
    return out
