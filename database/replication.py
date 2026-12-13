"""Postgres streaming replication: its status for Tools → Database → Replication, and the
alerts it raises (group "system" — database/alert_groups.py).

On the primary, each physical replication slot is a standby that should be following it:
pg_stat_replication has its connection (state, how far behind it is) and pg_replication_slots
says whether the slot is in use and how much WAL it still keeps for it. A database with no
physical slot and no replication connection has no replication set up, and raises nothing.

When Oikos runs on the standby itself (after copying it there, before a failover), the database
is in recovery and pg_stat_wal_receiver shows the stream from the primary instead.

The connection needs to see other sessions' replication details: a superuser, or a role with
pg_monitor; without it the addresses and lag come back empty and the page says so.
"""
from __future__ import annotations

from datetime import datetime, timezone

from database.connection import get_connection

INACTIVE_ALERT_MINUTES = 30     # a standby restarting (nightly updates) is back well within this
LAG_ALERT_SECONDS = 3600


def _rows(cur, sql: str) -> list[dict]:
    cur.execute(sql)
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _iso(v):
    return v.isoformat() if isinstance(v, datetime) else v


def _secs(v):
    return round(v.total_seconds(), 1) if v is not None else None


def get_replication_status() -> dict:
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("""SELECT pg_is_in_recovery(), current_setting('wal_level'),
                                  current_setting('max_wal_senders'), current_setting('max_slot_wal_keep_size'),
                                  pg_has_role(current_user, 'pg_monitor', 'USAGE'),
                                  (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)""")
            in_recovery, wal_level, max_senders, keep_size, monitor, superuser = cur.fetchone()
            out = {
                "role": "standby" if in_recovery else "primary",
                "wal_level": wal_level, "max_wal_senders": int(max_senders), "max_slot_wal_keep_size": keep_size,
                "can_see_details": bool(monitor or superuser),
                "checked_at": datetime.now(timezone.utc).isoformat(),
                "replicas": [], "slots": [], "receiver": None,
            }
            if in_recovery:
                rec = _rows(cur, """
                    SELECT status, sender_host, sender_port, slot_name,
                           pg_last_wal_receive_lsn()::text AS receive_lsn, pg_last_wal_replay_lsn()::text AS replay_lsn,
                           pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::bigint AS replay_gap_bytes,
                           pg_last_xact_replay_timestamp() AS last_replayed_at,
                           last_msg_receipt_time
                    FROM pg_stat_wal_receiver""")
                if rec:
                    r = rec[0]
                    out["receiver"] = {k: _iso(v) for k, v in r.items()}
                else:
                    cur.execute("SELECT pg_last_xact_replay_timestamp()")
                    out["receiver"] = {"status": "not connected", "last_replayed_at": _iso(cur.fetchone()[0])}
                out["configured"] = True
            else:
                reps = _rows(cur, """
                    SELECT application_name, client_addr::text AS client_addr, state, sync_state,
                           backend_start, reply_time, write_lag, flush_lag, replay_lag,
                           pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint AS behind_bytes
                    FROM pg_stat_replication ORDER BY application_name""")
                out["replicas"] = [{**{k: _iso(v) for k, v in r.items() if not k.endswith("_lag")},
                                    "write_lag_s": _secs(r["write_lag"]), "flush_lag_s": _secs(r["flush_lag"]),
                                    "replay_lag_s": _secs(r["replay_lag"])} for r in reps]
                slots = _rows(cur, """
                    SELECT slot_name, active, wal_status, inactive_since,
                           pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS retained_bytes,
                           safe_wal_size
                    FROM pg_replication_slots WHERE slot_type = 'physical' ORDER BY slot_name""")
                out["slots"] = [{k: _iso(v) for k, v in s.items()} for s in slots]
                out["configured"] = bool(slots or reps)
    finally:
        conn.close()
    out["problems"] = _problems(out)
    return out


def _problems(st: dict) -> list[dict]:
    """What is wrong, each {level, kind, message, key}; the key names the episode (a slot
    inactive since a given time), so a dismissed alert comes back only when it happens again."""
    out = []
    if not st.get("configured"):
        return out
    now = datetime.now(timezone.utc)
    if st["role"] == "standby":
        r = st["receiver"] or {}
        if r.get("status") != "streaming":
            out.append({"level": "error", "kind": "receiver",
                        "message": f"This database is a standby but is not receiving from the primary (status: {r.get('status') or 'none'}).",
                        "key": "receiver"})
        return out
    by_slot = {}
    for s in st["slots"]:
        name = s["slot_name"]
        by_slot[name] = s
        if s["wal_status"] == "lost":
            out.append({"level": "error", "kind": "lost", "key": f"{name}:lost",
                        "message": f"The standby on slot **{name}** fell too far behind: the changes it needs are gone, so it "
                                   "cannot catch up and must be seeded again from a fresh base backup."})
        elif s["wal_status"] == "unreserved":
            out.append({"level": "warning", "kind": "unreserved", "key": f"{name}:unreserved",
                        "message": f"The standby on slot **{name}** is so far behind that the changes kept for it are about to "
                                   f"pass the {st['max_slot_wal_keep_size']} limit; past it, it must be seeded again."})
        if not s["active"] and s.get("inactive_since"):
            since = datetime.fromisoformat(s["inactive_since"])
            mins = (now - since).total_seconds() / 60
            if mins >= INACTIVE_ALERT_MINUTES:
                kept = s.get("retained_bytes") or 0
                out.append({"level": "error" if mins >= 24 * 60 else "warning", "kind": "inactive",
                            "key": f"{name}:inactive:{since.strftime('%Y-%m-%dT%H:%M')}",
                            "message": f"The standby on slot **{name}** has not been connected since "
                                       f"{since.astimezone().strftime('%d %b %H:%M')} ({_ago(mins)}). It catches up by itself "
                                       f"when it is back, while the primary keeps its changes ({_size(kept)} so far)."})
    for r in st["replicas"]:
        who = r.get("client_addr") or r.get("application_name") or "a standby"
        if r.get("state") not in ("streaming", None):
            out.append({"level": "warning", "kind": "state", "key": f"{who}:state:{r['state']}",
                        "message": f"The standby **{who}** is connected but {r['state']}, not streaming."})
        lag = r.get("replay_lag_s")
        if lag is not None and lag > LAG_ALERT_SECONDS:
            out.append({"level": "warning", "kind": "lag", "key": f"{who}:lag",
                        "message": f"The standby **{who}** is {_ago(lag / 60)} behind in applying changes."})
    return out


def _ago(mins: float) -> str:
    if mins < 90:
        return f"{int(mins)} min"
    if mins < 48 * 60:
        return f"{mins / 60:.0f} hours"
    return f"{mins / 1440:.0f} days"


def _size(b: int) -> str:
    for unit in ("bytes", "kB", "MB", "GB"):
        if b < 1024 or unit == "GB":
            return f"{b:,.0f} {unit}" if unit == "bytes" else f"{b:,.1f} {unit}"
        b /= 1024
    return f"{b} GB"


def get_replication_alerts() -> list[dict]:
    """The problems as Dashboard alerts (type db_replication, group system)."""
    st = get_replication_status()
    return [{"level": p["level"], "type": "db_replication", "group": "system",
             "key": f"db_replication:{p['key']}", "message": f"🗄️ Database replication: {p['message']}"}
            for p in st["problems"]]
