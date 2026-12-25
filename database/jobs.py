"""The result of each scheduled task (Scheduler_Jobs), and the Dashboard alert when one fails."""
from __future__ import annotations

import logging
import re

from database.connection import get_connection, get_db
from data.redact import redact_secrets

log = logging.getLogger(__name__)
_INTERVAL = re.compile(r"every\s+\d+\s*min", re.I)
_RARE = re.compile(r"day\s+at|of\s+month|january", re.I)          # 'Sunday at …', '5th of month at …'
FREQUENT_FAILING_MIN = 30


def ensure_columns(cur) -> None:
    cur.execute("SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'scheduler_jobs' AND column_name IN ('fail_count', 'failing_since')")
    if cur.fetchone()[0] < 2:                                     # only once: ALTER waits for every reader of the table
        cur.execute("ALTER TABLE Scheduler_Jobs ADD COLUMN IF NOT EXISTS Fail_Count INTEGER NOT NULL DEFAULT 0")
        cur.execute("ALTER TABLE Scheduler_Jobs ADD COLUMN IF NOT EXISTS Failing_Since TIMESTAMPTZ")


def record(job_id: str, status: str, message: str = "") -> None:
    """Write a run's result. Never raises: a task must not fail because its result could not be written."""
    try:
        conn = get_connection()
        try:
            with conn.cursor() as cur:
                ensure_columns(cur)
                failed = status == "error"
                cur.execute("""
                    INSERT INTO Scheduler_Jobs AS j (job_id, name, last_run, last_status, last_message, Fail_Count, Failing_Since)
                    VALUES (%(id)s, %(id)s, NOW(), %(st)s, %(msg)s, %(f)s::int, CASE WHEN %(f)s THEN NOW() END)
                    ON CONFLICT (job_id) DO UPDATE
                        SET last_run = NOW(), last_status = EXCLUDED.last_status, last_message = EXCLUDED.last_message,
                            Fail_Count = CASE WHEN %(f)s THEN j.Fail_Count + 1 ELSE 0 END,
                            Failing_Since = CASE WHEN %(f)s THEN COALESCE(j.Failing_Since, NOW()) END
                """, {"id": job_id, "st": status, "msg": redact_secrets(message)[:4000], "f": failed})
            conn.commit()
        finally:
            conn.close()
    except Exception as exc:
        log.warning("Could not record job status for '%s': %s", job_id, exc)


def get_alerts() -> list[dict]:
    """A warning for every task whose last run failed. One that runs every few minutes must have failed at least twice, for half an
    hour: a single miss puts itself right. Dismissing one silences it until the task works again and fails anew, or, for a task
    that runs weekly or less often, until its next failed run."""
    from api.access import scope_now
    if scope_now() is not None:
        return []
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT to_regclass('scheduler_jobs')")
        if cur.fetchone()[0] is None:
            return []
        cur.execute("""SELECT COUNT(*) FROM information_schema.columns WHERE table_name = 'scheduler_jobs' AND column_name IN ('fail_count', 'failing_since')""")
        if cur.fetchone()[0] < 2:
            return []
        cur.execute("""SELECT job_id, name, COALESCE(schedule, ''), COALESCE(last_message, ''), last_run, COALESCE(Failing_Since, last_run), Fail_Count,
                              EXTRACT(EPOCH FROM NOW() - COALESCE(Failing_Since, last_run)) / 60
                       FROM Scheduler_Jobs WHERE enabled AND last_status = 'error' ORDER BY last_run DESC""")
        rows = cur.fetchall()
        # A bank or broker that cannot be read has its own alert, in Imports.
        own = False
        if any(r[0] == "import_checks" for r in rows):
            cur.execute("SELECT to_regclass('import_checks')")
            if cur.fetchone()[0] is not None:
                cur.execute("SELECT EXISTS (SELECT 1 FROM Import_Checks WHERE Fail_Count > 0)")
                own = cur.fetchone()[0]
    out = []
    for job_id, name, schedule, message, last_run, since, fails, minutes in rows:
        if job_id == "import_checks" and own:
            continue
        if _INTERVAL.search(schedule) and (fails < 2 or float(minutes or 0) < FREQUENT_FAILING_MIN):
            continue
        event = last_run if _RARE.search(schedule) else since
        text = " ".join(message.split())
        text = text[:197].rstrip() + "…" if len(text) > 200 else text
        when = f"{last_run.astimezone():%d %b %H:%M}" if last_run else ""
        again = f", {fails} times in a row" if fails > 1 else ""
        out.append({"level": "warning", "type": "job_failed", "group": "system",
                    "key": f"job_failed:{job_id}:{event:%Y%m%d%H%M%S}" if event else f"job_failed:{job_id}",
                    "message": f"⚙️ **{name}** — the scheduled task failed on {when}{again}: {text}",
                    "link": f"/tools?log={job_id}"})
    return out
