"""Recurring transaction template endpoints."""
from datetime import date
from fastapi import APIRouter, HTTPException
from typing import Optional
import logging
import math
import re
import pandas as pd
from database.connection import get_db, get_connection
from api.routers.register import _refresh_balance
from database import card_statements, interest_payments, labels

router = APIRouter()


def _df(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


@router.get("/templates")
def get_templates():
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT
                rt.templates_id AS id,
                rt.name AS name,
                rt.periodicity AS frequency,
                rt.active AS is_active,
                rt.next_due_date::text AS next_date,
                rt.end_date::text AS end_date,
                rt.total_amount AS total_amount,
                rt.description AS description,
                rt.auto_confirm AS auto_confirm,
                rt.total_occurrences AS total_occurrences,
                rt.installment_frequency AS installment_frequency,
                rt.accounts_id AS account_id,
                rt.payees_id AS payee_id,
                rt.accounts_id_target AS accounts_id_target,
                rt.is_card_payment AS is_card_payment,
                rt.is_interest AS is_interest,
                rt.interest_tax_pct::float AS interest_tax_pct,
                rt.interest_day_count AS interest_day_count,
                rt.labels_ids AS labels_ids,
                a.accounts_name AS account_name,
                p.payees_name AS payee_name
            FROM Recurring_Templates rt
            LEFT JOIN Accounts a ON rt.accounts_id = a.accounts_id
            LEFT JOIN Payees p ON rt.payees_id = p.payees_id
            ORDER BY rt.active DESC, rt.next_due_date ASC NULLS LAST
        """, conn)
    return _df(df)


@router.get("/templates/{template_id}/splits")
def get_template_splits(template_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT rts.splits_id AS id, rts.categories_id,
                   c.categories_name AS category_name, rts.amount, rts.memo, rts.labels_ids
            FROM Recurring_Template_Splits rts
            LEFT JOIN Categories c ON c.categories_id = rts.categories_id
            WHERE rts.templates_id = %(tid)s
            ORDER BY rts.splits_id
        """, conn, params={"tid": template_id})
    return _df(df)


@router.post("/templates")
def create_template(data: dict):
    total_occurrences = data.get("total_occurrences")
    installment_frequency = data.get("installment_frequency")
    if total_occurrences is not None and data.get("auto_confirm", False):
        # Total_Occurrences and Auto_Confirm are mutually exclusive: an installment series
        # is expanded by confirming its first occurrence (see
        # database/queries.py::_maybe_expand_installment_series) -- an auto-confirmed
        # occurrence never passes through that confirm step, so the rest of the series
        # would never generate.
        raise HTTPException(400, "An installment series (Number of installments set) can't also be Auto-confirm")
    if total_occurrences is not None and not installment_frequency:
        raise HTTPException(400, "An installment series (Number of installments set) requires an Installment Frequency")
    is_card_payment = bool(data.get("is_card_payment", False))
    if is_card_payment and total_occurrences is not None:
        raise HTTPException(400, "A credit-card payment can't also be an installment series")
    conn = get_connection()
    try:
        cur = conn.cursor()
        if is_card_payment:
            problem = card_statements.validate_card_payment(cur, data.get("accounts_id_target"))
            if problem:
                raise HTTPException(400, problem)
        is_interest = _check_interest(cur, data)
        cur.execute("""
            INSERT INTO Recurring_Templates
                (name, accounts_id, payees_id, description, total_amount, periodicity,
                 next_due_date, end_date, auto_confirm, active, accounts_id_target,
                 total_occurrences, installment_frequency, is_card_payment, labels_ids,
                 is_interest, interest_tax_pct, interest_day_count)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING templates_id
        """, (
            data.get("name"), data.get("accounts_id"), data.get("payees_id"),
            data.get("description"), data.get("total_amount"), data.get("periodicity"),
            data.get("next_due_date") or None, data.get("end_date") or None,
            data.get("auto_confirm", False), data.get("active", True),
            data.get("accounts_id_target"), total_occurrences, installment_frequency, is_card_payment,
            labels.clean(cur, data.get("labels_ids")), *is_interest,
        ))
        tid = cur.fetchone()[0]
        if is_card_payment:
            _set_calculated_amount(cur, tid)
        splits = data.get("splits", [])
        for sp in splits:
            cur.execute(
                "INSERT INTO Recurring_Template_Splits (templates_id, categories_id, amount, memo, labels_ids) VALUES (%s, %s, %s, %s, %s)",
                (tid, sp.get("categories_id"), sp.get("amount"), sp.get("memo"), labels.clean(cur, sp.get("labels_ids")))
            )
        interest_payments.refresh_template(cur, tid)
        conn.commit()
        return {"id": tid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


def _set_calculated_amount(cur, templates_id: int):
    """Overwrite a card-payment template's Total_Amount with what the card's statement says is owed."""
    res = card_statements.template_payment(cur, templates_id)
    if res and "error" not in res:
        cur.execute("UPDATE Recurring_Templates SET Total_Amount = %s WHERE templates_id = %s", (-res["owed"], templates_id))


def _check_interest(cur, data: dict) -> tuple:
    """(is_interest, tax %, days in a year) of a template being saved; 400 when it cannot be an interest payment. Its splits are the
    interest and, with a tax, the tax: their amounts are calculated."""
    if not data.get("is_interest"):
        return False, None, None
    problem = interest_payments.problem(cur, data)
    if problem:
        raise HTTPException(400, problem)
    tax = float(data.get("interest_tax_pct") or 0)
    data["splits"] = [{**sp, "amount": 0} for sp in data["splits"][:2 if tax > 0 else 1]]
    return True, tax, int(data.get("interest_day_count") or 365)


def _advance_template(cur, templates_id: int):
    cur.execute("SELECT next_due_date FROM Recurring_Templates WHERE templates_id = %s", (templates_id,))
    old_due = cur.fetchone()[0]
    cur.execute("""
        UPDATE Recurring_Templates SET next_due_date = CASE periodicity
            WHEN 'Daily'        THEN next_due_date + INTERVAL '1 day'
            WHEN 'Weekly'       THEN next_due_date + INTERVAL '1 week'
            WHEN 'Bi-Weekly'    THEN next_due_date + INTERVAL '2 weeks'
            WHEN 'Monthly'      THEN next_due_date + INTERVAL '1 month'
            WHEN 'Bi-Monthly'   THEN next_due_date + INTERVAL '2 months'
            WHEN 'Quarterly'    THEN next_due_date + INTERVAL '3 months'
            WHEN 'Semi-Annual'  THEN next_due_date + INTERVAL '6 months'
            WHEN 'Annual'       THEN next_due_date + INTERVAL '1 year'
            ELSE NULL END
        WHERE templates_id = %s
    """, (templates_id,))
    interest_payments.snap_next_due(cur, templates_id, old_due)


@router.get("/card-payment-preview")
def card_payment_preview(card_id: int, due_date: str):
    """What a credit-card payment due on `due_date` would come to — for the template form."""
    import datetime as _dt
    conn = get_connection()
    try:
        cur = conn.cursor()
        problem = card_statements.validate_card_payment(cur, card_id)
        if problem:
            return {"error": problem}
        cur.execute("SELECT Statement_Day FROM Accounts WHERE Accounts_Id = %s", (card_id,))
        res = card_statements.amount_owed(cur, card_id, _dt.date.fromisoformat(due_date[:10]), int(cur.fetchone()[0]))
        return {**{k: (v.isoformat() if isinstance(v, _dt.date) else v) for k, v in res.items()}, "amount": -res["owed"]}
    finally:
        conn.close()


@router.get("/interest-defaults")
def interest_defaults(account_id: int):
    """What an interest template of the account starts with, from its last interest payment and its rates."""
    with get_db() as conn:
        return interest_payments.defaults(conn.cursor(), account_id)


@router.get("/interest-preview")
def interest_preview(account_id: int, due_date: date, periodicity: str, tax_pct: float = 0, day_count: int = 365):
    """What the interest payment due on `due_date` comes to, and how the same calculation does for the last one — for the form."""
    if day_count not in interest_payments.DAY_COUNTS:
        raise HTTPException(400, "day_count must be 360 or 365")
    with get_db() as conn:
        cur = conn.cursor()
        res = interest_payments.calculate(cur, account_id, due_date, periodicity, tax_pct, day_count)
        return res if "error" in res else {**res, "last": interest_payments.last_payment(cur, account_id, periodicity, tax_pct, day_count)}


@router.get("/recent-transactions")
def get_recent_transactions(months: int = 24, q: str = ""):
    """Confirmed transactions for the template picker: the latest 1000 of the period (default 24 months) that match q
    (description, payee or account). The search is done here, over the whole period, not over the rows shown."""
    q = q.strip()
    like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT t.Transactions_Id AS id, t.Date::text AS date,
                   a.Accounts_Name AS accounts_name, p.Payees_Name AS payees_name,
                   t.Description AS description, t.Total_Amount AS total_amount,
                   t.Accounts_Id AS accounts_id, t.Payees_Id AS payees_id,
                   t.Accounts_Id_Target AS accounts_id_target
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            WHERE t.Is_Draft = FALSE
              AND t.Date >= CURRENT_DATE - (%(months)s * INTERVAL '1 month')
              AND (%(q)s = '' OR t.Description ILIKE %(like)s OR p.Payees_Name ILIKE %(like)s OR a.Accounts_Name ILIKE %(like)s)
            ORDER BY t.Date DESC, t.Transactions_Id DESC
            LIMIT 1000
        """, conn, params={"months": months, "q": q, "like": like})
    return _df(df)


@router.post("/templates/from-transaction/{tx_id}")
def create_template_from_transaction(tx_id: int):
    """Seed a new recurring template from an existing confirmed transaction."""
    from database.crud import create_template_from_transaction as _seed
    try:
        tid = _seed(tx_id)
        return {"id": tid}
    except ValueError as e:
        raise HTTPException(404, str(e))
    except Exception as e:
        raise HTTPException(500, str(e))


@router.put("/templates/{template_id}")
def update_template(template_id: int, data: dict):
    total_occurrences = data.get("total_occurrences")
    installment_frequency = data.get("installment_frequency")
    if total_occurrences is not None and data.get("auto_confirm", False):
        raise HTTPException(400, "An installment series (Number of installments set) can't also be Auto-confirm")
    if total_occurrences is not None and not installment_frequency:
        raise HTTPException(400, "An installment series (Number of installments set) requires an Installment Frequency")
    is_card_payment = bool(data.get("is_card_payment", False))
    if is_card_payment and total_occurrences is not None:
        raise HTTPException(400, "A credit-card payment can't also be an installment series")
    conn = get_connection()
    try:
        cur = conn.cursor()
        if is_card_payment:
            problem = card_statements.validate_card_payment(cur, data.get("accounts_id_target"))
            if problem:
                raise HTTPException(400, problem)
        is_interest = _check_interest(cur, data)
        cur.execute("""
            UPDATE Recurring_Templates SET
                name=%s, accounts_id=%s, payees_id=%s, description=%s,
                total_amount=%s, periodicity=%s, next_due_date=%s,
                end_date=%s, auto_confirm=%s, active=%s, accounts_id_target=%s,
                total_occurrences=%s, installment_frequency=%s, is_card_payment=%s,
                is_interest=%s, interest_tax_pct=%s, interest_day_count=%s
            WHERE templates_id=%s
        """, (
            data.get("name"), data.get("accounts_id"), data.get("payees_id"),
            data.get("description"), data.get("total_amount"), data.get("periodicity"),
            data.get("next_due_date") or None, data.get("end_date") or None,
            data.get("auto_confirm", False), data.get("active", True),
            data.get("accounts_id_target"), total_occurrences, installment_frequency, is_card_payment, *is_interest, template_id,
        ))
        if "labels_ids" in data:
            cur.execute("UPDATE Recurring_Templates SET labels_ids = %s WHERE templates_id = %s", (labels.clean(cur, data["labels_ids"]), template_id))
        if is_card_payment:
            _set_calculated_amount(cur, template_id)
        splits = data.get("splits")
        if splits is not None:
            cur.execute("DELETE FROM Recurring_Template_Splits WHERE templates_id = %s", (template_id,))
            for sp in splits:
                cur.execute(
                    "INSERT INTO Recurring_Template_Splits (templates_id, categories_id, amount, memo, labels_ids) VALUES (%s, %s, %s, %s, %s)",
                    (template_id, sp.get("categories_id"), sp.get("amount"), sp.get("memo"), labels.clean(cur, sp.get("labels_ids")))
                )
        interest_payments.refresh_template(cur, template_id)
        conn.commit()
        return {"updated": template_id}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/templates/{template_id}")
def delete_template(template_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Recurring_Template_Splits WHERE templates_id = %s", (template_id,))
        cur.execute("DELETE FROM Recurring_Templates WHERE templates_id = %s", (template_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Not found")
        conn.commit()
        return {"deleted": template_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/templates/{template_id}/run")
def run_template(template_id: int):
    """Manually trigger a recurring template to create a transaction."""
    conn = get_connection()
    try:
        cur = conn.cursor()
        # Fetch template
        cur.execute("""
            SELECT rt.*
            FROM Recurring_Templates rt
            WHERE rt.templates_id = %s AND rt.active = TRUE
        """, (template_id,))
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "Template not found or inactive")

        cols = [d[0].lower() for d in cur.description]
        tmpl = dict(zip(cols, row))
        if tmpl.get("is_card_payment"):
            calc = card_statements.template_payment(cur, template_id)
            if calc and "error" in calc:
                raise HTTPException(400, calc["error"])
            if calc:
                tmpl["total_amount"] = -calc["owed"]
        if tmpl.get("is_interest"):
            calc = interest_payments.refresh_template(cur, template_id)
            if calc and "error" in calc:
                raise HTTPException(400, calc["error"])
            tmpl["total_amount"] = calc["net"]

        # Insert draft transaction (no categories_id on Transactions — goes in Splits if needed).
        # accounts_id_target is carried over so that confirming this draft later
        # (via confirm_draft_transaction) correctly creates the transfer mirror leg —
        # previously this column was dropped here entirely, silently turning every
        # "Run Now" on a transfer template into a one-legged, unbalanced transaction.
        target_account = tmpl.get("accounts_id_target")
        cur.execute("""
            INSERT INTO Transactions
                (accounts_id, date, description, total_amount, payees_id, templates_id, is_draft, cleared, accounts_id_target, labels_ids)
            VALUES (%s, CURRENT_DATE, %s, %s, %s, %s, TRUE, FALSE, %s, %s)
            RETURNING transactions_id
        """, (
            tmpl["accounts_id"],
            tmpl.get("description") or tmpl.get("name"),
            tmpl.get("total_amount"),
            tmpl.get("payees_id"),
            template_id,
            target_account,
            tmpl.get("labels_ids"),
        ))
        tx_id = cur.fetchone()[0]
        # Transfers aren't categorised, so skip copying splits for them (matches
        # generate_drafts and create_transfer's convention).
        if not target_account:
            cur.execute("""
                INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids)
                SELECT %s, rts.Categories_Id, rts.Amount, rts.Memo, rts.Labels_Ids
                FROM Recurring_Template_Splits rts WHERE rts.templates_id = %s
            """, (tx_id, template_id))
        # Advance next_due_date to the next occurrence
        cur.execute("""
            UPDATE Recurring_Templates SET next_due_date = CASE periodicity
                WHEN 'Daily'        THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '1 day'
                WHEN 'Weekly'       THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '1 week'
                WHEN 'Bi-Weekly'    THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '2 weeks'
                WHEN 'Monthly'      THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '1 month'
                WHEN 'Bi-Monthly'   THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '2 months'
                WHEN 'Quarterly'    THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '3 months'
                WHEN 'Semi-Annual'  THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '6 months'
                WHEN 'Annual'       THEN COALESCE(next_due_date, CURRENT_DATE) + INTERVAL '1 year'
                ELSE next_due_date END
            WHERE templates_id = %s
            RETURNING next_due_date::text
        """, (template_id,))
        next_due = cur.fetchone()[0]
        if tmpl.get("is_interest"):
            interest_payments.snap_next_due(cur, template_id, tmpl["next_due_date"])
            next_due = str(interest_payments.step(tmpl["next_due_date"], tmpl["periodicity"]))
        conn.commit()
        return {"transaction_id": tx_id, "message": "Draft transaction created", "name": tmpl["name"], "next_due_date": next_due}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/drafts")
def get_drafts():
    """All pending draft transactions (Is_Draft=TRUE) linked to recurring templates."""
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT t.Transactions_Id AS id,
                   t.Date::text AS date,
                   t.Total_Amount AS amount,
                   t.Description AS description,
                   t.Accounts_Id AS accounts_id,
                   t.Payees_Id AS payees_id,
                   a.Accounts_Name AS account,
                   p.Payees_Name AS payee,
                   rt.name AS template_name,
                   rt.periodicity AS template_periodicity,
                   t.templates_id AS template_id,
                   t.Accounts_Id_Target AS accounts_id_target,
                   t.Labels_Ids AS labels_ids,
                   rt.total_occurrences AS template_total_occurrences,
                   rt.installment_frequency AS template_installment_frequency,
                   -- What confirming this draft makes: the draft's own choice, else the template's; NULL = one transaction
                   CASE WHEN COALESCE(t.Draft_Installments, rt.total_occurrences) >= 2
                        THEN COALESCE(t.Draft_Installments, rt.total_occurrences) END AS installments,
                   COALESCE(t.Draft_Installment_Frequency, rt.installment_frequency) AS installment_frequency,
                   (t.Installment_Group_Id IS NOT NULL) AS in_series,
                   -- Installment_Seq is set once this row's series is actually expanded (see
                   -- database/queries.py::_maybe_expand_installment_series); an unconfirmed
                   -- starter draft hasn't been expanded yet, so it's still NULL -- COALESCE to
                   -- 1, since that's exactly what it'll become once confirmed.
                   COALESCE(t.Installment_Seq, 1) AS occurrence_number
            FROM Transactions t
            LEFT JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            LEFT JOIN Recurring_Templates rt ON rt.templates_id = t.templates_id
            WHERE t.Is_Draft = TRUE
            ORDER BY t.Date ASC, t.Transactions_Id ASC
        """, conn)
    rows = _df(df)
    # A draft whose entry looks already in Oikos (imported, or typed by hand): its likely twin, for "Use the existing one"
    try:
        from database.recurring_match import twins
        with get_db() as conn:
            found = twins(conn.cursor(), rows)
        for r in rows:
            r["twin"] = found.get(int(r["id"]))
    except Exception as e:
        logging.getLogger(__name__).warning("recurring twins: %s", e)
    return rows


@router.post("/drafts/{tx_id}/use-existing")
def use_existing_for_draft(tx_id: int, data: dict):
    """The draft's entry is already in Oikos: link that transaction to the template and delete the draft."""
    from database.recurring_match import use_existing
    conn = get_connection()
    try:
        use_existing(conn.cursor(), tx_id, int(data["transaction_id"]))
        conn.commit()
        return {"linked": int(data["transaction_id"]), "deleted": tx_id}
    except (ValueError, KeyError) as e:
        conn.rollback()
        raise HTTPException(400, str(e))
    finally:
        conn.close()


@router.get("/linked")
def get_linked():
    """Entries already in Oikos that a template was linked to instead of making a draft, not yet acknowledged."""
    from database.recurring_match import pending_links
    from api.access import scope_now
    with get_db() as conn:
        return pending_links(conn.cursor(), scope_now())


@router.post("/linked/{match_id}/ok")
def acknowledge_linked(match_id: int):
    from database.recurring_match import acknowledge
    conn = get_connection()
    try:
        acknowledge(conn.cursor(), match_id)
        conn.commit()
        return {"ok": match_id}
    finally:
        conn.close()


@router.post("/linked/{match_id}/reject")
def reject_linked(match_id: int):
    """Not the same transaction: unlink it and make the draft it replaced."""
    from database.recurring_match import reject
    conn = get_connection()
    try:
        draft = reject(conn.cursor(), match_id)
        conn.commit()
        return {"draft": draft}
    except ValueError as e:
        conn.rollback()
        raise HTTPException(404, str(e))
    finally:
        conn.close()


# ── Missing: instalments and repayments that did not arrive, Pending entries whose date has passed (database/instalments.py) ──

@router.get("/missing")
def get_missing():
    from database.instalments import listing
    return listing()


def _choice(fn):
    from database.instalments import NotPossible
    try:
        return fn()
    except NotPossible as e:
        raise HTTPException(400, str(e))
    except PermissionError as e:
        raise HTTPException(403, str(e))


@router.post("/missing/{tx_id}/close")
def close_missing(tx_id: int, data: dict):
    """Finished early, or to be ignored: it raises no alert any more."""
    from database.instalments import close
    _choice(lambda: close(tx_id, str(data.get("kind")), str(data.get("status")), data.get("reason"), data.get("note")))
    return {"ok": tx_id}


@router.post("/missing/{tx_id}/reopen")
def reopen_missing(tx_id: int, data: dict):
    from database.instalments import reopen
    _choice(lambda: reopen(tx_id, str(data.get("kind"))))
    return {"ok": tx_id}


@router.post("/missing/{tx_id}/arrived")
def arrived_missing(tx_id: int):
    """A Pending entry that did go through: mark it cleared."""
    from database.instalments import arrived
    _choice(lambda: arrived(tx_id))
    return {"ok": tx_id}


@router.post("/missing/{tx_id}/add-pending")
def add_missing_pending(tx_id: int, data: dict):
    """Enter what is left of the series as Pending entries, from the given date on."""
    from database.instalments import add_pending
    try:
        first = date.fromisoformat(data["first"]) if data.get("first") else None
    except (TypeError, ValueError):
        raise HTTPException(400, "That is not a date")
    return _choice(lambda: add_pending(tx_id, first))


# ── Owed to me: what others are to pay back (database/owed.py). For admins only: no rule in api/access.py opens it ──

@router.get("/owed")
def get_owed():
    from database.owed import listing
    return listing()


@router.get("/owed/total")
def get_owed_total(account_ids: str | None = None):
    """What is owed in all, for the line beside the net worth; account_ids is an Account Preset."""
    from database.owed import outlook
    out = outlook([int(x) for x in account_ids.split(",") if x.strip()] if account_ids else None)
    return {k: out[k] for k in ("total", "people", "overdue")}


@router.post("/owed")
def add_owed(data: dict):
    from database.owed import save
    return {"ids": _choice(lambda: save(data))}


@router.put("/owed/{owed_id}")
def change_owed(owed_id: int, data: dict):
    from database.owed import save
    return {"ids": _choice(lambda: save(data, owed_id))}


@router.delete("/owed/{owed_id}")
def delete_owed(owed_id: int):
    from database.owed import delete
    _choice(lambda: delete(owed_id))
    return {"ok": owed_id}


@router.post("/owed/{owed_id}/settle")
def settle_owed(owed_id: int, data: dict):
    """Nothing more is to come; how it was settled, when the user says so."""
    from database.owed import settle
    _choice(lambda: settle(owed_id, data.get("reason"), data.get("note")))
    return {"ok": owed_id}


@router.post("/owed/{owed_id}/reopen")
def reopen_owed(owed_id: int):
    from database.owed import reopen
    _choice(lambda: reopen(owed_id))
    return {"ok": owed_id}


@router.get("/owed/{owed_id}/candidates")
def owed_candidates(owed_id: int):
    from database.owed import candidates
    return _choice(lambda: candidates(owed_id))


@router.post("/owed/{owed_id}/repayments/{tx_id}")
def set_owed_repayment(owed_id: int, tx_id: int, data: dict):
    """This transaction counts as a repayment of it, or does not."""
    from database.owed import set_repayment
    _choice(lambda: set_repayment(owed_id, tx_id, bool(data.get("counts"))))
    return {"ok": owed_id}


@router.post("/generate-drafts")
def generate_drafts():
    """Generate draft transactions for all templates due today or earlier."""
    conn = get_connection()
    try:
        cur = conn.cursor()
        from api.access import scope_sql, in_scope_sql      # a restricted user generates the drafts of their own templates only
        cur.execute(f"""
            SELECT templates_id, accounts_id, payees_id, description, name,
                   total_amount, periodicity, next_due_date, auto_confirm, accounts_id_target, is_card_payment, labels_ids, is_interest
            FROM Recurring_Templates
            WHERE active = TRUE
              AND (next_due_date IS NULL OR next_due_date <= CURRENT_DATE)
              AND (end_date IS NULL OR end_date >= CURRENT_DATE)
              {scope_sql('accounts_id')} AND (accounts_id_target IS NULL OR {in_scope_sql('accounts_id_target')})
        """)
        templates = cur.fetchall()
        cols = [d[0] for d in cur.description]
        generated = linked = 0
        for row in templates:
            tmpl = dict(zip(cols, row))
            tid = tmpl["templates_id"]
            is_auto = bool(tmpl.get("auto_confirm"))
            target_account = tmpl.get("accounts_id_target")
            if tmpl.get("is_interest"):
                # Worked out now, from the balances up to today, before it is looked for among what was imported
                calc = interest_payments.refresh_template(cur, tid)
                if calc and "error" not in calc:
                    tmpl["total_amount"] = calc["net"]
                    if calc["net"] < 0.005:
                        _advance_template(cur, tid)                  # nothing earned: on to the next payment
                        continue
            # Already in Oikos (imported, or typed before it came due): linked to the template, no draft copy
            from database.recurring_match import link_existing
            if not tmpl.get("is_card_payment") and link_existing(cur, tid, tmpl["next_due_date"] or date.today()):
                _advance_template(cur, tid)
                linked += 1
                continue
            if tmpl.get("is_card_payment"):
                # A card payment is whatever the statement says is owed right now.
                calc = card_statements.template_payment(cur, tid)
                if calc and "error" not in calc:
                    tmpl["total_amount"] = -calc["owed"]
                    cur.execute("UPDATE Recurring_Templates SET total_amount = %s WHERE templates_id = %s", (-calc["owed"], tid))
                    if calc["owed"] < 0.005:
                        # Nothing owed: no zero-value transfer; the next cycle is advanced below as usual.
                        tmpl["total_amount"] = 0
                        _advance_template(cur, tid)
                        continue

            if target_account:
                # Transfer template: create the paired two-row transfer (source
                # outflow + target inflow, linked by a shared Transfers_Id) the
                # same way api.routers.register.create_transfer does — a plain
                # single row with just an Accounts_Id_Target column (the old
                # behaviour here) has no mirror leg at all, so the target
                # account's balance never sees the incoming transfer.
                cur.execute("SELECT nextval('transfers_id_seq')")
                shared_tid = cur.fetchone()[0]
                amount = float(tmpl.get("total_amount") or 0)

                cur.execute("""
                    INSERT INTO Transactions
                        (Accounts_Id, Date, Payees_Id, Description, Total_Amount,
                         Cleared, Is_Draft, templates_id, Accounts_Id_Target, Transfers_Id)
                    VALUES (%s, CURRENT_DATE, %s, %s, %s, FALSE, %s, %s, %s, %s)
                    RETURNING Transactions_Id
                """, (
                    tmpl["accounts_id"], tmpl.get("payees_id"),
                    tmpl.get("description") or tmpl.get("name"), -abs(amount),
                    not is_auto, tid, target_account, shared_tid,
                ))
                tx_id = cur.fetchone()[0]
                if tmpl.get("labels_ids"):          # on the sending side only, as for a transfer typed in the Cash Register
                    cur.execute("UPDATE Transactions SET Labels_Ids = %s WHERE Transactions_Id = %s", (tmpl["labels_ids"], tx_id))

                cur.execute("""
                    INSERT INTO Transactions
                        (Accounts_Id, Date, Payees_Id, Description, Total_Amount,
                         Cleared, Is_Draft, templates_id, Accounts_Id_Target, Transfers_Id)
                    VALUES (%s, CURRENT_DATE, %s, %s, %s, FALSE, %s, %s, %s, %s)
                    RETURNING Transactions_Id
                """, (
                    target_account, tmpl.get("payees_id"),
                    tmpl.get("description") or tmpl.get("name"), abs(amount),
                    not is_auto, tid, tmpl["accounts_id"], shared_tid,
                ))
                # Transfers aren't categorised (matches create_transfer, and
                # Splits are excluded from category reports for transfer rows
                # anyway), so no Splits are copied for either leg.
                if is_auto:
                    # Both legs carry Accounts_Id_Target, so the balance-maintaining
                    # trigger (written for an older single-row transfer model)
                    # double-applies the amount to each account when inserted
                    # already-confirmed — same fix as create_transfer.
                    _refresh_balance(cur, tmpl["accounts_id"], target_account)
            else:
                # Insert draft (or confirmed if auto_confirm)
                cur.execute("""
                    INSERT INTO Transactions
                        (Accounts_Id, Date, Payees_Id, Description, Total_Amount,
                         Cleared, Is_Draft, templates_id, Accounts_Id_Target, Labels_Ids)
                    VALUES (%s, CURRENT_DATE, %s, %s, %s, FALSE, %s, %s, %s, %s)
                    RETURNING Transactions_Id
                """, (
                    tmpl["accounts_id"],
                    tmpl.get("payees_id"),
                    tmpl.get("description") or tmpl.get("name"),
                    tmpl.get("total_amount"),
                    not is_auto,
                    tid,
                    None,
                    tmpl.get("labels_ids"),
                ))
                tx_id = cur.fetchone()[0]
                # Copy splits from template
                cur.execute("""
                    INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids)
                    SELECT %s, rts.Categories_Id, rts.Amount, rts.Memo, rts.Labels_Ids
                    FROM Recurring_Template_Splits rts WHERE rts.templates_id = %s
                """, (tx_id, tid))
            _advance_template(cur, tid)
            generated += 1
        conn.commit()
        return {"generated": generated, "linked": linked}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


_INSTALLMENT_FREQUENCIES = ("Daily", "Weekly", "Bi-Weekly", "Monthly", "Bi-Monthly", "Quarterly", "Semi-Annual", "Annual")


@router.put("/drafts/{tx_id}")
def update_draft(tx_id: int, data: dict):
    """Update editable fields of a pending draft, including splits. `installments` (with `installment_frequency`), when
    given, decides what confirming this draft makes, whatever its template says: 1 = a single transaction, 2+ = a series
    of that many, null = as the template."""
    installments = data.get("installments")
    if installments is not None:
        if isinstance(installments, bool) or not isinstance(installments, int) or not 1 <= installments <= 600:
            raise HTTPException(400, "Number of installments must be a whole number from 2 to 600")
        if installments >= 2 and data.get("installment_frequency") not in _INSTALLMENT_FREQUENCIES:
            raise HTTPException(400, "Choose how often the installments are paid")
        if installments >= 2 and data.get("accounts_id_target"):
            raise HTTPException(400, "A transfer can't be turned into installments")
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            UPDATE Transactions
            SET date=%s, description=%s, total_amount=%s, payees_id=%s, accounts_id=%s, accounts_id_target=%s
            WHERE Transactions_Id=%s AND Is_Draft=TRUE
        """, (
            data.get("date") or None,
            data.get("description") or None,
            data.get("amount") if data.get("amount") is not None else None,
            data.get("payees_id") or None,
            data.get("accounts_id") or None,
            data.get("accounts_id_target") or None,
            tx_id,
        ))
        if cur.rowcount == 0:
            raise HTTPException(404, "Draft not found")
        if "labels_ids" in data:
            cur.execute("UPDATE Transactions SET Labels_Ids = %s WHERE Transactions_Id = %s", (labels.clean(cur, data["labels_ids"]), tx_id))
        if "installments" in data:
            cur.execute("""UPDATE Transactions SET Draft_Installments = %s, Draft_Installment_Frequency = %s
                           WHERE Transactions_Id = %s AND Installment_Group_Id IS NULL""",
                        (installments, data.get("installment_frequency") if installments and installments >= 2 else None, tx_id))
        splits = data.get("splits")
        if splits is not None:
            tags = labels.for_new_splits(cur, tx_id, splits)
            cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
            for sp, tag in zip(splits, tags):
                cur.execute(
                    "INSERT INTO Splits (Transactions_Id, Categories_Id, Amount, Memo, Labels_Ids) VALUES (%s, %s, %s, %s, %s)",
                    (tx_id, sp.get("categories_id") or None, sp.get("amount"), sp.get("memo") or None, tag),
                )
        conn.commit()
        return {"updated": tx_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/drafts/{tx_id}/confirm")
def confirm_draft(tx_id: int):
    """Confirm a single draft transaction. For transfers, creates the mirror leg."""
    from database.queries import confirm_draft_transaction
    try:
        if not confirm_draft_transaction(tx_id):
            raise HTTPException(404, "Draft not found")
        return {"confirmed": tx_id}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.delete("/drafts/{tx_id}")
def delete_draft(tx_id: int):
    """Delete a pending draft transaction."""
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (tx_id,))
        cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s AND Is_Draft = TRUE", (tx_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Draft not found")
        conn.commit()
        return {"deleted": tx_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Subscription finder ───────────────────────────────────────────────────────
# Looks through two years of spending for payees charged on a steady rhythm (weekly … yearly) from the
# same account, so subscriptions and regular bills show up without a template having to exist first.

_SUB_PERIODS = [  # (periodicity as Recurring_Templates names it, nominal days, accepted gap range)
    ("Weekly", 7, (5, 9)),
    ("Bi-Weekly", 14, (12, 17)),
    ("Monthly", 30.44, (25, 36)),
    ("Bi-Monthly", 60.87, (54, 68)),
    ("Quarterly", 91.31, (80, 102)),
    ("Semi-Annual", 182.62, (165, 200)),
    ("Annual", 365.25, (335, 395)),
]
_SUB_DISMISSED_KEY = "subscriptions_dismissed"


def _sub_dismissed() -> set:
    import json
    from database.queries import get_app_setting
    try:
        return set(json.loads(get_app_setting(_SUB_DISMISSED_KEY) or "[]"))
    except Exception:
        return set()


_SUB_KIND_KEY = "subscriptions_kind"   # {key: "subscription" | "bill"} set by hand on the Subscriptions tab


def _sub_kinds() -> dict:
    import json
    from database.queries import get_app_setting
    try:
        return dict(json.loads(get_app_setting(_SUB_KIND_KEY) or "{}"))
    except Exception:
        return {}


_INSTALMENT_RE = re.compile(r"(?<![\d/])(\d{1,2})\s*/\s*(\d{1,2})\s*\)?\s*$")


def _instalment(desc):
    """(part, parts) from a description ending in an instalment counter such as "(3/8)" or "- 07/10", else None."""
    m = _INSTALMENT_RE.search((desc or "").strip())
    if not m:
        return None
    k, n = int(m.group(1)), int(m.group(2))
    return (k, n) if 1 <= k <= n and n >= 2 else None


def _sub_period(gaps: list):
    """The period most gaps fall in, if at least 75% of them (and all but one when there are few) do."""
    best = None
    for name, days, (lo, hi) in _SUB_PERIODS:
        hits = sum(1 for g in gaps if lo <= g <= hi)
        if hits and hits >= max(1, len(gaps) - 1) and hits / len(gaps) >= 0.75 and (best is None or hits > best[2]):
            best = (name, days, hits)
    return best


def find_subscriptions(months: int = 25) -> list:
    """Recurring outgoing payments found in the history, newest pattern per payee and account."""
    import datetime as _dt
    import statistics
    from api.access import scope_sql
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute(f"""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
                        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC),
            cat AS (SELECT DISTINCT ON (s.Transactions_Id) s.Transactions_Id,
                           CASE WHEN pc.Categories_Name IS NULL THEN c.Categories_Name
                                ELSE pc.Categories_Name || ':' || c.Categories_Name END AS category
                    FROM Splits s JOIN Categories c ON c.Categories_Id = s.Categories_Id
                    LEFT JOIN Categories pc ON pc.Categories_Id = c.Categories_Id_Parent
                    ORDER BY s.Transactions_Id, ABS(s.Amount) DESC)
            SELECT t.Transactions_Id, t.Date, t.Accounts_Id, a.Accounts_Name, t.Payees_Id, p.Payees_Name,
                   t.Description, t.Total_Amount::float, cu.Currencies_ShortName, COALESCE(fx.FX_Rate, 1)::float,
                   cat.category
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            LEFT JOIN cat ON cat.Transactions_Id = t.Transactions_Id
            WHERE t.Is_Draft = FALSE AND t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL
              AND t.Total_Amount < 0 AND t.Installment_Group_Id IS NULL   -- card instalments end by themselves
              AND a.Accounts_Type IN ('Cash', 'Checking', 'Savings', 'Credit Card', 'Other')
              AND t.Date >= CURRENT_DATE - (%s * INTERVAL '1 month') AND t.Date <= CURRENT_DATE
              AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
              {scope_sql('t.Accounts_Id')}
            ORDER BY t.Date
        """, (months,))
        rows = cur.fetchall()
        # next_part: the next not-yet-due instalment a template already created (a yearly premium paid monthly)
        cur.execute("""SELECT rt.Templates_Id, rt.Accounts_Id, rt.Payees_Id, rt.Name, rt.Periodicity, rt.Next_Due_Date,
                              rt.Total_Amount, rt.Total_Occurrences, rt.Installment_Frequency,
                              (SELECT MIN(t.Date) FROM Transactions t WHERE t.Templates_Id = rt.Templates_Id
                                 AND t.Date > CURRENT_DATE AND NOT t.Is_Draft)
                       FROM Recurring_Templates rt WHERE rt.Active = TRUE AND rt.Payees_Id IS NOT NULL""")
        templates = {(r[1], r[2]): {"id": r[0], "name": r[3], "periodicity": r[4], "next_date": str(r[5]),
                                    "amount": round(-float(r[6]), 2) if r[6] is not None else None, "amount_raw": -float(r[6]) if r[6] is not None else None,
                                    "parts": r[7], "part_frequency": r[8], "next_part": str(r[9]) if r[9] else None}
                     for r in cur.fetchall()}
        cur.close()

    groups: dict = {}
    for tx_id, d, acc_id, acc, payee_id, payee, desc, amt, ccy, fx, category in rows:
        label = payee or (desc or "").strip()
        if not label:
            continue
        key = f"{acc_id}:{payee_id}" if payee_id else f"{acc_id}:d:{label.lower()[:40]}"
        g = groups.setdefault(key, {"key": key, "accounts_id": acc_id, "account": acc, "payees_id": payee_id,
                                    "name": label, "currency": ccy, "fx": fx, "tx": []})
        g["tx"].append((tx_id, d, -amt, category, desc))

    today = _dt.date.today()
    dismissed = _sub_dismissed()
    kinds = _sub_kinds()
    out = []
    for g in groups.values():
        tx = g["tx"]
        # Several charges on one day (a refund and re-charge, two items) count once, at their total.
        by_day: dict = {}
        for tx_id, d, amt, category, desc in tx:
            e = by_day.setdefault(d, [tx_id, d, 0.0, category, desc])
            e[2] += amt
        tx = sorted(by_day.values(), key=lambda e: e[1])
        if len(tx) < 2:
            continue
        gaps = [(tx[i][1] - tx[i - 1][1]).days for i in range(1, len(tx))]
        period = _sub_period(gaps[-12:])
        if not period:
            continue
        pname, pdays, _ = period
        # Weekly/bi-weekly payees need 4 charges, monthly 3, longer periods 2 (two yearly renewals).
        if len(tx) < (4 if pdays < 20 else 3 if pdays < 100 else 2):
            continue
        # Only the run of charges at that rhythm counts: trim older charges from before a gap that breaks it.
        lo, hi = next(r for n, _, r in _SUB_PERIODS if n == pname)
        start = len(tx) - 1
        while start > 0 and lo <= (tx[start][1] - tx[start - 1][1]).days <= hi * 1.6:
            start -= 1
        run = tx[start:]
        if len(run) < (4 if pdays < 20 else 3 if pdays < 100 else 2):
            continue
        amounts = [e[2] for e in run]
        median = statistics.median(amounts)
        if median <= 0:
            continue
        # Two charges a year or half-year apart are only a pattern when they are (nearly) the same amount.
        if len(run) == 2 and abs(amounts[1] - amounts[0]) > max(0.01, amounts[0] * 0.05):
            continue
        # A subscription keeps one price for many charges and changes it now and then (a price rise, another plan);
        # a bill's amount moves most of the time. Charges within 5% of the one before count as the same price,
        # which also absorbs the exchange-rate wobble of a subscription billed in another currency.
        changes = sum(1 for i in range(1, len(amounts)) if abs(amounts[i] - amounts[i - 1]) > max(0.01, amounts[i - 1] * 0.05))
        fixed = changes <= max(1, len(amounts) // 4)
        last_id, last_date, last_amt = run[-1][0], run[-1][1], run[-1][2]
        # An instalment plan (a purchase or a tax paid in parts) ends its description with a counter that rises
        # charge by charge — "(3/8)", "- 07/10" — and stops at its last part: a regular bill with an end, not a subscription.
        counters = [_instalment(e[4]) for e in run[-3:]]
        plan = None
        if counters[-1] and all(c for c in counters) and all(counters[i][0] > counters[i - 1][0] for i in range(1, len(counters))):
            k, n = counters[-1]
            plan = {"paid": k, "of": n, "left": n - k,
                    "ends": str(last_date + _dt.timedelta(days=round(pdays * (n - k))))}
        next_date = last_date + _dt.timedelta(days=round(pdays))
        overdue_days = (today - next_date).days
        active = overdue_days <= max(10, min(pdays * 0.5, 45)) and not (plan and plan["left"] <= 0)   # a plan fully paid has ended
        prev_amt = run[-2][2]
        price_change = None
        if fixed and abs(last_amt - prev_amt) > max(0.01, prev_amt * 0.03):
            price_change = {"from": round(prev_amt, 2), "to": round(last_amt, 2), "date": str(last_date)}
        cats = [e[3] for e in run if e[3]]
        tpl = templates.get((g["accounts_id"], g["payees_id"])) if g["payees_id"] else None
        # A template on another rhythm than the charges so far (monthly → yearly plan) says what comes next: its
        # rhythm, amount and next date are used, and the price change is told per year, old rhythm against new.
        tdays = next((d for n, d, _ in _SUB_PERIODS if tpl and n == tpl["periodicity"]), None)
        # Only when the latest charge is where the switch happened — it matches the template's amount and differs from
        # the charge before; a template whose amount the charges keep repeating at their own rhythm is the one off.
        from_template = bool(tdays and tpl["amount"] and tpl["amount"] > 0 and tpl["periodicity"] != pname
                             and abs(last_amt - tpl["amount"]) <= tpl["amount"] * 0.01
                             and abs(prev_amt - tpl["amount"]) > tpl["amount"] * 0.05)
        # A template that pays each period's amount in parts — a yearly premium in 12 monthly instalments, which are
        # card instalments and so not among the charges above — is a cost per period of all its parts together.
        pdays_part = next((d for n, d, _ in _SUB_PERIODS if tpl and n == tpl.get("part_frequency")), None)
        paid_in = None
        if tdays and pdays_part and pdays_part < tdays and (tpl["parts"] or 0) > 1 and tpl["amount"] and tpl["amount"] > 0:
            paid_in = {"parts": tpl["parts"], "frequency": tpl["part_frequency"], "amount": tpl["amount"]}
            per_period = round(tpl["amount_raw"] * tpl["parts"], 2)
            old_year, new_year = last_amt * 365.25 / pdays, per_period * 365.25 / tdays
            price_change = ({"from": round(old_year, 2), "to": round(new_year, 2), "date": str(last_date), "per": "year"}
                            if abs(new_year - old_year) > max(0.01, old_year * 0.03) else None)
            pname, pdays, last_amt = tpl["periodicity"], tdays, per_period
            next_date = _dt.date.fromisoformat(tpl["next_part"] or tpl["next_date"]) if (tpl["next_part"] or tpl["next_date"] not in (None, "None")) else next_date
            active = (today - next_date).days <= max(10, min(pdays_part * 0.5, 45))
            from_template = True
        elif from_template:
            old_year, new_year = prev_amt * 365.25 / pdays, tpl["amount"] * 365.25 / tdays
            price_change = ({"from": round(old_year, 2), "to": round(new_year, 2), "date": str(last_date), "per": "year"}
                            if abs(new_year - old_year) > max(0.01, old_year * 0.03) else None)
            pname, pdays, last_amt = tpl["periodicity"], tdays, tpl["amount"]
            next_date = _dt.date.fromisoformat(tpl["next_date"]) if tpl["next_date"] not in (None, "None") else next_date
            active = (today - next_date).days <= max(10, min(pdays * 0.5, 45))
        monthly = last_amt * 30.44 / pdays
        out.append({
            "key": g["key"], "name": g["name"], "account": g["account"], "accounts_id": g["accounts_id"],
            "payees_id": g["payees_id"], "category": max(set(cats), key=cats.count) if cats else None,
            "periodicity": pname, "currency": g["currency"],
            "amount": round(last_amt, 2), "amount_varies": not fixed,
            "monthly": round(monthly, 2), "yearly": round(last_amt * 365.25 / pdays, 2),
            "monthly_eur": round(monthly * g["fx"], 2), "yearly_eur": round(last_amt * 365.25 / pdays * g["fx"], 2),
            "charges": len(run), "first_date": str(run[0][1]), "last_date": str(last_date),
            "last_transaction_id": last_id, "next_date": str(next_date),
            "days_to_next": (next_date - today).days, "active": active,
            "kind": kinds.get(g["key"]) or ("subscription" if fixed and not plan else "bill"), "kind_set": g["key"] in kinds,
            "instalments": plan,
            "price_change": price_change, "template": tpl, "from_template": from_template, "paid_in": paid_in, "dismissed": g["key"] in dismissed,
        })
    out.sort(key=lambda r: (not r["active"], -r["yearly_eur"]))
    return out


@router.get("/subscriptions")
def get_subscriptions(months: int = 25):
    return find_subscriptions(max(6, min(months, 60)))


@router.post("/subscriptions/dismiss")
def dismiss_subscription(data: dict):
    """Hide (dismissed=true) or show again a found subscription, by its key."""
    import json
    from database.queries import save_app_setting
    key = str(data.get("key") or "")
    if not key:
        raise HTTPException(400, "key is required")
    keys = _sub_dismissed()
    (keys.add if data.get("dismissed", True) else keys.discard)(key)
    save_app_setting(_SUB_DISMISSED_KEY, json.dumps(sorted(keys)))
    return {"ok": True}


@router.post("/subscriptions/kind")
def set_subscription_kind(data: dict):
    """Call a found payment a subscription or a regular bill by hand (kind = subscription | bill), or kind = null to let Oikos decide again."""
    import json
    from database.queries import save_app_setting
    key, kind = str(data.get("key") or ""), data.get("kind")
    if not key or kind not in ("subscription", "bill", None):
        raise HTTPException(400, "key and kind (subscription, bill or null) are required")
    kinds = _sub_kinds()
    if kind is None:
        kinds.pop(key, None)
    else:
        kinds[key] = kind
    save_app_setting(_SUB_KIND_KEY, json.dumps(kinds, sort_keys=True))
    return {"ok": True}


@router.post("/subscriptions/template")
def subscription_template(data: dict):
    """Create a recurring template from a found subscription: its latest charge, its rhythm and its next date."""
    from database.crud import create_template_from_transaction as _seed
    try:
        tx_id = int(data["transaction_id"])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "transaction_id is required")
    periodicity = data.get("periodicity") or "Monthly"
    if periodicity not in {p[0] for p in _SUB_PERIODS}:
        raise HTTPException(400, "unknown periodicity")
    try:
        tid = _seed(tx_id, periodicity=periodicity, next_due_date=data.get("next_date"), name=data.get("name"))
    except ValueError as e:
        raise HTTPException(404, str(e))
    return {"id": tid}
