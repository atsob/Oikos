"""Home inventory (Reports → Home Inventory): belongings with what they cost, what replacing them would cost, where they are and until when they are under
warranty, for an insurance claim or a repair. A record only: nothing here is counted in net worth.

An item can point at the transaction that paid for it (`Transactions_Id`, no foreign key: undoing the delete of that transaction brings the link back), and then
shows that transaction's receipts next to its own (database/attachments.py). One purchase can have several items.
"""
from __future__ import annotations

from datetime import date, timedelta

from database import connection as db      # by module: connection.py itself reads SCHEMA from here while it starts

ALERT_LEAD_DAYS = 30
STATUSES = ("owned", "sold", "given away", "lost", "discarded")

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS Inventory_Items (
        Inventory_Items_Id SERIAL PRIMARY KEY,
        Name              VARCHAR(200) NOT NULL,
        Item_Type         VARCHAR(80),
        Location          VARCHAR(80),
        Room              VARCHAR(80),
        Purchase_Date     DATE,
        Price             NUMERIC(14,2),
        Currency          VARCHAR(3) NOT NULL DEFAULT 'EUR',
        Replacement_Value NUMERIC(14,2),
        Warranty_Until    DATE,
        Serial_Number     VARCHAR(120),
        Status            VARCHAR(20) NOT NULL DEFAULT 'owned',
        Notes             TEXT,
        Transactions_Id   INTEGER,
        Created_At        TIMESTAMPTZ NOT NULL DEFAULT now()
    )""",
    # Location is the property (a home, a holiday house, a storage unit). It held the room as well until Room was added: "Home - Kitchen" is taken apart then, once.
    """DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'inventory_items' AND column_name = 'room') THEN
            ALTER TABLE Inventory_Items ADD COLUMN Room VARCHAR(80);
            UPDATE Inventory_Items SET Location = btrim(split_part(Location, ' - ', 1)), Room = btrim(substr(Location, strpos(Location, ' - ') + 3))
             WHERE btrim(split_part(Location, ' - ', 1)) <> '' AND btrim(substr(Location, strpos(Location, ' - ') + 3)) <> '' AND strpos(Location, ' - ') > 0;
        END IF;
    END $$""",
]


def _date(v, what: str) -> date | None:
    if v in (None, ""):
        return None
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        raise ValueError(f"{what} is not a date.")


def _money(v, what: str) -> float | None:
    if v in (None, ""):
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"{what} is not a number.")
    if not 0 <= n < 1e11:
        raise ValueError(f"{what} must be zero or more.")
    return round(n, 2)


def list_items() -> dict:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH fx AS (SELECT DISTINCT ON (h.Currencies_Id_1) c.Currencies_ShortName AS code, h.FX_Rate FROM Historical_FX h
                        JOIN Currencies c ON c.Currencies_Id = h.Currencies_Id_1 ORDER BY h.Currencies_Id_1, h.Date DESC)
            SELECT i.Inventory_Items_Id AS id, i.Name AS name, i.Item_Type AS item_type, i.Location AS location, i.Room AS room, i.Purchase_Date::text AS purchase_date,
                   i.Price::float AS price, i.Currency AS currency, i.Replacement_Value::float AS replacement_value, i.Warranty_Until::text AS warranty_until,
                   (i.Warranty_Until - CURRENT_DATE) AS warranty_days, i.Serial_Number AS serial_number, i.Status AS status, i.Notes AS notes,
                   t.Transactions_Id AS transactions_id, t.Date::text AS tx_date, t.Total_Amount::float AS tx_amount,
                   COALESCE(p.Payees_Name, t.Description) AS tx_payee, a.Accounts_Name AS tx_account, cu.Currencies_ShortName AS tx_currency,
                   (CASE WHEN i.Currency = 'EUR' THEN 1 ELSE fx.FX_Rate END)::float AS fx_rate,
                   (SELECT COUNT(*) FROM Attachments f WHERE f.Inventory_Items_Id = i.Inventory_Items_Id OR f.Transactions_Id = t.Transactions_Id) AS files
            FROM Inventory_Items i
            LEFT JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            LEFT JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN Currencies cu ON cu.Currencies_Id = a.Currencies_Id
            LEFT JOIN fx ON fx.code = i.Currency
            ORDER BY LOWER(i.Name), i.Inventory_Items_Id""")
        cols = [c[0] for c in cur.description]
        items = [dict(zip(cols, r)) for r in cur.fetchall()]
    for i in items:
        rate = i.pop("fx_rate")
        i["price_eur"] = None if i["price"] is None or rate is None else round(i["price"] * rate, 2)
        i["replacement_eur"] = None if i["replacement_value"] is None or rate is None else round(i["replacement_value"] * rate, 2)
    return {"items": items, "statuses": list(STATUSES)}


def save(data: dict, item_id: int | None = None) -> int:
    name = str(data.get("name") or "").strip()
    if not name:
        raise ValueError("An item needs a name.")
    status = data.get("status") or "owned"
    if status not in STATUSES:
        raise ValueError("Unknown status")
    text = lambda k, n: (str(data.get(k) or "").strip()[:n] or None)
    tx = int(data["transactions_id"]) if data.get("transactions_id") else None
    vals = {"Name": name[:200], "Item_Type": text("item_type", 80), "Location": text("location", 80), "Room": text("room", 80), "Purchase_Date": _date(data.get("purchase_date"), "The purchase date"),
            "Price": _money(data.get("price"), "The price"), "Currency": (text("currency", 3) or "EUR").upper(),
            "Replacement_Value": _money(data.get("replacement_value"), "The replacement value"), "Warranty_Until": _date(data.get("warranty_until"), "The end of the warranty"),
            "Serial_Number": text("serial_number", 120), "Status": status, "Notes": text("notes", 4000), "Transactions_Id": tx}
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM Currencies WHERE Currencies_ShortName = %s", (vals["Currency"],))
        if not cur.fetchone():
            raise ValueError("Unknown currency")
        if tx is not None:
            cur.execute("SELECT 1 FROM Transactions WHERE Transactions_Id = %s", (tx,))
            if not cur.fetchone():
                raise ValueError("That transaction no longer exists.")
        cols = list(vals)
        if item_id is None:
            cur.execute(f"INSERT INTO Inventory_Items ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))}) RETURNING Inventory_Items_Id", list(vals.values()))
        else:
            cur.execute(f"UPDATE Inventory_Items SET {', '.join(c + ' = %s' for c in cols)} WHERE Inventory_Items_Id = %s RETURNING Inventory_Items_Id", [*vals.values(), item_id])
        r = cur.fetchone()
        if r is None:
            raise LookupError("No such item")
        return r[0]


def delete(item_id: int) -> None:
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM Inventory_Items WHERE Inventory_Items_Id = %s", (item_id,))
        if cur.rowcount == 0:
            raise LookupError("No such item")


def get_warranty_alerts() -> list[dict]:
    """A heads-up for each item still owned whose warranty ends within ALERT_LEAD_DAYS days (or today): it goes once the date has passed."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""SELECT Inventory_Items_Id, Name, Warranty_Until FROM Inventory_Items
                       WHERE Status = 'owned' AND Warranty_Until BETWEEN CURRENT_DATE AND %s ORDER BY Warranty_Until""", (date.today() + timedelta(days=ALERT_LEAD_DAYS),))
        rows = cur.fetchall()
    out = []
    for i, name, until in rows:
        days = (until - date.today()).days
        when = "today" if days <= 0 else f"in {days} day{'s' if days != 1 else ''}"
        out.append({"level": "info", "type": "warranty", "key": f"warranty:{i}:{until.isoformat()}",
                    "message": f"🛡️ **Warranty ending** — the warranty of {name} ends {when} ({until.strftime('%d %b %Y')})."})
    return out
