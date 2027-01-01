"""Background import checks: ask the connected banks and brokers what they have, compare it with Oikos, and raise a Dashboard
alert (group "imports") for an account with something to import, update or reconcile.

Check only. Nothing is imported or changed: the alert opens the importer, where the user reviews and applies as always.

Importers that can be read without a file: Enable Banking (each linked bank account is a target of its own), Interactive
Brokers, Saxo Bank, Coinbase and Crypto.com. Each has a switch, a schedule (every N hours, counted from a time of day) and how
many days back to look; Enable Banking also has the accounts to leave out. Settings: app setting `import_checks`.

What a bank or broker last sent is kept in Import_Checks.Raw. When the account's own transactions change (an import, an edit),
the comparison is done again from it, without asking the bank: so an alert clears by itself once dealt with. An empty answer
never replaces what was sent before: some banks answer a read over their daily limit with an empty list.

A dismissed alert stays away until something new turns up: its key carries a number (Alert_State.batch) that goes up only when
an item not seen before appears.
"""
from __future__ import annotations

import hashlib
import json
import logging
import threading
from datetime import date, datetime, timedelta

from config import joblog
from database.connection import get_connection, get_db

log = logging.getLogger(__name__)

SETTING = "import_checks"
KINDS = ("import", "update", "reconcile")
HOURS = (1, 2, 3, 4, 6, 8, 12, 24)
# id -> name, the intervals offered (hours), and the defaults. Banks allow about 4 reads a day per account without the user
# present, and the Bank Balances job uses one; IB makes a new statement once a day.
IMPORTERS: dict[str, dict] = {
    "eb": {"name": "Enable Banking", "choices": (8, 12, 24), "every_hours": 12, "at": "08:00", "enabled": True},
    "ib": {"name": "Interactive Brokers", "choices": (24,), "every_hours": 24, "at": "10:00", "enabled": True},
    "saxo": {"name": "Saxo Bank", "choices": HOURS, "every_hours": 24, "at": "08:00", "enabled": True},
    "coinbase": {"name": "Coinbase", "choices": HOURS, "every_hours": 24, "at": "08:00", "enabled": True},
    "cryptocom": {"name": "Crypto.com", "choices": HOURS, "every_hours": 24, "at": "08:00", "enabled": False},
}
DEFAULT_DAYS = 30
MAX_DAYS = 89                     # banks give about 90 days without a new login
FAILING_AFTER = timedelta(hours=6)
_LOCK_KEY = 0x01C5                # + the importer's index: one check of an importer at a time, across processes
_running: set[str] = set()        # started from the page, in this process


# ── Settings ────────────────────────────────────────────────────────────────

def _setting_json(key: str) -> dict:
    from database.queries import get_app_setting
    try:
        v = json.loads(get_app_setting(key) or "{}")
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def _clean(imp: str, s: dict) -> dict:
    d = IMPORTERS[imp]
    out = {"enabled": bool(s.get("enabled", d["enabled"])), "every_hours": d["every_hours"], "at": d["at"], "days": DEFAULT_DAYS}
    if s.get("every_hours") in d["choices"]:
        out["every_hours"] = int(s["every_hours"])
    try:
        h, m = (int(x) for x in str(s.get("at", d["at"])).split(":")[:2])
        if 0 <= h < 24 and 0 <= m < 60:
            out["at"] = f"{h:02d}:{m:02d}"
    except ValueError:
        pass
    try:
        out["days"] = min(MAX_DAYS, max(1, int(s.get("days", DEFAULT_DAYS))))
    except (TypeError, ValueError):
        pass
    if imp == "eb":
        out["exclude"] = sorted({int(x) for x in s.get("exclude") or [] if str(x).isdigit()})
    return out


def settings() -> dict:
    """{kinds: {import, update, reconcile: bool}, <importer>: {enabled, every_hours, at, days[, exclude]}}"""
    s = _setting_json(SETTING)
    kinds = s.get("kinds") or {}
    return {"kinds": {k: bool(kinds.get(k, True)) for k in KINDS}, **{i: _clean(i, s.get(i) or {}) for i in IMPORTERS}}


def save_settings(data: dict) -> dict:
    """Merge the given parts ({kinds: …} and/or {<importer>: …}) into the settings."""
    from database.queries import save_app_setting
    cur = settings()
    if isinstance(data.get("kinds"), dict):
        cur["kinds"].update({k: bool(v) for k, v in data["kinds"].items() if k in KINDS})
    for i in IMPORTERS:
        if isinstance(data.get(i), dict):
            cur[i] = _clean(i, {**cur[i], **data[i]})
    save_app_setting(SETTING, json.dumps(cur))
    return cur


# ── What is connected ───────────────────────────────────────────────────────

def _int(v) -> int | None:
    return int(v) if v not in (None, "") and str(v).isdigit() and int(v) else None


def _broker_config(imp: str) -> dict | None:
    """The importer's saved login and accounts, or None when it is not set up. Never leaves this module."""
    from database.queries import get_app_setting
    if imp == "ib":
        s = _setting_json("importer_ib")
        if not (s.get("token") and s.get("query_id") and _int(s.get("account_id"))):
            return None
        return {"token": s["token"], "query_id": str(s["query_id"]), "account_id": _int(s["account_id"]),
                "cash_account_id": _int(s.get("cash_account_id")), "exclude_fx_spot": bool(s.get("exclude_fx_spot", True))}
    if imp == "saxo":
        amap = {k: int(v) for k, v in _setting_json("saxo_account_map").items() if _int(v)}
        return {"account_map": amap} if get_app_setting("saxo_refresh_token") and amap else None
    pre = {"coinbase": "cb", "cryptocom": "cdc"}[imp]
    key, secret, acc = (get_app_setting(f"{pre}_{k}") for k in ("api_key", "api_secret", "account_id"))
    if not (key and secret and _int(acc)):
        return None
    return {"api_key": key, "api_secret": secret, "account_id": _int(acc), "cash_account_id": _int(get_app_setting(f"{pre}_cash_account_id"))}


def _eb_accounts() -> list[dict]:
    """The Oikos accounts linked to a bank account, newest connection first where two banks name the same one."""
    from data import enablebanking as eb
    if not eb.credentials_set():
        return []
    out: dict[int, dict] = {}
    for c in reversed(eb.status()["connections"]):
        for a in c["accounts"]:
            aid = a.get("oikos_account_id")
            if aid and aid not in out:
                out[aid] = {"id": aid, "bank": c["bank"], "expired": c["expired"], "uid": a["uid"], "hash": a["hash"], "invert": a["invert"]}
    if not out:
        return []
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Accounts_Id, Accounts_Name FROM Accounts WHERE Accounts_Id = ANY(%s) AND COALESCE(Is_Active, TRUE)", (list(out),))
        names = dict(cur.fetchall())
    return sorted(({**a, "name": names[i]} for i, a in out.items() if i in names), key=lambda a: a["name"].lower())


# ── The table ───────────────────────────────────────────────────────────────

def _ensure_table(cur) -> None:
    cur.execute("""CREATE TABLE IF NOT EXISTS Import_Checks (
                       Target        TEXT PRIMARY KEY,
                       Importer      TEXT NOT NULL,
                       Accounts_Id   INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
                       Checked_At    TIMESTAMPTZ,
                       Status        TEXT,
                       Message       TEXT,
                       Fail_Count    INTEGER NOT NULL DEFAULT 0,
                       Failing_Since TIMESTAMPTZ,
                       Raw           JSONB,
                       Raw_At        TIMESTAMPTZ,
                       Signature     TEXT,
                       Items         JSONB,
                       Alert_State   JSONB)""")


_COLS = ("target", "importer", "accounts_id", "checked_at", "status", "message", "fail_count", "failing_since", "raw", "raw_at",
         "signature", "items", "alert_state")


def _load() -> dict[str, dict]:
    with get_db() as conn:
        cur = conn.cursor()
        _ensure_table(cur)
        conn.commit()
        cur.execute(f"SELECT {', '.join(_COLS)} FROM Import_Checks")
        return {r[0]: dict(zip(_COLS, r)) for r in cur.fetchall()}


def _json_default(v):
    return v.isoformat() if hasattr(v, "isoformat") else float(v)


def _save(target: str, importer: str, account_id: int | None, **fields) -> None:
    vals = {k: json.dumps(v, default=_json_default) if k in ("raw", "items", "alert_state") and v is not None else v for k, v in fields.items()}
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("INSERT INTO Import_Checks (Target, Importer, Accounts_Id) VALUES (%s, %s, %s) ON CONFLICT (Target) DO NOTHING",
                    (target, importer, account_id))
        cur.execute(f"UPDATE Import_Checks SET {', '.join(k + ' = %s' for k in vals)} WHERE Target = %s", [*vals.values(), target])
        conn.commit()


def _account_name(account_id: int | None) -> str:
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Accounts_Name FROM Accounts WHERE Accounts_Id = %s", (account_id,))
        row = cur.fetchone()
    return row[0] if row else str(account_id)


def _failed(target: str, importer: str, account_id: int | None, prev: dict | None, status: str, message: str) -> None:
    now = datetime.now().astimezone()
    log.warning("Import check of %s%s: %s", IMPORTERS[importer]["name"], f", account {_account_name(account_id)}" if importer == "eb" else "", message[:400])
    _save(target, importer, account_id, checked_at=now, status=status, message=message[:400],
          fail_count=((prev or {}).get("fail_count") or 0) + 1, failing_since=(prev or {}).get("failing_since") or now)


def _answered(target: str, importer: str, account_id: int | None, raw: dict | None, message: str = "") -> None:
    """The bank or broker answered. raw None = with nothing: what it sent before stays."""
    now = datetime.now().astimezone()
    more = {"raw": raw, "raw_at": now, "signature": None} if raw is not None else {}
    _save(target, importer, account_id, checked_at=now, status="ok" if raw is not None else "empty", message=message,
          fail_count=0, failing_since=None, **more)


# ── Comparing with Oikos ────────────────────────────────────────────────────

def _day_window() -> tuple[float, float]:
    """The user's Import & Reconcile matching settings (Tools → App Settings)."""
    from data.bank_match import DEFAULT_DAY_WINDOW, DEFAULT_TOL_PCT
    try:
        with get_db() as conn:
            cur = conn.cursor()
            cur.execute("SELECT Pref_Value FROM User_Preferences WHERE Pref_Key = 'app-settings'")
            row = cur.fetchone()
        s = (row[0] or {}) if row else {}
        d, t = s.get("reconcileDayWindow"), s.get("reconcileAmountTolPct")
        return float(DEFAULT_DAY_WINDOW if d is None else d), float(DEFAULT_TOL_PCT if t is None else t)
    except Exception:
        return DEFAULT_DAY_WINDOW, DEFAULT_TOL_PCT


def _signature(account_ids: list[int], since: str, extra) -> str:
    """Changes whenever the accounts' transactions or investments since a day do (or the settings in `extra`)."""
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""SELECT COUNT(*), COALESCE(SUM(hashtext(concat_ws('|', Transactions_Id, Date, Total_Amount, Payees_Id, Description,
                              COALESCE(Reconciled, FALSE), COALESCE(Is_Draft, FALSE)))::bigint), 0)
                       FROM Transactions WHERE Date >= %s AND (Accounts_Id = ANY(%s) OR Transactions_Id IN
                            (SELECT Transactions_Id FROM Investments WHERE Accounts_Id = ANY(%s) AND Date >= %s))""",
                    (since, account_ids, account_ids, since))        # a trade's cash side can be in another account
        tx = cur.fetchone()
        cur.execute("""SELECT COUNT(*), COALESCE(SUM(hashtext(concat_ws('|', Investments_Id, Date, Action, Quantity, Price_Per_Share, Commission,
                              Total_Amount_AccCur, Booked_Cash_AccCur, Securities_Id, Transactions_Id, Description))::bigint), 0)
                       FROM Investments WHERE Accounts_Id = ANY(%s) AND Date >= %s""", (account_ids, since))
        inv = cur.fetchone()
    return hashlib.sha1(json.dumps([str(x) for x in (*tx, *inv)] + [extra], default=str).encode()).hexdigest()


def _item_id(*parts) -> str:
    return hashlib.sha1("|".join(str(p) for p in parts).encode()).hexdigest()[:14]


def bank_items(rows: list[dict]) -> list[dict]:
    """What is left to do in a matched statement (data/bank_match.py): {id, kind, date}. A transaction already reconciled is
    settled, whatever its status, and Oikos's own extra transactions are not the bank's news."""
    out, seen = [], {}
    for r in rows:
        if r.get("source") == "oikos":
            continue
        # two equal payments on one day are two items
        key = (r["date"], r["amount"], r.get("description") or "")
        seen[key] = n = seen.get(key, 0) + 1
        if r["status"] == "new":
            kind = "import"
        elif r.get("already_reconciled"):
            continue
        elif r.get("split_member"):
            continue
        elif r["status"] in ("matched", "split") or (r["status"] == "combined" and r["same_total"]):
            kind = "reconcile"
        else:                                    # a few cents off, another date, or a possible duplicate
            kind = "update"
        out.append({"id": _item_id(*key, n), "kind": kind, "date": r["date"]})
    return out


def _evaluate_bank(account_id: int, raw: dict, window: float, tol: float) -> list[dict]:
    from data.bank_match import match_statement
    with get_db() as conn:
        res = match_statement(conn.cursor(), account_id, raw["rows"], window, tol)
    return bank_items(res["rows"])


def _evaluate_broker(imp: str, cfg: dict, raw: dict) -> list[dict]:
    """The preview's own comparison (the same functions the importer's page uses), done on the stored records."""
    since = raw["from"]
    recs = [r for r in raw["inv"] if str(r["date"])[:10] >= since]
    txs = [r for r in raw["tx"] if str(r["date"])[:10] >= since]
    if imp == "saxo":
        from data import saxo_connector as sx
        amap = cfg["account_map"]
        recs = [r for r in recs if amap.get(r.get("account_id_str"))]
        txs = [r for r in txs if amap.get(r.get("account_id_str"))]
        exists = sx.check_existing_records(recs, amap)
        fuzzy = sx.check_fuzzy_duplicates(recs, amap)
        ch_exists, ch_fuzzy = sx.check_charge_records(txs, amap)
        status_inv = status_tx = (exists | ch_exists, fuzzy | ch_fuzzy)
        accounts = sorted(set(amap.values()))
        review = {"broker": "saxo", "inv_account_ids": accounts}
        all_recs, cash_recs = recs + txs, []     # Saxo's charges are investments in Oikos, as on its page
    else:
        from importlib import import_module
        mod = import_module({"ib": "data.ib_flex_connector", "coinbase": "data.coinbase_connector", "cryptocom": "data.cryptocom_connector"}[imp])
        if imp == "ib" and cfg["exclude_fx_spot"]:
            recs = [r for r in recs if not mod.is_fx_spot_record(r)]
        acc, cash = cfg["account_id"], cfg["cash_account_id"]
        ex_i, ex_t = mod.check_existing_records(recs, txs, acc, cash_account_id=cash)
        fz_i, fz_t = mod.check_fuzzy_duplicates(recs, txs, acc, cash_account_id=cash)
        if imp != "ib":                          # their CashIn / CashOut records are looked up in the cash account
            ex_i, fz_i = ex_i | ex_t, fz_i | fz_t
        status_inv, status_tx = (ex_i, fz_i), (ex_t, fz_t)
        review = {"broker": "ib", "inv_account_ids": [acc], "cash_account_id": cash, "statement_to": raw.get("statement_to")}
        all_recs, cash_recs = recs, txs

    def account_of(r) -> int:
        return cfg["account_map"][r["account_id_str"]] if imp == "saxo" else cfg["account_id"]

    out: list[dict] = []
    found: set[str] = set()                      # records the review found in Oikos: linked or corrected, never imported again
    if imp in ("ib", "saxo") and all_recs:
        from api.routers.bank_router import broker_reconcile
        marked = [{**r, "status": "exists" if r["desc"] in status_inv[0] else "new"} for r in all_recs]
        res = broker_reconcile({**review, "records": marked, "tx_records": cash_recs, "broker_cash": {}, "date_from": since,
                                "date_to": None if imp == "ib" else str(date.today()), "live_cash": False})
        by_desc = {r["desc"]: r for r in all_recs}
        for r in res["rows"]:
            if r["kind"] == "amount_diff":
                found.update(r["descs"])
                if r["can_update"]:
                    out.append({"id": _item_id("amount", r["inv_id"], r["broker_amount"]), "kind": "update", "date": r["date"],
                                "acc": account_of(by_desc[r["descs"][0]])})
            elif r["kind"] == "oikos_link":
                found.add(r["link_desc"])
                out.append({"id": _item_id("link", r["link_desc"]), "kind": "update", "date": r["date"], "acc": account_of(by_desc[r["link_desc"]])})
        found.update(res["tx_matches"])
        accs = _accounts_of_tx([r["tx_id"] for r in res["reconcile"]]) if imp == "saxo" else {}
        for r in res["reconcile"]:
            out.append({"id": _item_id("rec", r["tx_id"]), "kind": "reconcile", "date": str(r["label"])[:10],
                        "acc": accs.get(r["tx_id"], review["inv_account_ids"][0])})
    for group, (exists, fuzzy) in ((all_recs, status_inv), (cash_recs, status_tx)) if imp in ("ib", "saxo") else ((recs, status_inv), (txs, status_tx)):
        # a likely duplicate is for the user to look at: as in a bank's rows, it counts as an update
        out += [{"id": _item_id("new", r["desc"]), "kind": "update" if r["desc"] in fuzzy else "import", "date": str(r["date"])[:10], "acc": account_of(r)}
                for r in group if r["desc"] not in exists and r["desc"] not in found]
    return out


def _accounts_of_tx(tx_ids: list[int]) -> dict[int, int]:
    """The investment account whose trade a cash transaction belongs to."""
    if not tx_ids:
        return {}
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Transactions_Id, MIN(Accounts_Id) FROM Investments WHERE Transactions_Id = ANY(%s) GROUP BY 1", (tx_ids,))
        return dict(cur.fetchall())


def _broker_accounts(imp: str, cfg: dict) -> list[int]:
    if imp == "saxo":
        return sorted(set(cfg["account_map"].values()))
    return [a for a in (cfg["account_id"], cfg["cash_account_id"]) if a]


def _pending(row: dict, cfg: dict | None, window: float, tol: float) -> list[dict]:
    """The row's items, compared again only when the accounts changed since the last time."""
    raw = row["raw"]
    if not raw:
        return []
    imp = row["importer"]
    accounts = [row["accounts_id"]] if imp == "eb" else _broker_accounts(imp, cfg)
    since = str(date.fromisoformat(raw["from"]) - timedelta(days=60))
    extra = [window, tol] if imp == "eb" else [imp, accounts, cfg.get("exclude_fx_spot")]
    sig = _signature(accounts, since, [str(row["raw_at"]), *extra])
    if sig == row["signature"] and row["items"] is not None:
        return row["items"]
    items = _evaluate_bank(row["accounts_id"], raw, window, tol) if imp == "eb" else _evaluate_broker(imp, cfg, raw)
    _save(row["target"], imp, row["accounts_id"], items=items, signature=sig)
    return items


# ── Checking ────────────────────────────────────────────────────────────────

def _error_text(e: Exception) -> str:
    return " ".join(str(getattr(e, "detail", None) or e or type(e).__name__).split())[:400]


def _check_eb(cfg: dict, targets: list[dict], rows: dict[str, dict]) -> None:
    from data import enablebanking as eb
    since = date.today() - timedelta(days=cfg["days"])
    for a in targets:
        t = f"eb:{a['id']}"
        if a["expired"]:
            _failed(t, "eb", a["id"], rows.get(t), "expired", f"{a['bank']}: access expired, connect the bank again")
            continue
        try:
            sent = eb.transactions(a["uid"], since, date.today(), a["invert"])
            _answered(t, "eb", a["id"], {"from": str(since), "rows": sent} if sent else None)
        except Exception as e:
            _failed(t, "eb", a["id"], rows.get(t), "error", _error_text(e))


def _fetch_broker(imp: str, conf: dict, since: date) -> dict:
    from api.routers import bank_router as br
    d0, d1 = str(since), str(date.today())
    if imp == "ib":
        # the day's statement, shared with the importer's page: whoever asks first fetches it
        from data.ib_flex_connector import parse_flex_xml
        inv, tx, meta = parse_flex_xml(br.ib_flex_fetch({"token": conf["token"], "query_id": conf["query_id"]})["xml"])
        return {"from": d0, "inv": [r for r in inv if str(r["date"])[:10] >= d0], "tx": [r for r in tx if str(r["date"])[:10] >= d0],
                "statement_to": str((meta or {}).get("to_date") or "")[:10] or None}
    if imp == "saxo":
        from data.saxo_connector import fetch_accounts, fetch_client_key
        from data.saxo_session import ensure_access_token
        tok = ensure_access_token()
        sim = bool(tok.get("use_sim"))
        accs = [{**a, "app_account_id": conf["account_map"].get(a["AccountId"])} for a in fetch_accounts(tok["access_token"], use_sim=sim)]
        d = br.saxo_fetch_trades({"access_token": tok["access_token"], "client_key": fetch_client_key(tok["access_token"], use_sim=sim),
                                  "saxo_accounts": accs, "date_from": d0, "date_to": d1, "use_sim": sim})
        return {"from": d0, "inv": d["inv_records"], "tx": d["charge_records"]}
    fetch = br.coinbase_fetch if imp == "coinbase" else br.cryptocom_fetch
    d = fetch({**conf, "date_from": d0, "date_to": d1})
    return {"from": d0, "inv": d["inv_records"], "tx": d["tx_records"]}


def _check_broker(imp: str, cfg: dict, rows: dict[str, dict]) -> None:
    from data.saxo_session import SaxoNotConnected
    conf = _broker_config(imp)
    if not conf:
        return
    acc = _broker_accounts(imp, conf)[0]
    try:
        # A broker lists every record of the period each time, and an error is an error: an empty list is a real answer.
        _answered(imp, imp, acc, _fetch_broker(imp, conf, date.today() - timedelta(days=cfg["days"])))
    except SaxoNotConnected as e:
        _failed(imp, imp, acc, rows.get(imp), "expired", str(e))
    except Exception as e:
        _failed(imp, imp, acc, rows.get(imp), "error", _error_text(e))


def last_slot(every_hours: int, at: str, now: datetime) -> datetime:
    """The latest scheduled time not after now: `at`, and every N hours from it, the same times each day."""
    h, m = (int(x) for x in at.split(":"))
    start = now.replace(hour=h, minute=m, second=0, microsecond=0) - timedelta(days=1)
    return start + timedelta(hours=every_hours) * ((now - start) // timedelta(hours=every_hours))


def _local(ts) -> datetime | None:
    return ts.astimezone().replace(tzinfo=None) if ts else None


def run(importer: str | None = None, only_due: bool = False, psu: tuple | None = None) -> list[str]:
    """Check the importers that are on (or one of them): all their accounts, or only those whose time has come.
    psu: the (address, browser) of the user who asked for it, so that the banks do not count it as a background read.
    -> the names of the importers checked."""
    from data import enablebanking as eb
    cfg, now, done = settings(), datetime.now(), []
    for n, imp in enumerate(IMPORTERS):
        c = cfg[imp]
        if (importer and imp != importer) or not c["enabled"]:
            continue
        conn = get_connection()                  # a session-level lock lives as long as this connection
        cur = conn.cursor()
        locked = False
        try:
            cur.execute("SELECT pg_try_advisory_lock(%s)", (_LOCK_KEY + n,))
            locked = cur.fetchone()[0]
            conn.commit()                        # not left idle in a transaction while the bank answers
            if not locked:
                continue
            rows, slot = _load(), last_slot(c["every_hours"], c["at"], now)

            def due(target: str) -> bool:
                checked = _local((rows.get(target) or {}).get("checked_at"))
                return not only_due or checked is None or checked < slot

            if imp == "eb":
                targets = [a for a in _eb_accounts() if a["id"] not in c["exclude"] and due(f"eb:{a['id']}")]
                if targets:
                    with eb.psu_present(*(psu or (None, None))):
                        _check_eb(c, targets, rows)
                    done.append(IMPORTERS[imp]["name"])
            elif _broker_config(imp) and due(imp):
                _check_broker(imp, c, rows)
                done.append(IMPORTERS[imp]["name"])
        finally:
            try:
                if locked:
                    cur.execute("SELECT pg_advisory_unlock(%s)", (_LOCK_KEY + n,))
                    conn.commit()
            finally:
                cur.close()
                conn.close()
    return done


def summary(names: list[str]) -> tuple[bool, str]:
    """(ok, message) of the importers just checked, for the scheduler's job list."""
    ids = {i for i, d in IMPORTERS.items() if d["name"] in names}
    rows = [r for r in _load().values() if r["importer"] in ids]
    bad = sorted({r["message"] for r in rows if r["status"] in ("error", "expired") and r["message"]})
    ok = [r for r in rows if r["status"] not in ("error", "expired")]
    return bool(ok) or not bad, f"{', '.join(names)}: {len(ok)} read" + (f", {len(rows) - len(ok)} failed: " + "; ".join(bad[:3]) if bad else "")


def start(importer: str, psu: tuple | None = None) -> bool:
    """`run` one importer in the background (Check now). False when it is already being checked from here."""
    if importer in _running:
        return False
    _running.add(importer)

    def work():
        try:
            with joblog.run("import_checks", "from Importers → Background Checks"):
                names = run(importer, psu=psu)
                log.info("Import checks: %s", summary(names)[1] if names else "nothing read")
            pending()                            # so the page shows the result, not only that it was read
        except Exception as e:
            log.warning("Import check of %s failed: %s", importer, e)
        finally:
            _running.discard(importer)
    threading.Thread(target=work, name=f"import-check-{importer}", daemon=True).start()
    return True


# ── Results: the settings page and the alerts ───────────────────────────────

def pending() -> list[dict]:
    """The stored checks of the importers and accounts that are on, each with its current items:
    [{target, importer, accounts_id, bank, status, message, items, …}]"""
    cfg, rows = settings(), _load()
    window, tol = _day_window()
    banks = {f"eb:{a['id']}": a for a in _eb_accounts()} if cfg["eb"]["enabled"] else {}
    out = []
    for t, row in rows.items():
        imp = row["importer"]
        if imp not in IMPORTERS or not cfg[imp]["enabled"]:
            continue
        conf = None
        if imp == "eb":
            if t not in banks or row["accounts_id"] in cfg["eb"]["exclude"]:
                continue
        else:
            conf = _broker_config(imp)
            if not conf:
                continue
        try:
            items = _pending(row, conf, window, tol)
        except Exception as e:
            log.warning("Import check of %s could not be compared: %s", t, _error_text(e))
            items = row["items"] or []
        out.append({**row, "raw": None, "bank": banks[t]["bank"] if imp == "eb" else IMPORTERS[imp]["name"],
                    "expired": imp == "eb" and banks[t]["expired"], "items": items})
    return out


def _counts(items: list[dict]) -> dict:
    return {k: sum(1 for i in items if i["kind"] == k) for k in KINDS}


def status() -> dict:
    """Everything the Background Checks page shows. No tokens or keys."""
    cfg, by_target = settings(), {r["target"]: r for r in pending()}
    banks = _eb_accounts()

    def result(t: str) -> dict:
        r = by_target.get(t)
        if not r:
            return {"checked_at": None, "status": None, "message": None, "counts": None}
        return {"checked_at": r["checked_at"].isoformat() if r["checked_at"] else None, "status": r["status"], "message": r["message"],
                "counts": _counts(r["items"]) if r["raw_at"] else None}

    out = []
    for i, d in enumerate(IMPORTERS.items()):
        imp, info = d
        connected = bool(banks) if imp == "eb" else _broker_config(imp) is not None
        out.append({"id": imp, "name": info["name"], "choices": list(info["choices"]), "connected": connected, "running": imp in _running, **cfg[imp],
                    **({"accounts": [{"id": a["id"], "name": a["name"], "bank": a["bank"], "expired": a["expired"], **result(f"eb:{a['id']}")} for a in banks]}
                       if imp == "eb" else result(imp))})
    return {"kinds": cfg["kinds"], "importers": out, "max_days": MAX_DAYS}


def _names(ids: set[int]) -> dict[int, str]:
    if not ids:
        return {}
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Accounts_Id, Accounts_Name FROM Accounts WHERE Accounts_Id = ANY(%s)", (list(ids),))
        return dict(cur.fetchall())


def next_state(state: dict | None, ids: set[str]) -> dict:
    """The alert's state after seeing these items: a new batch only when one was never seen before."""
    state = state or {"batch": 0, "seen": []}
    new = ids - set(state["seen"])
    if not new:
        return state
    return {"batch": state["batch"] + 1, "seen": (state["seen"] + sorted(new))[-2000:]}


def _token_refused(message: str | None) -> bool:
    m = (message or "").lower()
    return "token" in m and "paused" not in m and any(w in m for w in ("expired", "invalid", "not recognised", "exceeded"))


def get_alerts() -> list[dict]:
    """One alert per account with something to do, and one per bank or broker that cannot be read. For the admin, who imports:
    a restricted user's request sees only their own accounts, and a comparison made with those would be stored for all."""
    from api.access import scope_now
    if scope_now() is not None:
        return []
    kinds = {k for k, on in settings()["kinds"].items() if on}
    checks = pending()
    alerts, found = [], []
    for c in checks:
        by_acc: dict[int, list[dict]] = {}
        for i in c["items"]:
            if i["kind"] in kinds:
                by_acc.setdefault(int(i.get("acc") or c["accounts_id"]), []).append(i)
        state, changed = dict(c["alert_state"] or {}), False
        for acc, items in by_acc.items():
            old = state.get(str(acc))
            new = next_state(old, {i["id"] for i in items})
            if new is not old:
                state[str(acc)], changed = new, True
            found.append((c, acc, items, new["batch"]))
        if changed:
            _save(c["target"], c["importer"], c["accounts_id"], alert_state=state)
    names = _names({acc for _, acc, _, _ in found})
    for c, acc, items, batch in found:
        n = _counts(items)
        what = ", ".join(f"{n[k]} to {k}" for k in KINDS if n[k])
        alerts.append({"level": "info", "type": "import_pending", "key": f"import_pending:{c['target']}:{acc}:{batch}", "accounts_id": acc,
                       "message": f"📥 **{names.get(acc, c['bank'])}** ({c['bank']}): {what}.",
                       "link": f"/importers?account={acc}&importer={c['importer']}&from={min(i['date'] for i in items)}"})
    # Problems: a login or consent that ran out at once, anything else when it keeps failing.
    now, bad = datetime.now().astimezone(), {}
    for c in checks:
        login = c["expired"] or c["status"] == "expired" or (c["importer"] == "ib" and c["status"] == "error" and _token_refused(c["message"]))
        failing = c["status"] == "error" and c["fail_count"] >= 2 and c["failing_since"] and now - c["failing_since"] >= FAILING_AFTER
        if login or failing:
            bad.setdefault((c["importer"], c["bank"], bool(login)), []).append(c)
    for (imp, bank, login), cs in bad.items():
        if login:
            text = {"eb": "the access you gave has expired. Connect the bank again in Importers → Enable Banking.",
                    "saxo": "the login has expired. Connect again in Importers → Saxo Bank.",
                    "ib": f"the token was refused ({cs[0]['message']}). Enter a new one in Importers → Interactive Brokers."}.get(imp, str(cs[0]["message"]))
        else:
            many = f" for {len(cs)} accounts" if len(cs) > 1 else ""
            since = min(c["failing_since"] for c in cs).astimezone()
            text = f"the background check{many} has been failing since {since.day} {since:%b}: {cs[0]['message']}"
        alerts.append({"level": "warning", "type": "import_problem", "key": f"import_problem:{imp}:{bank}:{'login' if login else 'error'}",
                       "message": f"🔌 **{bank}** — {text}", "link": f"/importers?importer={imp}-setup"})
    return alerts
