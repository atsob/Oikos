"""Shared FastAPI dependencies — session-cookie auth.

Sessions are opaque, DB-backed tokens (not a signed cookie / SessionMiddleware)
so logout and future multi-device revocation are real server-side actions, not
just clearing a client-side value. The cookie carries the raw random token;
only its SHA-256 hash is ever stored (see database/queries.py's Sessions
functions), so a leaked DB backup doesn't hand over live sessions directly.
"""
import hashlib
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request

from database.queries import get_session

SESSION_COOKIE_NAME = "oikos_session"
SESSION_TTL_DAYS = 30


def mint_token() -> str:
    """A fresh random session token — goes in the cookie, never stored raw."""
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def session_expiry() -> datetime:
    return datetime.now(timezone.utc) + timedelta(days=SESSION_TTL_DAYS)


def _bind_action(request: Request, session: dict) -> None:
    """A request that may change something gets an id its changes are recorded under (database/change_log.py). The screens send their own (X-Oikos-Action)
    when one action takes several requests; the user's id goes in front, so nobody can add to somebody else's."""
    from database.change_log import bind_action
    if request.method in ("GET", "HEAD", "OPTIONS") or session.get("role") == "readonly":
        bind_action(None)
        return
    sent = request.headers.get("x-oikos-action") or ""
    if not re.fullmatch(r"[0-9a-f-]{16,40}", sent):
        sent = secrets.token_hex(12)
    action = f"u{session.get('users_id')}-{sent}"
    request.state.change_action = action
    bind_action(action, f"{request.method} {request.url.path}")


async def require_auth(request: Request) -> dict:
    """FastAPI dependency — 401s unless a valid, non-expired session cookie is present, and 403s a restricted user (limited, read-only) unless api/access.py's
    rules open the request for them.

    Attached per-router via app.include_router(..., dependencies=[Depends(require_auth)])
    in api/main.py, not globally — that's what keeps /api/health and /api/auth/*
    reachable without a session.
    """
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        raise HTTPException(401, "Not authenticated")
    session = get_session(hash_token(token))
    if not session:
        raise HTTPException(401, "Session expired or invalid")
    from api.demo import DEMO_MODE, locked
    if DEMO_MODE and session.get("role", "admin") != "readonly":
        raise HTTPException(403, "Only the read-only demo user can use the demo")
    if locked(request.url.path):
        raise HTTPException(403, "Not available in the demo")
    if session.get("role", "admin") == "admin" and not session.get("mfa_enabled"):
        # Two-factor is required for admins: an admin session from before it was set up ends, and the next sign-in sets it up.
        from api import mfa
        if mfa.available()[0]:
            raise HTTPException(401, "Two-factor sign-in is required for admins: sign in again to set it up.")
    if session.get("role", "admin") != "admin":
        # The accounts linked to a mapped account (a brokerage's cash account) come along.
        from api.access import enforce, linked_accounts
        mapped = session.get("accounts") or []
        session["accounts"] = sorted(set(mapped) | linked_accounts(mapped))
        request.state.user = session
        rule = await enforce(request, session)
        # Only now: enforce looks rows up to see whose they are, and must see every row. A read request's connections then get the user's scoped views.
        from api.access import bind_user
        bind_user(session, reading=(request.method in ("GET", "HEAD") or rule.reads) and rule.views)
    else:
        from api.access import bind_user
        bind_user(session)           # an admin has no restriction, but is still somebody: their own settings are kept under their id
    request.state.user = session
    _bind_action(request, session)
    return session
