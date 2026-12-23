"""Recover rows from a backup (Tools → Database → Backup & Restore → Recover rows): put back single transactions as they were in a backup, leaving everything
else as it is now. For mistakes older than the change history, or made before it existed.

`start_load` reads the transactions, splits and investments of a .dump into a schema of their own (`oikos_recover`), next to the live tables and never in them;
`compare` lists what was deleted or changed since; `restore` writes the chosen rows back with everything that belongs to them — a transfer's other side, a
trade's cash leg, the splits — after a dry run whose effect on the balances the user has confirmed (the token). The write goes through database/change_log.py,
so it is in the change history and can be undone. The schema is dropped when the user is done, on the next load, and before the daily backup.
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
import threading
from collections import defaultdict
from datetime import datetime

from database import change_log as CL
from database.connection import get_connection

log = logging.getLogger(__name__)

SCHEMA = "oikos_recover"
TABLES = ("transactions", "splits", "investments")
MAX_ROWS = 500                       # listed at once
MAX_RESTORE = 2000
_IGNORED = {"templates_id", "installment_group_id", "installment_seq", "draft_installments", "draft_installment_frequency", "reconciliation_session_id"}      # bookkeeping links, not worth listing a row for


def backup_path(filename: str) -> str:
    if not re.fullmatch(r"[\w.\- ]+\.dump", filename or ""):
        raise ValueError("Invalid filename")
    from database.backup import DatabaseBackup
    path = os.path.join(DatabaseBackup().backup_dir, filename)
    if not os.path.isfile(path):
        raise LookupError("Backup not found")
    return path


# ── loading ──────────────────────────────────────────────────────────────────────────────────────

class _CopyRows:
    """The data lines of one COPY block of pg_restore's output, as a file psycopg2 can read, without the columns at `drop`."""
    def __init__(self, lines, drop: list[int]):
        self.lines, self.drop, self.buf, self.done, self.n = lines, sorted(drop, reverse=True), b"", False, 0

    def read(self, size=-1):
        parts, have = [self.buf], len(self.buf)
        while not self.done and (size < 0 or have < size):
            line = next(self.lines, None)
            if line is None or line == b"\\.\n":
                self.done = True
                break
            if self.drop:
                f = line[:-1].split(b"\t")
                for i in self.drop:
                    del f[i]
                line = b"\t".join(f) + b"\n"
            parts.append(line)
            have += len(line)
            self.n += 1
        data = b"".join(parts)
        if size < 0:
            self.buf = b""
            return data
        self.buf = data[size:]
        return data[:size]

    def skip(self):
        while not self.done:
            line = next(self.lines, None)
            self.done = line is None or line == b"\\.\n"


def _set_status(**kw) -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(f"UPDATE {SCHEMA}.status SET " + ", ".join(f"{k} = %s" for k in kw), list(kw.values()))
        conn.commit()
    finally:
        conn.close()


def _load(path: str, token: str) -> None:
    err = tempfile_err = None
    try:
        import tempfile
        tempfile_err = tempfile.TemporaryFile()
        from database.backup import DatabaseBackup
        cmd = [DatabaseBackup().pg_restore_path, "-a", "-n", "public"] + [a for t in TABLES for a in ("-t", t)] + ["-f", "-", path]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=tempfile_err, bufsize=1 << 20)
        conn = get_connection()
        counts = {}
        try:
            with conn.cursor() as cur:
                cur.execute(f"SELECT token FROM {SCHEMA}.status")
                if (cur.fetchone() or [None])[0] != token:
                    return
                lines = iter(proc.stdout)
                for line in lines:
                    m = re.match(rb"COPY public\.(\w+) \((.*)\) FROM stdin;", line)
                    if not m:
                        continue
                    table = m.group(1).decode()
                    cols = [c.strip().strip('"') for c in m.group(2).decode().split(",")]
                    if table not in TABLES:
                        _CopyRows(lines, []).skip()
                        continue
                    live = set(CL.columns(cur, table))
                    keep = [c for c in cols if c in live]              # a column that no longer exists, and the embedding, stay behind
                    src = _CopyRows(lines, [i for i, c in enumerate(cols) if c not in live])
                    cur.copy_expert(f"COPY {SCHEMA}.{table} ({', '.join(keep)}) FROM STDIN", src)
                    counts[table] = src.n
                    cur.execute(f"UPDATE {SCHEMA}.status SET missing = missing || %s", ([f"{table}.{c}" for c in live - set(cols)],))
                if proc.wait() != 0 or "transactions" not in counts:
                    tempfile_err.seek(0)
                    err = tempfile_err.read().decode(errors="replace")[-400:] or "The backup holds no transactions."
                    raise RuntimeError(err)
                cur.execute(f"CREATE UNIQUE INDEX ON {SCHEMA}.transactions (transactions_id)")
                cur.execute(f"CREATE INDEX ON {SCHEMA}.transactions (transfers_id)")
                cur.execute(f"CREATE INDEX ON {SCHEMA}.splits (transactions_id)")
                cur.execute(f"CREATE UNIQUE INDEX ON {SCHEMA}.investments (investments_id)")
                cur.execute(f"CREATE INDEX ON {SCHEMA}.investments (transactions_id)")
                for t in TABLES:
                    cur.execute(f"ANALYZE {SCHEMA}.{t}")
                cur.execute(f"UPDATE {SCHEMA}.status SET state = 'ready', n_transactions = %s, n_investments = %s", (counts.get("transactions", 0), counts.get("investments", 0)))
            conn.commit()
        finally:
            conn.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    except Exception as e:
        log.exception("loading a backup for recovery failed")
        try:
            _set_status(state="error", message=str(e)[-400:])
        except Exception:
            log.warning("recovery area gone while loading")
    finally:
        if tempfile_err:
            tempfile_err.close()


def start_load(filename: str) -> dict:
    path = backup_path(filename)
    token = os.urandom(8).hex()
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SET lock_timeout = '5s'")
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
            cur.execute(f"CREATE SCHEMA {SCHEMA}")
            cur.execute(f"""CREATE TABLE {SCHEMA}.status (filename TEXT, backup_time TIMESTAMP, token TEXT, state TEXT, message TEXT, missing TEXT[] DEFAULT '{{}}',
                                                         n_transactions INT, n_investments INT, started_at TIMESTAMPTZ DEFAULT now())""")
            cur.execute(f"INSERT INTO {SCHEMA}.status (filename, backup_time, token, state) VALUES (%s, %s, %s, 'loading')",
                        (filename, datetime.fromtimestamp(os.path.getmtime(path)), token))
            for t in TABLES:
                cols = CL.columns(cur, t)
                cur.execute(f"CREATE UNLOGGED TABLE {SCHEMA}.{t} AS SELECT {', '.join(cols)} FROM public.{t} WITH NO DATA")
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    threading.Thread(target=_load, args=(path, token), daemon=True).start()
    return status()


def status() -> dict:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass(%s)", (f"{SCHEMA}.status",))
            if cur.fetchone()[0] is None:
                return {"state": "none"}
            cur.execute(f"SELECT filename, backup_time, state, message, n_transactions, n_investments, now() - started_at > interval '15 minutes' FROM {SCHEMA}.status")
            r = cur.fetchone()
            state, message = r[2], r[3]
            if state == "loading" and r[6]:                         # the app restarted in the middle of it
                state, message = "error", "Loading the backup stopped before it was done. Load it again."
            return {"state": state, "message": message, "filename": r[0], "backup_time": r[1].isoformat(sep=" ", timespec="minutes"), "transactions": r[4], "investments": r[5]}
    finally:
        conn.close()


def close() -> None:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SET lock_timeout = '5s'")
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
        conn.commit()
    finally:
        conn.close()


# ── comparing ────────────────────────────────────────────────────────────────────────────────────

class _Backup:
    """The loaded backup, read next to the live tables."""
    def __init__(self, cur):
        self.cur = cur
        cur.execute("SELECT to_regclass(%s)", (f"{SCHEMA}.status",))
        if cur.fetchone()[0] is None:
            raise LookupError("No backup is loaded.")
        cur.execute(f"SELECT state, missing FROM {SCHEMA}.status")
        state, missing = cur.fetchone()
        if state != "ready":
            raise LookupError("The backup is not loaded yet.")
        # Columns the backup is too old to have say nothing about what was changed
        self.cols = {t: [c for c in CL.columns(cur, t) if f"{t}.{c}" not in (missing or [])] for t in TABLES}

    def rows(self, table, where, args) -> dict[int, dict]:
        pk = CL.TABLES[table]
        self.cur.execute(f"SELECT b.{pk}, {CL.row_json('b', self.cols[table])} FROM {SCHEMA}.{table} b WHERE {where}", args)
        return {r[0]: CL.loads(r[1]) for r in self.cur.fetchall()}

    def by_id(self, table, ids):
        return self.rows(table, f"b.{CL.TABLES[table]} = ANY(%s)", (list(ids),)) if ids else {}

    def splits(self, tx_ids) -> dict[int, list[dict]]:
        out = defaultdict(list)
        if tx_ids:
            for r in self.rows("splits", "b.transactions_id = ANY(%s) ORDER BY b.splits_id", (list(tx_ids),)).values():
                out[r["transactions_id"]].append(r)
        return out

    def live_splits(self, tx_ids) -> dict[int, list[dict]]:
        out = defaultdict(list)
        if tx_ids:
            self.cur.execute(f"SELECT {CL.row_json('s', self.cols['splits'])} FROM public.Splits s WHERE s.Transactions_Id = ANY(%s) ORDER BY s.Splits_Id", (list(tx_ids),))
            for (j,) in self.cur.fetchall():
                r = CL.loads(j)
                out[r["transactions_id"]].append(r)
        return out

    def differs_sql(self, table, status: bool) -> str:
        skip = _IGNORED | {CL.TABLES[table]} | (set() if status else CL.STATUS_COLS | {"is_draft"})
        cols = [c for c in self.cols[table] if c not in skip]
        return f"ROW({', '.join('b.' + c for c in cols)}) IS DISTINCT FROM ROW({', '.join('l.' + c for c in cols)})"


# The categories of a transaction as one comparable text, whatever ids its splits have
_SPLITS_TEXT = "(SELECT string_agg(concat_ws('|', COALESCE(s.categories_id, 0), s.amount, s.memo), E'\\n' ORDER BY s.categories_id, s.amount, s.memo) FROM {t} s WHERE s.transactions_id = b.transactions_id)"


def compare(kind: str, account_id=None, date_from=None, date_to=None, search=None, status_changes=False) -> dict:
    """The rows of the backup that were deleted or changed since."""
    if kind not in ("transactions", "investments"):
        raise ValueError("Unknown kind")
    pk = CL.TABLES[kind]
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            bk = _Backup(cur)
            differs = bk.differs_sql(kind, status_changes)
            if kind == "transactions":
                differs = f"({differs} OR {_SPLITS_TEXT.format(t=SCHEMA + '.splits')} IS DISTINCT FROM {_SPLITS_TEXT.format(t='public.Splits')})"
            where, args = [f"(l.{pk} IS NULL OR {differs})"], []
            if kind == "transactions":
                # drafts come and go by themselves, and the margin legs follow from the trades
                where.append("NOT COALESCE(b.is_draft, FALSE) AND NOT EXISTS (SELECT 1 FROM public.Margin_Legs m WHERE m.Transactions_Id = b.transactions_id)"
                             " AND COALESCE(b.description, '') NOT LIKE 'Margin financing —%%'")
            if account_id:
                where.append("(b.accounts_id = %s OR l.accounts_id = %s)"); args += [account_id] * 2
            if date_from:
                where.append("GREATEST(b.date, l.date) >= %s"); args.append(date_from)
            if date_to:
                where.append("LEAST(b.date, l.date) <= %s"); args.append(date_to)
            if search:
                named = "Payees p WHERE p.Payees_Id IN (b.payees_id, l.payees_id) AND p.Payees_Name" if kind == "transactions" else "Securities p WHERE p.Securities_Id IN (b.securities_id, l.securities_id) AND p.Securities_Name"
                where.append(f"(b.description ILIKE %s OR l.description ILIKE %s OR EXISTS (SELECT 1 FROM public.{named} ILIKE %s))"); args += [f"%{search}%"] * 3
            cur.execute("SELECT to_regclass('public.margin_legs')")
            if cur.fetchone()[0] is None:
                from database.margin import ensure_schema
                ensure_schema()
            frm = f"FROM {SCHEMA}.{kind} b LEFT JOIN public.{kind} l ON l.{pk} = b.{pk} WHERE {' AND '.join(where)}"
            cur.execute(f"SELECT b.{pk}, l.{pk} IS NULL, b.date {frm} ORDER BY b.date DESC, b.{pk} DESC", args)
            hits = cur.fetchall()
            ids = [h[0] for h in hits[:MAX_ROWS]]
            old, new = bk.by_id(kind, ids), CL.live_rows(cur, kind, ids)
            so, sn = (bk.splits(ids), bk.live_splits(ids)) if kind == "transactions" else ({}, {})
            names = CL.Names(cur, list(old.values()) + list(new.values()) + [s for d in (so, sn) for r in d.values() for s in r])
            rows = []
            for rid in ids:
                o, n = old[rid], new.get(rid)
                item = names.describe(kind, o) | {"id": rid, "op": "deleted" if n is None else "changed", "transfer": bool(o.get("transfers_id")),
                                                  "fields": CL.field_changes(names, o, n) if n else []}
                if kind == "transactions":
                    a, b = so.get(rid, []), sn.get(rid, [])
                    if n and sorted(map(CL._split_key, a)) != sorted(map(CL._split_key, b)):
                        item["fields"].append({"field": "Categories", "before": CL.split_text(names, a), "after": CL.split_text(names, b)})
                    item["categories"] = CL.split_text(names, a) if a else None
                    item["other_account"] = names.value("accounts_id_target", o.get("accounts_id_target"))
                rows.append(item)
            return {"rows": rows, "total": len(hits), "deleted": sum(1 for h in hits if h[1]), "changed": sum(1 for h in hits if not h[1])}
    finally:
        conn.rollback()
        conn.close()


# ── putting back ─────────────────────────────────────────────────────────────────────────────────

def _plan(cur, bk: _Backup, tx_ids: set[int], inv_ids: set[int]) -> tuple[CL.Ops, list[dict], list[str]]:
    """The writes that bring the chosen rows back to what the backup has, with everything that belongs to them."""
    tx: dict[int, dict] = {}
    inv: dict[int, dict] = {}
    todo_tx, todo_inv = set(tx_ids), set(inv_ids)
    while todo_tx or todo_inv:                                       # follow transfers and cash legs until nothing new turns up
        got_tx, got_inv = bk.by_id("transactions", todo_tx), bk.by_id("investments", todo_inv)
        tx |= got_tx
        inv |= got_inv
        groups = [r["transfers_id"] for r in got_tx.values() if r.get("transfers_id")]
        groups_inv = [r["transfers_id"] for r in got_inv.values() if r.get("transfers_id")]
        todo_tx = {r["transactions_id"] for r in got_inv.values() if r.get("transactions_id")}
        if groups:
            todo_tx |= set(bk.rows("transactions", "b.transfers_id = ANY(%s)", (groups,)))
        todo_inv = set(bk.rows("investments", "b.transactions_id = ANY(%s)", (list(got_tx),))) if got_tx else set()
        if groups_inv:
            todo_inv |= set(bk.rows("investments", "b.transfers_id = ANY(%s)", (groups_inv,)))
        todo_tx -= set(tx)
        todo_inv -= set(inv)
        if len(tx) + len(inv) > MAX_RESTORE:
            raise ValueError(f"That is more than {MAX_RESTORE} rows with what belongs to them. Choose fewer at a time.")
    ops, warnings, listed = CL.Ops(), [], []
    live = {"transactions": CL.live_rows(cur, "transactions", tx, lock=True), "investments": CL.live_rows(cur, "investments", inv, lock=True)}
    so, sn = bk.splits(tx), bk.live_splits(tx)
    names = CL.Names(cur, list(tx.values()) + list(inv.values()) + list(live["transactions"].values()) + list(live["investments"].values()))
    for table, rows in (("transactions", tx), ("investments", inv)):
        for rid, b in rows.items():
            now = live[table].get(rid)
            if now is None:
                ops.insert[table].append({c: None for c in CL.columns(cur, table)} | b)
                op = "restored"
            else:
                diff = {c: b[c] for c in b if b[c] != now.get(c)}
                if diff:
                    ops.update[table][rid] = diff
                op = "changed back" if diff else None
            if table == "transactions" and sorted(map(CL._split_key, so.get(rid, []))) != sorted(map(CL._split_key, sn.get(rid, []))):
                ops.delete["splits"] |= {s["splits_id"] for s in sn.get(rid, [])}
                ops.insert["splits"] += so.get(rid, [])
                op = op or "changed back"
            if op:
                listed.append(names.describe(table, b) | {"table": table, "op": op, "chosen": rid in (tx_ids if table == "transactions" else inv_ids)})
    # A transfer made since on a row being put back leaves its new other side alone in the other account
    regrouped = [n["transfers_id"] for rid, n in live["transactions"].items() if n.get("transfers_id") and n["transfers_id"] != tx[rid].get("transfers_id")]
    if regrouped:
        cur.execute("SELECT Transactions_Id FROM public.Transactions WHERE Transfers_Id = ANY(%s) AND NOT Transactions_Id = ANY(%s)", (regrouped, list(tx)))
        for r in CL.live_rows(cur, "transactions", [x[0] for x in cur.fetchall()]).values():
            d = CL.Names(cur, [r]).describe("transactions", r)
            warnings.append(f"{d['date']} · {d['amount']} {d['currency']} in {d['account']} was made the other side of this transfer since the backup. It will stay, on its own.")
    # The same thing typed in again since: putting the old one back would count it twice
    for b in ops.insert["transactions"]:
        cur.execute("SELECT t.Date::text FROM public.Transactions t WHERE t.Accounts_Id = %s AND t.Total_Amount = %s::numeric AND t.Date BETWEEN %s::date - 3 AND %s::date + 3"
                    f" AND NOT EXISTS (SELECT 1 FROM {SCHEMA}.transactions x WHERE x.transactions_id = t.Transactions_Id) LIMIT 1", (b["accounts_id"], b["total_amount"], b["date"], b["date"]))
        if r := cur.fetchone():
            d = names.describe("transactions", b)
            warnings.append(f"{d['account']} already has a transaction of {d['amount']} {d['currency']} on {r[0]}, added since the backup. Check that it is not the same one.")
    return ops, listed, warnings


def restore(tx_ids, inv_ids, token: str | None = None) -> dict:
    """Without `token` a dry run: what would be written and the balances after. With the dry run's token: write it, unless something moved since."""
    tx_ids, inv_ids = {int(i) for i in tx_ids or []}, {int(i) for i in inv_ids or []}
    if not tx_ids and not inv_ids:
        raise ValueError("Choose the rows to recover.")
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext('oikos.undo'))")
            ops, listed, warnings = _plan(cur, _Backup(cur), tx_ids, inv_ids)
            if ops.empty():
                raise CL.Conflict(["These rows are already as they were in the backup."])
            effect = CL.write(cur, ops)
            now = CL.token(ops, effect)
            out = {"rows": listed, "balances": effect["balances"], "holdings": effect["holdings"], "notes": effect["notes"] + warnings, "token": now}
            if token is None:
                conn.rollback()
                return out | {"saved": False}
            if token != now:
                raise CL.Conflict(["The accounts have changed since the preview. Look at it again before saving."])
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    CL.after_commit(effect)
    return out | {"saved": True}
