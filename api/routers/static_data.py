"""Static Data API endpoints: institutions, categories, payees, accounts."""
from fastapi import APIRouter, HTTPException, Query
from typing import Optional
import logging
import math
import pandas as pd
from database.connection import get_db
from api.access import scope_now, scope_sql   # a restricted user's counts, lists and transactions cover only their accounts

log = logging.getLogger(__name__)

router = APIRouter()


def _df(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


@router.get("/institutions")
def get_institutions(search: Optional[str] = Query(None)):
    clause = "AND (LOWER(Institutions_Name) LIKE %(s)s OR LOWER(Institutions_Type::text) LIKE %(s)s)" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT Institutions_Id AS id, Institutions_Name AS name,
                   Institutions_Type AS type, BIC_Code AS bic,
                   Moodys AS moodys, S_P AS sp, Fitch AS fitch,
                   Contact AS contact, Phone AS phone,
                   Email AS email, Website AS website, Notes AS notes,
                   Ratings_Checked::text AS ratings_checked, Ratings_Source AS ratings_source
            FROM Institutions
            WHERE 1=1 {clause}
            ORDER BY Institutions_Name ASC
        """, conn, params=params if params else None)
    return _df(df)


@router.get("/categories")
def get_categories(search: Optional[str] = Query(None)):
    clause = "AND LOWER(ch.Full_Path) LIKE %(s)s" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE CategoryHierarchy AS (
                SELECT Categories_Id, Categories_Name::TEXT AS Full_Path,
                       Categories_Type::TEXT AS Categories_Type,
                       Categories_Id_Parent, 0 AS Level, Exclude_From_Forecast,
                       COALESCE(Seasonal, FALSE) AS Seasonal, COALESCE(Seasonal, FALSE) AS Seasonal_Any
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name,
                       c.Categories_Type::TEXT, c.Categories_Id_Parent, ch.Level + 1, c.Exclude_From_Forecast,
                       COALESCE(c.Seasonal, FALSE), ch.Seasonal_Any OR COALESCE(c.Seasonal, FALSE)
                FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
            ),
            SplitCounts AS (
                SELECT s.Categories_Id, COUNT(*) AS cnt FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
                WHERE TRUE {scope_sql('t.Accounts_Id')} GROUP BY s.Categories_Id
            )
            SELECT ch.Categories_Id AS id, ch.Full_Path AS full_path,
                   ch.Categories_Type AS type, ch.Level AS level,
                   ch.Categories_Id_Parent AS parent_id,
                   COALESCE(ch.Exclude_From_Forecast, FALSE) AS exclude_from_forecast,
                   ch.Seasonal AS seasonal,
                   CASE WHEN ch.Seasonal THEN 'Yes' WHEN ch.Seasonal_Any THEN 'From parent' ELSE NULL END AS seasonal_status,
                   COALESCE(sc.cnt, 0) AS transactions_count
            FROM CategoryHierarchy ch
            LEFT JOIN SplitCounts sc ON sc.Categories_Id = ch.Categories_Id
            WHERE 1=1 {clause}
            ORDER BY ch.Full_Path ASC
        """, conn, params=params if params else None)
    return _df(df)


@router.get("/payees")
def get_payees(search: Optional[str] = Query(None), stats: bool = Query(True)):
    """`stats=True` (default) joins every payee against the whole Transactions table to
    compute # Txns / Last Used — only the Static Data admin grid actually shows those.
    Callers that just need a payee picker (id/name) should pass `stats=False` to skip
    that join+aggregate entirely; it's the most expensive part of this query."""
    clause = "AND LOWER(p.Payees_Name) LIKE %(s)s" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    if stats:
        stats_select = "COUNT(t.Transactions_Id) AS transactions_count, MAX(t.Date) AS last_transaction"
        stats_join = f"LEFT JOIN Transactions t ON t.Payees_Id = p.Payees_Id{scope_sql('t.Accounts_Id')}"
        group_by = "GROUP BY p.Payees_Id, p.Payees_Name, ch.full_path, p.Track_For_News, p.Notes"
    else:
        stats_select = "NULL::bigint AS transactions_count, NULL::date AS last_transaction"
        stats_join = ""
        group_by = ""
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE ch AS (
                SELECT Categories_Id, Categories_Name::TEXT AS full_path
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.full_path || ' : ' || c.Categories_Name
                FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
            )
            SELECT p.Payees_Id AS id, p.Payees_Name AS name,
                   p.Categories_Id_Default AS categories_id,
                   ch.full_path AS default_category,
                   p.Track_For_News AS track_for_news,
                   p.Notes AS notes,
                   {stats_select}
            FROM Payees p
            {stats_join}
            LEFT JOIN ch ON ch.Categories_Id = p.Categories_Id_Default
            WHERE 1=1 {clause}
            {group_by}
            ORDER BY p.Payees_Name ASC
        """, conn, params=params if params else None)
    return _df(df)


@router.get("/payees/{pid}/top-categories")
def get_payee_top_categories(pid: int, limit: int = Query(5)):
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE ch AS (
                SELECT Categories_Id, Categories_Name::TEXT AS full_path
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.full_path || ' : ' || c.Categories_Name
                FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
            )
            SELECT s.Categories_Id AS id, ch.full_path, COUNT(*) AS usage_count
            FROM Transactions t
            JOIN Splits s ON t.Transactions_Id = s.Transactions_Id
            JOIN ch ON ch.Categories_Id = s.Categories_Id
            WHERE t.Payees_Id = %(pid)s AND s.Categories_Id IS NOT NULL {scope_sql('t.Accounts_Id')}
            GROUP BY s.Categories_Id, ch.full_path
            ORDER BY usage_count DESC
            LIMIT %(limit)s
        """, conn, params={"pid": pid, "limit": limit})
    return _df(df)


@router.get("/payees/{pid}/transactions")
def get_payee_transactions(pid: int):
    """Powers Merge Payees' "Transactions to be reassigned" preview. `category` is a
    comma-joined list of distinct full category paths across the transaction's splits
    (usually just one — only a split transaction spanning multiple categories shows
    more than one), so a split-out grocery/pharmacy trip doesn't just silently pick one."""
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE ch AS (
                SELECT Categories_Id, Categories_Name::TEXT AS full_path
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.full_path || ' : ' || c.Categories_Name
                FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
            )
            SELECT t.transactions_id AS id,
                   t.date,
                   a.accounts_name AS account,
                   t.description,
                   SUM(s.amount) AS amount,
                   c.currencies_shortname AS currency,
                   STRING_AGG(DISTINCT COALESCE(ch.full_path, '(Uncategorized)'), ', '
                              ORDER BY COALESCE(ch.full_path, '(Uncategorized)')) AS category
            FROM transactions t
            JOIN accounts a ON a.accounts_id = t.accounts_id
            JOIN splits s ON s.transactions_id = t.transactions_id
            LEFT JOIN ch ON ch.categories_id = s.categories_id
            LEFT JOIN currencies c ON c.currencies_id = a.currencies_id
            WHERE t.payees_id = %(pid)s {scope_sql('t.accounts_id')}
            GROUP BY t.transactions_id, t.date, a.accounts_name,
                     t.description, c.currencies_shortname
            ORDER BY t.date DESC
        """, conn, params={"pid": pid})
    return _df(df)


@router.get("/categories/{cid}/transactions")
def get_category_transactions(cid: int):
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT t.transactions_id AS id,
                   t.date,
                   a.accounts_name AS account,
                   p.payees_name AS payee,
                   t.description,
                   s.amount,
                   c.currencies_shortname AS currency
            FROM splits s
            JOIN transactions t ON t.transactions_id = s.transactions_id
            JOIN accounts a ON a.accounts_id = t.accounts_id
            LEFT JOIN payees p ON p.payees_id = t.payees_id
            LEFT JOIN currencies c ON c.currencies_id = a.currencies_id
            WHERE s.categories_id = %(cid)s {scope_sql('t.accounts_id')}
            ORDER BY t.date DESC
        """, conn, params={"cid": cid})
    return _df(df)


@router.post("/payees")
def upsert_payee(data: dict):
    conn_obj = __import__('database.connection', fromlist=['get_connection']).get_connection()
    try:
        cur = conn_obj.cursor()
        pid = data.get('id')
        name = data.get('name', '')
        cat_id = data.get('categories_id') or None
        track_for_news = bool(data.get('track_for_news', False))
        # Notes are only touched when the caller sends them, so other callers that save
        # a payee (name/category only) never wipe a note.
        has_notes = 'notes' in data
        notes = (data.get('notes') or '').strip() or None
        if pid:
            cur.execute(
                "UPDATE Payees SET Payees_Name=%s, Categories_Id_Default=%s, Track_For_News=%s WHERE Payees_Id=%s",
                (name, cat_id, track_for_news, pid)
            )
            if has_notes:
                cur.execute("UPDATE Payees SET Notes=%s WHERE Payees_Id=%s", (notes, pid))
        else:
            cur.execute(
                "INSERT INTO Payees (Payees_Name, Categories_Id_Default, Track_For_News, Notes) VALUES (%s, %s, %s, %s) RETURNING Payees_Id",
                (name, cat_id, track_for_news, notes)
            )
            pid = cur.fetchone()[0]
        conn_obj.commit()
        return {"id": pid}
    except Exception as e:
        conn_obj.rollback()
        raise __import__('fastapi', fromlist=['HTTPException']).HTTPException(500, str(e))
    finally:
        conn_obj.close()


@router.post("/payees/merge")
def merge_payees(data: dict):
    from fastapi import HTTPException
    from database.cleanup import merge
    source_id = data.get('source_id')
    target_id = data.get('target_id')
    if not source_id or not target_id:
        raise HTTPException(400, "source_id and target_id required and must differ")
    try:
        return merge(int(source_id), int(target_id))
    except ValueError as e:
        raise HTTPException(400, str(e))


# Clean-up: likely double payees and categories that do not fit (database/cleanup.py)
@router.get("/cleanup")
def get_cleanup():
    from database.cleanup import listing
    return listing()


@router.post("/cleanup/keep")
def keep_cleanup(data: dict):
    """{kind: payees | category, key}: not the same payee, or the category is right; not proposed again."""
    from fastapi import HTTPException
    from database.cleanup import keep
    try:
        keep(str(data.get("kind")), str(data.get("key")))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@router.delete("/cleanup/keep")
def forget_cleanup_kept():
    from database.cleanup import ask_again
    return {"removed": ask_again()}


@router.post("/payees/auto-default-category")
def auto_default_category():
    """Recomputes every payee's Default Category as whichever category its own
    transaction splits use most often, overwriting whatever was there before
    (including an already-set one) — a bulk "let the data decide" alternative to
    picking each payee's default by hand. Ties broken by the lower Categories_Id, for
    a deterministic result rather than whichever row Postgres happens to scan last.
    Only touches payees with at least one categorized split; one with none keeps
    whatever Default Category (or lack of one) it already had, since there's nothing
    to compute a "most-used" category from."""
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            WITH counts AS (
                SELECT t.Payees_Id AS payees_id, s.Categories_Id AS categories_id, COUNT(*) AS n
                FROM Transactions t
                JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                WHERE t.Payees_Id IS NOT NULL AND s.Categories_Id IS NOT NULL
                GROUP BY t.Payees_Id, s.Categories_Id
            ),
            ranked AS (
                SELECT payees_id, categories_id,
                       ROW_NUMBER() OVER (PARTITION BY payees_id ORDER BY n DESC, categories_id ASC) AS rn
                FROM counts
            )
            UPDATE Payees p
            SET Categories_Id_Default = r.categories_id
            FROM ranked r
            WHERE r.payees_id = p.Payees_Id AND r.rn = 1
              AND p.Categories_Id_Default IS DISTINCT FROM r.categories_id
        """)
        updated = cur.rowcount
        conn.commit()
        return {"updated": updated}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/payees/{pid}")
def delete_payee(pid: int):
    from fastapi import HTTPException
    conn_obj = __import__('database.connection', fromlist=['get_connection']).get_connection()
    try:
        cur = conn_obj.cursor()
        cur.execute("SELECT COUNT(*) FROM Transactions WHERE Payees_Id=%s", (pid,))
        tx = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Recurring_Templates WHERE Payees_Id=%s", (pid,))
        rt = cur.fetchone()[0]
        if tx or rt:
            raise HTTPException(400, f"Cannot delete: payee is used in {tx} transaction(s) and {rt} recurring template(s). Use Merge to reassign them first.")
        from database.owed import _ensure_tables as _ensure_owed
        _ensure_owed(cur)
        cur.execute("SELECT 1 FROM Owed_To_Me WHERE Payees_Id=%s LIMIT 1", (pid,))
        if cur.fetchone():
            raise HTTPException(400, "Cannot delete: payee is used in Recurring → Owed to me.")
        cur.execute("DELETE FROM Payee_Rules WHERE Payees_Id=%s", (pid,))
        cur.execute("DELETE FROM Payees WHERE Payees_Id=%s", (pid,))
        conn_obj.commit()
        return {"deleted": pid}
    except HTTPException:
        conn_obj.rollback()
        raise
    except Exception as e:
        conn_obj.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn_obj.close()


@router.post("/categories")
def upsert_category(data: dict):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cid = data.get('id')
        exclude_from_forecast = bool(data.get('exclude_from_forecast', False))
        seasonal = bool(data.get('seasonal', False))
        if cid:
            cur.execute(
                "UPDATE Categories SET Categories_Name=%s, Categories_Type=%s, Categories_Id_Parent=%s, "
                "Exclude_From_Forecast=%s, Seasonal=%s WHERE Categories_Id=%s",
                (data.get('name'), data.get('type'), data.get('parent_id') or None, exclude_from_forecast, seasonal, cid))
        else:
            cur.execute(
                "INSERT INTO Categories (Categories_Name, Categories_Id_Parent, Categories_Type, Exclude_From_Forecast, Seasonal) "
                "VALUES (%s, %s, %s, %s, %s) RETURNING Categories_Id",
                (data.get('name'), data.get('parent_id') or None, data.get('type', 'Expense'), exclude_from_forecast, seasonal))
            cid = cur.fetchone()[0]
        conn.commit()
        return {"id": cid}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/categories/merge")
def merge_categories(data: dict):
    from database.connection import get_connection
    from fastapi import HTTPException
    source_id = data.get('source_id')
    target_id = data.get('target_id')
    if not source_id or not target_id or source_id == target_id:
        raise HTTPException(400, "source_id and target_id required and must differ")
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("UPDATE Splits SET Categories_Id=%s WHERE Categories_Id=%s", (target_id, source_id))
        # Every other place a category can be referenced from, besides Splits — left
        # out until now, so deleting the source below failed with a foreign-key
        # violation (no ON DELETE action on Payees.Categories_Id_Default or
        # Recurring_Template_Splits.Categories_Id) whenever a payee's default category
        # or a recurring template's split still pointed at it, even with zero real
        # transaction splits left to reassign.
        cur.execute("UPDATE Recurring_Template_Splits SET Categories_Id=%s WHERE Categories_Id=%s", (target_id, source_id))
        cur.execute("UPDATE Payees SET Categories_Id_Default=%s WHERE Categories_Id_Default=%s", (target_id, source_id))
        cur.execute("UPDATE Payee_Rules SET Categories_Id=%s WHERE Categories_Id=%s", (target_id, source_id))
        cur.execute("UPDATE Import_Statement_History SET Categories_Id=%s WHERE Categories_Id=%s", (target_id, source_id))
        cur.execute("UPDATE Asset_Valuations SET Loss_Category_Id=%s WHERE Loss_Category_Id=%s", (target_id, source_id))
        cur.execute("DELETE FROM Annual_Budgets WHERE Categories_Id=%s", (source_id,))
        cur.execute("DELETE FROM Budgets WHERE Categories_Id=%s", (source_id,))
        cur.execute("DELETE FROM Categories WHERE Categories_Id=%s", (source_id,))
        conn.commit()
        return {"merged": source_id, "into": target_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/categories/{cid}")
def delete_category(cid: int):
    from fastapi import HTTPException
    conn_obj = __import__('database.connection', fromlist=['get_connection']).get_connection()
    try:
        cur = conn_obj.cursor()
        cur.execute("SELECT COUNT(*) FROM Splits WHERE Categories_Id=%s", (cid,))
        splits = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Recurring_Template_Splits WHERE Categories_Id=%s", (cid,))
        rt = cur.fetchone()[0]
        # Payees.Categories_Id_Default has no ON DELETE action (unlike Payee_Rules/
        # Budgets/Annual_Budgets below, which already SET NULL) — deleting a category
        # some payee still uses as its default would otherwise fail on that foreign key
        # with a raw 500 instead of this same informative "used in ..." message.
        cur.execute("SELECT COUNT(*) FROM Payees WHERE Categories_Id_Default=%s", (cid,))
        payees = cur.fetchone()[0]
        if splits or rt or payees:
            parts = []
            if splits: parts.append(f"{splits} split(s)")
            if rt: parts.append(f"{rt} recurring template split(s)")
            if payees: parts.append(f"{payees} payee(s)' default category")
            raise HTTPException(400, f"Cannot delete: category is used in {', '.join(parts)}. Use Merge to reassign them first.")
        cur.execute("DELETE FROM Payee_Rules WHERE Categories_Id=%s", (cid,))
        cur.execute("DELETE FROM Annual_Budgets WHERE Categories_Id=%s", (cid,))
        cur.execute("DELETE FROM Budgets WHERE Categories_Id=%s", (cid,))
        cur.execute("DELETE FROM Categories WHERE Categories_Id=%s", (cid,))
        conn_obj.commit()
        return {"deleted": cid}
    except HTTPException:
        conn_obj.rollback()
        raise
    except Exception as e:
        conn_obj.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn_obj.close()


@router.post("/institutions")
def upsert_institution(data: dict):
    iid = data.get('id')
    name = (data.get('name') or '').strip()
    inst_type = (data.get('type') or '').strip()

    if not name:
        raise HTTPException(422, "Institution name is required")
    if not inst_type:
        raise HTTPException(422, "Institution type is required")

    col_map = {
        'name':    'Institutions_Name',
        'type':    'Institutions_Type',
        'bic':     'BIC_Code',
        'moodys':  'Moodys',
        'sp':      'S_P',
        'fitch':   'Fitch',
        'website': 'Website',
        'contact': 'Contact',
        'phone':   'Phone',
        'email':   'Email',
        'notes':   'Notes',
    }
    # Coerce empty strings to None for all optional fields
    fields = {}
    for k in col_map:
        v = data.get(k)
        fields[k] = v if (v not in ('', None) or k in ('name', 'type')) else None
    fields['name'] = name
    fields['type'] = inst_type

    try:
        with get_db() as conn:
            cur = conn.cursor()
            from database import ratings
            extra = ratings.before_save(cur, 'institution', iid, (fields['moodys'], fields['sp'], fields['fitch']), data)
            col_map.update({c: c for c in extra})
            fields.update(extra)
            if iid:
                sets = ", ".join(f"{col_map[k]}=%s" for k in fields)
                vals = [fields[k] for k in fields] + [iid]
                cur.execute(f"UPDATE Institutions SET {sets} WHERE Institutions_Id=%s", vals)
            else:
                cols = ", ".join(col_map[k] for k in fields)
                phs  = ", ".join("%s" for _ in fields)
                vals = [fields[k] for k in fields]
                cur.execute(
                    f"INSERT INTO Institutions ({cols}) VALUES ({phs}) RETURNING Institutions_Id",
                    vals,
                )
                iid = cur.fetchone()[0]
            return {"id": iid}
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(422, str(e))
    except Exception as e:
        log.exception("upsert_institution failed: %s", e)
        raise HTTPException(500, str(e))


@router.delete("/institutions/{iid}")
def delete_institution(iid: int):
    from fastapi import HTTPException
    conn_obj = __import__('database.connection', fromlist=['get_connection']).get_connection()
    try:
        cur = conn_obj.cursor()
        cur.execute("SELECT COUNT(*) FROM Accounts WHERE Institutions_Id=%s", (iid,))
        accts = cur.fetchone()[0]
        if accts:
            raise HTTPException(400, f"Cannot delete: institution is linked to {accts} account(s). Unlink them first.")
        cur.execute("DELETE FROM Institutions WHERE Institutions_Id=%s", (iid,))
        conn_obj.commit()
        return {"deleted": iid}
    except HTTPException:
        conn_obj.rollback()
        raise
    except Exception as e:
        conn_obj.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn_obj.close()


# ── Credit Ratings lookup ──────────────────────────────────────────────────────
# Powers the Institutions and Issuers modals' Moody's/S&P/Fitch selects.

@router.get("/credit-ratings")
def get_credit_ratings():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT Credit_Ratings_LT_Id AS id, Quality AS quality, Description AS description,
                   Moodys AS moodys, S_P AS sp, Fitch AS fitch
            FROM Credit_Ratings_LT
            ORDER BY Credit_Ratings_LT_Id ASC
        """, conn)
    return _df(df)


@router.get("/ratings-history")
def get_ratings_history(kind: str = Query(...), id: int = Query(...)):
    from database import ratings
    if kind not in ratings.KINDS:
        raise HTTPException(422, "kind must be institution or issuer")
    return ratings.history(kind, id)


@router.post("/ratings-suggestion")
def use_rating_suggestion(data: dict):
    """Use on a Rating news alert: save the rating its headline gives, and dismiss the alert."""
    from database import ratings
    from database.alert_groups import dismiss_keys
    try:
        ratings.use(str(data.get("kind")), int(data.get("id") or 0), str(data.get("agency")), data.get("old"), str(data.get("new") or ""), str(data.get("since") or ""), data.get("url"))
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    key = str(data.get("key") or "")
    if key.startswith("rating_news:"):
        dismiss_keys([(key, "rating_news")])
    return {"saved": True}


@router.delete("/ratings-history/{row_id}")
def delete_ratings_history(row_id: int):
    from database import ratings
    try:
        ratings.delete_history(row_id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"deleted": row_id}


# ── Issuers ────────────────────────────────────────────────────────────────────
# Bond/fund issuers with Moody's/S&P/Fitch ratings — not just bonds, e.g. a fund
# family can be recorded here too (originally shipped as "Bond Issuers").

@router.get("/issuers")
def get_issuers(search: Optional[str] = Query(None)):
    clause = "AND LOWER(Issuers_Name) LIKE %(s)s" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT Issuers_Id AS id, Issuers_Name AS name,
                   Moodys AS moodys, S_P AS sp, Fitch AS fitch, Notes AS notes,
                   Country AS country, Is_Government AS is_government,
                   Ratings_Checked::text AS ratings_checked, Ratings_Source AS ratings_source
            FROM Issuers
            WHERE 1=1 {clause}
            ORDER BY Issuers_Name ASC
        """, conn, params=params if params else None)
    return _df(df)


@router.post("/issuers")
def upsert_issuer(data: dict):
    iid = data.get('id')
    name = (data.get('name') or '').strip()

    if not name:
        raise HTTPException(422, "Issuer name is required")

    col_map = {
        'name':   'Issuers_Name',
        'moodys': 'Moodys',
        'sp':     'S_P',
        'fitch':  'Fitch',
        'notes':  'Notes',
        'country': 'Country',
        'is_government': 'Is_Government',
    }
    fields = {}
    for k in col_map:
        v = data.get(k)
        fields[k] = v if (v not in ('', None) or k == 'name') else None
    fields['name'] = name
    # Exposure by country: the issuer's country (ISO alpha-2) and whether it is a state; blank = decide automatically.
    if fields['country']:
        fields['country'] = str(fields['country']).strip().upper()[:2]
    if isinstance(fields['is_government'], str):
        fields['is_government'] = {'true': True, 'false': False}.get(fields['is_government'].strip().lower())

    try:
        with get_db() as conn:
            cur = conn.cursor()
            from database import ratings
            extra = ratings.before_save(cur, 'issuer', iid, (fields['moodys'], fields['sp'], fields['fitch']), data)
            col_map.update({c: c for c in extra})
            fields.update(extra)
            if iid:
                sets = ", ".join(f"{col_map[k]}=%s" for k in fields)
                vals = [fields[k] for k in fields] + [iid]
                cur.execute(f"UPDATE Issuers SET {sets} WHERE Issuers_Id=%s", vals)
            else:
                cols = ", ".join(col_map[k] for k in fields)
                phs  = ", ".join("%s" for _ in fields)
                vals = [fields[k] for k in fields]
                cur.execute(
                    f"INSERT INTO Issuers ({cols}) VALUES ({phs}) RETURNING Issuers_Id",
                    vals,
                )
                iid = cur.fetchone()[0]
            return {"id": iid}
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(422, str(e))
    except Exception as e:
        log.exception("upsert_issuer failed: %s", e)
        raise HTTPException(500, str(e))


@router.delete("/issuers/{iid}")
def delete_issuer(iid: int):
    from database.connection import get_connection
    conn_obj = get_connection()
    try:
        cur = conn_obj.cursor()
        cur.execute("SELECT COUNT(*) FROM Securities WHERE Issuer_Id=%s", (iid,))
        secs = cur.fetchone()[0]
        if secs:
            raise HTTPException(400, f"Cannot delete: issuer is linked to {secs} security(ies). Unlink them first.")
        cur.execute("DELETE FROM Issuers WHERE Issuers_Id=%s", (iid,))
        conn_obj.commit()
        return {"deleted": iid}
    except HTTPException:
        conn_obj.rollback()
        raise
    except Exception as e:
        conn_obj.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn_obj.close()


@router.post("/accounts")
def upsert_account(data: dict):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        aid = data.get('id')
        # Loan-only fields — cleared (not just hidden) whenever the account isn't a
        # Loan, so switching a Loan to another type doesn't leave stale rate/asset-link
        # data sitting in the row.
        is_loan = data.get('type') == 'Loan'
        loan_type = data.get('loan_type') or None if is_loan else None
        loan_rate_type = data.get('loan_rate_type') or 'Fixed' if is_loan else None
        loan_interest_rate_pct = data.get('loan_interest_rate_pct') or None if is_loan else None
        loan_rate_index = data.get('loan_rate_index') or None if is_loan else None
        loan_rate_spread_pct = data.get('loan_rate_spread_pct') or None if is_loan else None
        loan_linked_asset_accounts_id = data.get('loan_linked_asset_accounts_id') or None if is_loan else None
        loan_opening_date = data.get('loan_opening_date') or None if is_loan else None
        loan_original_balance = data.get('loan_original_balance') or None if is_loan else None
        loan_original_length_value = data.get('loan_original_length_value') or None if is_loan else None
        loan_original_length_unit = data.get('loan_original_length_unit') or 'Years' if is_loan else None
        loan_compounding_period = data.get('loan_compounding_period') or 'Monthly' if is_loan else None
        loan_payment_frequency = data.get('loan_payment_frequency') or 'Monthly' if is_loan else None
        loan_next_due_date = data.get('loan_next_due_date') or None if is_loan else None
        exclude_alerts = bool(data.get('exclude_balance_alerts', False))
        # Statement day only means something for a credit card.
        statement_day = None
        if data.get('type') == 'Credit Card' and data.get('statement_day') not in (None, ''):
            statement_day = int(data.get('statement_day'))
            if not 1 <= statement_day <= 31:
                raise HTTPException(400, "Statement day must be between 1 and 31")
        if aid:
            cur.execute("""
                UPDATE Accounts SET
                    Accounts_Name=%s, Accounts_Type=%s, IBAN=%s, Is_Active=%s,
                    Institutions_Id=%s, Currencies_Id=%s, Credit_Limit=%s, Accounts_Id_Linked=%s, Notes=%s,
                    Loan_Type=%s, Loan_Rate_Type=%s, Loan_Interest_Rate_Pct=%s, Loan_Rate_Index=%s,
                    Loan_Rate_Spread_Pct=%s, Loan_Linked_Asset_Accounts_Id=%s,
                    Loan_Opening_Date=%s, Loan_Original_Balance=%s, Loan_Original_Length_Value=%s,
                    Loan_Original_Length_Unit=%s, Loan_Compounding_Period=%s, Loan_Payment_Frequency=%s,
                    Loan_Next_Due_Date=%s,
                    Exclude_Balance_Alerts=%s, Statement_Day=%s
                WHERE Accounts_Id=%s
            """, (data.get('name'), data.get('type'), data.get('iban') or None,
                  data.get('is_active', True),
                  data.get('institutions_id') or None,
                  data.get('currencies_id') or None,
                  data.get('credit_limit') or 0,
                  data.get('accounts_id_linked') or None,
                  data.get('notes') or None,
                  loan_type, loan_rate_type, loan_interest_rate_pct, loan_rate_index,
                  loan_rate_spread_pct, loan_linked_asset_accounts_id,
                  loan_opening_date, loan_original_balance, loan_original_length_value,
                  loan_original_length_unit, loan_compounding_period, loan_payment_frequency,
                  loan_next_due_date,
                  exclude_alerts, statement_day,
                  aid))
        else:
            cur.execute("""
                INSERT INTO Accounts
                    (Accounts_Name, Accounts_Type, IBAN, Is_Active, Institutions_Id, Currencies_Id, Credit_Limit, Accounts_Id_Linked, Notes,
                     Loan_Type, Loan_Rate_Type, Loan_Interest_Rate_Pct, Loan_Rate_Index, Loan_Rate_Spread_Pct, Loan_Linked_Asset_Accounts_Id,
                     Loan_Opening_Date, Loan_Original_Balance, Loan_Original_Length_Value, Loan_Original_Length_Unit,
                     Loan_Compounding_Period, Loan_Payment_Frequency, Loan_Next_Due_Date,
                     Exclude_Balance_Alerts, Statement_Day)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING Accounts_Id
            """, (data.get('name'), data.get('type'), data.get('iban') or None,
                  data.get('is_active', True),
                  data.get('institutions_id') or None,
                  data.get('currencies_id') or None,
                  data.get('credit_limit') or 0,
                  data.get('accounts_id_linked') or None,
                  data.get('notes') or None,
                  loan_type, loan_rate_type, loan_interest_rate_pct, loan_rate_index,
                  loan_rate_spread_pct, loan_linked_asset_accounts_id,
                  loan_opening_date, loan_original_balance, loan_original_length_value,
                  loan_original_length_unit, loan_compounding_period, loan_payment_frequency,
                  loan_next_due_date,
                  exclude_alerts, statement_day))
            aid = cur.fetchone()[0]
        conn.commit()
        from database.margin import resync_quietly      # an account turned into (or out of) a Margin account: its FX Spot / CFD trades follow (database/margin.py)
        resync_quietly()
        return {"id": aid}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/accounts/{aid}")
def delete_account(aid: int):
    from fastapi import HTTPException
    conn_obj = __import__('database.connection', fromlist=['get_connection']).get_connection()
    try:
        cur = conn_obj.cursor()
        cur.execute("SELECT COUNT(*) FROM Transactions WHERE Accounts_Id=%s OR Accounts_Id_Target=%s", (aid, aid))
        tx = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Investments WHERE Accounts_Id=%s", (aid,))
        inv = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Holdings WHERE Accounts_Id=%s", (aid,))
        hld = cur.fetchone()[0]
        if tx or inv or hld:
            parts = []
            if tx: parts.append(f"{tx} transaction(s)")
            if inv: parts.append(f"{inv} investment(s)")
            if hld: parts.append(f"{hld} holding(s)")
            raise HTTPException(400, f"Cannot delete: account has {', '.join(parts)}. Deactivate it instead (edit → uncheck Active).")
        # Safe to delete — clean up ancillary references first
        cur.execute("DELETE FROM Reconciliation_Sessions WHERE Accounts_Id=%s", (aid,))
        cur.execute("DELETE FROM Import_Statement_History WHERE Accounts_Id=%s", (aid,))
        cur.execute("DELETE FROM Recurring_Templates WHERE Accounts_Id=%s OR Accounts_Id_Target=%s", (aid, aid))
        cur.execute("DELETE FROM Transfer_Issues WHERE Accounts_Id_A=%s OR Accounts_Id_B=%s", (aid, aid))
        cur.execute("UPDATE Accounts SET Accounts_Id_Linked=NULL WHERE Accounts_Id_Linked=%s", (aid,))
        cur.execute("DELETE FROM Accounts WHERE Accounts_Id=%s", (aid,))
        conn_obj.commit()
        return {"deleted": aid}
    except HTTPException:
        conn_obj.rollback()
        raise
    except Exception as e:
        conn_obj.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn_obj.close()


@router.get("/accounts-master")
def get_accounts_master(search: Optional[str] = Query(None)):
    """Full account master data (all fields)."""
    clause = "AND (LOWER(a.Accounts_Name) LIKE %(s)s OR LOWER(a.Accounts_Type::text) LIKE %(s)s)" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT a.Accounts_Id AS id, a.Accounts_Name AS name,
                   a.Accounts_Type AS type, a.Accounts_Balance AS balance,
                   a.Is_Active AS is_active, c.Currencies_ShortName AS currency,
                   a.Currencies_Id AS currencies_id,
                   i.Institutions_Name AS institution,
                   a.Institutions_Id AS institutions_id,
                   a.IBAN AS iban,
                   a.Credit_Limit AS credit_limit,
                   a.Accounts_Id_Linked AS accounts_id_linked,
                   la.Accounts_Name AS linked_account_name,
                   a.Notes AS notes,
                   a.Loan_Type AS loan_type,
                   a.Loan_Rate_Type AS loan_rate_type,
                   a.Loan_Interest_Rate_Pct AS loan_interest_rate_pct,
                   a.Loan_Rate_Index AS loan_rate_index,
                   a.Loan_Rate_Spread_Pct AS loan_rate_spread_pct,
                   a.Loan_Linked_Asset_Accounts_Id AS loan_linked_asset_accounts_id,
                   laa.Accounts_Name AS loan_linked_asset_account_name,
                   a.Loan_Opening_Date AS loan_opening_date,
                   a.Loan_Original_Balance AS loan_original_balance,
                   a.Loan_Original_Length_Value AS loan_original_length_value,
                   a.Loan_Original_Length_Unit AS loan_original_length_unit,
                   a.Loan_Compounding_Period AS loan_compounding_period,
                   a.Loan_Payment_Frequency AS loan_payment_frequency,
                   a.Loan_Next_Due_Date AS loan_next_due_date,
                   a.Exclude_Balance_Alerts AS exclude_balance_alerts,
                   a.Statement_Day AS statement_day
            FROM Accounts a
            JOIN Currencies c ON a.Currencies_Id = c.Currencies_Id
            LEFT JOIN Institutions i ON a.Institutions_Id = i.Institutions_Id
            LEFT JOIN Accounts la ON a.Accounts_Id_Linked = la.Accounts_Id
            LEFT JOIN Accounts laa ON a.Loan_Linked_Asset_Accounts_Id = laa.Accounts_Id
            WHERE 1=1 {clause} {scope_sql('a.Accounts_Id')}
            ORDER BY a.Accounts_Type, a.Accounts_Name
        """, conn, params=params if params else None)
    rows = _df(df)
    mine = scope_now()
    if mine is not None:                                   # an account of someone else's that a loan or a link points at is not named
        for r in rows:
            if r.get("loan_linked_asset_accounts_id") not in mine:
                r["loan_linked_asset_accounts_id"] = None
                r["loan_linked_asset_account_name"] = None
    return rows


# ── Account Interest Rate Schedules ──────────────────────────────────────────
# User-entered, balance-tiered interest rate schedules per account (as published
# by the bank), consumed by the Cash Flow Forecast's interest-income projection.

@router.get("/account-interest-rates")
def get_account_interest_rates(accounts_id: int = Query(...)):
    from database.queries import _ensure_account_interest_rate_schema
    _ensure_account_interest_rate_schema()
    with get_db() as conn:
        schedules_df = pd.read_sql("""
            SELECT Account_Interest_Rate_Schedules_Id AS id, Accounts_Id AS accounts_id,
                   Effective_From AS effective_from, Compounding_Frequency AS compounding_frequency,
                   Tiering_Method AS tiering_method, Notes AS notes
            FROM Account_Interest_Rate_Schedules
            WHERE Accounts_Id = %(aid)s
            ORDER BY Effective_From DESC
        """, conn, params={"aid": accounts_id})
        tiers_df = pd.read_sql("""
            SELECT t.Account_Interest_Rate_Schedules_Id AS schedule_id,
                   t.Account_Interest_Rate_Tiers_Id AS id,
                   t.Tier_Min_Balance AS min_balance, t.Tier_Max_Balance AS max_balance,
                   t.Nominal_Rate_Pct AS nominal_rate_pct, t.Effective_Annual_Yield_Pct AS eay_pct
            FROM Account_Interest_Rate_Tiers t
            JOIN Account_Interest_Rate_Schedules s ON s.Account_Interest_Rate_Schedules_Id = t.Account_Interest_Rate_Schedules_Id
            WHERE s.Accounts_Id = %(aid)s
            ORDER BY t.Tier_Min_Balance ASC
        """, conn, params={"aid": accounts_id})
    schedules = _df(schedules_df)
    tiers = _df(tiers_df)
    for sch in schedules:
        sch["tiers"] = [t for t in tiers if t["schedule_id"] == sch["id"]]
    return schedules


@router.post("/account-interest-rates")
def upsert_account_interest_rate_schedule(data: dict):
    from database.connection import get_connection
    from database.queries import _ensure_account_interest_rate_schema
    _ensure_account_interest_rate_schema()

    tiers = data.get("tiers") or []
    if not tiers:
        raise HTTPException(400, "At least one balance tier is required.")
    for t in tiers:
        if t.get("nominal_rate_pct") is None or t.get("eay_pct") is None:
            raise HTTPException(400, "Each tier needs a nominal rate and an effective annual yield.")
    tiering_method = data.get("tiering_method", "Whole Balance")
    if tiering_method not in ("Whole Balance", "Marginal"):
        raise HTTPException(400, "tiering_method must be 'Whole Balance' or 'Marginal'.")

    conn = get_connection()
    try:
        cur = conn.cursor()
        sid = data.get("id")
        if sid:
            cur.execute("""
                UPDATE Account_Interest_Rate_Schedules
                SET Effective_From = %s, Compounding_Frequency = %s, Tiering_Method = %s, Notes = %s
                WHERE Account_Interest_Rate_Schedules_Id = %s
            """, (data.get("effective_from"), data.get("compounding_frequency", "Monthly"),
                  tiering_method, data.get("notes") or None, sid))
            cur.execute("DELETE FROM Account_Interest_Rate_Tiers WHERE Account_Interest_Rate_Schedules_Id = %s", (sid,))
        else:
            cur.execute("""
                INSERT INTO Account_Interest_Rate_Schedules
                    (Accounts_Id, Effective_From, Compounding_Frequency, Tiering_Method, Notes)
                VALUES (%s, %s, %s, %s, %s) RETURNING Account_Interest_Rate_Schedules_Id
            """, (data.get("accounts_id"), data.get("effective_from"),
                  data.get("compounding_frequency", "Monthly"), tiering_method, data.get("notes") or None))
            sid = cur.fetchone()[0]

        for t in tiers:
            cur.execute("""
                INSERT INTO Account_Interest_Rate_Tiers
                    (Account_Interest_Rate_Schedules_Id, Tier_Min_Balance, Tier_Max_Balance,
                     Nominal_Rate_Pct, Effective_Annual_Yield_Pct)
                VALUES (%s, %s, %s, %s, %s)
            """, (sid, t.get("min_balance") or 0, t.get("max_balance") or None,
                  t.get("nominal_rate_pct"), t.get("eay_pct")))

        conn.commit()
        return {"id": sid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        msg = str(e)
        if "account_interest_rate_schedules_accounts_id_effective_from" in msg.lower():
            raise HTTPException(400, "This account already has a rate schedule effective on that date.")
        raise HTTPException(500, msg)
    finally:
        conn.close()


@router.delete("/account-interest-rates/{schedule_id}")
def delete_account_interest_rate_schedule(schedule_id: int):
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Account_Interest_Rate_Schedules WHERE Account_Interest_Rate_Schedules_Id = %s", (schedule_id,))
        conn.commit()
        return {"deleted": schedule_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()



# ── Credit-card interest rates (Reports → Credit Cards; database/card_interest.py) ──────────────────

@router.get("/card-interest-rates")
def get_card_interest_rates(accounts_id: int = Query(...)):
    from database.card_interest import list_rates
    return list_rates(accounts_id)


@router.post("/card-interest-rates")
def save_card_interest_rate(data: dict):
    from database.card_interest import save_rate
    try:
        return {"id": save_rate(data)}
    except (ValueError, KeyError) as e:
        raise HTTPException(400, str(e))


@router.delete("/card-interest-rates/{rate_id}")
def delete_card_interest_rate(rate_id: int):
    from database.card_interest import delete_rate
    delete_rate(rate_id)
    return {"deleted": rate_id}

# ── Securities ────────────────────────────────────────────────────────────────

@router.get("/securities")
def get_securities_master(search: Optional[str] = Query(None)):
    clause = "AND (LOWER(s.Ticker) LIKE %(s)s OR LOWER(s.Securities_Name) LIKE %(s)s)" if search else ""
    params: dict = {}
    if search:
        params["s"] = f"%{search.lower()}%"
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT s.Securities_Id AS id, s.Ticker AS ticker,
                   s.Securities_Name AS name, s.Securities_Type AS type,
                   c.Currencies_Id AS currency_id, c.Currencies_ShortName AS currency,
                   s.ISIN AS isin, s.Sector AS sector, s.Industry AS industry, s.Country AS country,
                   s.Is_Active AS is_active, s.Is_Tax_Exempt AS is_tax_exempt,
                   s.Tax_Category AS tax_category,
                   s.Yahoo_Ticker AS yahoo_ticker, s.TV_Symbol AS tv_symbol, s.TV_Exchange AS tv_exchange,
                   s.Maturity_Date AS maturity_date, s.Coupon_Rate AS coupon_rate,
                   s.Coupon_Frequency AS coupon_frequency, s.Face_Value AS face_value,
                   s.Dividend_Yield AS dividend_yield, s.Dividend_Rate AS dividend_rate,
                   s.Dividend_Frequency AS dividend_frequency,
                   s.Ex_Dividend_Date AS ex_dividend_date, s.Dividend_Pay_Date AS dividend_pay_date,
                   s.Payout_Ratio AS payout_ratio, s.Five_Year_Avg_Yield AS five_year_avg_yield,
                   s.Dividend_Paid_As AS dividend_paid_as,
                   s.Analyst_Rating AS analyst_rating, s.Analyst_Target_Price AS analyst_target_price,
                   COALESCE((SELECT Close FROM Historical_Prices WHERE Securities_Id = s.Securities_Id ORDER BY Date DESC LIMIT 1), 0) AS latest_price,
                   COALESCE((SELECT Date::text FROM Historical_Prices WHERE Securities_Id = s.Securities_Id ORDER BY Date DESC LIMIT 1), NULL) AS price_date,
                   COUNT(DISTINCT h.Holdings_Id) FILTER (WHERE h.Quantity != 0) AS held_in_accounts
            FROM Securities s
            JOIN Currencies c ON s.Currencies_Id = c.Currencies_Id
            LEFT JOIN Holdings h ON h.Securities_Id = s.Securities_Id {scope_sql('h.Accounts_Id')}
            WHERE 1=1 {clause}
            GROUP BY s.Securities_Id, s.Ticker, s.Securities_Name, s.Securities_Type,
                     c.Currencies_Id, c.Currencies_ShortName,
                     s.ISIN, s.Sector, s.Industry, s.Country, s.Is_Active, s.Is_Tax_Exempt, s.Tax_Category,
                     s.Yahoo_Ticker, s.TV_Symbol, s.TV_Exchange,
                     s.Maturity_Date, s.Coupon_Rate, s.Coupon_Frequency, s.Face_Value,
                     s.Dividend_Yield, s.Dividend_Rate, s.Dividend_Frequency,
                     s.Ex_Dividend_Date, s.Dividend_Pay_Date,
                     s.Payout_Ratio, s.Five_Year_Avg_Yield, s.Dividend_Paid_As,
                     s.Analyst_Rating, s.Analyst_Target_Price
            ORDER BY s.Ticker ASC
        """, conn, params=params if params else None)
    return _df(df)


@router.post("/securities")
def upsert_security(data: dict):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        sid = data.get('id')
        def _s(k): return data.get(k) or None          # str → NULL if empty
        def _n(k): v = data.get(k); return float(v) if v not in (None, '', 'None') else None
        def _b(k, default=True): return str(data.get(k, str(default))).lower() not in ('false', '0', '')
        vals = (
            _s('ticker'), _s('name'), _s('type'),
            data.get('currencies_id') or None,
            _b('is_active'), _b('is_tax_exempt', False),
            _s('isin'), _s('sector'), _s('industry'),
            _s('yahoo_ticker'), _s('tv_symbol'), _s('tv_exchange'),
            _s('maturity_date'), _n('coupon_rate'), _s('coupon_frequency'), _n('face_value'),
            _n('dividend_yield'), _n('dividend_rate'), _s('dividend_frequency'),
            _s('ex_dividend_date'), _s('dividend_pay_date'),
            _n('payout_ratio'), _n('five_year_avg_yield'),
            _s('analyst_rating'), _n('analyst_target_price'),
            _s('tax_category'),
            data.get('issuer_id') or None,
            (_s('country') or '').strip().upper()[:2] or None,
            'Units' if data.get('dividend_paid_as') == 'Units' else None,   # NULL = Cash
        )
        cols = """Ticker, Securities_Name, Securities_Type, Currencies_Id,
                  Is_Active, Is_Tax_Exempt, ISIN, Sector, Industry,
                  Yahoo_Ticker, TV_Symbol, TV_Exchange,
                  Maturity_Date, Coupon_Rate, Coupon_Frequency, Face_Value,
                  Dividend_Yield, Dividend_Rate, Dividend_Frequency,
                  Ex_Dividend_Date, Dividend_Pay_Date,
                  Payout_Ratio, Five_Year_Avg_Yield,
                  Analyst_Rating, Analyst_Target_Price,
                  Tax_Category, Issuer_Id, Country, Dividend_Paid_As"""
        placeholders = ','.join(['%s'] * len(vals))
        if sid:
            cur.execute("SELECT Yahoo_Ticker, TV_Symbol, TV_Exchange FROM Securities WHERE Securities_Id=%s", (sid,))
            old = cur.fetchone()
            set_clause = ', '.join(f"{c.strip()}=%s" for c in cols.split(','))
            cur.execute(f"UPDATE Securities SET {set_clause} WHERE Securities_Id=%s", vals + (sid,))
            if old:
                # a changed symbol starts with a clean slate on Market Data → Price Feeds
                changed = []
                if (old[0] or None) != _s('yahoo_ticker'):
                    changed.append('yahoo')
                if ((old[1] or None), (old[2] or None)) != (_s('tv_symbol'), _s('tv_exchange')):
                    changed.append('tradingview')
                if changed:
                    cur.execute("DELETE FROM Price_Feed_Status WHERE Securities_Id=%s AND Source = ANY(%s)",
                                (sid, changed))
        else:
            cur.execute(f"INSERT INTO Securities ({cols}) VALUES ({placeholders}) RETURNING Securities_Id", vals)
            sid = cur.fetchone()[0]
            new_fund = _s('type') in ('ETF', 'Mutual Fund') and _s('isin') and not (_s('sector') and _s('industry'))
        conn.commit()
        if not data.get('id') and new_fund:
            # a new ETF / fund with an ISIN: fetch its Morningstar category in the background, which also fills an empty Sector / Industry
            import threading
            from data.morningstar import download_morningstar
            threading.Thread(target=download_morningstar, kwargs={"target_sec_id": sid}, daemon=True).start()
        return {"id": sid}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/securities/{sid}")
def delete_security(sid: int):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM Investments WHERE Securities_Id=%s", (sid,))
        inv = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Holdings WHERE Securities_Id=%s", (sid,))
        hld = cur.fetchone()[0]
        if inv or hld:
            parts = []
            if inv: parts.append(f"{inv} investment transaction(s)")
            if hld: parts.append(f"{hld} holding(s)")
            raise HTTPException(400, f"Cannot delete: security has {', '.join(parts)}.")
        # safe to delete — cascade-clean ancillary tables first
        cur.execute("DELETE FROM Historical_Prices WHERE Securities_Id=%s", (sid,))
        cur.execute("DELETE FROM Securities_Dividends WHERE Securities_Id=%s", (sid,))
        cur.execute("DELETE FROM Alerts WHERE Securities_Id=%s", (sid,))
        cur.execute("DELETE FROM Watchlist WHERE Securities_Id=%s", (sid,))
        cur.execute("DELETE FROM Corporate_Actions WHERE Securities_Id=%s", (sid,))
        cur.execute("DELETE FROM Securities WHERE Securities_Id=%s", (sid,))
        conn.commit()
        return {"deleted": sid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Currencies ────────────────────────────────────────────────────────────────

@router.get("/currencies")
def get_currencies_master():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT c.Currencies_Id AS id, c.Currencies_ShortName AS code,
                   c.Currencies_Name AS name, NULL AS symbol,
                   COALESCE((SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = c.Currencies_Id ORDER BY Date DESC LIMIT 1), NULL) AS latest_rate,
                   COALESCE((SELECT Date::text FROM Historical_FX WHERE Currencies_Id_1 = c.Currencies_Id ORDER BY Date DESC LIMIT 1), NULL) AS rate_date
            FROM Currencies c
            ORDER BY c.Currencies_ShortName
        """, conn)
    return _df(df)


@router.post("/currencies")
def upsert_currency(data: dict):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cid = data.get('id')
        download_fx = data.get('download_fx') is not False  # missing = on, as for a new currency
        if cid:
            cur.execute("""
                UPDATE Currencies SET Currencies_ShortName=%s, Currencies_Name=%s, Download_FX=%s
                WHERE Currencies_Id=%s
            """, (data.get('code'), data.get('name'), download_fx, cid))
        else:
            cur.execute("""
                INSERT INTO Currencies (Currencies_ShortName, Currencies_Name, Download_FX)
                VALUES (%s, %s, %s) RETURNING Currencies_Id
            """, (data.get('code'), data.get('name'), download_fx))
            cid = cur.fetchone()[0]
        conn.commit()
        return {"id": cid}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/currencies/{cid}")
def delete_currency(cid: int):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM Accounts WHERE Currencies_Id=%s", (cid,))
        accts = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM Securities WHERE Currencies_Id=%s", (cid,))
        secs = cur.fetchone()[0]
        if accts or secs:
            parts = []
            if accts: parts.append(f"{accts} account(s)")
            if secs: parts.append(f"{secs} security/ies")
            raise HTTPException(400, f"Cannot delete: currency is used by {', '.join(parts)}.")
        cur.execute("DELETE FROM Historical_FX WHERE Currencies_Id_1=%s OR Currencies_Id_2=%s", (cid, cid))
        cur.execute("DELETE FROM Currencies WHERE Currencies_Id=%s", (cid,))
        conn.commit()
        return {"deleted": cid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Tax Category Rules ────────────────────────────────────────────────────────

@router.get("/tax-category-rules")
def get_tax_category_rules():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT tax_category, display_name,
                   gains_taxable, gains_rate, gains_tax_code, gains_tax_code_foreign,
                   dividend_tax_code, dividend_tax_code_foreign,
                   dividend_local_tax_rate, dividend_wht_creditable, reinvest_taxable,
                   income_tax_rate, show_in_capital_gains, notes
            FROM Tax_Category_Rules
            ORDER BY CASE tax_category
                WHEN 'Local Listed'   THEN 1 WHEN 'Foreign Listed' THEN 2
                WHEN 'UCITS'          THEN 3 WHEN 'Non-UCITS'      THEN 4
                WHEN 'CD'             THEN 5 WHEN 'Bond'           THEN 6
                WHEN 'Crypto'         THEN 7 WHEN 'Other'          THEN 8
                ELSE 9 END
        """, conn)
    return _df(df)


@router.post("/tax-category-rules")
def create_tax_category_rule(data: dict):
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        def _n(k): v = data.get(k); return float(v) if v not in (None, '', 'None') else None
        def _b(k): v = data.get(k); return bool(v) if v is not None else None
        cur.execute("""
            INSERT INTO Tax_Category_Rules
                (tax_category, display_name, gains_taxable, gains_rate, gains_tax_code, gains_tax_code_foreign,
                 dividend_tax_code, dividend_tax_code_foreign,
                 dividend_local_tax_rate, dividend_wht_creditable, reinvest_taxable,
                 income_tax_rate, show_in_capital_gains, notes)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        """, (
            data.get('tax_category'), data.get('display_name'),
            _b('gains_taxable'), _n('gains_rate'), data.get('gains_tax_code') or None, data.get('gains_tax_code_foreign') or None,
            data.get('dividend_tax_code') or None, data.get('dividend_tax_code_foreign') or None,
            _n('dividend_local_tax_rate'), _b('dividend_wht_creditable'), _b('reinvest_taxable'),
            _n('income_tax_rate'), data.get('show_in_capital_gains', True), data.get('notes') or None,
        ))
        conn.commit()
        return {"ok": True}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.put("/tax-category-rules/{tax_category}")
def update_tax_category_rule(tax_category: str, data: dict):
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        def _n(k): v = data.get(k); return float(v) if v not in (None, '', 'None') else None
        def _b(k): v = data.get(k); return bool(v) if v is not None else None
        cur.execute("""
            UPDATE Tax_Category_Rules
            SET display_name            = %s,
                gains_taxable           = %s,
                gains_rate              = %s,
                gains_tax_code          = %s,
                gains_tax_code_foreign  = %s,
                dividend_tax_code         = %s,
                dividend_tax_code_foreign = %s,
                dividend_local_tax_rate = %s,
                dividend_wht_creditable = %s,
                reinvest_taxable        = %s,
                income_tax_rate         = %s,
                show_in_capital_gains   = %s,
                notes                   = %s
            WHERE tax_category = %s
        """, (
            data.get('display_name'),
            _b('gains_taxable'), _n('gains_rate'), data.get('gains_tax_code') or None, data.get('gains_tax_code_foreign') or None,
            data.get('dividend_tax_code') or None, data.get('dividend_tax_code_foreign') or None,
            _n('dividend_local_tax_rate'), _b('dividend_wht_creditable'), _b('reinvest_taxable'),
            _n('income_tax_rate'), data.get('show_in_capital_gains', True), data.get('notes') or None,
            tax_category,
        ))
        conn.commit()
        return {"ok": True}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/instrument-type-overrides")
def get_instrument_type_overrides():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT instrument_type, tax_category_override, notes
            FROM Instrument_Type_Tax_Override
            ORDER BY instrument_type
        """, conn)
    return _df(df)


@router.post("/instrument-type-overrides")
def create_instrument_type_override(data: dict):
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Instrument_Type_Tax_Override (instrument_type, tax_category_override, notes)
            VALUES (%s, %s, %s)
        """, (data.get('instrument_type'), data.get('tax_category_override') or None, data.get('notes') or None))
        conn.commit()
        return {"ok": True}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.put("/instrument-type-overrides/{instrument_type}")
def update_instrument_type_override(instrument_type: str, data: dict):
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        override = data.get('tax_category_override') or None
        cur.execute("""
            UPDATE Instrument_Type_Tax_Override
            SET tax_category_override = %s,
                notes                 = %s
            WHERE instrument_type = %s
        """, (override, data.get('notes') or None, instrument_type))
        conn.commit()
        return {"ok": True}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()
