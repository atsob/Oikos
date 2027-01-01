"""Home inventory (database/inventory.py): the household's, so admins only — no rule in api/access.py opens it to a restricted user."""
from fastapi import APIRouter, File, HTTPException, UploadFile

from api.routers.files import delete_file, send_file, take_file
from database import attachments as A, instalments, inventory as I

router = APIRouter()


def _run(fn, *a):
    try:
        return fn(*a)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except LookupError as e:
        raise HTTPException(404, str(e))


@router.get("/items")
def items():
    return I.list_items()


@router.post("/items")
def create(data: dict):
    return {"id": _run(I.save, data)}


@router.put("/items/{item_id}")
def change(item_id: int, data: dict):
    return {"id": _run(I.save, data, item_id)}


@router.delete("/items/{item_id}")
def delete(item_id: int):
    _run(I.delete, item_id)
    return {"deleted": item_id}


@router.get("/purchase-plan/{tx_id}")
def purchase_plan(tx_id: int):
    """What a purchase paid in instalments costs in all; `plan` is null for any other transaction."""
    return {"plan": instalments.plan(tx_id)}


@router.post("/items/{item_id}/price-check")
def read_price(item_id: int):
    return {"result": _run(I.check_prices, item_id)}


@router.post("/items/{item_id}/price")
def typed_price(item_id: int, data: dict):
    _run(I.type_price, item_id, data.get("price"))
    return {"id": item_id}


@router.post("/prices/review")
def review(data: dict):
    return {"reviewed": _run(I.review_prices, [int(x) for x in data.get("ids") or []], bool(data.get("use")))}


@router.get("/items/{item_id}/attachments")
def files(item_id: int):
    return A.listing("item", item_id)


@router.post("/items/{item_id}/attachments")
async def attach(item_id: int, file: UploadFile = File(...)):
    return await take_file("item", item_id, file)


@router.get("/items/{item_id}/attachments/{attachment_id}")
def open_file(item_id: int, attachment_id: int):
    return send_file("item", item_id, attachment_id)


@router.delete("/items/{item_id}/attachments/{attachment_id}")
def detach(item_id: int, attachment_id: int):
    return delete_file("item", item_id, attachment_id)
