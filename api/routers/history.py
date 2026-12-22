"""The change history (database/change_log.py) and recovering rows from a backup (database/recover.py). The backup part is not opened to restricted users in
api/access.py, so it is the admins'; the history shows a limited user only what they changed themselves."""
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from api.access import scope_now, user_id_now
from database import change_log as CL

router = APIRouter()


def _run(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except CL.Conflict as e:
        raise HTTPException(409, {"message": "Nothing was changed.", "conflicts": e.items})
    except LookupError as e:
        raise HTTPException(404, str(e.args[0] if e.args else e))
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/actions")
def actions(account_id: Optional[int] = None, search: Optional[str] = None, before: Optional[int] = None, limit: int = Query(50, ge=1, le=200)):
    return _run(CL.list_actions, user_id_now(), scope_now(), account_id=account_id, search=(search or "").strip() or None, before=before, limit=limit)


@router.get("/actions/{action_id}")
def action(action_id: str):
    return _run(CL.detail, action_id, user_id_now(), scope_now())


@router.post("/actions/{action_id}/undo")
def undo(action_id: str):
    return _run(CL.undo, action_id, user_id_now(), scope_now())


# ── recover rows from a backup ───────────────────────────────────────────────────────────────────

class LoadIn(BaseModel):
    filename: str


class RestoreIn(BaseModel):
    transactions: list[int] = []
    investments: list[int] = []
    token: Optional[str] = None


@router.post("/backup/load")
def backup_load(body: LoadIn):
    from database import recover
    return _run(recover.start_load, body.filename)


@router.get("/backup/status")
def backup_status():
    from database import recover
    return recover.status()


@router.delete("/backup")
def backup_close():
    from database import recover
    recover.close()
    return {"state": "none"}


@router.get("/backup/rows")
def backup_rows(kind: str = "transactions", account_id: Optional[int] = None, date_from: Optional[str] = None, date_to: Optional[str] = None,
                search: Optional[str] = None, status_changes: bool = False):
    from database import recover
    return _run(recover.compare, kind, account_id, date_from or None, date_to or None, (search or "").strip() or None, status_changes)


@router.post("/backup/restore")
def backup_restore(body: RestoreIn):
    from database import recover
    return _run(recover.restore, body.transactions, body.investments, body.token)
