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
  combined      several rows are one transaction (interest
                and the tax on it, booked apart)             Reconcile, or Update where the amounts differ
  linked        matched by hand (match_by_hand)              Reconcile, or Update where it differs
  new           nothing like it                              Import

and the account's own transactions that no row took are listed too (source "oikos"): oikos_dup (Delete), oikos_pending,
oikos_only and oikos_later (Keep).
"""
from __future__ import annotations

import math
import re
from datetime import date, timedelta
from itertools import combinations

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


# ── Several statement rows that are one transaction ─────────────────────────

MAX_GROUP = 4                    # statement rows that can be one transaction
CENTS_OFF = 5


def pair_splits(amounts: list[float], splits: list[dict]) -> list[dict | None] | None:
    """For each statement amount, the split of the transaction it is: same sign, in order of size. None for an amount without
    one; None for the whole when the transaction has splits that no amount is left for."""
    out: list[dict | None] = [None] * len(amounts)
    for sign in (1, -1):
        mine = sorted((i for i, a in enumerate(amounts) if _sign(a) == sign), key=lambda i: amounts[i])
        theirs = sorted((s for s in splits if _sign(s["amount"]) == sign), key=lambda s: s["amount"])
        if len(theirs) > len(mine):
            return None
        if len(theirs) == len(mine):
            for i, s in zip(mine, theirs):
                out[i] = s
            continue
        for s in theirs:
            i = min((i for i in mine if out[i] is None), key=lambda i: abs(amounts[i] - s["amount"]))
            out[i] = s
    return out if sum(s is not None for s in out) == len(splits) else None


def link_fields(a: dict | None, status: str, action: str) -> dict:
    return {"status": status, "action": action, "match_tx_id": a["id"] if a else None,
            "already_reconciled": bool(a.get("reconciled")) if a else False,
            "match_date": str(a["date"]) if a else None, "match_amount": float(a["amount"]) if a else None,
            "match_payee": str(a.get("payee") or "") if a else None, "match_draft": bool(a.get("is_draft")) if a else False}


def _entry(a: dict) -> dict | None:
    """The transaction as a row of its own, to list it again when the match is undone (not a draft: those are never listed)."""
    return None if a.get("is_draft") else {
        "source": "oikos", "date": str(a["date"]), "description": str(a.get("description") or a.get("payee") or ""),
        "payee": str(a.get("payee") or ""), "amount": float(a["amount"]), "status": "oikos_only", "action": "Keep",
        "match_tx_id": a["id"], "already_reconciled": bool(a.get("reconciled")), "twin_idx": None}


def combine(group: list[dict], a: dict) -> None:
    """Mark the statement rows of `group` as being the one transaction `a`. The first carries the match; each says which split
    of the transaction it is, so that Update can give every split the bank's amount."""
    amounts = [float(r["amount"]) for r in group]
    pairs = pair_splits(amounts, a.get("splits") or [])
    total, days = sum(cents(x) for x in amounts), sorted(str(r["date"])[:10] for r in group)
    day = min(max(str(a["date"]), days[0]), days[-1])        # the transaction's own, when the bank's rows are around it
    why = a.get("fixed") or ("it has more splits than the bank has rows" if pairs is None else None)
    same_total = total == cents(a["amount"])
    same_splits = pairs is not None and all(s is not None and cents(s["amount"]) == cents(x) for s, x in zip(pairs, amounts))
    action = "Reconcile" if same_total else "Skip" if why else "Update"
    for k, row in enumerate(group):
        s = pairs[k] if pairs else None
        row.update(link_fields(a, "combined", action))
        row.update(match_tx_id=a["id"] if k == 0 else None, match_tx_ids=None, split_member=k > 0, split_of=[g["_idx"] for g in group],
                   group_amounts=amounts, group_total=total / 100, group_date=day, same_total=same_total, same_splits=same_splits,
                   can_update=not why, update_why=why, entry=_entry(a) if k == 0 else None,
                   split_id=s["id"] if s else None, split_amount=s["amount"] if s else None,
                   split_category=s.get("category") if s else None, split_category_id=s.get("category_id") if s else None)


def match(rows: list[dict], app: list[dict], later: list[dict] | None = None, payees: list[str] | None = None,
          rules: list[dict] | None = None, day_window: float = DEFAULT_DAY_WINDOW, tol_pct: float = DEFAULT_TOL_PCT) -> dict:
    """rows: the statement's {date, description, amount, payee…}; app: the account's transactions around its dates, oldest first
    {id, date, payee, description, amount, reconciled, is_draft, splits, fixed}; later: those after the statement's last day.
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
    # Several rows that are one transaction in Oikos. The surest sign is that they are exactly its splits: interest and the tax
    # on it, which the bank books as two rows. Looked for before any looser match can take one of the rows.
    def one_row_is(a) -> bool:
        return any(exact_of[i] is None and cents(r["amount"]) == cents(a["amount"]) and days_apart(r["date"], a["date"]) <= window
                   for i, r in enumerate(rows))

    claimed: dict[int, tuple[list[int], dict]] = {}
    for a in app:
        parts = sorted(cents(s["amount"]) for s in a.get("splits") or [])
        if a["id"] in used or not 2 <= len(parts) <= MAX_GROUP or one_row_is(a):
            continue
        by_date: dict[str, list[int]] = {}
        for i, r in enumerate(rows):
            if exact_of[i] is None and i not in claimed and days_apart(r["date"], a["date"]) <= window:
                by_date.setdefault(str(r["date"]), []).append(i)
        for day in sorted(by_date, key=lambda d: days_apart(d, a["date"])):
            left, take_ = list(parts), []
            for i in by_date[day]:
                c = cents(rows[i]["amount"])
                if c in left:
                    left.remove(c)
                    take_.append(i)
            if not left:
                used.add(a["id"])
                claimed.update({i: (take_, a) for i in take_})
                break

    # The same with its splits a few cents off, on its own day: taken when the rows together are at least as near to it as any
    # single row is. Interest of 0.09 and its tax of 0.01 are the entry of 0.08 - 0.01, not the 0.09 alone "2 cents off" 0.07.
    for a in app:
        splits = a.get("splits") or []
        if a["id"] in used or a.get("reconciled") or a.get("fixed") or not 2 <= len(splits) <= MAX_GROUP or len({_sign(s["amount"]) for s in splits}) < 2:
            continue
        free = [i for i, r in enumerate(rows) if exact_of[i] is None and i not in claimed and str(r["date"]) == str(a["date"])][:8]
        alone = min((abs(cents(rows[i]["amount"]) - cents(a["amount"])) for i in free), default=0)
        best = None
        for group in combinations(free, len(splits)):
            pairs = pair_splits([float(rows[i]["amount"]) for i in group], splits)
            if not pairs or any(p is None for p in pairs):
                continue
            gaps = [abs(cents(rows[i]["amount"]) - cents(p["amount"])) for i, p in zip(group, pairs)]
            off = abs(sum(cents(rows[i]["amount"]) for i in group) - cents(a["amount"]))
            if max(gaps) <= CENTS_OFF and off <= min(CENTS_OFF, alone) and (best is None or sum(gaps) < best[0]):
                best = (sum(gaps), list(group))
        if best:
            used.add(a["id"])
            claimed.update({i: (best[1], a) for i in best[1]})

    for i, r in enumerate(rows):
        if exact_of[i] or i in claimed:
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
        row.update(link_fields(a, status, action))

    assign: dict[int, dict] = {}
    matched: list[dict] = []
    for i, r in enumerate(rows):
        amount = float(r["amount"])
        if i in claimed:
            matched.append({**r, "_idx": i})
            take(matched[-1], None, "combined", "Reconcile")
            continue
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

    for i, (group, a) in claimed.items():
        if i == group[0]:
            combine([matched[g] for g in group], a)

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
    # Money in and money out of one day that together are one transaction without (the same) splits: interest entered net of its
    # tax. Exactly its amount and day, or a few cents off; or splits that are each nearly the bank's, which Update then corrects.
    def near(group, a) -> float | None:
        """How far off, in cents; None when it is not the same."""
        off = abs(sum(cents(r["amount"]) for r in group) - cents(a["amount"]))
        if off <= CENTS_OFF and str(a["date"]) == str(group[0]["date"]):
            return off
        splits = a.get("splits") or []
        pairs = pair_splits([float(r["amount"]) for r in group], splits) if len(splits) == len(group) else None
        if not pairs:
            return None
        gaps = [abs(cents(r["amount"]) - cents(s["amount"])) for r, s in zip(group, pairs)]
        return sum(gaps) if all(g <= max(CENTS_OFF, tol * abs(cents(r["amount"]))) for g, r in zip(gaps, group)) else None

    for day in sorted({str(r["date"]) for r in matched if r["status"] == "new"}):
        while True:
            left = [r for r in matched if r["status"] == "new" and str(r["date"]) == day][:8]
            cands = [a for a in app if a["id"] not in used and not a.get("reconciled") and not a.get("fixed") and days_apart(a["date"], day) <= window]
            best = None
            for n in range(2, min(MAX_GROUP, len(left)) + 1) if cands else ():
                for group in combinations(left, n):
                    if len({_sign(float(r["amount"])) for r in group}) < 2:
                        continue
                    for a in cands:
                        off = near(group, a)
                        if off is not None and (best is None or (off, n) < best[:2]):
                            best = (off, n, group, a)
            if not best:
                break
            used.add(best[3]["id"])
            combine(list(best[2]), best[3])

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

_APP = """SELECT t.Transactions_Id, t.Date::text, COALESCE(p.Payees_Name, t.Description), t.Description,
                 t.Total_Amount, t.Reconciled, COALESCE(t.Is_Draft, FALSE),
                 (SELECT json_agg(json_build_object('id', s.Splits_Id, 'amount', s.Amount::float8, 'category_id', s.Categories_Id,
                                                    'category', c.Categories_Name) ORDER BY s.Splits_Id)
                  FROM Splits s LEFT JOIN Categories c ON c.Categories_Id = s.Categories_Id
                  WHERE s.Transactions_Id = t.Transactions_Id AND COALESCE(s.Amount, 0) <> 0),
                 CASE WHEN t.Transfers_Id IS NOT NULL THEN 'it is a transfer'
                      WHEN EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
                          THEN 'it is the cash side of an investment' END
          FROM Transactions t LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
          WHERE t.Accounts_Id = %s AND """


def _app_rows(cur) -> list[dict]:
    return [{"id": r[0], "date": r[1], "payee": r[2], "description": r[3], "amount": float(r[4] or 0),
             "reconciled": bool(r[5]), "is_draft": bool(r[6]), "splits": r[7] or [], "fixed": r[8]} for r in cur.fetchall()]


def app_transactions(cur, account_id: int, date_from: str, date_to: str) -> list[dict]:
    """fixed: why a transaction's amount cannot be changed from here, or None."""
    cur.execute(_APP + "t.Date BETWEEN %s AND %s ORDER BY t.Date, t.Transactions_Id", (account_id, date_from, date_to))
    return _app_rows(cur)


def _fill_split_categories(cur, account_id: int, rows: list[dict]) -> None:
    """A row that is no split of its transaction yet becomes one with Update: propose the category that the last transaction of the
    same payee had for such a split (the tax on an interest payment)."""
    for head in rows:
        if head.get("status") != "combined" or head.get("split_member") or not head.get("can_update"):
            continue
        group = [r for r in rows if r.get("_idx") in head["split_of"]]
        have = [r["split_category_id"] for r in group if r.get("split_category_id")]
        for r in group:
            if r.get("split_id"):
                continue
            cur.execute("""SELECT s.Categories_Id, c.Categories_Name FROM Transactions me
                           JOIN Transactions t ON t.Accounts_Id = me.Accounts_Id AND t.Payees_Id = me.Payees_Id AND t.Transactions_Id <> me.Transactions_Id
                           JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN Categories c ON c.Categories_Id = s.Categories_Id
                           WHERE me.Transactions_Id = %s AND me.Accounts_Id = %s AND t.Date <= me.Date AND SIGN(s.Amount) = %s
                             AND NOT s.Categories_Id = ANY(%s::int[])
                             AND (SELECT COUNT(*) FROM Splits x WHERE x.Transactions_Id = t.Transactions_Id) > 1
                           ORDER BY t.Date DESC, t.Transactions_Id DESC LIMIT 1""",
                        (head["match_tx_id"], account_id, _sign(float(r["amount"])), have))
            found = cur.fetchone()
            if found:
                r.update(split_category_id=found[0], split_category=found[1])
                have.append(found[0])


def match_by_hand(cur, account_id: int, tx_id: int, rows: list[dict]) -> list[dict]:
    """The user says that these statement rows are the transaction tx_id: the rows with their match, as `match` gives them."""
    if not rows or len(rows) > MAX_GROUP:
        raise ValueError(f"choose 1 to {MAX_GROUP} rows of the statement")
    cur.execute(_APP + "t.Transactions_Id = %s", (account_id, tx_id))
    found = _app_rows(cur)
    if not found:
        raise ValueError("the transaction is no longer in this account")
    a, out = found[0], [dict(r) for r in rows]
    if len(out) > 1:
        combine(out, a)
        _fill_split_categories(cur, account_id, out)
        return out
    same = cents(out[0]["amount"]) == cents(a["amount"]) and str(out[0]["date"])[:10] == a["date"]
    out[0].update(link_fields(a, "linked", "Reconcile" if same else "Update"), entry=_entry(a))
    return out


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
    out = match(rows, app, later, payees, rules, day_window, tol_pct)
    _fill_split_categories(cur, account_id, out["rows"])
    return out
