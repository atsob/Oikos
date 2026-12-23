"""A recurring template's entry that is already in Oikos — imported from the bank or typed by hand before the template
came due — is linked to the template instead of a second, draft copy being made.

* When a template comes due (both generators: database/crud.py::generate_draft_transactions for the scheduler,
  api/routers/recurring.py::generate_drafts for the Generate button), `link_existing` looks for one transaction that
  is that entry: the same account (and, for a transfer, the same other account), the same sign, an amount within 25% with the same payee or 5% with a shared word
  (2 cents at least), dated from a few days before the due date up to today, from no template, and the same payee
  or a shared word. When exactly one fits, it gets the template's id, no draft is made and the template moves on.
  Each link is recorded in Recurring_Matches, and Dashboard → Pending Drafts and Recurring → Pending Drafts show it
  until it is acknowledged ("OK") or undone ("Not the same": unlinked, and the draft it replaced is made).
* A draft already waiting gets its likely twin (`twins`), with "Use the existing one" (`use_existing`): the twin is
  linked and the draft deleted.

Card-payment templates (their amount is what the statement owes) and instalment series are left out.
"""
from __future__ import annotations

import re
from datetime import date, timedelta

_WINDOW_DAYS = {"Daily": 0, "Weekly": 2, "Bi-Weekly": 4, "Monthly": 7}   # days before the due date; longer periods: 10
_TOL = 0.05          # amount within 5% when only a word is shared …
_TOL_PAYEE = 0.25    # … and within 25% with the same payee (a fee that went up)
_WORD = re.compile(r"[^\w]+", re.UNICODE)


def _window(periodicity: str | None) -> int:
    return _WINDOW_DAYS.get(periodicity or "", 10)


def _words(*texts) -> set:
    out = set()
    for t in texts:
        for w in _WORD.split(str(t or "").upper()):
            if len(w) >= 4 and not w.isdigit():
                out.add(w)
    return out


def _template(cur, tid: int) -> dict | None:
    cur.execute("""SELECT rt.Templates_Id, rt.Accounts_Id, rt.Accounts_Id_Target, rt.Payees_Id, rt.Description, rt.Name,
                          rt.Total_Amount, rt.Periodicity, COALESCE(rt.Is_Card_Payment, FALSE), rt.Total_Occurrences,
                          p.Payees_Name
                   FROM Recurring_Templates rt LEFT JOIN Payees p ON p.Payees_Id = rt.Payees_Id
                   WHERE rt.Templates_Id = %s""", (tid,))
    r = cur.fetchone()
    if not r:
        return None
    keys = ("id", "account", "target", "payee", "description", "name", "amount", "periodicity", "card", "occurrences", "payee_name")
    return dict(zip(keys, r))


def _eligible(t: dict | None) -> bool:
    return bool(t) and not t["card"] and not t["occurrences"] and t["amount"] is not None and abs(float(t["amount"])) >= 0.005


def candidates(cur, t: dict, around: date, today: date, exclude_id: int | None = None) -> list[dict]:
    """The transactions that could be template `t`'s entry for the due date `around`, nearest first."""
    amount = float(t["amount"])
    if t["target"]:
        amount = -abs(amount)            # a transfer template's source leg goes out
    w = _window(t["periodicity"])
    lo, hi = around - timedelta(days=w), max(today, around + timedelta(days=w if around > today else 0))
    tol = max(0.02, _TOL_PAYEE * abs(amount))
    cur.execute(f"""
        SELECT t.Transactions_Id, t.Date, t.Total_Amount, t.Description, t.Payees_Id, p.Payees_Name
        FROM Transactions t LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
        WHERE t.Accounts_Id = %s AND NOT COALESCE(t.Is_Draft, FALSE) AND t.Templates_Id IS NULL
          AND t.Date BETWEEN %s AND %s AND ABS(t.Total_Amount - %s) <= %s AND SIGN(t.Total_Amount) = SIGN(%s::numeric)
          AND {"t.Accounts_Id_Target = %s" if t["target"] else "t.Accounts_Id_Target IS NULL AND t.Transfers_Id IS NULL"}
          AND t.Transactions_Id <> %s
          AND NOT EXISTS (SELECT 1 FROM Recurring_Matches m WHERE m.Transactions_Id = t.Transactions_Id
                                                              AND m.Templates_Id = %s AND m.Status = 'rejected')
    """, (t["account"], lo, hi, amount, tol, amount, *([t["target"]] if t["target"] else []), exclude_id or 0, t["id"]))
    mine = _words(t["description"], t["name"], t["payee_name"])
    out = []
    for tx_id, d, amt, desc, payee, payee_name in cur.fetchall():
        same_payee = bool(t["payee"]) and payee == t["payee"]
        close = abs(float(amt) - amount) <= max(0.02, _TOL * abs(amount))
        if not (same_payee or (close and mine & _words(desc, payee_name))):
            continue
        out.append({"id": tx_id, "date": d, "amount": float(amt), "description": desc, "payee": payee_name,
                    "_k": (abs((d - around).days), abs(float(amt) - amount))})
    out.sort(key=lambda c: c["_k"])
    for c in out:
        c.pop("_k")
    return out


def _link(cur, tid: int, tx_id: int, due: date, how: str) -> None:
    cur.execute("UPDATE Transactions SET Templates_Id = %s WHERE Transactions_Id = %s AND Templates_Id IS NULL", (tid, tx_id))
    cur.execute("""INSERT INTO Recurring_Matches (Templates_Id, Transactions_Id, Due_Date, How, Status)
                   VALUES (%s, %s, %s, %s, 'linked')
                   ON CONFLICT (Templates_Id, Transactions_Id) DO UPDATE SET Due_Date = EXCLUDED.Due_Date,
                       How = EXCLUDED.How, Status = 'linked', Matched_At = CURRENT_TIMESTAMP""", (tid, tx_id, due, how))


def _label(cur, tid: int, tx_id: int) -> None:
    """Put the template's labels on the entry linked to it, as a draft would have had them (a single split's count for the whole). Those it did not have
    are noted on the link, so that `reject` takes off no other."""
    cur.execute("""
        WITH tpl AS (SELECT unnest(Labels_Ids) AS id FROM Recurring_Templates WHERE Templates_Id = %(t)s
                     UNION SELECT unnest(Labels_Ids) FROM Recurring_Template_Splits WHERE Templates_Id = %(t)s
                                  AND (SELECT COUNT(*) FROM Recurring_Template_Splits WHERE Templates_Id = %(t)s) = 1)
        SELECT array_agg(id ORDER BY id) FROM tpl
        WHERE id <> ALL(COALESCE((SELECT Labels_Ids FROM Transactions WHERE Transactions_Id = %(x)s), '{}'))""", {"t": tid, "x": tx_id})
    new = cur.fetchone()[0]
    cur.execute("UPDATE Recurring_Matches SET Labels_Added = %s WHERE Templates_Id = %s AND Transactions_Id = %s", (new, tid, tx_id))
    if new:
        cur.execute("""UPDATE Transactions SET Labels_Ids = ARRAY(SELECT x FROM unnest(COALESCE(Labels_Ids, '{}') || %s::int[]) x ORDER BY x)
                       WHERE Transactions_Id = %s""", (new, tx_id))


def link_existing(cur, tid: int, due: date, today: date | None = None) -> int | None:
    """Called by the draft generators when template `tid` comes due on `due`: the transaction linked instead of a
    draft being made, or None (no single transaction fits; the draft is made as before)."""
    t = _template(cur, tid)
    if not _eligible(t):
        return None
    hits = candidates(cur, t, due, today or date.today())
    if len(hits) != 1:
        return None
    _link(cur, tid, hits[0]["id"], due, "auto")
    _label(cur, tid, hits[0]["id"])
    return hits[0]["id"]


def twins(cur, drafts: list[dict], today: date | None = None) -> dict:
    """{draft id: its likely twin} for drafts from a template that look already entered."""
    today = today or date.today()
    out, cache = {}, {}
    for d in drafts:
        tid = d.get("template_id")
        if not tid:
            continue
        if tid not in cache:
            cache[tid] = _template(cur, int(tid))
        t = cache[tid]
        if not _eligible(t) or d.get("installments"):
            continue
        when = d["date"] if isinstance(d["date"], date) else date.fromisoformat(str(d["date"])[:10])
        hits = candidates(cur, t, when, max(today, when), exclude_id=int(d["id"]))
        if hits:
            h = hits[0]
            out[int(d["id"])] = {"id": h["id"], "date": h["date"].isoformat(), "amount": h["amount"],
                                 "description": h["description"], "payee": h["payee"], "count": len(hits)}
    return out


def use_existing(cur, draft_id: int, tx_id: int) -> None:
    """A draft's twin is the entry: link it to the draft's template and delete the draft."""
    cur.execute("SELECT Templates_Id, Date FROM Transactions WHERE Transactions_Id = %s AND Is_Draft = TRUE", (draft_id,))
    r = cur.fetchone()
    if not r or not r[0]:
        raise ValueError("Draft not found")
    tid, due = r
    cur.execute("SELECT 1 FROM Transactions WHERE Transactions_Id = %s AND NOT COALESCE(Is_Draft, FALSE) AND Templates_Id IS NULL", (tx_id,))
    if not cur.fetchone():
        raise ValueError("That transaction is a draft or already belongs to a template")
    _link(cur, tid, tx_id, due, "manual")
    cur.execute("UPDATE Recurring_Matches SET Status = 'seen' WHERE Templates_Id = %s AND Transactions_Id = %s", (tid, tx_id))
    # what was put on the draft goes with the entry that replaces it: its labels and its receipts
    cur.execute("""UPDATE Transactions t SET Labels_Ids = NULLIF(ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(t.Labels_Ids, '{}') || d.Labels_Ids) x ORDER BY x), '{}')
                   FROM Transactions d WHERE d.Transactions_Id = %s AND t.Transactions_Id = %s AND d.Labels_Ids IS NOT NULL""", (draft_id, tx_id))
    cur.execute("UPDATE Attachments SET Transactions_Id = %s WHERE Transactions_Id = %s", (tx_id, draft_id))
    cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (draft_id,))
    cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s AND Is_Draft = TRUE", (draft_id,))


def pending_links(cur, account_ids: list[int] | None = None) -> list[dict]:
    """The links made on their own and not yet acknowledged, for the Pending Drafts lists."""
    cur.execute("""
        SELECT m.Recurring_Matches_Id, m.Due_Date, m.Matched_At, rt.Name, t.Transactions_Id, t.Date, t.Total_Amount,
               t.Description, a.Accounts_Name, t.Accounts_Id,
               CASE WHEN rt.Accounts_Id_Target IS NOT NULL THEN -ABS(rt.Total_Amount) ELSE rt.Total_Amount END
        FROM Recurring_Matches m
        JOIN Recurring_Templates rt ON rt.Templates_Id = m.Templates_Id
        JOIN Transactions t ON t.Transactions_Id = m.Transactions_Id
        JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        WHERE m.Status = 'linked' AND m.How = 'auto' AND (%s::int[] IS NULL OR t.Accounts_Id = ANY(%s::int[]))
        ORDER BY m.Matched_At DESC""", (account_ids, account_ids))
    keys = ("id", "due_date", "matched_at", "template", "transaction_id", "date", "amount", "description", "account", "account_id",
            "template_amount")
    out = []
    for r in cur.fetchall():
        x = dict(zip(keys, r))
        x["due_date"], x["date"], x["matched_at"] = x["due_date"].isoformat(), x["date"].isoformat(), x["matched_at"].isoformat()
        x["amount"] = float(x["amount"])
        x["template_amount"] = float(x["template_amount"]) if x["template_amount"] is not None else None
        out.append(x)
    return out


def acknowledge(cur, match_id: int) -> None:
    cur.execute("UPDATE Recurring_Matches SET Status = 'seen' WHERE Recurring_Matches_Id = %s", (match_id,))


def reject(cur, match_id: int) -> int | None:
    """"Not the same": unlink the transaction, never offer it for this template again, and make the draft it replaced."""
    cur.execute("SELECT Templates_Id, Transactions_Id, Due_Date FROM Recurring_Matches WHERE Recurring_Matches_Id = %s", (match_id,))
    r = cur.fetchone()
    if not r:
        raise ValueError("Link not found")
    tid, tx_id, due = r
    cur.execute("UPDATE Transactions SET Templates_Id = NULL WHERE Transactions_Id = %s AND Templates_Id = %s", (tx_id, tid))
    cur.execute("""UPDATE Transactions t SET Labels_Ids = NULLIF(ARRAY(SELECT x FROM unnest(t.Labels_Ids) x WHERE x <> ALL(m.Labels_Added) ORDER BY x), '{}')
                   FROM Recurring_Matches m WHERE m.Recurring_Matches_Id = %s AND t.Transactions_Id = m.Transactions_Id AND t.Labels_Ids && m.Labels_Added""", (match_id,))
    cur.execute("UPDATE Recurring_Matches SET Status = 'rejected', Labels_Added = NULL WHERE Recurring_Matches_Id = %s", (match_id,))
    cur.execute("""SELECT Accounts_Id, Payees_Id, COALESCE(Description, Name), Total_Amount, Accounts_Id_Target, Labels_Ids
                   FROM Recurring_Templates WHERE Templates_Id = %s""", (tid,))
    acc, payee, desc, amount, target, tags = cur.fetchone()
    if target:
        amount = -abs(float(amount))
    cur.execute("""INSERT INTO Transactions (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Is_Draft, Templates_Id,
                                             Cleared, Accounts_Id_Target, Labels_Ids)
                   VALUES (%s, %s, %s, %s, %s, TRUE, %s, FALSE, %s, %s) RETURNING Transactions_Id""",
                (acc, due, payee, desc, amount, tid, target, tags))
    draft = cur.fetchone()[0]
    if not target:
        cur.execute("""INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids)
                       SELECT %s, Categories_Id, Amount, Memo, Labels_Ids FROM Recurring_Template_Splits WHERE Templates_Id = %s""", (draft, tid))
    return draft
