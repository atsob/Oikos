"""Asset values (database/asset_values.py): the household's, so admins only — no rule in api/access.py opens it to a restricted user."""
from fastapi import APIRouter, HTTPException

from database import asset_values as V

router = APIRouter()


def _run(fn, *a):
    try:
        return fn(*a)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except LookupError as e:
        raise HTTPException(404, str(e))


@router.get("")
def listing():
    return V.listing()


@router.put("/{account_id}")
def settings(account_id: int, data: dict):
    _run(V.save_settings, account_id, data)
    return {"saved": account_id}


@router.post("/{account_id}/value")
def value(account_id: int, data: dict):
    return _run(V.set_value, account_id, data)
