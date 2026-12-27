"""The checks behind the fixers in Tools → Database, run in the background (the scheduled task `data_checks`), with a Dashboard
alert that opens the fixer when one finds something.

They only look: nothing is fixed without the user. A check that found something is looked at again each time the alerts are read
(a moment for all of them), so its alert clears as soon as the rows are fixed or ignored; a problem not there before is found by
the next run of the task.

An investment transaction the user chose to ignore in Investment Data Quality (Data_Check_Ignored) is never raised again. A
dismissed alert stays away until a row not seen before turns up: its key carries a number (Alert_State.batch) that goes up only then.
"""
from __future__ import annotations

import json
import logging

from database.connection import get_connection, get_db

log = logging.getLogger(__name__)

QUALITY = "investment-quality"
# an empty price or quantity is normal for old grants, transfers and the like: Investment Data Quality hides both unless asked, and they raise no alert
NORMAL = ("Price is 0 / NULL", "Quantity is 0 / NULL")


def _quality() -> list[str]:
    from api.routers.tools_router import investment_consistency
    return [str(r["investments_id"]) for r in investment_consistency()
            if not r["ignored"] and any(x not in NORMAL for x in (r["anomalies"] or "").split("; ") if x)]


def _rows(endpoint: str, key: str):
    def ids() -> list[str]:
        from api.routers import tools_router
        return sorted({str(r[key]) for r in getattr(tools_router, endpoint)()})
    return ids


def _orphans() -> list[str]:
    from api.routers.tools_router import referential_integrity
    return [r["constraint"] for r in referential_integrity() if isinstance(r["orphaned_rows"], int) and r["orphaned_rows"] > 0]


# id (also the tool in the link, frontend/src/pages/Tools.tsx) -> name of the tool, what one row and several rows are, and the check.
# Transfers whose other side exists but is not linked are among the first check's rows, and on the same page.
CHECKS: dict[str, tuple] = {
    "transfer-mirrors": ("Fix Missing Transfer Mirrors", "transfer has no other side", "transfers have no other side", _rows("missing_transfer_mirrors", "transactions_id")),
    "transfer-signs": ("Fix Transfer Sign Mismatches", "transfer has the same sign on both sides", "transfers have the same sign on both sides", _rows("transfer_sign_mismatches", "tx1_id")),
    "split-amounts": ("Fix Split Amount Mismatches", "transaction has splits that do not add up", "transactions have splits that do not add up", _rows("split_amount_mismatches", "transactions_id")),
    "cash-links": ("Fix Missing Investment Cash Links", "investment transaction is not linked to its cash transaction", "investment transactions are not linked to their cash transaction", _rows("missing_investment_cash_links", "investments_id")),
    "duplicate-cash-links": ("Fix Duplicate Investment Cash Links", "investment transaction shares its cash transaction with another", "investment transactions share their cash transaction with another", _rows("duplicate_investment_cash_links", "investments_id")),
    "investment-account": ("Fix Missing Investment Account on Cash Tx", "cash transaction does not name its investment account", "cash transactions do not name their investment account", _rows("missing_inv_account_target", "transactions_id")),
    "stock-splits": ("Splits/Reverse Splits Missing Transactions", "stock split was never applied to your holdings", "stock splits were never applied to your holdings", _rows("missing_split_transactions", "corporate_actions_id")),
    QUALITY: ("Investment Data Quality", "investment transaction has amounts that do not fit together", "investment transactions have amounts that do not fit together", _quality),
    "integrity": ("DB Maintenance", "link between tables points to rows that no longer exist", "links between tables point to rows that no longer exist", _orphans),
}
# has an alert of its own for each transaction, with the amounts (database/queries.py, _get_split_mismatch_alerts)
OWN_ALERT = {"split-amounts"}


def _ensure_tables(cur) -> None:
    cur.execute("SELECT to_regclass('data_checks'), to_regclass('data_check_ignored')")
    if None not in cur.fetchone():
        return
    cur.execute("""CREATE TABLE IF NOT EXISTS Data_Checks (
                       Check_Id    TEXT PRIMARY KEY,
                       Checked_At  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                       Found       INTEGER NOT NULL DEFAULT 0,
                       Alert_State JSONB)""")
    cur.execute("""CREATE TABLE IF NOT EXISTS Data_Check_Ignored (
                       Check_Id   TEXT NOT NULL,
                       Row_Id     TEXT NOT NULL,
                       Ignored_At TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                       PRIMARY KEY (Check_Id, Row_Id))""")


def ignored(check: str) -> set[str]:
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT to_regclass('data_check_ignored')")
        if cur.fetchone()[0] is None:
            return set()
        cur.execute("SELECT Row_Id FROM Data_Check_Ignored WHERE Check_Id = %s", (check,))
        return {r[0] for r in cur.fetchall()}


def set_ignored(check: str, rows: list[str], on: bool) -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_tables(cur)
            if on:
                cur.executemany("INSERT INTO Data_Check_Ignored (Check_Id, Row_Id) VALUES (%s, %s) ON CONFLICT DO NOTHING", [(check, r) for r in rows])
            else:
                cur.execute("DELETE FROM Data_Check_Ignored WHERE Check_Id = %s AND Row_Id = ANY(%s)", (check, rows))
        conn.commit()
    finally:
        conn.close()


def _save(found: dict[str, int], states: dict[str, dict] | None = None) -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            _ensure_tables(cur)
            for check, n in found.items():
                cur.execute("""INSERT INTO Data_Checks (Check_Id, Found) VALUES (%s, %s)
                               ON CONFLICT (Check_Id) DO UPDATE SET Found = EXCLUDED.Found, Checked_At = NOW()""", (check, n))
            for check, state in (states or {}).items():
                cur.execute("UPDATE Data_Checks SET Alert_State = %s WHERE Check_Id = %s", (json.dumps(state), check))
        conn.commit()
    finally:
        conn.close()


def run() -> str:
    """Run every check and keep how many rows each found. Returns the task's result; raises when a check could not be run."""
    found, failed = {}, []
    for check, (tool, _one, _many, rows) in CHECKS.items():
        try:
            found[check] = len(rows())
        except Exception as e:
            log.warning("Data check '%s' could not be run: %s", tool, e, exc_info=True)
            failed.append(f"{tool}: {e}")
            continue
        log.info("Data check '%s': %s", tool, f"{found[check]} found" if found[check] else "nothing found")
    _save(found)
    if failed:
        raise RuntimeError(f"{len(failed)} of {len(CHECKS)} checks could not be run: " + "; ".join(failed))
    hits = [f"{CHECKS[c][0]}: {n}" for c, n in found.items() if n]
    return f"{len(CHECKS)} checks. " + ("; ".join(hits) if hits else "Nothing found.")


def get_alerts() -> list[dict]:
    """One alert for each check that finds something. For the admin only, who has the Tools page; none while the task is switched off."""
    from api.access import scope_now
    from data.import_checks import next_state
    if scope_now() is not None:
        return []
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT to_regclass('data_checks'), to_regclass('scheduler_jobs')")
        checks, jobs = cur.fetchone()
        if checks is None:
            return []
        if jobs is not None:
            cur.execute("SELECT enabled FROM Scheduler_Jobs WHERE job_id = 'data_checks'")
            if (cur.fetchone() or [True])[0] is False:
                return []
        cur.execute("SELECT Check_Id, Alert_State FROM Data_Checks WHERE Found > 0")
        pending = [(c, s) for c, s in cur.fetchall() if c in CHECKS and c not in OWN_ALERT]
    out, found, states = [], {}, {}
    for check, old in pending:
        tool, one, many, rows = CHECKS[check]
        try:
            ids = rows()
        except Exception as e:         # one that cannot be run must not hide the others; the task's own result says so
            log.warning("Data check '%s' could not be run: %s", tool, e)
            continue
        if not ids:
            found[check] = 0
            continue
        state = next_state(old, set(ids))
        if state is not old:
            states[check] = state
        out.append({"level": "warning", "type": "data_check", "key": f"data_check:{check}:{state['batch']}",
                    "message": f"🧰 **{tool}** — {len(ids)} {one if len(ids) == 1 else many}.", "link": f"/tools?tool={check}"})
    if found or states:
        _save(found, states)
    return out
