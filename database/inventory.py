"""Home inventory (Reports → Home Inventory): belongings with what they cost, what replacing them would cost, where they are and until when they are under
warranty, for an insurance claim or a repair. A record only: nothing here is counted in net worth.

An item can point at the transaction that paid for it (`Transactions_Id`, no foreign key: undoing the delete of that transaction brings the link back), and then
shows that transaction's receipts next to its own (database/attachments.py). One purchase can have several items.

An item can have a link to a shop that sells it. Where Oikos may read the shop's page (database/shop_prices.py) it does so once a month; elsewhere you open the link and
type the price. A price found waits in Inventory_Prices until you use it as the cost to replace, or keep the old one.
"""
from __future__ import annotations

from datetime import date, timedelta

from database.shop_prices import PriceError, Reader, clean_link, shop_of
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
    "ALTER TABLE Inventory_Items ADD COLUMN IF NOT EXISTS Shop_Link TEXT",
    "ALTER TABLE Inventory_Items ADD COLUMN IF NOT EXISTS Price_Checked_On DATE",
    "ALTER TABLE Inventory_Items ADD COLUMN IF NOT EXISTS Price_Problem TEXT",
    """CREATE TABLE IF NOT EXISTS Inventory_Prices (
        Inventory_Prices_Id SERIAL PRIMARY KEY,
        Inventory_Items_Id  INTEGER NOT NULL REFERENCES Inventory_Items(Inventory_Items_Id) ON DELETE CASCADE,
        Found_On    DATE NOT NULL DEFAULT CURRENT_DATE,
        Price       NUMERIC(14,2) NOT NULL,
        Currency    VARCHAR(3) NOT NULL,
        Old_Value   NUMERIC(14,2),
        Status      VARCHAR(10) NOT NULL DEFAULT 'new'
    )""",
    "CREATE INDEX IF NOT EXISTS idx_inventory_prices ON Inventory_Prices (Inventory_Items_Id, Inventory_Prices_Id)",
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
                   i.Shop_Link AS shop_link, i.Price_Checked_On::text AS price_checked_on, i.Price_Problem AS price_problem,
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
        cur.execute("""SELECT Inventory_Items_Id, Inventory_Prices_Id, Found_On::text, Price::float, Currency, Old_Value::float, Status FROM Inventory_Prices
                       ORDER BY Inventory_Prices_Id DESC""")
        prices: dict[int, list] = {}
        for item, *r in cur.fetchall():
            prices.setdefault(item, []).append(dict(zip(("id", "date", "price", "currency", "old", "status"), r)))
    due = _by_hand_before()
    for i in items:
        i["shop"] = shop_of(i["shop_link"])
        i["prices"] = prices.get(i["id"], [])[:12]
        i["look_up"] = bool(due and i["shop_link"] and not i["shop"] and i["status"] == "owned" and (i["price_checked_on"] or "") <= due.isoformat())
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
    if "shop_link" in data:
        vals["Shop_Link"] = clean_link(data["shop_link"])
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM Currencies WHERE Currencies_ShortName = %s", (vals["Currency"],))
        if not cur.fetchone():
            raise ValueError("Unknown currency")
        if tx is not None:
            cur.execute("SELECT 1 FROM Transactions WHERE Transactions_Id = %s", (tx,))
            if not cur.fetchone():
                raise ValueError("That transaction no longer exists.")
        if vals.get("Shop_Link"):
            cur.execute("SELECT Shop_Link FROM Inventory_Items WHERE Inventory_Items_Id = %s", (item_id,))
            if (cur.fetchone() or (None,))[0] != vals["Shop_Link"]:         # a new link: you were just on its page
                vals |= {"Price_Checked_On": None if shop_of(vals["Shop_Link"]) else date.today(), "Price_Problem": None}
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


# ── Shop prices ─────────────────────────────────────────────────────────────────────────────────

def _by_hand_before() -> date | None:
    """Links Oikos cannot read are due for a look when last looked at on or before this day (None = reminders are off)."""
    from database.asset_values import add_months, default_months
    months = default_months()
    return add_months(date.today(), -months) if months else None


def _found(cur, item_id: int, price: float, currency: str) -> bool:
    """Note a price read from the shop. True when it waits for review: not when it is the cost already recorded, or one you were shown before."""
    cur.execute("SELECT Replacement_Value::float, Currency FROM Inventory_Items WHERE Inventory_Items_Id = %s FOR UPDATE", (item_id,))
    row = cur.fetchone()
    if not row:
        return False
    old, own = row
    cur.execute("UPDATE Inventory_Items SET Price_Checked_On = CURRENT_DATE, Price_Problem = %s WHERE Inventory_Items_Id = %s",
                (None if own == currency else f"The shop's price is in {currency} and the item in {own}.", item_id))
    if own != currency:
        return False
    cur.execute("SELECT Price::float, Status FROM Inventory_Prices WHERE Inventory_Items_Id = %s ORDER BY Inventory_Prices_Id DESC LIMIT 1", (item_id,))
    last = cur.fetchone()
    if last and abs(last[0] - price) < 0.005:
        return False
    same = old is not None and abs(old - price) < 0.005
    cur.execute("UPDATE Inventory_Prices SET Status = 'kept' WHERE Inventory_Items_Id = %s AND Status = 'new'", (item_id,))      # replaced by today's
    cur.execute("INSERT INTO Inventory_Prices (Inventory_Items_Id, Price, Currency, Old_Value, Status) VALUES (%s, %s, %s, %s, %s)",
                (item_id, price, currency, old, "used" if same else "new"))
    return not same


def check_prices(item_id: int | None = None) -> str:
    """Read the shop price of every item still owned whose link leads to a shop Oikos can read, or of one item."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Inventory_Items_Id, Shop_Link FROM Inventory_Items WHERE Shop_Link IS NOT NULL AND "
                    + ("Inventory_Items_Id = %s" if item_id is not None else "Status = 'owned'") + " ORDER BY Inventory_Items_Id", (item_id,) if item_id is not None else None)
        rows = [r for r in cur.fetchall() if shop_of(r[1])]
    if item_id is not None and not rows:
        raise ValueError("Oikos cannot read this shop. Open the link and type the price.")
    reader, new, bad, seen = Reader(), 0, 0, {}
    for i, link in rows:
        try:
            if link not in seen:
                seen[link] = reader.price(link)
            price, currency = seen[link]
        except PriceError as e:
            bad += 1
            with db.get_db() as conn, conn.cursor() as cur:
                cur.execute("UPDATE Inventory_Items SET Price_Problem = %s WHERE Inventory_Items_Id = %s", (str(e), i))
            continue
        with db.get_db() as conn, conn.cursor() as cur:
            new += _found(cur, i, price, currency)
    return f"{len(rows)} shop prices read, {new} new" + (f", {bad} could not be read" if bad else "")


def review_prices(ids: list[int], use: bool) -> int:
    """Take the prices found as the cost to replace, or keep the old ones."""
    n = 0
    with db.get_db() as conn, conn.cursor() as cur:
        for pid in ids:
            cur.execute("""UPDATE Inventory_Prices SET Status = %s WHERE Inventory_Prices_Id = %s AND Status = 'new'
                           RETURNING Inventory_Items_Id, Price""", ("used" if use else "kept", int(pid)))
            r = cur.fetchone()
            if not r:
                continue
            n += 1
            if use:
                cur.execute("UPDATE Inventory_Items SET Replacement_Value = %s WHERE Inventory_Items_Id = %s", (r[1], r[0]))
    return n


def type_price(item_id: int, price) -> None:
    """The price you saw on a page Oikos cannot read; nothing given = looked, and the cost to replace is still right."""
    value = _money(price, "The price")
    if value == 0:
        raise ValueError("The price must be more than zero.")
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Replacement_Value, Currency FROM Inventory_Items WHERE Inventory_Items_Id = %s FOR UPDATE", (item_id,))
        row = cur.fetchone()
        if not row:
            raise LookupError("No such item")
        cur.execute("UPDATE Inventory_Items SET Price_Checked_On = CURRENT_DATE, Price_Problem = NULL WHERE Inventory_Items_Id = %s", (item_id,))
        if value is not None:
            cur.execute("UPDATE Inventory_Items SET Replacement_Value = %s WHERE Inventory_Items_Id = %s", (value, item_id))
            cur.execute("INSERT INTO Inventory_Prices (Inventory_Items_Id, Price, Currency, Old_Value, Status) VALUES (%s, %s, %s, %s, 'used')", (item_id, value, row[1], row[0]))


def get_price_alerts() -> list[dict]:
    """New prices that wait for review, and links to look at yourself."""
    items = [i for i in list_items()["items"] if i["status"] == "owned"]
    new = [p["id"] for i in items for p in i["prices"] if p["status"] == "new"]
    look = [i for i in items if i["look_up"]]
    out, link = [], "/reports?tab=home-inventory"
    if new:
        out.append({"level": "info", "type": "shop_prices", "key": "shop_prices:new:" + ",".join(map(str, sorted(new))), "link": link,
                    "message": f"🛒 **Shop prices** — {len(new)} new {'price' if len(new) == 1 else 'prices'} to review for your home inventory."})
    if look:
        out.append({"level": "info", "type": "shop_prices", "key": "shop_prices:look:" + ",".join(f"{i['id']}@{i['price_checked_on']}" for i in look), "link": link,
                    "message": f"🛒 **Shop prices** — {len(look)} {'link' if len(look) == 1 else 'links'} of your home inventory to open and check."})
    return out
