"""One log file per scheduled task, next to app.log and scheduler.log: logs/jobs/<job>.<app|scheduler>.log.

While a task runs (`with run(job_id):`) every log line it writes, also from the thread pools it starts, goes to its own file as
well as to the usual log, between a "Run started" and a "Run ended" line. The Log Viewer reads them back with `read`.
"""
import contextlib
import contextvars
import logging
import os
import re
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor

from config.logfile import log_dir
from data.redact import redact_secrets

MAX_BYTES = 1_000_000                      # per file; one older file is kept
STARTED, ENDED = "▶ Run started", "■ Run ended"
_JOB: contextvars.ContextVar[dict | None] = contextvars.ContextVar("oikos_job", default=None)
_STAMP = re.compile(r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3} ")
_LEVEL = re.compile(r"^\S+ \S+ ([A-Z]+) ")
_handler: "_JobHandler | None" = None


def valid_id(job_id: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z0-9_-]{1,80}", job_id or ""))


def _path(job_id: str, tag: str) -> str:
    return os.path.join(log_dir(), "jobs", f"{job_id}.{tag}.log")


class _JobHandler(logging.Handler):
    def __init__(self, tag: str):
        super().__init__()
        self.tag = tag
        self.setFormatter(logging.Formatter(f"%(asctime)s %(levelname)s [{tag}] %(message)s"))

    def emit(self, record):
        job = _JOB.get()
        if job:
            try:
                with self.lock:
                    if job["start"]:                       # the start line comes with the first thing the task says
                        self.write(job["id"], job["start"])
                        job["start"] = None
                    self.write(job["id"], self.format(record))
            except Exception:                              # a full disk must not stop the task
                pass

    def write(self, job: str, text: str) -> None:
        path = _path(job, self.tag)
        with self.lock:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            if os.path.exists(path) and os.path.getsize(path) > MAX_BYTES:
                os.replace(path, path + ".1")
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(redact_secrets(text) + "\n")


def install(tag: str) -> None:
    """Start writing the files in this process. tag = 'app' or 'scheduler'."""
    global _handler
    if _handler is not None:
        return
    _handler = _JobHandler(tag)
    logging.getLogger().addHandler(_handler)
    submit = ThreadPoolExecutor.submit

    def submit_with_job(self, fn, /, *args, **kwargs):     # a pool's threads do not know which task they work for
        job = _JOB.get()
        return submit(self, _as_job, job, fn, *args, **kwargs) if job else submit(self, fn, *args, **kwargs)
    ThreadPoolExecutor.submit = submit_with_job


def _as_job(job, fn, /, *args, **kwargs):
    token = _JOB.set(job)
    try:
        return fn(*args, **kwargs)
    finally:
        _JOB.reset(token)


def as_job(fn):
    """fn for another thread, with its log lines going to the file of the task that runs now."""
    job = _JOB.get()
    return lambda: _as_job(job, fn)


@contextlib.contextmanager
def run(job_id: str, how: str = ""):
    """The task's run. Started by the schedule, one with nothing to say leaves no trace: some look for work every few minutes."""
    log = logging.getLogger("oikos.jobs")

    def line(text):
        return _handler.format(log.makeRecord(log.name, logging.INFO, "", 0, text, None, None)) if _handler else ""
    job = {"id": job_id, "start": line(f"{STARTED} {how or 'by the schedule'}")}
    token = _JOB.set(job)
    if how and _handler:
        with contextlib.suppress(Exception):
            _handler.write(job_id, job["start"])
            job["start"] = None
    end = ENDED
    try:
        yield
    except BaseException as e:
        if _handler and job["start"]:
            with contextlib.suppress(Exception):
                _handler.write(job_id, job["start"])
                job["start"] = None
        end = f"{ENDED} with an error: {e}"
        raise
    finally:
        _JOB.reset(token)
        if _handler and not job["start"]:
            with contextlib.suppress(Exception):
                _handler.write(job_id, line(end))


def _entries(path: str) -> list[str]:
    """The file's entries: a line with a time, and the lines without one that follow it (a traceback)."""
    out: list[str] = []
    for p in (path + ".1", path):
        try:
            with open(p, encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if out and not _STAMP.match(line):
                        out[-1] += line
                    else:
                        out.append(line)
        except OSError:
            continue
    return out


def _minutes_ago(entry: str) -> float:
    try:
        return (datetime.now() - datetime.strptime(entry[:19], "%Y-%m-%d %H:%M:%S")).total_seconds() / 60
    except ValueError:
        return 1e9


def read(job_id: str, last_run: bool = True, levels: list[str] | None = None, search: str = "", lines: int = 2000) -> dict:
    """The task's log, its last run only or everything kept. {text, lines, runs, more, running}"""
    per_file = [_entries(_path(job_id, tag)) for tag in ("scheduler", "app")]
    runs = sum(STARTED in e for f in per_file for e in f)

    def tail(f):
        at = next((i for i in range(len(f) - 1, -1, -1) if STARTED in f[i]), None)
        return f[at:] if at is not None else f
    # a run is in one file: the scheduler's, or the app's when started by hand
    last = max((tail(f) for f in per_file if f), key=lambda f: f[0][:23], default=[])
    running = bool(last) and not any(ENDED in e for e in last) and _minutes_ago(last[-1]) < 15      # a run cut off by a restart never ends
    if last_run:
        entries = last
    else:
        entries = sorted((e for f in per_file for e in f), key=lambda e: e[:23])
    if levels:
        entries = [e for e in entries if (m := _LEVEL.match(e)) and m[1] in levels]
    if search:
        entries = [e for e in entries if search.lower() in e.lower()]
    shown = entries[-max(1, min(int(lines), 50_000)):]
    return {"text": "".join(shown), "lines": len(shown), "runs": runs, "more": len(entries) - len(shown), "running": running}
