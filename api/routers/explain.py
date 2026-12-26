"""Explain this (database/explain.py): the reasons behind a payment, a category against its budget, a change in net worth."""
from fastapi import APIRouter, HTTPException, Query

from database import explain

router = APIRouter()


def _run(f, *args) -> dict:
    try:
        return f(*args)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/transaction/{tx_id}")
def explain_transaction(tx_id: int):
    return _run(explain.transaction, tx_id)


@router.get("/budget")
def explain_budget(year: int = Query(..., ge=1900, le=2200), categories_id: int = Query(...)):
    return _run(explain.budget, year, categories_id)


@router.get("/net-worth")
def explain_net_worth(start: str = Query(...), end: str = Query(...), account_ids: str = Query("")):
    return _run(explain.net_worth, start, end, [int(i) for i in account_ids.split(",") if i.strip().isdigit()] or None)
