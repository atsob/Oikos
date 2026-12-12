"""Security detail endpoints: transactions, holdings, dividends, corporate actions, price anomalies."""
from fastapi import APIRouter, Query, HTTPException
from typing import Optional
import json
import math
import pandas as pd
from database.connection import get_db, get_connection
from api.routers.investments import _upsert_cash_transaction, _build_inv_description, _find_or_create_payee
from api.routers.register import _refresh_balance

router = APIRouter()


def _ensure_corporate_action_enum():
    """Add enum values that may not exist in older DB installs."""
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            DO $$ BEGIN
                ALTER TYPE corporate_action_type ADD VALUE IF NOT EXISTS 'Return of Capital';
            EXCEPTION WHEN duplicate_object THEN NULL;
            END $$;
        """)
        conn.commit()

_ensure_corporate_action_enum()


def _df(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


# ── Investment Transactions ───────────────────────────────────────────────────

@router.get("/{sec_id}/transactions")
def get_security_transactions(sec_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT i.investments_id AS id,
                   i.accounts_id,
                   i.securities_id,
                   a.accounts_name AS account,
                   i.date::text AS date,
                   i.action,
                   i.quantity,
                   i.price_per_share,
                   i.commission,
                   i.fx_rate,
                   i.total_amount_seccur AS total_sec_cur,
                   i.total_amount_acccur AS total_acc_cur,
                   i.tax_amount,
                   i.instrument_type,
                   c.currencies_shortname AS currency,
                   i.description,
                   i.transactions_id,
                   tx.accounts_id AS cash_account_id,
                   SUM(CASE
                       WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                       WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                       ELSE 0 END) OVER (
                           PARTITION BY i.accounts_id
                           ORDER BY i.date, i.investments_id
                           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                       ) AS qty_held
            FROM investments i
            JOIN accounts a ON a.accounts_id = i.accounts_id
            LEFT JOIN currencies c ON c.currencies_id = a.currencies_id
            LEFT JOIN transactions tx ON tx.transactions_id = i.transactions_id
            WHERE i.securities_id = %(sid)s
            ORDER BY i.date DESC, i.investments_id DESC
        """, conn, params={"sid": sec_id})
    return _df(df)


@router.get("/{sec_id}/holdings")
def get_security_holdings(sec_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT a.accounts_name AS account,
                   h.quantity AS qty_held,
                   ROUND((h.quantity * COALESCE(h.fifo_avg_price, h.simple_avg_price, 0))::numeric, 2) AS cost_basis
            FROM holdings h
            JOIN accounts a ON a.accounts_id = h.accounts_id
            WHERE h.securities_id = %(sid)s
              AND h.quantity != 0
            ORDER BY a.accounts_name
        """, conn, params={"sid": sec_id})
        price_df = pd.read_sql("""
            SELECT Close AS price, Date::text AS price_date
            FROM Historical_Prices
            WHERE Securities_Id = %(sid)s
            ORDER BY Date DESC LIMIT 1
        """, conn, params={"sid": sec_id})

    latest_price = float(price_df["price"].iloc[0]) if not price_df.empty else None
    price_date = price_df["price_date"].iloc[0] if not price_df.empty else None
    records = _df(df)
    for r in records:
        qty = float(r["qty_held"] or 0)
        cost = float(r["cost_basis"] or 0)
        cur_val = round(qty * latest_price, 2) if latest_price and qty else None
        r["current_value"] = cur_val
        r["unrealised_pnl"] = round(cur_val - cost, 2) if cur_val is not None else None
    return {"holdings": records, "latest_price": latest_price, "price_date": price_date}


# ── Fund Composition (Portfolio X-Ray look-through data) ─────────────────────

@router.get("/{sec_id}/fund-composition")
def get_security_fund_composition(sec_id: int):
    with get_db() as conn:
        comp_df = pd.read_sql("SELECT * FROM Fund_Composition WHERE Securities_Id = %(sid)s", conn, params={"sid": sec_id})
        # Same match rule Stock Overlap already uses to link a fund's constituent back
        # to a registered Security (get_security_fund_membership below, and X-Ray Stock
        # Overlap's fund_constituents CTE): Symbol = that Security's own Yahoo_Ticker.
        # When matched, the frontend shows the security's own (always-current) name as
        # a link to its page instead of the free-text Holding_Name column — editing the
        # name of a security you already track belongs on that security's own page, not
        # duplicated here where it could drift out of sync with it.
        # Ordered by weight, not Rank: Rank only keeps Yahoo's rows and the manual ones (stored at
        # Rank >= 100 so they never collide) apart, so a manual row heavier than a Yahoo one would
        # otherwise sit below it.
        holdings_df = pd.read_sql("""
            SELECT fth.Fund_Holding_Id AS id, fth.Rank AS rank, fth.Symbol AS symbol, fth.Holding_Name AS holding_name,
                   fth.Weight_Pct AS weight_pct, fth.Source AS source,
                   sec2.Securities_Id AS matched_securities_id, sec2.Securities_Name AS matched_name
            FROM Fund_Top_Holdings fth
            -- Two securities can share a Yahoo ticker (e.g. a stock entered twice); take one, or every holding would be
            -- listed once per match — and deleting one of the copies would delete the one row they all are.
            LEFT JOIN LATERAL (
                SELECT s2.Securities_Id, s2.Securities_Name FROM Securities s2
                WHERE s2.Yahoo_Ticker = fth.Symbol
                ORDER BY s2.Is_Active DESC,
                         EXISTS (SELECT 1 FROM Holdings hh WHERE hh.Securities_Id = s2.Securities_Id AND hh.Quantity > 0) DESC,
                         s2.Securities_Id
                LIMIT 1
            ) sec2 ON TRUE
            WHERE fth.Securities_Id = %(sid)s ORDER BY fth.Weight_Pct DESC, fth.Rank
        """, conn, params={"sid": sec_id})
    comp_records = _df(comp_df)
    return {
        "composition": comp_records[0] if comp_records else None,
        "top_holdings": _df(holdings_df),
    }


@router.get("/{sec_id}/fund-membership")
def get_security_fund_membership(sec_id: int):
    """Which ETFs/Mutual Funds in the database list this security among their top-10
    holdings, and at what weight — the reverse lookup of fund-composition's own top
    holdings list, matched the same way X-Ray Stock Overlap already matches a fund
    constituent back to a registered Security (Fund_Top_Holdings.Symbol = this
    security's own Yahoo_Ticker). Only ever as complete as the top-10 data itself: a
    fund holding this security outside its own top 10 won't show up here.

    Also returns, for each fund, your own current holding value in it (fund_value_eur —
    0/NULL if you don't hold that fund at all) and the slice of that value attributable
    to this one security (related_value_eur = fund_value_eur * Weight_Pct) — the same
    per-constituent value split X-Ray Stock Overlap already computes, just scoped to one
    security across all funds rather than one fund across all its constituents."""
    with get_db() as conn:
        df = pd.read_sql("""
            WITH fx_latest AS (
                SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
                FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
            ),
            price_latest AS (
                SELECT DISTINCT ON (Securities_Id) Securities_Id, Close
                FROM Historical_Prices ORDER BY Securities_Id, Date DESC
            ),
            fund_value AS (
                SELECT h.Securities_Id,
                       SUM(h.Quantity * COALESCE(pl.Close, 0) * COALESCE(fx.FX_Rate, 1)) AS value_eur
                FROM Holdings h
                JOIN Securities s ON s.Securities_Id = h.Securities_Id
                LEFT JOIN price_latest pl ON pl.Securities_Id = h.Securities_Id
                LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = s.Currencies_Id
                WHERE h.Quantity > 0
                GROUP BY h.Securities_Id
            ),
            -- The stored Rank only keeps Yahoo's rows and manual ones (Rank >= 100) apart; what a
            -- reader means by "#8" is the place by weight within that fund's whole list.
            position AS (
                SELECT Fund_Holding_Id,
                       ROW_NUMBER() OVER (PARTITION BY Securities_Id ORDER BY Weight_Pct DESC, Rank) AS pos
                FROM Fund_Top_Holdings
            )
            SELECT fund.Securities_Id AS fund_securities_id, fund.Securities_Name AS fund_name,
                   fund.Ticker AS fund_ticker, pos.pos AS rank, fth.Weight_Pct AS weight_pct,
                   ROUND(fv.value_eur::numeric, 2) AS fund_value_eur,
                   ROUND((COALESCE(fv.value_eur, 0) * fth.Weight_Pct)::numeric, 2) AS related_value_eur
            FROM Securities sec
            JOIN Fund_Top_Holdings fth ON fth.Symbol = sec.Yahoo_Ticker
            JOIN Securities fund ON fund.Securities_Id = fth.Securities_Id
            JOIN position pos ON pos.Fund_Holding_Id = fth.Fund_Holding_Id
            LEFT JOIN fund_value fv ON fv.Securities_Id = fund.Securities_Id
            WHERE sec.Securities_Id = %(sid)s
              AND sec.Yahoo_Ticker IS NOT NULL AND sec.Yahoo_Ticker <> ''
            ORDER BY fth.Weight_Pct DESC
        """, conn, params={"sid": sec_id})
    return _df(df)


@router.patch("/{sec_id}/fund-composition/category-override")
def set_security_category_override(sec_id: int, data: dict):
    category = (data.get("category_override") or None)
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Fund_Composition (Securities_Id, Category_Override)
            VALUES (%s, %s)
            ON CONFLICT (Securities_Id) DO UPDATE SET Category_Override = EXCLUDED.Category_Override
        """, (sec_id, category))
    return {"id": sec_id}


@router.patch("/{sec_id}/fund-composition/morningstar-category-override")
def set_security_morningstar_category_override(sec_id: int, data: dict):
    """Manual Morningstar Category, for a fund Morningstar does not cover (data/morningstar.py never touches it)."""
    category = (str(data.get("category") or "").strip() or None)
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Fund_Composition (Securities_Id, Morningstar_Category_Override)
            VALUES (%s, %s)
            ON CONFLICT (Securities_Id) DO UPDATE SET Morningstar_Category_Override = EXCLUDED.Morningstar_Category_Override
        """, (sec_id, category))
    return {"id": sec_id}


@router.patch("/{sec_id}/fund-composition/asset-class-override")
def set_security_asset_class_override(sec_id: int, data: dict):
    """Manually pin a fund's entire value to one X-Ray asset class — for funds
    Yahoo's generic 6-bucket split can't classify correctly (e.g. a physical
    commodity ETC lands 100% in Yahoo's "other" bucket with no further detail)."""
    asset_class = (data.get("asset_class_override") or None)
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Fund_Composition (Securities_Id, Asset_Class_Override)
            VALUES (%s, %s)
            ON CONFLICT (Securities_Id) DO UPDATE SET Asset_Class_Override = EXCLUDED.Asset_Class_Override
        """, (sec_id, asset_class))
    return {"id": sec_id}


@router.patch("/{sec_id}/fund-composition/expense-ratio-override")
def set_security_expense_ratio_override(sec_id: int, data: dict):
    """Manually set a fund's expense ratio — for funds Yahoo doesn't report one for
    (e.g. some non-US or simulated ETFs), which otherwise show as "—" in the Expense
    Ratio report and get excluded from its coverage %. Takes a percentage (e.g. 0.20
    for 0.20%) and stores it as the same fraction (0.0020) Expense_Ratio_Pct itself
    uses, so a future "Download Fund Composition" re-run's own value stays comparable
    and this override isn't silently clobbered by it."""
    raw = data.get("expense_ratio_override")
    value = float(raw) / 100 if raw not in (None, "") else None
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Fund_Composition (Securities_Id, Expense_Ratio_Override)
            VALUES (%s, %s)
            ON CONFLICT (Securities_Id) DO UPDATE SET Expense_Ratio_Override = EXCLUDED.Expense_Ratio_Override
        """, (sec_id, value))
    return {"id": sec_id}


# field -> (DB column, kind). "pct": UI takes a percentage, stored as the fraction the
# Yahoo-sourced column of the same name uses (matches Expense_Ratio_Override's own
# convention). "num": stored as-is. "text": stored as a string.
# Deliberately excludes Category/Asset_Class/Expense_Ratio (their own dedicated
# _Override columns above already cover them, with extra semantics beyond a plain
# field replacement) and the two JSONB breakdowns Sector_Weightings/Bond_Ratings, which
# take a {bucket: percentage} dict rather than one scalar — see
# set_security_breakdown_override below instead.
_OVERRIDABLE_FIELDS = {
    "fund_family":                   ("Fund_Family", "text"),
    "legal_type":                    ("Legal_Type", "text"),
    "category_avg_expense_ratio_pct": ("Category_Avg_Expense_Ratio_Pct", "pct"),
    "total_net_assets":              ("Total_Net_Assets", "num"),
    "holdings_turnover_pct":         ("Holdings_Turnover_Pct", "pct"),
    "bond_duration":                 ("Bond_Duration", "num"),
    "bond_maturity":                 ("Bond_Maturity", "num"),
    "equity_pe":                     ("Equity_PE", "num"),
    "equity_pb":                     ("Equity_PB", "num"),
    "equity_ps":                     ("Equity_PS", "num"),
    "equity_pcf":                    ("Equity_PCF", "num"),
    "equity_median_market_cap":      ("Equity_Median_Market_Cap", "num"),
    "equity_3yr_earnings_growth_pct": ("Equity_3yr_Earnings_Growth_Pct", "pct"),
}


@router.patch("/{sec_id}/fund-composition/field-override")
def set_security_field_override(sec_id: int, data: dict):
    """Generic manual override for one Fund_Composition scalar field — for any fund
    Yahoo returns nothing (or a wrong value, e.g. an erroneous 0%) for. Stored in
    Manual_Overrides (a JSONB {DB_column: value} map) rather than the raw column
    itself, so download_fund_composition's own upsert — which only ever touches the
    raw Yahoo-sourced columns — can never clobber it on a future re-download."""
    field = data.get("field")
    if field not in _OVERRIDABLE_FIELDS:
        raise HTTPException(400, f"Unknown or non-overridable field: {field}")
    col, kind = _OVERRIDABLE_FIELDS[field]
    raw = data.get("value")
    clear = raw in (None, "")
    value = None
    if not clear:
        value = str(raw) if kind == "text" else (float(raw) / 100 if kind == "pct" else float(raw))
    with get_db() as conn:
        cur = conn.cursor()
        if clear:
            cur.execute("""
                INSERT INTO Fund_Composition (Securities_Id, Manual_Overrides)
                VALUES (%s, '{}'::jsonb)
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{}'::jsonb) - %s
            """, (sec_id, col))
        else:
            cur.execute("""
                INSERT INTO Fund_Composition (Securities_Id, Manual_Overrides)
                VALUES (%s, jsonb_build_object(%s, %s::double precision))
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{}'::jsonb)
                        || jsonb_build_object(%s, %s::double precision)
            """ if kind != "text" else """
                INSERT INTO Fund_Composition (Securities_Id, Manual_Overrides)
                VALUES (%s, jsonb_build_object(%s, %s::text))
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{}'::jsonb)
                        || jsonb_build_object(%s, %s::text)
            """, (sec_id, col, value, col, value))
    return {"id": sec_id}


# The six asset-class shares of a fund's Asset Mix, as the percentages the UI works in -> the fraction columns Yahoo fills.
_ASSET_MIX_COLUMNS = {
    "cash": "Asset_Cash_Pct", "stock": "Asset_Stock_Pct", "bond": "Asset_Bond_Pct",
    "preferred": "Asset_Preferred_Pct", "convertible": "Asset_Convertible_Pct", "other": "Asset_Other_Pct",
}


@router.patch("/{sec_id}/fund-composition/asset-mix-override")
def set_security_asset_mix_override(sec_id: int, data: dict):
    """Manual Asset Mix (cash / stocks / bonds / preferred / convertible / other), for a fund Yahoo has no mix for or a wrong one (e.g.
    a UCITS ETF that comes back 100% "Other"). `value` is {cash, stock, bond, preferred, convertible, other} in percent and has to add
    up to 100; null clears it. Written to the same columns every report already reads, with an 'Asset_Mix' mark in Manual_Overrides
    that makes download_fund_composition leave those six columns alone. Clearing removes the mark and the six values — run Download
    Fund Composition afterwards to get Yahoo's back."""
    raw = data.get("value")
    with get_db() as conn:
        cur = conn.cursor()
        if raw is None:
            sets = ", ".join(f"{c} = NULL" for c in _ASSET_MIX_COLUMNS.values())
            cur.execute(f"""
                INSERT INTO Fund_Composition (Securities_Id) VALUES (%s)
                ON CONFLICT (Securities_Id) DO UPDATE SET {sets},
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{{}}'::jsonb) - 'Asset_Mix'
            """, (sec_id,))
            return {"id": sec_id}
        if not isinstance(raw, dict):
            raise HTTPException(400, "value must be an object of {cash, stock, bond, preferred, convertible, other} percentages")
        pct = {}
        for k in _ASSET_MIX_COLUMNS:
            try:
                v = float(raw.get(k) or 0)
            except (TypeError, ValueError):
                raise HTTPException(400, f"{k} must be a number")
            if v < 0 or v > 100:
                raise HTTPException(400, f"{k} must be between 0 and 100")
            pct[k] = v
        if abs(sum(pct.values()) - 100) > 0.5:
            raise HTTPException(400, f"The six shares add up to {sum(pct.values()):.1f}%, not 100%")
        cols = list(_ASSET_MIX_COLUMNS.values())
        cur.execute(f"""
            INSERT INTO Fund_Composition (Securities_Id, {", ".join(cols)}, Manual_Overrides)
            VALUES (%s, {", ".join(["%s"] * len(cols))}, jsonb_build_object('Asset_Mix', true))
            ON CONFLICT (Securities_Id) DO UPDATE SET
                {", ".join(f"{c} = EXCLUDED.{c}" for c in cols)},
                Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{{}}'::jsonb) || jsonb_build_object('Asset_Mix', true)
        """, (sec_id, *[pct[k] / 100 for k in _ASSET_MIX_COLUMNS]))
    return {"id": sec_id}


# field -> DB column, for the two JSONB breakdown fields (a {bucket: percentage} dict
# each, rather than one scalar). Canonical bucket keys match what Yahoo itself uses —
# so a manual entry merges seamlessly with a fund whose OTHER data still comes from
# Yahoo, and so a later real download's own key casing lines back up if the override is
# ever cleared.
_BREAKDOWN_FIELDS = {
    "sector_weightings": "Sector_Weightings",
    "bond_ratings": "Bond_Ratings",
}
SECTOR_WEIGHTING_BUCKETS = [
    "realestate", "technology", "healthcare", "financial_services", "industrials",
    "communication_services", "consumer_cyclical", "consumer_defensive", "energy",
    "basic_materials", "utilities",
    # Bond-fund sectors (issuer type) — see the Composition tab's Sector Weightings editor.
    "government", "government_related", "corporate", "securitized", "cash", "other",
]
BOND_RATING_BUCKETS = ["aaa", "aa", "a", "bbb", "bb", "b", "below_b", "us_government", "other"]


@router.patch("/{sec_id}/fund-composition/breakdown-override")
def set_security_breakdown_override(sec_id: int, data: dict):
    """Manual override for one of Fund_Composition's two JSONB breakdowns (Sector
    Weightings or Bond Ratings) — for a fund Yahoo has no breakdown for at all, or one
    you want to hand-correct. `value` is a {bucket: percentage} dict (percentages, e.g.
    25 for 25%; entries with a null/blank/zero value are dropped); pass an empty dict
    or null to clear the whole override. Stored in the same Manual_Overrides JSONB
    column the scalar fields use, so a future "Download Fund Composition" re-run can
    never clobber it — reports COALESCE it ahead of the raw Yahoo-sourced column."""
    field = data.get("field")
    if field not in _BREAKDOWN_FIELDS:
        raise HTTPException(400, f"Unknown or non-overridable breakdown field: {field}")
    col = _BREAKDOWN_FIELDS[field]
    raw = data.get("value") or {}
    if not isinstance(raw, dict):
        raise HTTPException(400, "value must be an object of {bucket: percentage}")
    cleaned = {k: float(v) / 100 for k, v in raw.items() if v not in (None, "", 0)}
    with get_db() as conn:
        cur = conn.cursor()
        if not cleaned:
            cur.execute("""
                INSERT INTO Fund_Composition (Securities_Id, Manual_Overrides)
                VALUES (%s, '{}'::jsonb)
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{}'::jsonb) - %s
            """, (sec_id, col))
        else:
            cur.execute("""
                INSERT INTO Fund_Composition (Securities_Id, Manual_Overrides)
                VALUES (%s, jsonb_build_object(%s, %s::jsonb))
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Manual_Overrides = COALESCE(Fund_Composition.Manual_Overrides, '{}'::jsonb)
                        || jsonb_build_object(%s, %s::jsonb)
            """, (sec_id, col, json.dumps(cleaned), col, json.dumps(cleaned)))
    return {"id": sec_id}


# Manual Top Holdings rows always live at Rank >= 100 — Yahoo's own top_holdings never
# runs past ~10, so this range can never collide with what download_fund_composition's
# DELETE-then-reinsert (scoped to Source='yahoo') writes there, and a manual row is
# never at risk of being wiped by a future re-download or colliding with the row Yahoo
# reinserts at the same low rank.
_MANUAL_HOLDING_RANK_FLOOR = 100


@router.post("/{sec_id}/fund-top-holdings")
def add_security_top_holding(sec_id: int, data: dict):
    """Add a constituent to this fund's Top Holdings — for tracking further down Yahoo's
    own top-10 (it never returns more), or a holding Yahoo's data just doesn't include."""
    symbol = (data.get("symbol") or "").strip()
    if not symbol:
        raise HTTPException(400, "symbol is required")
    name = (data.get("holding_name") or "").strip() or None
    weight_raw = data.get("weight_pct")
    if weight_raw in (None, ""):
        raise HTTPException(400, "weight_pct is required")
    weight = float(weight_raw) / 100
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            SELECT COALESCE(MAX(Rank), %s) + 1 FROM Fund_Top_Holdings
            WHERE Securities_Id = %s AND Rank >= %s
        """, (_MANUAL_HOLDING_RANK_FLOOR - 1, sec_id, _MANUAL_HOLDING_RANK_FLOOR))
        rank = cur.fetchone()[0]
        cur.execute("""
            INSERT INTO Fund_Top_Holdings (Securities_Id, Rank, Symbol, Holding_Name, Weight_Pct, Source)
            VALUES (%s, %s, %s, %s, %s, 'manual')
            RETURNING Fund_Holding_Id
        """, (sec_id, rank, symbol.upper(), name, weight))
        holding_id = cur.fetchone()[0]
    return {"id": holding_id}


@router.patch("/{sec_id}/fund-top-holdings/{holding_id}")
def update_security_top_holding(sec_id: int, holding_id: int, data: dict):
    """Edit a Top Holdings row (Yahoo-sourced or manual) — always flips it to
    Source='manual' and (if it was still at its original Yahoo rank) reassigns it a
    manual-range rank, freeing its old low rank for Yahoo's own row to reclaim on the
    next re-download instead of colliding with this now-hand-edited one."""
    symbol = (data.get("symbol") or "").strip()
    if not symbol:
        raise HTTPException(400, "symbol is required")
    name = (data.get("holding_name") or "").strip() or None
    weight_raw = data.get("weight_pct")
    if weight_raw in (None, ""):
        raise HTTPException(400, "weight_pct is required")
    weight = float(weight_raw) / 100
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("SELECT Rank FROM Fund_Top_Holdings WHERE Fund_Holding_Id = %s AND Securities_Id = %s", (holding_id, sec_id))
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "Holding not found")
        rank = row[0]
        if rank < _MANUAL_HOLDING_RANK_FLOOR:
            cur.execute("""
                SELECT COALESCE(MAX(Rank), %s) + 1 FROM Fund_Top_Holdings
                WHERE Securities_Id = %s AND Rank >= %s
            """, (_MANUAL_HOLDING_RANK_FLOOR - 1, sec_id, _MANUAL_HOLDING_RANK_FLOOR))
            rank = cur.fetchone()[0]
        cur.execute("""
            UPDATE Fund_Top_Holdings SET Symbol=%s, Holding_Name=%s, Weight_Pct=%s, Source='manual', Rank=%s
            WHERE Fund_Holding_Id = %s AND Securities_Id = %s
        """, (symbol.upper(), name, weight, rank, holding_id, sec_id))
    return {"id": holding_id}


@router.delete("/{sec_id}/fund-top-holdings/{holding_id}")
def delete_security_top_holding(sec_id: int, holding_id: int):
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM Fund_Top_Holdings WHERE Fund_Holding_Id = %s AND Securities_Id = %s", (holding_id, sec_id))
    return {"id": holding_id}


# ── Dividends tab <-> Dividend corporate actions ─────────────────────────────
# One dividend is a row on the Dividends tab (Securities_Dividends: ex-date, pay date, amount per share) and, once booked, a Dividend corporate
# action (Ex_Date, Effective_Date = payment date, Gross_Per_Share). The two are kept in step: recording an action writes/updates the Dividends
# row, and editing a Dividends row updates its action (and the amounts on the transactions it created).

def _shares_held_before(cur, sec_id: int, accounts_id: int, day) -> float:
    """Shares of a security an account held before a day (the ex-date rule: bought on the day = not eligible)."""
    cur.execute("""
        SELECT COALESCE(SUM(CASE
                   WHEN action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN quantity
                   WHEN action IN ('Sell','ShrOut','Expire') THEN -quantity
                   ELSE 0 END), 0)
        FROM investments WHERE securities_id = %s AND accounts_id = %s AND date < %s
    """, (sec_id, accounts_id, day))
    return float(cur.fetchone()[0] or 0)


def _cents(x: float) -> float:
    """Round to whole cents, half away from zero (as brokers and banks book), not Python's round-half-to-even on floats."""
    from decimal import Decimal, ROUND_HALF_UP
    return float(Decimal(str(x)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _cascade_dividend_amount(cur, ca_id: int, sec_id: int, gross_per_share, tax_rate, fallback_date) -> None:
    """Re-price the investment transactions (and their linked cash transactions) a Dividend / Return of Capital action created.
    A dividend paid in units booked Reinvest transactions: their quantity is the new units, so the shares that earned the dividend are
    worked out again from the holdings before the ex-date, and the new units = net amount ÷ the action's reinvestment price."""
    if not gross_per_share:
        return
    tr = float(tax_rate or 0) / 100
    cur.execute("SELECT Currencies_Id FROM Securities WHERE Securities_Id = %s", (sec_id,))
    sec_cur_row = cur.fetchone()
    sec_cid = sec_cur_row[0] if sec_cur_row else None
    cur.execute("SELECT COALESCE(ex_date, effective_date), reinvest_price FROM corporate_actions WHERE corporate_actions_id = %s", (ca_id,))
    ca_row = cur.fetchone()
    eligible_day, reinvest_price = (ca_row[0], float(ca_row[1]) if ca_row and ca_row[1] else None) if ca_row else (None, None)
    cur.execute("""
        SELECT i.investments_id, i.quantity, i.accounts_id, i.transactions_id,
               a.currencies_id AS acc_cid, i.date::text AS inv_date, i.action, i.booked_cash_acccur
        FROM investments i
        JOIN accounts a ON a.accounts_id = i.accounts_id
        WHERE i.corporate_actions_id = %s
    """, (ca_id,))
    for inv_id, qty, acct_id, linked_tx_id, acc_cid, inv_date, inv_action, booked in cur.fetchall():
        if inv_action == "Reinvest":
            _reprice_reinvest_row(cur, inv_id, sec_id, acct_id, sec_cid, acc_cid, inv_date or fallback_date, eligible_day,
                                  gross_per_share, tr, reinvest_price)
            continue
        qty = float(qty)
        # brokers round the gross and the withholding to cents in the security's currency, then convert each to the account's
        gross_total = _cents(qty * gross_per_share)
        tax_amt = -_cents(gross_total * tr) if tr else None
        if sec_cid and acc_cid and sec_cid != acc_cid:
            cur.execute("""
                SELECT FX_Rate FROM Historical_FX
                WHERE Currencies_Id_1 = %s AND Date <= %s
                ORDER BY Date DESC LIMIT 1
            """, (sec_cid, inv_date or fallback_date))
            fx_row = cur.fetchone()
            fx = float(fx_row[0]) if fx_row else 1.0
        else:
            fx = 1.0
        # paid in cash: the account-currency gross and withholding are booked in whole cents, each rounded (as the broker does)
        gross_acccur = _cents(gross_total * fx)
        tax_acccur = _cents(tax_amt * fx) if tax_amt is not None else None
        net_acccur = _cents(gross_acccur + (tax_acccur or 0))
        cur.execute("""
            UPDATE investments
            SET price_per_share=%s, total_amount_acccur=%s, total_amount_seccur=%s,
                fx_rate=%s, tax_amount=%s
            WHERE investments_id=%s
        """, (gross_per_share, gross_acccur, gross_total, fx, tax_acccur, inv_id))
        if booked is not None:                      # what the broker booked is the cash, whatever the estimate says
            net_acccur = float(booked)
        if linked_tx_id:
            cur.execute("UPDATE transactions SET total_amount=%s, total_amount_target=%s WHERE transactions_id=%s",
                        (net_acccur, abs(net_acccur), linked_tx_id))
            cur.execute("SELECT accounts_id FROM transactions WHERE transactions_id=%s", (linked_tx_id,))
            tx_row = cur.fetchone()
            if tx_row:
                _refresh_balance(cur, tx_row[0])


def _fx_on(cur, sec_cid, acc_cid, day) -> float:
    if not (sec_cid and acc_cid and sec_cid != acc_cid):
        return 1.0
    cur.execute("SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = %s AND Date <= %s ORDER BY Date DESC LIMIT 1", (sec_cid, day))
    row = cur.fetchone()
    return float(row[0]) if row else 1.0


def _reprice_reinvest_row(cur, inv_id, sec_id, acct_id, sec_cid, acc_cid, pay_day, eligible_day, gross_per_share, tr, price) -> None:
    """A Reinvest transaction booked by a dividend paid in units: income = shares held before the ex-date × gross, less withholding;
    new units = that net amount ÷ the reinvestment price. Its amount is the net value reinvested (= new units × price, the cost basis
    of the new units); the withholding stays in Tax_Amount. No cash moves."""
    if not price:
        return
    shares = _shares_held_before(cur, sec_id, acct_id, eligible_day or pay_day)
    gross = round(shares * float(gross_per_share), 6)
    tax = -round(gross * tr, 6) if tr else None
    net = round(gross + (tax or 0), 6)
    fx = _fx_on(cur, sec_cid, acc_cid, pay_day)
    cur.execute("""
        UPDATE investments SET quantity=%s, price_per_share=%s, total_amount_acccur=%s, total_amount_seccur=%s, fx_rate=%s, tax_amount=%s
        WHERE investments_id=%s
    """, (round(net / price, 6), price, round(net * fx, 6), net, fx, round(tax * fx, 6) if tax is not None else None, inv_id))


def _convert_dividend_paid_as(cur, ca_id: int, sec_id: int, paid_as: str) -> None:
    """Switch the transactions an executed Dividend action booked between cash (Dividend + linked cash transaction) and units
    (Reinvest, no cash). Amounts are set afterwards by _cascade_dividend_amount; cash transactions are created for rows turned
    back into cash. A cash transaction already reconciled with a bank statement is not removed: the switch is refused instead."""
    cur.execute("SELECT COALESCE(ex_date, effective_date), gross_per_share FROM corporate_actions WHERE corporate_actions_id = %s", (ca_id,))
    eligible_day, gps = cur.fetchone()
    cur.execute("""
        SELECT i.investments_id, i.accounts_id, i.action, i.transactions_id, COALESCE(t.reconciled, FALSE), t.accounts_id
        FROM investments i LEFT JOIN transactions t ON t.transactions_id = i.transactions_id
        WHERE i.corporate_actions_id = %s
    """, (ca_id,))
    rows = cur.fetchall()
    touched: set = set()
    for inv_id, acct_id, action, tx_id, reconciled, cash_acct in rows:
        if paid_as == "Units" and action == "Dividend":
            if tx_id and reconciled:
                raise HTTPException(400, "This dividend's cash transaction is already reconciled with a bank statement; "
                                         "un-reconcile it before switching the dividend to units.")
            cur.execute("UPDATE investments SET action='Reinvest', transactions_id=NULL WHERE investments_id=%s", (inv_id,))
            if tx_id:
                cur.execute("DELETE FROM transactions WHERE transactions_id=%s", (tx_id,))
                if cash_acct:
                    touched.add(cash_acct)
        elif paid_as != "Units" and action == "Reinvest":
            shares = _shares_held_before(cur, sec_id, acct_id, eligible_day)
            cur.execute("UPDATE investments SET action='Dividend', quantity=%s, price_per_share=%s WHERE investments_id=%s",
                        (shares, gps, inv_id))
    if touched:
        _refresh_balance(cur, *touched)


def _add_missing_dividend_cash(cur, ca_id: int, sec_id: int) -> None:
    """Cash Dividend transactions of an action without their linked cash transaction (just switched back from units): add it."""
    cur.execute("""
        SELECT i.investments_id, i.accounts_id, i.date::text, i.total_amount_acccur, i.tax_amount, i.quantity, i.price_per_share,
               a.accounts_id_linked
        FROM investments i JOIN accounts a ON a.accounts_id = i.accounts_id
        WHERE i.corporate_actions_id = %s AND i.action = 'Dividend' AND i.transactions_id IS NULL
    """, (ca_id,))
    rows = cur.fetchall()
    if not rows:
        return
    cur.execute("SELECT Securities_Name, Ticker FROM Securities WHERE Securities_Id = %s", (sec_id,))
    sec_name, ticker = cur.fetchone()
    payee_id = _find_or_create_payee(cur, sec_name) if sec_name else None
    for inv_id, acct_id, day, total, tax, qty, price, cash_acct in rows:
        if cash_acct and total:
            _upsert_cash_transaction(cur, inv_id, cash_acct, acct_id, day, "Dividend", float(total),
                                     _build_inv_description("Dividend", sec_name, ticker, float(qty), float(price or 0)), None, payee_id,
                                     tax_amount=float(tax or 0))
            _refresh_balance(cur, cash_acct)


def _move_dividend_transactions(cur, ca_id: int, new_date) -> None:
    """The payment date of a dividend / return of capital changed: move the transactions it booked to the new date. A cash transaction the
    bank reconciliation has already matched to a statement keeps its date."""
    if not new_date:
        return
    cur.execute("UPDATE investments SET date = %s WHERE corporate_actions_id = %s AND date <> %s", (new_date, ca_id, new_date))
    cur.execute("""UPDATE transactions SET date = %s
                   WHERE transactions_id IN (SELECT transactions_id FROM investments WHERE corporate_actions_id = %s AND transactions_id IS NOT NULL)
                     AND date <> %s AND NOT COALESCE(reconciled, FALSE)""", (new_date, ca_id, new_date))


def _sync_ca_to_dividend_row(cur, sec_id: int, prev_ex, ex_date, pay_date, amount, paid_as=None) -> None:
    """A Dividend corporate action was recorded/edited: make the Dividends tab show the same ex-date, pay date, amount per share and
    Paid As (written on the row only where it differs from the security's own setting, so the row keeps following the security)."""
    if not ex_date or not amount:
        return
    cur.execute("SELECT COALESCE(Dividend_Paid_As, 'Cash') FROM Securities WHERE Securities_Id = %s", (sec_id,))
    sec_default = (cur.fetchone() or ["Cash"])[0]
    row_paid = None if (paid_as or "Cash") == sec_default else (paid_as or "Cash")
    cur.execute("SELECT Dividend_Id FROM Securities_Dividends WHERE Securities_Id = %s AND Ex_Date = %s", (sec_id, ex_date))
    hit = cur.fetchone()
    if hit:
        cur.execute("UPDATE Securities_Dividends SET Pay_Date = %s, Amount = %s, Paid_As = %s WHERE Dividend_Id = %s", (pay_date, amount, row_paid, hit[0]))
        return
    if prev_ex and str(prev_ex) != str(ex_date):            # the ex-date was corrected: move the existing row instead of adding a second one
        cur.execute("""UPDATE Securities_Dividends SET Ex_Date = %s, Pay_Date = %s, Amount = %s, Paid_As = %s
                       WHERE Securities_Id = %s AND Ex_Date = %s""", (ex_date, pay_date, amount, row_paid, sec_id, prev_ex))
        if cur.rowcount:
            return
    cur.execute("INSERT INTO Securities_Dividends (Securities_Id, Ex_Date, Pay_Date, Amount, Paid_As) VALUES (%s, %s, %s, %s, %s)",
                (sec_id, ex_date, pay_date, amount, row_paid))


def _sync_dividend_row_to_ca(cur, sec_id: int, match_ex, match_pay, ex_date, pay_date, amount, row_paid_as=None) -> bool:
    """A Dividends-tab row was added/edited: bring the Dividend corporate action recorded for it (matched by its previous ex-date, or by
    the pay date for an older action with no ex-date) to the same ex-date, pay date, amount per share and Paid As (the row's own, else
    the security's), and re-price its transactions — switching them between cash and units if Paid As changed."""
    cur.execute("""
        SELECT corporate_actions_id, tax_rate, COALESCE(paid_as, 'Cash'), reinvest_price FROM corporate_actions
        WHERE securities_id = %s AND action_type = 'Dividend'
          AND (ex_date = %s OR (ex_date IS NULL AND effective_date IN (%s, %s)))
        ORDER BY corporate_actions_id LIMIT 1
    """, (sec_id, match_ex, match_ex, match_pay or match_ex))
    row = cur.fetchone()
    if not row:
        return False
    ca_id, tax_rate, ca_paid_as, reinvest_price = row
    if row_paid_as in ("Cash", "Units"):
        paid_as = row_paid_as
    else:
        cur.execute("SELECT COALESCE(Dividend_Paid_As, 'Cash') FROM Securities WHERE Securities_Id = %s", (sec_id,))
        paid_as = (cur.fetchone() or ["Cash"])[0]
    if paid_as == "Units" and paid_as != ca_paid_as and not reinvest_price:
        raise HTTPException(400, "This dividend is booked as a corporate action in cash. To switch it to units, edit it on the "
                                 "Corporate Actions tab and enter the reinvestment price of the new units.")
    cur.execute("""
        UPDATE corporate_actions SET ex_date = %s, effective_date = COALESCE(%s, effective_date), gross_per_share = %s, paid_as = %s
        WHERE corporate_actions_id = %s
    """, (ex_date, pay_date, amount, paid_as, ca_id))
    _move_dividend_transactions(cur, ca_id, pay_date)
    if paid_as != ca_paid_as:
        _convert_dividend_paid_as(cur, ca_id, sec_id, paid_as)
    _cascade_dividend_amount(cur, ca_id, sec_id, float(amount), tax_rate, pay_date or ex_date)
    if paid_as != ca_paid_as:
        _add_missing_dividend_cash(cur, ca_id, sec_id)
        return True
    return False


# ── Dividend History ──────────────────────────────────────────────────────────

def _paid_as(data: dict):
    """A dividend row's own Paid As ('Cash' / 'Units'); anything else = follow the security's setting (NULL)."""
    v = data.get("paid_as")
    return v if v in ("Cash", "Units") else None


@router.get("/{sec_id}/dividends")
def get_security_dividends(sec_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT sd.dividend_id AS id,
                   sd.ex_date::text AS ex_date,
                   sd.pay_date::text AS pay_date,
                   sd.amount,
                   sd.paid_as,
                   ca.corporate_actions_id AS ca_id
            FROM securities_dividends sd
            LEFT JOIN LATERAL (
                -- the Dividend corporate action recorded for this ex-date (an older one without an ex-date: matched by its date and amount)
                SELECT c.corporate_actions_id FROM corporate_actions c
                WHERE c.securities_id = sd.securities_id AND c.action_type = 'Dividend'
                  AND (c.ex_date = sd.ex_date
                       OR (c.ex_date IS NULL AND c.effective_date IN (sd.ex_date, sd.pay_date) AND ABS(COALESCE(c.gross_per_share, 0) - sd.amount) < 0.000001))
                ORDER BY c.corporate_actions_id LIMIT 1
            ) ca ON TRUE
            WHERE sd.securities_id = %(sid)s
            ORDER BY sd.ex_date DESC
        """, conn, params={"sid": sec_id})
    return _df(df)


@router.get("/{sec_id}/dividend-stats")
def get_security_dividend_stats(sec_id: int):
    """Dividend figures worked out from the stored dividend history and prices, for the Dividends tab to show where the
    provider gave none: trailing-12-month rate and yield, 5-year average yield (each complete year's dividends over that
    year's average close), last ex/pay date and the frequency seen over the past year. Payout ratio needs earnings, so none."""
    with get_db() as conn:
        divs = pd.read_sql("""
            SELECT ex_date, pay_date, amount FROM securities_dividends
            WHERE securities_id = %(sid)s AND amount IS NOT NULL ORDER BY ex_date
        """, conn, params={"sid": sec_id})
        px = pd.read_sql("""
            SELECT Close AS price, Date::text AS price_date FROM Historical_Prices
            WHERE Securities_Id = %(sid)s AND Close IS NOT NULL ORDER BY Date DESC LIMIT 1
        """, conn, params={"sid": sec_id})
        yearly_px = pd.read_sql("""
            SELECT EXTRACT(YEAR FROM Date)::int AS yr, AVG(Close) AS avg_close FROM Historical_Prices
            WHERE Securities_Id = %(sid)s AND Close > 0 AND Date >= (date_trunc('year', CURRENT_DATE) - interval '5 years')
            GROUP BY 1
        """, conn, params={"sid": sec_id})
    if divs.empty:
        return {}
    divs["ex_date"] = pd.to_datetime(divs["ex_date"])
    today = pd.Timestamp.today().normalize()
    ttm = divs[divs["ex_date"] > today - pd.DateOffset(years=1)]
    rate = float(ttm["amount"].sum()) if not ttm.empty else None
    price = float(px["price"].iloc[0]) if not px.empty else None
    out: dict = {
        "dividend_rate": round(rate, 6) if rate else None,
        "dividend_yield": round(rate / price * 100, 4) if rate and price else None,
        "price": price,
        "price_date": px["price_date"].iloc[0] if not px.empty else None,
        "payments_12m": int(len(ttm)),
    }
    # 5-year average: complete calendar years only (the current one is still running)
    avg_px = {int(r.yr): float(r.avg_close) for r in yearly_px.itertuples()}
    by_year = divs.groupby(divs["ex_date"].dt.year)["amount"].sum()
    yields = [float(by_year[y]) / avg_px[y] * 100 for y in range(today.year - 5, today.year) if y in by_year.index and avg_px.get(y)]
    out["five_year_avg_yield"] = round(sum(yields) / len(yields), 4) if yields else None
    out["five_year_years"] = len(yields)
    last = divs.iloc[-1]
    out["ex_dividend_date"] = last["ex_date"].date().isoformat()
    out["dividend_pay_date"] = str(last["pay_date"]) if pd.notna(last["pay_date"]) else None
    n = len(ttm)
    out["dividend_frequency"] = {1: "Annual", 2: "Semi-Annual", 3: "Quarterly", 4: "Quarterly", 12: "Monthly"}.get(n) or (
        "Monthly" if n >= 10 else "Quarterly" if n >= 3 else None)
    return out


@router.post("/{sec_id}/dividends")
def create_security_dividend(sec_id: int, data: dict):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO Securities_Dividends (Securities_Id, Ex_Date, Pay_Date, Amount, Paid_As)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (Securities_Id, Ex_Date) DO UPDATE
                SET Pay_Date = EXCLUDED.Pay_Date, Amount = EXCLUDED.Amount, Paid_As = EXCLUDED.Paid_As
            RETURNING Dividend_Id
        """, (sec_id, data["ex_date"], data.get("pay_date") or None, float(data["amount"]), _paid_as(data)))
        new_id = cur.fetchone()[0]
        converted = _sync_dividend_row_to_ca(cur, sec_id, data["ex_date"], data.get("pay_date") or None, data["ex_date"], data.get("pay_date") or None, float(data["amount"]), _paid_as(data))
        conn.commit()
        if converted:
            from database.crud import update_holdings
            update_holdings()
        return {"id": new_id}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.put("/{sec_id}/dividends/{dividend_id}")
def update_security_dividend(sec_id: int, dividend_id: int, data: dict):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT Ex_Date, Pay_Date FROM Securities_Dividends WHERE Dividend_Id = %s AND Securities_Id = %s", (dividend_id, sec_id))
        old = cur.fetchone()
        cur.execute("""
            UPDATE Securities_Dividends
            SET Ex_Date = %s, Pay_Date = %s, Amount = %s, Paid_As = %s
            WHERE Dividend_Id = %s AND Securities_Id = %s
        """, (data["ex_date"], data.get("pay_date") or None, float(data["amount"]), _paid_as(data), dividend_id, sec_id))
        converted = False
        if old:
            converted = _sync_dividend_row_to_ca(cur, sec_id, old[0], old[1], data["ex_date"], data.get("pay_date") or None, float(data["amount"]), _paid_as(data))
        conn.commit()
        if converted:
            from database.crud import update_holdings
            update_holdings()
        return {"ok": True}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/{sec_id}/dividends/bulk")
def delete_security_dividends_bulk(sec_id: int, data: dict):
    """Must be registered before the /{dividend_id} route below, or "bulk"
    gets captured as dividend_id and fails int validation instead of
    reaching this handler."""
    ids = data.get("ids") or []
    if not ids:
        return {"deleted": 0}
    conn = get_connection()
    try:
        cur = conn.cursor()
        placeholders = ",".join(["%s"] * len(ids))
        cur.execute(
            f"DELETE FROM Securities_Dividends WHERE Securities_Id = %s AND Dividend_Id IN ({placeholders})",
            [sec_id] + list(ids),
        )
        conn.commit()
        return {"deleted": cur.rowcount}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/{sec_id}/dividends/{dividend_id}")
def delete_security_dividend(sec_id: int, dividend_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            "DELETE FROM Securities_Dividends WHERE Dividend_Id = %s AND Securities_Id = %s",
            (dividend_id, sec_id),
        )
        conn.commit()
        return {"deleted": cur.rowcount}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Corporate Actions ─────────────────────────────────────────────────────────

@router.get("/{sec_id}/corporate-actions")
def get_corporate_actions(sec_id: int):
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT ca.corporate_actions_id AS id,
                   ca.effective_date::text AS date,
                   ca.ex_date::text AS ex_date,
                   ca.action_type AS type,
                   ca.ratio_new,
                   ca.ratio_old,
                   ca.gross_per_share,
                   ca.tax_rate,
                   ca.paid_as,
                   ca.reinvest_price,
                   ca.description,
                   ca.created_at::text AS recorded_at,
                   EXISTS (
                       SELECT 1 FROM investments i WHERE i.corporate_actions_id = ca.corporate_actions_id
                   ) AS has_transactions
            FROM corporate_actions ca
            WHERE securities_id = %(sid)s
            ORDER BY effective_date DESC
        """, conn, params={"sid": sec_id})
    return _df(df)


@router.post("/{sec_id}/corporate-actions")
def create_corporate_action(sec_id: int, data: dict):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO corporate_actions
                (securities_id, action_type, effective_date, ex_date, ratio_new, ratio_old, description)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            RETURNING corporate_actions_id
        """, (
            sec_id, data["type"], data["date"], data.get("ex_date") or None,
            data.get("ratio_new") or None,
            data.get("ratio_old") or None,
            data.get("description") or None,
        ))
        new_id = cur.fetchone()[0]
        conn.commit()
        return {"id": new_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.put("/{sec_id}/corporate-actions/{ca_id}")
def update_corporate_action(sec_id: int, ca_id: int, data: dict):
    conn = get_connection()
    try:
        cur = conn.cursor()
        ca_type = data["type"]
        gross_per_share = float(data["gross_per_share"]) if data.get("gross_per_share") not in (None, "", 0) else None
        tax_rate = float(data["tax_rate"]) if data.get("tax_rate") not in (None, "") else None

        cur.execute("SELECT ex_date, effective_date, COALESCE(paid_as, 'Cash') FROM corporate_actions WHERE corporate_actions_id=%s AND securities_id=%s", (ca_id, sec_id))
        prev = cur.fetchone()
        prev_ex, prev_date, prev_paid = (prev[0], prev[1], prev[2]) if prev else (None, None, "Cash")
        ex_date = data.get("ex_date") or None
        paid_as = "Units" if (ca_type == "Dividend" and data.get("paid_as") == "Units") else "Cash"
        reinvest_price = float(data["reinvest_price"]) if data.get("reinvest_price") not in (None, "", 0, "0") else None
        if paid_as == "Units" and not reinvest_price:
            raise HTTPException(400, "A dividend paid in units needs the reinvestment price of the new units.")
        cur.execute("""
            UPDATE corporate_actions
            SET action_type=%s, effective_date=%s, ex_date=%s, ratio_new=%s, ratio_old=%s,
                gross_per_share=%s, tax_rate=%s, description=%s, paid_as=%s, reinvest_price=%s
            WHERE corporate_actions_id=%s AND securities_id=%s
        """, (
            ca_type, data["date"], ex_date,
            data.get("ratio_new") or None,
            data.get("ratio_old") or None,
            gross_per_share, tax_rate,
            data.get("description") or None,
            paid_as if ca_type == "Dividend" else None, reinvest_price if paid_as == "Units" else None,
            ca_id, sec_id,
        ))
        if ca_type == "Dividend" and paid_as != prev_paid:
            _convert_dividend_paid_as(cur, ca_id, sec_id, paid_as)       # switch its transactions between cash and units

        # Cascade to linked investment transactions (Dividend / RtrnCap only)
        if ca_type in ("Dividend", "Return of Capital") and prev_date and str(prev_date) != str(data["date"]):
            _move_dividend_transactions(cur, ca_id, data["date"])         # a corrected payment date moves the transactions it booked
        if ca_type in ("Dividend", "Return of Capital") and gross_per_share:
            _cascade_dividend_amount(cur, ca_id, sec_id, gross_per_share, tax_rate, data["date"])
        if ca_type == "Dividend" and paid_as != prev_paid:
            _add_missing_dividend_cash(cur, ca_id, sec_id)
        # A dividend is one thing: keep the Dividends tab's ex-date, pay date, amount and Paid As the same
        if ca_type == "Dividend":
            _sync_ca_to_dividend_row(cur, sec_id, prev_ex, ex_date, data["date"], gross_per_share, paid_as)

        conn.commit()
        if ca_type == "Dividend" and paid_as != prev_paid:
            from database.crud import update_holdings
            update_holdings()
        return {"ok": True}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/{sec_id}/corporate-actions/{ca_id}")
def delete_corporate_action(sec_id: int, ca_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            "DELETE FROM corporate_actions WHERE corporate_actions_id=%s AND securities_id=%s",
            (ca_id, sec_id),
        )
        conn.commit()
        return {"deleted": cur.rowcount}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Corporate Action Preview & Execute ───────────────────────────────────────

def _get_holdings_for_ca(conn, sec_id: int, account_names: list | None, as_of_date: str | None = None, before: bool = False):
    """Return per-account holdings as of a given date (or current if None). before=True counts only what was held BEFORE that date —
    the ex-date rule for a dividend: shares bought on the ex-date itself do not get it, shares sold on it still do."""
    params: dict = {"sid": sec_id}
    clauses = []
    if account_names:
        placeholders = ", ".join(f"%(an{i})s" for i in range(len(account_names)))
        clauses.append(f"a.accounts_name IN ({placeholders})")
        for i, name in enumerate(account_names):
            params[f"an{i}"] = name
    if as_of_date:
        clauses.append("i.date < %(as_of)s" if before else "i.date <= %(as_of)s")
        params["as_of"] = as_of_date
    where_extra = ("AND " + " AND ".join(clauses)) if clauses else ""
    df = pd.read_sql(f"""
        SELECT a.accounts_id,
               a.accounts_name AS account,
               c.currencies_shortname AS currency,
               a.currencies_id AS acc_currencies_id,
               sc.currencies_shortname AS sec_currency,
               s.currencies_id AS sec_currencies_id,
               COALESCE(SUM(CASE
                   WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                   WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                   ELSE 0 END), 0) AS qty_held
        FROM investments i
        JOIN accounts a ON a.accounts_id = i.accounts_id
        LEFT JOIN currencies c ON c.currencies_id = a.currencies_id
        JOIN securities s ON s.securities_id = i.securities_id
        LEFT JOIN currencies sc ON sc.currencies_id = s.currencies_id
        WHERE i.securities_id = %(sid)s {where_extra}
        GROUP BY a.accounts_id, a.accounts_name, c.currencies_shortname, a.currencies_id,
                 sc.currencies_shortname, s.currencies_id
    """, conn, params=params)
    return df[df["qty_held"] != 0]


def _apply_split_to_holdings(cur, ca_id: int) -> tuple[int, list[dict]]:
    """Apply an existing Split/Reverse Split corporate action to holdings.

    Inserts the ShrIn/ShrOut investment transactions the split implies, linked
    back to the action via corporate_actions_id, for every account that held
    the security as of the action's effective date. Unlike execute_corporate_action,
    this does NOT insert a new corporate_actions row — it applies to one that
    already exists (e.g. a bare record from the Yahoo split downloader, or one
    entered manually without going through the Preview/Execute flow).

    Before inserting for a given account, checks whether a ShrIn/ShrOut for this
    security already exists on the exact effective date with no corporate_actions_id
    link — i.e. a split adjustment entered manually before this record existed, or
    before it was linked. Such accounts are skipped (not inserted for) rather than
    risking a duplicate — this was found the hard way: an early run of this function
    double-counted a security whose split had already been recorded manually.

    Caller is responsible for verifying the action has no linked transactions yet
    (call sites only offer this for not-yet-applied actions) and for commit/rollback.
    Returns (transactions_inserted, skipped) where skipped is a list of
    {accounts_id, existing_investments_id} for accounts left untouched because a
    plausible pre-existing entry was found — these need manual review.
    """
    cur.execute("""
        SELECT securities_id, action_type, effective_date::text, ratio_new, ratio_old, description
        FROM corporate_actions WHERE corporate_actions_id = %s
    """, (ca_id,))
    row = cur.fetchone()
    if not row:
        raise ValueError(f"Corporate action {ca_id} not found")
    sec_id, action_type, eff_date, ratio_new, ratio_old, description = row
    if action_type not in ("Split", "Reverse Split"):
        raise ValueError(f"Corporate action {ca_id} is not a Split/Reverse Split")
    ratio_new = float(ratio_new or 1)
    ratio_old = float(ratio_old or 1)

    cur.execute("""
        SELECT a.accounts_id,
               COALESCE(SUM(CASE
                   WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                   WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                   ELSE 0 END), 0) AS qty_held
        FROM investments i
        JOIN accounts a ON a.accounts_id = i.accounts_id
        -- Inclusive of the effective date — see the matching note in
        -- tools_router.py's _MISSING_SPLIT_TX_SQL for why.
        WHERE i.securities_id = %s AND i.date <= %s
        GROUP BY a.accounts_id
    """, (sec_id, eff_date))
    holdings = [(r[0], float(r[1])) for r in cur.fetchall() if r[1] != 0]

    inserted = 0
    skipped: list[dict] = []
    for accounts_id, qty in holdings:
        delta = round(qty * (ratio_new / ratio_old - 1), 8)
        if delta == 0:
            continue

        cur.execute("""
            SELECT investments_id FROM investments
            WHERE securities_id = %s AND accounts_id = %s AND date = %s
              AND action IN ('ShrIn', 'ShrOut') AND corporate_actions_id IS NULL
            LIMIT 1
        """, (sec_id, accounts_id, eff_date))
        existing = cur.fetchone()
        if existing:
            skipped.append({"accounts_id": accounts_id, "existing_investments_id": existing[0]})
            continue

        inv_action = "ShrIn" if delta > 0 else "ShrOut"
        cur.execute("""
            INSERT INTO investments
                (accounts_id, securities_id, date, action, quantity,
                 price_per_share, commission, total_amount_acccur, total_amount_seccur,
                 fx_rate, description, corporate_actions_id)
            VALUES (%s, %s, %s, %s, %s, 0, 0, 0, 0, 1, %s, %s)
        """, (accounts_id, sec_id, eff_date, inv_action, abs(delta), description or None, ca_id))
        inserted += 1
    return inserted, skipped


@router.post("/{sec_id}/corporate-actions/preview")
def preview_corporate_action(sec_id: int, data: dict):
    """Preview investment transactions that a corporate action would generate."""
    event_group = data.get("event_group")  # 'split' | 'default_delisting' | 'dividend' | 'return_of_capital'
    account_names = data.get("account_names") or None
    as_of_date = data.get("date") or None           # payment date for a dividend: used for the FX rate
    # A dividend / return of capital goes to whoever held the shares before the ex-date, not on the payment date
    ex_date = (data.get("ex_date") or None) if event_group in ("dividend", "return_of_capital") else None

    with get_db() as conn:
        df = _get_holdings_for_ca(conn, sec_id, account_names, ex_date or as_of_date, before=bool(ex_date))

        # Pre-fetch FX rate if security currency differs from any account currency
        fx_cache: dict[int, float] = {}  # sec_currencies_id → fx_rate (to EUR or acc currency)
        if event_group in ("dividend", "return_of_capital") and not df.empty:
            for _, r in df.iterrows():
                sec_cid = int(r["sec_currencies_id"]) if r.get("sec_currencies_id") is not None else None
                acc_cid = int(r["acc_currencies_id"]) if r.get("acc_currencies_id") is not None else None
                if sec_cid and acc_cid and sec_cid != acc_cid and sec_cid not in fx_cache:
                    with conn.cursor() as _cur:
                        _cur.execute("""
                            SELECT FX_Rate FROM Historical_FX
                            WHERE Currencies_Id_1 = %s AND Date <= %s
                            ORDER BY Date DESC LIMIT 1
                        """, (sec_cid, as_of_date or "9999-12-31"))
                        fx_row = _cur.fetchone()
                        fx_cache[sec_cid] = float(fx_row[0]) if fx_row else 1.0

    rows = []
    if event_group == "split":
        ratio_new = float(data.get("ratio_new") or 1)
        ratio_old = float(data.get("ratio_old") or 1)
        multiplier = ratio_new / ratio_old
        for _, r in df.iterrows():
            qty = float(r["qty_held"])
            delta = round(qty * (multiplier - 1), 8)
            rows.append({
                "account": r["account"],
                "currency": r.get("currency"),
                "action": "ShrIn" if delta >= 0 else "ShrOut",
                "qty_before": qty,
                "delta": abs(delta),
                "qty_after": round(qty + delta, 8),
                "amount": 0,
            })

    elif event_group == "default_delisting":
        for _, r in df.iterrows():
            qty = float(r["qty_held"])
            if qty > 0:
                rows.append({
                    "account": r["account"],
                    "currency": r.get("currency"),
                    "action": "ShrOut",
                    "qty_before": qty,
                    "delta": qty,
                    "qty_after": 0,
                    "amount": 0,
                })

    elif event_group == "dividend":
        gross_per_share = float(data.get("gross_per_share") or 0)
        tax_rate = float(data.get("tax_rate") or 0) / 100
        net_per_share = gross_per_share * (1 - tax_rate)
        units = data.get("paid_as") == "Units"
        reinvest_price = float(data.get("reinvest_price") or 0)
        for _, r in df.iterrows():
            qty = float(r["qty_held"])
            if qty > 0:
                gross = round(qty * gross_per_share, 6) if units else _cents(qty * gross_per_share)
                tax_amt = round(gross * tax_rate, 6) if units else _cents(gross * tax_rate)
                net = round(gross - tax_amt, 6)
                sec_cid = int(r["sec_currencies_id"]) if r.get("sec_currencies_id") is not None else None
                acc_cid = int(r["acc_currencies_id"]) if r.get("acc_currencies_id") is not None else None
                fx = fx_cache.get(sec_cid, 1.0) if (sec_cid and acc_cid and sec_cid != acc_cid) else 1.0
                rows.append({
                    "account": r["account"],
                    "sec_currency": r.get("sec_currency"),
                    "currency": r.get("currency"),
                    "fx_rate": fx,
                    "action": "Reinvest" if units else "Dividend",
                    "qty_held": qty,
                    "gross_per_share": gross_per_share,
                    "net_per_share": round(net_per_share, 6),
                    "gross_total": gross,
                    "tax": tax_amt,
                    "net_total": net,
                    "gross_total_acccur": round(gross * fx, 6) if units else _cents(gross * fx),
                    "tax_acccur": round(tax_amt * fx, 6) if units else _cents(tax_amt * fx),
                    "net_total_acccur": round(net * fx, 6) if units else _cents(_cents(gross * fx) - _cents(tax_amt * fx)),
                    # paid in units: the net amount buys new units at the reinvestment price; no cash moves
                    "reinvest_price": reinvest_price if units else None,
                    "new_units": round(net / reinvest_price, 6) if units and reinvest_price else None,
                })

    elif event_group == "return_of_capital":
        amount_per_share = float(data.get("gross_per_share") or 0)
        for _, r in df.iterrows():
            qty = float(r["qty_held"])
            if qty > 0:
                total = round(qty * amount_per_share, 6)
                sec_cid = int(r["sec_currencies_id"]) if r.get("sec_currencies_id") is not None else None
                acc_cid = int(r["acc_currencies_id"]) if r.get("acc_currencies_id") is not None else None
                fx = fx_cache.get(sec_cid, 1.0) if (sec_cid and acc_cid and sec_cid != acc_cid) else 1.0
                rows.append({
                    "account": r["account"],
                    "sec_currency": r.get("sec_currency"),
                    "currency": r.get("currency"),
                    "fx_rate": fx,
                    "action": "RtrnCap",
                    "qty_held": qty,
                    "amount_per_share": amount_per_share,
                    "total": total,
                    "total_acccur": round(total * fx, 6),
                })

    return rows


@router.post("/{sec_id}/corporate-actions/execute")
def execute_corporate_action(sec_id: int, data: dict):
    """Record the corporate action and insert the resulting investment transactions."""
    event_group = data.get("event_group")
    account_names = data.get("account_names") or None
    date = data.get("date")                          # effective date; the payment date for a dividend / return of capital
    ex_date = (data.get("ex_date") or None) if event_group in ("dividend", "return_of_capital") else None
    description = data.get("description") or ""
    # a dividend paid in new units instead of cash: Reinvest transactions (net amount ÷ reinvestment price), no cash transaction
    div_units = event_group == "dividend" and data.get("paid_as") == "Units"
    reinvest_price = float(data.get("reinvest_price") or 0) if div_units else 0.0
    if div_units and reinvest_price <= 0:
        raise HTTPException(400, "A dividend paid in units needs the reinvestment price of the new units.")

    # Map UI event group → DB action_type
    action_type_map = {
        "split": "Split" if float(data.get("ratio_new") or 1) >= float(data.get("ratio_old") or 1) else "Reverse Split",
        "default_delisting": data.get("action_type") or "Default",
        "dividend": "Dividend",
        "return_of_capital": "Return of Capital",
    }
    db_action_type = action_type_map.get(event_group, event_group)

    conn = get_connection()
    try:
        cur = conn.cursor()

        # 1. Get holdings as of the event date
        if account_names:
            placeholders = ", ".join(["%s"] * len(account_names))
            name_clause = f"AND a.accounts_name IN ({placeholders})"
            params_list = [sec_id] + list(account_names) + [ex_date or date]
        else:
            name_clause = ""
            params_list = [sec_id, ex_date or date]
        cur.execute(f"""
            SELECT a.accounts_id,
                   COALESCE(SUM(CASE
                       WHEN i.action IN ('Buy','ShrIn','Reinvest','Grant','Vest','Exercise') THEN i.quantity
                       WHEN i.action IN ('Sell','ShrOut','Expire') THEN -i.quantity
                       ELSE 0 END), 0) AS qty_held
            FROM investments i
            JOIN accounts a ON a.accounts_id = i.accounts_id
            WHERE i.securities_id = %s {name_clause}
              AND i.date {"<" if ex_date else "<="} %s
            GROUP BY a.accounts_id
        """, params_list)
        holdings = [(row[0], float(row[1])) for row in cur.fetchall() if row[1] != 0]

        # 2. Insert corporate_action record
        _gps = float(data["gross_per_share"]) if data.get("gross_per_share") not in (None, "", 0) else None
        _tr  = float(data["tax_rate"]) if data.get("tax_rate") not in (None, "") else None
        cur.execute("""
            INSERT INTO corporate_actions
                (securities_id, action_type, effective_date, ex_date, ratio_new, ratio_old,
                 gross_per_share, tax_rate, description, paid_as, reinvest_price)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING corporate_actions_id
        """, (
            sec_id, db_action_type, date, ex_date,
            data.get("ratio_new") or None,
            data.get("ratio_old") or None,
            _gps, _tr,
            description or None,
            ("Units" if div_units else "Cash") if db_action_type == "Dividend" else None,
            reinvest_price if div_units else None,
        ))
        ca_id = cur.fetchone()[0]
        if db_action_type == "Dividend":                 # the Dividends tab shows the same ex-date, pay date, amount and Paid As
            _sync_ca_to_dividend_row(cur, sec_id, None, ex_date, date, _gps, "Units" if div_units else "Cash")

        # 3. Look up linked cash accounts and account currencies in one query
        acct_ids = [a for a, _ in holdings]
        linked_map: dict[int, int] = {}
        acc_currency_map: dict[int, int] = {}  # accounts_id → currencies_id
        if acct_ids:
            placeholders = ", ".join(["%s"] * len(acct_ids))
            cur.execute(
                f"SELECT Accounts_Id, Accounts_Id_Linked, Currencies_Id FROM Accounts WHERE Accounts_Id IN ({placeholders})",
                acct_ids,
            )
            for row in cur.fetchall():
                if row[1]:
                    linked_map[row[0]] = row[1]
                if row[2]:
                    acc_currency_map[row[0]] = row[2]

        # 4. Look up security name/ticker/currency once; resolve/create payee
        cur.execute("SELECT Securities_Name, Ticker, Currencies_Id FROM Securities WHERE Securities_Id = %s", (sec_id,))
        sec_row = cur.fetchone()
        sec_name = sec_row[0] if sec_row else None
        ticker = sec_row[1] if sec_row else None
        sec_currency_id = sec_row[2] if sec_row else None
        payee_id = _find_or_create_payee(cur, sec_name) if sec_name else None

        # 5. Insert investment transactions (and linked cash transactions where applicable)
        skipped_split_accounts: list[int] = []
        for accounts_id, qty in holdings:
            tax_amount = None
            _needs_fx = False
            if event_group == "split":
                ratio_new = float(data.get("ratio_new") or 1)
                ratio_old = float(data.get("ratio_old") or 1)
                delta = round(qty * (ratio_new / ratio_old - 1), 8)
                if delta == 0:
                    continue
                # Skip accounts that already have an unlinked ShrIn/ShrOut for this security on
                # this exact date (a split adjustment entered manually before this record existed)
                # — inserting on top of it would double-count the shares.
                cur.execute("""
                    SELECT investments_id FROM investments
                    WHERE securities_id = %s AND accounts_id = %s AND date = %s
                      AND action IN ('ShrIn', 'ShrOut') AND corporate_actions_id IS NULL
                    LIMIT 1
                """, (sec_id, accounts_id, date))
                if cur.fetchone():
                    skipped_split_accounts.append(accounts_id)
                    continue
                inv_action = "ShrIn" if delta > 0 else "ShrOut"
                inv_qty, price, total = abs(delta), 0, 0

            elif event_group == "default_delisting":
                if qty <= 0:
                    continue
                inv_action, inv_qty, price, total = "ShrOut", qty, 0, 0

            elif event_group == "dividend":
                if qty <= 0:
                    continue
                gross_per_share = float(data.get("gross_per_share") or 0)
                tax_rate = float(data.get("tax_rate") or 0) / 100
                inv_action = "Dividend"
                inv_qty = qty
                _needs_fx = True
                price = gross_per_share
                if div_units:
                    total = round(qty * gross_per_share, 6)
                    tax_amount = -round(total * tax_rate, 6) if tax_rate else None
                else:   # paid in cash: rounded to cents in the security's currency first, as brokers book it
                    total = _cents(qty * gross_per_share)
                    tax_amount = -_cents(total * tax_rate) if tax_rate else None
                if div_units:
                    # new units bought with the net amount; the amount is that net value (the new units' cost), withholding in tax
                    total = round(total + (tax_amount or 0), 6)
                    inv_action, inv_qty, price = "Reinvest", round(total / reinvest_price, 6), reinvest_price

            elif event_group == "return_of_capital":
                if qty <= 0:
                    continue
                amount_per_share = float(data.get("gross_per_share") or 0)
                inv_action = "RtrnCap"
                inv_qty = qty
                price = amount_per_share
                total = round(qty * amount_per_share, 6)
                tax_amount = None
                _needs_fx = True

            else:
                continue

            # Resolve FX rate: convert security-currency total → account currency
            acc_currency_id = acc_currency_map.get(accounts_id)
            if _needs_fx and sec_currency_id and acc_currency_id and sec_currency_id != acc_currency_id:
                cur.execute("""
                    SELECT FX_Rate FROM Historical_FX
                    WHERE Currencies_Id_1 = %s AND Date <= %s
                    ORDER BY Date DESC LIMIT 1
                """, (sec_currency_id, date))
                fx_row = cur.fetchone()
                fx_rate = float(fx_row[0]) if fx_row else 1.0
                total_acccur = round(total * fx_rate, 6)
                tax_acccur = round(tax_amount * fx_rate, 6) if tax_amount is not None else None
            else:
                fx_rate = 1.0
                total_acccur = total
                tax_acccur = tax_amount
            if inv_action in ("Dividend", "RtrnCap"):
                # cash moves: booked in whole cents, the gross and the withholding each rounded (as the broker does)
                total_acccur = _cents(total_acccur)
                tax_acccur = _cents(tax_acccur) if tax_acccur is not None else None

            cur.execute("""
                INSERT INTO investments
                    (accounts_id, securities_id, date, action, quantity,
                     price_per_share, commission, total_amount_acccur, total_amount_seccur,
                     fx_rate, description, tax_amount, corporate_actions_id)
                VALUES (%s, %s, %s, %s, %s, %s, 0, %s, %s, %s, %s, %s, %s)
                RETURNING Investments_Id
            """, (accounts_id, sec_id, date, inv_action, inv_qty, price, total_acccur, total, fx_rate, description, tax_acccur, ca_id))
            inv_id = cur.fetchone()[0]

            # Create linked cash transaction if the investment account has a linked cash account (not for units: no cash moves)
            cash_account_id = linked_map.get(accounts_id)
            if cash_account_id and total_acccur and inv_action != "Reinvest":
                cash_desc = _build_inv_description(inv_action, sec_name, ticker, inv_qty, price)
                _upsert_cash_transaction(
                    cur, inv_id, cash_account_id, accounts_id,
                    date, inv_action, total_acccur, cash_desc, None, payee_id,
                    tax_amount=tax_acccur or 0.0,
                )
                _refresh_balance(cur, cash_account_id)

        conn.commit()
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()

    from database.crud import update_holdings
    update_holdings()
    return {
        "ok": True, "corporate_action_id": ca_id, "transactions_inserted": len(holdings) - len(skipped_split_accounts),
        "skipped_accounts": skipped_split_accounts,
    }


@router.post("/{sec_id}/corporate-actions/{ca_id}/apply-split")
def apply_split_corporate_action(sec_id: int, ca_id: int):
    """Produce the ShrIn/ShrOut transactions for an existing Split/Reverse Split record.

    For use from the Edit flow on a corporate action that was recorded as a plain
    reference row (e.g. downloaded from Yahoo, or entered manually) and has never
    had its transactions generated. Refuses if any transactions are already linked
    to this action, to avoid double-applying a split — editing an already-applied
    one still only updates the record's fields, same as before.
    """
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            "SELECT action_type FROM corporate_actions WHERE corporate_actions_id=%s AND securities_id=%s",
            (ca_id, sec_id),
        )
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "Corporate action not found")
        if row[0] not in ("Split", "Reverse Split"):
            raise HTTPException(400, "Only Split / Reverse Split actions can be applied this way")

        cur.execute("SELECT COUNT(*) FROM investments WHERE corporate_actions_id=%s", (ca_id,))
        if cur.fetchone()[0] > 0:
            raise HTTPException(400, "This action already has linked transactions")

        inserted, skipped = _apply_split_to_holdings(cur, ca_id)
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()

    from database.crud import update_holdings
    update_holdings()
    return {"ok": True, "transactions_inserted": inserted, "skipped": skipped}


# ── Price Anomalies ───────────────────────────────────────────────────────────

@router.get("/{sec_id}/price-anomalies")
def get_security_price_anomalies(sec_id: int, threshold_pct: float = Query(100.0)):
    from api.routers.market_data import price_anomaly_sql
    ratio = 1.0 + threshold_pct / 100.0
    with get_db() as conn:
        df = pd.read_sql(price_anomaly_sql("AND hp.Securities_Id = %(sid)s"), conn, params={"sid": sec_id, "r": ratio})
    return _df(df)


@router.delete("/{sec_id}/prices/{date}")
def delete_security_price(sec_id: int, date: str):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            "DELETE FROM Historical_Prices WHERE Securities_Id=%s AND Date=%s",
            (sec_id, date),
        )
        conn.commit()
        return {"deleted": cur.rowcount}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()
