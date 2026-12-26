"""Change history: every change to a transaction, its category splits or an investment transaction, recorded by a database trigger, so it can be looked up
(Tools → Database → Change History) and undone — from the notice shown right after a change, or later from the history.

The trigger (SCHEMA below) writes one Change_Log row per changed row, with its values before and after, whatever made the change: a screen, an importer, a
scheduled job or a query run by hand. The rows of one action — one request, or several that share an action id (saving a transaction, then its splits) — carry
the same Action_Id, and are undone together, so both sides of a transfer come back together. Who and what come from the connection (`identify`, called on every
checkout by database/connection.py). `Embedding` is left out: it is large and is recomputed; a change of nothing else is not recorded.

Rows the margin recompute writes (database/margin.py) are marked Derived: they follow from the trades, so an undo leaves them to the next recompute.

Undoing puts back only the columns the action changed, and only when they still hold what the action left there: anything changed again since is reported as
a conflict and nothing is saved. An undo is itself recorded, so it can be undone.

Kept for `changeHistoryDays` days (Tools → System → App Settings, 90 by default); `purge` runs before the daily backup.
"""
from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import re
from collections import defaultdict

log = logging.getLogger(__name__)

DEFAULT_DAYS = 90
MAX_UNDO_ROWS = 20000                # beyond this (a whole import), restoring a backup is the better tool
TABLES = {"transactions": "transactions_id", "splits": "splits_id", "investments": "investments_id"}
STATUS_COLS = {"cleared", "reconciled", "reconciliation_session_id"}
CASH_TYPES_EXCLUDED = ("Pension", "Brokerage", "Other Investment", "Margin")      # their balance comes from the investments, not the transactions

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS Change_Log (
        Change_Id    BIGSERIAL PRIMARY KEY,
        Changed_At   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        Action_Id    TEXT NOT NULL,
        Users_Id     INTEGER,
        Username     TEXT,
        Source       TEXT,
        Table_Name   TEXT NOT NULL,
        Op           CHAR(1) NOT NULL,
        Row_Id       INTEGER NOT NULL,
        Accounts_Id  INTEGER,
        Derived      BOOLEAN NOT NULL DEFAULT FALSE,
        Old_Row      JSONB,
        New_Row      JSONB
    )""",
    "CREATE INDEX IF NOT EXISTS idx_change_log_action ON Change_Log (Action_Id, Change_Id)",
    "CREATE INDEX IF NOT EXISTS idx_change_log_time ON Change_Log (Changed_At)",
    """CREATE TABLE IF NOT EXISTS Change_Undos (
        Action_Id  TEXT PRIMARY KEY,
        Undone_By  TEXT NOT NULL,
        Undone_At  TIMESTAMPTZ NOT NULL DEFAULT now()
    )""",
    # `o := OLD; o.embedding := NULL` drops the vector before the row is turned into JSON: serialising 768 numbers per row would slow imports down.
    """CREATE OR REPLACE FUNCTION record_change() RETURNS trigger LANGUAGE plpgsql AS $fn$
    DECLARE
        o record; n record; oj jsonb; nj jsonb; j jsonb;
    BEGIN
        IF TG_OP <> 'INSERT' THEN o := OLD; o.embedding := NULL; oj := to_jsonb(o) - 'embedding'; END IF;
        IF TG_OP <> 'DELETE' THEN n := NEW; n.embedding := NULL; nj := to_jsonb(n) - 'embedding'; END IF;
        IF oj IS NOT DISTINCT FROM nj THEN RETURN NULL; END IF;
        j := COALESCE(nj, oj);
        INSERT INTO public.Change_Log (Action_Id, Users_Id, Username, Source, Table_Name, Op, Row_Id, Accounts_Id, Derived, Old_Row, New_Row)
        VALUES (COALESCE(NULLIF(current_setting('oikos.action', true), ''), 'tx-' || pg_current_xact_id()::text),
                NULLIF(current_setting('oikos.user_id', true), '')::int,
                NULLIF(current_setting('oikos.username', true), ''),
                COALESCE(NULLIF(current_setting('oikos.source', true), ''), NULLIF(current_setting('application_name', true), ''), 'database'),
                TG_TABLE_NAME, left(TG_OP, 1), (j ->> TG_ARGV[0])::int, (j ->> 'accounts_id')::int,
                COALESCE(current_setting('oikos.derived', true), '') = '1', oj, nj);
        RETURN NULL;
    END $fn$""",
] + [f"CREATE OR REPLACE TRIGGER trg_record_change AFTER INSERT OR UPDATE OR DELETE ON public.{t} FOR EACH ROW EXECUTE FUNCTION record_change('{pk}')"
     for t, pk in TABLES.items()]


class Conflict(Exception):
    """Something the action touched was changed again since: `items` says what, in words."""
    def __init__(self, items: list[str]):
        super().__init__("; ".join(items))
        self.items = items


# ── who and what a connection's changes belong to ────────────────────────────────────────────────

_ACTION: contextvars.ContextVar[tuple[str, str] | None] = contextvars.ContextVar("oikos_action", default=None)      # (action id, "METHOD /path")


def bind_action(action_id: str | None, source: str = "") -> None:
    _ACTION.set((action_id, source) if action_id else None)


def action_now() -> str | None:
    a = _ACTION.get()
    return a[0] if a else None


def identify(cur) -> None:
    """Tell the connection whose changes follow. Set on every checkout, empty values included: a pooled connection must not keep the last user's."""
    from api.access import _CURRENT
    user, action = _CURRENT.get() or {}, _ACTION.get()
    cur.execute("SELECT set_config('oikos.action', %s, false), set_config('oikos.source', %s, false), set_config('oikos.user_id', %s, false), "
                "set_config('oikos.username', %s, false), set_config('oikos.derived', '', false)",
                (action[0] if action else "", action[1] if action else "", str(user.get("users_id") or ""), str(user.get("username") or "")))


def ensure() -> None:
    """Make the tables and triggers again: after a restore of a backup from before they existed (at startup the migrations do it)."""
    from database.connection import extra_schema, get_connection
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            for stmt in SCHEMA + extra_schema():
                cur.execute(stmt)
        conn.commit()
    finally:
        conn.close()


def retention_days() -> int:
    from database.queries import _get_app_setting_lead_days
    return max(1, min(3650, _get_app_setting_lead_days("changeHistoryDays", DEFAULT_DAYS)))


def purge() -> int:
    from database.connection import get_connection
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            days = retention_days()
            cur.execute("DELETE FROM Change_Log WHERE Changed_At < now() - make_interval(days => %s)", (days,))
            n = cur.rowcount
            cur.execute("DELETE FROM Change_Undos u WHERE NOT EXISTS (SELECT 1 FROM Change_Log c WHERE c.Action_Id = u.Action_Id)")
            from database.attachments import purge as purge_files
            purge_files(cur)                                # the receipts of deleted transactions that can no longer be brought back
        conn.commit()
        return n
    finally:
        conn.close()


# ── rows ─────────────────────────────────────────────────────────────────────────────────────────
# Rows travel as dicts read with parse_float=str: amounts are NUMERIC(28,18) and must come back digit for digit, which a float would not do.

def loads(text) -> dict | None:
    return None if text is None else json.loads(text, parse_float=str)


def columns(cur, table: str, schema: str = "public") -> list[str]:
    cur.execute("SELECT column_name FROM information_schema.columns WHERE table_schema = %s AND table_name = %s AND column_name <> 'embedding' ORDER BY ordinal_position",
                (schema, table))
    return [r[0] for r in cur.fetchall()]


def row_json(alias: str, cols: list[str]) -> str:
    return "jsonb_build_object(" + ", ".join(f"'{c}', {alias}.{c}" for c in cols) + ")::text"


def live_rows(cur, table: str, ids, lock: bool = False) -> dict[int, dict]:
    ids = list(ids)
    if not ids:
        return {}
    pk = TABLES[table]
    cur.execute(f"SELECT t.{pk}, {row_json('t', columns(cur, table))} FROM public.{table} t WHERE t.{pk} = ANY(%s)" + (" FOR UPDATE" if lock else ""), (ids,))
    return {r[0]: loads(r[1]) for r in cur.fetchall()}


class Names:
    """Names for the ids in rows, looked up together."""
    def __init__(self, cur, rows: list[dict]):
        def ids(*keys):
            return list({int(r[k]) for r in rows for k in keys if r.get(k) is not None})
        cur.execute("SELECT a.Accounts_Id, a.Accounts_Name, c.Currencies_ShortName FROM Accounts a LEFT JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id WHERE a.Accounts_Id = ANY(%s)",
                    (ids("accounts_id", "accounts_id_target"),))
        got = cur.fetchall()
        self.accounts, self.currency = {r[0]: r[1] for r in got}, {r[0]: r[2] or "EUR" for r in got}
        cur.execute("SELECT Payees_Id, Payees_Name FROM Payees WHERE Payees_Id = ANY(%s)", (ids("payees_id"),))
        self.payees = dict(cur.fetchall())
        gone = [i for i in ids("payees_id") if i not in self.payees]
        if gone:                                                    # merged into another one
            from database.cleanup import merged_names
            self.payees |= merged_names(cur, gone)
        cur.execute("SELECT Categories_Id, Categories_Name FROM Categories WHERE Categories_Id = ANY(%s)", (ids("categories_id"),))
        self.categories = dict(cur.fetchall())
        cur.execute("SELECT Securities_Id, Securities_Name FROM Securities WHERE Securities_Id = ANY(%s)", (ids("securities_id"),))
        self.securities = dict(cur.fetchall())
        cur.execute("SELECT Labels_Id, Labels_Name FROM Labels WHERE Labels_Id = ANY(%s)", (list({int(i) for r in rows for i in (r.get("labels_ids") or [])}),))
        self.labels = dict(cur.fetchall())

    def value(self, col: str, v):
        if v is None:
            return None
        if col == "labels_ids":
            return ", ".join(self.labels.get(int(i), "a deleted label") for i in v)
        table = {"accounts_id": self.accounts, "accounts_id_target": self.accounts, "payees_id": self.payees, "categories_id": self.categories,
                 "securities_id": self.securities}.get(col)
        if table is not None:
            return table.get(int(v), "External account" if table is self.accounts else f"#{v} (no longer exists)")
        if isinstance(v, str) and re.fullmatch(r"-?\d+\.\d+", v):
            return v.rstrip("0").rstrip(".") or "0"
        return v

    def describe(self, table: str, row: dict) -> dict:
        acc = row.get("accounts_id")
        d = {"date": row.get("date"), "account": self.value("accounts_id", acc), "accounts_id": acc, "currency": self.currency.get(acc, "EUR")}
        if table == "investments":
            sec = self.value("securities_id", row.get("securities_id"))
            return d | {"what": " ".join(str(x) for x in (row.get("action"), sec) if x), "quantity": self.value("", row.get("quantity")),
                        "amount": self.value("", row.get("total_amount_acccur"))}
        return d | {"what": self.value("payees_id", row.get("payees_id")) or row.get("description") or self.value("accounts_id", row.get("accounts_id_target")) or "—",
                    "amount": self.value("", row.get("total_amount"))}


FIELD_LABELS = {
    "accounts_id": "Account", "date": "Date", "payees_id": "Payee", "description": "Description", "total_amount": "Amount", "cleared": "Cleared",
    "accounts_id_target": "Transfer account", "total_amount_target": "Amount in the other account", "transfers_id": "Transfer link", "reconciled": "Reconciled",
    "reconciliation_session_id": "Reconciliation", "is_draft": "Draft", "templates_id": "Recurring template", "installment_group_id": "Instalments",
    "installment_seq": "Instalment", "securities_id": "Security", "action": "Action", "quantity": "Quantity", "price_per_share": "Price", "commission": "Commission",
    "total_amount_acccur": "Total (account)", "total_amount_seccur": "Total (security)", "fx_rate": "FX rate", "tax_amount": "Tax", "instrument_type": "Instrument",
    "transactions_id": "Cash transaction", "corporate_actions_id": "Corporate action", "booked_cash_acccur": "Booked cash", "labels_ids": "Labels",
}
HIDDEN_FIELDS = {"transfers_id", "transactions_id", "reconciliation_session_id", "installment_group_id", "installment_seq", "corporate_actions_id", "templates_id"}


def field_changes(names: Names, old: dict, new: dict) -> list[dict]:
    return [{"field": FIELD_LABELS.get(c, c), "before": names.value(c, old.get(c)), "after": names.value(c, new.get(c))}
            for c in FIELD_LABELS if c in new and c in old and old.get(c) != new.get(c) and c not in HIDDEN_FIELDS]


def split_text(names: Names, splits: list[dict]) -> str:
    return "; ".join(" ".join(str(x) for x in (names.value("categories_id", s.get("categories_id")) or "No category", f"{float(s.get('amount') or 0):.2f}",
                                              f"“{s['memo']}”" if s.get("memo") else None,
                                              f"[{names.value('labels_ids', s['labels_ids'])}]" if s.get("labels_ids") else None) if x is not None) for s in splits) or "—"


def _split_key(s: dict):
    return tuple(str(s.get(k)) for k in ("categories_id", "amount", "memo", "labels_ids"))


# ── writing rows back ────────────────────────────────────────────────────────────────────────────

class Ops:
    """What to write: whole rows to insert, columns to update, ids to delete, per table."""
    def __init__(self):
        self.insert: dict[str, list[dict]] = defaultdict(list)
        self.update: dict[str, dict[int, dict]] = defaultdict(dict)
        self.delete: dict[str, set[int]] = defaultdict(set)

    def empty(self) -> bool:
        return not (any(self.insert.values()) or any(self.update.values()) or any(self.delete.values()))


# References that may be gone by now: the row comes back without them. The required ones (account, security) are left to fail.
_OPTIONAL_REFS = {"payees_id": ("Payees", "payee"), "categories_id": ("Categories", "category"), "templates_id": ("Recurring_Templates", None),
                  "reconciliation_session_id": ("Reconciliation_Sessions", None), "corporate_actions_id": ("Corporate_Actions", None)}
_REF_PK = {"reconciliation_session_id": "Session_Id"}


def _drop_dead_refs(cur, ops: Ops) -> list[str]:
    rows = [r for rs in ops.insert.values() for r in rs] + [r for us in ops.update.values() for r in us.values()]
    notes = []
    for col, (table, word) in _OPTIONAL_REFS.items():
        want = {int(r[col]) for r in rows if r.get(col) is not None}
        if not want:
            continue
        pk = _REF_PK.get(col, col)
        cur.execute(f"SELECT {pk} FROM {table} WHERE {pk} = ANY(%s)", (list(want),))
        dead = want - {r[0] for r in cur.fetchall()}
        hit = [r for r in rows if r.get(col) is not None and int(r[col]) in dead]
        for r in hit:
            r[col] = None
        if hit and word:
            notes.append(f"{len(hit)} row{'s' if len(hit) != 1 else ''} used a {word} that no longer exists (deleted or merged) and will have no {word}.")
    return notes


def write(cur, ops: Ops) -> dict:
    """Write `ops` in the caller's transaction and recompute the balances they touch. Returns what that does: {balances, holdings, notes, investments}."""
    import psycopg2
    from database.crud import refresh_account_balance
    notes = _drop_dead_refs(cur, ops)
    gone = {t: live_rows(cur, t, ops.delete[t]) for t in ("transactions", "investments")}
    now = {t: live_rows(cur, t, ops.update[t]) for t in ("transactions", "investments")}
    tx_rows = ops.insert["transactions"] + list(gone["transactions"].values()) + list(now["transactions"].values()) + list(ops.update["transactions"].values())
    inv_rows = ops.insert["investments"] + list(gone["investments"].values()) + list(now["investments"].values()) + \
        [now["investments"].get(i, {}) | u for i, u in ops.update["investments"].items()]
    accounts = {int(r[k]) for r in tx_rows + inv_rows for k in ("accounts_id", "accounts_id_target") if r.get(k) is not None}
    positions = {(int(r["accounts_id"]), int(r["securities_id"])) for r in inv_rows if r.get("securities_id") is not None}

    def balances():
        cur.execute("SELECT a.Accounts_Id, a.Accounts_Name, a.Accounts_Balance, c.Currencies_ShortName FROM public.Accounts a LEFT JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id "
                    "WHERE a.Accounts_Id = ANY(%s) ORDER BY a.Accounts_Name", (list(accounts),))
        return {r[0]: r for r in cur.fetchall()}

    def quantities():
        out = {}
        for acc, sec in positions:
            cur.execute("""SELECT COALESCE(SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END), 0)
                           FROM public.Investments WHERE Accounts_Id = %s AND Securities_Id = %s""", (acc, sec))
            out[acc, sec] = cur.fetchone()[0]
        return out

    # The cached balances are first brought up to date, so before/after shows only what this does.
    refresh_account_balance(cur, *sorted(accounts))
    before, qty_before = balances(), quantities()
    try:
        def insert(t):
            if ops.insert[t]:
                cur.execute(f"INSERT INTO public.{t} SELECT * FROM jsonb_populate_recordset(NULL::public.{t}, %s::jsonb)", (json.dumps(ops.insert[t]),))

        def update(t):
            for rid, vals in ops.update[t].items():
                if vals:
                    cols = ", ".join(vals)
                    cur.execute(f"UPDATE public.{t} SET ({cols}) = (SELECT {cols} FROM jsonb_populate_record(NULL::public.{t}, %s::jsonb)) WHERE {TABLES[t]} = %s", (json.dumps(vals), rid)) \
                        if len(vals) > 1 else cur.execute(
                            f"UPDATE public.{t} SET {cols} = (SELECT {cols} FROM jsonb_populate_record(NULL::public.{t}, %s::jsonb)) WHERE {TABLES[t]} = %s", (json.dumps(vals), rid))

        def delete(t):
            if ops.delete[t]:
                cur.execute(f"DELETE FROM public.{t} WHERE {TABLES[t]} = ANY(%s)", (list(ops.delete[t]),))

        delete("splits")
        insert("transactions"); update("transactions")
        insert("splits"); update("splits")
        insert("investments"); update("investments"); delete("investments")
        delete("transactions")
    except psycopg2.errors.ForeignKeyViolation as e:
        detail = (e.diag.message_detail or "")
        raise Conflict([f"A row is still used by, or needs, something that has changed since. {detail}".strip()])
    except psycopg2.errors.UniqueViolation:
        raise Conflict(["A row to put back exists again."])
    refresh_account_balance(cur, *sorted(accounts))
    after, qty_after = balances(), quantities()
    names = Names(cur, inv_rows)
    return {
        "balances": [{"accounts_id": a, "account": r[1], "currency": r[3] or "EUR", "before": str(round(r[2] or 0, 2)), "after": str(round(after[a][2] or 0, 2))}
                     for a, r in before.items()],
        "holdings": [{"account": names.accounts.get(a), "security": names.securities.get(s), "before": f"{qty_before[a, s].normalize():f}", "after": f"{q.normalize():f}"}
                     for (a, s), q in sorted(qty_after.items()) if q != qty_before[a, s]],
        "notes": notes, "investments": bool(inv_rows)}


def token(ops: Ops, effect: dict) -> str:
    """Ties a save to the preview it was confirmed on: different when anything it depends on has moved."""
    body = json.dumps([ops.insert, ops.update, {t: sorted(i) for t, i in ops.delete.items() if i}, effect["balances"], effect["holdings"]], sort_keys=True, default=str)
    return hashlib.sha256(body.encode()).hexdigest()[:24]


def after_commit(effect: dict) -> None:
    if effect["investments"]:
        from database.crud import update_holdings
        from database.margin import resync_quietly
        update_holdings()
        resync_quietly()


# ── actions ──────────────────────────────────────────────────────────────────────────────────────

def net_rows(cur, action_id: str) -> dict[tuple[str, int], tuple[dict | None, dict | None]]:
    """What an action did in all: per row, its values before the first change and after the last. Rows only the margin recompute wrote are left out,
    and so is anything that ended up as it was."""
    cur.execute("SELECT Table_Name, Row_Id, Derived, Old_Row::text, New_Row::text FROM Change_Log WHERE Action_Id = %s ORDER BY Change_Id", (action_id,))
    out, own = {}, set()
    for table, rid, derived, old, new in cur.fetchall():
        key = (table, rid)
        out[key] = (out[key][0] if key in out else loads(old), loads(new))
        if not derived:
            own.add(key)
    out = {k: v for k, v in out.items() if k in own and v[0] != v[1]}
    # Saving a transaction rewrites its splits: the same splits under new ids are no change.
    by_tx = defaultdict(lambda: ([], []))
    for (table, _), (old, new) in out.items():
        if table == "splits":
            for side, row in enumerate((old, new)):
                if row:
                    by_tx[row["transactions_id"]][side].append(row)
    same = {t for t, (o, n) in by_tx.items() if sorted(map(_split_key, o)) == sorted(map(_split_key, n))}
    return {k: v for k, v in out.items() if k[0] != "splits" or (v[0] or v[1])["transactions_id"] not in same or ("transactions", (v[0] or v[1])["transactions_id"]) in out}


def summarise(net: dict) -> dict:
    """Counts per kind, and the sentence for them. A change of the splits only is a change of their transaction."""
    kinds = {"transactions": defaultdict(set), "investments": defaultdict(set)}
    status_only = True
    for (table, rid), (old, new) in net.items():
        if table == "splits":
            continue
        op = "added" if old is None else "deleted" if new is None else "changed"
        kinds[table][op].add(rid)
        if op != "changed" or {c for c in new if old.get(c) != new.get(c)} - STATUS_COLS:
            status_only = False
    done = set().union(*kinds["transactions"].values()) if kinds["transactions"] else set()
    for (table, _), (old, new) in net.items():
        if table == "splits" and (t := (old or new)["transactions_id"]) not in done:
            kinds["transactions"]["changed"].add(t)
            status_only = False
    counts = {t: {op: len(s) for op, s in ops.items()} for t, ops in kinds.items()}
    # An investment's cash leg goes with it: only the transactions that are nobody's leg are named next to the trades.
    legs = {r["transactions_id"] for (t, _), pair in net.items() if t == "investments" for r in pair if r and r.get("transactions_id")}
    main = "transactions"
    parts = []
    for t, word in (("investments", "investment transaction"), ("transactions", "transaction")):
        for op in ("deleted", "changed", "added"):
            if n := len(kinds[t].get(op, set()) - (legs if t == "transactions" else set())):
                parts.append(f"{n} {word}{'s' if n != 1 else ''} {op}")
    text = ", ".join(parts)
    if status_only and not counts["investments"] and counts[main].get("changed"):
        flags = {(c, bool(new.get(c))) for (t, _), (old, new) in net.items() if t == main for c in ("cleared", "reconciled") if old.get(c) != new.get(c)}
        n = counts[main]["changed"]
        verb = "reconciled" if ("reconciled", True) in flags else "cleared" if flags == {("cleared", True)} else "uncleared" if ("cleared", False) in flags else "changed"
        text = f"{n} transaction{'s' if n != 1 else ''} {verb}"
    ops = {op for c in counts.values() for op, n in c.items() if n}
    return {"text": text, "only_added": ops == {"added"}}


_SOURCES = [(r"/history/actions/", "Undo"), (r"/history/backup/", "Recovered from a backup"), (r"/bank/", "Import & Reconcile"), (r"/importers/", "Importer"), (r"/register/", "Cash Register"),
            (r"/investments/", "Investments"), (r"/recurring/|/dashboard/", "Recurring"), (r"/tools/", "Tools"), (r"/static-data/", "Static Data"),
            (r"/securities/", "Security page"), (r"/ai/", "AI Assistant")]


def source_name(source: str | None) -> str:
    s = source or ""
    for pat, name in _SOURCES:
        if re.search(pat, s):
            return name
    return {"psql": "Database console", "database": "Background job", "": "Background job"}.get(s, s)


def _undo_kind(cur, source: str | None) -> tuple[str | None, str | None]:
    """Whether an action was an undo or a redo (the undo of an undo), and of which action: its own request says so."""
    m = re.search(r"/history/actions/([\w-]+)/undo", source or "")
    if not m:
        return None, None
    cur.execute("SELECT Source FROM Change_Log WHERE Action_Id = %s LIMIT 1", (m.group(1),))
    r = cur.fetchone()
    return ("redo" if r and "/undo" in (r[0] or "") else "undo"), m.group(1)


def _say(cur, net: dict, source: str | None) -> dict:
    """`summarise`, with an undo named after what it took back: "Undone: 3 transactions deleted", not "3 transactions added"."""
    s = summarise(net)
    kind, target = _undo_kind(cur, source)
    if kind == "undo" and (was := net_rows(cur, target)):
        s["text"] = "Undone: " + summarise(was)["text"]
    return s | {"kind": kind}


def _scope(user_id, accounts) -> tuple[str, list]:
    """A restricted user sees and undoes only their own actions, on their own accounts."""
    if accounts is None:
        return "", []
    return (" AND c.Action_Id IN (SELECT Action_Id FROM Change_Log GROUP BY Action_Id HAVING bool_and(Users_Id IS NOT DISTINCT FROM %s)"
            " AND bool_and(Accounts_Id IS NULL OR Accounts_Id = ANY(%s)))"), [user_id, list(accounts)]


def notice(action_id: str) -> dict | None:
    """The line for the notice shown right after a change, or None when nothing was changed."""
    from database.connection import get_connection
    from api.access import unscoped
    with unscoped():
        conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) FROM (SELECT 1 FROM Change_Log WHERE Action_Id = %s LIMIT %s) x", (action_id, MAX_UNDO_ROWS + 1))
            n = cur.fetchone()[0]
            if not n or n > MAX_UNDO_ROWS:
                return None
            net = net_rows(cur, action_id)
            if not net:
                return None
            cur.execute("SELECT Source FROM Change_Log WHERE Action_Id = %s LIMIT 1", (action_id,))
            return {"id": action_id} | _say(cur, net, cur.fetchone()[0])
    finally:
        conn.close()


def list_actions(user_id, accounts, *, account_id=None, search=None, before=None, limit=50) -> dict:
    from database.connection import get_connection
    scope, args = _scope(user_id, accounts)
    where = "NOT c.Derived" + scope
    if account_id:
        where += (" AND c.Action_Id IN (SELECT x.Action_Id FROM Change_Log x WHERE x.Accounts_Id = %s OR (x.Old_Row ->> 'accounts_id')::int = %s"
                  " OR (x.Table_Name = 'splits' AND EXISTS (SELECT 1 FROM Transactions t WHERE t.Accounts_Id = %s"
                  " AND t.Transactions_Id = (COALESCE(x.New_Row, x.Old_Row) ->> 'transactions_id')::int)))")
        args += [account_id] * 3
    if search:
        where += (" AND c.Action_Id IN (SELECT x.Action_Id FROM Change_Log x LEFT JOIN Payees p ON p.Payees_Id IN ((x.Old_Row ->> 'payees_id')::int, (x.New_Row ->> 'payees_id')::int)"
                  " LEFT JOIN Securities s ON s.Securities_Id = (COALESCE(x.New_Row, x.Old_Row) ->> 'securities_id')::int"
                  " WHERE x.Username ILIKE %s OR p.Payees_Name ILIKE %s OR s.Securities_Name ILIKE %s OR x.Old_Row ->> 'description' ILIKE %s OR x.New_Row ->> 'description' ILIKE %s)")
        args += [f"%{search}%"] * 5
    having = ""
    if before:
        having = " HAVING MAX(c.Change_Id) < %s"
        args.append(int(before))
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""SELECT c.Action_Id, MAX(c.Change_Id), MIN(c.Changed_At), MAX(c.Username), MAX(c.Source), COUNT(*)
                            FROM Change_Log c WHERE {where} GROUP BY c.Action_Id{having} ORDER BY 2 DESC LIMIT %s""", args + [limit])
            heads = cur.fetchall()
            cur.execute("SELECT Action_Id, Undone_At FROM Change_Undos WHERE Action_Id = ANY(%s)", ([h[0] for h in heads],))
            undone = dict(cur.fetchall())
            out, nets = [], {}
            for aid, last, at, who, src, n in heads:
                item = {"id": aid, "cursor": last, "at": at.isoformat(), "user": who, "source": source_name(src),
                        "undone_at": undone[aid].isoformat() if aid in undone else None, "examples": [], "accounts": []}
                if n > MAX_UNDO_ROWS:
                    item |= {"text": f"{n} rows changed", "too_big": True}
                else:
                    net = net_rows(cur, aid)
                    if not net:
                        continue
                    item |= _say(cur, net, src)
                    nets[aid] = net
                out.append(item)
            # Name the first few rows of each
            picks = {}
            for aid, net in nets.items():
                rows = [(t, new or old) for (t, _), (old, new) in net.items() if t != "splits"]
                if not rows:                                         # only the splits changed: name their transactions
                    ids = {(new or old)["transactions_id"] for (_, _), (old, new) in net.items()}
                    rows = [("transactions", r) for r in live_rows(cur, "transactions", ids).values()]
                if any(t == "investments" for t, _ in rows):
                    rows = [r for r in rows if r[0] == "investments"]
                picks[aid] = rows
            names = Names(cur, [r for rows in picks.values() for _, r in rows])
            for item in out:
                rows = picks.get(item["id"], [])
                item["examples"] = [names.describe(t, r) for t, r in rows[:3]]
                item["more"] = max(0, len(rows) - 3)
                item["accounts"] = sorted({names.accounts.get(r.get("accounts_id"), "External account") for _, r in rows})
            return {"actions": out, "next": heads[-1][1] if len(heads) == limit else None, "days": retention_days()}
    finally:
        conn.close()


def _check_access(cur, action_id: str, user_id, accounts) -> None:
    scope, args = _scope(user_id, accounts)
    cur.execute(f"SELECT COUNT(*) FROM (SELECT 1 FROM Change_Log c WHERE c.Action_Id = %s{scope} LIMIT %s) x", [action_id] + args + [MAX_UNDO_ROWS + 1])
    n = cur.fetchone()[0]
    if not n:
        raise LookupError("This change is not in the history (it may be older than the history kept).")
    if n > MAX_UNDO_ROWS:
        raise ValueError("This change is too large to undo here. Restore a backup instead, or recover its rows from one.")


def _plan_undo(cur, net: dict) -> Ops:
    """The writes that take `net` back, or Conflict when something it touched was changed again since."""
    ops, conflicts = Ops(), []
    now = {t: live_rows(cur, t, [rid for (tt, rid) in net if tt == t], lock=True) for t in TABLES}
    names = Names(cur, [r for pair in net.values() for r in pair if r])

    def label(table, row):
        if table == "splits":
            return f"The category split {split_text(names, [row])}"
        d = names.describe(table, row)
        return f"{d['date']} · {d['what']} · {d['amount']} {d['currency']} ({d['account']})"

    for (table, rid), (old, new) in net.items():
        cur_row = now[table].get(rid)
        if old is None:                                              # it was added: take it away
            if cur_row is None:
                continue                                             # already gone
            if any(v != new.get(k) for k, v in cur_row.items()):     # a column added to the table since is not a change while it is empty
                conflicts.append(f"{label(table, new)} was changed again after it was added")
            else:
                ops.delete[table].add(rid)
        elif new is None:                                            # it was deleted: bring it back
            if cur_row is not None:
                conflicts.append(f"{label(table, old)} exists again")
            else:
                ops.insert[table].append(dict(old))
        else:
            if cur_row is None:
                conflicts.append(f"{label(table, new)} was deleted since")
                continue
            cols = [c for c in new if old.get(c) != new.get(c) and c in cur_row]
            bad = [c for c in cols if cur_row[c] != new[c]]
            if bad:
                conflicts.append(f"{label(table, new)}: {', '.join(FIELD_LABELS.get(c, c) for c in bad)} changed again since")
            else:
                ops.update[table][rid] = {c: old.get(c) for c in cols}
    # A transaction that goes takes its splits with it, and one whose splits come back must not have others by now: splits this action knows nothing of are a conflict.
    txs = ops.delete["transactions"] | {r["transactions_id"] for r in ops.insert["splits"] if ("transactions", r["transactions_id"]) not in net or net["transactions", r["transactions_id"]][1]}
    if txs:
        cur.execute("SELECT Splits_Id, Transactions_Id FROM public.Splits WHERE Transactions_Id = ANY(%s)", (list(txs),))
        for sid, tid in cur.fetchall():
            if ("splits", sid) not in net:
                r = net.get(("transactions", tid))
                conflicts.append(f"{label('transactions', r[1] or r[0]) if r else f'Transaction {tid}'}: its categories were changed again since")
    if conflicts:
        raise Conflict(list(dict.fromkeys(conflicts)))
    return ops


def detail(action_id: str, user_id, accounts) -> dict:
    """An action's rows with their values before and after, and what undoing it would do (or why it cannot)."""
    from database.connection import get_connection
    from api.access import unscoped
    with unscoped():
        conn = get_connection()
    try:
        with conn.cursor() as cur:
            _check_access(cur, action_id, user_id, accounts)
            net = net_rows(cur, action_id)
            rows_all = [r for pair in net.values() for r in pair if r]
            split_tx = {(o or n)["transactions_id"] for (t, _), (o, n) in net.items() if t == "splits"} - {rid for t, rid in net if t == "transactions"}
            parents = live_rows(cur, "transactions", split_tx)
            names = Names(cur, rows_all + list(parents.values()))
            splits = defaultdict(lambda: ([], []))
            for (t, _), (o, n) in net.items():
                if t == "splits":
                    if o: splits[o["transactions_id"]][0].append(o)
                    if n: splits[n["transactions_id"]][1].append(n)
            rows = []
            for (t, rid), (o, n) in net.items():
                if t == "splits":
                    continue
                item = names.describe(t, n or o) | {"table": t, "op": "added" if o is None else "deleted" if n is None else "changed", "fields": field_changes(names, o, n) if o and n else []}
                if t == "transactions" and rid in splits:
                    so, sn = splits.pop(rid)
                    if o and n:
                        if sorted(map(_split_key, so)) != sorted(map(_split_key, sn)):
                            item["fields"].append({"field": "Categories", "before": split_text(names, so), "after": split_text(names, sn)})
                    else:
                        item["categories"] = split_text(names, so or sn)
                rows.append(item)
            for tid, (so, sn) in splits.items():
                p = parents.get(tid)
                rows.append((names.describe("transactions", p) if p else {"what": f"Transaction {tid} (deleted since)"}) |
                            {"table": "transactions", "op": "changed", "fields": [{"field": "Categories", "before": split_text(names, so), "after": split_text(names, sn)}]})
            cur.execute("SELECT Undone_At FROM Change_Undos WHERE Action_Id = %s", (action_id,))
            done = cur.fetchone()
            out = {"id": action_id, "rows": rows[:500], "more": max(0, len(rows) - 500), "undone_at": done[0].isoformat() if done else None, "conflicts": [], "effect": None}
            if not done:
                try:
                    out["effect"] = write(cur, _plan_undo(cur, net))
                except Conflict as c:
                    out["conflicts"] = c.items
            conn.rollback()
            return out
    finally:
        conn.rollback()
        conn.close()


def undo(action_id: str, user_id, accounts) -> dict:
    from database.connection import get_connection
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext('oikos.undo'))")
            _check_access(cur, action_id, user_id, accounts)
            cur.execute("SELECT 1 FROM Change_Undos WHERE Action_Id = %s", (action_id,))
            if cur.fetchone():
                raise Conflict(["This change has already been undone."])
            from database.cleanup import bring_back
            bring_back(cur, action_id)                          # a merged payee first: its transactions go back to it
            net = net_rows(cur, action_id)
            ops = _plan_undo(cur, net)
            if ops.empty():
                raise Conflict(["There is nothing left to undo: these rows are already as they were."])
            effect = write(cur, ops)
            cur.execute("SELECT current_setting('oikos.action', true)")
            mine = cur.fetchone()[0]
            cur.execute("DELETE FROM Change_Undos WHERE Undone_By = %s", (action_id,))      # undoing an undo: the first change stands again
            cur.execute("INSERT INTO Change_Undos (Action_Id, Undone_By) VALUES (%s, %s)", (action_id, mine or ""))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    after_commit(effect)
    return {"undone": action_id, "text": summarise(net)["text"], **{k: effect[k] for k in ("balances", "holdings", "notes")}}


# ── what a delete takes with it ──────────────────────────────────────────────────────────────────

def delete_preview(kind: str, ids: list[int]) -> dict:
    """For the question asked before deleting: the rows that go along (a transfer's other side, a trade's cash leg) and the balances after."""
    from database.connection import get_connection
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            also: dict[int, dict] = {}
            if kind == "investments":
                invs = live_rows(cur, "investments", ids)
                gone = live_rows(cur, "transactions", [r["transactions_id"] for r in invs.values() if r.get("transactions_id")])
                also = gone
            else:
                cur.execute("SELECT Transactions_Id FROM Investments WHERE Transactions_Id = ANY(%s)", (ids,))
                skipped = {r[0] for r in cur.fetchall()}
                own = live_rows(cur, "transactions", set(ids) - skipped)
                tids = [r["transfers_id"] for r in own.values() if r.get("transfers_id")]
                cur.execute("SELECT Transactions_Id FROM Transactions WHERE Transfers_Id = ANY(%s) AND NOT Transactions_Id = ANY(%s)", (tids, list(own)))
                also = live_rows(cur, "transactions", [r[0] for r in cur.fetchall()])
                gone = own | also
            names = Names(cur, list(gone.values()))
            from decimal import Decimal
            change = defaultdict(Decimal)
            for r in gone.values():
                if not r.get("is_draft") and r.get("total_amount") is not None:
                    change[r["accounts_id"]] -= Decimal(str(r["total_amount"]))
            cur.execute("SELECT Accounts_Id, Accounts_Balance FROM Accounts WHERE Accounts_Id = ANY(%s) AND NOT Accounts_Type::text = ANY(%s)",
                        (list(change), list(CASH_TYPES_EXCLUDED)))
            bal = dict(cur.fetchall())
            return {"also": [names.describe("transactions", r) for r in also.values()],
                    "balances": [{"account": names.accounts.get(a, "External account"), "currency": names.currency.get(a, "EUR"), "before": str(round(bal[a] or 0, 2)),
                                  "after": str(round((bal[a] or 0) + d, 2))} for a, d in change.items() if a in bal and round(d, 2) != 0]}
    finally:
        conn.close()
