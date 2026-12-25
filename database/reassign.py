"""Give many transactions another payee, and many of their splits another category, at once (the window opened from Static Data and the Cash Register).

A payee belongs to a transaction, a category to one of its splits; a transaction without splits counts as one line. Amounts, dates and balances never change."""
from database.connection import get_connection, get_db
from database.margin import ensure_schema, managed_kinds

_CATS = """WITH RECURSIVE cat AS (
        SELECT Categories_Id, Categories_Name::text AS path, ARRAY[Categories_Id] AS up FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL SELECT c.Categories_Id, cat.path || ' : ' || c.Categories_Name, cat.up || c.Categories_Id FROM Categories c JOIN cat ON c.Categories_Id_Parent = cat.Categories_Id)"""


def lines(payee: int | None = None, category: int | None = None, ids: list[int] | None = None) -> list[dict]:
    """One row per split (or per transaction without any), newest first: those of a payee, of a category with everything below it, or of the given transactions.
    `locked`: not to be changed here (a margin account's financing leg, or a transfer with an account that is not the user's)."""
    from api.access import EXTERNAL_ACCOUNT, in_scope_sql, scope_sql
    ensure_schema()
    where = ("t.Payees_Id = %(payee)s" if payee else "s.Categories_Id IN (SELECT Categories_Id FROM cat WHERE %(category)s = ANY(up))" if category
             else "t.Transactions_Id = ANY(%(ids)s)")
    mine = in_scope_sql("t.Accounts_Id_Target")
    with get_db() as conn, conn.cursor() as cur:
        cur.execute(f"""{_CATS}
            SELECT t.Transactions_Id AS id, s.Splits_Id AS split_id, t.Date::text AS date, t.Accounts_Id AS accounts_id, a.Accounts_Name AS account,
                   cu.Currencies_ShortName AS currency, t.Payees_Id AS payees_id, p.Payees_Name AS payee, t.Description AS description,
                   s.Categories_Id AS categories_id, cat.path AS category, s.Memo AS memo, COALESCE(s.Amount, t.Total_Amount)::float8 AS amount,
                   (SELECT COUNT(*) FROM Splits x WHERE x.Transactions_Id = t.Transactions_Id) AS splits,
                   COALESCE(t.Is_Draft, FALSE) AS draft,
                   CASE WHEN t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL THEN NULL WHEN t.Accounts_Id_Target IS NULL OR {mine} THEN COALESCE(o.Accounts_Name, 'Transfer') ELSE '{EXTERNAL_ACCOUNT}' END AS transfer,
                   (EXISTS (SELECT 1 FROM Margin_Legs ml WHERE ml.Transactions_Id = t.Transactions_Id)
                    OR (t.Accounts_Id_Target IS NOT NULL AND NOT {mine})) AS locked
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id
            LEFT JOIN Accounts o ON o.Accounts_Id = t.Accounts_Id_Target
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
            LEFT JOIN cat ON cat.Categories_Id = s.Categories_Id
            WHERE {where} {scope_sql('t.Accounts_Id')}
            ORDER BY t.Date DESC, t.Transactions_Id DESC, s.Splits_Id""", {"payee": payee, "category": category, "ids": ids or []})
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]


def _still_used(cur, payees: list[int], cats: list[int]) -> dict:
    """What would keep using the old payees or categories for new transactions: rules and recurring templates (nothing here changes them)."""
    from api.access import scope_now, scope_sql
    out = {"rules": 0, "templates": 0}
    if scope_now() is None:                                  # the rules are the admin's
        cur.execute("SELECT COUNT(*) FROM Payee_Rules WHERE Payees_Id = ANY(%s) OR Categories_Id = ANY(%s)", (payees, cats))
        out["rules"] = cur.fetchone()[0]
    cur.execute(f"""SELECT COUNT(*) FROM Recurring_Templates r WHERE r.Active {scope_sql('r.Accounts_Id')} AND (r.Payees_Id = ANY(%s)
                    OR EXISTS (SELECT 1 FROM Recurring_Template_Splits x WHERE x.Templates_Id = r.Templates_Id AND x.Categories_Id = ANY(%s)))""", (payees, cats))
    out["templates"] = cur.fetchone()[0]
    return out


def change(ids: list[int], split_ids: list[int], payee: int | None, category: int | None, preview: bool = False) -> dict:
    """Give the transactions `ids` the payee, and the splits `split_ids` of them the category. `preview` does the same and takes it back: the numbers it
    returns are what the change will do."""
    ids, split_ids = sorted({int(i) for i in ids}), sorted({int(i) for i in split_ids})
    if not ids or not (payee or category):
        raise ValueError("Choose transactions, and a new payee or category")
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            for table, value in (("Payees", payee), ("Categories", category)):
                if value:
                    cur.execute(f"SELECT 1 FROM {table} WHERE {table}_Id = %s", (value,))
                    if not cur.fetchone():
                        raise ValueError(f"That {'payee' if table == 'Payees' else 'category'} no longer exists")
            kept = {i for i, kind in managed_kinds(cur, ids).items() if kind == "financing"}
            ids = [i for i in ids if i not in kept]
            out = {"transactions": 0, "other_splits": 0, "other_sides": 0, "splits": 0, "added": 0, "transfers_kept": 0, "managed_kept": len(kept)}
            old_payees, old_cats = [], []
            if payee:
                # Both sides of a transfer have the same payee, as when one is edited in the Cash Register
                cur.execute("""SELECT o.Transactions_Id FROM Transactions t JOIN Transactions o ON o.Transfers_Id = t.Transfers_Id AND o.Transactions_Id <> t.Transactions_Id
                               WHERE t.Transactions_Id = ANY(%s)""", (ids,))
                pairs = {r[0] for r in cur.fetchall()} - set(ids)
                cur.execute("SELECT Transactions_Id, Payees_Id FROM Transactions WHERE Transactions_Id = ANY(%s) AND Payees_Id IS DISTINCT FROM %s FOR UPDATE",
                            (ids + sorted(pairs), payee))
                rows = cur.fetchall()
                changed = [r[0] for r in rows]
                old_payees = sorted({r[1] for r in rows if r[1]})
                cur.execute("UPDATE Transactions SET Payees_Id = %s, embedding = NULL WHERE Transactions_Id = ANY(%s)", (payee, changed))
                cur.execute("UPDATE Splits SET embedding = NULL WHERE Transactions_Id = ANY(%s) AND embedding IS NOT NULL", (changed,))   # read again overnight
                own = [i for i in changed if i not in pairs]
                cur.execute("SELECT COUNT(*) FROM Splits WHERE Transactions_Id = ANY(%s) AND Splits_Id <> ALL(%s)", (own, split_ids))
                out |= {"transactions": len(own), "other_sides": len(changed) - len(own), "other_splits": cur.fetchone()[0]}
            if category:
                cur.execute("""SELECT Splits_Id, Categories_Id FROM Splits WHERE Splits_Id = ANY(%s) AND Transactions_Id = ANY(%s) AND Categories_Id IS DISTINCT FROM %s
                               FOR UPDATE""", (split_ids, ids, category))
                rows = cur.fetchall()
                old_cats = sorted({r[1] for r in rows if r[1]})
                cur.execute("UPDATE Splits SET Categories_Id = %s, embedding = NULL WHERE Splits_Id = ANY(%s)", (category, [r[0] for r in rows]))
                # A transaction without any split gets one for its whole amount; a transfer needs no category
                bare = "NOT EXISTS (SELECT 1 FROM Splits s WHERE s.Transactions_Id = t.Transactions_Id)"
                cur.execute(f"""INSERT INTO Splits (Transactions_Id, Categories_Id, Amount) SELECT t.Transactions_Id, %s, t.Total_Amount FROM Transactions t
                                WHERE t.Transactions_Id = ANY(%s) AND t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL AND {bare}""", (category, ids))
                added = cur.rowcount
                cur.execute(f"""SELECT COUNT(*) FROM Transactions t WHERE t.Transactions_Id = ANY(%s) AND (t.Transfers_Id IS NOT NULL OR t.Accounts_Id_Target IS NOT NULL)
                                AND {bare}""", (ids,))
                out |= {"splits": len(rows) + added, "added": added, "transfers_kept": cur.fetchone()[0]}
            if preview:
                out |= _still_used(cur, old_payees, old_cats)
        if preview:
            conn.rollback()
        else:
            conn.commit()
        return out
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
