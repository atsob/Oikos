"""Login / logout / session-check endpoints.

Deliberately NOT gated by require_auth (registered without that dependency in
api/main.py) — you can't require a session to create one — except GET /me,
which is how the frontend checks whether a valid session already exists on
page load (see frontend/src/components/RequireAuth.tsx).
"""
import logging

import bcrypt
from fastapi import APIRouter, Depends, HTTPException, Request, Response

from api.deps import SESSION_COOKIE_NAME, SESSION_TTL_DAYS, hash_token, mint_token, require_auth, session_expiry
from api import mfa
from database.queries import (
    ROLES, add_trusted_device, clear_login_failures, clear_user_mfa, create_mfa_pending, create_session, create_user,
    delete_mfa_pending, delete_other_sessions, delete_session, delete_trusted_devices, delete_user, get_mfa_pending,
    get_user_by_username, get_user_mfa, list_trusted_devices, list_users, login_failure_counts, mark_session_mfa,
    record_login_failure, set_user_access, set_shares_household, set_user_mfa, update_password, use_trusted_device,
)

log = logging.getLogger(__name__)
router = APIRouter()


@router.get("/demo")
def demo_info():
    """Whether this is the public demo — the login page then offers "Try the demo" instead of the password form."""
    from api.demo import DEMO_MODE
    return {"demo": DEMO_MODE}


@router.post("/demo")
def demo_sign_in(response: Response):
    """One-click sign-in to the public demo, as the read-only demo user. Off (404) unless OIKOS_DEMO is set."""
    from api.demo import DEMO_MODE, DEMO_USER
    if not DEMO_MODE:
        raise HTTPException(404, "Not found")
    user = get_user_by_username(DEMO_USER)
    # Never anything but a read-only user: the role is what keeps a stranger to looking.
    if not user or (user.get("role") or "admin") != "readonly":
        raise HTTPException(503, "The demo is being prepared. Try again in a few minutes.")
    return _open_session(response, user, mfa_done=False)

# Login lockout: with Oikos reachable from the internet, password guessing has to be slowed to a crawl. Failures are kept in the database
# (Login_Failures), not in memory, so the limit holds across the uvicorn workers and restarts.
LOCKOUT_MINUTES = 15
MAX_FAILURES_PER_USER = 5      # a username with this many failures in the window is refused, from anywhere
MAX_FAILURES_PER_IP = 20       # and so is an address that has failed this often, whatever usernames it tried


def client_ip(request: Request) -> str:
    """The real visitor's address. Behind the Cloudflare tunnel every request arrives from cloudflared, so the address Cloudflare saw
    (CF-Connecting-IP) comes first, then nginx's X-Real-IP, then the socket itself."""
    for header in ("cf-connecting-ip", "x-real-ip"):
        value = (request.headers.get(header) or "").strip()
        if value:
            return value
    return request.client.host if request.client else "unknown"


@router.post("/login")
def login(body: dict, request: Request, response: Response):
    _demo_lock("/api/auth/login")
    username = str(body.get("username") or "")
    password = str(body.get("password") or "")
    ip = client_ip(request)

    # Checked before the password, so a locked-out guesser learns nothing — not even a right password gets in until the lockout ends.
    by_user, by_ip = login_failure_counts(username, ip, LOCKOUT_MINUTES)
    if by_user >= MAX_FAILURES_PER_USER or by_ip >= MAX_FAILURES_PER_IP:
        raise HTTPException(429, f"Too many failed sign-ins. Try again in {LOCKOUT_MINUTES} minutes.",
                            headers={"Retry-After": str(LOCKOUT_MINUTES * 60)})

    user = get_user_by_username(username)
    # Generic message either way — don't reveal whether the username itself was valid.
    if not user or not bcrypt.checkpw(password.encode(), user["password_hash"].encode()):
        record_login_failure(username, ip)
        raise HTTPException(401, "Invalid username or password")

    # Two-factor: with it on, the password alone opens no session — a short-lived pending token (its own cookie) waits for the
    # code, unless this browser is a trusted device. An admin without it sets it up now. The failures are only cleared once
    # the whole sign-in succeeds, so a known password does not reset the count of wrong codes.
    f = get_user_mfa(user["users_id"])
    if f.get("enabled_at"):
        trust = request.cookies.get(mfa.TRUST_COOKIE)
        if trust and use_trusted_device(user["users_id"], hash_token(trust)):
            clear_login_failures(username)
            return _open_session(response, user, mfa_done=True)
        return _pending(response, user, "code")
    ok, why = mfa.available() if _required(user) else (True, "")
    if _required(user) and ok:
        return _pending(response, user, "setup")
    clear_login_failures(username)
    out = _open_session(response, user, mfa_done=False)
    if not ok:
        # Refusing would lock the household out of its own Oikos, so the admin gets in, but is told at every sign-in.
        log.warning("An admin signed in with a password only: %s", why)
        out["mfa_unavailable"] = why
    return out


def _demo_lock(path: str) -> None:
    from api.demo import locked
    if locked(path):
        raise HTTPException(403, "Not available in the demo")


def _required(user: dict) -> bool:
    """Two-factor is required for admins."""
    return (user.get("role") or "admin") == "admin"


def _open_session(response: Response, user: dict, mfa_done: bool) -> dict:
    token = mint_token()
    create_session(user["users_id"], hash_token(token), session_expiry(), mfa=mfa_done)
    response.set_cookie(
        SESSION_COOKIE_NAME, token,
        httponly=True, secure=True, samesite="lax", path="/",
        max_age=SESSION_TTL_DAYS * 24 * 3600,
    )
    response.delete_cookie(mfa.PENDING_COOKIE, path="/api/auth")
    return {"username": user["username"], "role": user.get("role", "admin")}


def _pending(response: Response, user: dict, purpose: str) -> dict:
    token = mint_token()
    create_mfa_pending(user["users_id"], hash_token(token), purpose, mfa.pending_expiry())
    response.set_cookie(mfa.PENDING_COOKIE, token, httponly=True, secure=True, samesite="strict", path="/api/auth",
                        max_age=mfa.PENDING_MINUTES * 60)
    return {"mfa": purpose, "username": user["username"]}


def _pending_user(request: Request, purpose: str) -> tuple[dict, str]:
    """The user half-way through signing in (password right, code to come), and the pending token's hash."""
    token = request.cookies.get(mfa.PENDING_COOKIE)
    p = get_mfa_pending(hash_token(token)) if token else None
    if not p or p["purpose"] != purpose:
        raise HTTPException(401, "The sign-in took too long — enter your username and password again.")
    f = get_user_mfa(p["users_id"])
    if not f:
        raise HTTPException(401, "Unknown user")
    return {"users_id": p["users_id"], "username": f["username"], "role": f["role"], **f}, hash_token(token)


def _guard(username: str, ip: str) -> None:
    by_user, by_ip = login_failure_counts(username, ip, LOCKOUT_MINUTES)
    if by_user >= MAX_FAILURES_PER_USER or by_ip >= MAX_FAILURES_PER_IP:
        raise HTTPException(429, f"Too many failed sign-ins. Try again in {LOCKOUT_MINUTES} minutes.",
                            headers={"Retry-After": str(LOCKOUT_MINUTES * 60)})


def _decrypt(u: dict) -> str:
    try:
        return mfa.decrypt(u["secret_enc"])
    except Exception:
        raise HTTPException(500, "Oikos cannot read the two-factor key on the server (its secrets folder is missing or changed). "
                                 "Use a recovery code, or ask an admin to reset your two-factor sign-in.")


def _check(u: dict, code: str, allow_recovery: bool) -> tuple[bool, bool]:
    """(right, was a recovery code). A right authenticator code is used up (its time step stored)."""
    code = str(code or "").strip()
    digits = "".join(ch for ch in code if ch.isdigit())
    if len(digits) == 6 and len(code.replace(" ", "")) <= 7:
        step = mfa.check_code(_decrypt(u), digits, u.get("last_step"))
        if step is not None:
            set_user_mfa(u["users_id"], last_step=step)
            return True, False
        return False, False
    if allow_recovery:
        left = mfa.use_recovery(u.get("recovery"), code)
        if left is not None:
            set_user_mfa(u["users_id"], recovery=left)
            return True, True
    return False, False


def _trust(request: Request, response: Response, users_id: int) -> None:
    token = mint_token()
    add_trusted_device(users_id, hash_token(token), mfa.device_label(request.headers.get("user-agent")), mfa.trust_expiry())
    response.set_cookie(mfa.TRUST_COOKIE, token, httponly=True, secure=True, samesite="strict", path="/api/auth",
                        max_age=mfa.TRUST_DAYS * 24 * 3600)


@router.post("/login/code")
def login_code(body: dict, request: Request, response: Response):
    """Second step: the authenticator's 6-digit code, or a recovery code."""
    _demo_lock("/api/auth/login/code")
    u, pending = _pending_user(request, "code")
    ip = client_ip(request)
    _guard(u["username"], ip)
    ok, recovery = _check(u, body.get("code"), allow_recovery=True)
    if not ok:
        record_login_failure(u["username"], ip)
        raise HTTPException(401, "That code is not right — check the time on your phone, or use a recovery code.")
    delete_mfa_pending(pending)
    clear_login_failures(u["username"])
    if body.get("trust_device"):
        _trust(request, response, u["users_id"])
    out = _open_session(response, u, mfa_done=True)
    if recovery:
        out["recovery_left"] = mfa.recovery_left(get_user_mfa(u["users_id"]).get("recovery"))
    return out


def _start_setup(u: dict) -> dict:
    ok, why = mfa.available()
    if not ok:
        raise HTTPException(400, why)
    secret = mfa.new_secret()
    set_user_mfa(u["users_id"], secret_enc=mfa.encrypt(secret), enabled_at=None, recovery=None, last_step=None)
    uri = mfa.provisioning_uri(secret, u["username"])
    return {"secret": secret, "uri": uri, "qr_svg": mfa.qr_svg(uri)}


def _confirm_setup(u: dict, code: str) -> list[str] | None:
    """Turn two-factor on once the first code from the new authenticator entry is right; returns the recovery codes."""
    if not u.get("secret_enc"):
        raise HTTPException(400, "Start the set-up first.")
    step = mfa.check_code(_decrypt(u), code, None)
    if step is None:
        return None
    codes, stored = mfa.new_recovery_codes()
    from datetime import datetime, timezone
    set_user_mfa(u["users_id"], enabled_at=datetime.now(timezone.utc), recovery=stored, last_step=step)
    return codes


@router.post("/login/setup")
def login_setup(request: Request):
    """An admin signing in without two-factor: a new authenticator secret, its QR code and the text to type in by hand."""
    _demo_lock("/api/auth/login/setup")
    u, _ = _pending_user(request, "setup")
    return _start_setup(u)


@router.post("/login/setup/confirm")
def login_setup_confirm(body: dict, request: Request, response: Response):
    _demo_lock("/api/auth/login/setup/confirm")
    u, pending = _pending_user(request, "setup")
    ip = client_ip(request)
    _guard(u["username"], ip)
    codes = _confirm_setup(u, str(body.get("code") or ""))
    if codes is None:
        record_login_failure(u["username"], ip)
        raise HTTPException(401, "That code is not right — check the time on your phone and try the next code.")
    delete_mfa_pending(pending)
    clear_login_failures(u["username"])
    if body.get("trust_device"):
        _trust(request, response, u["users_id"])
    out = _open_session(response, u, mfa_done=True)
    out["recovery_codes"] = codes
    return out


@router.post("/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if token:
        delete_session(hash_token(token))  # server-side revocation, not just clearing the cookie
    response.delete_cookie(SESSION_COOKIE_NAME, path="/")
    return {"ok": True}


@router.get("/me")
def me(user: dict = Depends(require_auth)):
    # `accounts` lists the accounts a limited / read-only user may use (None for an admin, who may use all of them).
    from api.demo import DEMO_MODE
    return {"username": user["username"], "role": user.get("role", "admin"), "accounts": user.get("accounts"), "demo": DEMO_MODE}


def require_admin(user: dict = Depends(require_auth)) -> dict:
    if user.get("role", "admin") != "admin":
        raise HTTPException(403, "Only an admin can manage users")
    return user


# ── Account management ──────────────────────────────────────────────────────
# Roles: admin (everything), limited (read / write on the accounts mapped to the user) and readonly (read only on them) — api/access.py. Only an admin
# manages users; anyone can change their own password.

@router.post("/change-password")
def change_password(body: dict, user: dict = Depends(require_auth)):
    _demo_lock("/api/auth/change-password")
    current = str(body.get("current_password") or "")
    new = str(body.get("new_password") or "")
    if len(new) < 8:
        raise HTTPException(400, "New password must be at least 8 characters")

    full_user = get_user_by_username(user["username"])
    if not full_user or not bcrypt.checkpw(current.encode(), full_user["password_hash"].encode()):
        raise HTTPException(401, "Current password is incorrect")

    new_hash = bcrypt.hashpw(new.encode(), bcrypt.gensalt()).decode()
    update_password(user["users_id"], new_hash)
    return {"ok": True}


@router.get("/users")
def get_users(_user: dict = Depends(require_admin)):
    return list_users()


@router.post("/users/{users_id}/mfa-reset")
def reset_user_mfa(users_id: int, user: dict = Depends(require_admin)):
    """For a user who lost their phone and their recovery codes: two-factor off, trusted devices forgotten, signed out
    everywhere. An admin sets it up again at the next sign-in."""
    if users_id == user["users_id"]:
        raise HTTPException(400, "You can't reset your own two-factor sign-in here — use your recovery codes, or ask another admin.")
    clear_user_mfa(users_id)
    return {"ok": True}


# ── My two-factor sign-in (Account) ─────────────────────────────────────────

def _my(user: dict) -> dict:
    return {"users_id": user["users_id"], "username": user["username"], "role": user.get("role", "admin"), **get_user_mfa(user["users_id"])}


@router.get("/mfa")
def mfa_status(request: Request, user: dict = Depends(require_auth)):
    ok, why = mfa.available()
    f = get_user_mfa(user["users_id"])
    mine = request.cookies.get(mfa.TRUST_COOKIE)
    mine_hash = hash_token(mine) if mine else None
    devices = [{k: v for k, v in d.items() if k != "token_hash"} | {"this_device": d["token_hash"] == mine_hash}
               for d in list_trusted_devices(user["users_id"])]
    return {"available": ok, "unavailable_reason": why, "enabled": bool(f.get("enabled_at")), "enabled_at": f.get("enabled_at"),
            "required": _required(user), "recovery_left": mfa.recovery_left(f.get("recovery")), "devices": devices}


@router.post("/mfa/setup")
def mfa_setup(user: dict = Depends(require_auth)):
    if get_user_mfa(user["users_id"]).get("enabled_at"):
        raise HTTPException(400, "Two-factor sign-in is already on. Turn it off first to move it to another phone.")
    return _start_setup(_my(user))


@router.post("/mfa/setup/confirm")
def mfa_setup_confirm(body: dict, request: Request, user: dict = Depends(require_auth)):
    codes = _confirm_setup(_my(user), str(body.get("code") or ""))
    if codes is None:
        raise HTTPException(400, "That code is not right — check the time on your phone and try the next code.")
    # This session carries on; sessions elsewhere, opened without the second step, end.
    here = hash_token(request.cookies.get(SESSION_COOKIE_NAME) or "")
    mark_session_mfa(here)
    delete_other_sessions(user["users_id"], here)
    return {"recovery_codes": codes}


@router.post("/mfa/recovery-codes")
def mfa_new_recovery_codes(body: dict, user: dict = Depends(require_auth)):
    """New recovery codes (the old ones stop working) — needs a current authenticator code."""
    u = _my(user)
    if not u.get("enabled_at"):
        raise HTTPException(400, "Two-factor sign-in is off.")
    ok, _ = _check(u, body.get("code"), allow_recovery=False)
    if not ok:
        raise HTTPException(400, "That code is not right.")
    codes, stored = mfa.new_recovery_codes()
    set_user_mfa(u["users_id"], recovery=stored)
    return {"recovery_codes": codes}


@router.post("/mfa/disable")
def mfa_disable(body: dict, user: dict = Depends(require_auth)):
    if _required(user):
        raise HTTPException(400, "Two-factor sign-in is required for admins.")
    full = get_user_by_username(user["username"])
    if not full or not bcrypt.checkpw(str(body.get("password") or "").encode(), full["password_hash"].encode()):
        raise HTTPException(401, "Password is incorrect")
    set_user_mfa(user["users_id"], secret_enc=None, enabled_at=None, recovery=None, last_step=None)
    delete_trusted_devices(user["users_id"])
    return {"ok": True}


@router.delete("/mfa/devices")
def mfa_forget_devices(user: dict = Depends(require_auth)):
    delete_trusted_devices(user["users_id"])
    return {"ok": True}


@router.delete("/mfa/devices/{device_id}")
def mfa_forget_device(device_id: int, user: dict = Depends(require_auth)):
    delete_trusted_devices(user["users_id"], device_id)
    return {"ok": True}


@router.post("/users")
def add_user(body: dict, _user: dict = Depends(require_admin)):
    username = str(body.get("username") or "").strip()
    password = str(body.get("password") or "")
    role = str(body.get("role") or "admin")
    if role not in ROLES:
        raise HTTPException(400, "Role must be admin, limited or readonly")
    account_ids = [int(a) for a in (body.get("account_ids") or [])]
    if role != "admin" and not account_ids:
        raise HTTPException(400, "A limited or read-only user needs at least one account")
    if not username:
        raise HTTPException(400, "Username is required")
    if len(password) < 8:
        raise HTTPException(400, "Password must be at least 8 characters")

    password_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()
    try:
        users_id = create_user(username, password_hash, role, account_ids)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"users_id": users_id, "username": username}


@router.put("/users/{users_id}")
def update_user_access(users_id: int, body: dict, _user: dict = Depends(require_admin)):
    """Set a user's role and, for limited / read-only, the accounts they can use. Optionally resets their password too."""
    role = str(body.get("role") or "")
    if role not in ROLES:
        raise HTTPException(400, "Role must be admin, limited or readonly")
    account_ids = [int(a) for a in (body.get("account_ids") or [])]
    if role != "admin" and not account_ids:
        raise HTTPException(400, "A limited or read-only user needs at least one account")
    new_pw = str(body.get("new_password") or "")
    if new_pw and len(new_pw) < 8:
        raise HTTPException(400, "Password must be at least 8 characters")
    try:
        set_user_access(users_id, role, account_ids)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if "shares_household" in body:
        set_shares_household(users_id, bool(body.get("shares_household")) and role == "readonly")
    if new_pw:
        update_password(users_id, bcrypt.hashpw(new_pw.encode(), bcrypt.gensalt()).decode())
    return {"ok": True}


@router.delete("/users/{users_id}")
def remove_user(users_id: int, user: dict = Depends(require_admin)):
    if users_id == user["users_id"]:
        raise HTTPException(400, "You can't delete your own account")
    if not delete_user(users_id):
        raise HTTPException(400, "Can't delete the last remaining admin")
    return {"ok": True}
