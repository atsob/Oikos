"""Support / Resistance alerts for the Dashboard (group "sr").

Scope: current holdings, the Watchlist, and the currencies you are exposed to
(non-EUR cash in active non-Brokerage/Margin accounts, plus securities quoted in them),
each worth at least the App Settings minimum (`srAlertMinValue`, €500 by default). Not
every security in the database: those are reference data, and Market Watch covers the
broad market.

Levels come from database/technical.py — the same calculation the price charts draw —
over a fixed one-year window of daily closes (not whatever period a chart shows), and
only meaningful ones count: at least two touches, or the period's own high or low.

Events, on daily closes:
  * support broken / resistance broken — two consecutive closes beyond a level (by
    more than half its zone) within the last 10 trading days, with the latest close
    still beyond it. Levels for this are taken from the year before those 10 days, so
    a level the price has just broken is still the level it was. The price chart, which
    draws the levels as they are today, shows that same price on the other side (a
    broken support as Resistance), so the alert says so, and names the next level.
  * near support / near resistance — the latest close within max(0.75%, a quarter of
    the reversal threshold) of the nearest level on that side, and not through it.
  * support tested / resistance tested — the same closeness, but the price came from the
    other side: the last close outside that band was beyond the level (a fall through a
    support, a rise through a resistance) and it is not yet a confirmed break. A level
    the price has just dropped under is still the support it was, not a resistance to
    sell into, so it is not called "near resistance".
  * narrow range — near support and near resistance at once: the two levels are closer
    together than the "near" band (common for a bond ETF), so the price is boxed in
    rather than about to bounce off either side. One alert names both levels; a close
    beyond either is the signal (a break alert follows).
  * a test with the next level close ahead on the same side (a resistance just risen
    through, the next resistance within the "near" band above) is one alert: the test
    names that next level, with no separate "near" alert for it.
  * a break with the price still close to the broken level is one alert too: the break
    says the level has changed sides, with no separate "near" alert for that level.

Wording follows the scope: a holding gets risk / profit context from its unrealized
P&L (a broken support while at a loss is an error; near resistance while 30% or more
up suggests taking profit), a Watchlist security entry wording (near support — a
possible entry; resistance broken — a breakout), a currency the euro value of your
exposure to it. Each alert carries a stable `key` naming the level, so dismissing one
silences that event at that level only.
"""
from __future__ import annotations

import logging
from datetime import date, timedelta

import pandas as pd

from database import technical
from database.connection import get_connection

log = logging.getLogger(__name__)

WINDOW_DAYS = 365
BREAK_BARS = 10
PROFIT_TAKE_PCT = 30.0


def _settings() -> dict:
    try:
        conn = get_connection()
        with conn.cursor() as cur:
            cur.execute("SELECT Pref_Value FROM User_Preferences WHERE Pref_Key = 'app-settings'")
            row = cur.fetchone()
        conn.close()
        return (row[0] or {}) if row else {}
    except Exception:
        return {}


def _meaningful(levels: list[dict]) -> list[dict]:
    return [l for l in levels if l["touches"] >= 2 or l.get("extreme")]


def _fmt(v: float) -> str:
    return f"{v:,.4f}"


def events(points: list[dict]) -> list[dict]:
    """Support / resistance events of one series (see the module docstring):
    [{event, level, touches, extreme, close, distance_pct}]."""
    if len(points) < technical.MIN_POINTS + BREAK_BARS:
        return []
    closes = [float(p["close"]) for p in points]
    c0 = closes[-1]
    out: list[dict] = []
    broke = set()

    prior = technical.analyse(points[:-BREAK_BARS])
    if prior:
        half = prior["zone"] / 2
        ref = closes[-BREAK_BARS - 1]
        recent = closes[-BREAK_BARS:]
        sup = [l for l in _meaningful(prior["levels"]) if l["price"] < ref]
        res = [l for l in _meaningful(prior["levels"]) if l["price"] > ref]

        def two_beyond(test) -> int | None:
            """Index in `recent` of the second of the first two consecutive closes beyond the level — when the break was confirmed."""
            return next((i + 1 for i in range(len(recent) - 1) if test(recent[i]) and test(recent[i + 1])), None)

        def momentum(n: int, falling: bool, test) -> dict:
            """What the price has done since it first closed beyond the level (the confirmation can come days later, after a close back
            inside): its furthest close in the break's direction, how far it has come back from it, and the run of closes (up to the
            last) moving back toward the level."""
            first = next(i for i, c in enumerate(recent) if test(c))
            since = closes[-BREAK_BARS + first:]
            best = min(since) if falling else max(since)
            back = (c0 / best - 1) * 100 * (1 if falling else -1)           # % retraced from that extreme
            run = 0
            for k in range(len(closes) - 1, 0, -1):
                if (closes[k] > closes[k - 1]) if falling else (closes[k] < closes[k - 1]): run += 1
                else: break
            return {"confirmed": str(points[-BREAK_BARS + n].get("date", ""))[:10], "extreme_since": best, "retrace_pct": back, "back_run": run}

        # The nearest broken level on each side (the highest broken support, lowest broken resistance).
        for l in sorted(sup, key=lambda l: -l["price"]):
            below = lambda c, p=l["price"]: c < p - half
            n = two_beyond(below)
            if n is not None and below(c0):
                out.append({"event": "support_break", **l, **momentum(n, True, below)}); broke.add("support"); break
        for l in sorted(res, key=lambda l: l["price"]):
            above = lambda c, p=l["price"]: c > p + half
            n = two_beyond(above)
            if n is not None and above(c0):
                out.append({"event": "resistance_break", **l, **momentum(n, False, above)}); broke.add("resistance"); break

    full = technical.analyse(points)
    if full:
        near = max(0.0075, full["threshold"] / 4)
        lv = _meaningful(full["levels"])
        sup = sorted((l for l in lv if l["price"] < c0), key=lambda l: -l["price"])
        res = sorted((l for l in lv if l["price"] > c0), key=lambda l: l["price"])

        def came_from_beyond(p: float, above: bool) -> bool:
            """Whether the last close outside the "near" band around level p was on its other side (above it when `above`)."""
            prev = next((c for c in reversed(closes[:-1]) if abs(c - p) / p > near), None)
            return prev is not None and (prev > p if above else prev < p)

        def tested(l: dict, above: bool) -> dict:
            return {"event": "support_test" if above else "resistance_test", **l,
                    "prev_close": closes[-2], "day_pct": (c0 / closes[-2] - 1) * 100 if closes[-2] else None}

        # A level just crossed is a test of what it was (a support just fallen through is still the support), unless that break is confirmed.
        if sup and (c0 - sup[0]["price"]) / c0 <= near:
            if not came_from_beyond(sup[0]["price"], False):
                if "support" not in broke: out.append({"event": "support_near", **sup[0]})
            elif "resistance" not in broke:
                out.append(tested(sup[0], False))
        if res and (res[0]["price"] - c0) / c0 <= near:
            if not came_from_beyond(res[0]["price"], True):
                if "resistance" not in broke: out.append({"event": "resistance_near", **res[0]})
            elif "support" not in broke:
                out.append(tested(res[0], True))
        # A level just broken is the nearest one on the other side now (a broken support is resistance): the break alert says so, so
        # there is no separate "near" alert for it. The two come from different windows, so the same level can differ within its zone.
        zone = max(prior["zone"], full["zone"]) if prior else full["zone"]
        for brk, near_ev in (("support_break", "resistance_near"), ("resistance_break", "support_near")):
            b = next((e for e in out if e["event"] == brk), None)
            if b:
                out = [e for e in out if not (e["event"] == near_ev and abs(e["price"] - b["price"]) <= zone)]
        # Near both sides at once: one "narrow range" event instead of two (see the module docstring).
        ns = next((e for e in out if e["event"] == "support_near"), None)
        nr = next((e for e in out if e["event"] == "resistance_near"), None)
        if ns and nr:
            out = [e for e in out if e is not ns and e is not nr]
            out.append({**ns, "event": "range_near", "upper": nr})
        # A level being tested with the next level on the same side close ahead (a resistance just risen through and the next
        # resistance above): one story, so the test names that next level and there is no separate "near" alert for it.
        for test, near_ev in (("resistance_test", "resistance_near"), ("support_test", "support_near")):
            t = next((e for e in out if e["event"] == test), None)
            n = next((e for e in out if e["event"] == near_ev), None)
            if t and n:
                t["ahead"] = {k: v for k, v in n.items() if k != "event"}
                out = [e for e in out if e is not n]
        for e in out:      # after a break, the next level the chart shows beyond the price (S1 / R1 there)
            if e["event"] == "support_break" and sup:
                e["next_level"] = sup[0]
            elif e["event"] == "resistance_break" and res:
                e["next_level"] = res[0]
    for e in out:
        e["close"] = c0
        e["distance_pct"] = (e["price"] / c0 - 1) * 100
        for k in ("upper", "ahead"):
            if e.get(k):
                e[k] = {**e[k], "distance_pct": (e[k]["price"] / c0 - 1) * 100}
    return out


def _range_text(name: str, e: dict) -> str:
    """A price boxed between a support and a resistance closer together than the "near" band: both levels, and what to watch."""
    up = e["upper"]
    width = (up["price"] / e["price"] - 1) * 100

    def lvl(l: dict, side: str) -> str:      # "**4.8766** (5 touches, 0.4% below)"
        t, d = _level_text(l), f"{abs(l['distance_pct']):.1f}% {side}"
        return f"{t[:-1]}, {d})" if t.endswith(")") else f"{t} ({d})"
    return (f"{name} at {_fmt(e['close'])}, between support {lvl(e, 'below')} and resistance {lvl(up, 'above')}, {width:.1f}% apart. "
            f"A close beyond either is the signal.")


def _level_text(e: dict) -> str:
    what = (f"{e['touches']} touches" if e["touches"] > 1 else "") if not e.get("extreme") else \
        ("1-year high" if e["extreme"] == "high" else "1-year low") + (f", {e['touches']} touches" if e["touches"] > 1 else "")
    return f"**{_fmt(e['price'])}**" + (f" ({what})" if what else "")


def _beyond(e: dict) -> str:
    """How far the last close is past a broken level, as a % of the level."""
    return f"{abs(e['close'] / e['price'] - 1) * 100:.1f}"


def _after_break(e: dict) -> str:
    """What a broken level has become — a broken support is resistance now (price below it), a broken resistance support — and the next level
    the chart shows, so the alert and the chart's own Support / Resistance lines read the same."""
    nxt = e.get("next_level")       # only a level that has held before counts (2+ touches, or the year's high / low), as for the break itself
    if e["event"] == "support_break":
        return " That level is now resistance" + (f"; the next support that has held is {_level_text(nxt)}." if nxt else ".")
    return " That level is now support" + (f"; the next resistance that has held is {_level_text(nxt)}." if nxt else ".")


def _when(e: dict) -> str:
    """When the two closes beyond the level were confirmed — they are not necessarily the latest two."""
    return f" (confirmed {e['confirmed']})" if e.get("confirmed") else ""


def _fading(e: dict) -> str:
    """A break the price is already walking back — falling for days after a resistance break, recovering after a support break — says so,
    so a "Resistance broken" alert doesn't read as a live breakout while the price is sliding back toward the level."""
    back, run = e.get("retrace_pct") or 0.0, e.get("back_run") or 0
    if back < 1.0 and run < 2:
        return ""
    up = e["event"] == "resistance_break"
    parts = []
    if run >= 2:
        parts.append(f"{'down' if up else 'up'} {run} sessions running")
    if back >= 1.0:
        parts.append(f"{back:.1f}% off its post-break {'high' if up else 'low'} of {_fmt(e['extreme_since'])}")
    return (f" ⚠️ It is already {'fading' if up else 'recovering'}: {', '.join(parts)}"
            f"; a close back {'under' if up else 'over'} the level would undo the break.")


def _test_text(name: str, e: dict) -> str:
    """A level the price has just crossed but not yet broken (see the module docstring): which way it came, how far past it is now."""
    day = e.get("day_pct")
    move = f" ({'+' if day >= 0 else '−'}{abs(day):.1f}% on the day)" if day is not None and abs(day) >= 0.05 else ""
    a = e.get("ahead")      # the next level on the same side, close by (see events())
    if e["event"] == "support_test":
        nxt = f" The next support, {_level_text(a)}, is {abs(a['distance_pct']):.1f}% below." if a else ""
        return (f"{name} fell through support {_level_text(e)} and is now {_fmt(e['close'])}{move}, {abs(e['distance_pct']):.1f}% below it. "
                f"Two closes in a row clearly below it would confirm the break; a close back above it and the support held.{nxt}")
    nxt = f" The next resistance, {_level_text(a)}, is {abs(a['distance_pct']):.1f}% above." if a else ""
    return (f"{name} rose through resistance {_level_text(e)} and is now {_fmt(e['close'])}{move}, {abs(e['distance_pct']):.1f}% above it. "
            f"Two closes in a row clearly above it would confirm the breakout; a close back below it and the resistance held.{nxt}")


def _pnl_clause(pnl: float | None, cost: float | None) -> str:
    if pnl is None or not cost or cost <= 0:
        return ""
    pct = pnl / cost * 100
    return f" You're {'📈 up' if pnl >= 0 else '📉 down'} {abs(pct):.1f}% (€{abs(pnl):,.2f}) vs cost."


def _accounts_clause(accounts: list[dict]) -> str:
    """Up / down vs cost for each account holding the security — one security held in several accounts can be up in one and down in
    another, and a position moved in without a cost basis would otherwise turn the combined figure into nonsense."""
    parts = []
    for a in accounts:
        if a["cost_eur"] and a["cost_eur"] > 0:
            pnl = a["value_eur"] - a["cost_eur"]
            parts.append(f"**{a['account']}** {'📈 up' if pnl >= 0 else '📉 down'} {abs(pnl / a['cost_eur'] * 100):.1f}% (€{abs(pnl):,.2f})")
        else:
            parts.append(f"**{a['account']}** no cost basis recorded (€{a['value_eur']:,.2f} held)")
    return " Vs cost, by account: " + "; ".join(parts) + "."


def _holding_alert(name: str, e: dict, pnl: float | None, cost: float | None, accounts: list[dict] | None = None) -> tuple[str, str]:
    ev, lvl, close = e["event"], _level_text(e), _fmt(e["close"])
    pct = (pnl / cost * 100) if pnl is not None and cost else None
    clause = _accounts_clause(accounts) if accounts and len(accounts) > 1 else _pnl_clause(pnl, cost)
    if ev == "support_break":
        level = "error" if pnl is not None and pnl < 0 else "warning"
        return level, (f"🔻 **Support broken** — {name} closed below support {lvl} on two days running{_when(e)}; now {close}, "
                       f"{_beyond(e)}% below it.{_after_break(e)}{_fading(e)}{clause} Worth reviewing the position — your stop or thesis.")
    if ev == "range_near":
        return "info", f"↔️ **In a narrow range** — {_range_text(name, e)}{clause}"
    if ev == "support_near":
        level = "warning" if pnl is not None and pnl < 0 else "info"
        return level, (f"🟢 **Near support** — {name} at {close}, {abs(e['distance_pct']):.1f}% above support {lvl}.{clause}")
    if ev == "support_test":
        level = "warning" if pnl is not None and pnl < 0 else "info"
        return level, f"🟠 **Testing support** — {_test_text(name, e)}{clause}"
    if ev == "resistance_test":
        return "info", f"🟢 **Testing resistance** — {_test_text(name, e)}{clause}"
    if ev == "resistance_near":
        if pct is not None and pct >= PROFIT_TAKE_PCT:
            return "warning", (f"🔴 **Near resistance** — {name} at {close}, {abs(e['distance_pct']):.1f}% below resistance {lvl}."
                               f"{clause} Consider taking profit or rebalancing.")
        return "info", f"🔴 **Near resistance** — {name} at {close}, {abs(e['distance_pct']):.1f}% below resistance {lvl}.{clause}"
    return "info", (f"🚀 **Resistance broken** — {name} closed above resistance {lvl} on two days running{_when(e)}; now {close}, "
                    f"{_beyond(e)}% above it.{_after_break(e)}{_fading(e)}{clause}")


def _watch_alert(name: str, e: dict) -> tuple[str, str]:
    ev, lvl, close = e["event"], _level_text(e), _fmt(e["close"])
    if ev in ("support_test", "resistance_test"):
        return "info", f"👀 **Testing {'support' if ev == 'support_test' else 'resistance'}** (Watchlist) — {_test_text(name, e)}"
    if ev == "range_near":
        return "info", f"↔️ **In a narrow range** (Watchlist) — {_range_text(name, e)}"
    if ev == "support_near":
        return "info", f"👀 **Near support** (Watchlist) — {name} at {close}, {abs(e['distance_pct']):.1f}% above support {lvl}: a possible entry."
    if ev == "resistance_break":
        return "info", f"🚀 **Breakout** (Watchlist) — {name} closed above resistance {lvl} on two days running{_when(e)}; now {close}.{_after_break(e)}{_fading(e)}"
    if ev == "support_break":
        return "info", f"🔻 **Support broken** (Watchlist) — {name} closed below support {lvl}; now {close}.{_after_break(e)}{_fading(e)} It may have further to fall."
    return "info", f"🔴 **Near resistance** (Watchlist) — {name} at {close}, {abs(e['distance_pct']):.1f}% below resistance {lvl}."


def _currency_alert(code: str, e: dict, exposure_eur: float) -> tuple[str, str]:
    ev, lvl, close = e["event"], _level_text(e), _fmt(e["close"])
    exp = f" Affects €{exposure_eur:,.0f} of your exposure."
    if ev in ("support_test", "resistance_test"):
        return "info", f"{'🟠' if ev == 'support_test' else '🟢'} **{code} testing {'support' if ev == 'support_test' else 'resistance'}** vs EUR — {_test_text(code, e)}{exp}"
    if ev == "support_break":
        return "warning", f"🔻 **{code} broke support** vs EUR — closed below {lvl} on two days running{_when(e)}; now {close}.{_after_break(e)}{_fading(e)}{exp}"
    if ev == "resistance_break":
        return "info", f"🚀 **{code} broke resistance** vs EUR — closed above {lvl} on two days running{_when(e)}; now {close}.{_after_break(e)}{_fading(e)}{exp}"
    if ev == "range_near":
        return "info", f"↔️ **{code} in a narrow range** vs EUR — {_range_text(code, e)}{exp}"
    if ev == "support_near":
        return "info", f"🟢 **{code} near support** vs EUR — at {close}, {abs(e['distance_pct']):.1f}% above {lvl}.{exp}"
    return "info", f"🔴 **{code} near resistance** vs EUR — at {close}, {abs(e['distance_pct']):.1f}% below {lvl}.{exp}"


def get_sr_alerts(today: date | None = None) -> list[dict]:
    today = today or date.today()
    start = today - timedelta(days=WINDOW_DAYS)
    min_value = float(_settings().get("srAlertMinValue") or 500)
    conn = get_connection()
    try:
        fx = pd.read_sql("""SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1 AS cid, FX_Rate::float AS rate
                            FROM Historical_FX WHERE Date <= %(t)s ORDER BY Currencies_Id_1, Date DESC""", conn, params={"t": today})
        from api.access import scope_sql, restricted_now      # a restricted user's levels and P&L cover their own accounts only
        holdings = pd.read_sql(f"""
            WITH px AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices
                        WHERE Date <= %(t)s ORDER BY Securities_Id, Date DESC),
                 fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX
                        WHERE Date <= %(t)s ORDER BY Currencies_Id_1, Date DESC)
            SELECT s.Securities_Id AS sid, s.Securities_Name AS name, s.Currencies_Id AS cid,
                   SUM(h.Quantity)::float AS qty,
                   SUM(h.Quantity * px.Close * COALESCE(fx.FX_Rate, 1))::float AS value_eur,
                   SUM(h.Quantity * COALESCE(h.Fifo_Avg_Cost_EUR, 0))::float AS cost_eur,
                   SUM(h.Quantity * px.Close)::float AS value_local
            FROM Holdings h JOIN Securities s ON s.Securities_Id = h.Securities_Id
            JOIN px ON px.Securities_Id = h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
            WHERE h.Quantity > 0 {scope_sql('h.Accounts_Id')}
            GROUP BY s.Securities_Id, s.Securities_Name, s.Currencies_Id
        """, conn, params={"t": today})
        by_account = pd.read_sql(f"""
            WITH px AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices
                        WHERE Date <= %(t)s ORDER BY Securities_Id, Date DESC),
                 fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX
                        WHERE Date <= %(t)s ORDER BY Currencies_Id_1, Date DESC)
            SELECT h.Securities_Id AS sid, a.Accounts_Name AS account,
                   SUM(h.Quantity * px.Close * COALESCE(fx.FX_Rate, 1))::float AS value_eur,
                   SUM(h.Quantity * COALESCE(h.Fifo_Avg_Cost_EUR, 0))::float AS cost_eur
            FROM Holdings h JOIN Securities s ON s.Securities_Id = h.Securities_Id
            JOIN Accounts a ON a.Accounts_Id = h.Accounts_Id
            JOIN px ON px.Securities_Id = h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
            WHERE h.Quantity > 0 {scope_sql('h.Accounts_Id')}
            GROUP BY h.Securities_Id, a.Accounts_Id, a.Accounts_Name
            ORDER BY h.Securities_Id, value_eur DESC
        """, conn, params={"t": today})
        watch = pd.read_sql("""SELECT w.Securities_Id AS sid, s.Securities_Name AS name FROM Watchlist w
                               JOIN Securities s ON s.Securities_Id = w.Securities_Id""" + (" WHERE FALSE" if restricted_now() else ""), conn)
        cash = pd.read_sql(f"""SELECT Currencies_Id AS cid, SUM(Accounts_Balance)::float AS bal FROM Accounts
                              WHERE Is_Active = TRUE AND Accounts_Type NOT IN ('Brokerage','Margin') {scope_sql('Accounts_Id')} GROUP BY Currencies_Id""", conn)
        cur_names = pd.read_sql("SELECT Currencies_Id AS cid, TRIM(Currencies_ShortName) AS code FROM Currencies", conn)
        base = pd.read_sql("""SELECT Currencies_Id_2 AS cid FROM Historical_FX GROUP BY Currencies_Id_2
                              ORDER BY COUNT(*) DESC LIMIT 1""", conn)

        held = holdings[holdings["value_eur"].abs() >= min_value]
        held_ids = set(int(x) for x in held["sid"])
        watch = watch[~watch["sid"].isin(holdings["sid"])]  # held positions get holding wording
        sec_ids = sorted(held_ids | set(int(x) for x in watch["sid"]))

        rate = {int(r.cid): float(r.rate) for r in fx.itertuples()}
        base_id = int(base["cid"].iloc[0]) if not base.empty else None
        exposure: dict[int, float] = {}
        for r in cash.itertuples():
            exposure[int(r.cid)] = exposure.get(int(r.cid), 0.0) + float(r.bal or 0) * rate.get(int(r.cid), 1.0)
        for r in holdings.itertuples():
            exposure[int(r.cid)] = exposure.get(int(r.cid), 0.0) + float(r.value_eur or 0)
        cur_ids = sorted(c for c, v in exposure.items() if c != base_id and c in rate and abs(v) >= min_value)

        prices = pd.read_sql("""SELECT Securities_Id AS sid, Date::text AS date, Close::float AS close, High::float AS high, Low::float AS low
                                FROM Historical_Prices WHERE Securities_Id = ANY(%(ids)s) AND Date > %(s)s AND Date <= %(t)s
                                  AND Close IS NOT NULL ORDER BY Securities_Id, Date""",
                             conn, params={"ids": sec_ids or [-1], "s": start, "t": today})
        rates = pd.read_sql("""SELECT Currencies_Id_1 AS cid, Date::text AS date, FX_Rate::float AS close FROM Historical_FX
                               WHERE Currencies_Id_1 = ANY(%(ids)s) AND Date > %(s)s AND Date <= %(t)s ORDER BY Currencies_Id_1, Date""",
                            conn, params={"ids": cur_ids or [-1], "s": start, "t": today})
    finally:
        conn.close()

    def series(df: pd.DataFrame, key: str, ident: int) -> list[dict]:
        g = df[df[key] == ident]
        pts = g.drop(columns=[key]).to_dict("records")
        for p in pts:
            for k in ("high", "low"):
                if k in p and p[k] is not None and pd.isna(p[k]):
                    p[k] = None
        return pts

    results: list[dict] = []

    def add(level: str, message: str, e: dict, scope: str, **ids):
        ident = ids.get("securities_id") or ids.get("currencies_id")
        results.append({
            "level": level, "message": message, "type": f"sr_{e['event']}", "group": "sr", "scope": scope,
            # a range names both its levels: it is a new alert (not silenced by a dismissal) once either level moves
            "key": f"sr:{scope}:{ident}:{e['event']}:{e['price']:.6g}" + (f":{e['upper']['price']:.6g}" if e.get("upper") else ""), **ids,
        })

    for r in held.itertuples():
        try:
            accounts = by_account[by_account["sid"] == int(r.sid)].to_dict("records")
            # P&L over the accounts that have a cost basis only: shares moved in with none would make the whole position look like a pure gain.
            priced = [a for a in accounts if a["cost_eur"] and a["cost_eur"] > 0]
            cost_all = sum(a["cost_eur"] for a in priced)
            pnl = (sum(a["value_eur"] for a in priced) - cost_all) if cost_all > 0 else None
            for e in events(series(prices, "sid", int(r.sid))):
                level, msg = _holding_alert(r.name, e, pnl, cost_all or None, accounts)
                add(level, msg, e, "holding", securities_id=int(r.sid))
        except Exception as ex:  # one bad series never hides the others
            log.warning("S/R alerts for security %s failed: %s", r.sid, ex)
    for r in watch.itertuples():
        try:
            for e in events(series(prices, "sid", int(r.sid))):
                level, msg = _watch_alert(r.name, e)
                add(level, msg, e, "watchlist", securities_id=int(r.sid))
        except Exception as ex:
            log.warning("S/R alerts for watchlist security %s failed: %s", r.sid, ex)
    codes = {int(r.cid): r.code for r in cur_names.itertuples()}
    for cid in cur_ids:
        try:
            for e in events(series(rates, "cid", cid)):
                level, msg = _currency_alert(codes.get(cid, str(cid)), e, exposure[cid])
                add(level, msg, e, "currency", currencies_id=cid)
        except Exception as ex:
            log.warning("S/R alerts for currency %s failed: %s", cid, ex)
    return results
