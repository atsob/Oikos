"""The plain search of the Cash Register: over all accounts (the box at the top right) and within one account's list.

Every word has to be found, in any order and each in any of these: the payee, the description, a split's memo, the full path of a split's category, a label, the
name of an attached file. A word that is a number also finds the transactions of exactly that amount, in or out. Capitals and Greek accents make no difference.
Sentences ("restaurants last summer") are ai/word_search.py's.
"""
from __future__ import annotations

import re

from ai.word_search import PLAIN, _plain
from database import connection as db

MOST_WORDS = 8


def words(text: str) -> list[str]:
    """What to look for: signs standing alone (the ":" of a category's path, a "€") are left out, unless there is nothing else."""
    every = list(dict.fromkeys(_plain(text).split()))
    return ([w for w in every if re.search(r"\w", w)] or every)[:MOST_WORDS]


def amount(word: str) -> float | None:
    """45.50, 45,50, €1.234,56, 1,234.56 or -45 as an amount without its sign; None when the word is something else. A lone separator before three digits is for thousands."""
    n = re.sub(r"^[-+−]?[€$£]?[-+−]?|[€$£]$", "", word)
    if not re.fullmatch(r"\d+|\d{1,3}(\.\d{3})+(,\d{1,2})?|\d{1,3}(,\d{3})+(\.\d{1,2})?|\d+[.,]\d{1,2}", n, re.ASCII):
        return None
    cents = re.search(r"[.,](\d{1,2})$", n)
    whole = re.sub(r"[.,]", "", n[:cents.start()] if cents else n)
    return float(f"{whole}.{cents[1] if cents else 0}") if len(whole) <= 12 else None


def where(text: str) -> tuple[str, dict]:
    """The search as SQL over Transactions t, Payees p."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH RECURSIVE tree AS (
                SELECT categories_id, categories_name::TEXT AS path FROM Categories WHERE categories_id_parent IS NULL
                UNION ALL SELECT c.categories_id, tree.path || ' : ' || c.categories_name FROM Categories c JOIN tree ON c.categories_id_parent = tree.categories_id)
            SELECT categories_id, path FROM tree""")
        categories = [(i, _plain(path)) for i, path in cur.fetchall()]
        cur.execute("SELECT labels_id, labels_name FROM Labels")
        labels = [(i, _plain(name)) for i, name in cur.fetchall()]
    cond, p = ["TRUE"], {}
    for n, w in enumerate(words(text)):
        p[f"s_w{n}"], p[f"s_c{n}"], p[f"s_l{n}"] = w, [i for i, path in categories if w in path], [i for i, name in labels if w in name]
        any_of = [f"strpos({PLAIN.format('t.description')}, %(s_w{n})s) > 0", f"strpos({PLAIN.format('p.payees_name')}, %(s_w{n})s) > 0",
                  f"t.labels_ids && %(s_l{n})s::int[]",
                  f"""t.transactions_id IN (SELECT ss.transactions_id FROM Splits ss WHERE ss.categories_id = ANY(%(s_c{n})s::int[]) OR ss.labels_ids && %(s_l{n})s::int[]
                                             OR strpos({PLAIN.format('ss.memo')}, %(s_w{n})s) > 0)""",
                  f"t.transactions_id IN (SELECT sf.transactions_id FROM Attachments sf WHERE sf.transactions_id IS NOT NULL AND strpos({PLAIN.format('sf.file_name')}, %(s_w{n})s) > 0)"]
        if (a := amount(w)) is not None:
            p[f"s_a{n}"] = a
            any_of.append(f"ABS(t.total_amount) = %(s_a{n})s::numeric")
        cond.append("(" + " OR ".join(any_of) + ")")
    return " AND ".join(cond), p


def why(rows: list[dict], text: str) -> dict[int, list[dict]]:
    """For the rows found: the memo, file or other split's category that has a word the row itself does not show, as [{kind, text}] by transaction."""
    look = words(text)
    missing: dict[int, list[str]] = {}
    for r in rows:
        shown = _plain(" ".join([str(r.get(k) or "") for k in ("payee", "description", "category")] + list(r.get("labels") or [])))
        if left := [w for w in look if w not in shown and not (amount(w) is not None and abs(abs(float(r["amount"] or 0)) - amount(w)) < 0.005)]:
            missing[int(r["id"])] = left
    if not missing:
        return {}
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH RECURSIVE tree AS (
                SELECT categories_id, categories_name::TEXT AS path FROM Categories WHERE categories_id_parent IS NULL
                UNION ALL SELECT c.categories_id, tree.path || ' : ' || c.categories_name FROM Categories c JOIN tree ON c.categories_id_parent = tree.categories_id)
            SELECT * FROM (
                SELECT transactions_id, 1 AS o, splits_id AS i, 'memo' AS kind, memo::text AS txt FROM Splits WHERE transactions_id = ANY(%(ids)s) AND COALESCE(memo, '') <> ''
                UNION ALL SELECT transactions_id, 2, attachments_id, 'file', file_name::text FROM Attachments WHERE transactions_id = ANY(%(ids)s)
                UNION ALL SELECT s.transactions_id, 3, s.splits_id, 'category', tree.path FROM Splits s JOIN tree ON tree.categories_id = s.categories_id WHERE s.transactions_id = ANY(%(ids)s)) x
            ORDER BY transactions_id, o, i""", {"ids": list(missing)})
        out: dict[int, list[dict]] = {}
        for tx, _, _, kind, txt in cur.fetchall():
            if found := [w for w in missing[tx] if w in _plain(txt)]:
                out.setdefault(tx, []).append({"kind": kind, "text": txt})
                missing[tx] = [w for w in missing[tx] if w not in found]
        return out
