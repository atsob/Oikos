"""Labels: a second way to group transactions, next to the category — a trip, a renovation, a person.

A label's id is kept in `Labels_Ids` (an integer array, NULL for none) on the transaction, for the whole of it, or on one of its splits, for that part only.
Being columns of those rows, they are recorded by the change history (database/change_log.py) and come back with an undo or a recovery like any other field.
The report counts each split once per label: its own labels and its transaction's. Transfers move money rather than spend it, so they are listed but not
added up. Amounts are in EUR at the latest rate, as in the other spending reports.
A label on something you own (a car, a home) also shows what was paid with its purchase, which is a transfer into its account, and what it is worth now.
"""
from __future__ import annotations

from datetime import date

from database import connection as db      # by module: connection.py itself reads SCHEMA from here while it starts

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS Labels (
        Labels_Id   SERIAL PRIMARY KEY,
        Labels_Name VARCHAR(80) NOT NULL,
        Notes       TEXT,
        Is_Active   BOOLEAN NOT NULL DEFAULT TRUE,
        Created_At  TIMESTAMPTZ NOT NULL DEFAULT now()
    )""",
    "CREATE UNIQUE INDEX IF NOT EXISTS uq_labels_name ON Labels (LOWER(Labels_Name))",
    "ALTER TABLE Transactions ADD COLUMN IF NOT EXISTS Labels_Ids INTEGER[]",
    "ALTER TABLE Splits ADD COLUMN IF NOT EXISTS Labels_Ids INTEGER[]",
    # a recurring template's labels go on every entry made from it
    "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Labels_Ids INTEGER[]",
    "ALTER TABLE Recurring_Template_Splits ADD COLUMN IF NOT EXISTS Labels_Ids INTEGER[]",
    # the labels a linked entry got from its template, taken off again by "Not the same"
    "ALTER TABLE Recurring_Matches ADD COLUMN IF NOT EXISTS Labels_Added INTEGER[]",
    "CREATE INDEX IF NOT EXISTS idx_transactions_labels ON Transactions (Transactions_Id) WHERE Labels_Ids IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_splits_labels ON Splits (Transactions_Id) WHERE Labels_Ids IS NOT NULL",
]

# A transaction (alias t) that carries label %(label_id)s, itself or on one of its splits
HAS_LABEL = """(%(label_id)s = ANY(t.Labels_Ids) OR EXISTS (SELECT 1 FROM Splits ls WHERE ls.Transactions_Id = t.Transactions_Id AND %(label_id)s = ANY(ls.Labels_Ids)))"""


def marks(tx_ids: list[int]) -> dict[int, tuple[list[str], int]]:
    """For a list of transactions: the names of the labels on each (its splits' included) and how many files are attached to it. Those with neither are left out."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH x AS (SELECT Transactions_Id AS tx, unnest(Labels_Ids) AS id FROM Transactions WHERE Transactions_Id = ANY(%(ids)s) AND Labels_Ids IS NOT NULL
                       UNION SELECT Transactions_Id, unnest(Labels_Ids) FROM Splits WHERE Transactions_Id = ANY(%(ids)s) AND Labels_Ids IS NOT NULL)
            SELECT x.tx, array_agg(l.Labels_Name::text ORDER BY l.Labels_Name), 0 FROM x JOIN Labels l ON l.Labels_Id = x.id GROUP BY x.tx
            UNION ALL SELECT Transactions_Id, '{}', COUNT(*) FROM Attachments WHERE Transactions_Id = ANY(%(ids)s) GROUP BY Transactions_Id""", {"ids": tx_ids})
        out: dict[int, tuple[list[str], int]] = {}
        for tx, names, files in cur.fetchall():
            had = out.get(tx, ([], 0))
            out[tx] = (had[0] + names, had[1] + files)
        return out


def clean(cur, ids) -> list[int] | None:
    """The ids that are labels, each once and in order; None for none, so "no labels" is always stored the same way."""
    try:
        want = sorted({int(i) for i in (ids or [])})
    except (TypeError, ValueError):
        raise ValueError("Unreadable labels")
    if not want:
        return None
    cur.execute("SELECT Labels_Id FROM Labels WHERE Labels_Id = ANY(%s) ORDER BY Labels_Id", (want,))
    return [r[0] for r in cur.fetchall()] or None


def for_new_splits(cur, tx_id: int, splits: list[dict]) -> list[list[int] | None]:
    """The labels for the splits about to replace a transaction's: what each one says (`labels_ids`), else — a caller that knows nothing of labels — those of the
    split it replaces, matched by position and category. Call it before the old ones are deleted."""
    cur.execute("SELECT Categories_Id, Labels_Ids FROM Splits WHERE Transactions_Id = %s ORDER BY Splits_Id", (tx_id,))
    old = cur.fetchall()
    out = []
    for i, sp in enumerate(splits):
        if "labels_ids" in sp:
            out.append(clean(cur, sp["labels_ids"]))
        else:
            out.append(old[i][1] if i < len(old) and old[i][0] == (sp.get("categories_id") or None) else None)
    return out


def list_labels() -> list[dict]:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH used AS (
                SELECT x.id, COUNT(DISTINCT x.tx) AS n FROM (
                    SELECT unnest(Labels_Ids) AS id, Transactions_Id AS tx FROM Transactions WHERE Labels_Ids IS NOT NULL
                    UNION ALL SELECT unnest(Labels_Ids), Transactions_Id FROM Splits WHERE Labels_Ids IS NOT NULL) x GROUP BY x.id)
            SELECT l.Labels_Id, l.Labels_Name, l.Notes, l.Is_Active, COALESCE(u.n, 0) FROM Labels l LEFT JOIN used u ON u.id = l.Labels_Id
            ORDER BY l.Is_Active DESC, LOWER(l.Labels_Name)""")
        return [dict(zip(("id", "name", "notes", "is_active", "transactions"), r)) for r in cur.fetchall()]


def save(name: str, notes: str | None = None, is_active: bool = True, label_id: int | None = None) -> int:
    name = " ".join(str(name or "").split())
    if not name:
        raise ValueError("A label needs a name.")
    if len(name) > 80:
        raise ValueError("A label's name can have up to 80 characters.")
    notes = (notes or "").strip() or None
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Labels_Id FROM Labels WHERE LOWER(Labels_Name) = LOWER(%s) AND Labels_Id IS DISTINCT FROM %s", (name, label_id))
        if cur.fetchone():
            raise ValueError(f"There is already a label called {name}.")
        if label_id is None:
            cur.execute("INSERT INTO Labels (Labels_Name, Notes, Is_Active) VALUES (%s, %s, %s) RETURNING Labels_Id", (name, notes, is_active))
        else:
            cur.execute("UPDATE Labels SET Labels_Name = %s, Notes = %s, Is_Active = %s WHERE Labels_Id = %s RETURNING Labels_Id", (name, notes, is_active, label_id))
        r = cur.fetchone()
        if r is None:
            raise LookupError("No such label")
        return r[0]


def delete(label_id: int) -> int:
    """Delete a label and take it off everything that carries it. Returns how many rows did."""
    with db.get_db() as conn, conn.cursor() as cur:
        n = 0
        for t in ("Transactions", "Splits"):
            cur.execute(f"UPDATE {t} SET Labels_Ids = NULLIF(array_remove(Labels_Ids, %s), '{{}}') WHERE %s = ANY(Labels_Ids)", (label_id, label_id))
            n += cur.rowcount
        for t in ("Recurring_Templates", "Recurring_Template_Splits"):
            cur.execute(f"UPDATE {t} SET Labels_Ids = NULLIF(array_remove(Labels_Ids, %s), '{{}}') WHERE %s = ANY(Labels_Ids)", (label_id, label_id))
        cur.execute("DELETE FROM Labels WHERE Labels_Id = %s", (label_id,))
        if cur.rowcount == 0:
            raise LookupError("No such label")
        return n


def tag(tx_ids: list[int], add: list[int], remove: list[int]) -> int:
    """Put labels on whole transactions and take others off them (off their splits too). Returns how many transactions changed."""
    conn = db.get_connection()
    try:
        with conn.cursor() as cur:
            add, remove = clean(cur, add) or [], sorted({int(i) for i in remove or []})
            if not add and not remove:
                raise ValueError("Choose a label")
            new = """NULLIF(ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(Labels_Ids, '{}') || %(add)s::int[]) x WHERE x <> ALL(%(remove)s::int[]) ORDER BY x), '{}')"""
            changed = set()
            cur.execute(f"""UPDATE Transactions SET Labels_Ids = {new} WHERE Transactions_Id = ANY(%(ids)s) AND Labels_Ids IS DISTINCT FROM {new}
                            RETURNING Transactions_Id""", {"add": add, "remove": remove, "ids": tx_ids})
            changed |= {r[0] for r in cur.fetchall()}
            if remove:
                cur.execute(f"""UPDATE Splits SET Labels_Ids = {new} WHERE Transactions_Id = ANY(%(ids)s) AND Labels_Ids && %(remove)s::int[]
                                RETURNING Transactions_Id""", {"add": [], "remove": remove, "ids": tx_ids})
                changed |= {r[0] for r in cur.fetchall()}
        conn.commit()
        return len(changed)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# One line per split (or per transaction without any), with the labels it counts for: its own and its transaction's
_LINES = """
    WITH RECURSIVE cat AS (
        SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL SELECT c.Categories_Id, cat.path || ' : ' || c.Categories_Name FROM Categories c JOIN cat ON c.Categories_Id_Parent = cat.Categories_Id),
    fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC),
    lines AS (
        SELECT t.Transactions_Id AS id, t.Date AS date, t.Description AS description, p.Payees_Name AS payee, a.Accounts_Id AS accounts_id,
               a.Accounts_Name AS account, a.Accounts_Type::text AS account_type, cat.path AS category, s.Memo AS memo,
               COALESCE(s.Amount, t.Total_Amount) AS amount, cu.Currencies_ShortName AS currency,
               COALESCE(s.Amount, t.Total_Amount) * CASE WHEN cu.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END AS amount_eur,
               (t.Accounts_Id_Target IS NOT NULL OR t.Transfers_Id IS NOT NULL) AS transfer, t.Transfers_Id AS transfers_id,
               ARRAY(SELECT DISTINCT unnest(COALESCE(t.Labels_Ids, '{}') || COALESCE(s.Labels_Ids, '{}'))) AS labels
        FROM Transactions t
        JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id
        LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
        LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
        LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN cat ON cat.Categories_Id = s.Categories_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE)
          AND (t.Labels_Ids IS NOT NULL OR s.Labels_Ids IS NOT NULL)
          AND (%(from)s::date IS NULL OR t.Date >= %(from)s) AND (%(to)s::date IS NULL OR t.Date <= %(to)s))"""


# Per label that touches an account of something owned: what was put into it (`moved`: purchases less sales), its other entries (`changes`: opening balance,
# depreciation, a new valuation) and the net of the label's lines elsewhere. A transfer counts once, whether one of its sides has the label or both.
_OWNED = _LINES + """,
    tagged AS (SELECT unnest(x.labels) AS label, x.* FROM lines x WHERE x.date <= CURRENT_DATE),
    owned AS (SELECT a.Accounts_Id, CASE WHEN cu.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END AS rate
              FROM Accounts a JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
              WHERE a.Accounts_Type IN ('Real Estate', 'Vehicle', 'Asset')),
    legs AS (SELECT DISTINCT x.label, o.Transactions_Id AS id, o.Accounts_Id AS accounts_id, o.Total_Amount * w.rate AS amount_eur
             FROM tagged x JOIN Transactions o ON o.Transactions_Id = x.id OR o.Transfers_Id = x.transfers_id
             JOIN owned w ON w.Accounts_Id = o.Accounts_Id
             WHERE x.transfer AND NOT COALESCE(o.Is_Draft, FALSE)),
    entries AS (SELECT x.label, x.id, x.accounts_id, x.amount_eur FROM tagged x JOIN owned w ON w.Accounts_Id = x.accounts_id WHERE NOT x.transfer),
    touched AS (SELECT label, accounts_id FROM legs UNION SELECT label, accounts_id FROM entries)
    SELECT l.label AS id,
           COALESCE((SELECT SUM(amount_eur) FROM legs WHERE label = l.label), 0) AS moved,
           COALESCE((SELECT SUM(amount_eur) FROM entries WHERE label = l.label), 0) AS changes,
           COALESCE((SELECT SUM(x.amount_eur) FROM tagged x WHERE x.label = l.label AND NOT x.transfer
                     AND NOT EXISTS (SELECT 1 FROM owned w WHERE w.Accounts_Id = x.accounts_id)), 0) AS elsewhere,
           (SELECT COUNT(*) FROM Transactions t JOIN touched c ON c.accounts_id = t.Accounts_Id AND c.label = l.label
             WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date <= CURRENT_DATE
               AND NOT EXISTS (SELECT 1 FROM legs g WHERE g.label = l.label AND g.id = t.Transactions_Id)
               AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.label = l.label AND e.id = t.Transactions_Id)) AS unlabelled
    FROM (SELECT DISTINCT label FROM touched) l"""


def _rows(cur) -> list[dict]:
    cols = [c[0] for c in cur.description]
    return [{k: (v.isoformat() if isinstance(v, date) else float(v) if hasattr(v, "as_tuple") else v) for k, v in zip(cols, r)} for r in cur.fetchall()]


def report(date_from: str | None = None, date_to: str | None = None) -> list[dict]:
    """Per label: money out, money in and the net up to today, what is dated later, how many transactions, and the first and last date.
    For something owned also `paid_eur`, the money that went out in these dates with its purchase (less a sale), and `value_eur`, its worth today whatever the
    dates: over all dates the two add up to the net. `value_missing` is how many entries of its account lack the label. All three are None for other labels."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(_LINES + """
            SELECT l.Labels_Id AS id, l.Labels_Name AS name, l.Notes AS notes, l.Is_Active AS is_active,
                   COALESCE(SUM(x.amount_eur) FILTER (WHERE x.amount_eur < 0 AND NOT x.transfer AND x.date <= CURRENT_DATE), 0) AS out_eur,
                   COALESCE(SUM(x.amount_eur) FILTER (WHERE x.amount_eur > 0 AND NOT x.transfer AND x.date <= CURRENT_DATE), 0) AS in_eur,
                   COALESCE(SUM(x.amount_eur) FILTER (WHERE NOT x.transfer AND x.date <= CURRENT_DATE), 0) AS net_eur,
                   COALESCE(SUM(x.amount_eur) FILTER (WHERE NOT x.transfer AND x.date > CURRENT_DATE), 0) AS scheduled_eur,
                   COUNT(DISTINCT x.id) FILTER (WHERE NOT x.transfer) AS transactions, COUNT(DISTINCT x.id) FILTER (WHERE x.transfer) AS transfers,
                   MIN(x.date) AS first_date, MAX(x.date) AS last_date
            FROM Labels l LEFT JOIN lines x ON l.Labels_Id = ANY(x.labels)
            GROUP BY l.Labels_Id ORDER BY l.Is_Active DESC, LOWER(l.Labels_Name)""", {"from": date_from or None, "to": date_to or None})
        out = _rows(cur)
        cur.execute("SET LOCAL jit = off")      # compiling this query takes a second, running it a few hundredths
        cur.execute(_OWNED, {"from": None, "to": None})
        ever = {r["id"]: r for r in _rows(cur)}
        within = ever
        if ever and (date_from or date_to):
            cur.execute(_OWNED, {"from": date_from or None, "to": date_to or None})
            within = {r["id"]: r for r in _rows(cur)}
        for r in out:
            own, now = ever.get(r["id"]), within.get(r["id"])
            r["value_eur"] = round(own["moved"] + own["changes"], 2) if own else None
            r["value_missing"] = own["unlabelled"] if own else None
            # in dates in which nothing touched its account, what was paid is the net
            r["paid_eur"] = (round(now["elsewhere"] - now["moved"], 2) if now else r["net_eur"]) if own else None
        return out


def lines(label_id: int, date_from: str | None = None, date_to: str | None = None) -> list[dict]:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(_LINES + " SELECT x.*, x.date > CURRENT_DATE AS scheduled FROM lines x WHERE %(label)s = ANY(x.labels) ORDER BY x.date DESC, x.id DESC",
                    {"from": date_from or None, "to": date_to or None, "label": label_id})
        rows = _rows(cur)
        for r in rows:
            r.pop("labels", None)
            r.pop("transfers_id", None)
        return rows
