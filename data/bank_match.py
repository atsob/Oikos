"""Matching a bank statement (a file, or the rows a bank sends) against an account's transactions in Oikos.

Used by Import & Reconcile (POST /bank/match-statement) and by the background import checks (data/import_checks.py), so
both see the same thing. `match` is the matching itself, without a database; `match_statement` loads what it needs.

Each statement row gets a status and the action proposed for it:

  matched       same day and amount                          Reconcile
  possible_dup  same amount a few days apart, or same name
                and nearly the same amount                   Skip
  cent_diff     a few cents off                              Update
  wrong_date    the same amount, further away                Update
  split         several transactions add up to it            Reconcile
  new           nothing like it                              Import

and the account's own transactions that no row took are listed too (source "oikos"): oikos_dup (Delete), oikos_pending,
oikos_only and oikos_later (Keep).
"""
from __future__ import annotations

import math
import re
from datetime import date, timedelta

# A transaction typed with the wrong date is looked for up to this many days away.
WRONG_DATE_DAYS = 45
DEFAULT_DAY_WINDOW, DEFAULT_TOL_PCT = 5, 5

_INSTALMENT = re.compile(r"(?<![0-9/])([0-9]{1,3})/([0-9]{1,3})(?![0-9/])")


def instalment_of(text) -> tuple[int, int] | None:
    """The last "n/m" instalment number in a description (n ≤ m, m ≥ 2), or None. A date (08/04/2023) is not one."""
    found = None
    for a, b in _INSTALMENT.findall(str(text or "")):
        n, of = int(a), int(b)
        if n >= 1 and of >= 2 and n <= of:
            found = (n, of)
    return found


def other_instalment(a, b) -> bool:
    """Both carry an instalment number of the same plan size but a different instalment: another month's, not the same one."""
    x, y = instalment_of(a), instalment_of(b)
    return bool(x and y and x[1] == y[1] and x[0] != y[0])


def _words(text) -> set[str]:
    """Words of 4+ letters (not plain numbers) in a description or payee, for the "same name, other amount" match."""
    return {w for w in re.split(r"[\W_]+", str(text or "").upper()) if len(w) >= 4 and not re.fullmatch(r"[0-9]+", w)}


def cents(v) -> int:
    return math.floor(float(v or 0) * 100 + 0.5)


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


def _day(s) -> date:
    return date.fromisoformat(str(s)[:10])


def days_apart(a, b) -> int:
    return abs((_day(a) - _day(b)).days)


def apply_rules(description: str, rules: list[dict]) -> dict:
    """The payee and category the first matching payee rule gives (rules in their priority order)."""
    up = description.upper()
    for rule in rules:
        pat, kind = str(rule.get("pattern") or ""), str(rule.get("match_type") or "contains").lower()
        if kind == "contains":
            hit = pat.upper() in up
        elif kind == "starts_with":
            hit = up.startswith(pat.upper())
        elif kind == "exact":
            hit = up == pat.upper()
        elif kind == "regex":
            try:
                hit = bool(re.search(pat, description, re.IGNORECASE))
            except re.error:
                hit = False
        else:
            hit = False
        if hit:
            cat = rule.get("categories_id")
            return {"payee_name": rule.get("payee_name") or "", "category_id": int(cat) if cat is not None else None}
    return {"payee_name": "", "category_id": None}


def match(rows: list[dict], app: list[dict], later: list[dict] | None = None, payees: list[str] | None = None,
          rules: list[dict] | None = None, day_window: float = DEFAULT_DAY_WINDOW, tol_pct: float = DEFAULT_TOL_PCT) -> dict:
    """rows: the statement's {date, description, amount, payee…}; app: the account's transactions around its dates, oldest first
    {id, date, payee, description, amount, reconciled, is_draft}; later: those after the statement's last day.
    -> {rows: the combined list, payee_assign: {row index: {payee_name, category_id}}}"""
    if not rows:
        return {"rows": [], "payee_assign": {}}
    window, tol = max(0.0, float(day_window)), max(0.0, float(tol_pct)) / 100
    known_payees: dict[str, str] = {}
    for p in payees or []:
        known_payees.setdefault(str(p).strip().upper(), p)
    dates = sorted(str(r["date"])[:10] for r in rows)
    first, last = dates[0], dates[-1]
    used: set = set()

    def shares_word(r, a):
        mine = _words(r.get("description"))
        return bool(mine & (_words(a.get("payee")) | _words(a.get("description"))))

    def live(a):
        # A recurring draft can be a statement row's match (applying confirms it); it is left out of split sums and of the
        # Oikos-only rows, where a draft not yet paid is no surprise.
        return not a.get("is_draft")

    # One transaction matches one statement row only: two rows of the same amount on the same day must not both take the
    # same one. Exact matches are paired first, to the cent and then within the tolerance; the rest take the nearest unused.
    exact_of: list[dict | None] = []
    for r in rows:
        a = next((a for a in app if a["id"] not in used and a["date"] == r["date"] and cents(a["amount"]) == cents(r["amount"])), None)
        if a:
            used.add(a["id"])
        exact_of.append(a)
    for i, r in enumerate(rows):
        if exact_of[i]:
            continue
        a = next((a for a in app if a["id"] not in used and a["date"] == r["date"]
                  and abs(float(a["amount"]) - float(r["amount"])) < 0.02), None)
        if a:
            used.add(a["id"])
            exact_of[i] = a

    def nearest(r, ok):
        hits = [a for a in app if a["id"] not in used and ok(a)]
        if not hits:
            return None
        a = min(hits, key=lambda x: days_apart(x["date"], r["date"]))
        used.add(a["id"])
        return a

    def take(row, a, status, action):
        row.update(status=status, action=action, match_tx_id=a["id"] if a else None,
                   already_reconciled=bool(a.get("reconciled")) if a else False,
                   match_date=str(a["date"]) if a else None, match_amount=float(a["amount"]) if a else None,
                   match_payee=str(a.get("payee") or "") if a else None, match_draft=bool(a.get("is_draft")) if a else False)

    assign: dict[int, dict] = {}
    matched: list[dict] = []
    for i, r in enumerate(rows):
        amount = float(r["amount"])
        m, exact = exact_of[i], exact_of[i] is not None
        if not m:
            m = nearest(r, lambda a: abs(float(a["amount"]) - amount) < 0.02 and days_apart(a["date"], r["date"]) <= window)
        if not m and tol > 0:
            # Same name within a few days but another amount (a card charge settled at a different rate)
            m = nearest(r, lambda a: _sign(float(a["amount"])) == _sign(amount)
                        and abs(float(a["amount"]) - amount) <= tol * abs(amount) + 0.005
                        and days_apart(a["date"], r["date"]) <= window and shares_word(r, a))
        row = {**r, "_idx": i}
        take(row, m, "matched" if exact else "possible_dup" if m else "new", "Reconcile" if exact else "Skip" if m else "Import")
        if not m:
            by_rule = apply_rules(str(r.get("description") or ""), rules or [])
            party = str(r.get("payee") or "").strip().upper()
            known = known_payees.get(party) if party and not by_rule["payee_name"] else None
            assign[i] = {"payee_name": known, "category_id": None} if known else by_rule
        matched.append(row)

    # A few cents off (a rounding, an instalment's last cent): Update gives Oikos the bank's amount. That includes a row
    # matched within the 2-cent tolerance above, so a cent does not go through unnoticed.
    for row in matched:
        if row["status"] in ("matched", "possible_dup") and cents(row["match_amount"]) != cents(row["amount"]):
            row.update(status="cent_diff", action="Update")
    for row in matched:
        if row["status"] != "new":
            continue
        amount = float(row["amount"])
        a = nearest(row, lambda a: _sign(float(a["amount"])) == _sign(amount)
                    and abs(float(a["amount"]) - amount) <= 0.05 and days_apart(a["date"], row["date"]) <= window)
        if a:
            take(row, a, "cent_diff", "Update")
    # The same amount further away, typed with another date: only when it is the one such transaction, not for small change
    # (a €1 fee recurs every month), and a round amount needs a shared word too. Never another month's instalment: so not one
    # already reconciled (a statement confirmed its date), nor one whose instalment number differs from the row's.
    for row in matched:
        if row["status"] != "new" or abs(float(row["amount"])) < 1:
            continue
        cands = [a for a in app if a["id"] not in used and cents(a["amount"]) == cents(row["amount"])
                 and str(a["date"]) <= last and days_apart(a["date"], row["date"]) <= WRONG_DATE_DAYS
                 and not a.get("reconciled") and not other_instalment(row.get("description"), a.get("description"))
                 and (cents(a["amount"]) % 100 != 0 or shares_word(row, a))]
        if len(cands) == 1:
            used.add(cands[0]["id"])
            take(row, cands[0], "wrong_date", "Update")

    # A receipt split into items in Oikos: a few of its transactions, within the day window, that add up to the statement row
    # exactly (or to all the rows of a day, two card payments at the same shop).
    def pick_sum(target: int, cands: list[dict]) -> list[dict] | None:
        pool, pick = cands[:10], []

        def go(i: int, total: int) -> bool:
            if len(pick) >= 2 and total == target:
                return True
            if len(pick) >= 5:
                return False
            for j in range(i, len(pool)):
                c = cents(pool[j]["amount"])
                if abs(total + c) > abs(target):
                    continue
                pick.append(pool[j])
                if go(j + 1, total + c):
                    return True
                pick.pop()
            return False
        return list(pick) if go(0, 0) else None

    def split_cands(day: str, sign: int) -> list[dict]:
        return sorted((a for a in app if a["id"] not in used and live(a) and _sign(float(a["amount"])) == sign
                       and days_apart(a["date"], day) <= window), key=lambda a: days_apart(a["date"], day))

    def mark_split(group: list[dict], parts: list[dict]) -> None:
        used.update(a["id"] for a in parts)
        info = {"split_parts": [{"label": str(a["payee"] if a.get("payee") is not None else a.get("description") or ""),
                                 "amount": float(a["amount"])} for a in parts],
                "split_amounts": [float(g["amount"]) for g in group]}
        done = all(a.get("reconciled") for a in parts)
        for k, row in enumerate(group):
            row.update(status="split", action="Reconcile", match_tx_id=parts[0]["id"] if k == 0 else None,
                       match_tx_ids=[a["id"] for a in parts] if k == 0 else [], already_reconciled=done, split_member=k > 0,
                       split_of=[g["_idx"] for g in group] if len(group) > 1 else None, **info)

    # Oldest first, so each receipt takes the items nearest its own day rather than a later receipt's.
    for row in sorted(matched, key=lambda r: str(r["date"])):
        if row["status"] == "new":
            amount = float(row["amount"])
            parts = pick_sum(cents(amount), [a for a in split_cands(row["date"], _sign(amount)) if abs(float(a["amount"])) < abs(amount)])
            if parts:
                mark_split([row], parts)
    by_day: dict[tuple, list[dict]] = {}
    for row in matched:
        if row["status"] == "new":
            by_day.setdefault((row["date"], _sign(float(row["amount"]))), []).append(row)
    for group in by_day.values():
        if len(group) >= 2:
            total = sum(cents(r["amount"]) for r in group)
            parts = pick_sum(total, split_cands(group[0]["date"], _sign(total)))
            if parts:
                mark_split(group, parts)

    # The account's transactions inside the statement's dates that no row took: a duplicate of one that did (Delete is
    # proposed), one the bank has not posted yet (near the statement's end), or one to look into.
    own: list[dict] = []

    def add_own(a, status, action, twin):
        own.append({"source": "oikos", "_idx": len(rows) + len(own), "date": str(a["date"]),
                    "description": str(a.get("description") or a.get("payee") or ""), "payee": str(a.get("payee") or ""),
                    "amount": float(a["amount"]), "status": status, "action": action, "match_tx_id": a["id"],
                    "already_reconciled": bool(a.get("reconciled")), "twin_idx": twin})

    for a in app:
        if a["id"] in used or not live(a) or not first <= str(a["date"]) <= last:
            continue
        twin = next((r for r in matched if r["match_tx_id"] is not None and r["status"] in ("matched", "possible_dup")
                     and cents(r["match_amount"]) == cents(a["amount"]) and days_apart(r["match_date"], a["date"]) <= 1
                     and str(r["match_payee"] or "").strip().upper() == str(a.get("payee") or "").strip().upper()), None)
        if twin:
            add_own(a, "oikos_dup", "Delete", twin["_idx"])
        else:
            add_own(a, "oikos_pending" if days_apart(a["date"], last) <= 3 else "oikos_only", "Keep", None)
    for a in later or []:
        if a["id"] not in used and live(a):
            add_own(a, "oikos_later", "Keep", None)

    # One list: each Oikos-only row next to its twin, the rest at their date, in the statement's own order; the payments of
    # one day that make up one split receipt sit together, under the first of them.
    descending = str(rows[0]["date"]) > str(rows[-1]["date"])
    out = [r for r in matched if not r.get("split_member")]

    def index(test) -> int:
        return next((i for i, r in enumerate(out) if test(r)), -1)

    for r in matched:
        if r.get("split_member"):
            head = r["split_of"][0]
            at = index(lambda x: x["_idx"] == head) + 1
            while at < len(out) and out[at].get("split_member") and out[at]["split_of"][0] == head:
                at += 1
            out.insert(at, r)
    for o in own:
        if o["twin_idx"] is not None:
            at = index(lambda r: r["_idx"] == o["twin_idx"]) + 1
        else:
            at = index(lambda r: str(r["date"]) < o["date"] if descending else str(r["date"]) > o["date"])
            at = len(out) if at < 0 else at
        out.insert(at, o)
    return {"rows": out, "payee_assign": assign}


# ── With the database ───────────────────────────────────────────────────────

def app_transactions(cur, account_id: int, date_from: str, date_to: str) -> list[dict]:
    cur.execute("""SELECT t.Transactions_Id, t.Date::text, COALESCE(p.Payees_Name, t.Description), t.Description,
                          t.Total_Amount, t.Reconciled, COALESCE(t.Is_Draft, FALSE)
                   FROM Transactions t LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                   WHERE t.Accounts_Id = %s AND t.Date BETWEEN %s AND %s
                   ORDER BY t.Date, t.Transactions_Id""", (account_id, date_from, date_to))
    return [{"id": r[0], "date": r[1], "payee": r[2], "description": r[3], "amount": float(r[4] or 0),
             "reconciled": bool(r[5]), "is_draft": bool(r[6])} for r in cur.fetchall()]


def payees_and_rules() -> dict:
    """{payees, rules} for `match`: the payee names, and the payee rules in their priority order. Call it before opening the
    connection given to match_statement: get_payee_rules may alter a table, which would wait for that connection for ever."""
    from database.connection import get_db
    from database.queries import get_payee_rules
    df = get_payee_rules()
    rules = [{k: (None if v is None or v != v else v) for k, v in r.items()} for r in df.to_dict("records")] if not df.empty else []
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Payees_Name FROM Payees ORDER BY Payees_Name")
        return {"payees": [r[0] for r in cur.fetchall()], "rules": rules}


def match_statement(cur, account_id: int, rows: list[dict], day_window: float = DEFAULT_DAY_WINDOW,
                    tol_pct: float = DEFAULT_TOL_PCT, today: date | None = None, payees: list[str] | None = None,
                    rules: list[dict] | None = None) -> dict:
    """`match` for an account of the database. payees and rules (see payees_and_rules) only fill in the payee of new rows."""
    if not rows:
        return {"rows": [], "payee_assign": {}}
    today = today or date.today()
    dates = sorted(_day(r["date"]) for r in rows)
    reach = math.ceil(max(0.0, float(day_window)))
    # A row dated a day after the bank's last one (or before its first) can still match it, and a transaction typed with the
    # wrong date is looked for further back.
    app = app_transactions(cur, account_id, str(dates[0] - timedelta(days=max(WRONG_DATE_DAYS, reach))),
                           str(dates[-1] + timedelta(days=reach)))
    # What was entered after the statement's last row, up to today: listed for information, never matched. Recent statements only.
    after, later = dates[-1] + timedelta(days=1), []
    if after <= today <= after + timedelta(days=14):
        later = app_transactions(cur, account_id, str(after), str(today))
    return match(rows, app, later, payees, rules, day_window, tol_pct)
