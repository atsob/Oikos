"""What your property, vehicles and other assets are worth (Reports → Asset Values): when each value was last checked, a suggestion for those that lose value, a
quick check against prices you look up, and an estimate of a home's market value that follows a house price index.

The value is the balance of the asset's account, so it counts in net worth. Nothing changes it but you: a new value is booked as a "Balance Adjustment" for the
difference, like one typed in the Cash Register, and can be undone the same way. A loss gets the category chosen for that asset, if any. The market estimate is shown next to it and counts nowhere.
"""
from __future__ import annotations

import csv
import io
import json
import logging
import statistics
from datetime import date, timedelta

from database.shop_prices import clean_link
from database import connection as db

log = logging.getLogger(__name__)
# a check whose entry was undone or deleted no longer counts
KEPT = "(k.Transactions_Id IS NULL OR EXISTS (SELECT 1 FROM Transactions x WHERE x.Transactions_Id = k.Transactions_Id))"
TYPES = ("Real Estate", "Vehicle", "Asset")
DEFAULT_MONTHS = 12
DEFAULT_DISCOUNT = 10.0
SETTLE_DAYS = 60                     # a purchase paid in parts: the first value counts once they are all in

# House price indexes of the ECB's data portal, by country: the national central bank's for Greece (flats, whole country), Eurostat's for the others.
INDEXES = {
    "GR": ("Greece", "Q.GR._T.N.RTF.TVAL.GR2.TB.N.IX"),
    **{c: (n, f"Q.{c}._T.N._TR.TVAL.4D0.TB.N.IX") for c, n in {
        "AT": "Austria", "BE": "Belgium", "BG": "Bulgaria", "CY": "Cyprus", "CZ": "Czechia", "DE": "Germany", "DK": "Denmark", "EE": "Estonia", "ES": "Spain",
        "FI": "Finland", "FR": "France", "HR": "Croatia", "HU": "Hungary", "IE": "Ireland", "IT": "Italy", "LT": "Lithuania", "LU": "Luxembourg", "LV": "Latvia",
        "MT": "Malta", "NL": "Netherlands", "PL": "Poland", "PT": "Portugal", "RO": "Romania", "SE": "Sweden", "SI": "Slovenia", "SK": "Slovakia"}.items()},
}

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS Asset_Valuations (
        Accounts_Id   INTEGER PRIMARY KEY REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
        Remind_Months INTEGER,
        Yearly_Pct    NUMERIC(6,2),
        Discount_Pct  NUMERIC(5,2),
        Link          TEXT,
        Notes         TEXT,
        Market_Value  NUMERIC(14,2),
        Market_Date   DATE,
        Index_Country VARCHAR(2),
        Loss_Category_Id INTEGER REFERENCES Categories(Categories_Id) ON DELETE SET NULL
    )""",
    "ALTER TABLE Asset_Valuations ADD COLUMN IF NOT EXISTS Loss_Category_Id INTEGER REFERENCES Categories(Categories_Id) ON DELETE SET NULL",
    """CREATE TABLE IF NOT EXISTS Asset_Value_Checks (
        Asset_Value_Checks_Id SERIAL PRIMARY KEY,
        Accounts_Id     INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
        Checked_On      DATE NOT NULL,
        Old_Value       NUMERIC(14,2) NOT NULL,
        New_Value       NUMERIC(14,2) NOT NULL,
        Prices          JSONB,
        Discount_Pct    NUMERIC(5,2),
        Transactions_Id INTEGER,
        Created_At      TIMESTAMPTZ NOT NULL DEFAULT now()
    )""",
    "CREATE INDEX IF NOT EXISTS idx_asset_value_checks ON Asset_Value_Checks (Accounts_Id, Checked_On)",
    """CREATE TABLE IF NOT EXISTS House_Price_Index (
        Country VARCHAR(2) NOT NULL,
        Quarter DATE NOT NULL,
        Value   NUMERIC(12,4) NOT NULL,
        PRIMARY KEY (Country, Quarter)
    )""",
]


def _num(v, what: str, lo: float, hi: float) -> float | None:
    if v in (None, ""):
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"{what} is not a number.")
    if not lo <= n <= hi:
        raise ValueError(f"{what} must be between {lo:g} and {hi:g}.")
    return round(n, 2)


def _day(v, what: str) -> date | None:
    if v in (None, ""):
        return None
    try:
        d = date.fromisoformat(str(v)[:10])
    except ValueError:
        raise ValueError(f"{what} is not a date.")
    if d > date.today():
        raise ValueError(f"{what} is in the future.")
    return d


def add_months(d: date, n: int) -> date:
    y, m = divmod(d.year * 12 + d.month - 1 + n, 12)
    last = (date(y + (m == 11), (m + 1) % 12 + 1, 1) - timedelta(days=1)).day
    return date(y, m + 1, min(d.day, last))


def default_months() -> int:
    from database.queries import _get_app_setting_lead_days
    return max(0, _get_app_setting_lead_days("assetCheckMonths", DEFAULT_MONTHS))


def _category_path(cur, category_id: int | None) -> str | None:
    """The full name of the category an asset's loss gets, e.g. "Automobile : Depreciation"."""
    cur.execute("""WITH RECURSIVE up AS (
                       SELECT Categories_Name::text AS path, Categories_Id_Parent FROM Categories WHERE Categories_Id = %s
                       UNION ALL
                       SELECT p.Categories_Name || ' : ' || up.path, p.Categories_Id_Parent FROM up JOIN Categories p ON p.Categories_Id = up.Categories_Id_Parent
                   ) SELECT path FROM up WHERE Categories_Id_Parent IS NULL""", (category_id,))
    row = cur.fetchone()
    return row[0] if row else None


def yearly_loss(points: list[tuple[date, float]]) -> float | None:
    """% lost a year between the first value (once a purchase paid in parts is complete) and the latest, or None when it did not fall or the time is too short.
    `points` = the value after each day it changed, oldest first."""
    if not points:
        return None
    start, settled = points[0][0], [p for p in points if (p[0] - points[0][0]).days <= SETTLE_DAYS]
    first, (end, last) = settled[-1][1], points[-1]
    years = (end - start).days / 365.25
    if years < 0.9 or not 0 < last < first:
        return None
    pct = (1 - (last / first) ** (1 / years)) * 100
    return round(pct, 1) if 0.1 <= pct <= 60 else None


def _round(v: float) -> float:
    step = 50 if v >= 1000 else 10 if v >= 100 else 1
    return float(round(v / step) * step)


def _accounts(cur, account_id: int | None = None) -> list[dict]:
    cur.execute(f"""
        SELECT a.Accounts_Id AS id, a.Accounts_Name AS name, a.Accounts_Type::text AS type, c.Currencies_ShortName AS currency,
               (SELECT MAX(k.Checked_On) FROM Asset_Value_Checks k WHERE k.Accounts_Id = a.Accounts_Id AND {KEPT}) AS last_checked, v.Remind_Months, v.Yearly_Pct::float AS yearly_pct, v.Discount_Pct::float AS discount_pct, v.Link, v.Notes,
               v.Market_Value::float AS market_value, v.Market_Date, v.Index_Country, v.Loss_Category_Id,
               (SELECT MAX(t.Date) FROM Transactions t WHERE t.Accounts_Id = a.Accounts_Id AND t.Date <= CURRENT_DATE AND NOT COALESCE(t.Is_Draft, FALSE)) AS last_entry,
               COALESCE((SELECT SUM(t.Total_Amount) FROM Transactions t WHERE t.Accounts_Id = a.Accounts_Id AND t.Date <= CURRENT_DATE
                         AND NOT COALESCE(t.Is_Draft, FALSE)), 0)::float AS value
        FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id LEFT JOIN Asset_Valuations v ON v.Accounts_Id = a.Accounts_Id
        WHERE a.Accounts_Type::text = ANY(%s) AND {'a.Accounts_Id = %s' if account_id is not None else 'a.Is_Active'}
        ORDER BY array_position(%s, a.Accounts_Type::text), LOWER(a.Accounts_Name)""",
                [list(TYPES)] + ([account_id] if account_id is not None else []) + [list(TYPES)])
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _estimate(cur, a: dict) -> dict | None:
    """The market value given, moved by the house price index from the quarter it was given for to the latest one."""
    if not a["market_value"]:
        return None
    out = {"value": a["market_value"], "date": a["market_date"].isoformat() if a["market_date"] else None, "now": None, "as_of": None}
    if a["index_country"] and a["market_date"]:
        cur.execute("SELECT Value::float FROM House_Price_Index WHERE Country = %s AND Quarter <= %s ORDER BY Quarter DESC LIMIT 1", (a["index_country"], a["market_date"]))
        base = cur.fetchone()
        cur.execute("SELECT Quarter, Value::float FROM House_Price_Index WHERE Country = %s ORDER BY Quarter DESC LIMIT 1", (a["index_country"],))
        last = cur.fetchone()
        if base and last:
            out |= {"now": round(a["market_value"] * last[1] / base[0], -2), "as_of": f"Q{(last[0].month - 1) // 3 + 1} {last[0].year}"}
    return out


def _describe(cur, a: dict, months: int) -> dict:
    today = date.today()
    cur.execute("""SELECT Date, SUM(SUM(Total_Amount)) OVER (ORDER BY Date)::float FROM Transactions
                   WHERE Accounts_Id = %s AND Date <= CURRENT_DATE AND NOT COALESCE(Is_Draft, FALSE) GROUP BY Date ORDER BY Date""", (a["id"],))
    points = cur.fetchall()
    seen = max((d for d in (a["last_checked"], a["last_entry"]) if d), default=None)
    if seen and points and seen > points[-1][0]:
        points.append((seen, a["value"]))
    every = a["remind_months"] if a["remind_months"] is not None else months
    due_on = add_months(seen, every) if seen and every > 0 else None
    found = yearly_loss(points) if a["type"] == "Vehicle" else None
    pct = a["yearly_pct"] if a["yearly_pct"] is not None else found
    suggested = None
    if pct and seen and a["value"] > 0:
        years = (today - seen).days / 365.25
        v = _round(a["value"] * (1 - pct / 100) ** years)
        if years >= 0.9 and v < a["value"]:
            suggested = v
    cur.execute(f"""SELECT Checked_On::text, Old_Value::float, New_Value::float, Prices, Discount_Pct::float FROM Asset_Value_Checks k
                   WHERE Accounts_Id = %s AND {KEPT} ORDER BY Checked_On DESC, Asset_Value_Checks_Id DESC LIMIT 20""", (a["id"],))
    checks = [dict(zip(("date", "old", "new", "prices", "discount_pct"), r)) for r in cur.fetchall()]
    return {"id": a["id"], "name": a["name"], "type": a["type"], "currency": a["currency"], "value": round(a["value"], 2), "last_checked": seen.isoformat() if seen else None,
            "last_entry": a["last_entry"].isoformat() if a["last_entry"] else None, "due_on": due_on.isoformat() if due_on else None,
            "due": bool(due_on and due_on <= today and abs(a["value"]) >= 0.005), "remind_months": a["remind_months"], "yearly_pct": a["yearly_pct"], "yearly_found": found,
            "suggested": suggested, "discount_pct": a["discount_pct"], "link": a["link"], "notes": a["notes"], "index_country": a["index_country"],
            "loss_category_id": a["loss_category_id"], "loss_category": _category_path(cur, a["loss_category_id"]),
            "market": _estimate(cur, a), "checks": checks}


def listing() -> dict:
    months = default_months()
    with db.get_db() as conn, conn.cursor() as cur:
        items = [_describe(cur, a, months) for a in _accounts(cur)]
        cur.execute("SELECT Country, MAX(Quarter) FROM House_Price_Index GROUP BY Country")
        have = dict(cur.fetchall())
    return {"items": items, "default_months": months, "default_discount": DEFAULT_DISCOUNT,
            "indexes": [{"country": c, "name": n, "loaded": c in have} for c, (n, _) in sorted(INDEXES.items(), key=lambda x: x[1][0])]}


def _one(cur, account_id: int) -> dict:
    rows = _accounts(cur, account_id)
    if not rows:
        raise LookupError("No such asset")
    return rows[0]


def save_settings(account_id: int, data: dict) -> None:
    country = str(data.get("index_country") or "").upper() or None
    if country and country not in INDEXES:
        raise ValueError("There is no house price index for that country.")
    market, on = _num(data.get("market_value"), "The market value", 0, 1e10) or None, _day(data.get("market_date"), "The date of the market value")
    if market and not on:
        raise ValueError("Give the date the market value was right.")
    months = _num(data.get("remind_months"), "The months between reminders", 0, 120)
    vals = {"Remind_Months": None if months is None else int(months), "Yearly_Pct": _num(data.get("yearly_pct"), "The yearly loss", 0, 90),
            "Discount_Pct": _num(data.get("discount_pct"), "The percentage taken off", 0, 90), "Link": clean_link(data.get("link")),
            "Notes": str(data.get("notes") or "").strip()[:1000] or None, "Market_Value": market, "Market_Date": on if market else None, "Index_Country": country if market else None}
    category = _num(data.get("loss_category_id"), "The category", 0, 2**31 - 1)
    vals["Loss_Category_Id"] = int(category) if category else None
    with db.get_db() as conn, conn.cursor() as cur:
        _one(cur, account_id)
        if vals["Loss_Category_Id"] and not _category_path(cur, vals["Loss_Category_Id"]):
            raise ValueError("That category no longer exists. Choose another one.")
        cols = list(vals)
        cur.execute(f"""INSERT INTO Asset_Valuations (Accounts_Id, {', '.join(cols)}) VALUES (%s, {', '.join(['%s'] * len(cols))})
                        ON CONFLICT (Accounts_Id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in cols)}""", [account_id, *vals.values()])
        need = False
        if vals["Index_Country"]:
            cur.execute("SELECT NOT EXISTS (SELECT 1 FROM House_Price_Index WHERE Country = %s)", (country,))
            need = cur.fetchone()[0]
    if need:                                 # the first estimate for a country need not wait for the monthly task
        try:
            download_indexes([country])
        except Exception as e:
            log.warning("House price index of %s not loaded: %s", country, e)


def middle(prices: list[float], discount: float) -> float:
    """The middle one of the prices asked, less the percentage by which asking prices are usually above what is paid."""
    return _round(statistics.median(prices) * (1 - discount / 100))


def set_value(account_id: int, data: dict) -> dict:
    """Book a new value, or the same one to say it was checked. The difference becomes one entry in the account."""
    value = _num(data.get("value"), "The value", 0, 1e10)
    if value is None:
        raise ValueError("Give the value.")
    on = _day(data.get("date"), "The date") or date.today()
    prices = [p for p in (_num(x, "A price", 0.01, 1e10) for x in (data.get("prices") or [])[:20]) if p]
    discount = _num(data.get("discount_pct"), "The percentage taken off", 0, 90)
    from database.crud import _get_or_create_payee_in_cur
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM Accounts WHERE Accounts_Id = %s FOR UPDATE", (account_id,))
        a = _one(cur, account_id)
        if a["last_entry"] and on < a["last_entry"]:
            raise ValueError(f"The account has an entry on {a['last_entry'].strftime('%d %b %Y')}: choose that day or a later one.")
        old = round(a["value"], 2)
        expected = _num(data.get("expected"), "The value shown", -1e12, 1e12)
        if expected is not None and abs(expected - old) >= 0.005:
            raise ValueError("The value has changed since this page was opened. Reload it and try again.")
        diff, tx = round(value - a["value"], 2), None
        if abs(diff) >= 0.005:
            cur.execute("""INSERT INTO Transactions (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared)
                           VALUES (%s, %s, %s, 'Balance Adjustment', %s, TRUE) RETURNING Transactions_Id""",
                        (account_id, on, _get_or_create_payee_in_cur(cur, "Balance Adjustment"), diff))
            tx = cur.fetchone()[0]
            if diff < 0 and a["loss_category_id"]:
                cur.execute("INSERT INTO Splits (Transactions_Id, Categories_Id, Amount) VALUES (%s, %s, %s)", (tx, a["loss_category_id"], diff))
        cur.execute("""INSERT INTO Asset_Value_Checks (Accounts_Id, Checked_On, Old_Value, New_Value, Prices, Discount_Pct, Transactions_Id)
                       VALUES (%s, %s, %s, %s, %s, %s, %s)""", (account_id, on, old, value, json.dumps(prices) if prices else None, discount if prices else None, tx))
    return {"transactions_id": tx, "difference": diff if tx else 0}


def get_alerts() -> list[dict]:
    """One reminder for the assets whose value was not checked for a year (or as many months as set, for all or for one)."""
    data = listing()
    due = [i for i in data["items"] if i["due"]]
    if not due:
        return []
    names = ", ".join(i["name"] for i in due[:5]) + (f" and {len(due) - 5} more" if len(due) > 5 else "")
    return [{"level": "info", "type": "asset_check", "key": "asset_check:" + ",".join(f"{i['id']}@{i['last_checked']}" for i in sorted(due, key=lambda i: i["id"])),
             "link": "/reports?tab=asset-values", "message": f"🏷️ **Check what your assets are worth** — {names}."}]


def download_indexes(countries: list[str] | None = None) -> int:
    """The house price indexes in use, from the ECB's data portal (free, no key). Returns how many quarters were saved."""
    import requests
    with db.get_db() as conn, conn.cursor() as cur:
        if countries is None:
            cur.execute("SELECT DISTINCT Index_Country FROM Asset_Valuations WHERE Index_Country IS NOT NULL")
            countries = [r[0] for r in cur.fetchall()]
    n = 0
    for c in countries:
        r = requests.get(f"https://data-api.ecb.europa.eu/service/data/RESR/{INDEXES[c][1]}", params={"format": "csvdata", "startPeriod": "1997-Q1"}, timeout=(10, 45),
                         headers={"User-Agent": "Mozilla/5.0"})
        r.raise_for_status()
        rows = []
        for x in csv.DictReader(io.StringIO(r.text)):
            period, value = x.get("TIME_PERIOD") or "", x.get("OBS_VALUE") or ""
            try:
                year, q = period.split("-Q")
                v = float(value)
                if v > 0:                    # not a gap (NaN)
                    rows.append((c, date(int(year), int(q) * 3 - 2, 1), v))
            except ValueError:
                continue
        if not rows:
            raise RuntimeError(f"No house price index for {INDEXES[c][0]} in the ECB's answer")
        with db.get_db() as conn, conn.cursor() as cur:
            cur.executemany("""INSERT INTO House_Price_Index (Country, Quarter, Value) VALUES (%s, %s, %s)
                               ON CONFLICT (Country, Quarter) DO UPDATE SET Value = EXCLUDED.Value""", rows)
        n += len(rows)
    return n


def monthly_update() -> str:
    """The scheduled task: the house price indexes in use, then the shop prices of the inventory. One failing does not stop the other."""
    from database import inventory
    done, failed = [], []
    for what, fn in (("house price index", download_indexes), ("shop prices", inventory.check_prices)):
        try:
            r = fn()
            done.append(r if isinstance(r, str) else f"{r} quarters of the house price indexes")
        except Exception as e:
            log.exception("Asset values: %s failed", what)
            failed.append(f"{what}: {str(e)[:200]}")
    if failed:
        raise RuntimeError("; ".join(failed + done))
    return "; ".join(done)
