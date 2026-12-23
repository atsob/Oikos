"""Receipts and other files attached to a transaction or to a home-inventory item, kept in the database so that backups and the standby have them.

`Transactions_Id` has no foreign key on purpose: a deleted transaction's files stay until the change history that could bring it back has expired
(`purge`, run with the history's own), so undoing the delete brings its receipt back too.
What a file is comes from its content, never from its name; only PDFs and pictures are taken.
"""
from __future__ import annotations

import hashlib
import re

import psycopg2

from database import connection as db      # by module: connection.py itself reads SCHEMA from here while it starts

MAX_BYTES = 10 * 1024 * 1024
MAX_FILES = 20                 # per transaction or item

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS Attachments (
        Attachments_Id     SERIAL PRIMARY KEY,
        Transactions_Id    INTEGER,
        Inventory_Items_Id INTEGER REFERENCES Inventory_Items(Inventory_Items_Id) ON DELETE CASCADE,
        File_Name          VARCHAR(200) NOT NULL,
        Mime               VARCHAR(40) NOT NULL,
        Size_Bytes         INTEGER NOT NULL,
        Sha256             CHAR(64) NOT NULL,
        Data               BYTEA NOT NULL,
        Created_At         TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK (num_nonnulls(Transactions_Id, Inventory_Items_Id) = 1)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_attachments_tx ON Attachments (Transactions_Id) WHERE Transactions_Id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_attachments_item ON Attachments (Inventory_Items_Id) WHERE Inventory_Items_Id IS NOT NULL",
]

OWNERS = {"transaction": ("Transactions_Id", "Transactions"), "item": ("Inventory_Items_Id", "Inventory_Items")}
_EXT = {"application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic"}


def kind_of(data: bytes) -> str | None:
    if data[:5] == b"%PDF-":
        return "application/pdf"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[4:8] == b"ftyp" and data[8:12] in (b"heic", b"heix", b"mif1", b"msf1", b"hevc"):
        return "image/heic"
    return None


def _name(name: str | None, mime: str) -> str:
    name = re.sub(r"[\x00-\x1f\x7f\"\\/<>:|?*]+", " ", str(name or "")).strip(" .") or "receipt"
    stem, _, ext = name.rpartition(".")
    if not stem or len(ext) > 5:
        stem = name
    return f"{stem[:150]}.{_EXT[mime]}"


_COLS = "Attachments_Id AS id, File_Name AS name, Mime AS mime, Size_Bytes AS size, Created_At::date::text AS added"


def _dicts(cur) -> list[dict]:
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def listing(owner: str, owner_id: int) -> list[dict]:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT {_COLS} FROM Attachments WHERE {OWNERS[owner][0]} = %s ORDER BY Attachments_Id", (owner_id,))
        return _dicts(cur)


def add(owner: str, owner_id: int, name: str | None, data: bytes) -> dict:
    """Keep a file. The same file on the same transaction or item is kept once."""
    if not data:
        raise ValueError("The file is empty.")
    if len(data) > MAX_BYTES:
        raise ValueError(f"The file is larger than {MAX_BYTES // 1024 // 1024} MB.")
    mime = kind_of(data)
    if mime is None:
        raise ValueError("Only PDF files and pictures (JPEG, PNG, WebP, HEIC) can be attached.")
    col, table = OWNERS[owner]
    sha = hashlib.sha256(data).hexdigest()
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT 1 FROM {table} WHERE {col} = %s", (owner_id,))
        if not cur.fetchone():
            raise LookupError("Not found")
        cur.execute(f"SELECT {_COLS} FROM Attachments WHERE {col} = %s AND Sha256 = %s", (owner_id, sha))
        if got := _dicts(cur):
            return got[0]
        cur.execute(f"SELECT COUNT(*) FROM Attachments WHERE {col} = %s", (owner_id,))
        if cur.fetchone()[0] >= MAX_FILES:
            raise ValueError(f"Up to {MAX_FILES} files can be attached here.")
        cur.execute(f"INSERT INTO Attachments ({col}, File_Name, Mime, Size_Bytes, Sha256, Data) VALUES (%s, %s, %s, %s, %s, %s) RETURNING {_COLS}",
                    (owner_id, _name(name, mime), mime, len(data), sha, psycopg2.Binary(data)))
        return _dicts(cur)[0]


def read(owner: str, owner_id: int, attachment_id: int) -> tuple[str, str, bytes]:
    """(name, mime, content) — only when the file belongs to that transaction or item, which is what the caller's access was checked on."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT File_Name, Mime, Data FROM Attachments WHERE Attachments_Id = %s AND {OWNERS[owner][0]} = %s", (attachment_id, owner_id))
        r = cur.fetchone()
    if r is None:
        raise LookupError("Not found")
    return r[0], r[1], bytes(r[2])


def remove(owner: str, owner_id: int, attachment_id: int) -> None:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"DELETE FROM Attachments WHERE Attachments_Id = %s AND {OWNERS[owner][0]} = %s", (attachment_id, owner_id))
        if cur.rowcount == 0:
            raise LookupError("Not found")


def purge(cur) -> int:
    """Delete the files of transactions that are gone and can no longer be brought back: not in the change history, nor among an import's undoable deletes."""
    cur.execute("SELECT to_regclass('public.import_deleted_transactions') IS NOT NULL")
    kept = "AND NOT EXISTS (SELECT 1 FROM Import_Deleted_Transactions d WHERE d.Transactions_Id = f.Transactions_Id)" if cur.fetchone()[0] else ""
    cur.execute(f"""DELETE FROM Attachments f WHERE f.Transactions_Id IS NOT NULL AND f.Created_At < now() - interval '1 day'
                    AND NOT EXISTS (SELECT 1 FROM Transactions t WHERE t.Transactions_Id = f.Transactions_Id)
                    AND NOT EXISTS (SELECT 1 FROM Change_Log c WHERE c.Table_Name = 'transactions' AND c.Row_Id = f.Transactions_Id) {kept}""")
    return cur.rowcount
