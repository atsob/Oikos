"""Attached files in and out (database/attachments.py), shared by the transactions' endpoints and the home inventory's."""
from urllib.parse import quote

from fastapi import HTTPException, Response, UploadFile
from starlette.concurrency import run_in_threadpool

from database import attachments as A


async def take_file(owner: str, owner_id: int, file: UploadFile) -> dict:
    data = await file.read(A.MAX_BYTES + 1)
    try:
        return await run_in_threadpool(A.add, owner, owner_id, file.filename, data)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except LookupError as e:
        raise HTTPException(404, str(e))


def send_file(owner: str, owner_id: int, attachment_id: int) -> Response:
    try:
        name, mime, data = A.read(owner, owner_id, attachment_id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    return Response(data, media_type=mime, headers={"Content-Disposition": f"inline; filename*=UTF-8''{quote(name)}", "X-Content-Type-Options": "nosniff"})


def delete_file(owner: str, owner_id: int, attachment_id: int) -> dict:
    try:
        A.remove(owner, owner_id, attachment_id)
    except LookupError as e:
        raise HTTPException(404, str(e))
    return {"deleted": attachment_id}
