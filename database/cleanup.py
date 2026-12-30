"""Static Data → Clean-up: payees that are probably one under two names, and transactions whose category does not fit their payee.

It only proposes. A merge or a new category is the user's click, and "Not the same" / "It's right" is remembered (Cleanup_Kept), so nothing is asked twice.
`merge` is also Payees → Merge Payees. It keeps the payee it removes (Merged_Payees), so that Undo (database/change_log.py) can bring it back."""
import json
import re
from collections import Counter, defaultdict
from difflib import SequenceMatcher

from ai.import_suggest import fold
from database.connection import get_connection, get_db
from database.reassign import _CATS

SCHEMA = ["""CREATE TABLE IF NOT EXISTS Cleanup_Kept (
        Kind     VARCHAR(10) NOT NULL,
        Key      TEXT NOT NULL,
        Kept_At  TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (Kind, Key)
    )""",
    """CREATE TABLE IF NOT EXISTS Merged_Payees (
        Payees_Id  INTEGER PRIMARY KEY,
        Into_Id    INTEGER NOT NULL,
        Action_Id  TEXT,
        Merged_At  TIMESTAMP DEFAULT NOW(),
        Payee      JSONB NOT NULL,
        Used_In    JSONB NOT NULL
    )"""]
KINDS = ("payees", "category")
_ready = False


def ensure_schema() -> None:
    global _ready
    if _ready:
        return
    with get_db() as conn, conn.cursor() as cur:
        for sql in SCHEMA:
            cur.execute(sql)
        conn.commit()
    _ready = True


# Words that say what kind of company or person it is, not which
_FORMS = {"SA", "AE", "EPE", "IKE", "OE", "EE", "LTD", "LIMITED", "INC", "CORP", "CORPORATION", "CO", "COMPANY", "PLC", "LLC", "GMBH", "AG", "BV", "NV", "SRL", "SPA", "SARL",
          "HELLAS", "GREECE", "MR", "MRS", "MS", "DR", "THE", "AND", "KAI", "COM", "GR", "WWW"}


_TITLES = {"MR": "m", "MRS": "f", "MS": "f", "MISS": "f", "DR": ""}


class Name:
    """A payee's name, taken apart: "Mr. John A. Smith" -> words JOHN SMITH, initials A, title m; "E.YD.A.P." -> EYDAP."""

    def __init__(self, name: str):
        text = fold(name).strip()
        first = re.match(r"(MRS?|MS|MISS|DR)\b\.?\s+", text)
        self.title = _TITLES[first[1]] if first else None
        text = text[first.end():] if first else text
        self.initials = set(re.findall(r"(?<!\S)([A-Z]{1,2})\.(?=\s)", text)) if first else set()
        if first:
            text = re.sub(r"(?<!\S)[A-Z]{1,2}\.(?=\s)", " ", text)
        text = re.sub(r"\b(?:[^\W\d_]{1,2}\.){2,}(?:[^\W\d_]{1,2}\b)?", lambda m: m[0].replace(".", "") + " ", text)     # E.YD.A.P.
        words = [w for w in re.split(r"[\W_]+", text) if w]
        self.words = [w for w in words if w not in _FORMS and (len(w) > 1 or w.isdigit())] or words
        self.joined = "".join(self.words)
        self.numbers = sorted(w for w in self.words if any(c.isdigit() for c in w))
        self.grams = {self.joined[k:k + 3] for k in range(len(self.joined) - 2)}


def _alike(a: str, b: str) -> float:
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def same_payee(a: Name, b: Name, same_use: bool = True) -> str | None:
    """Why two names look like one: 'spelling' (the same letters), 'typo' (every word nearly the same) or None.
    same_use: both have been given the same category; without that, a typo has to be a smaller one."""
    if min(len(a.joined), len(b.joined)) < 4 or a.numbers != b.numbers:
        return None
    # Two people of one family: another initial or another title is another person
    if (a.initials and b.initials and not a.initials & b.initials) or (a.title and b.title and a.title != b.title):
        return None
    if a.joined == b.joined or sorted(a.words) == sorted(b.words):
        return "spelling"
    if min(len(a.joined), len(b.joined)) < 6:
        return None
    if len(a.words) == len(b.words):
        # word by word: "Mr. Nick Smith" and "Mr. John Smith" are alike as a whole, but not the same
        if all(x == y or (min(len(x), len(y)) >= 5 and _alike(x, y) >= (0.8 if same_use else 0.87)) for x, y in zip(sorted(a.words), sorted(b.words))):
            return "typo"
        return None
    return "typo" if _alike(a.joined, b.joined) >= 0.93 else None


def double_payees(cur) -> list[dict]:
    cur.execute("""
        SELECT p.Payees_Id, p.Payees_Name, COUNT(t.Transactions_Id), MIN(t.Date)::text, MAX(t.Date)::text
        FROM Payees p LEFT JOIN Transactions t ON t.Payees_Id = p.Payees_Id
        WHERE NOT EXISTS (SELECT 1 FROM Securities s WHERE LOWER(s.Securities_Name) = LOWER(p.Payees_Name))
        GROUP BY 1, 2""")
    payees = {i: {"id": i, "name": n, "transactions": c, "first": f, "last": l, "as": Name(n)} for i, n, c, f, l in cur.fetchall()}
    cur.execute("""SELECT t.Payees_Id, s.Categories_Id, COUNT(*) FROM Transactions t JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                   WHERE t.Payees_Id IS NOT NULL AND s.Categories_Id IS NOT NULL GROUP BY 1, 2""")
    cats = defaultdict(Counter)
    for p, c, n in cur.fetchall():
        cats[p][c] = n
    common = Counter(w for p in payees.values() for w in set(p["as"].words))
    # Only names that share enough letters are compared: every pair of a few thousand payees would take half a minute
    by_gram = defaultdict(list)
    out = []
    for a in sorted(payees.values(), key=lambda p: p["id"]):
        shares = Counter(i for g in a["as"].grams for i in by_gram[g])
        for g in a["as"].grams:
            by_gram[g].append(a["id"])
        for i, n in shares.items():
            b = payees[i]
            if n < 0.4 * min(len(a["as"].grams), len(b["as"].grams)):
                continue
            shared = set(cats[a["id"]]) & set(cats[b["id"]])
            why = same_payee(a["as"], b["as"], bool(shared))
            if not why and shared:
                # one name inside the other ("Notos", "Notos Corinth"): only when the shared part is a name of its own, not a word many
                # payees have ("Hotel"), and both are used for the same thing
                short, long = sorted((a["as"], b["as"]), key=lambda x: len(x.words))
                if len(short.words) < len(long.words) and set(short.words) <= set(long.words) and len(short.joined) >= 4 \
                        and not long.numbers and min(common[w] for w in short.words) <= 2 and not (a["as"].title and b["as"].title and a["as"].title != b["as"].title):
                    why = "part"
            if why:
                # kept: the one used most, then the one used last
                keep, other = sorted((a, b), key=lambda p: (p["transactions"], p["last"] or ""), reverse=True)
                out.append({"key": f"{min(a['id'], b['id'])}-{max(a['id'], b['id'])}", "why": why, "same_category": bool(shared),
                            **{k: {x: p[x] for x in ("id", "name", "transactions", "first", "last")} for k, p in (("keep", keep), ("other", other))}})
    order = {"spelling": 0, "typo": 1, "part": 2}
    return sorted(out, key=lambda r: (order[r["why"]], not r["same_category"], r["keep"]["name"]))


MIN_USES, MIN_SHARE = 8, 0.9


def odd_categories(cur) -> list[dict]:
    """Transactions with a category their payee has at most twice, while nearly all its others have one and the same. Left out: a choice
    that looks meant (the category is in the transaction's own text, or is a neighbour of the usual one, as for another family member)."""
    cur.execute(f"""{_CATS} SELECT Categories_Id, path, Categories_Id_Parent FROM cat JOIN Categories USING (Categories_Id)""")
    path, parent = {}, {}
    for c, name, up in cur.fetchall():
        path[c], parent[c] = name, up
    cur.execute("""
        SELECT t.Payees_Id, p.Payees_Name, t.Transactions_Id, s.Splits_Id, s.Categories_Id, t.Date::text, t.Description, s.Memo, s.Amount::float8,
               a.Accounts_Name, cu.Currencies_ShortName
        FROM Transactions t JOIN Payees p ON p.Payees_Id = t.Payees_Id JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id
        WHERE t.Transfers_Id IS NULL AND s.Categories_Id IS NOT NULL AND NOT COALESCE(t.Is_Draft, FALSE)
          AND (SELECT COUNT(*) FROM Splits x WHERE x.Transactions_Id = t.Transactions_Id) = 1
          AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)""")
    by = defaultdict(list)
    for r in cur.fetchall():
        by[(r[0], r[8] > 0)].append(r)
    out = []
    for rows in by.values():
        counts = Counter(r[4] for r in rows)
        usual, n = counts.most_common(1)[0]
        if n < MIN_USES or n < MIN_SHARE * len(rows) or Name(rows[0][1]).title is not None:        # a person is paid for all sorts of things
            continue
        for r in rows:
            if r[4] != usual and counts[r[4]] <= 2 and not _meant(f"{r[6] or ''} {r[7] or ''}", r[4], usual, path, parent):
                out.append({"key": f"{r[3]}-{r[4]}", "payee": r[1], "id": r[2], "split_id": r[3], "category_id": r[4], "category": path.get(r[4]), "usual_id": usual, "usual": path.get(usual), "usual_count": n,
                            "date": r[5], "description": r[6], "memo": r[7], "amount": r[8], "account": r[9], "currency": r[10]})
    return sorted(out, key=lambda r: r["date"], reverse=True)


def _meant(text: str, category: int, usual: int, path: dict, parent: dict) -> bool:
    if parent.get(category) == parent.get(usual) and parent.get(usual) is not None:
        return True
    if "MISC" in fold(path.get(usual, "")):                 # a payee for all sorts of things
        return True
    said = [w for w in re.split(r"[\W_]+", fold(text)) if len(w) >= 4]
    named = [w for w in re.split(r"[\W_]+", fold(path.get(category, "").replace(path.get(usual, ""), ""))) if len(w) >= 4]
    return any(x[:5] == y[:5] for x in said for y in named)


def listing() -> dict:
    ensure_schema()
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Kind, Key FROM Cleanup_Kept")
        kept = set(cur.fetchall())
        return {"payees": [r for r in double_payees(cur) if ("payees", r["key"]) not in kept],
                "categories": [r for r in odd_categories(cur) if ("category", r["key"]) not in kept], "kept": len(kept)}


def keep(kind: str, key: str) -> None:
    """The user says it is fine as it is."""
    if kind not in KINDS or not re.fullmatch(r"\d+-\d+", key):
        raise ValueError("Unknown suggestion")
    ensure_schema()
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("INSERT INTO Cleanup_Kept (Kind, Key) VALUES (%s, %s) ON CONFLICT DO NOTHING", (kind, key))
        conn.commit()


def ask_again() -> int:
    ensure_schema()
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM Cleanup_Kept")
        n = cur.rowcount
        conn.commit()
    return n


# What uses a payee besides transactions: (table, its key)
_USES = {"payee_rules": "rule_id", "recurring_templates": "templates_id", "import_statement_history": "history_id", "owed_to_me": "owed_id"}


def merge(source: int, target: int) -> dict:
    """Give everything of payee `source` to `target` and delete it."""
    from database.owed import _ensure_tables as _ensure_owed
    from database.change_log import action_now
    from database.queries import _ensure_import_tables
    if source == target:
        raise ValueError("Choose two different payees")
    ensure_schema()
    conn = get_connection()
    try:
        _ensure_import_tables(conn)
        with conn.cursor() as cur:
            _ensure_owed(cur)
            cur.execute("SELECT Payees_Id, to_jsonb(p) - 'embedding' FROM Payees p WHERE Payees_Id IN (%s, %s) FOR UPDATE", (source, target))
            found = dict(cur.fetchall())
            if len(found) < 2:
                raise ValueError("One of these payees no longer exists")
            cur.execute("UPDATE Transactions SET Payees_Id = %s, embedding = NULL WHERE Payees_Id = %s RETURNING Transactions_Id", (target, source))
            moved = [r[0] for r in cur.fetchall()]
            cur.execute("UPDATE Splits SET embedding = NULL WHERE Transactions_Id = ANY(%s) AND embedding IS NOT NULL", (moved,))      # read again overnight
            used = {}
            for table, key in _USES.items():
                cur.execute(f"UPDATE {table} SET Payees_Id = %s WHERE Payees_Id = %s RETURNING {key}", (target, source))
                used[table] = [r[0] for r in cur.fetchall()]
            # the one that stays takes over what it did not have itself
            cur.execute("""UPDATE Payees t SET Categories_Id_Default = COALESCE(t.Categories_Id_Default, s.Categories_Id_Default), Notes = COALESCE(t.Notes, s.Notes),
                                  Track_For_News = COALESCE(t.Track_For_News, FALSE) OR COALESCE(s.Track_For_News, FALSE)
                           FROM Payees s WHERE t.Payees_Id = %s AND s.Payees_Id = %s""", (target, source))
            cur.execute("DELETE FROM Payees WHERE Payees_Id = %s", (source,))
            cur.execute("""INSERT INTO Merged_Payees (Payees_Id, Into_Id, Action_Id, Payee, Used_In) VALUES (%s, %s, %s, %s::jsonb, %s::jsonb)
                           ON CONFLICT (Payees_Id) DO UPDATE SET Into_Id = EXCLUDED.Into_Id, Action_Id = EXCLUDED.Action_Id, Merged_At = NOW(),
                               Payee = EXCLUDED.Payee, Used_In = EXCLUDED.Used_In""", (source, target, action_now(), json.dumps(found[source]), json.dumps(used)))
        conn.commit()
        return {"merged": source, "into": target, "transactions": len(moved)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def merged_names(cur, ids: list[int]) -> dict[int, str]:
    cur.execute("SELECT to_regclass('merged_payees')")
    if cur.fetchone()[0] is None:
        return {}
    cur.execute("SELECT Payees_Id, Payee ->> 'payees_name' FROM Merged_Payees WHERE Payees_Id = ANY(%s)", (ids,))
    return dict(cur.fetchall())


def bring_back(cur, action_id: str) -> None:
    """Part of undoing an action: the payees it merged away exist again, with their rules and recurring templates. The undo itself gives them
    their transactions."""
    cur.execute("SELECT to_regclass('merged_payees')")
    if cur.fetchone()[0] is None:
        return
    cur.execute("""SELECT Payees_Id, Into_Id, Payee, Used_In FROM Merged_Payees m WHERE Action_Id = %s
                   AND NOT EXISTS (SELECT 1 FROM Payees p WHERE p.Payees_Id = m.Payees_Id OR p.Payees_Name = m.Payee ->> 'payees_name')""", (action_id,))
    found = cur.fetchall()
    if found:
        from database.owed import _ensure_tables as _ensure_owed
        _ensure_owed(cur)
    for payee, into, row, used in found:
        cur.execute("""INSERT INTO Payees (Payees_Id, Payees_Name, Categories_Id_Default, Notes, Track_For_News)
                       VALUES (%s, %s, (SELECT Categories_Id FROM Categories WHERE Categories_Id = %s), %s, %s)""",
                    (payee, row["payees_name"], row.get("categories_id_default"), row.get("notes"), row.get("track_for_news")))
        for table, key in _USES.items():
            cur.execute(f"UPDATE {table} SET Payees_Id = %s WHERE {key} = ANY(%s) AND Payees_Id = %s", (payee, used.get(table) or [], into))
        cur.execute("DELETE FROM Merged_Payees WHERE Payees_Id = %s", (payee,))
