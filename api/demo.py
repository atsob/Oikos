"""Demo mode: a public showcase of Oikos with made-up data (OIKOS_DEMO=1).

Visitors sign in with one click (POST /api/auth/demo) as the demo user, who must be a read-only user (OIKOS_DEMO_USER, default
"demo"): the read-only role's allowlist (api/access.py) then keeps them to looking — no Tools, Importers, AI Assistant or household
settings, and every change refused. On top of that, in demo mode:
  - password sign-in is off, so nobody gets an admin session in the demo, not even with a password, and an admin session that
    somehow exists is refused (api/deps.py);
  - the demo user's password and two-factor sign-in cannot be changed, so one visitor cannot lock the others out.
The data is rebuilt every night from scripts/demo/seed_demo.py; the demo runs as its own stack with its own database (docker/demo/).
"""
import os

DEMO_MODE = os.environ.get("OIKOS_DEMO", "").strip().lower() in ("1", "true", "yes", "on")
DEMO_USER = (os.environ.get("OIKOS_DEMO_USER") or "demo").strip()

# What a visitor may not do even as the read-only demo user (paths under /api/auth).
LOCKED_AUTH = ("/api/auth/login", "/api/auth/change-password", "/api/auth/mfa")


def locked(path: str) -> bool:
    return DEMO_MODE and any(path == p or path.startswith(p + "/") for p in LOCKED_AUTH)
