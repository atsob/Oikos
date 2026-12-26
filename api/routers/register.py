"""Register API endpoints: transaction list per account + CRUD."""
from fastapi import APIRouter, File, Query, HTTPException, UploadFile
from typing import Optional, Any
from pydantic import BaseModel
import pandas as pd
from database.connection import get_db, get_connection
from database import attachments, crud, labels, reassign
from api.routers.files import delete_file, send_file, take_file
from database.margin import ensure_schema as _margin_schema, managed_sql, refuse_managed, refuse_financing_account
from api.access import in_scope_sql, EXTERNAL_ACCOUNT   # a transfer to an account that is not the user's shows as an external account

router = APIRouter()


def _df_to_list(df: pd.DataFrame) -> list:
    import math
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


def _refresh_balance(cur, *account_ids: int) -> None:
    """Recalculate Accounts_Balance for each account_id, routed by account type.

    Delegates to database.crud.refresh_account_balance so that Pension/Brokerage/
    Other Investment/Margin accounts are always recomputed from Investments
    instead of being overwritten with a Transactions-only sum (which would
    corrupt their balance — see CHANGELOG 2026-09-09).
    """
    crud.refresh_account_balance(cur, *[a for a in account_ids if a is not None])


# What a search text is looked for in: the payee, the description, and the category of any split line.
_MATCHES = """(t.description ILIKE %(search)s OR p.payees_name ILIKE %(search)s
               OR t.transactions_id IN (SELECT ms.transactions_id FROM Splits ms WHERE ms.categories_id = ANY(%(search_cats)s::int[])))"""


def _search_params(text: str) -> dict:
    """The parameters of _MATCHES. A category matches on its full path, as shown in the list: a parent's name finds its subcategories too."""
    like = f"%{text}%"
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH RECURSIVE cat_tree AS (
                SELECT categories_id, categories_name::TEXT AS full_path FROM Categories WHERE categories_id_parent IS NULL
                UNION ALL
                SELECT c.categories_id, ct.full_path || ' : ' || c.categories_name
                FROM Categories c JOIN cat_tree ct ON c.categories_id_parent = ct.categories_id
            )
            SELECT categories_id FROM cat_tree WHERE full_path ILIKE %s
        """, (like,))
        return {"search": like, "search_cats": [row[0] for row in cur.fetchall()]}


# Whitelisted so sort_by can never be interpolated as raw SQL — maps the grid's
# column id to the actual expression to order by. running_balance/status aren't
# included: a running balance is inherently tied to chronological order, and the
# status column has no single backing field (cleared/reconciled/draft combined).
_SORTABLE_COLUMNS = {
    "date": "t.date",
    "payee": "p.payees_name",
    "description": "t.description",
    "category": "ct.full_path",
    "amount": "t.total_amount",
}


@router.get("/transactions")
def get_transactions(
    account_id: int = Query(...),
    from_date: str = Query("2020-01-01"),
    to_date: str = Query("2099-12-31"),
    status: Optional[str] = Query(None),   # 'cleared' | 'uncleared' | None
    search: Optional[str] = Query(None),
    limit: int = Query(200),
    offset: int = Query(0),
    sort_by: Optional[str] = Query(None),
    sort_dir: str = Query("desc"),
    label_id: Optional[int] = Query(None),
):
    """Paginated transaction list with running balance for one account."""
    status_clause = ""
    if status == "cleared":
        status_clause = "AND t.cleared = TRUE"
    elif status == "uncleared":
        status_clause = "AND t.cleared = FALSE"

    search_clause = ""
    search_params = {}
    if search:
        search_clause = f"AND {_MATCHES}"
        search_params = _search_params(search)
    label_clause = f"AND {labels.HAS_LABEL}" if label_id else ""

    _margin_schema()          # the tables the `managed` flag looks at (database/margin.py)
    sort_expr = _SORTABLE_COLUMNS.get(sort_by, "t.date")
    sort_direction = "ASC" if sort_dir == "asc" else "DESC"
    order_clause = f"{sort_expr} {sort_direction}, t.transactions_id {sort_direction}"

    query = f"""
        WITH RECURSIVE cat_tree AS (
            SELECT categories_id, categories_name::TEXT AS full_path, categories_id_parent
            FROM Categories WHERE categories_id_parent IS NULL
            UNION ALL
            SELECT c.categories_id, ct.full_path || ' : ' || c.categories_name, c.categories_id_parent
            FROM Categories c JOIN cat_tree ct ON c.categories_id_parent = ct.categories_id
        ),
        all_txns AS (
            -- Drafts contribute 0 here, not their own amount: Accounts_Balance (the anchor
            -- this running balance is offset from, below) is itself computed from confirmed
            -- transactions only (see _refresh_balance), so a draft row must leave the
            -- running total exactly as it was after the last confirmed transaction, not
            -- shift it by the draft's own amount.
            SELECT transactions_id,
                   SUM(CASE WHEN is_draft THEN 0 ELSE total_amount END) OVER (
                       ORDER BY date ASC, transactions_id ASC
                       ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                   ) AS cumulative_total,
                   SUM(CASE WHEN is_draft THEN 0 ELSE total_amount END) OVER () AS grand_total
            FROM Transactions
            WHERE accounts_id = %(account_id)s
        ),
        account_info AS (
            SELECT accounts_balance FROM Accounts WHERE accounts_id = %(account_id)s
        ),
        split_agg AS (
            SELECT
                s.transactions_id,
                COUNT(*) AS split_count,
                (ARRAY_AGG(s.categories_id ORDER BY s.splits_id))[1] AS categories_id,
                (ARRAY_AGG(s.memo ORDER BY s.splits_id))[1] AS memo,
                JSON_AGG(
                    JSON_BUILD_OBJECT('category', sct.full_path, 'amount', s.amount)
                    ORDER BY s.splits_id
                )::text AS splits_detail
            FROM Splits s
            -- Scoped to this account/date range instead of aggregating every split in the
            -- database on every request — this CTE previously had no WHERE clause at all,
            -- so it recomputed JSON_AGG over the whole Splits table regardless of which
            -- account or page was being viewed (the single biggest cost in this query).
            JOIN Transactions st ON st.transactions_id = s.transactions_id
                AND st.accounts_id = %(account_id)s
                AND st.date BETWEEN %(from_date)s AND %(to_date)s
            LEFT JOIN cat_tree sct ON sct.categories_id = s.categories_id
            GROUP BY s.transactions_id
        )
        SELECT
            t.transactions_id AS id,
            t.date::text AS date,
            t.description AS description,
            t.total_amount AS amount,
            t.cleared AS cleared,
            t.reconciled AS reconciled,
            t.is_draft AS is_draft,
            t.payees_id AS payees_id,
            t.accounts_id_target AS accounts_id_target,
            t.transfers_id AS transfers_id,
            sa.memo AS memo,
            p.payees_name AS payee,
            ct.full_path AS category,
            COALESCE(sa.split_count, 0) AS split_count,
            sa.splits_detail AS splits,
            CASE WHEN t.accounts_id_target IS NULL OR {in_scope_sql('t.accounts_id_target')} THEN ta.accounts_name ELSE '{EXTERNAL_ACCOUNT}' END AS target_account,
            (t.accounts_id_target IS NOT NULL AND NOT {in_scope_sql('t.accounts_id_target')}) AS external_transfer,
            {managed_sql('t')} AS managed,
            (ai.accounts_balance - at2.grand_total + at2.cumulative_total) AS running_balance
        FROM Transactions t
        JOIN all_txns at2 ON at2.transactions_id = t.transactions_id
        CROSS JOIN account_info ai
        LEFT JOIN Payees p ON t.payees_id = p.payees_id
        LEFT JOIN split_agg sa ON sa.transactions_id = t.transactions_id
        LEFT JOIN cat_tree ct ON ct.categories_id = sa.categories_id
        LEFT JOIN Accounts ta ON t.accounts_id_target = ta.accounts_id
        WHERE t.accounts_id = %(account_id)s
          AND t.date BETWEEN %(from_date)s AND %(to_date)s
          {status_clause}
          {search_clause}
          {label_clause}
        ORDER BY {order_clause}
        LIMIT %(limit)s OFFSET %(offset)s
    """
    params = {
        "account_id": account_id,
        "from_date": from_date,
        "to_date": to_date,
        "limit": limit,
        "offset": offset,
        "label_id": label_id,
    }
    params.update(search_params)

    with get_db() as conn:
        df = pd.read_sql(query, conn, params=params)

    if "splits" in df.columns:
        import json as _json
        df["splits"] = df["splits"].apply(lambda x: _json.loads(x) if isinstance(x, str) else [])
        extras = labels.marks([int(i) for i in df["id"]])          # looked up for this page's rows only: worked out in the query, it is done for the whole account
        df["labels"] = [extras.get(int(i), ([], 0))[0] for i in df["id"]]
        df["files"] = [extras.get(int(i), ([], 0))[1] for i in df["id"]]

    # Total count for pagination
    count_query = f"""
        SELECT COUNT(*) AS total
        FROM Transactions t
        LEFT JOIN Payees p ON t.payees_id = p.payees_id
        WHERE t.accounts_id = %(account_id)s
          AND t.date BETWEEN %(from_date)s AND %(to_date)s
          {status_clause}
          {search_clause}
          {label_clause}
    """
    count_params = {k: v for k, v in params.items() if k in ("account_id", "from_date", "to_date", "label_id")}
    count_params.update(search_params)

    with get_db() as conn:
        total = pd.read_sql(count_query, conn, params=count_params).iloc[0]["total"]

    return {"total": int(total), "transactions": _df_to_list(df)}


@router.get("/transactions/ids")
def get_transaction_ids(
    account_id: int = Query(...),
    from_date: str = Query("2020-01-01"),
    to_date: str = Query("2099-12-31"),
    status: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    label_id: Optional[int] = Query(None),
):
    """All Transactions_Id matching the same filters as GET /transactions, with no
    limit/offset — backs "Select all N filtered" for the Infinite Row Model grid,
    which (unlike the Client-Side Row Model used elsewhere) can't select rows it
    hasn't loaded, so the ids have to come from the server instead of the grid.
    """
    status_clause = ""
    if status == "cleared":
        status_clause = "AND t.cleared = TRUE"
    elif status == "uncleared":
        status_clause = "AND t.cleared = FALSE"

    search_clause = ""
    params = {"account_id": account_id, "from_date": from_date, "to_date": to_date, "label_id": label_id}
    label_clause = f"AND {labels.HAS_LABEL}" if label_id else ""
    if search:
        search_clause = f"AND {_MATCHES}"
        params.update(_search_params(search))

    query = f"""
        SELECT t.transactions_id
        FROM Transactions t
        LEFT JOIN Payees p ON t.payees_id = p.payees_id
        WHERE t.accounts_id = %(account_id)s
          AND t.date BETWEEN %(from_date)s AND %(to_date)s
          {status_clause}
          {search_clause}
          {label_clause}
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params=params)
    return {"ids": df["transactions_id"].tolist()}


class TransactionIn(BaseModel):
    accounts_id: int
    date: str
    description: Optional[str] = None
    total_amount: float
    payees_id: Optional[int] = None
    categories_id: Optional[int] = None
    memo: Optional[str] = None
    cleared: bool = False
    reconciled: bool = False
    is_draft: bool = False
    accounts_id_target: Optional[int] = None
    labels_ids: Optional[list[int]] = None


@router.post("/transactions")
def create_transaction(tx: TransactionIn):
    refuse_financing_account(tx.accounts_id, tx.accounts_id_target)
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Transactions
                (Accounts_Id, Date, Description, Total_Amount, Payees_Id,
                 Cleared, Reconciled, Is_Draft, Accounts_Id_Target, Labels_Ids)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING Transactions_Id
        """, (tx.accounts_id, tx.date, tx.description, tx.total_amount,
              tx.payees_id, tx.cleared, tx.reconciled, tx.is_draft, tx.accounts_id_target, labels.clean(cur, tx.labels_ids)))
        tx_id = cur.fetchone()[0]
        if tx.categories_id is not None or tx.memo is not None:
            cur.execute("""
                INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo)
                VALUES (%s, %s, %s, %s)
            """, (tx_id, tx.categories_id, tx.total_amount, tx.memo))
        # Create mirror leg for transfers
        if tx.accounts_id_target:
            cur.execute("SELECT nextval('transfers_id_seq')")
            shared_tid = cur.fetchone()[0]
            cur.execute("""
                INSERT INTO Transactions
                    (Accounts_Id, Date, Description, Total_Amount, Payees_Id, Cleared, Reconciled, Is_Draft,
                     Accounts_Id_Target, Transfers_Id)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """, (tx.accounts_id_target, tx.date, tx.description, -float(tx.total_amount or 0),
                  tx.payees_id, tx.cleared, tx.reconciled, tx.is_draft, tx.accounts_id, shared_tid))
            cur.execute("UPDATE Transactions SET Transfers_Id = %s WHERE Transactions_Id = %s", (shared_tid, tx_id))
        if not tx.is_draft:
            _refresh_balance(cur, tx.accounts_id, tx.accounts_id_target)
        conn.commit()
        return {"id": tx_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/transactions/{tx_id}")
def get_transaction(tx_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            SELECT t.transactions_id AS id,
                   t.accounts_id,
                   t.date::text AS date,
                   t.description,
                   t.total_amount,
                   t.payees_id,
                   t.is_draft,
                   t.cleared,
                   t.reconciled,
                   t.accounts_id_target AS transfer_account_id,
                   t.labels_ids
            FROM Transactions t
            WHERE t.transactions_id = %s
        """, (tx_id,))
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "Transaction not found")
        cols = [d[0] for d in cur.description]
        return dict(zip(cols, row))
    finally:
        conn.close()


@router.put("/transactions/{tx_id}")
def update_transaction(tx_id: int, data: dict[str, Any]):
    tx_allowed = {"date", "description", "total_amount", "payees_id", "cleared", "reconciled", "is_draft", "accounts_id_target", "labels_ids"}
    tx_updates = {k: v for k, v in data.items() if k in tx_allowed}
    split_updates = {k: v for k, v in data.items() if k in {"categories_id", "memo"}}

    if not tx_updates and not split_updates:
        raise HTTPException(400, "No valid fields to update")
    refuse_managed([tx_id], set(tx_updates) | set(split_updates))      # a margin leg: only its flags (and a cash leg's payee / category) can change here
    conn = get_connection()
    try:
        cur = conn.cursor()
        # Fetch current state of this transaction
        cur.execute("""
            SELECT Transfers_Id, Accounts_Id, Accounts_Id_Target, Total_Amount_Target
            FROM Transactions WHERE Transactions_Id = %s
        """, (tx_id,))
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "Transaction not found")
        group_tid, src_account_id, old_target_id, old_total_amount_target = row
        # Resolve the actual paired transaction using the shared Transfers_Id group key
        paired_id = None
        if group_tid:
            cur.execute(
                "SELECT Transactions_Id FROM Transactions WHERE Transfers_Id = %s AND Transactions_Id != %s LIMIT 1",
                (group_tid, tx_id),
            )
            prow = cur.fetchone()
            paired_id = prow[0] if prow else None

        # Update the main transaction
        if "labels_ids" in tx_updates:
            tx_updates["labels_ids"] = labels.clean(cur, tx_updates["labels_ids"])
        if tx_updates:
            set_clause = ", ".join(f"{k} = %s" for k in tx_updates)
            cur.execute(f"UPDATE Transactions SET {set_clause} WHERE Transactions_Id = %s",
                        list(tx_updates.values()) + [tx_id])

        if split_updates:
            cur.execute("SELECT splits_id FROM Splits WHERE Transactions_Id = %s ORDER BY splits_id LIMIT 1", (tx_id,))
            srow = cur.fetchone()
            if srow:
                set_clause = ", ".join(f"{k} = %s" for k in split_updates)
                cur.execute(f"UPDATE Splits SET {set_clause} WHERE splits_id = %s",
                            list(split_updates.values()) + [srow[0]])
            else:
                cur.execute("INSERT INTO Splits (Transactions_Id, Categories_Id, Memo) VALUES (%s, %s, %s)",
                            (tx_id, split_updates.get("categories_id"), split_updates.get("memo")))

        # Re-read current state after update to get effective accounts_id_target
        new_target_id = tx_updates.get("accounts_id_target", old_target_id)

        if paired_id:
            if new_target_id is None:
                # Transfer target removed — delete the mirror leg
                cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (paired_id,))
                cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (paired_id,))
                cur.execute("UPDATE Transactions SET Transfers_Id = NULL WHERE Transactions_Id = %s", (tx_id,))
            else:
                # Mirror existing paired leg
                mirror = {}
                for k in ("date", "description", "payees_id", "cleared", "reconciled", "is_draft"):
                    if k in tx_updates:
                        mirror[k] = tx_updates[k]
                if "total_amount" in tx_updates:
                    mirror["total_amount"] = -float(tx_updates["total_amount"])
                if "accounts_id_target" in tx_updates and int(new_target_id) != (old_target_id or 0):
                    mirror["accounts_id"] = int(new_target_id)
                    mirror["accounts_id_target"] = src_account_id
                if mirror:
                    set_clause = ", ".join(f"{k} = %s" for k in mirror)
                    cur.execute(f"UPDATE Transactions SET {set_clause} WHERE Transactions_Id = %s",
                                list(mirror.values()) + [paired_id])
        elif new_target_id and old_total_amount_target is None:
            # No existing mirror but transfer target just set — create mirror leg.
            # Gated on Total_Amount_Target IS NULL: a row that already has it set
            # is a single-row transfer (e.g. an investment's linked cash leg, see
            # api/routers/investments.py _upsert_cash_transaction) that already
            # carries both sides on its own — its Accounts_Id_Target being set
            # doesn't mean "the user just requested a transfer," it means "this is
            # already a complete transfer." Without this gate, simply opening one
            # of these in the Cash Register edit modal and saving — even with no
            # actual change — looked exactly like "no mirror exists yet, but a
            # target is set," spawning a spurious duplicate leg on every save.
            cur.execute("""
                SELECT Date, Description, Total_Amount, Payees_Id, Cleared, Reconciled, Is_Draft
                FROM Transactions WHERE Transactions_Id = %s
            """, (tx_id,))
            tx_row = cur.fetchone()
            if tx_row:
                t_date, t_desc, t_amt, t_payees_id, t_cleared, t_reconciled, t_draft = tx_row
                cur.execute("SELECT nextval('transfers_id_seq')")
                shared_tid = cur.fetchone()[0]
                cur.execute("""
                    INSERT INTO Transactions
                        (Accounts_Id, Date, Description, Total_Amount, Payees_Id, Cleared, Reconciled, Is_Draft,
                         Accounts_Id_Target, Transfers_Id)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """, (new_target_id, t_date, t_desc, -float(t_amt or 0),
                      t_payees_id, t_cleared, t_reconciled, t_draft, src_account_id, shared_tid))
                cur.execute("UPDATE Transactions SET Transfers_Id = %s WHERE Transactions_Id = %s", (shared_tid, tx_id))

        # Refresh balance for all accounts that may have been touched
        new_src = tx_updates.get("accounts_id", src_account_id)
        _refresh_balance(cur, src_account_id, new_src, old_target_id, new_target_id)
        conn.commit()
        return {"updated": tx_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/transactions/{tx_id}/splits")
def get_splits(tx_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            WITH RECURSIVE cat_tree AS (
                SELECT categories_id, categories_name::TEXT AS full_path, categories_id_parent
                FROM Categories WHERE categories_id_parent IS NULL
                UNION ALL
                SELECT c.categories_id, ct.full_path || ' : ' || c.categories_name, c.categories_id_parent
                FROM Categories c JOIN cat_tree ct ON c.categories_id_parent = ct.categories_id
            )
            SELECT s.splits_id AS id, s.categories_id, ct.full_path AS category,
                   s.amount, s.memo, s.labels_ids
            FROM Splits s
            LEFT JOIN cat_tree ct ON ct.categories_id = s.categories_id
            WHERE s.transactions_id = %(tx_id)s
            ORDER BY s.splits_id
        """, conn, params={"tx_id": tx_id})
    return _df_to_list(df)


@router.put("/transactions/{tx_id}/splits")
def upsert_splits(tx_id: int, splits: list[dict]):
    refuse_managed([tx_id], {"splits"})
    conn = get_connection()
    try:
        cur = conn.cursor()
        # A non-transfer, non-draft transaction must end up with at least one
        # categorized split — otherwise it'd silently fall out of every spending
        # report. Transfers move money rather than categorize it, and drafts are
        # explicitly pending review, so both are exempt. So is a change in the value of
        # an asset (Asset Values, Balance Adjustment): it is neither income nor spending.
        cur.execute("""SELECT t.Transfers_Id, t.Accounts_Id_Target, t.Is_Draft,
                              a.Accounts_Type IN ('Real Estate','Vehicle','Asset','Liability')
                       FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
                       WHERE t.Transactions_Id = %s""", (tx_id,))
        row = cur.fetchone()
        is_transfer = row is not None and (row[0] is not None or row[1] is not None)
        is_draft = row is not None and bool(row[2])
        is_asset = row is not None and bool(row[3])
        if not is_transfer and not is_draft and not is_asset and not any(sp.get("categories_id") is not None for sp in splits):
            raise HTTPException(400, "Choose a category before saving — only transfers can be left uncategorized")

        # Delete existing splits and re-insert
        tags = labels.for_new_splits(cur, tx_id, splits)
        cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
        for sp, tag in zip(splits, tags):
            cur.execute(
                "INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids) VALUES (%s, %s, %s, %s, %s)",
                (tx_id, sp.get("categories_id"), sp.get("amount"), sp.get("memo"), tag)
            )
        conn.commit()
        return {"updated": tx_id}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/transactions/delete-preview")
def preview_delete_transactions(data: dict):
    """What deleting these rows takes with it — the other side of a transfer — and the balances after, for the question asked first."""
    from database.change_log import delete_preview
    return delete_preview("transactions", [int(i) for i in (data.get("ids") or [])])


@router.post("/transactions/batch-delete")
def batch_delete_transactions(data: dict):
    """Delete several Transactions rows at once (Cash Register / Investments-Cash
    row selection). Mirrors delete_transaction below per row, batched: a transfer's
    paired leg is deleted alongside it and marked handled so selecting both legs of
    the same transfer doesn't try to delete either one twice. A row still referenced
    by Investments.Transactions_Id is skipped (deleting it directly would hit that
    FK's default RESTRICT) rather than failing the whole batch.
    """
    ids = [int(i) for i in (data.get("ids") or [])]
    if not ids:
        raise HTTPException(400, "ids required")
    refuse_managed(ids)

    conn = get_connection()
    try:
        cur = conn.cursor()
        handled: set[int] = set()
        skipped: list[dict] = []
        touched_accounts: set[int] = set()

        for tx_id in ids:
            if tx_id in handled:
                continue

            cur.execute("SELECT 1 FROM Investments WHERE Transactions_Id = %s", (tx_id,))
            if cur.fetchone():
                skipped.append({"id": tx_id, "reason": "Linked to an investment transaction — delete it from Investments → Transactions instead."})
                continue

            cur.execute("SELECT Transfers_Id FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
            row = cur.fetchone()
            if row is None:
                continue
            group_tid = row[0]

            paired_id = None
            if group_tid:
                cur.execute(
                    "SELECT Transactions_Id FROM Transactions WHERE Transfers_Id = %s AND Transactions_Id != %s LIMIT 1",
                    (group_tid, tx_id),
                )
                prow = cur.fetchone()
                paired_id = prow[0] if prow else None
            if paired_id:
                cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (paired_id,))
                cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (paired_id,))
                handled.add(paired_id)

            cur.execute("SELECT Accounts_Id, Accounts_Id_Target FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
            tx_acc_row = cur.fetchone()
            touched_accounts.update(a for a in (tx_acc_row or []) if a is not None)

            cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
            cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
            handled.add(tx_id)

        if touched_accounts:
            _refresh_balance(cur, *touched_accounts)

        conn.commit()
        return {"deleted": len(handled), "skipped": skipped}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/transactions/batch-cleared")
def batch_set_cleared(data: dict):
    """Mark several Transactions rows cleared or uncleared at once. Unclearing also drops Reconciled: a transaction the
    bank has not booked cannot be reconciled. Only these rows change — a transfer's other leg keeps its own flags, as it
    does when one leg is edited. The flags do not change balances, so none are recalculated."""
    ids = [int(i) for i in (data.get("ids") or [])]
    if not ids or "cleared" not in data:
        raise HTTPException(400, "ids and cleared are required")
    cleared = bool(data["cleared"])
    conn = get_connection()
    try:
        cur = conn.cursor()
        if cleared:
            cur.execute("UPDATE Transactions SET Cleared = TRUE WHERE Transactions_Id = ANY(%s) AND NOT Cleared", (ids,))
        else:
            cur.execute("UPDATE Transactions SET Cleared = FALSE, Reconciled = FALSE "
                        "WHERE Transactions_Id = ANY(%s) AND (Cleared OR Reconciled)", (ids,))
        changed = cur.rowcount
        conn.commit()
        return {"changed": changed}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/transactions/batch-labels")
def batch_labels(data: dict):
    """Put labels on several transactions at once, or take them off. Balances do not change."""
    ids = [int(i) for i in (data.get("ids") or [])]
    if not ids:
        raise HTTPException(400, "ids required")
    try:
        return {"changed": labels.tag(ids, data.get("add") or [], data.get("remove") or [])}
    except ValueError as e:
        raise HTTPException(400, str(e))


# Another payee or category for many transactions at once (database/reassign.py)
@router.post("/transactions/lines")
def transaction_lines(data: dict):
    """The splits of a payee, of a category (everything below it included), or of the given transactions."""
    ids = [int(i) for i in (data.get("ids") or [])]
    payee, category = data.get("payees_id"), data.get("categories_id")
    if not (ids or payee or category):
        raise HTTPException(400, "ids, payees_id or categories_id required")
    return reassign.lines(payee and int(payee), category and int(category), ids)


@router.post("/transactions/batch-reassign")
def batch_reassign(data: dict):
    """Give transactions another payee and their chosen splits another category. preview: only say what it would do."""
    try:
        return reassign.change(data.get("ids") or [], data.get("splits") or [], data.get("payees_id"), data.get("categories_id"), bool(data.get("preview")))
    except ValueError as e:
        raise HTTPException(400, str(e))


# Receipts (database/attachments.py)
@router.get("/transactions/{tx_id}/attachments")
def list_attachments(tx_id: int):
    return attachments.listing("transaction", tx_id)


@router.post("/transactions/{tx_id}/attachments")
async def add_attachment(tx_id: int, file: UploadFile = File(...)):
    return await take_file("transaction", tx_id, file)


@router.get("/transactions/{tx_id}/attachments/{attachment_id}")
def open_attachment(tx_id: int, attachment_id: int):
    return send_file("transaction", tx_id, attachment_id)


@router.delete("/transactions/{tx_id}/attachments/{attachment_id}")
def delete_attachment(tx_id: int, attachment_id: int):
    return delete_file("transaction", tx_id, attachment_id)


@router.post("/transactions/batch-move")
def batch_move_transactions(data: dict):
    """Move several Transactions rows to a different account at once. For a transfer
    leg, only the selected leg's own Accounts_Id moves — the other leg's
    Accounts_Id_Target (its "Transfer To" display) is updated to match so it still
    correctly names where the money went; the moved leg's own Accounts_Id_Target is
    untouched since the other side hasn't moved.
    """
    ids = [int(i) for i in (data.get("ids") or [])]
    new_accounts_id = data.get("accounts_id")
    if not ids or not new_accounts_id:
        raise HTTPException(400, "ids and accounts_id are required")
    new_accounts_id = int(new_accounts_id)
    refuse_managed(ids)
    refuse_financing_account(new_accounts_id)

    conn = get_connection()
    try:
        cur = conn.cursor()
        touched_accounts: set[int] = set()
        moved = 0

        for tx_id in ids:
            cur.execute("SELECT Accounts_Id, Transfers_Id FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
            row = cur.fetchone()
            if row is None:
                continue
            old_accounts_id, transfers_id = row
            if old_accounts_id == new_accounts_id:
                continue

            cur.execute("UPDATE Transactions SET Accounts_Id = %s WHERE Transactions_Id = %s", (new_accounts_id, tx_id))
            touched_accounts.add(old_accounts_id)
            touched_accounts.add(new_accounts_id)

            if transfers_id:
                cur.execute(
                    "UPDATE Transactions SET Accounts_Id_Target = %s WHERE Transfers_Id = %s AND Transactions_Id != %s",
                    (new_accounts_id, transfers_id, tx_id),
                )

            moved += 1

        if touched_accounts:
            _refresh_balance(cur, *touched_accounts)

        conn.commit()
        return {"moved": moved}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/transactions/{tx_id}")
def delete_transaction(tx_id: int):
    refuse_managed([tx_id])
    conn = get_connection()
    try:
        cur = conn.cursor()
        # Find paired transfer transaction (if any)
        cur.execute("SELECT Transfers_Id FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "Transaction not found")
        group_tid = row[0]
        # Resolve actual paired leg via shared group key
        paired_id = None
        if group_tid:
            cur.execute(
                "SELECT Transactions_Id FROM Transactions WHERE Transfers_Id = %s AND Transactions_Id != %s LIMIT 1",
                (group_tid, tx_id),
            )
            prow = cur.fetchone()
            paired_id = prow[0] if prow else None
        # Delete paired leg first (to avoid FK issues with Transfers_Id)
        if paired_id:
            cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (paired_id,))
            cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (paired_id,))
        # Collect affected accounts before deletion
        cur.execute(
            "SELECT Accounts_Id, Accounts_Id_Target FROM Transactions WHERE Transactions_Id = %s", (tx_id,)
        )
        tx_acc_row = cur.fetchone()
        affected_accounts = list(tx_acc_row) if tx_acc_row else []

        # Delete the requested transaction
        cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
        cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
        _refresh_balance(cur, *affected_accounts)
        conn.commit()
        return {"deleted": tx_id, "paired_deleted": paired_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/transfers")
def create_transfer(data: dict):
    """Create a paired transfer between two accounts (two linked transactions)."""
    from_account = data.get("from_account_id")
    to_account = data.get("to_account_id")
    date = data.get("date")
    amount = data.get("amount")
    description = data.get("description")
    cleared = data.get("cleared", False)
    reconciled = data.get("reconciled", False)
    is_draft = data.get("is_draft", False)
    payees_id = data.get("payees_id")

    if not from_account or not to_account or not date or amount is None:
        raise HTTPException(400, "from_account_id, to_account_id, date and amount are required")
    refuse_financing_account(from_account, to_account)

    conn = get_connection()
    try:
        cur = conn.cursor()
        # Get a shared transfer group ID
        cur.execute("SELECT nextval('transfers_id_seq')")
        shared_tid = cur.fetchone()[0]

        # Outflow from source account (negative)
        cur.execute("""
            INSERT INTO Transactions
                (Accounts_Id, Date, Description, Total_Amount, Payees_Id, Cleared, Reconciled, Is_Draft, Accounts_Id_Target, Transfers_Id, Labels_Ids)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING Transactions_Id
        """, (from_account, date, description, -abs(amount), payees_id, cleared, reconciled, is_draft, to_account, shared_tid, labels.clean(cur, data.get("labels_ids"))))
        from_id = cur.fetchone()[0]

        # Inflow to target account (positive)
        cur.execute("""
            INSERT INTO Transactions
                (Accounts_Id, Date, Description, Total_Amount, Payees_Id, Cleared, Reconciled, Is_Draft, Accounts_Id_Target, Transfers_Id)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING Transactions_Id
        """, (to_account, date, description, abs(amount), payees_id, cleared, reconciled, is_draft, from_account, shared_tid))
        to_id = cur.fetchone()[0]

        # Both legs carry Accounts_Id_Target, so the balance-maintaining trigger (which
        # predates this two-row transfer model) double-applies the transfer amount to
        # each account — once via the row's own Total_Amount, once via the other row's
        # Accounts_Id_Target branch. An explicit recompute overwrites that with the
        # correct SUM(), same as every other balance-affecting endpoint in this file.
        if not is_draft:
            _refresh_balance(cur, from_account, to_account)
        conn.commit()
        return {"from_id": from_id, "to_id": to_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


def _found(where: str, params: dict, limit: int) -> list:
    query = f"""
        WITH RECURSIVE cat_tree AS (
            SELECT categories_id, categories_name::TEXT AS full_path, categories_id_parent
            FROM Categories WHERE categories_id_parent IS NULL
            UNION ALL
            SELECT c.categories_id, ct.full_path || ' : ' || c.categories_name, c.categories_id_parent
            FROM Categories c JOIN cat_tree ct ON c.categories_id_parent = ct.categories_id
        ),
        first_split AS (
            SELECT DISTINCT ON (transactions_id)
                   transactions_id, categories_id, memo
            FROM Splits
            ORDER BY transactions_id, splits_id
        )
        SELECT
            t.transactions_id AS id,
            t.accounts_id,
            a.accounts_name AS account_name,
            t.date::text AS date,
            t.description,
            t.total_amount AS amount,
            cur.currencies_shortname AS currency,
            p.payees_name AS payee,
            ct.full_path AS category,
            COUNT(*) OVER () AS matches
        FROM Transactions t
        JOIN Accounts a ON a.accounts_id = t.accounts_id
        LEFT JOIN Currencies cur ON a.currencies_id = cur.currencies_id
        LEFT JOIN Payees p ON t.payees_id = p.payees_id
        LEFT JOIN first_split fs ON fs.transactions_id = t.transactions_id
        LEFT JOIN cat_tree ct ON ct.categories_id = fs.categories_id
        WHERE {where}
        ORDER BY t.date DESC, t.transactions_id DESC
        LIMIT %(limit)s
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={**params, "limit": limit or None})
    extras = labels.marks([int(i) for i in df["id"]])
    df["labels"] = [extras.get(int(i), ([], 0))[0] for i in df["id"]]
    return _df_to_list(df)


@router.get("/search")
def search_all_transactions(
    q: str = Query(..., min_length=2),
    limit: int = Query(50, ge=0),
):
    """Full-text search across all accounts and transactions, newest first. limit=0 returns every match;
    `matches` on each row is how many there are in all, also when the list is cut."""
    return _found(_MATCHES, _search_params(q), limit)


# Search in your own words (ai/word_search.py): the first call turns the sentence into filters, the second finds what they match
@router.post("/search/words")
def understand_search(data: dict):
    from ai.word_search import understand
    text = str(data.get("text") or "").strip()
    if len(text) < 2:
        raise HTTPException(400, "Type what you are looking for")
    return understand(text)


@router.post("/search/filtered")
def search_filtered(data: dict):
    from ai.word_search import where
    try:
        sql, params = where(data.get("filters") or {})
        return _found(sql, params, max(0, int(data.get("limit") or 0)))
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "These filters cannot be used")


@router.post("/clear")
def clear_transactions(data: dict):
    """Mark all pending (uncleared, non-draft) transactions up to a date as Cleared."""
    account_id = data.get("account_id")
    up_to_date = data.get("up_to_date")
    if not account_id or not up_to_date:
        raise HTTPException(400, "account_id and up_to_date required")
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            UPDATE Transactions SET Cleared = TRUE
            WHERE Accounts_Id = %s AND Date <= %s AND Cleared = FALSE AND Is_Draft = FALSE
        """, (account_id, up_to_date))
        updated = cur.rowcount
        conn.commit()
        return {"cleared": updated}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/reconcile")
def reconcile_transactions(data: dict):
    """Mark all cleared (non-draft) transactions up to a date as Reconciled."""
    account_id = data.get("account_id")
    up_to_date = data.get("up_to_date")
    if not account_id or not up_to_date:
        raise HTTPException(400, "account_id and up_to_date required")
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            UPDATE Transactions SET Reconciled = TRUE
            WHERE Accounts_Id = %s AND Date <= %s AND Cleared = TRUE AND Reconciled = FALSE AND Is_Draft = FALSE
        """, (account_id, up_to_date))
        updated = cur.rowcount
        conn.commit()
        return {"reconciled": updated}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()
