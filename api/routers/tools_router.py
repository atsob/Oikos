"""Admin tools endpoints — mirrors ui/tools.py functionality."""
import re
import io
import json
import math
import os
import threading
from typing import Optional, List
from fastapi import Query, APIRouter, HTTPException, UploadFile, Form
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
import pandas as pd
from database.jobs import ensure_columns
from database.connection import get_db, get_connection

router = APIRouter()

_DDL_PATTERN = re.compile(
    r"^\s*(DROP|TRUNCATE|ALTER|CREATE|REPLACE|MERGE|GRANT|REVOKE|CALL|DO)\b",
    re.IGNORECASE,
)
_DML_PATTERN = re.compile(r"^\s*(INSERT|UPDATE|DELETE)\b", re.IGNORECASE)


def _df_records(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    for col in df.select_dtypes(include=["object"]).columns:
        df[col] = df[col].where(pd.notnull(df[col]), None)
    records = df.where(pd.notnull(df), None).to_dict(orient="records")
    # Replace any remaining float nan/inf that survive to_dict (JSON incompatible)
    for rec in records:
        for k, v in rec.items():
            if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                rec[k] = None
    return records


# ── DB Health ──────────────────────────────────────────────────────────────────

@router.get("/db-health")
def db_health():
    with get_db() as conn:
        df_health = pd.read_sql("""
            SELECT
                relname AS table_name,
                pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
                pg_size_pretty(pg_relation_size(relid)) AS table_size,
                pg_size_pretty(pg_total_relation_size(relid) - pg_relation_size(relid)) AS index_size,
                n_live_tup AS live_rows,
                n_dead_tup AS dead_rows,
                CASE WHEN n_live_tup > 0
                     THEN ROUND(n_dead_tup::numeric / n_live_tup * 100, 1)
                     ELSE 0 END AS dead_pct,
                last_vacuum::text,
                last_autovacuum::text,
                last_analyze::text,
                last_autoanalyze::text
            FROM pg_stat_user_tables
            ORDER BY n_dead_tup DESC, pg_total_relation_size(relid) DESC
        """, conn)
        df_idx = pd.read_sql("""
            SELECT
                relname AS table_name,
                indexrelname AS index_name,
                pg_size_pretty(pg_relation_size(indexrelid)) AS index_size,
                idx_scan AS scans,
                idx_tup_read AS tuples_read,
                idx_tup_fetch AS tuples_fetched
            FROM pg_stat_user_indexes
            ORDER BY idx_scan ASC, pg_relation_size(indexrelid) DESC
        """, conn)
    return {"tables": _df_records(df_health), "indexes": _df_records(df_idx)}


# ── DB Maintenance ─────────────────────────────────────────────────────────────

class MaintenanceRequest(BaseModel):
    operation: str
    table: Optional[str] = None
    db_name: Optional[str] = None

VALID_OPS = {"ANALYZE", "VACUUM", "VACUUM ANALYZE", "VACUUM FULL", "REINDEX TABLE", "REINDEX DATABASE"}

@router.post("/db-maintenance")
def db_maintenance(req: MaintenanceRequest):
    if req.operation not in VALID_OPS:
        raise HTTPException(400, f"Unknown operation. Valid: {sorted(VALID_OPS)}")
    if req.operation == "REINDEX DATABASE":
        db_name = req.db_name or ""
        sql = f'REINDEX DATABASE "{db_name}";' if db_name else "REINDEX DATABASE;"
    elif req.operation == "REINDEX TABLE":
        if not req.table:
            raise HTTPException(400, "table required for REINDEX TABLE")
        sql = f'REINDEX TABLE "{req.table}";'
    elif req.table:
        sql = f'{req.operation} "{req.table}";'
    else:
        sql = f"{req.operation};"
    conn = get_connection()
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(sql)
        return {"message": f"{req.operation} completed successfully"}
    except Exception as e:
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Referential Integrity ──────────────────────────────────────────────────────

@router.get("/referential-integrity")
def referential_integrity():
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            SELECT
                tc.constraint_name,
                tc.table_name AS child_table,
                kcu.column_name AS child_col,
                ccu.table_name AS parent_table,
                ccu.column_name AS parent_col
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
                ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
            JOIN information_schema.constraint_column_usage ccu
                ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
            WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
            ORDER BY tc.table_name, tc.constraint_name
        """)
        fks = cur.fetchall()
        results = []
        for row in fks:
            constraint, child_t, child_c, parent_t, parent_c = row
            try:
                cur.execute(f"""
                    SELECT COUNT(*) FROM "{child_t}" c
                    WHERE c."{child_c}" IS NOT NULL
                      AND NOT EXISTS (SELECT 1 FROM "{parent_t}" p WHERE p."{parent_c}" = c."{child_c}")
                """)
                orphan_count = cur.fetchone()[0]
            except Exception as e:
                orphan_count = f"error: {e}"
            results.append({
                "constraint": constraint,
                "child_table": child_t,
                "child_col": child_c,
                "parent_table": parent_t,
                "parent_col": parent_c,
                "orphaned_rows": orphan_count,
            })
        return results
    finally:
        cur.close()
        conn.close()


# ── SQL Interface ──────────────────────────────────────────────────────────────

class SqlRequest(BaseModel):
    sql: str

@router.post("/run-sql")
def run_sql(req: SqlRequest):
    sql = req.sql.strip()
    if not sql:
        raise HTTPException(400, "Empty SQL")
    if _DDL_PATTERN.match(sql):
        raise HTTPException(400, "DDL statements (DROP, TRUNCATE, ALTER, CREATE, …) are not allowed.")
    if _DML_PATTERN.match(sql):
        conn = get_connection()
        try:
            cur = conn.cursor()
            cur.execute(sql)
            rows_affected = cur.rowcount
            conn.commit()
            return {"type": "dml", "rows_affected": rows_affected}
        except Exception as e:
            conn.rollback()
            raise HTTPException(400, str(e))
        finally:
            conn.close()
    else:
        try:
            with get_db() as conn:
                df = pd.read_sql(sql, conn)
            return {"type": "select", "rows": _df_records(df)}
        except Exception as e:
            raise HTTPException(400, str(e))


# ── Data Export ────────────────────────────────────────────────────────────────

def _excel_safe_times(df):
    """Excel stores no time zones: columns of timestamptz values become the server's local time without a zone."""
    import datetime as _dt
    df = df.copy()
    for col in df.columns:
        s = df[col]
        if isinstance(s.dtype, pd.DatetimeTZDtype):
            df[col] = s.dt.tz_convert(_dt.datetime.now().astimezone().tzinfo).dt.tz_localize(None)
        elif s.dtype == object and s.map(lambda v: isinstance(v, _dt.datetime) and v.tzinfo is not None).any():
            df[col] = s.map(lambda v: v.astimezone().replace(tzinfo=None) if isinstance(v, _dt.datetime) and v.tzinfo is not None else v)
    return df


@router.get("/export-excel")
def export_excel():
    from database.queries import export_all_data
    data = export_all_data()
    if not data:
        raise HTTPException(500, "No data returned")
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as writer:
        for sheet_name, df in data.items():
            _excel_safe_times(df).to_excel(writer, sheet_name=sheet_name[:31], index=False)
    buf.seek(0)
    import datetime
    fname = f"oikos_export_{datetime.date.today()}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ── Vacuum / Backup ────────────────────────────────────────────────────────────

@router.post("/vacuum")
def vacuum():
    conn = get_connection()
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("VACUUM ANALYZE")
        return {"message": "VACUUM ANALYZE completed"}
    except Exception as e:
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/replication-status")
def replication_status():
    """Postgres streaming replication: the standbys following this database, their slots, and what is wrong."""
    try:
        from database.replication import get_replication_status
        return get_replication_status()
    except Exception as e:
        raise HTTPException(500, f"Could not read the replication status: {e}")


@router.get("/backup/db-info")
def backup_db_info():
    """Return DB connection details and per-table sizes for the Backup UI."""
    try:
        from database.backup import DatabaseBackup
        bm = DatabaseBackup()
        df = bm.get_table_sizes()
        tables = df[['table_name', 'size', 'size_bytes']].to_dict(orient='records')
        total_mb = round(df['size_bytes'].sum() / (1024 * 1024), 2)
        return {
            "db_name": bm.db_config['dbname'],
            "db_user": bm.db_config['user'],
            "db_host": bm.db_config['host'],
            "db_port": bm.db_config['port'],
            "total_mb": total_mb,
            "tables": tables,
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/backup")
def backup(custom_name: str = "", exclude_blobs: bool = False):
    try:
        from database.backup import DatabaseBackup
        bm = DatabaseBackup()
        result = bm.create_backup(
            backup_name=custom_name or None,
            include_blobs=not exclude_blobs,
        )
        if result.get("success"):
            return {
                "success": True,
                "filename": result["filename"],
                "size_mb": round(result["size_mb"], 2),
                "message": result.get("message", ""),
            }
        raise HTTPException(500, result.get("message", "Backup failed"))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/backup/list")
def list_backups():
    try:
        from database.backup import DatabaseBackup
        backups = DatabaseBackup().get_backup_history()
        return [
            {
                "filename": b["filename"],
                "size_mb": round(b["size_mb"], 2),
                "modified": b["modified"].isoformat(),
            }
            for b in backups
        ]
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/backup/download/{filename}")
def download_backup(filename: str):
    from fastapi.responses import FileResponse
    import re
    if not re.match(r'^[\w.\- ]+\.dump$', filename):
        raise HTTPException(400, "Invalid filename")
    try:
        from database.backup import DatabaseBackup
        bm = DatabaseBackup()
        import os
        path = os.path.join(bm.backup_dir, filename)
        if not os.path.isfile(path):
            raise HTTPException(404, "Backup not found")
        return FileResponse(path, media_type="application/octet-stream", filename=filename)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.delete("/backup/{filename}")
def delete_backup(filename: str):
    import re
    if not re.match(r'^[\w.\- ]+\.dump$', filename):
        raise HTTPException(400, "Invalid filename")
    try:
        from database.backup import DatabaseBackup
        result = DatabaseBackup().delete_backup(filename)
        if result.get("success"):
            return {"message": result["message"]}
        raise HTTPException(400, result.get("message", "Delete failed"))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/backup/restore/{filename}")
def restore_backup(filename: str):
    import re
    if not re.match(r'^[\w.\- ]+\.dump$', filename):
        raise HTTPException(400, "Invalid filename")
    try:
        from database.backup import DatabaseBackup
        import os
        bm = DatabaseBackup()
        path = os.path.join(bm.backup_dir, filename)
        if not os.path.isfile(path):
            raise HTTPException(404, "Backup not found")
        result = bm.restore_backup(path)
        if result.get("success"):
            return {"message": result["message"]}
        raise HTTPException(500, result.get("message", "Restore failed"))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/backup/restore-upload")
async def restore_backup_upload(file: UploadFile):
    import tempfile, os
    if not file.filename or not file.filename.endswith(".dump"):
        raise HTTPException(400, "File must be a .dump file")
    try:
        from database.backup import DatabaseBackup
        data = await file.read()
        with tempfile.NamedTemporaryFile(suffix=".dump", delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        try:
            result = DatabaseBackup().restore_backup(tmp_path)
        finally:
            os.unlink(tmp_path)
        if result.get("success"):
            return {"message": result["message"]}
        raise HTTPException(500, result.get("message", "Restore failed"))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Sync Balances ──────────────────────────────────────────────────────────────

@router.post("/sync-balances")
def sync_balances(data: dict = {}):
    target = (data or {}).get("target", "all")
    results = {}
    try:
        from database.crud import (
            update_accounts_balances,
            update_investment_balances,
            update_pension_balances,
            update_holdings,
        )
        if target in ("cash", "all"):
            update_accounts_balances()
            results["cash"] = "ok"
        if target in ("investment", "all"):
            update_investment_balances()
            results["investment"] = "ok"
        if target in ("pension", "all"):
            update_pension_balances()
            results["pension"] = "ok"
        if target in ("holdings", "all"):
            update_holdings()
            results["holdings"] = "ok"
        return {"synced": results}
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Scheduler Status ───────────────────────────────────────────────────────────

@router.get("/scheduler-status")
def scheduler_status():
    try:
        import schedule
        jobs = []
        for j in schedule.jobs:
            jobs.append({
                "job": str(j),
                "next_run": str(j.next_run) if j.next_run else None,
                "last_run": str(j.last_run) if j.last_run else None,
            })
        return {"jobs": jobs}
    except Exception:
        return {"jobs": [], "note": "Scheduler not running in this process"}


# ── Stored prices against the user's own trades (Market Data → Anomalies) ──────

@router.get("/trade-price-mismatches")
def trade_price_mismatches(threshold: float = Query(25.0, gt=0)):
    from database.queries import get_trade_price_mismatches
    return _df_records(get_trade_price_mismatches(threshold))


class DeletePricesRequest(BaseModel):
    rows: List[dict]  # [{securities_id, date}]

@router.delete("/historical-prices")
def delete_historical_prices_endpoint(req: DeletePricesRequest):
    from database.crud import delete_historical_prices
    deleted = delete_historical_prices(req.rows)
    return {"deleted": deleted}


# ── Missing TX Prices ──────────────────────────────────────────────────────────

@router.get("/missing-tx-prices")
def missing_tx_prices():
    from database.queries import get_missing_tx_prices
    df = get_missing_tx_prices()
    return _df_records(df)


class InsertPricesRequest(BaseModel):
    rows: List[dict]  # [{securities_id, date, price}]

@router.post("/insert-missing-prices")
def insert_missing_prices(req: InsertPricesRequest):
    from database.crud import insert_prices_from_transactions
    inserted = insert_prices_from_transactions(req.rows)
    return {"inserted": inserted}


# ── Import Prices from File ────────────────────────────────────────────────────

@router.post("/import-prices-from-file")
async def import_prices_from_file(
    file: UploadFile,
    securities_id: int = Form(...),
    on_conflict: str = Form("skip"),
):
    content = await file.read()
    text = content.decode("utf-8-sig", errors="replace")

    # Auto-detect separator
    sep = "\t" if "\t" in text.split("\n")[0] else ","

    # Find header row containing 'Date' (skip leading metadata lines)
    lines = text.splitlines()
    header_idx = None
    for i, line in enumerate(lines):
        cols = [c.strip().lower() for c in line.split(sep)]
        if "date" in cols:
            header_idx = i
            break
    if header_idx is None:
        raise HTTPException(400, "No header row with 'Date' column found in file")

    data_text = "\n".join(lines[header_idx:])
    df = pd.read_csv(io.StringIO(data_text), sep=sep, dtype=str)
    df.columns = [c.strip().lower() for c in df.columns]

    if "date" not in df.columns:
        raise HTTPException(400, "Column 'Date' not found after parsing")

    # Accept 'close', 'price', or second numeric column as the price
    price_col = next((c for c in ["close", "price", "adj close", "adj. close"] if c in df.columns), None)
    if price_col is None:
        # Fall back to first non-date numeric column
        for c in df.columns:
            if c != "date":
                try:
                    pd.to_numeric(df[c].dropna(), errors="raise")
                    price_col = c
                    break
                except Exception:
                    continue
    if price_col is None:
        raise HTTPException(400, "No price column found (expected 'Close' or 'Price')")

    df = df[["date", price_col]].copy()
    df.columns = ["date", "close"]
    df["date"] = pd.to_datetime(df["date"], dayfirst=False, errors="coerce")
    df["close"] = pd.to_numeric(df["close"], errors="coerce")
    df = df.dropna(subset=["date", "close"])

    if df.empty:
        raise HTTPException(400, "No valid date/price rows found after parsing")

    rows = [{"date": r["date"].date(), "close": float(r["close"])} for _, r in df.iterrows()]

    inserted = 0
    skipped = 0
    with get_connection() as conn:
        with conn.cursor() as cur:
            for row in rows:
                if on_conflict == "overwrite":
                    cur.execute(
                        """INSERT INTO Historical_Prices (Securities_Id, Date, Close, Source, Downloaded_At)
                           VALUES (%s, %s, %s, 'manual', NOW())
                           ON CONFLICT (Securities_Id, Date) DO UPDATE
                           SET Close = EXCLUDED.Close, Source = EXCLUDED.Source, Downloaded_At = EXCLUDED.Downloaded_At""",
                        (securities_id, row["date"], row["close"]),
                    )
                    inserted += 1
                else:
                    cur.execute(
                        """INSERT INTO Historical_Prices (Securities_Id, Date, Close, Source, Downloaded_At)
                           VALUES (%s, %s, %s, 'manual', NOW())
                           ON CONFLICT (Securities_Id, Date) DO NOTHING""",
                        (securities_id, row["date"], row["close"]),
                    )
                    inserted += cur.rowcount if cur.rowcount > 0 else 0
                    skipped += 1 - (cur.rowcount if cur.rowcount > 0 else 0)
        conn.commit()

    return {"inserted": inserted, "skipped": skipped, "total_rows": len(rows)}


@router.post("/import-fx-from-file")
async def import_fx_from_file(
    file: UploadFile,
    currency_id: int = Form(...),
    on_conflict: str = Form("skip"),
):
    content = await file.read()
    text = content.decode("utf-8-sig", errors="replace")

    sep = "\t" if "\t" in text.split("\n")[0] else ","
    lines = text.splitlines()
    header_idx = None
    for i, line in enumerate(lines):
        cols = [c.strip().lower() for c in line.split(sep)]
        if "date" in cols:
            header_idx = i
            break
    if header_idx is None:
        raise HTTPException(400, "No header row with 'Date' column found in file")

    data_text = "\n".join(lines[header_idx:])
    df = pd.read_csv(io.StringIO(data_text), sep=sep, dtype=str)
    df.columns = [c.strip().lower() for c in df.columns]

    if "date" not in df.columns:
        raise HTTPException(400, "Column 'Date' not found after parsing")

    rate_col = next((c for c in ["rate", "fx_rate", "close", "price", "value"] if c in df.columns), None)
    if rate_col is None:
        for c in df.columns:
            if c != "date":
                try:
                    pd.to_numeric(df[c].dropna(), errors="raise")
                    rate_col = c
                    break
                except Exception:
                    continue
    if rate_col is None:
        raise HTTPException(400, "No rate column found (expected 'Rate', 'FX_Rate', or 'Close')")

    df = df[["date", rate_col]].copy()
    df.columns = ["date", "rate"]
    df["date"] = pd.to_datetime(df["date"], dayfirst=False, errors="coerce")
    df["rate"] = pd.to_numeric(df["rate"], errors="coerce")
    df = df.dropna(subset=["date", "rate"])

    if df.empty:
        raise HTTPException(400, "No valid date/rate rows found after parsing")

    rows = [{"date": r["date"].date(), "rate": float(r["rate"])} for _, r in df.iterrows()]

    inserted = 0
    skipped = 0
    with get_connection() as conn:
        with conn.cursor() as cur:
            for row in rows:
                if on_conflict == "overwrite":
                    cur.execute(
                        """INSERT INTO Historical_FX (Currencies_Id_1, Date, FX_Rate, Source, Downloaded_At)
                           VALUES (%s, %s, %s, 'manual', NOW())
                           ON CONFLICT (Currencies_Id_1, Date) DO UPDATE
                           SET FX_Rate = EXCLUDED.FX_Rate, Source = EXCLUDED.Source, Downloaded_At = EXCLUDED.Downloaded_At""",
                        (currency_id, row["date"], row["rate"]),
                    )
                    inserted += 1
                else:
                    cur.execute(
                        """INSERT INTO Historical_FX (Currencies_Id_1, Date, FX_Rate, Source, Downloaded_At)
                           VALUES (%s, %s, %s, 'manual', NOW())
                           ON CONFLICT (Currencies_Id_1, Date) DO NOTHING""",
                        (currency_id, row["date"], row["rate"]),
                    )
                    inserted += cur.rowcount if cur.rowcount > 0 else 0
                    skipped += 1 - (cur.rowcount if cur.rowcount > 0 else 0)
        conn.commit()

    return {"inserted": inserted, "skipped": skipped, "total_rows": len(rows)}


@router.post("/refresh-holdings")
def refresh_holdings():
    from database.crud import update_holdings
    update_holdings()
    return {"message": "Holdings recalculated"}


# ── Investment Consistency ─────────────────────────────────────────────────────

def _detect_inv_anomaly(row: dict) -> tuple:
    ATOL, PTOL = 0.10, 0.005
    TRADEABLE = {"Buy", "Sell", "Reinvest", "ShrIn", "ShrOut"}
    issues, recs = [], []
    row = {k: (None if isinstance(v, float) and v != v else v) for k, v in row.items()}   # an empty cell arrives as NaN
    qty      = float(row.get("quantity") or 0)
    price    = float(row.get("price") or 0)
    comm_raw = float(row.get("commission") or 0)
    comm     = abs(comm_raw)
    t_acc    = row.get("total_acc")
    t_sec    = row.get("total_sec")
    fx       = float(row.get("fx_rate") or 1)
    action   = str(row.get("action") or "")
    same     = row.get("acc_currency") == row.get("sec_currency")
    notional = qty * price
    if t_acc is None and action not in ("ShrIn", "ShrOut"):   # moving shares in or out has no amount of its own
        issues.append("Total (account) is empty")
        if t_sec is not None:
            recs.append(f"Set Total (account) to {float(t_sec) * fx:.2f}")
    if t_sec is None and qty and price and action in TRADEABLE:
        issues.append("Total (security) is empty")
        recs.append(f"Set Total (security) to about {notional:.2f}")
    if same and abs(fx - 1.0) > 0.001:
        issues.append(f"Same currency, but the FX rate is {fx:.4f}")
        recs.append("Set the FX rate to 1")
    if not same and fx and abs(fx - 1.0) < 0.001 and (t_acc or t_sec):
        issues.append("Different currencies, but the FX rate is 1")
        recs.append("Look up the FX rate of that date")
    if t_acc is not None and t_sec is not None and fx:
        t_acc_f, t_sec_f = float(t_acc), float(t_sec)
        expected = t_sec_f * fx
        delta = abs(t_acc_f - expected)
        tol = max(ATOL, abs(expected) * PTOL)
        if delta > tol:
            issues.append(f"Total (account) is {t_acc_f:.2f}, but Total (security) × FX rate is {expected:.2f}")
            recs.append(f"Set Total (account) to {expected:.2f}" + (f", or the FX rate to {t_acc_f / t_sec_f:.6f}" if t_sec_f else ""))
    if t_sec is not None and qty and price and action in TRADEABLE:
        t_sec_f = float(t_sec)
        diff = abs(t_sec_f - notional)
        tol = max(ATOL, comm + abs(notional) * PTOL)
        # some brokers (CFD accounts) give the price in the account's currency: then it is the account's total that fits
        in_acc_cur = not same and t_acc is not None and abs(float(t_acc) - notional) <= max(ATOL, comm + abs(notional) * PTOL)
        if diff > tol and not in_acc_cur:
            issues.append(f"Total (security) is {t_sec_f:.2f}, but quantity × price is {notional:.2f}")
            exp = notional + comm_raw if action in ("Buy", "ShrIn", "Reinvest") else max(0.0, notional + comm_raw)
            recs.append(f"Total (security) should be about {exp:.2f}")
    if action in TRADEABLE:
        if not qty:
            issues.append("Quantity is 0 / NULL")
        if not price:
            issues.append("Price is 0 / NULL")
    return "; ".join(issues), "; ".join(recs)


@router.get("/investment-consistency")
def investment_consistency(account_ids: Optional[str] = None):
    from database.queries import get_investment_consistency_data
    ids = [int(x) for x in account_ids.split(",") if x.strip()] if account_ids else None
    df = get_investment_consistency_data(ids)
    if not df.empty:
        df["date"] = df["date"].astype(str)
        anom, rec = zip(*[_detect_inv_anomaly(r) for r in df.to_dict("records")])
        df["anomalies"] = list(anom)
        df["recommendations"] = list(rec)
        from database.data_checks import QUALITY, ignored
        skip = ignored(QUALITY)
        df["ignored"] = [str(i) in skip for i in df["investments_id"]]
    return _df_records(df)


class IgnoreRequest(BaseModel):
    ids: List[int]          # investments_ids
    ignored: bool = True

@router.post("/investment-consistency/ignore")
def ignore_investment_consistency(req: IgnoreRequest):
    """Leave these transactions out of the check from now on, or (ignored=false) check them again. Changes nothing on the transactions."""
    from database.data_checks import QUALITY, set_ignored
    set_ignored(QUALITY, [str(i) for i in req.ids], req.ignored)
    return {"ids": req.ids, "ignored": req.ignored}


# ── Missing Transfer Mirrors ───────────────────────────────────────────────────

_MISSING_MIRRORS_SQL = """
    SELECT
        t.transactions_id,
        a_src.accounts_name AS source_account,
        t.accounts_id AS src_acc_id,
        t.date::text AS date,
        COALESCE(p.payees_name, '') AS payee,
        t.description,
        t.total_amount AS source_amount,
        t.total_amount_target,
        a_tgt.accounts_name AS target_account,
        t.accounts_id_target AS tgt_acc_id,
        t.payees_id,
        t.cleared,
        t.transfers_id,
        CASE WHEN t.transfers_id IS NULL THEN 'No Transfers_Id' ELSE 'Mirror missing' END AS issue_type
    FROM Transactions t
    JOIN Accounts a_src ON a_src.accounts_id = t.accounts_id
    JOIN Accounts a_tgt ON a_tgt.accounts_id = t.accounts_id_target
    LEFT JOIN Payees p ON p.payees_id = t.payees_id
    LEFT JOIN Transactions mirror
           ON mirror.transfers_id = t.transfers_id
           AND mirror.accounts_id = t.accounts_id_target
           AND mirror.transactions_id != t.transactions_id
    WHERE t.accounts_id_target IS NOT NULL
      AND (
          (t.transfers_id IS NOT NULL AND mirror.transactions_id IS NULL)
          OR t.transfers_id IS NULL
      )
      AND NOT (
          a_src.accounts_type IN ('Brokerage', 'Pension', 'Other Investment', 'Margin')
          AND a_src.accounts_id_linked IS NOT NULL
      )
      AND NOT (
          a_tgt.accounts_type IN ('Brokerage', 'Pension', 'Other Investment', 'Margin')
          AND a_tgt.accounts_id_linked IS NOT NULL
      )
    ORDER BY t.date DESC, t.transactions_id DESC
"""

@router.get("/missing-transfer-mirrors")
def missing_transfer_mirrors():
    with get_db() as conn:
        df = pd.read_sql(_MISSING_MIRRORS_SQL, conn)
    return _df_records(df)


class FixMirrorsRequest(BaseModel):
    ids: List[int]  # transactions_ids to fix

@router.post("/fix-transfer-mirrors")
def fix_transfer_mirrors(req: FixMirrorsRequest):
    from database.crud import update_accounts_balances
    # Fetch full rows for the selected IDs
    with get_db() as conn:
        df = pd.read_sql(_MISSING_MIRRORS_SQL, conn)
    sel = df[df["transactions_id"].isin(req.ids)]

    created = 0
    errors = []
    affected: set = set()

    conn = get_connection()
    cur = conn.cursor()
    try:
        for _, row in sel.iterrows():
            src_tx_id = int(row["transactions_id"])
            src_acc_id = int(row["src_acc_id"])
            tgt_acc_id = int(row["tgt_acc_id"])
            tx_date = row["date"]
            payees_id = int(row["payees_id"]) if pd.notna(row["payees_id"]) else None
            description = row["description"]
            src_amount = float(row["source_amount"]) if pd.notna(row["source_amount"]) else 0.0
            tgt_raw = row["total_amount_target"]
            cleared = bool(row["cleared"])
            transfers_id = int(row["transfers_id"]) if pd.notna(row["transfers_id"]) else None

            if pd.notna(tgt_raw) and float(tgt_raw) != 0:
                raw = abs(float(tgt_raw))
                mirror_amount = raw if src_amount <= 0 else -raw
            else:
                mirror_amount = -src_amount
            mirror_tgt_amount = abs(src_amount)

            if transfers_id is None:
                cur.execute("SELECT nextval('transfers_id_seq')")
                transfers_id = cur.fetchone()[0]
                cur.execute(
                    "UPDATE Transactions SET transfers_id = %s WHERE transactions_id = %s",
                    (transfers_id, src_tx_id),
                )

            try:
                cur.execute("""
                    INSERT INTO Transactions
                        (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared,
                         Accounts_Id_Target, Total_Amount_Target, Transfers_Id)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    RETURNING Transactions_Id
                """, (tgt_acc_id, tx_date, payees_id, description, mirror_amount, cleared,
                      src_acc_id, mirror_tgt_amount, transfers_id))
                mirror_tx_id = cur.fetchone()[0]
                cur.execute(
                    "INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo) VALUES (%s, NULL, %s, 'Transfer')",
                    (mirror_tx_id, mirror_amount),
                )
                affected.add(src_acc_id)
                affected.add(tgt_acc_id)
                created += 1
            except Exception as e:
                errors.append(f"TX #{src_tx_id}: {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    for acc_id in affected:
        update_accounts_balances(acc_id)

    return {"created": created, "errors": errors}


# ── Missing Split Transactions ──────────────────────────────────────────────────

_MISSING_SPLIT_TX_SQL = """
    WITH ca_holdings AS (
        SELECT
            ca.corporate_actions_id,
            ca.securities_id,
            s.securities_name,
            ca.action_type,
            ca.effective_date::text AS date,
            ca.ratio_new,
            ca.ratio_old,
            ca.description,
            (
                SELECT COUNT(*) FROM (
                    SELECT i.accounts_id,
                           SUM(CASE
                               WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                               WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                               ELSE 0 END) AS qty_held
                    FROM investments i
                    -- Inclusive of the effective date: a same-day transaction is just as
                    -- likely to be the closing leg of the pre-split position (recorded in
                    -- pre-split units, netting the holding to its true pre-split baseline —
                    -- e.g. a position fully sold the same day the split takes effect) as it
                    -- is a fresh post-split trade. Excluding it caused a real false positive
                    -- (a closed position whose same-day closing Sell was ignored, leaving a
                    -- phantom "still needs adjusting" balance) — the manually-entered-split
                    -- check below is what actually guards against double-counting.
                    WHERE i.securities_id = ca.securities_id AND i.date <= ca.effective_date
                    GROUP BY i.accounts_id
                    HAVING SUM(CASE
                               WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                               WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                               ELSE 0 END) != 0
                       -- exclude accounts that already have an unlinked ShrIn/ShrOut on this exact
                       -- date (a split adjustment entered manually before this record existed) —
                       -- applying on top of one of these would double-count the shares
                       AND NOT EXISTS (
                           SELECT 1 FROM investments i3
                           WHERE i3.securities_id = ca.securities_id AND i3.accounts_id = i.accounts_id
                             AND i3.date = ca.effective_date AND i3.action IN ('ShrIn', 'ShrOut')
                             AND i3.corporate_actions_id IS NULL
                       )
                ) h
            ) AS affected_accounts,
            (
                SELECT COUNT(*) FROM investments i4
                WHERE i4.securities_id = ca.securities_id AND i4.date = ca.effective_date
                  AND i4.action IN ('ShrIn', 'ShrOut') AND i4.corporate_actions_id IS NULL
            ) AS existing_unlinked_entries
        FROM corporate_actions ca
        JOIN securities s ON s.securities_id = ca.securities_id
        WHERE ca.action_type IN ('Split', 'Reverse Split')
          AND NOT EXISTS (
              SELECT 1 FROM investments i2 WHERE i2.corporate_actions_id = ca.corporate_actions_id
          )
    )
    SELECT * FROM ca_holdings
    WHERE affected_accounts > 0
    ORDER BY date DESC
"""

@router.get("/missing-split-transactions")
def missing_split_transactions():
    with get_db() as conn:
        df = pd.read_sql(_MISSING_SPLIT_TX_SQL, conn)
    return _df_records(df)


class FixSplitTxRequest(BaseModel):
    ids: List[int]  # corporate_actions_ids to fix

@router.post("/fix-split-transactions")
def fix_split_transactions(req: FixSplitTxRequest):
    from api.routers.securities import _apply_split_to_holdings
    from database.crud import update_holdings

    created = 0
    errors = []
    conn = get_connection()
    cur = conn.cursor()
    try:
        for ca_id in req.ids:
            try:
                inserted, skipped = _apply_split_to_holdings(cur, ca_id)
                created += inserted
                for s in skipped:
                    errors.append(
                        f"CA #{ca_id}: skipped account {s['accounts_id']} — an unlinked ShrIn/ShrOut "
                        f"(#{s['existing_investments_id']}) already exists on this date, review manually."
                    )
            except Exception as e:
                errors.append(f"CA #{ca_id}: {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    if created:
        update_holdings()

    return {"created": created, "errors": errors}


# ── Unlinked Transfer Pairs ────────────────────────────────────────────────────

_UNLINKED_SQL = """
    SELECT
        t.transactions_id AS src_tx_id,
        a_src.accounts_name AS source_account,
        t.accounts_id AS src_acc_id,
        t.date::text AS date,
        COALESCE(p.payees_name, '') AS payee,
        t.description,
        t.total_amount AS source_amount,
        t.total_amount_target,
        a_tgt.accounts_name AS target_account,
        t.accounts_id_target AS tgt_acc_id,
        t.transfers_id,
        cand.transactions_id AS candidate_tx_id,
        cand.total_amount AS candidate_amount,
        cand.description AS candidate_desc
    FROM Transactions t
    JOIN Accounts a_src ON a_src.accounts_id = t.accounts_id
    JOIN Accounts a_tgt ON a_tgt.accounts_id = t.accounts_id_target
    LEFT JOIN Payees p ON p.payees_id = t.payees_id
    LEFT JOIN Transactions mirror
           ON mirror.transfers_id = t.transfers_id
           AND mirror.accounts_id = t.accounts_id_target
           AND mirror.transactions_id != t.transactions_id
    JOIN Transactions cand
           ON cand.accounts_id = t.accounts_id_target
           AND cand.date = t.date
           AND ABS(cand.total_amount) = ABS(COALESCE(t.total_amount_target, t.total_amount))
           AND cand.transactions_id != t.transactions_id
           AND (cand.transfers_id IS NULL OR cand.transfers_id != t.transfers_id)
    WHERE t.accounts_id_target IS NOT NULL
      AND t.transfers_id IS NOT NULL
      AND mirror.transactions_id IS NULL
      AND NOT (
          a_src.accounts_type IN ('Brokerage','Pension','Other Investment','Margin')
          AND a_src.accounts_id_linked IS NOT NULL
      )
      AND NOT (
          a_tgt.accounts_type IN ('Brokerage','Pension','Other Investment','Margin')
          AND a_tgt.accounts_id_linked IS NOT NULL
      )
    ORDER BY t.date DESC, t.transactions_id DESC
"""

@router.get("/unlinked-transfer-pairs")
def unlinked_transfer_pairs():
    with get_db() as conn:
        df = pd.read_sql(_UNLINKED_SQL, conn)
    return _df_records(df)


class LinkPairsRequest(BaseModel):
    pairs: List[dict]  # [{src_tx_id, candidate_tx_id, transfers_id, src_acc_id, tgt_acc_id}]

@router.post("/link-transfer-pairs")
def link_transfer_pairs(req: LinkPairsRequest):
    from database.crud import update_accounts_balances

    # Deduplicate: (A→B) and (B→A) are the same pair. Keep only the one with the lower src_tx_id.
    seen: set = set()
    unique_pairs = []
    for pair in req.pairs:
        a, b = int(pair["src_tx_id"]), int(pair["candidate_tx_id"])
        key = (min(a, b), max(a, b))
        if key not in seen:
            seen.add(key)
            unique_pairs.append(pair)

    linked = 0
    errors = []
    affected: set = set()
    conn = get_connection()
    cur = conn.cursor()
    try:
        for pair in unique_pairs:
            src_id  = int(pair["src_tx_id"])
            cand_id = int(pair["candidate_tx_id"])
            src_acc = int(pair["src_acc_id"])
            tgt_acc = int(pair["tgt_acc_id"])
            try:
                # Generate a fresh shared Transfers_Id from the sequence
                cur.execute("SELECT nextval('transfers_id_seq')")
                shared_tid = cur.fetchone()[0]

                # Update BOTH legs to the same shared Transfers_Id and cross-link targets
                cur.execute("""
                    UPDATE Transactions
                       SET Transfers_Id       = %s,
                           Accounts_Id_Target = %s
                     WHERE Transactions_Id = %s
                """, (shared_tid, tgt_acc, src_id))
                cur.execute("""
                    UPDATE Transactions
                       SET Transfers_Id       = %s,
                           Accounts_Id_Target = %s
                     WHERE Transactions_Id = %s
                """, (shared_tid, src_acc, cand_id))

                linked += 1
                affected.add(src_acc)
                affected.add(tgt_acc)
            except Exception as e:
                errors.append(f"Pair ({src_id}↔{cand_id}): {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    for acc_id in affected:
        update_accounts_balances(acc_id)

    return {"linked": linked, "errors": errors}


# ── Transfer Sign Mismatches ───────────────────────────────────────────────────

_SIGN_MISMATCH_SQL = """
    SELECT
        t1.transactions_id AS tx1_id,
        t2.transactions_id AS tx2_id,
        t1.transfers_id,
        t1.date::text AS date,
        a1.accounts_name AS account1,
        a2.accounts_name AS account2,
        t1.accounts_id AS acc1_id,
        t2.accounts_id AS acc2_id,
        t1.total_amount AS amount1,
        t2.total_amount AS amount2,
        COALESCE(p.payees_name, '') AS payee,
        t1.description,
        CASE
            WHEN t1.total_amount > 0 AND t2.total_amount > 0 THEN 'Both credit (+)'
            WHEN t1.total_amount < 0 AND t2.total_amount < 0 THEN 'Both debit (−)'
            ELSE 'Same sign'
        END AS mismatch_type
    FROM Transactions t1
    JOIN Transactions t2
           ON t2.transfers_id = t1.transfers_id
           AND t2.transactions_id > t1.transactions_id
    JOIN Accounts a1 ON a1.accounts_id = t1.accounts_id
    JOIN Accounts a2 ON a2.accounts_id = t2.accounts_id
    LEFT JOIN Payees p ON p.payees_id = t1.payees_id
    WHERE t1.transfers_id IS NOT NULL
      AND t1.total_amount != 0
      AND t2.total_amount != 0
      AND SIGN(t1.total_amount) = SIGN(t2.total_amount)
    ORDER BY t1.date DESC, t1.transfers_id DESC
"""

@router.get("/transfer-sign-mismatches")
def transfer_sign_mismatches():
    with get_db() as conn:
        df = pd.read_sql(_SIGN_MISMATCH_SQL, conn)
    return _df_records(df)


class FlipSignRequest(BaseModel):
    tx_ids: List[int]
    all_acc_ids: List[int]

@router.post("/fix-transfer-sign")
def fix_transfer_sign(req: FlipSignRequest):
    from database.crud import update_accounts_balances
    flipped = 0
    errors = []
    conn = get_connection()
    cur = conn.cursor()
    try:
        for tx_id in req.tx_ids:
            try:
                cur.execute("""
                    UPDATE Transactions
                    SET total_amount = -total_amount,
                        total_amount_target = CASE WHEN total_amount_target IS NOT NULL THEN -total_amount_target ELSE NULL END
                    WHERE transactions_id = %s
                """, (tx_id,))
                cur.execute("UPDATE Splits SET amount = -amount WHERE transactions_id = %s", (tx_id,))
                flipped += 1
            except Exception as e:
                errors.append(f"TX #{tx_id}: {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    for acc_id in req.all_acc_ids:
        update_accounts_balances(int(acc_id))

    return {"flipped": flipped, "errors": errors}


# ── Missing Investment Cash Links ──────────────────────────────────────────────

_MISSING_INV_CASH_SQL = """
    SELECT
        i.investments_id,
        a_inv.accounts_name AS investment_account,
        i.accounts_id AS inv_acc_id,
        a_cash.accounts_id AS cash_acc_id,
        a_cash.accounts_name AS cash_account,
        i.date::text AS date,
        i.action,
        COALESCE(s.securities_name, '—') AS security,
        ABS(i.total_amount_acccur) AS inv_amount,
        t.transactions_id AS candidate_tx_id,
        t.total_amount AS candidate_amount,
        COALESCE(p.payees_name, '') AS candidate_payee,
        t.description AS candidate_description
    FROM Investments i
    JOIN Accounts a_inv ON a_inv.accounts_id = i.accounts_id
    JOIN Accounts a_cash ON a_cash.accounts_id = a_inv.accounts_id_linked
    LEFT JOIN Securities s ON s.securities_id = i.securities_id
    JOIN Transactions t
          ON t.accounts_id = a_inv.accounts_id_linked
          AND t.date = i.date
          AND ROUND(ABS(t.total_amount)::numeric, 2) = ROUND(ABS(i.total_amount_acccur)::numeric, 2)
          AND NOT EXISTS (SELECT 1 FROM Investments i2 WHERE i2.transactions_id = t.transactions_id)
          AND NOT (
              t.transfers_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM Transactions mirror WHERE mirror.transfers_id = t.transfers_id AND mirror.transactions_id != t.transactions_id)
          )
    LEFT JOIN Payees p ON p.payees_id = t.payees_id
    WHERE i.transactions_id IS NULL
      AND i.action IN ('Buy', 'Sell', 'Dividend', 'IntInc', 'RtrnCap', 'MiscExp')
    ORDER BY i.date DESC, i.investments_id, t.transactions_id
"""

@router.get("/missing-investment-cash-links")
def missing_investment_cash_links():
    with get_db() as conn:
        df = pd.read_sql(_MISSING_INV_CASH_SQL, conn)
    return _df_records(df)


class FixInvCashLinksRequest(BaseModel):
    pairs: List[dict]  # [{investments_id, candidate_tx_id}]

@router.post("/fix-investment-cash-links")
def fix_investment_cash_links(req: FixInvCashLinksRequest):
    from database.crud import update_investment_balances, update_accounts_balances
    linked = 0
    errors = []
    tx_ids = []
    conn = get_connection()
    cur = conn.cursor()
    try:
        for pair in req.pairs:
            try:
                cur.execute(
                    "UPDATE Investments SET Transactions_Id = %s WHERE Investments_Id = %s",
                    (int(pair["candidate_tx_id"]), int(pair["investments_id"])),
                )
                linked += 1
                tx_ids.append(int(pair["candidate_tx_id"]))
            except Exception as e:
                errors.append(f"Inv #{pair['investments_id']}: {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    if linked:
        update_investment_balances()
        if tx_ids:
            ph = ", ".join(["%s"] * len(tx_ids))
            _conn = get_connection()
            try:
                _cur = _conn.cursor()
                _cur.execute(f"SELECT DISTINCT accounts_id FROM Transactions WHERE transactions_id IN ({ph})", tx_ids)
                for (acc_id,) in _cur.fetchall():
                    update_accounts_balances(acc_id)
            finally:
                _cur.close()
                _conn.close()

    return {"linked": linked, "errors": errors}


# ── Fix Investment Account Target ───────────────────────────────────────────────

_MISSING_INV_ACCOUNT_TARGET_SQL = """
    SELECT
        t.transactions_id,
        t.date::text AS date,
        a_cash.accounts_name AS cash_account,
        i.action,
        s.securities_name AS security,
        t.total_amount,
        a_inv.accounts_name AS investment_account,
        i.investments_id
    FROM Investments i
    JOIN Transactions t ON i.transactions_id = t.transactions_id
    JOIN Accounts a_cash ON t.accounts_id = a_cash.accounts_id
    JOIN Accounts a_inv  ON i.accounts_id  = a_inv.accounts_id
    LEFT JOIN Securities s ON i.securities_id = s.securities_id
    WHERE t.accounts_id_target IS NULL
      AND i.action IN ('Dividend','IntInc','RtrnCap','MiscInc','CashIn','Sell')
    ORDER BY t.date DESC
"""

@router.get("/missing-inv-account-target")
def missing_inv_account_target():
    with get_db() as conn:
        df = pd.read_sql(_MISSING_INV_ACCOUNT_TARGET_SQL, conn)
    return _df_records(df)


@router.post("/fix-inv-account-target")
def fix_inv_account_target():
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            UPDATE Transactions t
            SET accounts_id_target = i.accounts_id
            FROM Investments i
            WHERE i.transactions_id = t.transactions_id
              AND t.accounts_id_target IS NULL
              AND i.action IN ('Dividend','IntInc','RtrnCap','MiscInc','CashIn','Sell')
        """)
        updated = cur.rowcount
        conn.commit()
        cur.close()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()
    return {"updated": updated}


# ── Split Amount Mismatches ─────────────────────────────────────────────────────
# A transaction's Splits should always sum to its Total_Amount. Scoped to
# transactions that already have at least one categorized split — a transaction
# with zero splits is the separate, much more common "uncategorized" case
# (surfaced by GET /dashboard/uncategorized-transactions instead); this is
# specifically the rarer case where categorization was started but the amounts
# drifted out of sync (e.g. an edited/partial split), leaving a real Splits row
# whose sum doesn't match. Same transfer/investment-account/draft exclusions as
# the uncategorized-transactions query, since transfers legitimately carry no
# splits and investment-account cash movements aren't split-categorized.

_SPLIT_MISMATCH_SQL = """
    SELECT t.Transactions_Id AS transactions_id,
           t.Date::text AS date,
           a.Accounts_Name AS account,
           a.Accounts_Id AS account_id,
           COALESCE(p.Payees_Name, '') AS payee,
           t.Description AS description,
           t.Total_Amount AS total_amount,
           COALESCE(SUM(s.Amount), 0) AS splits_sum,
           ROUND((t.Total_Amount - COALESCE(SUM(s.Amount), 0))::numeric, 2) AS diff,
           COUNT(s.Splits_Id) AS split_count
    FROM Transactions t
    JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
    LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
    LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
    WHERE t.Is_Draft = FALSE
      AND t.Transfers_Id IS NULL
      AND t.Accounts_Id_Target IS NULL
      AND a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin','Real Estate','Vehicle','Asset','Liability')
    GROUP BY t.Transactions_Id, t.Date, a.Accounts_Name, a.Accounts_Id, p.Payees_Name, t.Description, t.Total_Amount
    HAVING COUNT(s.Splits_Id) > 0
       AND ROUND((t.Total_Amount - COALESCE(SUM(s.Amount), 0))::numeric, 2) != 0
    ORDER BY t.Date DESC, t.Transactions_Id DESC
"""

@router.get("/split-amount-mismatches")
def split_amount_mismatches():
    with get_db() as conn:
        df = pd.read_sql(_SPLIT_MISMATCH_SQL, conn)
    return _df_records(df)


class FixSplitMismatchesRequest(BaseModel):
    ids: List[int]  # transactions_ids to fix

@router.post("/fix-split-amount-mismatches")
def fix_split_amount_mismatches(req: FixSplitMismatchesRequest):
    """Single-split transactions: correct that split's own Amount to the full
    Total_Amount — a lone split was almost certainly meant to cover the whole
    transaction, so the split itself is what drifted (e.g. edited independently
    of the total), not a second category the user forgot. Multi-split
    transactions: can't tell which existing split is wrong, so instead plug the
    gap with a new, uncategorized split for the remainder, leaving the existing
    splits untouched — the user can then assign it a category via the Register.
    Total_Amount (the bank-imported source of truth) is never changed either way.
    """
    from database.crud import update_accounts_balances

    with get_db() as conn:
        df = pd.read_sql(_SPLIT_MISMATCH_SQL, conn)
    sel = df[df["transactions_id"].isin(req.ids)]

    fixed = 0
    errors = []
    affected: set = set()

    conn = get_connection()
    cur = conn.cursor()
    try:
        for _, row in sel.iterrows():
            tx_id = int(row["transactions_id"])
            split_count = int(row["split_count"])
            try:
                if split_count == 1:
                    cur.execute("SELECT Splits_Id FROM Splits WHERE Transactions_Id = %s", (tx_id,))
                    split_id = cur.fetchone()[0]
                    cur.execute(
                        "UPDATE Splits SET Amount = %s WHERE Splits_Id = %s",
                        (float(row["total_amount"]), split_id),
                    )
                else:
                    cur.execute(
                        "INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo) VALUES (%s, NULL, %s, 'Uncategorized remainder (auto-fix)')",
                        (tx_id, float(row["diff"])),
                    )
                affected.add(int(row["account_id"]))
                fixed += 1
            except Exception as e:
                errors.append(f"TX #{tx_id}: {e}")
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        cur.close()
        conn.close()

    for acc_id in affected:
        update_accounts_balances(acc_id)

    return {"fixed": fixed, "errors": errors}


# ── Duplicate Investment Cash Links ─────────────────────────────────────────────
# Two Investments rows can end up pointing at the same Transactions_Id (seen once
# in production: a same-day, same-amount CD rollover — a maturing CD's Sell and the
# new CD's Buy — got cross-linked to a single cash row instead of one each). Unlike
# "Missing Investment Cash Links" above, the affected row's Transactions_Id is NOT
# NULL, so that detector never sees it; this one specifically looks for the same
# Transactions_Id claimed by more than one Investments row.

_DUPLICATE_INV_CASH_SQL = """
    WITH dup_tx AS (
        SELECT Transactions_Id
        FROM Investments
        WHERE Transactions_Id IS NOT NULL
        GROUP BY Transactions_Id
        HAVING COUNT(*) > 1
    )
    SELECT
        i.investments_id,
        i.transactions_id,
        i.date::text AS date,
        i.action,
        COALESCE(s.securities_name, '—') AS security,
        a_inv.accounts_name AS investment_account,
        ROUND(ABS(i.total_amount_acccur)::numeric, 2) AS inv_amount,
        t.total_amount AS tx_amount,
        t.description AS tx_description,
        a_cash.accounts_name AS cash_account,
        (
            ROUND((CASE WHEN i.action IN ('Buy','MiscExp','CashOut') THEN -ABS(i.total_amount_acccur) ELSE ABS(i.total_amount_acccur) END)::numeric, 2)
            = ROUND(t.total_amount::numeric, 2)
        ) AS amount_matches
    FROM Investments i
    JOIN dup_tx d ON d.transactions_id = i.transactions_id
    JOIN Transactions t ON t.transactions_id = i.transactions_id
    JOIN Accounts a_inv ON a_inv.accounts_id = i.accounts_id
    JOIN Accounts a_cash ON a_cash.accounts_id = t.accounts_id
    LEFT JOIN Securities s ON s.securities_id = i.securities_id
    ORDER BY i.transactions_id, i.investments_id
"""

@router.get("/duplicate-investment-cash-links")
def duplicate_investment_cash_links():
    with get_db() as conn:
        df = pd.read_sql(_DUPLICATE_INV_CASH_SQL, conn)
    return _df_records(df)


class FixDuplicateInvCashLinksRequest(BaseModel):
    investments_ids: List[int]  # rows to detach and give their own fresh cash transaction

@router.post("/fix-duplicate-investment-cash-links")
def fix_duplicate_investment_cash_links(req: FixDuplicateInvCashLinksRequest):
    """Detach each selected Investments row from the shared Transactions row and
    create a brand-new one for it (mirrors the single-row update path in
    investments.py) — leaves whichever row wasn't selected still pointing at the
    original, presumably-correct, transaction.
    """
    from api.routers.investments import _upsert_cash_transaction, _find_or_create_payee, _build_inv_description
    from api.routers.register import _refresh_balance
    from database.crud import update_holdings

    fixed = 0
    errors = []
    touched_accounts: set = set()
    conn = get_connection()
    try:
        cur = conn.cursor()
        for inv_id in req.investments_ids:
            try:
                cur.execute("""
                    SELECT Accounts_Id, Securities_Id, Date, Action, Quantity, Price_Per_Share,
                           Total_Amount_AccCur, Transactions_Id, Tax_Amount
                    FROM Investments WHERE Investments_Id = %s
                """, (inv_id,))
                row = cur.fetchone()
                if not row:
                    errors.append(f"Inv #{inv_id}: not found")
                    continue
                (accounts_id, sec_id, date, action, qty, price, total_acc_cur, old_tx_id, tax_amount) = row
                if not old_tx_id:
                    errors.append(f"Inv #{inv_id}: no linked transaction to detach from")
                    continue

                cur.execute("SELECT Accounts_Id FROM Transactions WHERE Transactions_Id = %s", (old_tx_id,))
                cash_row = cur.fetchone()
                if not cash_row:
                    errors.append(f"Inv #{inv_id}: linked transaction #{old_tx_id} not found")
                    continue
                cash_account_id = cash_row[0]

                cur.execute("UPDATE Investments SET Transactions_Id = NULL WHERE Investments_Id = %s", (inv_id,))

                sec_name, ticker = None, None
                if sec_id:
                    cur.execute("SELECT Securities_Name, Ticker FROM Securities WHERE Securities_Id = %s", (sec_id,))
                    sec_row = cur.fetchone()
                    if sec_row:
                        sec_name, ticker = sec_row
                payee_id = _find_or_create_payee(cur, sec_name) if sec_name else None
                cash_desc = _build_inv_description(action, sec_name, ticker, qty, price)

                _upsert_cash_transaction(
                    cur, inv_id, int(cash_account_id), int(accounts_id),
                    date, action, total_acc_cur or 0,
                    cash_desc, None, payee_id,
                    tax_amount=float(tax_amount or 0),
                )
                touched_accounts.add(int(cash_account_id))
                fixed += 1
            except Exception as e:
                errors.append(f"Inv #{inv_id}: {e}")

        if touched_accounts:
            _refresh_balance(cur, *touched_accounts)
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()

    if fixed:
        update_holdings()

    return {"fixed": fixed, "errors": errors}


# ── Log Viewer ─────────────────────────────────────────────────────────────────

@router.get("/logs")
def get_logs(lines: int = 500, level: Optional[str] = None, search: Optional[str] = None, file: str = "all"):
    import os
    level_filters = [l.strip() for l in level.split(",") if l.strip()] if level else []

    from config.logfile import log_dir
    app_data_dir = os.getenv("APP_DATA_DIR", ".")
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

    def _find(name: str) -> Optional[str]:
        for p in [
            os.path.join(log_dir(), name),
            os.path.join(app_data_dir, name),
            os.path.join(repo_root, name),
            name,
        ]:
            if os.path.exists(os.path.abspath(p)):
                return os.path.abspath(p)
        return None

    def _read(path: str) -> list[str]:
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                return fh.readlines()
        except Exception:
            return []

    app_path  = _find("app.log")
    sched_path = _find("scheduler.log")

    sources_found = {k: v for k, v in {"app": app_path, "scheduler": sched_path}.items() if v}

    if file == "app":
        raw = _read(app_path) if app_path else []
        used = [app_path] if app_path else []
    elif file == "scheduler":
        raw = _read(sched_path) if sched_path else []
        used = [sched_path] if sched_path else []
    else:  # "all" — merge both, preserve order (they share the same timestamp format)
        raw = sorted(_read(app_path or "") + _read(sched_path or ""))
        used = [p for p in [app_path, sched_path] if p]

    tail = raw[-lines:]
    if level_filters:
        tail = [l for l in tail if any(lvl in l for lvl in level_filters)]
    if search:
        needle = search.lower()
        tail = [l for l in tail if needle in l.lower()]

    return {
        "text": "".join(tail),
        "sources_found": sources_found,
        "sources_used": used,
        "lines": len(tail),
    }


# ── Scheduler Jobs ─────────────────────────────────────────────────────────────

# Built-in job IDs that map to actual Python functions in the scheduler.
# These are seeded into the DB on first call; custom jobs can be added there too.
_BUILTIN_JOB_IDS = {
    "market_data", "daily_backup", "morning_maintenance",
    "weekly_summary", "monthly_summary", "annual_summary", "securities_info",
    "dividend_history", "stock_splits", "recurring_drafts", "credit_card_payments", "bank_balances", "saxo_token_refresh", "import_checks", "data_checks", "market_watch", "market_watch_backtest", "local_watch", "local_watch_backtest", "fund_countries", "morningstar", "news_fetch", "fund_composition",
    "fundamentals", "shiller_cape", "interest_rates", "plan_reminders", "asset_values",
}

_SEED_JOBS = [
    ("market_data",        "Market Data Refresh",    "Downloads latest security prices (Yahoo Finance, TradingView, Solidus) and FX rates.",                         "Every 5 min, 24×7",              True),
    ("daily_backup",       "Daily Backup",           "pg_dump database backup + purge of backups older than the configured retention period.",                         "Daily at 06:00",                 True),
    ("morning_maintenance","Morning Maintenance",     "VACUUM ANALYZE the database, then refresh all AI transaction embeddings.",                                        "Daily at 06:15",                 True),
    ("weekly_summary",     "Weekly AI Summary",      "Generates the AI weekly financial summary. Also runs at startup if the current week's entry is missing.",         "Monday at 07:00",                True),
    ("monthly_summary",    "Monthly AI Summary",     "Generates the AI monthly financial summary for the previous month.",                                               "1st of month at 07:00",          True),
    ("annual_summary",     "Annual AI Summary",      "Writes the AI summary of the year just finished for Reports → Year in Review, from the same figures as the tab: for every account, and for each Account Preset that had one the year before. Runs twice: a first version early in January, then again once late statements, dividends and prices are in. Re-run it on the tab at any time.", "January 2 and 16 at 07:30", True),
    ("securities_info",    "Securities Info",        "Downloads securities metadata (sector, industry, analyst targets, dividends) from Yahoo Finance and TradingView.", "Once per calendar day",          True),
    ("dividend_history",   "Dividend History",       "Downloads full historical dividend records for all tracked securities (heavy — runs weekly).",                     "Sunday at 06:30",                True),
    ("stock_splits",       "Stock Splits",           "Downloads stock split history for all tracked securities from Yahoo Finance and raises a dashboard alert for any newly discovered split.", "Sunday at 07:00", True),
    ("fund_countries",     "Fund Country Exposure",  "Refreshes the country breakdown of every held fund from its provider (iShares daily holdings, Vanguard market allocation, justETF) — funds whose breakdown was typed in by hand are left alone.", "5th of month at 07:30", True),
    ("morningstar",        "Morningstar Category & Style Box", "Fetches the Morningstar Category and Style Box of every ETF and fund from Morningstar's public screener, by ISIN — values set by hand on the Security Detail page are left alone.", "6th of month at 07:30", True),
    ("credit_card_payments", "Card Payment and Interest Amounts", "Recalculates the amount of every credit-card payment template from the card's balance at its latest statement date, and of every interest payment template from the account's rates and balances, so forecasts and drafts use the current figure.", "Daily at 05:45", True),
    ("bank_balances",      "Bank Balances",          "Reads the balance of every bank account linked in Importers → Bank → Enable Banking and stores it, so Cash accounts and the Cash Register show the bank's balance next to Oikos's. Does nothing until a bank is connected; banks allow only a few reads a day.", "Daily at 07:00", True),
    ("saxo_token_refresh", "Saxo Login Keep-alive", "Refreshes the Saxo OpenAPI token every few minutes so the importer never needs re-authorising (Importers → Saxo Bank: connect once), and every 3 hours saves Saxo's closing price of each position for Market Data → Price Feeds. Does nothing until Saxo is connected.", "Every 10 min, 24×7", True),
    ("import_checks",      "Import Checks",          "Asks the connected banks and brokers for new transactions, compares them with Oikos and raises an Imports alert when there is something to import, update or reconcile. It imports nothing. This job only looks for the ones whose time has come: when each is checked is set in Importers → Background Checks.", "Every 5 min, 24×7", True),
    ("data_checks",        "Data Checks",            "Runs the checks behind the fixers in Tools → Database (transfers without their other side, investment transactions without their cash transaction, stock splits never applied, amounts that do not fit together and so on) and raises a Dashboard alert that opens the fixer when one finds something. It fixes nothing by itself.", "Every 60 min, 24×7", True),
    ("market_watch",       "Market Watch",           "Refreshes the Market Watch snapshot — hyperscaler free cash flow, credit spreads, the 10-year Treasury yield and market breadth (Yahoo Finance, TradingView; FRED if a key is set).", "Every 360 min, 24×7", True),
    ("local_watch",        "Local Market Watch",     "Refreshes the Local Market Watch snapshot for the country of usage (Tools → App Settings) — benchmark index trend, breadth of its large caps, the systemic banks and the 10-year spread to Germany (Yahoo Finance; FRED if a key is set).", "Every 360 min, 24×7", True),
    ("local_watch_backtest", "Local Market Watch Back-test", "Re-runs the back-test of the Local Market Watch red rules for the country of usage (index trend, banks, sovereign spread, and the banner rule on those) when a rule changes, on the first Sunday of the month, and once the daily log reaches six months. Every run is stored with its rule version; a Dashboard alert only for a material change. Never edits a threshold.", "On a rule change · 1st Sunday monthly · log at 6 months", True),
    ("market_watch_backtest", "Market Watch Back-test", "Re-runs the back-test of the Market Watch red rules (credit spreads, 10-year yield, plus the daily log) when a rule or threshold changes, on the first Sunday of the month, in mid Feb/May/Aug/Nov after earnings season, and once the daily log reaches six months. Every run is stored with its rule version; a Dashboard alert only for a material change. Never edits a threshold.", "On a rule change · 1st Sunday monthly · mid Feb/May/Aug/Nov", True),
    ("plan_reminders",     "Plan Reminders",         "Sends the morning reminder of your Plan on Telegram: the steps due today, the open ones that are overdue and a heads-up for tomorrow. Sends nothing when there is nothing to say; a restart later in the day does not send it twice.", "Daily at 08:00", True),
    ("recurring_drafts",   "Recurring Drafts",       "Generates draft transactions for all active recurring templates due today or earlier.",                             "Once per calendar day",          True),
    ("signal_notifications", "Signal Notifications", "Computes final signals for all held securities and Altman Z-Score risk zones for all stocks, and records any changes for dashboard notifications. Then sends new Dashboard alerts of the groups switched on under App Settings → Telegram Alerts.", "Every 30 min, 24×7", True),
    ("news_fetch",          "News Fetch",            "Downloads news for held/watchlisted securities (Yahoo Finance), and for institutions and opted-in payees (DuckDuckGo search).", "Every 240 min, 24×7",  True),
    ("fund_composition",    "Fund Composition (X-Ray)", "Downloads ETF/Mutual Fund look-through data (sector weights, top holdings, asset mix, expense ratio) from Yahoo Finance for Portfolio X-Ray.", "2nd of month at 07:30", True),
    ("fundamentals",        "Securities Fundamentals", "Downloads stock financial statements (balance sheet, income statement, cash flow) from Yahoo Finance, feeding the Piotroski F-Score and Altman Z-Score in Securities Analysis.", "3rd of month at 07:30", True),
    ("shiller_cape",        "CAPE Ratios",             "Downloads U.S. Shiller CAPE (shillerdata.com) and country-level CAPE ratios (Siblis Research's free API, 10 countries) feeding the Dashboard's market valuation tile and Market Data -> CAPE Ratios.", "4th of month at 07:30", True),
    ("asset_values",        "Asset Values and Shop Prices", "Downloads the house price indexes used in Reports → Asset Values (ECB Data Portal) and reads the shop prices of the items in Home Inventory whose link leads to a shop Oikos can read. Changes no value: new prices wait for your review.", "8th of month at 07:30", True),
    ("interest_rates",      "Interest Rates",          "Downloads €STR and the ECB deposit rate (ECB Data Portal) plus SOFR, EFFR and the Fed target range (NY Fed). Feeds Market Data -> Rates and the Dashboard's rate-change, €STR/SOFR-move and XEON-tracking alerts.", "Every 120 min, 24×7", True),
]


def _ensure_scheduler_table(cur):
    cur.execute("""
        CREATE TABLE IF NOT EXISTS Scheduler_Jobs (
            job_id       VARCHAR(80) PRIMARY KEY,
            name         VARCHAR(200) NOT NULL,
            description  TEXT,
            schedule     VARCHAR(200),
            enabled      BOOLEAN NOT NULL DEFAULT TRUE,
            last_run     TIMESTAMPTZ,
            last_status  VARCHAR(20),
            last_message TEXT
        )
    """)
    ensure_columns(cur)
    cur.execute("DELETE FROM Scheduler_Jobs WHERE job_id = 'greece_watch'")     # replaced by local_watch
    for job_id, name, desc, schedule, enabled in _SEED_JOBS:
        cur.execute("""
            INSERT INTO Scheduler_Jobs (job_id, name, description, schedule, enabled)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (job_id) DO UPDATE
                SET name        = EXCLUDED.name,
                    description = EXCLUDED.description
                -- schedule and enabled are NOT overwritten so user edits are preserved
        """, (job_id, name, desc, schedule, enabled))


def _run_scheduler_job_fn(job_id: str):
    """Run a task now, in this process, and record its result."""
    import logging
    from config import joblog
    from database.jobs import record
    with joblog.run(job_id, "by hand"):
        try:
            _do_job(job_id)
            record(job_id, "success", "Completed OK")
        except Exception as e:
            logging.error(f"Scheduler job failed [{job_id}]: {e}", exc_info=True)
            record(job_id, "error", str(e))


def _do_job(job_id: str):
    if job_id == "market_data":
        from data.downloaders import (
            download_historical_prices_from_yahoo,
            download_historical_prices_from_tradingview,
            refresh_bond_prices,
            download_historical_fx,
        )
        download_historical_prices_from_yahoo(tsperiod="1d")
        download_historical_prices_from_tradingview(tsperiod="1d")
        try:
            refresh_bond_prices()
        finally:                                             # exchange rates do not wait for the bond list
            download_historical_fx(tsperiod="3d")
    elif job_id == "daily_backup":
        from datetime import datetime, timedelta
        from database.backup import DatabaseBackup
        bm = DatabaseBackup()
        bm.create_backup()
        cutoff = datetime.now() - timedelta(days=30)
        for b in bm.get_backup_history():
            if b["modified"] < cutoff:
                bm.delete_backup(b["filename"])
    elif job_id == "morning_maintenance":
        from ai.update_vector import update_all_embeddings
        mc = get_connection()
        mc.autocommit = True
        with mc.cursor() as cur:
            cur.execute("VACUUM ANALYZE")
        mc.close()
        update_all_embeddings()
    elif job_id == "weekly_summary":
        from ai.weekly_summary import run as run_weekly_summary
        run_weekly_summary()
    elif job_id == "monthly_summary":
        from ai.monthly_summary import run as run_monthly_summary
        run_monthly_summary()
    elif job_id == "annual_summary":
        from ai.annual_summary import run_claimed as run_annual_summary
        run_annual_summary()
    elif job_id == "securities_info":
        from data.downloaders import (
            download_securities_info_from_yahoo,
            download_securities_info_from_tradingview,
        )
        download_securities_info_from_yahoo()
        download_securities_info_from_tradingview()
    elif job_id == "dividend_history":
        from data.downloaders import download_dividend_history
        download_dividend_history()
    elif job_id == "stock_splits":
        from data.downloaders import download_stock_splits
        download_stock_splits()
    elif job_id == "morningstar":
        from data.morningstar import download_morningstar
        res = download_morningstar()
        if res["errors"]:
            raise RuntimeError(f"{res['errors']} fund(s) failed")
    elif job_id == "fund_countries":
        from data.country_exposure_downloader import download_country_exposure
        res = download_country_exposure()
        if res["errors"]:
            raise RuntimeError(f"{res['errors']} fund(s) failed: " + "; ".join(f['name'] + ': ' + f['message'] for f in res['funds'] if f['status'] == 'error'))
    elif job_id == "local_watch_backtest":
        from api.routers.local_watch import run_and_store as _lbt_run
        _lbt_run("manual (scheduler)")
    elif job_id == "local_watch":
        from api.routers.local_watch import refresh_cache as _lw_refresh
        _lw_refresh()
    elif job_id == "market_watch_backtest":
        from api.routers.market_watch import run_and_store
        run_and_store("manual (scheduler)")
    elif job_id == "market_watch":
        from api.routers.market_watch import refresh_cache
        refresh_cache()
    elif job_id == "bank_balances":
        from data.enablebanking import refresh_balances
        refresh_balances()
    elif job_id == "saxo_token_refresh":
        from data.saxo_session import ensure_access_token
        ensure_access_token(force=True)
    elif job_id == "import_checks":
        from data.import_checks import run as run_import_checks
        run_import_checks()
    elif job_id == "data_checks":
        from database.data_checks import run as run_data_checks
        run_data_checks()
    elif job_id == "asset_values":
        from database.asset_values import monthly_update
        monthly_update()
    elif job_id == "credit_card_payments":
        from database.interest_payments import refresh_calculated_templates
        refresh_calculated_templates()
    elif job_id == "recurring_drafts":
        from database.crud import generate_draft_transactions
        generate_draft_transactions()
    elif job_id == "plan_reminders":
        from database.plan import send_reminders
        send_reminders(force=True)
    elif job_id == "signal_notifications":
        from database.queries import refresh_signal_notifications, refresh_fundamentals_notifications
        refresh_signal_notifications()
        refresh_fundamentals_notifications()
        from database.action_signal import refresh_action_signals
        refresh_action_signals()
        from database.alert_groups import send_new_alert_telegrams
        send_new_alert_telegrams()
    elif job_id == "news_fetch":
        from ai.news_fetch import run as run_news_fetch
        run_news_fetch()
    elif job_id == "fund_composition":
        from data.downloaders import download_fund_composition
        download_fund_composition()
    elif job_id == "fundamentals":
        from data.downloaders import download_securities_fundamentals
        download_securities_fundamentals()
    elif job_id == "shiller_cape":
        from data.downloaders import download_shiller_cape, download_country_cape_ratios
        download_shiller_cape()
        download_country_cape_ratios()
    elif job_id == "interest_rates":
        from data.downloaders import download_interest_rates
        result = download_interest_rates()
        if result["errors"]:
            raise RuntimeError("; ".join(result["errors"]))
    else:
        raise ValueError(f"No runnable function for custom job '{job_id}'")


@router.get("/scheduler-jobs")
def get_scheduler_jobs():
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_scheduler_table(cur)
            conn.commit()
            cur.execute("""
                SELECT job_id, name, description, schedule, enabled,
                       last_run::text, last_status, last_message, Fail_Count, Failing_Since::text
                FROM Scheduler_Jobs ORDER BY job_id
            """)
            cols = [d[0] for d in cur.description]
            rows = [dict(zip(cols, r)) for r in cur.fetchall()]
        return rows
    finally:
        conn.close()


@router.get("/scheduler-jobs/{job_id}/log")
def get_scheduler_job_log(job_id: str, all_runs: bool = False, level: Optional[str] = None, search: Optional[str] = None, lines: int = 2000):
    """The log lines of one task: its last run, or every run kept."""
    from config import joblog
    if not joblog.valid_id(job_id):
        raise HTTPException(404, "Job not found")
    return joblog.read(job_id, last_run=not all_runs, levels=[x.strip() for x in (level or "").split(",") if x.strip()], search=search or "", lines=lines)


@router.post("/scheduler-jobs")
def create_scheduler_job(data: dict):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_scheduler_table(cur)
            cur.execute("""
                INSERT INTO Scheduler_Jobs (job_id, name, description, schedule, enabled)
                VALUES (%s, %s, %s, %s, %s)
            """, (
                data.get("job_id"), data.get("name"),
                data.get("description"), data.get("schedule"),
                bool(data.get("enabled", True)),
            ))
        conn.commit()
        return {"created": data.get("job_id")}
    except Exception as e:
        conn.rollback()
        raise HTTPException(400, str(e))
    finally:
        conn.close()


@router.put("/scheduler-jobs/{job_id}")
def update_scheduler_job(job_id: str, data: dict):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE Scheduler_Jobs
                SET name=%s, description=%s, schedule=%s, enabled=%s
                WHERE job_id=%s
            """, (
                data.get("name"), data.get("description"),
                data.get("schedule"), bool(data.get("enabled", True)),
                job_id,
            ))
            if cur.rowcount == 0:
                raise HTTPException(404, "Job not found")
        conn.commit()
        return {"updated": job_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(400, str(e))
    finally:
        conn.close()


@router.delete("/scheduler-jobs/{job_id}")
def delete_scheduler_job(job_id: str):
    if job_id in _BUILTIN_JOB_IDS:
        raise HTTPException(400, "Built-in jobs cannot be deleted.")
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM Scheduler_Jobs WHERE job_id = %s", (job_id,))
            if cur.rowcount == 0:
                raise HTTPException(404, "Job not found")
        conn.commit()
        return {"deleted": job_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(400, str(e))
    finally:
        conn.close()


@router.post("/run-scheduler-job/{job_id}")
def trigger_scheduler_job(job_id: str):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_scheduler_table(cur)
            cur.execute("SELECT 1 FROM Scheduler_Jobs WHERE job_id = %s", (job_id,))
            if not cur.fetchone():
                raise HTTPException(404, f"Unknown job: {job_id}")
        conn.commit()
    finally:
        conn.close()
    t = threading.Thread(target=_run_scheduler_job_fn, args=(job_id,), daemon=True)
    t.start()
    return {"triggered": job_id, "message": f"Job '{job_id}' started in background — check the Log Viewer for progress."}
