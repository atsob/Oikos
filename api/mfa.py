"""Two-factor sign-in: authenticator-app codes (TOTP, RFC 6238), one-time recovery codes and trusted devices.

The authenticator secret is stored encrypted (Fernet) with a key kept in a file outside the database — in OIKOS_SECRETS_DIR
(/app/secrets, a mounted folder of its own; in the all-in-one image a part of the mounted /data) — so a copy of the database or of its backups alone does not give the secrets
away. The key file is created on first use. Two-factor is only offered while that folder is, or is inside, a real mount (or
OIKOS_SECRET_KEY is set): a key written inside the container would be lost with the next image, and every set-up with it.

Recovery codes are stored as SHA-256 hashes (random, 50 bits each — not guessable, so no slow hash is needed) and work
once. A trusted device carries a random token in its own cookie, stored hashed; it skips the code for 30 days.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import time
from datetime import datetime, timedelta, timezone

import pyotp

log = logging.getLogger(__name__)

ISSUER = "Oikos"
SECRETS_DIR = os.getenv("OIKOS_SECRETS_DIR", "/app/secrets")
KEY_FILE = os.path.join(SECRETS_DIR, "mfa.key")
PENDING_COOKIE = "oikos_mfa_pending"
TRUST_COOKIE = "oikos_trusted_device"
PENDING_MINUTES = 5
TRUST_DAYS = 30
RECOVERY_COUNT = 10

_fernet = None


def _outlives_container(folder: str) -> bool:
    """True when `folder` is on a mount: itself, or a folder above it. The all-in-one image keeps it in /data/secrets, a part of the
    mounted /data, and /app/secrets is a link to it there; ismount() is False both for a link and for a folder inside a mount, so links
    are followed first and the folders above are checked too. "/" does not count: it is the container's own, lost with the next image."""
    path = os.path.realpath(folder)
    if not os.path.isdir(path):
        return False
    while path != os.path.dirname(path):
        if os.path.ismount(path):
            return True
        path = os.path.dirname(path)
    return False


def available() -> tuple[bool, str]:
    """(two-factor can be used, why not). The key must survive a new image."""
    if os.getenv("OIKOS_SECRET_KEY"):
        return True, ""
    if not _outlives_container(SECRETS_DIR):
        if os.path.realpath(SECRETS_DIR).startswith("/data/"):        # the all-in-one image
            return False, ("Two-factor sign-in needs a place for its key that outlives the container: map a folder or a volume to "
                           "/data, or set OIKOS_SECRET_KEY. Without it, all of Oikos's data is lost with the container too.")
        return False, (f"Two-factor sign-in needs a folder of its own for its key: mount one at {SECRETS_DIR} "
                       "(see docker-compose.yml) or set OIKOS_SECRET_KEY.")
    return True, ""


def _cipher():
    global _fernet
    if _fernet is not None:
        return _fernet
    from cryptography.fernet import Fernet
    key = os.getenv("OIKOS_SECRET_KEY")
    if not key:
        ok, why = available()
        if not ok:
            raise RuntimeError(why)
        if not os.path.exists(KEY_FILE):
            # O_EXCL: of several workers starting at once only one writes the key; the others read it.
            try:
                fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as f:
                    f.write(Fernet.generate_key())
            except FileExistsError:
                pass
        for _ in range(20):
            with open(KEY_FILE, "rb") as f:
                key = f.read().strip()
            if key:
                break
            time.sleep(0.05)
    _fernet = Fernet(key if isinstance(key, bytes) else key.encode())
    return _fernet


def encrypt(secret: str) -> str:
    return _cipher().encrypt(secret.encode()).decode()


def decrypt(token: str) -> str:
    return _cipher().decrypt(token.encode()).decode()


def new_secret() -> str:
    return pyotp.random_base32()


def provisioning_uri(secret: str, username: str) -> str:
    return pyotp.TOTP(secret).provisioning_uri(name=username, issuer_name=ISSUER)


def qr_svg(uri: str) -> str:
    """The set-up QR code as an SVG (drawn here, so the secret goes nowhere but the user's own browser).
    omitsize: a viewBox instead of a fixed width and height, so the page can scale it to its box; with a fixed size the
    box cut off the code's edges and phones could not read it."""
    import io
    import segno
    buf = io.BytesIO()
    segno.make(uri, error="m").save(buf, kind="svg", scale=5, border=2, dark="#0f172a", light="#ffffff", xmldecl=False,
                                     omitsize=True)
    return buf.getvalue().decode()


def check_code(secret: str, code: str, last_step: int | None) -> int | None:
    """The time step a 6-digit code is valid for (now, or one step either side for a clock a little off), or None.
    A step at or before `last_step` was already used: a code works once."""
    code = "".join(ch for ch in str(code) if ch.isdigit())
    if len(code) != 6:
        return None
    totp = pyotp.TOTP(secret)
    now = int(time.time()) // totp.interval
    for step in (now, now - 1, now + 1):
        if last_step is not None and step <= last_step:
            continue
        if secrets.compare_digest(totp.generate_otp(step), code):
            return step
    return None


def _norm_recovery(code: str) -> str:
    return "".join(ch for ch in str(code).lower() if ch.isalnum())


def hash_recovery(code: str) -> str:
    return hashlib.sha256(_norm_recovery(code).encode()).hexdigest()


def new_recovery_codes() -> tuple[list[str], str]:
    """(the codes to show once, as xxxxx-xxxxx; the JSON of their hashes to store)."""
    alphabet = "abcdefghjkmnpqrstuvwxyz23456789"          # no 0/o, 1/l/i
    codes = []
    for _ in range(RECOVERY_COUNT):
        raw = "".join(secrets.choice(alphabet) for _ in range(10))
        codes.append(f"{raw[:5]}-{raw[5:]}")
    return codes, json.dumps([hash_recovery(c) for c in codes])


def use_recovery(stored_json: str | None, code: str) -> str | None:
    """The stored JSON with `code` taken out if it is one of them, else None."""
    try:
        hashes = json.loads(stored_json or "[]")
    except ValueError:
        return None
    h = hash_recovery(code)
    if not _norm_recovery(code) or h not in hashes:
        return None
    hashes.remove(h)
    return json.dumps(hashes)


def recovery_left(stored_json: str | None) -> int:
    try:
        return len(json.loads(stored_json or "[]"))
    except ValueError:
        return 0


def pending_expiry() -> datetime:
    return datetime.now(timezone.utc) + timedelta(minutes=PENDING_MINUTES)


def trust_expiry() -> datetime:
    return datetime.now(timezone.utc) + timedelta(days=TRUST_DAYS)


def device_label(user_agent: str | None) -> str:
    """A short name for a trusted device from its browser's User-Agent: "Chrome on Windows", "Safari on iPhone"."""
    ua = user_agent or ""
    os_name = next((n for k, n in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Windows", "Windows"),
                                   ("Mac OS X", "Mac"), ("Macintosh", "Mac"), ("Linux", "Linux")) if k in ua), "")
    browser = next((n for k, n in (("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"),
                                   ("CriOS/", "Chrome"), ("Safari/", "Safari")) if k in ua), "")
    if browser and os_name:
        return f"{browser} on {os_name}"
    return browser or os_name or "Unknown browser"
