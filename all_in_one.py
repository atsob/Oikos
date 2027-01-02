"""Oikos in one container: its own PostgreSQL, the web app (HTTPS) and the scheduler, started and watched by this script.

For NAS systems where one app is one container (the Unraid template in docker/unraid/). It is the start command of the image
atsob/oikos:all-in-one, the `allinone` target of the Dockerfile. The compose files run the same parts as three containers instead.

Everything Oikos keeps is under one folder, /data:
    postgres/   the database          backups/   Oikos's own backups       logs/   log files
    secrets/    the two-factor key, the HTTPS certificate and the database password (made on the first start)
The database listens inside the container only. Time zone: TZ (Unraid sets it), or DB_TIMEZONE.

If the database or the web app stops, the container stops too, so that Docker's restart policy starts it again cleanly; the scheduler
alone is started again on its own. On `docker stop` the web app and the scheduler end first, then the database shuts down properly.
"""
import os
import secrets
import signal
import ssl
import subprocess
import sys
import time
import urllib.request

DATA = "/data"
PGDATA = f"{DATA}/postgres"
PGBIN = "/usr/lib/postgresql/18/bin"
PG_MAJOR = "18"
PG_UID = PG_GID = 999
SOCKET_DIR = "/var/run/postgresql"
PASSWORD_FILE = f"{DATA}/secrets/db_password"
DB_USER, DB_NAME = "oikos", "Oikos"
AS_POSTGRES = ["setpriv", f"--reuid={PG_UID}", f"--regid={PG_GID}", "--clear-groups"]

stopping = False


def say(text: str) -> None:
    print(f"Oikos all-in-one: {text}", flush=True)


def fail(text: str) -> None:
    say(f"ERROR: {text}")
    sys.exit(1)


def prepare_folders() -> None:
    for name, mode in (("backups", 0o755), ("logs", 0o755), ("secrets", 0o700), ("rag", 0o755)):
        os.makedirs(f"{DATA}/{name}", mode=mode, exist_ok=True)
    for path in (PGDATA, SOCKET_DIR):
        os.makedirs(path, exist_ok=True)
        os.chown(path, PG_UID, PG_GID)
    os.chmod(PGDATA, 0o700)
    if not os.path.ismount(DATA):
        say("WARNING: no folder is mounted at /data, so everything is lost when this container is removed")


def database_password() -> tuple[str, bool]:
    """The database's password, and whether it was made just now."""
    made = not os.path.isfile(PASSWORD_FILE)
    if made:
        fd = os.open(PASSWORD_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_urlsafe(32))      # letters, digits, - and _ only
    with open(PASSWORD_FILE) as f:
        return f.read().strip(), made


def database_env(password: str) -> dict[str, str]:
    """How the parts of Oikos in this container reach its database."""
    return {"DB_HOST": "127.0.0.1", "DB_PORT": os.getenv("DB_PORT") or "5432", "DB_NAME": DB_NAME, "DB_USER": DB_USER, "DB_PASSWORD": password}


def use_own_database() -> None:
    """For a command started beside the running app (docker exec): the password is only in its file, so read it from there.
    Does nothing in the other images."""
    if not os.getenv("DB_PASSWORD") and os.path.isfile(PASSWORD_FILE):
        with open(PASSWORD_FILE) as f:
            os.environ.update(database_env(f.read().strip()))


def reset_password(password: str) -> None:
    """The database is there but its password file was lost: give it the new one, with PostgreSQL's single-user mode."""
    say(f"{PASSWORD_FILE} was missing, giving the database a new password")
    subprocess.run([*AS_POSTGRES, f"{PGBIN}/postgres", "--single", "-D", PGDATA, "postgres"], check=True, text=True,
                   input=f"ALTER USER {DB_USER} PASSWORD '{password}'\n", stdout=subprocess.DEVNULL)


def create_database(password: str) -> None:
    """The first start: an empty cluster. Made in a side folder and renamed, so an interrupted first start is simply done again."""
    version = f"{PGDATA}/PG_VERSION"
    if os.path.isfile(version):
        with open(version) as f:
            found = f.read().strip()
        if found != PG_MAJOR:
            fail(f"the database in {PGDATA} is PostgreSQL {found}, this image has {PG_MAJOR}. Go back to the image you had before")
        return
    if os.listdir(PGDATA) and not os.path.exists(f"{PGDATA}/new"):
        fail(f"{PGDATA} has files in it but no database; choose an empty folder for /data")
    say("first start, creating the database")
    subprocess.run(["rm", "-rf", f"{PGDATA}/new"], check=True)
    r, w = os.pipe()                                # the password reaches initdb through a pipe, never a command line
    os.fchown(r, PG_UID, PG_GID)
    os.write(w, password.encode() + b"\n")
    os.close(w)
    subprocess.run([*AS_POSTGRES, f"{PGBIN}/initdb", "-D", f"{PGDATA}/new", "-U", DB_USER, "-E", "UTF8", "--locale=C.UTF-8",
                    "--locale-provider=icu", "--icu-locale=und", "--auth=scram-sha-256", f"--pwfile=/dev/fd/{r}"],
                   check=True, pass_fds=[r], stdout=subprocess.DEVNULL)
    os.close(r)
    names = [n for n in os.listdir(f"{PGDATA}/new") if n != "PG_VERSION"] + ["PG_VERSION"]     # PG_VERSION last: it marks "complete"
    for n in names:
        os.rename(f"{PGDATA}/new/{n}", f"{PGDATA}/{n}")
    os.rmdir(f"{PGDATA}/new")


def start_database(port: str) -> subprocess.Popen:
    return subprocess.Popen([*AS_POSTGRES, f"{PGBIN}/postgres", "-D", PGDATA, "-p", port, "-c", "listen_addresses=127.0.0.1",
                             "-c", f"unix_socket_directories={SOCKET_DIR}", "-c", "jit=off"])


def wait_for_database(db: subprocess.Popen, password: str, port: str) -> None:
    import psycopg2
    conn = None
    for _ in range(600):                            # long enough for recovery after a power cut
        if db.poll() is not None:
            fail("the database did not start; the reason is in the lines above")
        if stopping:
            return
        try:
            conn = psycopg2.connect(host="127.0.0.1", port=port, user=DB_USER, password=password, dbname="postgres", connect_timeout=5)
            break
        except psycopg2.OperationalError as e:
            if "password authentication failed" in str(e):
                fail(f"the database does not accept the password in {PASSWORD_FILE}; delete that file and start again to get a new one")
            time.sleep(1)
    if conn is None:
        fail("the database is not answering after 10 minutes")
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (DB_NAME,))
        if not cur.fetchone():
            cur.execute(f'CREATE DATABASE "{DB_NAME}"')
    conn.close()


def web_answers(port: str) -> bool:
    try:
        ctx = ssl._create_unverified_context()      # our own self-signed certificate, on localhost
        with urllib.request.urlopen(f"https://127.0.0.1:{port}/api/health", timeout=5, context=ctx) as r:
            return r.status == 200
    except Exception:
        return False


def stop(procs: list, sig: int, seconds: int) -> None:
    procs = [p for p in procs if p and p.poll() is None]
    for p in procs:
        p.send_signal(sig)
    end = time.time() + seconds
    for p in procs:
        try:
            p.wait(max(0.1, end - time.time()))
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def main() -> None:
    def on_signal(*_):
        global stopping
        stopping = True
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    prepare_folders()
    existed = os.path.isfile(f"{PGDATA}/PG_VERSION")
    password, made = database_password()
    create_database(password)
    if existed and made:
        reset_password(password)

    db_port = os.getenv("DB_PORT") or "5432"
    web_port = os.getenv("OIKOS_HTTPS_PORT") or "8443"
    zone = os.getenv("DB_TIMEZONE") or os.getenv("TZ") or "UTC"
    env = {**os.environ, **database_env(password),
           "DB_TIMEZONE": zone, "TZ": zone, "APP_DATA_DIR": "/app", "PERSIST_DIR": f"{DATA}/rag",
           "OIKOS_WORKERS": os.getenv("OIKOS_WORKERS") or "2"}

    db = start_database(db_port)
    web = scheduler = None
    code, scheduler_from = 0, 0.0
    try:
        wait_for_database(db, password, db_port)
        if not stopping:
            web = subprocess.Popen([sys.executable, "serve_https.py"], env=env)
        ready = False
        while not stopping:
            if db.poll() is not None:
                say("the database stopped; stopping the container")
                code = 1
                break
            if web.poll() is not None:
                say("the web app stopped; stopping the container")
                code = 1
                break
            if not ready:
                ready = web_answers(web_port)       # the web app creates and updates the tables: the scheduler waits for it
                if ready:
                    say(f"ready on port {web_port}")
            elif scheduler is None or scheduler.poll() is not None:
                if time.time() - scheduler_from >= 60:
                    if scheduler is not None:
                        say("the scheduler stopped; starting it again")
                    scheduler = subprocess.Popen([sys.executable, "scheduler.py"], env=env)
                    scheduler_from = time.time()
            time.sleep(1)
    finally:
        say("stopping")
        stop([web, scheduler], signal.SIGTERM, 4)
        stop([db], signal.SIGINT, 60)               # SIGINT = PostgreSQL's fast shutdown: open work is rolled back, data is written out
    sys.exit(code)


if __name__ == "__main__":
    main()
