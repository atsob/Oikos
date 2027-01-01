"""Bank Import & Reconciliation API endpoints."""
from __future__ import annotations

import logging
import io
import math
import pandas as pd
from datetime import date as _date
from typing import List, Optional
from fastapi import APIRouter, UploadFile, File, HTTPException, Query, Request
from pydantic import BaseModel
from database.connection import get_connection, get_db
from database import crud

router = APIRouter()


def _df(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


# ── Reconciled flag on import previews ────────────────────────────────────────

def _mark_reconciled(resp):
    """Tell, on each preview row already in the app (status "exists"), whether that row is reconciled.

    Rows are found by their description, the same key the importers' duplicate check uses. A cash row carries its own
    Reconciled flag; an investment row has none, so it takes the flag of the cash transaction it is linked to, and gets
    None (nothing to reconcile) when it has no cash leg. Adds `reconciled` (True / False / None) to those rows only.
    """
    if not isinstance(resp, dict):
        return resp
    rows = [r for v in resp.values() if isinstance(v, list) for r in v
            if isinstance(r, dict) and r.get("status") == "exists"]
    descs = list({str(r.get("desc") or r.get("description") or "") for r in rows} - {""})
    if not descs:
        return resp
    try:
        with get_db() as conn:
            cur = conn.cursor()
            cur.execute("""
                SELECT Description, BOOL_AND(Reconciled) FROM Transactions
                WHERE Description = ANY(%s) GROUP BY Description
            """, (descs,))
            tx = {d: bool(f) for d, f in cur.fetchall()}
            cur.execute("""
                SELECT i.Description, BOOL_AND(t.Reconciled) FROM Investments i
                LEFT JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
                WHERE i.Description = ANY(%s) GROUP BY i.Description
            """, (descs,))
            inv = {d: f for d, f in cur.fetchall()}
    except Exception:
        return resp   # the flag is a hint: a failed lookup must not break the preview
    for r in rows:
        d = str(r.get("desc") or r.get("description") or "")
        r["reconciled"] = inv[d] if d in inv else tx.get(d)
    return resp


def _with_reconciled(fn):
    """Decorator for the import preview endpoints: adds the reconciled flag to their rows (see _mark_reconciled)."""
    import functools
    import inspect
    if inspect.iscoroutinefunction(fn):
        @functools.wraps(fn)
        async def _a(*args, **kwargs):
            return _mark_reconciled(await fn(*args, **kwargs))
        return _a

    @functools.wraps(fn)
    def _s(*args, **kwargs):
        return _mark_reconciled(fn(*args, **kwargs))
    return _s


# ── Accounts ──────────────────────────────────────────────────────────────────

@router.get("/accounts")
def get_bank_accounts():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT a.Accounts_Id AS id, a.Accounts_Name AS name,
                   a.Accounts_Type AS type, a.Accounts_Balance AS balance,
                   c.Currencies_ShortName AS currency
            FROM Accounts a
            LEFT JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
            WHERE a.Accounts_Type IN ('Checking','Savings','Cash','Credit Card')
              AND a.Is_Active = TRUE
            ORDER BY a.Accounts_Name
        """, conn)
    return _df(df)


@router.get("/all-accounts")
def get_all_accounts():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT a.Accounts_Id AS id, a.Accounts_Name AS name,
                   a.Accounts_Type AS type, a.Accounts_Balance AS balance,
                   c.Currencies_ShortName AS currency
            FROM Accounts a
            LEFT JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
            WHERE a.Is_Active = TRUE
            ORDER BY a.Accounts_Name
        """, conn)
    return _df(df)


# ── Import Profiles ───────────────────────────────────────────────────────────

@router.get("/import-profiles")
def list_import_profiles():
    from database.queries import get_import_profiles, _ensure_import_tables
    conn = get_connection()
    _ensure_import_tables(conn)
    conn.close()
    df = get_import_profiles()
    return _df(df) if not df.empty else []


@router.post("/import-profiles")
def create_import_profile(data: dict):
    from database.queries import save_import_profile
    try:
        save_import_profile(data)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.delete("/import-profiles/{profile_id}")
def delete_import_profile_endpoint(profile_id: int):
    from database.queries import delete_import_profile
    try:
        delete_import_profile(profile_id)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Payee Rules ───────────────────────────────────────────────────────────────

@router.get("/payee-rules")
def list_payee_rules():
    from database.queries import get_payee_rules, _ensure_import_tables
    conn = get_connection()
    _ensure_import_tables(conn)
    conn.close()
    df = get_payee_rules()
    return _df(df) if not df.empty else []


@router.post("/payee-rules")
def create_payee_rule(data: dict):
    from database.queries import save_payee_rule
    try:
        save_payee_rule(
            data["pattern"],
            data.get("match_type", "contains"),
            data.get("payees_id"),
            data.get("categories_id"),
            int(data.get("priority", 0)),
        )
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.put("/payee-rules/{rule_id}")
def update_payee_rule_endpoint(rule_id: int, data: dict):
    from database.queries import update_payee_rule
    try:
        update_payee_rule(
            rule_id,
            data["pattern"],
            data.get("match_type", "contains"),
            data.get("payees_id"),
            data.get("categories_id"),
            int(data.get("priority", 0)),
        )
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.delete("/payee-rules/{rule_id}")
def delete_payee_rule_endpoint(rule_id: int):
    from database.queries import delete_payee_rule
    try:
        delete_payee_rule(rule_id)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Payees & Categories ───────────────────────────────────────────────────────

@router.get("/payees")
def list_payees():
    with get_db() as conn:
        df = pd.read_sql(
            "SELECT Payees_Id AS id, Payees_Name AS name FROM Payees ORDER BY Payees_Name",
            conn,
        )
    return _df(df)


@router.get("/categories")
def list_categories():
    with get_db() as conn:
        df = pd.read_sql("""
            WITH RECURSIVE ch AS (
                SELECT Categories_Id, Categories_Name::TEXT AS full_path
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.full_path || ' : ' || c.Categories_Name
                FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
            )
            SELECT ch.Categories_Id AS id, ch.full_path AS name,
                   COUNT(s.Splits_Id) AS usage_count
            FROM ch
            LEFT JOIN Splits s ON s.Categories_Id = ch.Categories_Id
            GROUP BY ch.Categories_Id, ch.full_path
            ORDER BY usage_count DESC, ch.full_path
        """, conn)
    return _df(df)


@router.get("/payee-category-usage")
def get_payee_category_usage():
    """Return category usage counts grouped by payee name, for smart category pre-selection."""
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT p.Payees_Name AS payee_name,
                   s.Categories_Id AS category_id,
                   COUNT(*) AS usage_count
            FROM Transactions t
            JOIN Payees p ON p.Payees_Id = t.Payees_Id
            JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
            WHERE s.Categories_Id IS NOT NULL
            GROUP BY p.Payees_Name, s.Categories_Id
            ORDER BY p.Payees_Name, usage_count DESC
        """, conn)
    return _df(df)


# ── Statement Parse ───────────────────────────────────────────────────────────

@router.post("/parse-statement")
async def parse_statement_endpoint(
    file: UploadFile = File(...),
    profile_id: int = Query(...),
):
    """Parse uploaded bank statement using the given import profile.
    Returns rows: date, description, amount, balance.
    """
    from database.queries import get_import_profiles
    profiles_df = get_import_profiles()
    row = profiles_df[profiles_df["profile_id"] == profile_id]
    if row.empty:
        raise HTTPException(404, f"Profile {profile_id} not found")
    profile = row.iloc[0].to_dict()

    file_bytes = await file.read()
    from api.bank_parse import parse_statement
    df = parse_statement(file_bytes, file.filename or "upload", profile)
    if df.empty:
        return {"rows": [], "error": "No valid transactions found"}
    df["date"] = df["date"].astype(str)
    return {"rows": _df(df)}


# ── App Transactions for matching ─────────────────────────────────────────────

@router.post("/match-statement")
def match_statement(data: dict):
    """Import & Reconcile: match a statement's rows ({date, description, amount, payee…}) against the account's transactions —
    see data/bank_match.py. -> {rows: the review list, payee_assign: {row index: {payee_name, category_id}}}"""
    from data import bank_match as bm
    account_id, rows = data.get("account_id"), data.get("rows") or []
    if not account_id:
        raise HTTPException(400, "account_id is required")
    known = bm.payees_and_rules()                # before the connection below: see there
    with get_db() as conn:
        return bm.match_statement(conn.cursor(), int(account_id), rows,
                                  float(data.get("day_window", bm.DEFAULT_DAY_WINDOW)), float(data.get("amount_tol_pct", bm.DEFAULT_TOL_PCT)),
                                  _date.fromisoformat(data["today"]) if data.get("today") else None, **known)


@router.post("/match-rows")
def match_rows(data: dict):
    """Import & Reconcile, matched by hand: {account_id, tx_id, rows: [{_idx, date, description, amount}]} -> {rows: the same rows
    with their match}. Nothing is changed: that is for Apply."""
    from data import bank_match as bm
    with get_db() as conn:
        try:
            return {"rows": bm.match_by_hand(conn.cursor(), int(data["account_id"]), int(data["tx_id"]), data.get("rows") or [])}
        except (KeyError, TypeError):
            raise HTTPException(400, "account_id, tx_id and rows are required")
        except ValueError as e:
            raise HTTPException(400, str(e))


@router.post("/suggest-payees")
def suggest_payees(data: dict):
    """Payee and category for the new rows of Import & Reconcile, from what the same or a similar bank text was given before.
    {rows: [{idx, description, amount, payee_name}], matched: [{description, amount, date, tx_id}]} -> {suggestions: {idx: …}, hosted_ai}"""
    from ai.import_suggest import suggest_rows
    from config.settings import ENV_CONFIG
    from database.queries import _ensure_import_tables
    with get_db() as conn:
        _ensure_import_tables(conn)
        found = suggest_rows(conn.cursor(), data.get("rows") or [], data.get("matched") or [])
    return {"suggestions": found, "hosted_ai": ENV_CONFIG["ai_provider"] == "anthropic"}


@router.post("/suggest-payee-ai")
def suggest_payee_ai(data: dict):
    """The AI's suggestion for one row {description, amount}, or null. One row a call, so the page can show progress and stop."""
    from ai.import_suggest import suggest_ai
    try:
        return {"suggestion": suggest_ai(str(data.get("description") or ""), float(data["amount"]))}
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "description and amount are required")
    except Exception as e:
        logging.exception("AI payee suggestion failed")
        raise HTTPException(502, f"The AI could not be reached: {type(e).__name__}")


@router.get("/balance-at")
def get_balance_at(account_id: int, date: str):
    """The account's balance on a date: its transactions up to and including that day, drafts left out. Import &
    Reconcile compares it with the statement's closing balance (the account's own balance also counts later rows)."""
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""SELECT COALESCE(SUM(Total_Amount), 0) FROM Transactions
                       WHERE Accounts_Id = %s AND Date <= %s AND NOT COALESCE(Is_Draft, FALSE)""", (account_id, date))
        return {"balance": float(cur.fetchone()[0])}


def _ensure_deleted_table(cur):
    """Transactions deleted by Import & Reconcile, kept whole (with their splits) so the import can be undone."""
    cur.execute("""CREATE TABLE IF NOT EXISTS Import_Deleted_Transactions (
                       Id SERIAL PRIMARY KEY, Session_Id INTEGER, Transactions_Id INTEGER,
                       Tx JSONB NOT NULL, Splits JSONB NOT NULL, Deleted_At TIMESTAMP DEFAULT NOW())""")


def _delete_from_statement(cur, tx_id: int, account_id: int) -> dict:
    """Import & Reconcile's Delete of a transaction in Oikos that is not in the statement (a duplicate). Kept whole
    for Undo. Refused for a transfer, an investment's cash side and a margin-managed row: those are deleted in the
    Cash Register, where the other side is dealt with too."""
    from database.margin import refuse_if_managed
    cur.execute("SELECT row_to_json(t)::jsonb FROM Transactions t WHERE Transactions_Id = %s AND Accounts_Id = %s",
                (tx_id, account_id))
    r = cur.fetchone()
    if r is None:
        raise ValueError("not found in this account")
    tx = r[0]
    if tx.get("transfers_id"):
        raise ValueError("it is a transfer: delete it in the Cash Register")
    cur.execute("SELECT 1 FROM Investments WHERE Transactions_Id = %s LIMIT 1", (tx_id,))
    if cur.fetchone():
        raise ValueError("it is the cash side of an investment: delete it in the Cash Register")
    refuse_if_managed(cur, [tx_id], None)
    cur.execute("SELECT COALESCE(jsonb_agg(row_to_json(s)::jsonb), '[]'::jsonb) FROM Splits s WHERE Transactions_Id = %s",
                (tx_id,))
    splits = cur.fetchone()[0]
    cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
    cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s", (tx_id,))
    return {"tx": tx, "splits": splits}


@router.post("/undo-deletes/{session_id}")
def undo_import_deletes(session_id: int):
    """Put back the transactions an Import & Reconcile session deleted, with their ids and splits."""
    import json
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_deleted_table(cur)
        cur.execute("SELECT Id, Tx, Splits FROM Import_Deleted_Transactions WHERE Session_Id = %s ORDER BY Id",
                    (session_id,))
        rows = cur.fetchall()
        accounts = set()
        for rid, tx, splits in rows:
            cur.execute("INSERT INTO Transactions SELECT * FROM jsonb_populate_record(NULL::Transactions, %s::jsonb)",
                        (json.dumps(tx),))
            for sp in splits:
                cur.execute("INSERT INTO Splits SELECT * FROM jsonb_populate_record(NULL::Splits, %s::jsonb)",
                            (json.dumps(sp),))
            cur.execute("DELETE FROM Import_Deleted_Transactions WHERE Id = %s", (rid,))
            accounts.add(tx.get("accounts_id"))
        crud.refresh_account_balance(cur, *accounts)
        conn.commit()
        return {"restored": len(rows)}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()



# ── Broker reconcile (Saxo / IB): what Oikos has against what the broker booked ──

# The sign of an investment's cash effect, by action, where the broker record gives an unsigned total
_CASH_SIGN = {"Buy": -1, "BuyToCover": -1, "MiscExp": -1, "IntExp": -1, "CashOut": -1,
              "Sell": 1, "ShortSell": 1, "Dividend": 1, "RtrnCap": 1, "IntInc": 1, "MiscInc": 1, "CashIn": 1}


def _broker_cash(r: dict) -> float | None:
    """The cash a broker record moves in the account's currency: Saxo's booked amount where it gives one, else the
    total with the action's sign, a dividend net of its withholding."""
    if r.get("booked_cash") is not None:
        return float(r["booked_cash"])
    sign = _CASH_SIGN.get(r.get("action"))
    if sign is None or r.get("total_eur") is None:
        return None
    return sign * float(r["total_eur"]) + float(r.get("tax_amount_eur") or 0)


@router.post("/broker-reconcile")
def broker_reconcile(data: dict):
    """Compare a Saxo or IB preview with Oikos.

    data = {broker: 'saxo' | 'ib', records: [preview records, with status], inv_account_ids: [int],
            cash_account_id: int | null, date_from: str | null, date_to: str | null}

    Returns rows of four kinds and a cash check:
      amount_diff  an imported record whose cash in Oikos is not what the broker booked (Saxo: every record, it books
                   exact amounts; IB: records in the account's currency, a commission split over several rows compared
                   as their sum; IB's own conversions of other currencies are not recomputed here)
      oikos_link   an Oikos investment in the period that no broker record names, with a not-yet-imported broker
                   record of the same day, action and amount: Link gives it that record's reference
      oikos_only   an Oikos investment in the period that no broker record names, and none to link it to
      oikos_later  an Oikos investment dated after statement_to, the statement's last day: not in it yet
    IB: a trade typed in by hand is linked to the IB record of the same day, action and quantity (and ISIN, or price)
    even when its amount differs; IB's commission and total are then offered as a correction ("fixes": the commission,
    price, total and cash each Oikos row takes; a commission split over several rows is corrected row by row).
    Saxo, Revolut: recognised the same way (the security by the importer's own match or its ticker, else by price), but only
    the cash is corrected (a "cash_only" fix): their records do not give the commission apart, so the one typed in stays.
    amount_diff rows carry "descs", the preview records they cover; "tx_matches" maps each broker cash record found in
    Oikos to its entry ({desc: {tx_id, reconciled}}), so the preview can show one line per record.
    "reconcile" lists the cash entries not yet reconciled that match an IB record to the cent: trades' cash sides and,
    from tx_records, deposits, fees and the like. The cash check takes IB's own cash balance for the date from
    broker_cash ({date: amount}, the statement's Cash Report / Equity Summary) when there is one.
    """
    import re
    from datetime import date as _d
    broker = data.get("broker")
    recs = [r for r in (data.get("records") or []) if r.get("desc")]
    acc_ids = [int(a) for a in (data.get("inv_account_ids") or []) if a]
    if broker not in ("saxo", "ib", "revolut", "alpha") or not acc_ids:
        raise HTTPException(400, "broker and inv_account_ids are required")
    dates = sorted(str(r.get("date"))[:10] for r in recs if r.get("date"))
    d_from = data.get("date_from") or (dates[0] if dates else None)
    d_to = data.get("date_to") or (dates[-1] if dates else None)
    # The last day the statement covers, often after its last record. Without a date filter the period runs to it, so an Oikos trade in between is not missed.
    st_end = str(data.get("statement_to") or "")[:10] or None
    if st_end and not data.get("date_to"):
        d_to = max(d_to or st_end, st_end)
    # Oikos trades after that day cannot be in the statement: listed as such ("oikos_later"), for a recent statement whose end is not filtered away
    later_from = st_end if st_end and d_to and d_to >= st_end and (_d.today() - _d.fromisoformat(st_end)).days <= 14 else None
    corrects = broker in ("ib", "alpha")        # a trade typed in by hand is recognised by what was traded, and takes the broker's commission, price and total
    at = "on the confirmation" if broker == "alpha" else "at IB"
    rows: list = []
    with get_db() as conn:
        cur = conn.cursor()
        descs = [r["desc"] for r in recs]
        cur.execute("""SELECT i.Description, i.Investments_Id, i.Transactions_Id, t.Total_Amount, t.Accounts_Id,
                              i.Booked_Cash_AccCur, i.Commission, t.Reconciled
                       FROM Investments i LEFT JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
                       WHERE i.Description = ANY(%s)""", (descs,))
        in_db, inv_comm, tx_rec = {}, {}, {}
        for d, iid, tid, amt, cacc, booked, comm, rec in cur.fetchall():
            in_db[d] = (iid, tid, amt, cacc, booked)
            inv_comm[d] = float(comm or 0)
            if tid:
                tx_rec[tid] = bool(rec)
        reconcile: dict = {}      # tx id -> what it is, for the cash entries that match the broker to the cent
        tx_matches: dict = {}     # broker cash record desc -> the Oikos cash entry it matches to the cent

        def _fix(r, inv_id, tx_id):
            """What an Oikos row takes from an IB record of the account's currency to match it."""
            return {"inv_id": inv_id, "tx_id": tx_id, "commission": float(r.get("commission") or 0),
                    "price": r.get("price"), "total": float(r["total_eur"]), "cash": _broker_cash(r)}

        def _cash_fix(r, inv_id, tx_id, total, cash):
            """Saxo, Revolut: the cash the broker booked. The trade's total follows when it was that same cash (not a margin trade's)."""
            bc = _broker_cash(r)
            follows = total is not None and cash is not None and abs(abs(float(total)) - abs(float(cash))) < 0.005
            return {"inv_id": inv_id, "tx_id": tx_id, "commission": None, "price": None,
                    "total": abs(bc) if follows else None, "cash": bc, "cash_only": True}

        # 1. amounts of what is already imported
        groups: dict = {}
        for r in recs:
            if r["desc"] not in in_db:
                continue
            key = re.sub(r"#\d+$", "", r["desc"]) if broker == "ib" else r["desc"]
            groups.setdefault(key, []).append(r)
        for key, grp in groups.items():
            if broker == "ib" and any(float(r.get("fx_rate") or 1) != 1 for r in grp):
                continue
            bc = [_broker_cash(r) for r in grp]
            have = [in_db[r["desc"]] for r in grp]
            if any(b is None for b in bc) or any(h[1] is None for h in have):
                continue
            broker_amt, oikos_amt = round(sum(bc), 8), round(sum(float(h[2]) for h in have), 8)
            r0 = grp[0]
            if abs(broker_amt - oikos_amt) < 0.005:
                for h in have:
                    if not tx_rec.get(h[1]):
                        reconcile[h[1]] = f"{str(r0.get('date'))[:10]} {r0.get('action')} {r0.get('symbol') or ''}"
                continue
            fixes = [_fix(r, in_db[r["desc"]][0], in_db[r["desc"]][1]) for r in grp] if corrects else None
            o_comm, b_comm = sum(inv_comm[r["desc"]] for r in grp), sum(float(r.get("commission") or 0) for r in grp)
            rows.append({
                "kind": "amount_diff", "desc": key, "descs": [r["desc"] for r in grp], "date": str(r0.get("date"))[:10], "action": r0.get("action"),
                "symbol": r0.get("symbol") or "", "name": r0.get("name") or "",
                "oikos_amount": oikos_amt, "broker_amount": broker_amt,
                "inv_id": have[0][0], "tx_id": have[0][1],
                "can_update": len(grp) == 1 or bool(fixes), "fixes": fixes,
                "why": (f"commission {o_comm:.2f} in Oikos, {b_comm:.4g} {at}" if corrects and abs(o_comm - b_comm) >= 0.005
                        else "IB keeps fractions of a cent" if fixes and abs(broker_amt - oikos_amt) < 0.01
                        else "" if len(grp) == 1 or fixes else "a commission split over several rows: edit them in Investments"),
            })

        # 2. Oikos investments in the period that no broker record names
        if d_from and d_to:
            cur.execute("""SELECT i.Investments_Id, i.Accounts_Id, i.Date::text, i.Action::text,
                                  COALESCE(i.Description, ''), i.Total_Amount_AccCur, i.Transactions_Id, t.Total_Amount,
                                  COALESCE(s.Ticker, ''), COALESCE(s.Securities_Name, ''),
                                  i.Quantity, i.Price_Per_Share, i.Commission, COALESCE(s.ISIN, ''), t.Reconciled, i.Securities_Id
                           FROM Investments i
                           LEFT JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
                           LEFT JOIN Securities s ON s.Securities_Id = i.Securities_Id
                           WHERE i.Accounts_Id = ANY(%s) AND i.Date BETWEEN %s AND %s
                           ORDER BY i.Date""", (acc_ids, d_from, "9999-12-31" if later_from else d_to))
            known = set(descs)
            free = [r for r in recs if r["desc"] not in in_db]      # broker records not imported yet
            taken: set = set()
            oikos_rows = [r_ for r_ in cur.fetchall() if r_[4] not in known]
            if broker == "alpha":    # a confirmation covers one side of one day: only what it could have listed is missing from it
                covered = {(str(r["date"])[:10], r["action"], r.get("account_id")) for r in recs}
                oikos_rows = [r_ for r_ in oikos_rows if (r_[2], r_[3], r_[1]) in covered]
            if later_from:           # one that already has the broker's reference came with another statement
                prefix = {"ib": "IB|", "saxo": "SAXO|", "revolut": "REV"}[broker]
                oikos_rows = [r_ for r_ in oikos_rows if r_[2] <= later_from or not r_[4].upper().startswith(prefix)]

            def _same_trade(r, qty, price, isin):
                """An IB record for the same trade typed in by hand: same quantity, and the same ISIN (or, without one, price)."""
                if qty is None or r.get("quantity") is None or abs(abs(float(qty)) - float(r["quantity"])) > 0.00005:
                    return False
                if isin and r.get("isin"):
                    return isin.upper() == str(r["isin"]).upper()
                return price is not None and r.get("price") is not None and abs(float(price) - float(r["price"])) <= 0.01 * max(float(r["price"]), 0.01)

            sec_of: dict = {}        # Saxo, Revolut: the security the importer itself would book each symbol under
            if not corrects and oikos_rows and free:
                from importlib import import_module
                mod = import_module("data.saxo_connector" if broker == "saxo" else "data.revolut_importer")
                sec_of = {k: v[0] for k, v in mod.preview_security_matches(
                    [{"name": "", "currency": "", "asset_category": "", **r} for r in free]).items()}

            def _root(sym):
                return re.split(r"[:.]", str(sym or "").upper())[0]

            def _same_security(r, sec_id, ticker):
                known = sec_of.get(r.get("symbol"))
                return (known is not None and known == sec_id) or (bool(ticker) and _root(ticker) == _root(r.get("symbol")))

            # by amount first (any record), then by what was traded — so an exact match is never taken by a near one.
            # "trade" is the same security; "price" (Saxo, Revolut) only when the importer does not know the symbol
            links: dict = {}
            for by in ("amount", "trade") if corrects else ("amount", "trade", "price"):
                for iid, acc, dt, action, desc, tot, tid, cash, ticker, sname, qty, price, comm, isin, rec, sec_id in oikos_rows:
                    if iid in links:
                        continue
                    amount = float(cash) if cash is not None else None
                    for r in free:
                        if broker == "alpha" and r.get("account_id") != acc:      # its confirmation goes to another account
                            continue
                        if r["desc"] in taken or str(r.get("date"))[:10] != dt or r.get("action") != action:
                            continue
                        if by == "amount":
                            bc = _broker_cash(r)
                            same_amt = bc is not None and amount is not None and abs(bc - amount) < 0.006
                            same_tot = r.get("total_eur") is not None and tot is not None and abs(abs(float(r["total_eur"])) - abs(float(tot))) < 0.006
                            hit = same_amt or same_tot
                        elif corrects:
                            hit = _same_trade(r, qty, price, isin)
                        elif not qty or abs(abs(float(qty)) - float(r.get("quantity") or 0)) > 0.00005:
                            hit = False
                        elif by == "trade":
                            hit = _same_security(r, sec_id, ticker)
                        else:
                            hit = sec_of.get(r.get("symbol")) is None and _same_trade(r, qty, price, "")
                        if hit:
                            links[iid] = (r, by)
                            taken.add(r["desc"])
                            break
            for iid, acc, dt, action, desc, tot, tid, cash, ticker, sname, qty, price, comm, isin, rec, _sec in oikos_rows:
                amount = float(cash) if cash is not None else None
                link, by = links.get(iid, (None, None))
                bc = _broker_cash(link) if link else None
                differs = link is not None and bc is not None and amount is not None and abs(bc - amount) >= 0.005
                fix = None
                if differs and tid and corrects:
                    fix = _fix(link, iid, tid) if float(link.get("fx_rate") or 1) == 1 else None
                elif differs and tid:
                    fix = _cash_fix(link, iid, tid, tot, amount)
                if link and not differs and tid and not rec:
                    reconcile[tid] = f"{dt} {action} {ticker}"
                why = ""
                if link and by == "price":
                    why = f"recognised by its price: check that it is {sname or ticker}"
                elif fix and corrects:
                    o_comm, b_comm = float(comm or 0), float(link.get("commission") or 0)
                    parts = []
                    if abs(o_comm - b_comm) >= 0.005:
                        parts.append(f"commission {o_comm:.2f} in Oikos, {b_comm:.4g} {at}")
                    if price is not None and link.get("price") is not None and abs(float(price) - float(link["price"])) >= 0.00005:
                        parts.append(f"price {float(price):g} in Oikos, {float(link['price']):g} {at}")
                    why = "; ".join(parts) or "the cash differs"
                rows.append({
                    "kind": "oikos_link" if link else "oikos_later" if later_from and dt > later_from else "oikos_only", "inv_id": iid, "tx_id": tid, "date": dt,
                    "action": action, "symbol": ticker, "name": sname, "description": desc,
                    "oikos_amount": amount, "broker_amount": bc,
                    "link_desc": link["desc"] if link else None,
                    "link_name": (link.get("name") or link.get("symbol") or "") if link else None,
                    "link_by": by, "fixes": [fix] if fix else None, "why": why,
                })

        # 3. cash check
        cash_acc = data.get("cash_account_id")
        if not cash_acc:
            cur.execute("""SELECT t.Accounts_Id FROM Investments i JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
                           WHERE i.Accounts_Id = ANY(%s) GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1""", (acc_ids,))
            r = cur.fetchone()
            cash_acc = r[0] if r else None
        cash = None
        if cash_acc and broker != "alpha":           # a confirmation says nothing about the cash balance
            on = d_to or str(_d.today())
            bcash = data.get("broker_cash") or {}
            if broker == "ib" and bcash and on not in bcash:
                # IB's cash is as of the statement's last day, which is often after the last record or the date filter's end
                # (a statement to yesterday, trades two days ago): check on that day, so IB's figure is used, not asked for
                later = sorted(k for k in bcash if k >= on)
                on = later[0] if later else max(bcash)
            cur.execute("SELECT Accounts_Name FROM Accounts WHERE Accounts_Id = %s", (cash_acc,))
            name = (cur.fetchone() or [""])[0]
            cur.execute("""SELECT COALESCE(SUM(Total_Amount), 0) FROM Transactions
                           WHERE Accounts_Id = %s AND Date <= %s AND NOT COALESCE(Is_Draft, FALSE)""", (cash_acc, on))
            cash = {"account_id": cash_acc, "account_name": name, "date": on,
                    "oikos": round(float(cur.fetchone()[0]), 8), "broker": None, "broker_source": None}
            if broker == "ib":
                if bcash.get(on) is not None:
                    cash["broker"] = float(bcash[on]); cash["broker_source"] = "Interactive Brokers statement"
                elif not bcash:
                    cash["hint"] = "ib_cash_report"
            # the broker's cash records already in Oikos (deposits, fees, interest...) that match to the cent
            txr = [r for r in (data.get("tx_records") or []) if r.get("amount") is not None and r.get("date")
                   and (not d_from or str(r["date"])[:10] >= d_from) and (not d_to or str(r["date"])[:10] <= d_to)]
            if txr:
                cur.execute("""SELECT c.Currencies_ShortName FROM Accounts a JOIN Currencies c USING (Currencies_Id)
                               WHERE a.Accounts_Id = %s""", (cash_acc,))
                acc_cur = (cur.fetchone() or [None])[0]
                used: set = set(reconcile)
                for r in txr:
                    if not r.get("desc"):
                        continue
                    if r.get("currency") and acc_cur and r["currency"] != acc_cur:
                        continue
                    cur.execute("""SELECT Transactions_Id, COALESCE(Reconciled, FALSE) FROM Transactions
                                   WHERE Accounts_Id = %s AND Date = %s AND ABS(Total_Amount - %s) < 0.005
                                     AND NOT COALESCE(Is_Draft, FALSE)
                                   ORDER BY (Description = %s) DESC, Transactions_Id""",
                                (cash_acc, str(r["date"])[:10], float(r["amount"]), r.get("desc")))
                    for t_id, t_rec in cur.fetchall():
                        if t_id in used:
                            continue
                        used.add(t_id)
                        tx_matches[r["desc"]] = {"tx_id": t_id, "reconciled": bool(t_rec)}
                        if not t_rec:
                            reconcile[t_id] = f"{str(r['date'])[:10]} {r.get('description') or r.get('desc')}"
                        break
            # Saxo gives its cash balance live; it is today's, so it is compared only when the period ends today
            if broker == "saxo" and on >= str(_d.today()) and data.get("live_cash") is not False:
                try:
                    from data.saxo_margin import fetch_margin
                    for acc in acc_ids:
                        m = fetch_margin(acc)
                        if m.get("cash") is not None:
                            cash["broker"] = float(m["cash"]); cash["broker_source"] = "Saxo, live"
                            break
                except Exception:
                    pass
    rows.sort(key=lambda x: x["date"])
    return {"rows": rows, "cash": cash, "date_from": d_from, "date_to": min(d_to, st_end) if d_to and st_end else d_to, "statement_to": st_end, "tx_matches": tx_matches,
            "reconcile": [{"tx_id": k, "label": v} for k, v in reconcile.items()]}


@router.post("/broker-reconcile-apply")
def broker_reconcile_apply(data: dict):
    """Apply the broker review's choices.

    data = {items: [{action: 'Update', inv_id, tx_id, broker_amount}    the cash leg takes the broker's amount, kept
                                                                         as the booked amount so later edits keep it
                   | {action: 'Update', fixes: [...]}                    IB: each trade takes IB's commission, price and
                                                                         total, and its cash side IB's cash
                   | {action: 'Link', inv_id, link_desc}                 the investment takes the broker's reference
                   | {action: 'Link & correct', inv_id, link_desc, fixes}],   both (a fix's empty commission, price or
                                                                         total leaves the trade's own: Saxo, Revolut)
            reconcile_tx_ids: [int],     cash entries that match the broker to the cent: marked cleared and reconciled
            reconcile_fixed: bool}       the cash sides corrected here too
    """
    from database.margin import refuse_if_managed
    items = data.get("items") or []
    done = {"updated": 0, "linked": 0, "reconciled": 0}
    fixed_tx: list = []

    def _cash_to(cur, tid, amt):
        """A trade's cash side takes the broker's amount; the splits follow (the difference goes to the largest)."""
        refuse_if_managed(cur, [tid], {"total_amount"})
        cur.execute("SELECT Accounts_Id, Transfers_Id FROM Transactions WHERE Transactions_Id = %s", (tid,))
        acc, tr = cur.fetchone()
        if tr:
            raise ValueError("its cash side is a transfer: edit it in the Cash Register")
        cur.execute("UPDATE Transactions SET Total_Amount = %s WHERE Transactions_Id = %s", (amt, tid))
        cur.execute("""SELECT Splits_Id, Amount FROM Splits WHERE Transactions_Id = %s
                       ORDER BY ABS(Amount) DESC""", (tid,))
        sp = cur.fetchall()
        if sp:
            diff = amt - sum(float(a) for _, a in sp)
            cur.execute("UPDATE Splits SET Amount = Amount + %s WHERE Splits_Id = %s", (diff, sp[0][0]))
        return acc

    def _correct(cur, fixes):
        """The broker's own figures for trades of the account's currency: commission, price, total, and the cash it booked."""
        accs = set()
        for f in fixes:
            cash = round(float(f["cash"]), 8)
            comm, total = (None if f.get(k) is None else round(float(f[k]), 8) for k in ("commission", "total"))
            cur.execute("""UPDATE Investments SET Commission = COALESCE(%s, Commission), Price_Per_Share = COALESCE(%s, Price_Per_Share),
                                  Total_Amount_AccCur = COALESCE(%s, Total_Amount_AccCur),
                                  Total_Amount_SecCur = CASE WHEN COALESCE(FX_Rate, 1) = 1 THEN COALESCE(%s, Total_Amount_SecCur) ELSE Total_Amount_SecCur END,
                                  Booked_Cash_AccCur = %s
                           WHERE Investments_Id = %s""",
                        (comm, f.get("price"), total, total, cash, int(f["inv_id"])))
            if f.get("tx_id"):
                accs.add(_cash_to(cur, int(f["tx_id"]), cash))
                fixed_tx.append(int(f["tx_id"]))
        return accs
    errors: list = []
    conn = get_connection()
    try:
        cur = conn.cursor()
        touched: set = set()
        for it in items:
            cur.execute("SAVEPOINT br")
            try:
                if it.get("action") == "Update" and it.get("fixes"):
                    touched |= _correct(cur, it["fixes"])
                    done["updated"] += 1
                elif it.get("action") == "Update":
                    tid, amt = int(it["tx_id"]), round(float(it["broker_amount"]), 8)
                    touched.add(_cash_to(cur, tid, amt))
                    cur.execute("UPDATE Investments SET Booked_Cash_AccCur = %s WHERE Investments_Id = %s",
                                (amt, int(it["inv_id"])))
                    fixed_tx.append(tid)
                    done["updated"] += 1
                elif it.get("action") in ("Link", "Link & correct"):
                    cur.execute("SELECT 1 FROM Investments WHERE Description = %s", (it["link_desc"],))
                    if cur.fetchone():
                        raise ValueError("another investment already has that reference")
                    cur.execute("UPDATE Investments SET Description = %s WHERE Investments_Id = %s",
                                (it["link_desc"], int(it["inv_id"])))
                    done["linked"] += 1
                    if it["action"] == "Link & correct" and it.get("fixes"):
                        touched |= _correct(cur, it["fixes"])
                        done["updated"] += 1
                cur.execute("RELEASE SAVEPOINT br")
            except Exception as e:
                cur.execute("ROLLBACK TO SAVEPOINT br")
                errors.append(f"{it.get('date', '')} {it.get('label', '')}: {getattr(e, 'detail', None) or e}")
        rec_ids = {int(i) for i in (data.get("reconcile_tx_ids") or [])}
        if data.get("reconcile_fixed"):
            rec_ids |= set(fixed_tx)
        if rec_ids:
            cur.execute("""UPDATE Transactions SET Cleared = TRUE, Reconciled = TRUE
                           WHERE Transactions_Id = ANY(%s) AND NOT COALESCE(Reconciled, FALSE)""", (list(rec_ids),))
            done["reconciled"] = cur.rowcount
        crud.refresh_account_balance(cur, *touched)
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()
    if done["updated"]:
        from database.crud import update_holdings      # the cost of what was corrected
        update_holdings()
    return {**done, "errors": errors}

# ── Apply Import ──────────────────────────────────────────────────────────────

@router.post("/apply-import")
def apply_import(data: dict):
    """Apply bank reconciliation: reconcile matched + import new transactions.

    data = {
      account_id: int,
      stmt_date: str | null,
      stmt_balance: float | null,
      app_balance: float | null,
      notes: str,
      rows: [{
        date: str, description: str, amount: float,
        action: 'Reconcile' | 'Update' | 'Import' | 'Skip' | 'Keep' | 'Delete',
          # Update: match_tx_id takes this row's date and amount, then is reconciled.
          # Keep / Delete: a transaction in Oikos that is not in the statement (match_tx_id), left alone or deleted.
        match_tx_id: int | null,
        match_tx_ids: [int] | null,   # Reconcile of a split receipt: the Oikos transactions that add up to this row
        combine: [{split_id, amount, category_id}] | null,
          # Several statement rows that are the one transaction match_tx_id. Update gives each split the amount of its row
          # (split_id null: a new split); date and amount are then those of the whole.
        already_reconciled: bool,
        payee_name: str | null,
        category_id: int | null,
      }]
    }
    """
    account_id = data["account_id"]
    rows = data.get("rows", [])
    notes = data.get("notes", "")
    stmt_date = data.get("stmt_date")
    stmt_balance = data.get("stmt_balance")
    app_balance = data.get("app_balance")

    reconcile_ids = []
    imported_count = 0
    updated_count = 0
    confirmed_drafts = 0
    deleted: list = []
    errors = []
    taught: list = []           # what the bank's texts were given, for the next import's suggestions

    conn = get_connection()
    try:
        cur = conn.cursor()
        payee_name_to_id: dict = {}
        # Load existing payees
        cur.execute("SELECT Payees_Name, Payees_Id FROM Payees")
        for pname, pid in cur.fetchall():
            payee_name_to_id[pname] = pid

        for row in rows:
            action = row.get("action", "Skip")
            if action in ("Skip", "Keep"):
                continue
            elif action == "Reconcile":
                ids = row.get("match_tx_ids") or ([row["match_tx_id"]] if row.get("match_tx_id") else [])
                if ids and not row.get("already_reconciled"):
                    reconcile_ids.extend(int(i) for i in ids)
                if len(ids) == 1 and not row.get("combine"):      # the text of one part says nothing about the whole
                    taught.append({**row, "tx_id": int(ids[0])})
            elif action == "Delete":
                tx_id = row.get("match_tx_id")
                if not tx_id:
                    continue
                cur.execute("SAVEPOINT del")
                try:
                    deleted.append(_delete_from_statement(cur, int(tx_id), account_id))
                    cur.execute("RELEASE SAVEPOINT del")
                except Exception as e:
                    cur.execute("ROLLBACK TO SAVEPOINT del")
                    errors.append(f"{row['date']} {row.get('description', '')}: not deleted, "
                                  f"{getattr(e, 'detail', None) or e}")
            elif action == "Update":
                tx_id = row.get("match_tx_id")
                if not tx_id:
                    continue
                cur.execute("SAVEPOINT upd")
                try:
                    msg = (_update_combined(cur, int(tx_id), account_id, row["date"], row["combine"]) if row.get("combine")
                           else _update_from_statement(cur, int(tx_id), row["date"], float(row["amount"])))
                    cur.execute("RELEASE SAVEPOINT upd")
                    updated_count += 1
                    if msg:
                        errors.append(msg)
                    reconcile_ids.append(int(tx_id))
                except Exception as e:
                    cur.execute("ROLLBACK TO SAVEPOINT upd")
                    errors.append(f"{row['date']} {row.get('description', '')}: {getattr(e, 'detail', None) or e}")
            elif action == "Import":
                try:
                    payee_name = (row.get("payee_name") or "").strip()
                    cat_id = row.get("category_id")
                    payee_id = None
                    if payee_name:
                        if payee_name not in payee_name_to_id:
                            cur.execute(
                                "INSERT INTO Payees (Payees_Name) VALUES (%s) RETURNING Payees_Id",
                                (payee_name,),
                            )
                            payee_id = cur.fetchone()[0]
                            payee_name_to_id[payee_name] = payee_id
                        else:
                            payee_id = int(payee_name_to_id[payee_name])

                    cur.execute("""
                        INSERT INTO Transactions
                            (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared, Reconciled)
                        VALUES (%s, %s, %s, %s, %s, TRUE, TRUE)
                        RETURNING Transactions_Id
                    """, (account_id, row["date"], payee_id, row["description"], float(row["amount"])))
                    new_tx_id = cur.fetchone()[0]
                    if cat_id:
                        cur.execute(
                            "INSERT INTO Splits (Transactions_Id, Categories_Id, Amount) VALUES (%s, %s, %s)",
                            (new_tx_id, int(cat_id), float(row["amount"])),
                        )
                    imported_count += 1
                    taught.append({**row, "tx_id": None, "payee_id": payee_id, "category_id": int(cat_id) if cat_id else None})
                except Exception as e:
                    errors.append(str(e))

        # Ensure import tables exist
        from database.queries import _ensure_import_tables
        _ensure_import_tables(conn)

        cur.execute("SAVEPOINT learn")          # a problem here never stops an import
        try:
            from ai.import_suggest import learn
            learn(cur, int(account_id), taught)
            cur.execute("RELEASE SAVEPOINT learn")
        except Exception:
            cur.execute("ROLLBACK TO SAVEPOINT learn")
            logging.exception("Import: what the bank texts were given was not remembered")

        diff = (stmt_balance - app_balance) if stmt_balance is not None and app_balance is not None else None
        total_count = len(reconcile_ids) + imported_count

        # Insert reconciliation session
        cur.execute("""
            INSERT INTO Reconciliation_Sessions
                (Accounts_Id, Statement_Date, Statement_Balance, App_Balance, Difference, Transactions_Count, Notes)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            RETURNING Session_Id
        """, (account_id, stmt_date, stmt_balance, app_balance, diff, total_count, notes or ""))
        session_id = cur.fetchone()[0]

        if deleted:
            import json
            _ensure_deleted_table(cur)
            for d in deleted:
                cur.execute("INSERT INTO Import_Deleted_Transactions (Session_Id, Transactions_Id, Tx, Splits) "
                            "VALUES (%s, %s, %s::jsonb, %s::jsonb)",
                            (session_id, d["tx"]["transactions_id"], json.dumps(d["tx"]), json.dumps(d["splits"])))

        if reconcile_ids:
            # A recurring draft the statement shows was paid: confirmed (its transfer's other leg made), then reconciled
            cur.execute("SELECT Transactions_Id FROM Transactions WHERE Transactions_Id = ANY(%s) AND Is_Draft = TRUE",
                        (reconcile_ids,))
            drafts_paid = [r[0] for r in cur.fetchall()]
            if drafts_paid:
                from database.queries import _confirm_draft_row
                for d in drafts_paid:
                    _confirm_draft_row(cur, d)
                confirmed_drafts = len(drafts_paid)
            placeholders = ", ".join(["%s"] * len(reconcile_ids))
            cur.execute(f"""
                UPDATE Transactions SET Reconciled = TRUE, Reconciliation_Session_Id = %s
                WHERE Transactions_Id IN ({placeholders})
            """, [session_id] + reconcile_ids)

        # Refresh balance for the account after all inserts/reconciles (routed by
        # account type — see database.crud.refresh_account_balance)
        crud.refresh_account_balance(cur, account_id)

        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()

    return {"reconciled": len(reconcile_ids), "imported": imported_count, "updated": updated_count,
            "confirmed_drafts": confirmed_drafts,
            "deleted": len(deleted), "session_id": session_id, "errors": errors}


def _update_combined(cur, tx_id: int, account_id: int, new_date: str, parts: list[dict]) -> str:
    """Import & Reconcile's Update of a transaction the bank booked as several rows: every split takes the amount of its row, a row
    without one becomes a new split, and the transaction takes their sum (and the bank's date). Payee, memos and labels stay."""
    from database.margin import refuse_if_managed
    cur.execute("""SELECT Date::text, Total_Amount, Transfers_Id, EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
                   FROM Transactions t WHERE Transactions_Id = %s AND Accounts_Id = %s""", (tx_id, account_id))
    r = cur.fetchone()
    if r is None:
        raise ValueError("the transaction is no longer in this account")
    if r[2] or r[3]:
        raise ValueError("not changed, it is a transfer or the cash side of an investment: edit it in the Cash Register")
    cur.execute("SELECT Splits_Id FROM Splits WHERE Transactions_Id = %s AND COALESCE(Amount, 0) <> 0", (tx_id,))
    if {s[0] for s in cur.fetchall()} != {int(p["split_id"]) for p in parts if p.get("split_id")}:
        raise ValueError("not changed, its splits were edited in the meantime: fetch or upload the statement again")
    amounts = [round(float(p["amount"]), 2) for p in parts]
    total = round(sum(amounts), 2)
    changes = {k: v for k, v, old in (("date", new_date, r[0]), ("total_amount", total, round(float(r[1] or 0), 2))) if v != old}
    refuse_if_managed(cur, [tx_id], set(changes) | {"total_amount"})
    if changes:
        cur.execute(f"UPDATE Transactions SET {', '.join(f'{k} = %s' for k in changes)} WHERE Transactions_Id = %s",
                    [*changes.values(), tx_id])
    for p, amount in zip(parts, amounts):
        if p.get("split_id"):
            cur.execute("UPDATE Splits SET Amount = %s WHERE Splits_Id = %s AND Amount IS DISTINCT FROM %s", (amount, int(p["split_id"]), amount))
        else:
            cur.execute("INSERT INTO Splits (Transactions_Id, Categories_Id, Amount) VALUES (%s, %s, %s)",
                        (tx_id, int(p["category_id"]) if p.get("category_id") else None, amount))
    return ""


def _update_from_statement(cur, tx_id: int, new_date: str, new_amount: float) -> str:
    """Import & Reconcile's Update: give the app transaction the statement's date and amount (only what differs).

    The other leg of a transfer follows (same date, opposite amount), as does a single split's amount. The amount is
    left alone, with a message back, where changing it would need more than that: a transaction split over several
    categories, an investment's cash leg, or a transfer between currencies. A margin-managed row is refused (409).
    """
    from database.margin import refuse_if_managed
    cur.execute("""SELECT Date::text, Total_Amount, Transfers_Id, Total_Amount_Target, Description
                   FROM Transactions WHERE Transactions_Id = %s""", (tx_id,))
    r = cur.fetchone()
    if r is None:
        raise ValueError(f"transaction {tx_id} not found")
    old_date, old_amount, tid, amt_target, desc = r
    changes: dict = {}
    if new_date and new_date != old_date:
        changes["date"] = new_date
    note = ""
    if abs(float(old_amount) - new_amount) >= 0.005:
        cur.execute("SELECT COUNT(*) FROM Splits WHERE Transactions_Id = %s", (tx_id,))
        n_splits = cur.fetchone()[0]
        cur.execute("SELECT 1 FROM Investments WHERE Transactions_Id = %s LIMIT 1", (tx_id,))
        is_inv = cur.fetchone() is not None
        why = ("it is split over several categories" if n_splits > 1 else
               "it is the cash side of an investment" if is_inv else
               "it is a transfer between currencies" if amt_target is not None else "")
        if why:
            note = f"{old_date} {desc or ''}: amount not changed ({why}) — edit it in the Cash Register"
        else:
            changes["total_amount"] = new_amount
    if not changes:
        return note
    refuse_if_managed(cur, [tx_id], set(changes))
    cur.execute(f"UPDATE Transactions SET {', '.join(f'{k} = %s' for k in changes)} WHERE Transactions_Id = %s",
                list(changes.values()) + [tx_id])
    if "total_amount" in changes:
        cur.execute("UPDATE Splits SET Amount = %s WHERE Transactions_Id = %s", (new_amount, tx_id))
    if tid:
        mirror = {k: v for k, v in changes.items() if k == "date"}
        if "total_amount" in changes:
            mirror["total_amount"] = -new_amount
        cur.execute("SELECT Transactions_Id FROM Transactions WHERE Transfers_Id = %s AND Transactions_Id <> %s",
                    (tid, tx_id))
        for (pid,) in cur.fetchall():
            cur.execute(f"UPDATE Transactions SET {', '.join(f'{k} = %s' for k in mirror)} WHERE Transactions_Id = %s",
                        list(mirror.values()) + [pid])
            if "total_amount" in mirror:
                cur.execute("UPDATE Splits SET Amount = %s WHERE Transactions_Id = %s", (-new_amount, pid))
            cur.execute("SELECT Accounts_Id FROM Transactions WHERE Transactions_Id = %s", (pid,))
            crud.refresh_account_balance(cur, cur.fetchone()[0])
    return note


# ── Reconciliation History ────────────────────────────────────────────────────

@router.get("/reconciliation-history-accounts")
def get_reconciliation_history_accounts():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT DISTINCT a.accounts_id AS id, a.accounts_name AS name, a.accounts_type AS type
            FROM Reconciliation_Sessions rs
            JOIN accounts a ON a.accounts_id = rs.Accounts_Id
            ORDER BY a.accounts_name
        """, conn)
    return _df(df)


@router.get("/reconciliation-history/{account_id}")
def get_reconciliation_history(account_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT Session_Id AS id,
                   Session_Date::text AS session_date,
                   Statement_Date::text AS statement_date,
                   Statement_Balance AS statement_balance,
                   App_Balance AS app_balance,
                   Difference AS difference,
                   Transactions_Count AS tx_count,
                   Notes AS notes
            FROM Reconciliation_Sessions
            WHERE Accounts_Id = %(aid)s
            ORDER BY Session_Date DESC
        """, conn, params={"aid": account_id})
    return _df(df)


# ── IB Flex ───────────────────────────────────────────────────────────────────

@router.post("/ib-flex-fetch")
def ib_flex_fetch(data: dict):
    """Fetch IB Flex XML using token + query_id.

    IB's own documentation states Activity Statement Flex Queries only refresh
    once per day at close of business, and in practice a second SendRequest for
    the same query later the same day reliably fails — there's nothing to
    regenerate. To avoid that failure, the last successfully-fetched XML for
    this query is cached for the calendar day and reused automatically; pass
    force_refresh to bypass the cache and hit IB again anyway.
    """
    import datetime as _dt
    from database.queries import get_app_setting, save_app_setting

    token = data.get("token", "").strip()
    query_id = data.get("query_id", "").strip()
    force_refresh = bool(data.get("force_refresh", False))
    if not token or not query_id:
        raise HTTPException(400, "token and query_id are required")

    today_str = _dt.date.today().isoformat()
    date_key = f"ib_flex_cache_date_{query_id}"
    xml_key = f"ib_flex_cache_xml_{query_id}"

    def _reference_prices(xml: str) -> int | None:
        """IB's closing prices for Market Data → Price Feeds; never fails the fetch."""
        try:
            from data.ib_flex_connector import save_reference_prices
            return save_reference_prices(xml)
        except Exception as e:
            logging.warning(f"IB reference prices not saved: {e}")
            return None

    if not force_refresh and get_app_setting(date_key) == today_str:
        cached_xml = get_app_setting(xml_key)
        if cached_xml:
            return {"xml": cached_xml, "cached": True, "reference_prices": _reference_prices(cached_xml)}

    try:
        from data.ib_flex_connector import fetch_flex_xml
        xml = fetch_flex_xml(token, query_id)
        save_app_setting(date_key, today_str)
        save_app_setting(xml_key, xml)
    except Exception as e:
        raise HTTPException(500, str(e))
    return {"xml": xml, "cached": False, "reference_prices": _reference_prices(xml)}


@router.post("/ib-flex-parse")
@_with_reconciled
def ib_flex_parse(data: dict):
    """Parse IB Flex XML → preview records."""
    xml = data.get("xml", "")
    account_id = data.get("account_id")
    cash_account_id = data.get("cash_account_id")
    if not xml:
        raise HTTPException(400, "xml is required")
    try:
        from data.ib_flex_connector import (
            parse_flex_xml, check_existing_records, check_fuzzy_duplicates,
            preview_security_matches,
        )
        inv_records, tx_records, meta = parse_flex_xml(xml)
        existing_inv, existing_tx = check_existing_records(
            inv_records, tx_records, account_id, cash_account_id=cash_account_id
        )
        fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(
            inv_records, tx_records, account_id, cash_account_id=cash_account_id
        )
        fuzzy_inv -= existing_inv
        fuzzy_tx -= existing_tx
        sec_matches = preview_security_matches(inv_records)

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = dict(r)
                if r["desc"] in existing:
                    d["status"] = "exists"
                elif r["desc"] in fuzzy:
                    d["status"] = "likely_dup"
                else:
                    d["status"] = "new"
                # Convert date to string
                if hasattr(d.get("date"), "isoformat"):
                    d["date"] = d["date"].isoformat()
                out.append(d)
            return out

        return {
            "inv_records": _annotate(inv_records, existing_inv, fuzzy_inv),
            "tx_records": _annotate(tx_records, existing_tx, fuzzy_tx),
            "meta": {k: str(v) if not isinstance(v, (str, int, float, bool, type(None), dict)) else v
                     for k, v in (meta or {}).items()},
            "sec_matches": {
                k: {"sec_id": v[0], "match_type": v[1]}
                for k, v in sec_matches.items()
            },
            "diag_dedup": {
                "existing_inv": len(existing_inv),
                "fuzzy_inv": len(fuzzy_inv),
                "existing_tx": len(existing_tx),
                "fuzzy_tx": len(fuzzy_tx),
            },
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/save-security-mappings")
def save_security_mappings_endpoint(data: dict):
    """Persist user-defined security mappings for a given importer source."""
    source   = data.get("source", "")
    mappings = data.get("mappings", {})   # {isin_or_name → securities_id}
    if not source:
        raise HTTPException(400, "source required")
    try:
        from database.queries import save_security_mappings
        save_security_mappings(source, {k: int(v) for k, v in mappings.items() if v})
        return {"saved": len(mappings)}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/ib-flex-import")
def ib_flex_import(data: dict):
    """Import IB Flex records (new only, skipping existing/fuzzy)."""
    xml = data.get("xml", "")
    account_id = data.get("account_id")
    cash_account_id = data.get("cash_account_id")
    replace_mode = data.get("replace_mode", False)
    import_inv = data.get("import_inv", True)
    import_tx = data.get("import_tx", True)
    filter_from = data.get("filter_from")
    filter_to = data.get("filter_to")
    exclude_fx_spot = data.get("exclude_fx_spot", False)
    selected_inv = set(data["selected_inv"]) if data.get("selected_inv") is not None else None
    selected_tx  = set(data["selected_tx"])  if data.get("selected_tx")  is not None else None

    if not xml or not account_id:
        raise HTTPException(400, "xml and account_id are required")
    try:
        from data.ib_flex_connector import (
            parse_flex_xml, check_existing_records, check_fuzzy_duplicates, run_import,
            is_fx_spot_record,
        )
        inv_records, tx_records, _ = parse_flex_xml(xml)

        if exclude_fx_spot:
            inv_records = [r for r in inv_records if not is_fx_spot_record(r)]

        if filter_from or filter_to:
            from datetime import date as _dt
            def _in_range(r):
                d = r.get("date")
                if isinstance(d, str):
                    try: d = _dt.fromisoformat(d)
                    except: return True
                if filter_from and d < _dt.fromisoformat(filter_from): return False
                if filter_to and d > _dt.fromisoformat(filter_to): return False
                return True
            inv_records = [r for r in inv_records if _in_range(r)]
            tx_records = [r for r in tx_records if _in_range(r)]

        if not replace_mode:
            existing_inv, existing_tx = check_existing_records(
                inv_records, tx_records, account_id, cash_account_id=cash_account_id
            )
            if selected_inv is None or selected_tx is None:
                fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(
                    inv_records, tx_records, account_id, cash_account_id=cash_account_id
                )
                fuzzy_inv -= existing_inv
                fuzzy_tx -= existing_tx
            if selected_inv is not None:
                inv_records = [r for r in inv_records if r["desc"] in selected_inv and r["desc"] not in existing_inv]
            else:
                inv_records = [r for r in inv_records
                               if r["desc"] not in existing_inv and r["desc"] not in fuzzy_inv]
            if selected_tx is not None:
                tx_records = [r for r in tx_records if r["desc"] in selected_tx and r["desc"] not in existing_tx]
            else:
                tx_records = [r for r in tx_records
                              if r["desc"] not in existing_tx and r["desc"] not in fuzzy_tx]

        counts = run_import(
            inv_records if import_inv else [],
            tx_records if import_tx else [],
            account_id,
            cash_account_id=cash_account_id,
            replace_mode=replace_mode,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Generic importer settings ─────────────────────────────────────────────────

@router.get("/importer-settings/{key}")
def get_importer_settings(key: str):
    import json
    from database.queries import get_app_setting
    raw = get_app_setting(f"importer_{key}") or "{}"
    try:
        return json.loads(raw)
    except Exception:
        return {}


@router.post("/importer-settings/{key}")
def save_importer_settings(key: str, data: dict):
    import json
    from database.queries import save_app_setting
    save_app_setting(f"importer_{key}", json.dumps(data))
    return {"ok": True}


# ── Enable Banking (PSD2 open banking) ───────────────────────────────────────
# The private key never leaves the server: status reports only whether one is stored.

def _eb_call(fn, *a, **kw):
    from data.enablebanking import EnableBankingError
    try:
        return fn(*a, **kw)
    except EnableBankingError as e:
        raise HTTPException(400, str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"Could not reach Enable Banking: {e}"[:400])


@router.get("/enablebanking/status")
def eb_status(check: bool = False):
    from data import enablebanking as eb
    out = eb.status()
    if check and eb.credentials_set():
        try:
            out["application"] = eb.application()
        except Exception as e:
            out["application_error"] = str(e)[:400]
    return out


@router.post("/enablebanking/credentials")
def eb_credentials(data: dict):
    from data import enablebanking as eb
    _eb_call(eb.save_credentials, data.get("app_id", ""), data.get("private_key") or None)
    return {"ok": True, "application": _eb_call(eb.application)}


@router.get("/enablebanking/banks")
def eb_banks(country: str = "GR"):
    from data import enablebanking as eb
    return _eb_call(eb.banks, country)


@router.post("/enablebanking/auth")
def eb_auth(data: dict):
    from data import enablebanking as eb
    if not data.get("bank") or not data.get("redirect_url"):
        raise HTTPException(400, "bank and redirect_url are required")
    return {"url": _eb_call(eb.start_auth, data["bank"], data.get("country", "GR"), data["redirect_url"])}


@router.post("/enablebanking/session")
def eb_session(data: dict):
    from data import enablebanking as eb
    return _eb_call(eb.finish_auth, data.get("code", ""), data.get("state", ""))


@router.delete("/enablebanking/session/{session_id}")
def eb_disconnect(session_id: str):
    from data import enablebanking as eb
    _eb_call(eb.disconnect, session_id)
    return {"ok": True}


@router.post("/enablebanking/account-map")
def eb_account_map(data: dict):
    """{bank account hash: Oikos account id | null} — merged into the stored map."""
    from data import enablebanking as eb
    m = eb.account_map()
    for k, v in (data.get("account_map") or {}).items():
        if v:
            m[k] = int(v)
        else:
            m.pop(k, None)
    eb.save_account_map(m)
    return {"ok": True}


@router.post("/enablebanking/account-option")
def eb_account_option(data: dict):
    """{hash, invert} — reverse the signs of one bank account's amounts and balance."""
    from data import enablebanking as eb
    if not data.get("hash"):
        raise HTTPException(400, "hash is required")
    eb.set_account_option(data["hash"], bool(data.get("invert")))
    return {"ok": True}


@router.get("/enablebanking/balances")
def eb_balances():
    """{Oikos account id: {amount, currency, date, type, bank, fetched_at, cleared_after_today}} — the bank's balance as
    last read, with the total of the account's *reconciled* transactions dated after today. The balance shown in Oikos is
    as of today, but a reconciled transaction is one a bank statement or fetch has shown as booked (a payment due on a
    Monday that the bank took on the Friday before), so the comparison with the bank adds it. Cleared alone is not enough:
    a scheduled payment marked cleared ahead of its date is not in the bank's balance yet. Only the next 7 days count."""
    from data import enablebanking as eb
    from database.connection import get_connection
    balances = eb.stored_balances()
    ids = [int(k) for k in balances if str(k).isdigit()]
    if ids:
        conn = get_connection()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT Accounts_Id, COALESCE(SUM(Total_Amount), 0) FROM Transactions "
                    "WHERE Accounts_Id = ANY(%s) AND Reconciled AND Date > CURRENT_DATE AND Date <= CURRENT_DATE + 7 "
                    "AND NOT COALESCE(Is_Draft, FALSE) "
                    "GROUP BY Accounts_Id",
                    (ids,),
                )
                after = {str(a): float(v) for a, v in cur.fetchall()}
        finally:
            conn.close()
        for k, v in balances.items():
            v["cleared_after_today"] = after.get(str(k), 0.0)
    return balances


@router.post("/enablebanking/refresh-balances")
def eb_refresh_balances():
    from data import enablebanking as eb
    return _eb_call(eb.refresh_balances)


@router.get("/enablebanking/linked/{account_id}")
def eb_linked(account_id: int):
    from data import enablebanking as eb
    hit = eb.linked_account(account_id)
    if not hit:
        return {"linked": False}
    c, a = hit
    return {"linked": True, "bank": c["bank"], "account": a["name"], "iban": a["iban"],
            "valid_until": c.get("valid_until")}


_EB_RECENT: dict[int, tuple[float, str, str, list]] = {}   # account_id -> (time, from, to, rows) of the last fetch with rows
_EB_RECENT_TTL = 30 * 60


def _psu_of(request: Request) -> tuple[str | None, str | None]:
    """The user's address and browser, as seen through Cloudflare/Caddy, for Enable Banking's PSU headers."""
    h = request.headers
    ip = h.get("cf-connecting-ip") or (h.get("x-forwarded-for") or "").split(",")[0].strip() \
        or (request.client.host if request.client else None)
    return ip or None, h.get("user-agent")


@router.post("/enablebanking/fetch")
def eb_fetch(data: dict, request: Request):
    """Booked transactions of the bank account linked to `account_id`, as statement rows for Import & Reconcile,
    plus the bank's balance."""
    from data import enablebanking as eb
    account_id = int(data.get("account_id") or 0)
    hit = eb.linked_account(account_id)
    if not hit:
        raise HTTPException(400, "This account is not linked to a bank account in Importers → Bank → Enable Banking.")
    c, a = hit
    try:
        d0 = _date.fromisoformat(data["date_from"])
        d1 = _date.fromisoformat(data["date_to"]) if data.get("date_to") else None
    except (KeyError, ValueError):
        raise HTTPException(400, "date_from (and date_to) must be dates (YYYY-MM-DD)")
    if d1 and d1 < d0:
        raise HTTPException(400, "date_to is before date_from")
    invert = bool(eb.account_options().get(a["hash"], {}).get("invert"))
    with eb.psu_present(*_psu_of(request)):   # the user pressed Fetch: not a background read
        rows = _eb_call(eb.transactions, a["uid"], d0, d1, invert)
        bal = _eb_call(eb.account_balance, account_id, a["uid"], a["hash"])
    eb.store_balance(account_id, c["bank"], bal)
    import time as _t
    hi = (d1 or _date.today()).isoformat()
    cached = False
    prev = _EB_RECENT.get(account_id)
    if rows:
        _EB_RECENT[account_id] = (_t.time(), d0.isoformat(), hi, rows)
    elif prev and _t.time() - prev[0] < _EB_RECENT_TTL and prev[1] <= d0.isoformat() and hi <= prev[2]:
        # Some banks (Alpha Bank) send an empty list for a few minutes after several reads in a row: show the
        # transactions the bank sent for this account a moment ago instead of "none".
        rows = [r for r in prev[3] if d0.isoformat() <= r["date"] <= hi]
        cached = bool(rows)
    return {"rows": rows, "balance": bal, "bank": c["bank"], "account": a["name"], "cached": cached}


# ── Background import checks (data/import_checks.py) ─────────────────────────

@router.get("/import-checks")
def import_checks_status():
    """Settings and last results of the background checks, per importer and linked bank account."""
    from data import import_checks
    return import_checks.status()


@router.post("/import-checks/settings")
def import_checks_settings(data: dict):
    """Merge {kinds: {import, update, reconcile}} and/or {<importer>: {enabled, every_hours, at, days, exclude}} into the settings."""
    from data import import_checks
    import_checks.save_settings(data)
    return import_checks.status()


@router.post("/import-checks/run/{importer}")
def import_checks_run(importer: str, request: Request):
    """Check one importer now, in the background; GET /import-checks shows when it is done."""
    from data import import_checks
    if importer not in import_checks.IMPORTERS:
        raise HTTPException(404, "Unknown importer")
    return {"started": import_checks.start(importer, _psu_of(request))}


# ── Saxo Bank ─────────────────────────────────────────────────────────────────

@router.get("/saxo-settings")
def saxo_get_settings():
    import json, time
    from database.queries import get_app_setting
    expiry_str = get_app_setting("saxo_token_expiry") or "0"
    expiry = int(expiry_str) if expiry_str.isdigit() else 0
    refresh_token = get_app_setting("saxo_refresh_token") or ""
    try:
        account_map = json.loads(get_app_setting("saxo_account_map") or "{}")
    except Exception:
        account_map = {}
    charge_payee_id = get_app_setting("saxo_charge_payee_id")
    return {
        "app_key":       get_app_setting("saxo_app_key") or "",
        "app_secret":    get_app_setting("saxo_app_secret") or "",
        "use_sim":       get_app_setting("saxo_use_sim") == "1",
        "redirect_uri":  get_app_setting("saxo_redirect_uri") or "http://localhost:8501",
        "refresh_token": refresh_token,
        "expires_at":    expiry,
        "token_valid":   bool(refresh_token) and expiry > int(time.time()),
        "account_map":   account_map,
        "charge_payee_id": int(charge_payee_id) if charge_payee_id and charge_payee_id.isdigit() else None,
    }


@router.post("/saxo-save-account-map")
def saxo_save_account_map(data: dict):
    import json
    from database.queries import save_app_setting
    save_app_setting("saxo_account_map", json.dumps(data.get("account_map", {})))
    return {"ok": True}


@router.post("/saxo-save-charge-payee")
def saxo_save_charge_payee(data: dict):
    """Persist which Payee account-level Saxo charges (VAT, CustodyFee, ...)
    should be linked to, used by create_linked_cash_transactions_for_unlinked
    instead of hardcoding a name."""
    from database.queries import save_app_setting
    payee_id = data.get("payee_id")
    save_app_setting("saxo_charge_payee_id", str(int(payee_id)) if payee_id else "")
    return {"ok": True}


@router.post("/saxo-save-credentials")
def saxo_save_credentials(data: dict):
    """Remember the app key/secret before the browser leaves for Saxo's login page, so that the page it returns to
    can finish the connection by itself."""
    from database.queries import save_app_setting
    for k in ("app_key", "app_secret"):
        if not (data.get(k) or "").strip():
            raise HTTPException(400, "App key and secret are required")
    save_app_setting("saxo_app_key", data["app_key"].strip())
    save_app_setting("saxo_app_secret", data["app_secret"].strip())
    save_app_setting("saxo_use_sim", "1" if data.get("use_sim") else "0")
    return {"ok": True}


@router.get("/saxo-session")
def saxo_session(force: bool = False):
    """A valid access token, refreshed by the server when needed — or connected=False when the user has to connect
    (never did, or the login expired)."""
    from data.saxo_session import ensure_access_token, SaxoNotConnected, status
    try:
        s = ensure_access_token(force=force)
        return {"connected": True, **s, "status": "ok"}
    except SaxoNotConnected as e:
        return {"connected": False, "status": status(), "reason": str(e)}
    except Exception as e:                                   # Saxo unreachable etc. — not the same as an expired login
        return {"connected": False, "status": status(), "reason": f"Could not reach Saxo: {e}"[:300], "transient": True}


@router.post("/saxo-auth-url")
def saxo_auth_url(data: dict):
    try:
        from data.saxo_connector import get_auth_url
        url = get_auth_url(data["app_key"], data["redirect_uri"], use_sim=data.get("use_sim", False))
        return {"url": url}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/saxo-exchange-code")
def saxo_exchange_code(data: dict):
    try:
        from data.saxo_connector import exchange_code
        from database.queries import save_app_setting
        import time
        tok = exchange_code(
            data["app_key"], data["app_secret"], data["code"],
            data["redirect_uri"], use_sim=data.get("use_sim", False)
        )
        expiry = int(time.time()) + int(tok.get("expires_in", 1200))
        if data.get("remember", True):
            from data.saxo_session import store_tokens
            save_app_setting("saxo_app_key",      data["app_key"])
            save_app_setting("saxo_app_secret",   data["app_secret"])
            save_app_setting("saxo_use_sim",      "1" if data.get("use_sim") else "0")
            save_app_setting("saxo_redirect_uri", data["redirect_uri"])
            store_tokens(tok)
        return {"access_token": tok["access_token"], "refresh_token": tok.get("refresh_token", ""), "expires_at": expiry}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, detail=str(e))


@router.post("/saxo-refresh-token")
def saxo_refresh(data: dict):
    try:
        from data.saxo_connector import refresh_access_token
        from database.queries import save_app_setting
        import time
        tok = refresh_access_token(
            data["app_key"], data["app_secret"],
            data["refresh_token"], use_sim=data.get("use_sim", False)
        )
        expiry = int(time.time()) + int(tok.get("expires_in", 1200))
        from data.saxo_session import store_tokens
        store_tokens({**tok, "refresh_token": tok.get("refresh_token", data["refresh_token"])})
        return {"access_token": tok["access_token"], "refresh_token": tok.get("refresh_token", data["refresh_token"]), "expires_at": expiry}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, detail=str(e))


@router.post("/saxo-fetch-accounts")
def saxo_fetch_accounts(data: dict):
    try:
        from data.saxo_connector import fetch_client_key, fetch_accounts
        ck = fetch_client_key(data["access_token"], use_sim=data.get("use_sim", False))
        accs = fetch_accounts(data["access_token"], use_sim=data.get("use_sim", False))
        return {"client_key": ck, "accounts": accs}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/saxo-fetch-trades")
@_with_reconciled
def saxo_fetch_trades(data: dict):
    """Fetch + parse trades for all mapped accounts, return preview records."""
    try:
        from data.saxo_connector import (
            fetch_trades, fetch_instrument_details, parse_trades, parse_charges,
            check_existing_records, check_fuzzy_duplicates, preview_security_matches,
            fetch_bookings, parse_bookings, check_charge_records,
        )
        access_token = data["access_token"]
        client_key = data["client_key"]
        saxo_accounts = data["saxo_accounts"]
        account_map = {a["AccountId"]: a["app_account_id"] for a in saxo_accounts if a.get("app_account_id")}
        date_from = data["date_from"]
        date_to = data["date_to"]
        use_sim = data.get("use_sim", False)

        from datetime import date as _dt, timedelta
        today = _dt.today()
        d_from = _dt.fromisoformat(date_from) if date_from else today - timedelta(days=365)
        d_to = _dt.fromisoformat(date_to) if date_to else today

        all_raw = []
        mapped_accs = [a for a in saxo_accounts if a.get("app_account_id")]
        for acc in mapped_accs:
            all_raw.extend(fetch_trades(access_token, client_key, acc["AccountKey"], d_from, d_to, use_sim=use_sim))

        all_bookings = []                      # the account entries: CFD financing, fees, dividends, …
        for acc in mapped_accs:
            all_bookings.extend(fetch_bookings(access_token, client_key, acc["AccountKey"], d_from, d_to, use_sim=use_sim))

        uic_pairs = list({(t.get("Uic"), t.get("AssetType", "Stock")) for t in all_raw + all_bookings if t.get("Uic")})
        instr_cache = fetch_instrument_details(access_token, uic_pairs, use_sim=use_sim)

        inv_records = parse_trades(all_raw, instr_cache)
        charge_records = parse_charges(all_raw, instr_cache) + parse_bookings(all_bookings, instr_cache)
        ch_exists, ch_fuzzy = check_charge_records(charge_records, account_map)
        existing_inv = check_existing_records(inv_records, account_map)
        fuzzy_inv = check_fuzzy_duplicates(inv_records, account_map)
        fuzzy_inv -= existing_inv
        sec_matches = preview_security_matches(inv_records)

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = dict(r)
                if r["desc"] in existing:
                    d["status"] = "exists"
                elif r["desc"] in fuzzy:
                    d["status"] = "likely_dup"
                else:
                    d["status"] = "new"
                if hasattr(d.get("date"), "isoformat"):
                    d["date"] = d["date"].isoformat()
                out.append(d)
            return out

        return {
            "inv_records": _annotate(inv_records, existing_inv, fuzzy_inv),
            "charge_records": _annotate(charge_records, ch_exists, ch_fuzzy),
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/saxo-import")
def saxo_import(data: dict):
    try:
        from data.saxo_connector import (
            fetch_trades, fetch_instrument_details, parse_trades, parse_charges,
            check_existing_records, check_fuzzy_duplicates,
            run_import, run_charges_import,
            fetch_bookings, parse_bookings, check_charge_records,
        )
        access_token = data["access_token"]
        client_key = data["client_key"]
        saxo_accounts = data["saxo_accounts"]
        account_map = {a["AccountId"]: a["app_account_id"] for a in saxo_accounts if a.get("app_account_id")}
        date_from = data["date_from"]
        date_to = data["date_to"]
        use_sim = data.get("use_sim", False)
        replace_mode = data.get("replace_mode", False)
        import_inv = data.get("import_inv", True)
        import_charges = data.get("import_charges", True)

        from datetime import date as _dt, timedelta
        today = _dt.today()
        d_from = _dt.fromisoformat(date_from) if date_from else today - timedelta(days=365)
        d_to = _dt.fromisoformat(date_to) if date_to else today

        all_raw = []
        mapped_accs = [a for a in saxo_accounts if a.get("app_account_id")]
        for acc in mapped_accs:
            all_raw.extend(fetch_trades(access_token, client_key, acc["AccountKey"], d_from, d_to, use_sim=use_sim))

        all_bookings = []
        for acc in mapped_accs:
            all_bookings.extend(fetch_bookings(access_token, client_key, acc["AccountKey"], d_from, d_to, use_sim=use_sim))
        uic_pairs = list({(t.get("Uic"), t.get("AssetType", "Stock")) for t in all_raw + all_bookings if t.get("Uic")})
        instr_cache = fetch_instrument_details(access_token, uic_pairs, use_sim=use_sim)
        inv_records = parse_trades(all_raw, instr_cache)
        charge_records = parse_charges(all_raw, instr_cache) + parse_bookings(all_bookings, instr_cache)

        selected_descs = data.get("selected_descs")  # list of desc keys the UI wants to import; None = auto-filter

        if not replace_mode:
            if selected_descs is not None:
                # Frontend made the fuzzy-dup decision: import exactly what was checked
                selected_set = set(selected_descs)
                existing_inv = check_existing_records(inv_records, account_map)
                inv_records = [r for r in inv_records if r["desc"] in selected_set and r["desc"] not in existing_inv]
            else:
                existing_inv = check_existing_records(inv_records, account_map)
                fuzzy_inv = check_fuzzy_duplicates(inv_records, account_map)
                fuzzy_inv -= existing_inv
                inv_records = [r for r in inv_records if r["desc"] not in existing_inv and r["desc"] not in fuzzy_inv]

        if not replace_mode:                   # charges: what the user ticked, else everything not already (or likely) there
            ch_exists, ch_fuzzy = check_charge_records(charge_records, account_map)
            if selected_descs is not None:
                charge_records = [r for r in charge_records if r["desc"] in set(selected_descs) and r["desc"] not in ch_exists]
            else:
                charge_records = [r for r in charge_records if r["desc"] not in ch_exists and r["desc"] not in ch_fuzzy]
        counts = {}
        if import_inv and inv_records:
            counts.update(run_import(inv_records, account_map, replace_mode=replace_mode))
        if import_charges and charge_records:
            counts.update(run_charges_import(charge_records, account_map))
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Saxo PDF ──────────────────────────────────────────────────────────────────

@router.post("/saxo-pdf-preview")
@_with_reconciled
async def saxo_pdf_preview(
    file: UploadFile = File(...),
    account_id_override: str = Query(""),
):
    """Parse a Saxo Transaction & Balance Report PDF and return charge preview."""
    import tempfile, os
    try:
        from data.saxo_pdf_parser import parse_saxo_transactions_pdf
        from data.saxo_connector import preview_pdf_charge_security_matches, check_existing_records, align_pdf_charge_descs
        data = await file.read()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(data); tmp_path = tmp.name
        try:
            records = parse_saxo_transactions_pdf(tmp_path, account_id_override=account_id_override)
        finally:
            os.unlink(tmp_path)
        records = align_pdf_charge_descs(records)   # the Saxo connection's references, where the symbol is known
        # Annotate with existing status
        from database.connection import get_db
        with get_db() as conn:
            cur = conn.cursor()
            cur.execute("SELECT Description FROM Investments WHERE Description LIKE 'SAXO|CHARGE|%'")
            in_db = {row[0] for row in cur.fetchall()}
        sec_matches = preview_pdf_charge_security_matches(records)
        annotated = []
        for r in records:
            d = dict(r)
            d["status"] = "exists" if d.get("desc", "") in in_db or d.get("pdf_desc") in in_db else "new"
            if hasattr(d.get("date"), "isoformat"):
                d["date"] = d["date"].isoformat()
            annotated.append(d)
        return {"records": annotated, "sec_matches": {k: {"sec_id": v[0], "match_label": v[1]} for k, v in sec_matches.items()}}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/saxo-pdf-import")
async def saxo_pdf_import(
    file: UploadFile = File(...),
    account_id: int = Query(...),
    account_id_saxo: str = Query(""),
    replace_mode: bool = Query(False),
):
    """Parse and import charges from a Saxo Transaction & Balance Report PDF."""
    import tempfile, os
    try:
        from data.saxo_pdf_parser import parse_saxo_transactions_pdf
        from data.saxo_connector import run_charges_import, align_pdf_charge_descs
        data = await file.read()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(data); tmp_path = tmp.name
        try:
            records = parse_saxo_transactions_pdf(tmp_path, account_id_override=account_id_saxo)
        finally:
            os.unlink(tmp_path)
        records = align_pdf_charge_descs(records)
        # One imported from a PDF before, under the PDF's own reference, is not imported again
        with get_db() as conn:
            cur = conn.cursor()
            cur.execute("SELECT Description FROM Investments WHERE Description = ANY(%s)",
                        ([r["pdf_desc"] for r in records if r.get("pdf_desc")],))
            old_refs = {row[0] for row in cur.fetchall()}
        if not replace_mode:
            records = [r for r in records if r.get("pdf_desc") not in old_refs]
        # Build account_map: saxo account id str → db account id
        # Extract the saxo account id from records if not overridden
        saxo_ids = {r.get("account_id_str", "") for r in records if r.get("account_id_str")}
        account_map = {sid: account_id for sid in saxo_ids} if saxo_ids else {"": account_id}
        counts = run_charges_import(records, account_map, replace_mode=replace_mode)
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Coinbase ──────────────────────────────────────────────────────────────────

@router.get("/coinbase-settings")
def coinbase_get_settings():
    from database.queries import get_app_setting
    return {
        "api_key":    get_app_setting("cb_api_key")    or "",
        "api_secret": get_app_setting("cb_api_secret") or "",
        "account_id":      get_app_setting("cb_account_id")      or "",
        "cash_account_id": get_app_setting("cb_cash_account_id") or "",
    }


@router.post("/coinbase-test")
def coinbase_test(data: dict):
    try:
        from data.coinbase_connector import test_connection
        accounts = test_connection(data["api_key"].strip(), data["api_secret"].strip())
        if data.get("remember"):
            from database.queries import save_app_setting
            save_app_setting("cb_api_key",    data["api_key"].strip())
            save_app_setting("cb_api_secret", data["api_secret"].strip())
        return {"accounts": accounts}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/coinbase-fetch")
@_with_reconciled
def coinbase_fetch(data: dict):
    try:
        from data.coinbase_connector import (
            test_connection, fetch_all_transactions, build_coinbase_records,
            check_existing_records, check_fuzzy_duplicates, preview_security_matches,
        )
        from datetime import date as _dt
        api_key    = data["api_key"].strip()
        api_secret = data["api_secret"].strip()
        acc_id     = data.get("account_id")
        cash_acc_id = data.get("cash_account_id") or None
        date_from  = data.get("date_from") or None
        date_to    = data.get("date_to")   or None

        if data.get("remember"):
            from database.queries import save_app_setting
            save_app_setting("cb_api_key",    api_key)
            save_app_setting("cb_api_secret", api_secret)
            if acc_id:      save_app_setting("cb_account_id",      str(acc_id))
            if cash_acc_id: save_app_setting("cb_cash_account_id", str(cash_acc_id))

        d_from = _dt.fromisoformat(date_from) if date_from else None
        d_to   = _dt.fromisoformat(date_to)   if date_to   else None

        accounts  = test_connection(api_key, api_secret)
        all_txns  = fetch_all_transactions(api_key, api_secret, accounts, start_date=d_from, end_date=d_to)
        inv_records, tx_records = build_coinbase_records(all_txns)

        existing_inv, existing_tx = check_existing_records(inv_records, tx_records, acc_id, cash_acc_id)
        fuzzy_inv, fuzzy_tx       = check_fuzzy_duplicates(inv_records, tx_records, acc_id, cash_acc_id)
        fuzzy_inv -= existing_inv
        fuzzy_tx  -= existing_tx
        sec_matches = preview_security_matches(inv_records)

        def _ser(r):
            d = dict(r)
            if hasattr(d.get("date"), "isoformat"): d["date"] = d["date"].isoformat()
            return d

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = _ser(r)
                d["status"] = "exists" if r["desc"] in existing else ("likely_dup" if r["desc"] in fuzzy else "new")
                out.append(d)
            return out

        def _annotate_inv(records):
            # CashIn/CashOut (no symbol) are checked against existing_tx when cash_account_id is set
            out = []
            for r in records:
                d = _ser(r)
                is_cash_flow = not r.get("symbol")
                if is_cash_flow and cash_acc_id:
                    ex, fz = existing_tx, fuzzy_tx
                else:
                    ex, fz = existing_inv, fuzzy_inv
                d["status"] = "exists" if r["desc"] in ex else ("likely_dup" if r["desc"] in fz else "new")
                out.append(d)
            return out

        return {
            "raw_count":   len(all_txns),
            "inv_records": _annotate_inv(inv_records),
            "tx_records":  _annotate(tx_records, existing_tx, fuzzy_tx),
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/coinbase-import")
def coinbase_import(data: dict):
    try:
        from data.coinbase_connector import (
            test_connection, fetch_all_transactions, build_coinbase_records,
            check_existing_records, check_fuzzy_duplicates, run_coinbase_import,
        )
        from datetime import date as _dt
        api_key     = data["api_key"].strip()
        api_secret  = data["api_secret"].strip()
        acc_id      = data["account_id"]
        cash_acc_id = data.get("cash_account_id") or None
        date_from   = data.get("date_from") or None
        date_to     = data.get("date_to")   or None
        replace_mode     = data.get("replace_mode", False)
        selected_inv  = set(data["selected_inv"])  if data.get("selected_inv")  is not None else None
        selected_tx   = set(data["selected_tx"])   if data.get("selected_tx")   is not None else None

        d_from = _dt.fromisoformat(date_from) if date_from else None
        d_to   = _dt.fromisoformat(date_to)   if date_to   else None

        accounts   = test_connection(api_key, api_secret)
        all_txns   = fetch_all_transactions(api_key, api_secret, accounts, start_date=d_from, end_date=d_to)
        inv_records, tx_records = build_coinbase_records(all_txns)

        if not replace_mode:
            existing_inv, existing_tx = check_existing_records(inv_records, tx_records, acc_id, cash_acc_id)
            def _inv_existing(r):
                # CashIn/CashOut (no symbol) tracked in existing_tx when cash account set
                return r["desc"] in (existing_tx if (not r.get("symbol") and cash_acc_id) else existing_inv)
            if selected_inv is not None:
                inv_records = [r for r in inv_records if r["desc"] in selected_inv and not _inv_existing(r)]
            else:
                inv_records = [r for r in inv_records if not _inv_existing(r)]
            if selected_tx is not None:
                tx_records  = [r for r in tx_records  if r["desc"] in selected_tx  and r["desc"] not in existing_tx]
            else:
                tx_records  = [r for r in tx_records  if r["desc"] not in existing_tx]

        counts = run_coinbase_import(
            inv_records, tx_records, acc_id,
            replace_mode=replace_mode,
            cash_account_id=cash_acc_id,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Crypto.com ────────────────────────────────────────────────────────────────

@router.get("/cryptocom-settings")
def cryptocom_get_settings():
    from database.queries import get_app_setting
    return {
        "api_key":    get_app_setting("cdc_api_key")    or "",
        "api_secret": get_app_setting("cdc_api_secret") or "",
        "account_id":      get_app_setting("cdc_account_id")      or "",
        "cash_account_id": get_app_setting("cdc_cash_account_id") or "",
    }


@router.post("/cryptocom-test")
def cryptocom_test(data: dict):
    try:
        from data.cryptocom_connector import test_connection
        accounts = test_connection(data["api_key"].strip(), data["api_secret"].strip())
        if data.get("remember"):
            from database.queries import save_app_setting
            save_app_setting("cdc_api_key",    data["api_key"].strip())
            save_app_setting("cdc_api_secret", data["api_secret"].strip())
        return {"accounts": accounts}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/cryptocom-fetch")
@_with_reconciled
def cryptocom_fetch(data: dict):
    try:
        from data.cryptocom_connector import (
            fetch_all_transactions, build_cryptocom_records,
            check_existing_records, check_fuzzy_duplicates, preview_security_matches,
        )
        from datetime import date as _dt
        api_key    = data["api_key"].strip()
        api_secret = data["api_secret"].strip()
        acc_id     = data.get("account_id")
        cash_acc_id = data.get("cash_account_id") or None
        date_from  = data.get("date_from") or None
        date_to    = data.get("date_to")   or None

        if data.get("remember"):
            from database.queries import save_app_setting
            save_app_setting("cdc_api_key",    api_key)
            save_app_setting("cdc_api_secret", api_secret)
            if acc_id:      save_app_setting("cdc_account_id",      str(acc_id))
            if cash_acc_id: save_app_setting("cdc_cash_account_id", str(cash_acc_id))

        d_from = _dt.fromisoformat(date_from) if date_from else None
        d_to   = _dt.fromisoformat(date_to)   if date_to   else None

        orders, deposits, withdrawals = fetch_all_transactions(api_key, api_secret, start_date=d_from, end_date=d_to)
        inv_records, tx_records = build_cryptocom_records(orders, deposits, withdrawals)

        existing_inv, existing_tx = check_existing_records(inv_records, tx_records, acc_id, cash_acc_id)
        fuzzy_inv, fuzzy_tx       = check_fuzzy_duplicates(inv_records, tx_records, acc_id, cash_acc_id)
        fuzzy_inv -= existing_inv
        fuzzy_tx  -= existing_tx
        sec_matches = preview_security_matches(inv_records)

        def _ser(r):
            d = dict(r)
            if hasattr(d.get("date"), "isoformat"): d["date"] = d["date"].isoformat()
            return d

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = _ser(r)
                d["status"] = "exists" if r["desc"] in existing else ("likely_dup" if r["desc"] in fuzzy else "new")
                out.append(d)
            return out

        def _annotate_inv(records):
            out = []
            for r in records:
                d = _ser(r)
                is_cash_flow = r["action"] in ("CashIn", "CashOut") and not r.get("symbol")
                if is_cash_flow and cash_acc_id:
                    ex, fz = existing_tx, fuzzy_tx
                else:
                    ex, fz = existing_inv, fuzzy_inv
                d["status"] = "exists" if r["desc"] in ex else ("likely_dup" if r["desc"] in fz else "new")
                out.append(d)
            return out

        return {
            "raw_count":   len(orders) + len(deposits) + len(withdrawals),
            "inv_records": _annotate_inv(inv_records),
            "tx_records":  _annotate(tx_records, existing_tx, fuzzy_tx),
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/cryptocom-import")
def cryptocom_import(data: dict):
    try:
        from data.cryptocom_connector import (
            fetch_all_transactions, build_cryptocom_records,
            check_existing_records, run_cryptocom_import,
        )
        from datetime import date as _dt
        api_key     = data["api_key"].strip()
        api_secret  = data["api_secret"].strip()
        acc_id      = data["account_id"]
        cash_acc_id = data.get("cash_account_id") or None
        date_from   = data.get("date_from") or None
        date_to     = data.get("date_to")   or None
        replace_mode = data.get("replace_mode", False)
        selected_inv = set(data["selected_inv"]) if data.get("selected_inv") is not None else None
        selected_tx  = set(data["selected_tx"])  if data.get("selected_tx")  is not None else None

        d_from = _dt.fromisoformat(date_from) if date_from else None
        d_to   = _dt.fromisoformat(date_to)   if date_to   else None

        orders, deposits, withdrawals = fetch_all_transactions(api_key, api_secret, start_date=d_from, end_date=d_to)
        inv_records, tx_records = build_cryptocom_records(orders, deposits, withdrawals)

        if not replace_mode:
            existing_inv, existing_tx = check_existing_records(inv_records, tx_records, acc_id, cash_acc_id)
            def _inv_existing(r):
                is_cash_flow = r["action"] in ("CashIn", "CashOut") and not r.get("symbol")
                return r["desc"] in (existing_tx if (is_cash_flow and cash_acc_id) else existing_inv)
            if selected_inv is not None:
                inv_records = [r for r in inv_records if r["desc"] in selected_inv and not _inv_existing(r)]
            else:
                inv_records = [r for r in inv_records if not _inv_existing(r)]
            if selected_tx is not None:
                tx_records  = [r for r in tx_records  if r["desc"] in selected_tx  and r["desc"] not in existing_tx]
            else:
                tx_records  = [r for r in tx_records  if r["desc"] not in existing_tx]

        counts = run_cryptocom_import(
            inv_records, tx_records, acc_id,
            replace_mode=replace_mode,
            cash_account_id=cash_acc_id,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Capital.com ───────────────────────────────────────────────────────────────

@router.post("/capitalcom-parse")
@_with_reconciled
async def capitalcom_parse(
    trades: UploadFile = File(...),
    funds: UploadFile = File(...),
    account_id: int = Query(...),
    include_swaps: bool = Query(True),
    include_dividends: bool = Query(True),
):
    try:
        from data.capitalcom_importer import (
            build_preview_records, check_existing_records, preview_security_matches,
        )
        trades_content = (await trades.read()).decode("utf-8", errors="replace")
        funds_content  = (await funds.read()).decode("utf-8", errors="replace")

        inv_records, tx_records = build_preview_records(
            trades_content, funds_content, include_swaps, include_dividends,
        )
        existing_inv, existing_tx = check_existing_records(inv_records, tx_records, account_id)
        sec_matches = preview_security_matches(inv_records)

        def _ser(r):
            d = dict(r)
            if hasattr(d.get("date"), "isoformat"): d["date"] = d["date"].isoformat()
            return d

        inv_out = []
        for r in inv_records:
            d = _ser(r)
            d["status"] = "exists" if r["desc"] in existing_inv else "new"
            inv_out.append(d)
        tx_out = []
        for r in tx_records:
            d = _ser(r)
            d["status"] = "exists" if r["description"] in existing_tx else "new"
            tx_out.append(d)

        return {
            "inv_records": inv_out,
            "tx_records":  tx_out,
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/capitalcom-import")
async def capitalcom_import(
    trades: UploadFile = File(...),
    funds: UploadFile = File(...),
    account_id: int = Query(...),
    include_swaps: bool = Query(True),
    include_dividends: bool = Query(True),
    replace_mode: bool = Query(False),
    selected_inv: str = Query(None),
    selected_tx: str = Query(None),
):
    try:
        import json
        from data.capitalcom_importer import run_import
        trades_content = (await trades.read()).decode("utf-8", errors="replace")
        funds_content  = (await funds.read()).decode("utf-8", errors="replace")
        counts = run_import(
            trades_content, funds_content, account_id,
            include_swaps, include_dividends, replace_mode=replace_mode,
            selected_inv=set(json.loads(selected_inv)) if selected_inv else None,
            selected_tx=set(json.loads(selected_tx)) if selected_tx else None,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── FxPro ─────────────────────────────────────────────────────────────────────

@router.post("/fxpro-parse")
@_with_reconciled
async def fxpro_parse(
    files: list[UploadFile] = File(...),
    account_id: int = Query(...),
):
    try:
        from data.fxpro_importer import parse_pdf, check_existing_records, preview_security_matches

        all_inv, all_tx, fmt_used, errors = [], [], set(), []
        for f in files:
            content = await f.read()
            fmt, inv, tx, error = parse_pdf(content)
            fmt_used.add(fmt)
            if error:
                errors.append(f"{f.filename}: {error}")
                continue
            all_inv.extend(inv)
            all_tx.extend(tx)

        # Deduplicate by description (in case the same PDF is uploaded twice)
        seen = {}
        for rec in all_inv:
            seen.setdefault(rec["desc"], rec)
        all_inv = list(seen.values())

        existing_inv, existing_tx = check_existing_records(all_inv, all_tx, account_id)
        sec_matches = preview_security_matches(all_inv)

        def _ser(r):
            d = dict(r)
            if hasattr(d.get("date"), "isoformat"): d["date"] = d["date"].isoformat()
            return d

        inv_out = []
        for r in all_inv:
            d = _ser(r)
            d["status"] = "exists" if r["desc"] in existing_inv else "new"
            inv_out.append(d)
        tx_out = []
        for r in all_tx:
            d = _ser(r)
            d["status"] = "exists" if r["description"] in existing_tx else "new"
            tx_out.append(d)

        return {
            "formats":     sorted(fmt_used),
            "errors":      errors,
            "inv_records": inv_out,
            "tx_records":  tx_out,
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/fxpro-import")
async def fxpro_import(
    files: list[UploadFile] = File(...),
    account_id: int = Query(...),
    replace_mode: bool = Query(False),
    selected_inv: str = Query(None),
    selected_tx: str = Query(None),
):
    try:
        import json
        from data.fxpro_importer import run_import
        pdf_bytes_list = []
        for f in files:
            pdf_bytes_list.append(await f.read())
        counts = run_import(
            pdf_bytes_list, account_id, replace_mode=replace_mode,
            selected_inv=set(json.loads(selected_inv)) if selected_inv else None,
            selected_tx=set(json.loads(selected_tx)) if selected_tx else None,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Revolut Savings ───────────────────────────────────────────────────────────

@router.post("/revolut-savings-parse")
@_with_reconciled
async def revolut_savings_parse(
    file: UploadFile = File(...),
    account_id: int = Query(...),
    mode: str = Query("inv"),   # 'inv' or 'tx'
):
    try:
        from data.revolut_importer import (
            parse_revolut_savings_csv, build_savings_records, build_savings_records_as_tx,
            check_existing_records, check_fuzzy_duplicates, preview_savings_security,
        )
        file_bytes = await file.read()
        df_raw = parse_revolut_savings_csv(file_bytes)
        if mode == "inv":
            inv_records, tx_records = build_savings_records(df_raw)
        else:
            inv_records, tx_records = build_savings_records_as_tx(df_raw)

        existing_inv, existing_tx = check_existing_records(inv_records, tx_records, account_id)
        fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(inv_records, tx_records, account_id)
        fuzzy_inv -= existing_inv
        fuzzy_tx -= existing_tx

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = dict(r)
                if r["desc"] in existing:
                    d["status"] = "exists"
                elif r["desc"] in fuzzy:
                    d["status"] = "likely_dup"
                else:
                    d["status"] = "new"
                if hasattr(d.get("date"), "isoformat"):
                    d["date"] = d["date"].isoformat()
                out.append(d)
            return out

        summary = {
            "rows": int(len(df_raw)),
            "date_from": str(df_raw["date"].min()) if not df_raw.empty else None,
            "date_to":   str(df_raw["date"].max()) if not df_raw.empty else None,
        }
        result = {
            "inv_records": _annotate(inv_records, existing_inv, fuzzy_inv),
            "tx_records":  _annotate(tx_records, existing_tx, fuzzy_tx),
            "summary": summary,
        }
        if mode == "inv":
            result["sec_info"] = preview_savings_security()
        return result
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/revolut-savings-import")
async def revolut_savings_import(
    file: UploadFile = File(...),
    account_id: int = Query(...),
    mode: str = Query("inv"),
    replace_mode: bool = Query(False),
):
    try:
        from data.revolut_importer import (
            parse_revolut_savings_csv, build_savings_records, build_savings_records_as_tx,
            check_existing_records, check_fuzzy_duplicates, run_savings_import,
        )
        file_bytes = await file.read()
        df_raw = parse_revolut_savings_csv(file_bytes)
        if mode == "inv":
            inv_records, tx_records = build_savings_records(df_raw)
        else:
            inv_records, tx_records = build_savings_records_as_tx(df_raw)

        if not replace_mode:
            existing_inv, existing_tx = check_existing_records(inv_records, tx_records, account_id)
            fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(inv_records, tx_records, account_id)
            fuzzy_inv -= existing_inv
            fuzzy_tx -= existing_tx
            inv_records = [r for r in inv_records if r["desc"] not in existing_inv and r["desc"] not in fuzzy_inv]
            tx_records  = [r for r in tx_records  if r["desc"] not in existing_tx  and r["desc"] not in fuzzy_tx]

        counts = run_savings_import(inv_records, tx_records, account_id, replace_mode=replace_mode)
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Revolut Trading ───────────────────────────────────────────────────────────

def _revt_covered(tx_records: list, account_id: int) -> dict:
    """Revolut Trading cash records (top-ups, withdrawals) that are already in Oikos. Revolut moves the money for a buy
    into the trading account first, while Oikos pays the buy straight from the cash account, so a top-up matches a
    transfer or a trade's payment into this brokerage account of the same amount (a withdrawal, one out of it): on the
    day, else up to 3 days apart. One Oikos entry covers one record. Returns {desc: what covers it}."""
    recs = [r for r in tx_records if r.get("amount") and r.get("date")
            and str(r.get("description", "")).endswith(("Top-Up", "Withdrawal"))]
    if not recs:
        return {}
    dates = sorted(str(r["date"])[:10] for r in recs)
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""SELECT t.Transactions_Id, t.Date, t.Total_Amount, COALESCE(a.Accounts_Name, ''),
                              COALESCE(s.Securities_Name, t.Description, '')
                       FROM Transactions t
                       JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
                       LEFT JOIN Investments i ON i.Transactions_Id = t.Transactions_Id
                       LEFT JOIN Securities s ON s.Securities_Id = i.Securities_Id
                       WHERE t.Accounts_Id_Target = %s AND t.Accounts_Id <> %s
                         AND t.Date BETWEEN (%s::date - 3) AND (%s::date + 3) AND NOT COALESCE(t.Is_Draft, FALSE)
                       ORDER BY t.Date, t.Transactions_Id""", (account_id, account_id, dates[0], dates[-1]))
        oikos = cur.fetchall()
    used: set = set()
    out: dict = {}
    for window in (0, 3):
        for r in recs:
            if r["desc"] in out:
                continue
            d = _date.fromisoformat(str(r["date"])[:10])
            for tid, dt, amt, acc, what in oikos:
                # the cash account's side: -100 for a top-up of 100 into the trading account
                if tid in used or abs(float(amt) + float(r["amount"])) >= 0.005 or abs((dt - d).days) > window:
                    continue
                used.add(tid)
                out[r["desc"]] = f"{acc}, {dt.isoformat()}: {(what or '')[:60]}"
                break
    return out


@router.post("/revolut-trading-parse")
@_with_reconciled
async def revolut_trading_parse(
    file: UploadFile = File(...),
    account_id: int = Query(...),
):
    try:
        from data.revolut_importer import (
            parse_revolut_trading_csv, build_trading_records,
            check_existing_records, check_fuzzy_duplicates,
            preview_security_matches,
        )
        file_bytes = await file.read()
        df_raw = parse_revolut_trading_csv(file_bytes)
        inv_records, tx_records = build_trading_records(df_raw)
        existing_inv, existing_tx = check_existing_records(inv_records, tx_records, account_id)
        fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(inv_records, tx_records, account_id)
        fuzzy_inv -= existing_inv
        fuzzy_tx -= existing_tx
        sec_matches = preview_security_matches(inv_records)
        covered = _revt_covered(tx_records, account_id)

        def _annotate(records, existing, fuzzy):
            out = []
            for r in records:
                d = dict(r)
                if r["desc"] in covered and r["desc"] not in existing:
                    d["status"] = "in_oikos"
                    d["covered_by"] = covered[r["desc"]]
                elif r["desc"] in existing:
                    d["status"] = "exists"
                elif r["desc"] in fuzzy:
                    d["status"] = "likely_dup"
                else:
                    d["status"] = "new"
                if hasattr(d.get("date"), "isoformat"):
                    d["date"] = d["date"].isoformat()
                out.append(d)
            return out

        summary = {
            "rows": int(len(df_raw)),
            "date_from": str(df_raw["date"].min()) if not df_raw.empty else None,
            "date_to": str(df_raw["date"].max()) if not df_raw.empty else None,
        }
        return {
            "inv_records": _annotate(inv_records, existing_inv, fuzzy_inv),
            "tx_records": _annotate(tx_records, existing_tx, fuzzy_tx),
            "summary": summary,
            "sec_matches": {k: {"sec_id": v[0], "match_type": v[1]} for k, v in sec_matches.items()},
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/revolut-trading-import")
async def revolut_trading_import(
    file: UploadFile = File(...),
    account_id: int = Query(...),
    replace_mode: bool = Query(False),
    import_inv: bool = Query(True),
    import_tx: bool = Query(True),
    selected_inv: str = Query(None),
    selected_tx: str = Query(None),
):
    try:
        import json
        from data.revolut_importer import (
            parse_revolut_trading_csv, build_trading_records,
            check_existing_records, check_fuzzy_duplicates,
            run_trading_import,
        )
        sel_inv = set(json.loads(selected_inv)) if selected_inv else None
        sel_tx  = set(json.loads(selected_tx))  if selected_tx  else None
        file_bytes = await file.read()
        df_raw = parse_revolut_trading_csv(file_bytes)
        inv_records, tx_records = build_trading_records(df_raw)
        # a top-up already in Oikos as a trade's payment is never imported again (it would count the money twice)
        covered = _revt_covered(tx_records, account_id)
        tx_records = [r for r in tx_records if r["desc"] not in covered]
        if not replace_mode:
            existing_inv, existing_tx = check_existing_records(inv_records, tx_records, account_id)
            if sel_inv is None or sel_tx is None:
                fuzzy_inv, fuzzy_tx = check_fuzzy_duplicates(inv_records, tx_records, account_id)
                fuzzy_inv -= existing_inv
                fuzzy_tx -= existing_tx
            if sel_inv is not None:
                inv_records = [r for r in inv_records if r["desc"] in sel_inv and r["desc"] not in existing_inv]
            else:
                inv_records = [r for r in inv_records
                               if r["desc"] not in existing_inv and r["desc"] not in fuzzy_inv]
            if sel_tx is not None:
                tx_records = [r for r in tx_records if r["desc"] in sel_tx and r["desc"] not in existing_tx]
            else:
                tx_records = [r for r in tx_records
                              if r["desc"] not in existing_tx and r["desc"] not in fuzzy_tx]
        counts = run_trading_import(
            inv_records if import_inv else [],
            tx_records if import_tx else [],
            account_id,
            replace_mode=replace_mode,
        )
        return counts
    except Exception as e:
        raise HTTPException(500, str(e))


# ── Alpha Finance (order confirmations, PDF) ──────────────────────────────────

@router.post("/alpha-finance-parse")
async def alpha_finance_parse(file: UploadFile = File(...), accounts: str = Query("{}")):
    """The trades of an Alpha Finance confirmation, each with its share of the charges, its security and whether it is in Oikos.
    accounts = {key: accounts_id}: the brokerage account of each kind of confirmation (athens:EUR, foreign:USD); one not chosen yet is only shown."""
    import json
    from data import alpha_finance_importer as af
    try:
        docs = af.parse_pdf(await file.read())
        records = af.build_records(docs)
        acc_of = af.check_accounts(docs, json.loads(accounts))
        for r in records:
            r["account_id"], r["status"] = acc_of.get(r["key"]), "new"
        for acc in set(acc_of.values()):
            mine = [r for r in records if r["account_id"] == acc]
            af.resolve_securities(mine, acc)
            known = af.existing(mine, acc)
            for r in mine:
                r["status"] = "exists" if r["desc"] in known else "new"
                r["reconciled"] = known.get(r["desc"])
        return {"inv_records": records, "confirmations": [
            {"no": d["no"], "key": d["key"], "kind": d["kind"], "currency": d["currency"], "account_id": acc_of.get(d["key"]), "date": d["date"].isoformat(), "action": d["action"], "trades": len(d["trades"]), "gross": float(d["gross"]), "final": float(d["final"]),
             "charges": {k: float(v) for k, v in d["charges"].items()}} for d in docs]}
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(500, f"The PDF could not be read: {e}")


@router.post("/alpha-finance-import")
async def alpha_finance_import(file: UploadFile = File(...), accounts: str = Query(...), selected: str = Query(...), securities: str = Query("{}")):
    """Import the selected trades ([desc]), each into the account of its kind ({key: accounts_id}), on the securities chosen for their names ({name: securities_id})."""
    import json
    from data import alpha_finance_importer as af
    try:
        want = set(json.loads(selected))
        docs = af.parse_pdf(await file.read())
        records = [r for r in af.build_records(docs) if r["desc"] in want]
        acc_of = af.check_accounts(docs, json.loads(accounts))
        if any(r["key"] not in acc_of for r in records):
            raise ValueError("Choose the account to import into.")
        secs = {k: int(v) for k, v in json.loads(securities).items() if v}
        done = {"investments": 0, "investments_skip": 0}
        for acc in sorted({acc_of[r["key"]] for r in records}):
            for k, v in af.run_import([r for r in records if acc_of[r["key"]] == acc], acc, secs).items():
                done[k] += v
        return done
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(500, str(e))


# ── QIF Importer ──────────────────────────────────────────────────────────────
# A bulk migration tool (import historical data from Quicken/other finance apps
# into a fresh install), not an incremental connector like the importers above —
# hence the different shape: no per-row preview/selection, just file-level
# options (which tables to optionally wipe first, which data types to import)
# confirmed once up front.

# The only table names ever allowed into clear_tables()'s f-string-built TRUNCATE
# statement — anything else is rejected before it reaches SQL.
_QIF_CLEARABLE_TABLES = {"Categories", "Transactions", "Splits", "Investments", "Holdings"}


def _qif_fk_cascade_closure(cur, seed_tables: set) -> set:
    """Tables Postgres's TRUNCATE ... CASCADE would also truncate, starting from
    *seed_tables* (lowercase table names) — computed from the live pg_constraint
    catalog rather than hardcoded, since TRUNCATE CASCADE ignores each foreign
    key's own ON DELETE behavior and always truncates every referencing table,
    recursively. This is what clear_tables() actually does for any table with no
    exclusion list applied (Categories always; Transactions/Splits/Investments
    when no account-exclusions are given for them)."""
    cur.execute("""
        SELECT conrelid::regclass::text AS referencing_table,
               confrelid::regclass::text AS referenced_table
        FROM pg_constraint
        WHERE contype = 'f'
    """)
    edges = cur.fetchall()
    closure = set(seed_tables)
    changed = True
    while changed:
        changed = False
        for referencing, referenced in edges:
            if referenced in closure and referencing not in closure:
                closure.add(referencing)
                changed = True
    return closure


class QifClearImpactRequest(BaseModel):
    tables_to_clear: List[str] = []
    exclude_bank_account_ids: Optional[List[int]] = None
    exclude_inv_account_ids: Optional[List[int]] = None


@router.post("/qif-clear-impact")
def qif_clear_impact(req: QifClearImpactRequest):
    """The *real* set of tables that would be cleared for the given selections —
    going beyond the 5 checkboxes shown in the UI to the full foreign-key cascade
    closure, with row counts, so the user sees exactly what will happen before
    confirming. Mirrors QIFImporter.clear_tables()'s exact branching: a table
    with an account-exclusion list applied uses a scoped DELETE (no cascade);
    every other checked table is an unqualified TRUNCATE ... CASCADE."""
    bad = set(req.tables_to_clear) - _QIF_CLEARABLE_TABLES
    if bad:
        raise HTTPException(400, f"Unknown table(s): {', '.join(sorted(bad))}")

    excl_bank = req.exclude_bank_account_ids or []
    excl_inv = req.exclude_inv_account_ids or []

    try:
        with get_db() as conn:
            cur = conn.cursor()

            truncate_seed = set()
            scoped = []
            splits_handled_directly = "Splits" in req.tables_to_clear and bool(excl_bank)
            for t in req.tables_to_clear:
                if t == "Transactions" and excl_bank:
                    cur.execute("SELECT COUNT(*) FROM Transactions WHERE Accounts_Id NOT IN %s", (tuple(excl_bank),))
                    to_delete = cur.fetchone()[0]
                    cur.execute("SELECT COUNT(*) FROM Transactions WHERE Accounts_Id IN %s", (tuple(excl_bank),))
                    preserved = cur.fetchone()[0]
                    scoped.append({"table": "Transactions", "rows_to_delete": to_delete, "rows_preserved": preserved, "cascade": False})

                    # Deleting Transactions is a plain DELETE (not TRUNCATE), so it respects
                    # each FK's own ON DELETE clause individually — unlike the TRUNCATE CASCADE
                    # path below. Splits.Transactions_Id and Transfer_Issues.Transactions_Id_A/B
                    # are ON DELETE CASCADE, so those rows are removed too, scoped to only the
                    # transactions being deleted. Investments.Transactions_Id has no ON DELETE
                    # clause, so clear_tables() nulls it out first rather than deleting the row.
                    if not splits_handled_directly:
                        cur.execute("""
                            SELECT COUNT(*) FROM Splits WHERE Transactions_Id IN (
                                SELECT Transactions_Id FROM Transactions WHERE Accounts_Id NOT IN %s
                            )
                        """, (tuple(excl_bank),))
                        splits_cascade = cur.fetchone()[0]
                        scoped.append({"table": "Splits", "rows_to_delete": splits_cascade, "rows_preserved": None, "cascade": True})

                    cur.execute("""
                        SELECT COUNT(*) FROM Transfer_Issues WHERE
                            Transactions_Id_A IN (SELECT Transactions_Id FROM Transactions WHERE Accounts_Id NOT IN %s)
                            OR Transactions_Id_B IN (SELECT Transactions_Id FROM Transactions WHERE Accounts_Id NOT IN %s)
                    """, (tuple(excl_bank), tuple(excl_bank)))
                    ti_cascade = cur.fetchone()[0]
                    if ti_cascade:
                        scoped.append({"table": "Transfer_Issues", "rows_to_delete": ti_cascade, "rows_preserved": None, "cascade": True})

                    cur.execute("""
                        SELECT COUNT(*) FROM Investments WHERE Transactions_Id IN (
                            SELECT Transactions_Id FROM Transactions WHERE Accounts_Id NOT IN %s
                        )
                    """, (tuple(excl_bank),))
                    inv_unlink = cur.fetchone()[0]
                    if inv_unlink:
                        scoped.append({"table": "Investments", "rows_to_delete": 0, "rows_preserved": None, "rows_unlinked": inv_unlink, "cascade": True})
                elif t == "Splits" and excl_bank:
                    cur.execute("""
                        SELECT COUNT(*) FROM Splits WHERE Transactions_Id IN (
                            SELECT Transactions_Id FROM Transactions WHERE Accounts_Id NOT IN %s
                        )
                    """, (tuple(excl_bank),))
                    to_delete = cur.fetchone()[0]
                    scoped.append({"table": "Splits", "rows_to_delete": to_delete, "rows_preserved": None, "cascade": False})
                elif t == "Investments" and excl_inv:
                    cur.execute("SELECT COUNT(*) FROM Investments WHERE Accounts_Id NOT IN %s", (tuple(excl_inv),))
                    to_delete = cur.fetchone()[0]
                    cur.execute("SELECT COUNT(*) FROM Investments WHERE Accounts_Id IN %s", (tuple(excl_inv),))
                    preserved = cur.fetchone()[0]
                    scoped.append({"table": "Investments", "rows_to_delete": to_delete, "rows_preserved": preserved, "cascade": False})
                else:
                    truncate_seed.add(t.lower())

            closure = _qif_fk_cascade_closure(cur, truncate_seed) if truncate_seed else set()

            truncated = []
            for t in sorted(closure):
                try:
                    cur.execute(f"SELECT COUNT(*) FROM {t}")
                    cnt = cur.fetchone()[0]
                except Exception:
                    cnt = None
                truncated.append({"table": t, "row_count": cnt, "checked_directly": t in truncate_seed})

        return {"truncated_tables": truncated, "scoped_delete_tables": scoped}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/qif-parse")
async def qif_parse(file: UploadFile = File(...)):
    """Read-only Parse step of the QIF wizard — no DB writes to import data,
    only read-only existing-account-name lookups. Returns the account list
    (QIF type, suggested Oikos type/group, tx counts, date range, existing
    match) plus a global date range and totals, for the Map/Define step."""
    import tempfile
    import os as _os

    file_bytes = await file.read()
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="wb", suffix=".qif", delete=False) as tmp:
            tmp.write(file_bytes)
            tmp_path = tmp.name

        from data.qif_importer import QIFImporter
        return QIFImporter().preview_qif(tmp_path)
    except Exception as e:
        raise HTTPException(500, str(e))
    finally:
        if tmp_path:
            try:
                _os.unlink(tmp_path)
            except OSError:
                pass


@router.get("/qif-options")
def qif_options():
    """Account lists (for the clear-table exclusion pickers) + previously saved
    exclusion selections, so the QIF Importer tab can render its options without
    needing the file uploaded yet."""
    from database.queries import get_nwr_account_selection
    try:
        with get_db() as conn:
            all_accs = pd.read_sql(
                "SELECT Accounts_Id AS id, Accounts_Name AS name, Accounts_Type AS type FROM Accounts ORDER BY Accounts_Name", conn
            )
            inv_accs = pd.read_sql("""
                SELECT DISTINCT a.Accounts_Id AS id, a.Accounts_Name AS name
                FROM Accounts a
                JOIN Investments i ON i.Accounts_Id = a.Accounts_Id
                ORDER BY a.Accounts_Name
            """, conn)
        all_ids = set(all_accs["id"])
        inv_ids = set(inv_accs["id"])
        saved_bank = [i for i in (get_nwr_account_selection('qif_exclude_bank_accs') or []) if i in all_ids]
        saved_inv = [i for i in (get_nwr_account_selection('qif_exclude_inv_accs') or []) if i in inv_ids]
        return {
            "all_accounts": _df(all_accs),
            "investment_accounts": _df(inv_accs),
            "saved_exclude_bank_ids": saved_bank,
            "saved_exclude_inv_ids": saved_inv,
        }
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/qif-import")
async def qif_import(
    file: UploadFile = File(...),
    tables_to_clear: str = Query("[]"),           # JSON list, e.g. ["Transactions","Splits"] — empty by default (nothing cleared)
    import_options: str = Query("{}"),            # JSON dict — import_categories/import_securities/import_accounts/import_prices/force_update_balances/force_update_holdings
    exclude_bank_account_ids: str = Query(None),   # JSON list of account ids to preserve when clearing Transactions/Splits
    exclude_inv_account_ids: str = Query(None),    # JSON list of account ids to preserve when clearing Investments
    save_exclusions: bool = Query(False),
    account_map: str = Query("{}"),                # JSON dict: {qif_name: {action: skip|map|create, oikos_account_id?, new_name?, new_type?}}
    date_from: str = Query(None),                   # "YYYY-MM-DD", inclusive
    date_to: str = Query(None),                      # "YYYY-MM-DD", inclusive
):
    """Run a full QIF import. Table-clearing is explicit and opt-in — pass an
    empty tables_to_clear (the default) to append data without deleting anything."""
    import json
    import tempfile
    import os as _os
    from datetime import date as _date

    try:
        clear_list = json.loads(tables_to_clear) or []
        opts = json.loads(import_options) or {}
        excl_bank = json.loads(exclude_bank_account_ids) if exclude_bank_account_ids else None
        excl_inv = json.loads(exclude_inv_account_ids) if exclude_inv_account_ids else None
        account_map_dict = json.loads(account_map) or {}
    except (TypeError, ValueError) as e:
        raise HTTPException(400, f"Invalid options: {e}")

    bad_tables = set(clear_list) - _QIF_CLEARABLE_TABLES
    if bad_tables:
        raise HTTPException(400, f"Unknown table(s): {', '.join(sorted(bad_tables))}")

    try:
        date_from_parsed = _date.fromisoformat(date_from) if date_from else None
        date_to_parsed = _date.fromisoformat(date_to) if date_to else None
    except ValueError as e:
        raise HTTPException(400, f"Invalid date: {e}")

    # Validate the account map before touching the importer, so a bad mapping
    # 400s immediately instead of failing partway through a piecemeal-committed
    # import (see qif_importer.py — import_full_qif isn't fully transactional).
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT unnest(enum_range(NULL::Accounts_Type))::text")
        valid_account_types = {r[0] for r in cur.fetchall()}

        mapped_ids = set()
        for qname, entry in account_map_dict.items():
            action = entry.get('action') if isinstance(entry, dict) else None
            if action not in ('skip', 'map', 'create'):
                raise HTTPException(400, f"Invalid action for '{qname}': {action!r}")
            if action == 'map':
                acc_id = entry.get('oikos_account_id')
                if not acc_id:
                    raise HTTPException(400, f"'{qname}' is mapped but has no oikos_account_id")
                mapped_ids.add(acc_id)
            elif action == 'create':
                if not str(entry.get('new_name') or '').strip():
                    raise HTTPException(400, f"'{qname}' create action needs a non-empty new_name")
                if entry.get('new_type') not in valid_account_types:
                    raise HTTPException(400, f"'{qname}' has invalid new_type: {entry.get('new_type')!r}")

        if mapped_ids:
            cur.execute("SELECT Accounts_Id FROM Accounts WHERE Accounts_Id = ANY(%s)", (list(mapped_ids),))
            found_ids = {r[0] for r in cur.fetchall()}
            missing = mapped_ids - found_ids
            if missing:
                raise HTTPException(400, f"Mapped account id(s) not found: {sorted(missing)}")

    file_bytes = await file.read()
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="wb", suffix=".qif", delete=False) as tmp:
            tmp.write(file_bytes)
            tmp_path = tmp.name

        from data.qif_importer import QIFImporter
        from database.crud import save_nwr_account_selection

        importer = QIFImporter()
        summary = importer.import_full_qif(
            tmp_path, clear_list, opts,
            exclude_bank_account_ids=excl_bank,
            exclude_inv_account_ids=excl_inv,
            account_map=account_map_dict or None,
            date_from=date_from_parsed,
            date_to=date_to_parsed,
        )

        if save_exclusions:
            save_nwr_account_selection(excl_bank or [], 'qif_exclude_bank_accs')
            save_nwr_account_selection(excl_inv or [], 'qif_exclude_inv_accs')

        return {"message": "QIF import completed successfully.", **(summary or {})}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))
    finally:
        if tmp_path:
            try:
                _os.unlink(tmp_path)
            except OSError:
                pass
