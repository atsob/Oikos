"""Instalments and repayments that should have arrived and did not, and Pending entries whose date has passed.

A series is recognised by the numbering in the description — "Phone - 03/12", "Glasses (7/10)" — with the same payee, text, total and sign,
whatever the account (a repayment can arrive in another one). Nothing is stored about it: it is read from the transactions each time.

  stopped   its next number was due more than GRACE_DAYS ago and is not in Oikos
  skipped   a number is missing between two others, and so is the time it would have taken
  pending   a Pending entry (not cleared) dated more than GRACE_DAYS ago, in an account where later entries were cleared

Numbers are typed by hand, so they are not trusted alone: a series is finished when it has as many entries as its total or has reached its last
number, repeated numbers count as the ones that should have been there, and a payment of the same payee and amount near the expected date is
taken for the missing one, even without a number. Text that only looks like a numbering ("Dinner 03/12") is left out by how it advances.

Each finding can be closed, as finished early or to be ignored (Instalment_Closed); closing one can be undone. `add_pending` enters what is left
as Pending entries, never dated before tomorrow, so that today's balance does not change.
"""
from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from datetime import date, timedelta
from statistics import median

from dateutil.relativedelta import relativedelta

from database.connection import get_connection, get_db

GRACE_DAYS = 10
LOOK_BACK_DAYS = 365          # what was due longer ago is not raised
_HISTORY_YEARS = 6            # how far back a series may have begun
MAX_ALERTS = 5                # one alert each up to here, then a single one for the rest
_NUMBER = re.compile(r"^(?P<base>.*?)(?P<open>\(?)\s*(?P<n>\d{1,2})(?P<sep>\s*/\s*)(?P<m>\d{1,2})\s*(?P<close>\)?)\s*$", re.S)
_MONTHS = ((26, 35, 1), (56, 66, 2), (84, 97, 3), (175, 190, 6), (355, 375, 12))
KINDS = ("stopped", "skipped", "pending")
STATUSES = ("finished", "ignored")


class NotPossible(ValueError):
    """The user's choice cannot be carried out; the message says why."""


# ── recognising the series ───────────────────────────────────────────────────────────────────────

def parse(description: str | None) -> tuple[str, int, int] | None:
    """('Phone', 3, 12) for "Phone - 03/12"; None when the text does not end in a numbering."""
    m = _NUMBER.match(description or "")
    if not m or (m.start("n") and description[m.start("n") - 1] in "0123456789/."):      # the end of a full date (03/04/26) or of a longer number
        return None
    n, total = int(m["n"]), int(m["m"])
    if not (2 <= total <= 72 and 1 <= n <= total):
        return None
    base = " ".join(m["base"].split()).rstrip(" -–(,:")
    return base, n, total


def renumber(description: str, n: int) -> str:
    """The same description with another number, written the way it was (03/12 → 04/12)."""
    m = _NUMBER.match(description)
    width = 2 if len(m["n"]) == 2 or len(m["m"]) == 2 and m["n"].startswith("0") else 1
    return description[:m.start("n")] + str(n).zfill(width) + description[m.end("n"):]


def _interval(dates: list[date]) -> tuple[str, int] | None:
    days = sorted(set(dates))
    gaps = [(b - a).days for a, b in zip(days, days[1:])]
    if not gaps:
        return None
    g = median(gaps)
    if g < 6:
        return None
    for low, high, months in _MONTHS:
        if low <= g <= high:
            return "months", months
    return "days", round(g)


def _step(start: date, every: tuple[str, int], times: int) -> date:
    unit, n = every
    return start + (relativedelta(months=n * times) if unit == "months" else timedelta(days=n * times))


def _days(every: tuple[str, int]) -> float:
    return every[1] * 30.4 if every[0] == "months" else every[1]


def _runs(rows: list[dict]) -> list[list[dict]]:
    """The rows of one text, by date, split where a new round begins (next year's ticket, numbered from 1 again)."""
    out: list[list[dict]] = []
    for r in rows:
        cur = out[-1] if out else None
        if cur is None or len(cur) >= r["m"] or (r["n"] == 1 and cur[-1]["n"] >= 2):
            out.append([r])
        else:
            cur.append(r)
    return out


def _look(run: list[dict], others: list[dict], today: date, back: int = LOOK_BACK_DAYS) -> list[dict]:
    """What is missing from one series."""
    first, last, total = run[0], run[-1], run[0]["m"]
    every = _interval([r["date"] for r in run])
    if len(run) < 2 or every is None or len({r["n"] for r in run}) < 2:
        return []
    if abs(last["n"] - first["n"]) > 1.5 * len(run) + 1:              # dates, not a numbering: they jump
        return []
    reached = max(max(r["n"] for r in run), min(total, first["n"] + len(run) - 1))
    finished = reached >= total or len(run) >= total
    out = []
    if not finished:
        at, amount = last["date"], abs(last["amount"])
        while reached < total:                                        # the next ones may be there without a number
            due = _step(at, every, 1)
            near = [o for o in others if abs((o["date"] - due).days) <= min(12, _days(every) / 2.5) and abs(abs(o["amount"]) - amount) <= 0.01 * amount]
            if not near:
                break
            at, reached = near[0]["date"], reached + 1
        due = _step(at, every, 1)
        if reached < total and today - timedelta(days=back) <= due < today - timedelta(days=GRACE_DAYS):
            late = 1
            while reached + late < total and _step(at, every, late + 1) <= today:
                late += 1
            out.append({"kind": "stopped", "number": reached + 1, "due": due, "left": total - reached, "late": late, "from": at})
    numbers = [r["n"] for r in run]
    if all(b > a for a, b in zip(numbers, numbers[1:])):              # typed with care: a jump means something
        for a, b in zip(run, run[1:]):
            jump = b["n"] - a["n"]
            due = _step(a["date"], every, 1)
            if jump > 1 and (b["date"] - a["date"]).days >= (jump - 0.4) * _days(every) \
                    and today - timedelta(days=back) <= due < today - timedelta(days=GRACE_DAYS) \
                    and not [o for o in others if a["date"] < o["date"] < b["date"] and abs(abs(o["amount"]) - abs(a["amount"])) <= 0.01 * abs(a["amount"])]:
                out.append({"kind": "skipped", "number": a["n"] + 1, "due": due, "left": jump - 1, "late": jump - 1, "from": a["date"]})
                break
    return [{**f, "id": first["id"], "total": total, "every": every, "first": first["date"], "last": last, "entries": len(run)} for f in out]


_ROWS = """
    SELECT t.Transactions_Id, t.Accounts_Id, t.Date, t.Payees_Id, t.Description, t.Total_Amount, t.Transfers_Id,
           a.Accounts_Name, c.Currencies_ShortName, p.Payees_Name, COALESCE(a.Is_Active, TRUE)
    FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
    LEFT JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
    LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
"""
_KEYS = ("id", "accounts_id", "date", "payees_id", "description", "amount", "transfers_id", "account", "currency", "payee", "active")


def _read(cur, where: str, params: tuple) -> list[dict]:
    cur.execute(_ROWS + where, params)
    rows = [dict(zip(_KEYS, r)) for r in cur.fetchall()]
    for r in rows:
        r["amount"] = float(r["amount"] or 0)
    return rows


def _series(cur, today: date, closed: set[int]) -> list[dict]:
    # a transfer is read on the side the money leaves; drafts count as there, since they wait for the user already
    rows = _read(cur, """WHERE t.Date >= %s AND t.Description ~ '[0-9]\\s*/\\s*[0-9]{1,2}\\s*\\)?\\s*$' AND t.Total_Amount <> 0
                          AND NOT (t.Transfers_Id IS NOT NULL AND t.Total_Amount > 0)
                         ORDER BY t.Date, t.Transactions_Id""", (today - relativedelta(years=_HISTORY_YEARS),))
    groups: dict[tuple, list[dict]] = defaultdict(list)
    numbered = set()
    for r in rows:
        got = parse(r["description"])
        if got is None or (got[1], got[2]) == (r["date"].day, r["date"].month):        # "Lunch 03/12" on 3 December
            continue
        base, r["n"], r["m"] = got
        r["base"] = base
        numbered.add(r["id"])
        groups[(r["payees_id"], base.lower(), r["m"], r["amount"] > 0)].append(r)
    runs = [run for g in groups.values() for run in _runs(g)]
    since = today - timedelta(days=LOOK_BACK_DAYS + 400)
    back = lambda run: 366 * (_HISTORY_YEARS + 1) if run[0]["id"] in closed else LOOK_BACK_DAYS          # noqa: E731  what the user closed stays listed
    runs = [run for run in runs if run[-1]["date"] >= since or run[0]["id"] in closed]
    # what the same payees were paid without a number, only for the series that would raise something
    suspects = [run for run in runs if _look(run, [], today, back(run))]
    payees = sorted({run[0]["payees_id"] for run in suspects if run[0]["payees_id"] is not None})
    plain: dict[tuple, list[dict]] = defaultdict(list)
    if payees:
        for o in _read(cur, "WHERE t.Payees_Id = ANY(%s) AND t.Date >= %s AND NOT (t.Transfers_Id IS NOT NULL AND t.Total_Amount > 0) ORDER BY t.Date", (payees, since)):
            if o["id"] not in numbered:
                plain[(o["payees_id"], o["amount"] > 0)].append(o)
    return [f for run in suspects for f in _look(run, plain[(run[0]["payees_id"], run[0]["amount"] > 0)], today, back(run))]


def _overdue_pending(cur, today: date) -> list[dict]:
    rows = _read(cur, """WHERE t.Date BETWEEN %s AND %s AND t.Total_Amount <> 0 AND COALESCE(a.Is_Active, TRUE)
                          AND NOT COALESCE(t.Cleared, FALSE) AND NOT COALESCE(t.Reconciled, FALSE) AND NOT COALESCE(t.Is_Draft, FALSE)
                          AND EXISTS (SELECT 1 FROM Transactions o WHERE o.Accounts_Id = t.Accounts_Id AND o.Cleared AND o.Date > t.Date AND o.Date <= %s)
                         ORDER BY t.Date DESC""", (today - timedelta(days=LOOK_BACK_DAYS), today - timedelta(days=GRACE_DAYS + 1), today))
    return [{"kind": "pending", "id": r["id"], "due": r["date"], "last": r, "number": None, "total": None, "left": 1, "late": 1, "every": None, "entries": 1, "first": r["date"], "from": r["date"]}
            for r in rows]


# ── the whole plan, for the price of what was bought ─────────────────────────────────────────────

def plan(tx_id: int) -> dict | None:
    """The instalments `tx_id` is one of, paid and still to come, and what they add up to; None when it is not one.

    Those not in Oikos (`missing`) are counted at the usual amount, so that one entry "01/24" already gives the price."""
    with get_db() as conn, conn.cursor() as cur:
        one = _read(cur, "WHERE t.Transactions_Id = %s", (tx_id,))
        got = parse(one[0]["description"]) if one else None
        if got is None or not one[0]["amount"]:
            return None
        one, (base, _n, total) = one[0], got
        if one["payees_id"] is None and not base:
            return None
        rows = []
        for r in _read(cur, """WHERE t.Payees_Id IS NOT DISTINCT FROM %s AND a.Currencies_Id IS NOT DISTINCT FROM (SELECT x.Currencies_Id FROM Accounts x WHERE x.Accounts_Id = %s)
                                AND t.Total_Amount * %s > 0 ORDER BY t.Date, t.Transactions_Id""",
                       (one["payees_id"], one["accounts_id"], 1 if one["amount"] > 0 else -1)):
            p = parse(r["description"])
            if p and p[0].lower() == base.lower() and p[2] == total:
                r["n"], r["m"] = p[1], p[2]
                rows.append(r)
    run = next(x for x in _runs(rows) if any(r["id"] == tx_id for r in x))
    first, last = run[0], run[-1]
    if len(run) == 1:                                                 # "Dinner 03/12" booked on the 5th: a date
        near = [date(y, total, first["n"]) for y in (first["date"].year - 1, first["date"].year) if total <= 12 and first["n"] <= 28]
        if first["n"] != 1 or any(0 <= (first["date"] - d).days <= 15 for d in near):
            return None
    elif len({r["n"] for r in run}) < 2 or abs(last["n"] - first["n"]) > 1.5 * len(run) + 1:
        return None
    amounts = [round(abs(r["amount"]), 2) for r in run]
    usual, missing = round(median(amounts), 2), max(0, total - len(run))
    return {"count": max(total, len(run)), "missing": missing, "each": usual, "equal": len(set(amounts)) == 1, "total": round(sum(amounts) + missing * usual, 2),
            "currency": one["currency"] or "EUR", "first_date": first["date"].isoformat() if first["n"] == 1 else None, "name": base}


# ── what the user closed ─────────────────────────────────────────────────────────────────────────

def _ensure_table(cur) -> None:
    cur.execute("""CREATE TABLE IF NOT EXISTS Instalment_Closed (
                       Transactions_Id INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
                       Kind            VARCHAR(10) NOT NULL,
                       Status          VARCHAR(10) NOT NULL,
                       Closed_At       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                       Reason          VARCHAR(20),
                       Note            VARCHAR(500),
                       PRIMARY KEY (Transactions_Id, Kind))""")
    cur.execute("SELECT count(*) FROM information_schema.columns WHERE table_name = 'instalment_closed' AND column_name IN ('reason', 'note')")
    if cur.fetchone()[0] < 2:                                         # made by the first version, without them
        cur.execute("ALTER TABLE Instalment_Closed ADD COLUMN IF NOT EXISTS Reason VARCHAR(20), ADD COLUMN IF NOT EXISTS Note VARCHAR(500)")


def _closed(cur) -> dict[tuple[int, str], dict]:
    cur.execute("SELECT to_regclass('instalment_closed')")
    if cur.fetchone()[0] is None:
        return {}
    cur.execute("SELECT Transactions_Id, Kind, to_jsonb(c) FROM Instalment_Closed c")
    return {(i, k): row for i, k, row in cur.fetchall()}


def _next_date(f: dict, today: date) -> date:
    """The first date of the series' own rhythm after today."""
    k = 1
    while _step(f["from"], f["every"], k) <= today:
        k += 1
    return _step(f["from"], f["every"], k)


def _can_add(f: dict, today: date) -> dict:
    """Whether "Add as Pending" is offered, and the date it proposes."""
    can = f["kind"] == "stopped" and f["last"]["transfers_id"] is None and f["last"]["active"]
    return {"can_add": can, "next_date": _next_date(f, today).isoformat() if can else None}


def _find(cur, today: date) -> list[dict]:
    closed = _closed(cur)
    found = _series(cur, today, {i for i, _k in closed}) + _overdue_pending(cur, today)
    from database.owed import tracked_ids
    owed = tracked_ids(cur, today) if any(f["last"]["amount"] > 0 and f["kind"] != "pending" for f in found) else set()
    found = [f for f in found if f["kind"] == "pending" or f["last"]["id"] not in owed]          # Owed to me keeps an eye on it
    for f in found:
        row = closed.get((f["id"], f["kind"])) or {}
        f["closed"], f["reason"], f["note"] = row.get("status"), row.get("reason"), row.get("note")
        f["remaining"] = round(abs(f["last"]["amount"]) * f["left"], 2)
    return sorted(found, key=lambda f: f["due"], reverse=True)


def listing(today: date | None = None) -> list[dict]:
    """Everything found, the closed ones too (`closed`), for Recurring → Missing."""
    today = today or date.today()
    with get_db() as conn:
        found = _find(conn.cursor(), today)
    out = []
    for f in found:
        last = f["last"]
        out.append({
            "id": f["id"], "kind": f["kind"], "closed": f["closed"], "reason": f["reason"], "note": f["note"], "remaining": f["remaining"],
            "first_date": f["first"].isoformat(), "payees_id": last["payees_id"], "every": f["every"], "name": _name(f), "payee": last["payee"], "account": last["account"], "accounts_id": last["accounts_id"],
            "last_id": last["id"], "last_date": last["date"].isoformat(), "due": f["due"].isoformat(), "number": f["number"], "total": f["total"],
            "left": f["left"], "late": f["late"], "amount": last["amount"], "currency": last["currency"] or "EUR", "incoming": last["amount"] > 0, **_can_add(f, today),
        })
    return out


def _name(f: dict) -> str:
    last = f["last"]
    if f["kind"] == "pending":
        return (last["description"] or "").strip() or last["payee"] or "Transaction"
    # a description of dates only ("05/11/2026 - 04/12") says nothing without the payee
    base = last["base"]
    return base if re.search(r"[^\W\d_]{3}", base) else " ".join(x for x in (last["payee"], base) if x) or "Instalments"


# ── the choices ──────────────────────────────────────────────────────────────────────────────────

def _one(cur, tx_id: int, kind: str, today: date) -> dict:
    for f in _find(cur, today):
        if f["id"] == tx_id and f["kind"] == kind:
            return f
    raise NotPossible("This is not missing any more. Refresh the page.")


def close(tx_id: int, kind: str, status: str, reason: str | None = None, note: str | None = None) -> None:
    """`reason` and `note`: how what was left got settled, when the user says so."""
    from database.owed import clean_settlement
    reason, note = clean_settlement(reason, note)
    if kind not in KINDS or status not in STATUSES:
        raise NotPossible("Unknown choice")
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_table(cur)
            cur.execute("""INSERT INTO Instalment_Closed (Transactions_Id, Kind, Status, Reason, Note) VALUES (%s, %s, %s, %s, %s)
                           ON CONFLICT (Transactions_Id, Kind) DO UPDATE SET Status = EXCLUDED.Status, Reason = EXCLUDED.Reason, Note = EXCLUDED.Note, Closed_At = NOW()""",
                        (tx_id, kind, status, reason, note))
        conn.commit()
    finally:
        conn.close()


def reopen(tx_id: int, kind: str) -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_table(cur)
            cur.execute("DELETE FROM Instalment_Closed WHERE Transactions_Id = %s AND Kind = %s", (tx_id, kind))
        conn.commit()
    finally:
        conn.close()


def arrived(tx_id: int) -> None:
    """The Pending entry did go through: mark it cleared."""
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("UPDATE Transactions SET Cleared = TRUE WHERE Transactions_Id = %s AND NOT COALESCE(Is_Draft, FALSE)", (tx_id,))
            if cur.rowcount != 1:
                raise NotPossible("This transaction does not exist any more. Refresh the page.")
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def add_pending(tx_id: int, first: date | None = None, today: date | None = None) -> dict:
    """Enter what is left of a stopped series as Pending entries, copies of its last one, from `first` on (the next date of its rhythm when not given)."""
    from api.access import scope_now
    from database import crud
    today = today or date.today()
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("LOCK TABLE Transactions IN SHARE ROW EXCLUSIVE MODE")       # two clicks must not enter it twice
            f = _one(cur, tx_id, "stopped", today)
            last = f["last"]
            mine = scope_now()
            if mine is not None and last["accounts_id"] not in mine:
                raise PermissionError("That account is not one of yours")
            if last["transfers_id"] is not None:
                raise NotPossible("This series is a transfer between two accounts. Enter what is left in the Cash Register.")
            if not last["active"]:
                raise NotPossible(f"{last['account']} is not active any more. Enter what is left in the Cash Register.")
            first = first or _next_date(f, today)
            if first <= today:
                raise NotPossible("Choose a date after today, so that today's balance does not change.")
            ids = []
            for i in range(f["left"]):
                cur.execute("""INSERT INTO Transactions (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared, Reconciled, Is_Draft, Labels_Ids)
                               SELECT Accounts_Id, %s, Payees_Id, %s, Total_Amount, FALSE, FALSE, FALSE, Labels_Ids FROM Transactions WHERE Transactions_Id = %s
                               RETURNING Transactions_Id""", (_step(first, f["every"], i), renumber(last["description"], f["number"] + i), last["id"]))
                new = cur.fetchone()[0]
                cur.execute("""INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids)
                               SELECT %s, Categories_Id, Amount, NULL, Labels_Ids FROM Splits WHERE Transactions_Id = %s ORDER BY Splits_Id""", (new, last["id"]))
                ids.append(new)
            crud.refresh_account_balance(cur, last["accounts_id"])
        conn.commit()
        return {"added": len(ids), "ids": ids, "first": first.isoformat(), "account": last["account"]}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ── the Dashboard's alerts ───────────────────────────────────────────────────────────────────────

def money(amount: float, currency: str | None) -> str:
    return {"EUR": "€", "USD": "$", "GBP": "£"}.get(currency or "EUR", f"{currency} ") + f"{abs(amount):,.2f}"


def _money(f: dict) -> str:
    return money(f["last"]["amount"], f["last"]["currency"])


def _message(f: dict) -> str:
    due, incoming = f"{f['due'].day} {f['due']:%b %Y}", f["last"]["amount"] > 0
    if f["kind"] == "pending":
        return f"⏳ **{_name(f)}** — {_money(f)} is still Pending in {f['last']['account']}: it was due on {due}."
    what = "Repayment" if incoming else "Instalment"
    number = f"{f['number']:02d}/{f['total']:02d}"
    if f["kind"] == "skipped":
        many = f" and {f['left'] - 1} more" if f["left"] > 1 else ""
        return f"🧩 **{_name(f)}** — {what.lower()} {number}{many} is missing between two others: it was due around {due} ({_money(f)})."
    tail = f" {f['late']} are late by now; {f['left']} are left, {money(f['remaining'], f['last']['currency'])} in all." if f["late"] > 1 else f" {f['left']} are left, {money(f['remaining'], f['last']['currency'])} in all." if f["left"] > 1 else " It is the last one."
    return f"🧩 **{_name(f)}** — {what.lower()} {number} was due around {due} and is not in Oikos ({_money(f)}).{tail}"


def get_alerts(today: date | None = None) -> list[dict]:
    today = today or date.today()
    with get_db() as conn:
        found = [f for f in _find(conn.cursor(), today) if not f["closed"]]
    out = [{"level": "warning", "type": "pending_overdue" if f["kind"] == "pending" else "instalment_missing", "accounts_id": f["last"]["accounts_id"],
            "key": f"instalment:{f['id']}:{f['kind']}:{f['number'] or 0}", "message": _message(f), "link": "/recurring?tab=missing",
            "missing": {"id": f["id"], "kind": f["kind"], "left": f["left"], "remaining": f["remaining"], "currency": f["last"]["currency"] or "EUR",
                        "incoming": f["last"]["amount"] > 0, **_can_add(f, today)}} for f in found]
    if len(out) <= MAX_ALERTS:
        return out
    rest = out[MAX_ALERTS:]
    mark = hashlib.md5("|".join(sorted(a["key"] for a in rest)).encode()).hexdigest()[:12]
    return out[:MAX_ALERTS] + [{"level": "warning", "type": "instalment_missing", "accounts_id": rest[0]["accounts_id"], "key": f"instalment:more:{mark}",
                                "message": f"🧩 **{len(rest)} more** instalments, repayments or Pending entries look late.", "link": "/recurring?tab=missing"}]
