"""Owed to me: what others are to pay back, in one or several repayments, and what is still open (Recurring → Owed to me).

A debt is one person's, entered by the user, usually from the purchase ("to be repaid by …, 10 × 45"); a purchase several people share gives one each. The repayments are found among the money that came in, each time it
is read, and nothing is stored about them unless the user says so (Owed_Repayments: this one counts, or does not):

  1. what the user linked or took off
  2. from the same person, with the debt's title in the description, whatever the amount
  3. from the same person, with the amount of one repayment, a debt still open, and a description that is not numbered (3/12) or is out of as many

They are looked for from a month before the purchase, the first date or the day the debt was entered, whichever came first. A transaction counts for one debt only. What is received is compared with the amounts due by date, so a larger or a smaller repayment is fine. It is a list to
keep an eye on, not an account: it is not in Net Worth, and it changes no transaction. Reports show it beside the net worth and, as expected income, in the Cash Flow
Forecast (`outlook`). For admins only.
"""
from __future__ import annotations

from datetime import date, timedelta

from database.connection import get_connection, get_db
from database.instalments import GRACE_DAYS, NotPossible, _step, money, parse

EVERY = {"Weekly": ("days", 7), "Every 2 weeks": ("days", 14), "Monthly": ("months", 1), "Every 2 months": ("months", 2),
         "Quarterly": ("months", 3), "Every 6 months": ("months", 6), "Yearly": ("months", 12)}
REASONS = ("paid_elsewhere", "paid_off", "offset", "gift", "cancelled", "other")       # also for a closed instalment series
_CENT = 0.005


def clean_settlement(reason, note) -> tuple[str | None, str | None]:
    if reason and reason not in REASONS:
        raise NotPossible("Unknown way of settling")
    return reason or None, (str(note).strip()[:500] or None) if note else None


def _ensure_tables(cur) -> None:
    cur.execute("SELECT to_regclass('owed_to_me'), to_regclass('owed_repayments')")
    if None not in cur.fetchone():
        return
    cur.execute("""CREATE TABLE IF NOT EXISTS Owed_To_Me (
                       Owed_Id         SERIAL PRIMARY KEY,
                       Title           VARCHAR(200) NOT NULL,
                       Payees_Id       INTEGER NOT NULL REFERENCES Payees(Payees_Id),
                       Transactions_Id INTEGER REFERENCES Transactions(Transactions_Id) ON DELETE SET NULL,
                       Currencies_Id   INTEGER REFERENCES Currencies(Currencies_Id),
                       Amount          NUMERIC(18,2) NOT NULL CHECK (Amount > 0),
                       Repayments      INTEGER NOT NULL DEFAULT 1 CHECK (Repayments BETWEEN 1 AND 360),
                       Every           VARCHAR(20) NOT NULL DEFAULT 'Monthly',
                       First_Due       DATE NOT NULL,
                       Note            VARCHAR(500),
                       Settled_On      DATE,
                       Settled_How     VARCHAR(20),
                       Settled_Note    VARCHAR(500),
                       Created_At      TIMESTAMPTZ NOT NULL DEFAULT NOW())""")
    cur.execute("""CREATE TABLE IF NOT EXISTS Owed_Repayments (
                       Owed_Id         INTEGER NOT NULL REFERENCES Owed_To_Me(Owed_Id) ON DELETE CASCADE,
                       Transactions_Id INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
                       Counts          BOOLEAN NOT NULL,
                       PRIMARY KEY (Owed_Id, Transactions_Id))""")


def _dicts(cur) -> list[dict]:
    names = [d[0] for d in cur.description]
    return [dict(zip(names, r)) for r in cur.fetchall()]


_INCOMING = """SELECT t.Transactions_Id AS id, t.Date AS date, t.Payees_Id AS payees_id, COALESCE(t.Description, '') AS description, t.Total_Amount::float AS amount,
                      t.Accounts_Id AS accounts_id, a.Accounts_Name AS account, a.Currencies_Id AS currencies_id, p.Payees_Name AS payee
               FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
               WHERE t.Total_Amount > 0 AND NOT COALESCE(t.Is_Draft, FALSE)"""


def _load(cur, today: date) -> list[dict]:
    """The debts with their repayments (`received`, `planned`) and where they stand."""
    cur.execute("SELECT to_regclass('owed_to_me')")
    if cur.fetchone()[0] is None:
        return []
    cur.execute("""SELECT o.Owed_Id AS id, o.Title AS title, o.Payees_Id AS payees_id, p.Payees_Name AS payee, o.Transactions_Id AS transactions_id,
                          t.Accounts_Id AS purchase_account, LEAST(o.First_Due, t.Date, o.Created_At::date) - 31 AS since, o.Currencies_Id AS currencies_id, COALESCE(c.Currencies_ShortName, 'EUR') AS currency, o.Amount::float AS amount,
                          o.Repayments AS repayments, o.Every AS every, o.First_Due AS first_due, o.Note AS note, o.Settled_On AS settled_on,
                          o.Settled_How AS settled_how, o.Settled_Note AS settled_note
                   FROM Owed_To_Me o JOIN Payees p ON p.Payees_Id = o.Payees_Id LEFT JOIN Currencies c ON c.Currencies_Id = o.Currencies_Id
                   LEFT JOIN Transactions t ON t.Transactions_Id = o.Transactions_Id ORDER BY o.First_Due, o.Owed_Id""")
    debts = _dicts(cur)
    if not debts:
        return []
    cur.execute("SELECT Owed_Id, Transactions_Id, Counts FROM Owed_Repayments")
    said = {(o, t): counts for o, t, counts in cur.fetchall()}
    linked = {t: o for (o, t), counts in said.items() if counts}
    for d in debts:
        d["entries"], d["total"] = [], round(d["amount"] * d["repayments"], 2)
    by_id = {d["id"]: d for d in debts}
    cur.execute(_INCOMING + """ AND (t.Transactions_Id = ANY(%s) OR (t.Transfers_Id IS NULL AND t.Payees_Id = ANY(%s) AND t.Date >= %s)) ORDER BY t.Date, t.Transactions_Id""",
                (list(linked), sorted({d["payees_id"] for d in debts}), min(d["since"] for d in debts)))
    rows = _dicts(cur)

    def may(d, r):
        return (d["payees_id"] == r["payees_id"] and d["currencies_id"] in (None, r["currencies_id"]) and r["date"] >= d["since"]
                and said.get((d["id"], r["id"])) is not False and not (d["settled_on"] and r["date"] > d["settled_on"]))

    left = []
    for r in rows:
        d = by_id.get(linked.get(r["id"]))
        if d is None:
            named = [x for x in debts if may(x, r) and len(x["title"]) >= 4 and x["title"].lower() in r["description"].lower()]
            d = max(named, key=lambda x: len(x["title"])) if named else None
        if d is None:
            left.append(r)
        else:
            d["entries"].append(r)
    for r in left:
        numbered = parse(r["description"])
        for d in debts:
            if may(d, r) and (numbered is None or numbered[2] == d["repayments"]) and abs(r["amount"] - d["amount"]) <= 0.01 * d["amount"] and sum(e["amount"] for e in d["entries"]) < d["total"] - _CENT:
                d["entries"].append(r)
                break
    for d in debts:
        _stand(d, today)
    return debts


def _stand(d: dict, today: date) -> None:
    d["entries"].sort(key=lambda e: e["date"])
    received = round(sum(e["amount"] for e in d["entries"] if e["date"] <= today), 2)
    step = EVERY.get(d["every"], EVERY["Monthly"])
    dues = [_step(d["first_due"], step, i) for i in range(d["repayments"])]
    covered = min(int((received + 0.01 * d["amount"]) / d["amount"]), d["repayments"])
    late = sum(1 for x in dues[covered:] if x < today - timedelta(days=GRACE_DAYS))
    d.update(received=received, left=max(round(d["total"] - received, 2), 0.0), covered=covered, late=late, planned=sum(1 for e in d["entries"] if e["date"] > today),
             next_due=dues[covered] if covered < d["repayments"] else None)
    d["status"] = "settled" if d["settled_on"] else "paid" if d["left"] <= max(_CENT, 0.01 * d["amount"]) else "open"


def listing(today: date | None = None) -> list[dict]:
    today = today or date.today()
    with get_db() as conn:
        return _load(conn.cursor(), today)


def tracked_ids(cur, today: date) -> set[int]:
    """The repayments that belong to a debt here: a numbered series of them raises no alert of its own."""
    return {e["id"] for d in _load(cur, today) for e in d["entries"]}


def expected(d: dict, today: date) -> list[dict]:
    """What is still to come of an open debt, by due date ({date, no, amount}): what was received, and what is already entered ahead, comes off the first ones."""
    if d["status"] != "open":
        return []
    credit = d["received"] + sum(e["amount"] for e in d["entries"] if e["date"] > today)
    out, step = [], EVERY.get(d["every"], EVERY["Monthly"])
    for i in range(d["repayments"]):
        left = round(min(d["amount"], (i + 1) * d["amount"] - credit), 2)
        if left > max(_CENT, 0.01 * d["amount"]):
            out.append({"date": _step(d["first_due"], step, i), "no": i + 1, "amount": left})
    return out


def outlook(account_ids: list[int] | None = None, today: date | None = None) -> dict:
    """The open debts for the reports, in EUR at the latest rate: the total, who owes it, and every repayment still to come (`rows`), with those whose date has come already
    (`overdue`: nobody knows when they will arrive). With `account_ids` (an Account Preset), a debt counts when it was paid from one of them or is being repaid into one; one with
    neither, such as money lent in cash, always counts. Nothing for a user limited to some accounts."""
    from api.access import scope_now
    today = today or date.today()
    out = {"total": 0.0, "people": [], "rows": [], "overdue": 0.0, "tracked": []}
    if scope_now() is not None:
        return out
    with get_db() as conn:
        cur = conn.cursor()
        debts = _load(cur, today)
        cur.execute("""SELECT c.Currencies_Id, (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c.Currencies_Id ORDER BY h.Date DESC LIMIT 1)::float
                       FROM Currencies c WHERE c.Currencies_ShortName <> 'EUR'""")
        fx = {cid: rate for cid, rate in cur.fetchall() if rate}
    out["tracked"] = sorted({e["id"] for d in debts for e in d["entries"]})
    people: dict[str, float] = {}
    for d in debts:
        if d["status"] != "open":
            continue
        used = {d["purchase_account"], *(e["accounts_id"] for e in d["entries"])} - {None}
        if account_ids and used and not used & set(account_ids):
            continue
        rate = fx.get(d["currencies_id"], 1.0)
        people[d["payee"]] = people.get(d["payee"], 0.0) + d["left"] * rate
        for x in expected(d, today):
            late = x["date"] <= today
            if late:
                out["overdue"] += x["amount"] * rate
            out["rows"].append({"date": x["date"].isoformat(), "payees_name": d["payee"], "title": d["title"], "amount_eur": round(x["amount"] * rate, 2), "amount": x["amount"],
                                "currency": d["currency"], "no": x["no"], "of": d["repayments"], "overdue": late, "owed_id": d["id"]})
    out["rows"].sort(key=lambda r: r["date"])
    out["people"] = [{"payee": p, "amount": round(v, 2)} for p, v in sorted(people.items(), key=lambda x: -x[1])]
    out["total"], out["overdue"] = round(sum(people.values()), 2), round(out["overdue"], 2)
    return out


def candidates(owed_id: int, today: date | None = None) -> list[dict]:
    """Money that came in and could be a repayment of this debt: for the user to choose from."""
    today = today or date.today()
    with get_db() as conn:
        cur = conn.cursor()
        debts = _load(cur, today)
        d = next((x for x in debts if x["id"] == owed_id), None)
        if d is None:
            raise NotPossible("This debt does not exist any more. Refresh the page.")
        taken = [e["id"] for x in debts for e in x["entries"]]
        cur.execute(_INCOMING + """ AND t.Transactions_Id <> ALL(%s) AND t.Date BETWEEN %s AND %s AND (a.Currencies_Id = %s OR %s IS NULL) AND t.Total_Amount <= %s
                     ORDER BY (t.Payees_Id IS NOT DISTINCT FROM %s) DESC, ABS(t.Total_Amount - %s), t.Date DESC LIMIT 40""",
                    (taken, d["since"] - timedelta(days=31), today, d["currencies_id"], d["currencies_id"], d["left"] * 1.01 + 1, d["payees_id"], d["amount"]))
        return _dicts(cur)


# ── changes ──────────────────────────────────────────────────────────────────────────────────────

def _write(fn):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_tables(cur)
            out = fn(cur)
        conn.commit()
        return out
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def save(data: dict, owed_id: int | None = None) -> list[int]:
    """Enter a debt, or one for each of the `people` who share it ({payees_id, amount of one repayment}), or change the debt `owed_id` (one person)."""
    try:
        title = str(data.get("title") or "").strip()[:200]
        people = [(int(p.get("payees_id") or 0), round(float(p.get("amount") or 0), 2)) for p in data.get("people") or []]
        count, first = int(data.get("repayments") or 1), date.fromisoformat(str(data.get("first_due") or ""))
        tx = int(data["transactions_id"]) if data.get("transactions_id") else None
    except (TypeError, ValueError, AttributeError):
        raise NotPossible("Fill in what it is for, who owes it, the amount and the first date")
    if not title or not people or not all(p for p, _a in people):
        raise NotPossible("Fill in what it is for and who owes it")
    if not all(0 < a < 1e12 for _p, a in people) or not 1 <= count <= 360:
        raise NotPossible("Each amount must be above zero, with 1 to 360 repayments")
    ids = [p for p, _a in people]
    if len(ids) > 50 or len(set(ids)) < len(ids):
        raise NotPossible("The same person is there twice")
    if owed_id is not None and len(ids) != 1:
        raise NotPossible("Change one person at a time")
    every = data.get("every") or "Monthly"
    if every not in EVERY:
        raise NotPossible("Unknown frequency")
    note = str(data.get("note") or "").strip()[:500] or None

    def do(cur):
        cur.execute("SELECT Payees_Id FROM Payees WHERE Payees_Id = ANY(%s)", (ids,))
        if len(cur.fetchall()) < len(ids):
            raise NotPossible("That payee does not exist any more")
        if owed_id is not None:
            cur.execute("""SELECT 1 FROM Owed_To_Me o JOIN Owed_To_Me me ON me.Transactions_Id = o.Transactions_Id AND me.Owed_Id <> o.Owed_Id
                           WHERE me.Owed_Id = %s AND o.Payees_Id = %s""", (owed_id, ids[0]))
            if cur.fetchone():
                raise NotPossible("This person is already there for this purchase")
            cur.execute("UPDATE Owed_To_Me SET Title = %s, Payees_Id = %s, Amount = %s, Repayments = %s, Every = %s, First_Due = %s, Note = %s WHERE Owed_Id = %s",
                        (title, *people[0], count, every, first, note, owed_id))
            if cur.rowcount != 1:
                raise NotPossible("This debt does not exist any more. Refresh the page.")
            return [owed_id]
        if tx is not None:
            cur.execute("SELECT 1 FROM Transactions WHERE Transactions_Id = %s FOR UPDATE", (tx,))        # two clicks must not enter it twice
            if cur.fetchone() is None:
                raise NotPossible("That purchase does not exist any more")
            cur.execute("SELECT p.Payees_Name FROM Owed_To_Me o JOIN Payees p USING (Payees_Id) WHERE o.Transactions_Id = %s AND o.Payees_Id = ANY(%s)", (tx, ids))
            there = [r[0] for r in cur.fetchall()]
            if there:
                raise NotPossible(f"Already there for this purchase: {', '.join(there)}. Change it in Recurring → Owed to me.")
        out = []
        for payee, amount in people:
            # in the currency of the purchase, or of the account a series arrives in; euro otherwise
            cur.execute("""INSERT INTO Owed_To_Me (Title, Payees_Id, Transactions_Id, Currencies_Id, Amount, Repayments, Every, First_Due, Note)
                           VALUES (%s, %s, %s, COALESCE((SELECT a.Currencies_Id FROM Transactions t JOIN Accounts a USING (Accounts_Id) WHERE t.Transactions_Id = %s),
                                                        (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR' LIMIT 1)), %s, %s, %s, %s, %s) RETURNING Owed_Id""",
                        (title, payee, tx, data.get("currency_of") or tx, amount, count, every, first, note))
            out.append(cur.fetchone()[0])
        return out
    return _write(do)


def _one(cur, sql: str, params: tuple) -> None:
    cur.execute(sql, params)
    if cur.rowcount != 1:
        raise NotPossible("This debt does not exist any more. Refresh the page.")


def settle(owed_id: int, reason=None, note=None) -> None:
    reason, note = clean_settlement(reason, note)
    _write(lambda cur: _one(cur, "UPDATE Owed_To_Me SET Settled_On = CURRENT_DATE, Settled_How = %s, Settled_Note = %s WHERE Owed_Id = %s", (reason, note, owed_id)))


def reopen(owed_id: int) -> None:
    _write(lambda cur: _one(cur, "UPDATE Owed_To_Me SET Settled_On = NULL, Settled_How = NULL, Settled_Note = NULL WHERE Owed_Id = %s", (owed_id,)))


def delete(owed_id: int) -> None:
    _write(lambda cur: _one(cur, "DELETE FROM Owed_To_Me WHERE Owed_Id = %s", (owed_id,)))


def set_repayment(owed_id: int, tx_id: int, counts: bool) -> None:
    """This transaction is a repayment of this debt, or is not. It counts for one debt only."""
    def do(cur):
        cur.execute("SELECT 1 FROM Owed_To_Me WHERE Owed_Id = %s", (owed_id,))
        debt = cur.fetchone()
        cur.execute("SELECT 1 FROM Transactions WHERE Transactions_Id = %s AND Total_Amount > 0", (tx_id,))
        if debt is None or cur.fetchone() is None:
            raise NotPossible("This is not there any more. Refresh the page.")
        if counts:
            cur.execute("DELETE FROM Owed_Repayments WHERE Transactions_Id = %s AND Counts", (tx_id,))
        cur.execute("""INSERT INTO Owed_Repayments (Owed_Id, Transactions_Id, Counts) VALUES (%s, %s, %s)
                       ON CONFLICT (Owed_Id, Transactions_Id) DO UPDATE SET Counts = EXCLUDED.Counts""", (owed_id, tx_id, counts))
    _write(do)


# ── the Dashboard's alerts ───────────────────────────────────────────────────────────────────────

def get_alerts(today: date | None = None) -> list[dict]:
    from api.access import scope_now
    if scope_now() is not None:
        return []
    out = []
    for d in listing(today):
        if d["status"] != "open" or not d["late"] or d["planned"]:
            continue
        due, of = d["next_due"], f" {d['covered'] + 1}/{d['repayments']}" if d["repayments"] > 1 else ""
        late = f" {d['late']} are late by now." if d["late"] > 1 else ""
        out.append({"level": "warning", "type": "owed_late", "key": f"owed:{d['id']}:{d['covered']}", "link": "/recurring?tab=owed",
                    "message": f"🤝 **{d['title']}** — repayment{of} from {d['payee']} was due on {due.day} {due:%b %Y}.{late} Still owed: {money(d['left'], d['currency'])}."})
    return out
