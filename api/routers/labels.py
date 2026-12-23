"""Labels on transactions (database/labels.py)."""
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from database import labels as L

router = APIRouter()


class LabelIn(BaseModel):
    name: str
    notes: Optional[str] = None
    is_active: bool = True


def _run(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except LookupError as e:
        raise HTTPException(404, str(e))


@router.get("")
def all_labels():
    return L.list_labels()


@router.post("")
def create(data: LabelIn):
    return {"id": _run(L.save, data.name, data.notes, data.is_active)}


@router.get("/report")
def report(date_from: Optional[str] = Query(None), date_to: Optional[str] = Query(None)):
    return L.report(date_from, date_to)


@router.get("/{label_id}/lines")
def lines(label_id: int, date_from: Optional[str] = Query(None), date_to: Optional[str] = Query(None)):
    return L.lines(label_id, date_from, date_to)


@router.put("/{label_id}")
def change(label_id: int, data: LabelIn):
    return {"id": _run(L.save, data.name, data.notes, data.is_active, label_id)}


@router.delete("/{label_id}")
def delete(label_id: int):
    return {"rows": _run(L.delete, label_id)}
