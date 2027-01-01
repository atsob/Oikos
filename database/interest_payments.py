"""Interest the bank pays on a current or savings account, as a recurring template whose amount is calculated.

A template flagged Is_Interest carries no fixed amount. For the payment due on D, over the period that ends then (D less the
template's periodicity, from month end to month end: 30 June, 31 December):

    gross = each day's closing balance x the nominal rate valid on that day / 360 or 365      (Account_Interest_Rate_Schedules)
    tax   = gross x Interest_Tax_Pct, withheld by the bank
    net   = gross - tax                                                                       (Total_Amount)

The template's first split is the interest (gross), the second the tax (negative). Days still to come count with the balance known
today. Days before the first rate entered use that first rate. The daily job refreshes the figures, and they are worked out once
more when the draft is made. The Cash Flow Forecast projects interest by itself, so it leaves these templates out.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal

from dateutil.relativedelta import relativedelta

log = logging.getLogger(__name__)

MONTHS = {"Monthly": 1, "Bi-Monthly": 2, "Quarterly": 3, "Semi-Annual": 6, "Annual": 12}
ACCOUNT_TYPES = ("Savings", "Checking")
DAY_COUNTS = (360, 365)


def _cents(v: float) -> float:
    return float(Decimal(str(round(v, 8))).quantize(Decimal("0.01"), ROUND_HALF_UP))


def _is_month_end(d: date) -> bool:
    return (d + timedelta(days=1)).day == 1


def step(d: date, periodicity: str, back: bool = False) -> date:
    """The payment after (or before) the one on d. From a month's end to a month's end: 30 June -> 31 December."""
    months = MONTHS[periodicity] * (-1 if back else 1)
    return d + relativedelta(months=months, day=31) if _is_month_end(d) else d + relativedelta(months=months)


def snap_next_due(cur, templates_id: int, old_due: date | None) -> None:
    """After a template's due date was moved on: put an interest template's back on the month's end, if that is where it was."""
    cur.execute("SELECT Is_Interest, Periodicity FROM Recurring_Templates WHERE Templates_Id = %s", (templates_id,))
    r = cur.fetchone()
    if r and r[0] and old_due and r[1] in MONTHS:
        cur.execute("UPDATE Recurring_Templates SET Next_Due_Date = %s WHERE Templates_Id = %s", (step(old_due, r[1]), templates_id))


# ── The calculation ─────────────────────────────────────────────────────────

def _schedules(cur, account_id: int) -> list[tuple]:
    """[(effective_from, method, [(min, max, nominal %), …])], oldest first."""
    cur.execute("""SELECT s.Effective_From, s.Tiering_Method, t.Tier_Min_Balance::float, t.Tier_Max_Balance::float, t.Nominal_Rate_Pct::float
                   FROM Account_Interest_Rate_Schedules s
                   JOIN Account_Interest_Rate_Tiers t ON t.Account_Interest_Rate_Schedules_Id = s.Account_Interest_Rate_Schedules_Id
                   WHERE s.Accounts_Id = %s ORDER BY s.Effective_From, t.Tier_Min_Balance""", (account_id,))
    out: list[tuple] = []
    for eff, method, lo, hi, pct in cur.fetchall():
        if not out or out[-1][0] != eff:
            out.append((eff, method, []))
        out[-1][2].append((lo, hi, pct))
    return out


def _per_year(schedule: tuple, balance: float) -> float:
    if balance <= 0:
        return 0.0
    _, method, tiers = schedule
    if method == "Marginal":
        return sum(max(0.0, (balance if hi is None else min(balance, hi)) - lo) * pct for lo, hi, pct in tiers) / 100
    return balance * next((pct for lo, _hi, pct in reversed(tiers) if balance >= lo), 0.0) / 100


def calculate(cur, account_id: int, due: date, periodicity: str, tax_pct: float, day_count: int, today: date | None = None) -> dict:
    """The payment due on `due` (see above), or {"error": why it cannot be worked out}."""
    today = today or date.today()
    if periodicity not in MONTHS:
        return {"error": "Interest can be paid monthly, every two months, quarterly, twice a year or once a year."}
    rates = _schedules(cur, account_id)
    if not rates:
        cur.execute("SELECT Accounts_Name FROM Accounts WHERE Accounts_Id = %s", (account_id,))
        name = cur.fetchone()
        return {"error": f"Enter the interest rates of {name[0] if name else 'the account'} first (Static Data → Accounts → %)."}
    start = step(due, periodicity, back=True)
    # The closing balance of every day; the interest paid on the due date itself has not earned anything yet
    cur.execute("""SELECT GREATEST(Date, %s), SUM(Total_Amount)::float FROM Transactions
                   WHERE Accounts_Id = %s AND Date < %s AND NOT COALESCE(Is_Draft, FALSE) GROUP BY 1 ORDER BY 1""", (start, account_id, due))
    moves = dict(cur.fetchall())
    cur_rate, balance, gross, d = 0, 0.0, 0.0, start
    while d < due:
        balance += moves.get(d, 0.0)
        while cur_rate + 1 < len(rates) and rates[cur_rate + 1][0] <= d:
            cur_rate += 1
        gross += _per_year(rates[cur_rate], round(balance, 2)) / day_count
        d += timedelta(days=1)
    gross = _cents(gross)
    tax = _cents(gross * float(tax_pct or 0) / 100)
    return {"from": start, "to": due, "days": (due - start).days, "gross": gross, "tax": tax, "net": _cents(gross - tax),
            "balance": round(balance, 2), "day_count": day_count, "tax_pct": float(tax_pct or 0), "so_far": due > today,
            "rates_from": rates[0][0] if rates[0][0] > start else None}


# ── What the account's own payments tell ────────────────────────────────────

_PAID = """SELECT t.Date, t.Total_Amount::float, t.Payees_Id, t.Description,
                  SUM(s.Amount) FILTER (WHERE c.Categories_Type = 'Interest')::float AS gross,
                  (ARRAY_AGG(s.Categories_Id ORDER BY s.Amount DESC) FILTER (WHERE c.Categories_Type = 'Interest'))[1] AS interest_cat,
                  (ARRAY_AGG(s.Categories_Id ORDER BY s.Amount) FILTER (WHERE s.Amount < 0))[1] AS tax_cat
           FROM Transactions t JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN Categories c ON c.Categories_Id = s.Categories_Id
           WHERE t.Accounts_Id = %s AND NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL AND t.Total_Amount > 0
             AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
           GROUP BY t.Transactions_Id
           HAVING SUM(s.Amount) FILTER (WHERE c.Categories_Type = 'Interest') > 0 AND BOOL_AND(c.Categories_Type = 'Interest' OR s.Amount <= 0)
           ORDER BY t.Date DESC, t.Transactions_Id DESC LIMIT 2"""


def _paid_on(d: date) -> date:
    """The end of the period a payment belongs to: banks book it up to a few days around the month's end."""
    for off in (0, 1, 2, 3, -1, -2, -3):
        if _is_month_end(d + timedelta(days=off)):
            return d + timedelta(days=off)
    return d


def _covered(calc: dict) -> bool:
    """The rates entered say something about the period: they are from its first half or before."""
    return "error" not in calc and (not calc["rates_from"] or (calc["rates_from"] - calc["from"]).days <= calc["days"] / 2)


def _same_bank(cur, account_id: int) -> list[int]:
    """The account, then the others at its bank: they are taxed alike, and their interest is counted alike."""
    cur.execute("""SELECT b.Accounts_Id FROM Accounts a JOIN Accounts b ON b.Accounts_Id = a.Accounts_Id OR b.Institutions_Id = a.Institutions_Id
                   WHERE a.Accounts_Id = %s AND (b.Accounts_Id = a.Accounts_Id OR b.Accounts_Type::text = ANY(%s))
                   ORDER BY b.Accounts_Id <> a.Accounts_Id, b.Accounts_Id""", (account_id, list(ACCOUNT_TYPES)))
    return [r[0] for r in cur.fetchall()]


def _periodicity(paid: list, otherwise: str) -> str:
    if len(paid) < 2:
        return otherwise
    months = round((_paid_on(paid[0][0]) - _paid_on(paid[1][0])).days / 30.4375)
    return next((k for k, m in MONTHS.items() if m == months), otherwise)


def _learn(cur, account_id: int) -> tuple[float | None, int | None]:
    """(tax %, days in a year) from the last interest of the account or, where that says too little, of another one at the same bank.
    A few cents say nothing: the tax is taken from a payment of 5 or more, the days where one of the two counts fits closely."""
    tax = days = None
    for acc in _same_bank(cur, account_id):
        cur.execute(_PAID, (acc,))
        paid = cur.fetchall()
        if not paid or paid[0][4] < 5 or (date.today() - paid[0][0]).days > 800:
            continue
        d, net, _, _, gross, _, _ = paid[0]
        pct = max(0.0, round((gross - net) / gross * 200) / 2)
        if tax is None:
            tax = pct
        if days is None:
            found = {n: calculate(cur, acc, _paid_on(d), _periodicity(paid, "Semi-Annual"), pct, n) for n in DAY_COUNTS}
            if all(_covered(c) for c in found.values()):
                best = min(DAY_COUNTS, key=lambda n: abs(found[n]["net"] - net))
                if abs(found[best]["net"] - net) <= max(0.02, 0.004 * net):
                    days = best
        if tax is not None and days is not None:
            break
    return tax, days


def last_payment(cur, account_id: int, periodicity: str, tax_pct: float, day_count: int) -> dict | None:
    """The last interest the account received, beside what the calculation gives for it: how far the settings can be trusted."""
    cur.execute(_PAID, (account_id,))
    r = cur.fetchone()
    if not r:
        return None
    calc = calculate(cur, account_id, _paid_on(r[0]), periodicity, tax_pct, day_count)
    return None if not _covered(calc) else {"date": r[0], "paid": r[1], "calculated": calc["net"], "rates_from": calc["rates_from"]}


def defaults(cur, account_id: int) -> dict:
    """What a new interest template of the account starts with: taken from its last payment and its rates."""
    cur.execute(_PAID, (account_id,))
    paid = cur.fetchall()
    cur.execute("""SELECT Compounding_Frequency FROM Account_Interest_Rate_Schedules WHERE Accounts_Id = %s ORDER BY Effective_From DESC LIMIT 1""", (account_id,))
    r = cur.fetchone()
    periodicity = r[0] if r and r[0] in MONTHS else "Semi-Annual"
    cur.execute("SELECT Accounts_Name FROM Accounts WHERE Accounts_Id = %s", (account_id,))
    out = {"name": f"Interest - {cur.fetchone()[0]}"[:100], "description": "Account Interest", "periodicity": periodicity, "payees_id": None,
           "interest_category_id": None, "tax_category_id": None, "tax_pct": 0.0, "day_count": 365, "next_due_date": None}
    last = None
    if paid:
        d, net, payee, desc, gross, icat, tcat = paid[0]
        last = _paid_on(d)
        out["periodicity"] = periodicity = _periodicity(paid, periodicity)
        out.update(payees_id=payee, description=desc or out["description"], interest_category_id=icat, tax_category_id=tcat)
        if gross > 0:
            out["tax_pct"] = max(0.0, round((gross - net) / gross * 20) * 5.0)          # to the nearest 5, unless a larger payment says more
    tax, days = _learn(cur, account_id)
    out["tax_pct"], out["day_count"] = out["tax_pct"] if tax is None else tax, days or out["day_count"]
    due = step(last, periodicity) if last else _paid_on(date.today())
    while due < date.today():
        due = step(due, periodicity)
    out["next_due_date"] = due
    if out["interest_category_id"] is None:
        cur.execute("SELECT Categories_Id FROM Categories WHERE Categories_Type = 'Interest' ORDER BY (Categories_Name = '_IntInc') DESC, Categories_Id LIMIT 1")
        r = cur.fetchone()
        out["interest_category_id"] = r[0] if r else None
    if out["tax_category_id"] is None:
        cur.execute("SELECT Categories_Id FROM Categories WHERE Categories_Name ILIKE 'Interest Tax%%' ORDER BY Categories_Id LIMIT 1")
        r = cur.fetchone()
        out["tax_category_id"] = r[0] if r else None
    return out


# ── Templates ───────────────────────────────────────────────────────────────

def problem(cur, data: dict) -> str | None:
    """Why a template with this data cannot be an interest payment, or None."""
    cur.execute("SELECT Accounts_Type::text FROM Accounts WHERE Accounts_Id = %s", (data.get("accounts_id"),))
    r = cur.fetchone()
    if not r or r[0] not in ACCOUNT_TYPES:
        return "Interest can be calculated for a savings or a checking account."
    if data.get("accounts_id_target") or data.get("is_card_payment"):
        return "An interest payment can't also be a transfer."
    if data.get("total_occurrences") is not None:
        return "An interest payment can't also be an installment series."
    if not data.get("next_due_date"):
        return "Enter the date of the next interest payment."
    try:
        tax = float(data.get("interest_tax_pct") or 0)
    except (TypeError, ValueError):
        return "The tax must be a percentage."
    if not 0 <= tax < 100:
        return "The tax must be between 0 and 100%."
    if int(data.get("interest_day_count") or 365) not in DAY_COUNTS:
        return "The days in a year must be 360 or 365."
    splits = data.get("splits") or []
    if not splits or not splits[0].get("categories_id"):
        return "Choose the category of the interest."
    if tax > 0 and (len(splits) < 2 or not splits[1].get("categories_id")):
        return "Choose the category of the tax."
    res = calculate(cur, int(data["accounts_id"]), date.fromisoformat(str(data["next_due_date"])[:10]), data.get("periodicity") or "", tax, 365)
    return res.get("error")


def refresh_template(cur, templates_id: int) -> dict | None:
    """Work the amounts of one template out again and store them. None when it is not an interest template."""
    cur.execute("""SELECT Accounts_Id, COALESCE(Next_Due_Date, CURRENT_DATE), Periodicity, COALESCE(Interest_Tax_Pct, 0)::float, COALESCE(Interest_Day_Count, 365), Is_Interest
                   FROM Recurring_Templates WHERE Templates_Id = %s""", (templates_id,))
    r = cur.fetchone()
    if not r or not r[5]:
        return None
    res = calculate(cur, r[0], r[1], r[2], r[3], r[4])
    if "error" in res:
        return res
    cur.execute("UPDATE Recurring_Templates SET Total_Amount = %s WHERE Templates_Id = %s AND Total_Amount IS DISTINCT FROM %s", (res["net"], templates_id, res["net"]))
    cur.execute("SELECT Splits_Id FROM Recurring_Template_Splits WHERE Templates_Id = %s ORDER BY Splits_Id", (templates_id,))
    for (sid,), amount in zip(cur.fetchall(), (res["gross"], -res["tax"])):
        cur.execute("UPDATE Recurring_Template_Splits SET Amount = %s WHERE Splits_Id = %s AND Amount IS DISTINCT FROM %s", (amount, sid, amount))
    return res


def refresh_calculated_templates() -> dict:
    """The daily job: the amounts of all card payments and interest payments. {updated, unchanged, skipped, details}"""
    from database.card_statements import refresh_card_payment_templates
    from database.connection import get_connection
    conn = get_connection()
    try:
        out = refresh_card_payment_templates(conn)
        cur = conn.cursor()
        cur.execute("SELECT Templates_Id, Name, COALESCE(Total_Amount, 0)::float FROM Recurring_Templates WHERE Is_Interest AND Active ORDER BY 1")
        for tid, name, stored in cur.fetchall():
            res = refresh_template(cur, tid) or {}
            if "error" in res:
                out["skipped"] += 1
                out["details"].append(f"{name}: {res['error']}")
            elif abs(stored - res["net"]) < 0.005:
                out["unchanged"] += 1
            else:
                out["updated"] += 1
                out["details"].append(f"{name}: {stored:,.2f} → {res['net']:,.2f} (interest to {res['to']})")
        conn.commit()
        return out
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
