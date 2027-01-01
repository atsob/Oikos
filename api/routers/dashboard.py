"""Dashboard API endpoints: net worth, accounts, summaries, drafts."""
from fastapi import APIRouter, Query, HTTPException, Request
from typing import Optional
import math
import threading
import pandas as pd
from database.price_splits import SPLITS_CTE, price_on
from database.connection import get_db, get_connection
from api.access import narrow_ids, scope_now, scope_sql   # a restricted user's Dashboard covers their own accounts only (api/access.py)

# Tracks in-progress AI generation jobs: key → True while running
_generating: dict[str, bool] = {}

router = APIRouter()


def _df_to_list(df: pd.DataFrame) -> list:
    """Convert DataFrame to JSON-serialisable list of dicts."""
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


@router.get("/net-worth")
def get_net_worth(start_date: str = Query("2020-01-01"), account_ids: Optional[str] = Query(None)):
    """Historical monthly net worth (cash, invested, pension, assets).

    account_ids: optional comma-separated list of Accounts_Id to restrict the calculation
    to — must mirror the Dashboard's own account-selection filter (applied to the "now"
    totals client-side) so the historical baseline used for "vs prev month"/"YTD" deltas
    is computed over the same set of accounts as the current total, not always every
    account regardless of what's selected.
    """
    ids = [int(x) for x in account_ids.split(',') if x.strip()] if account_ids else None
    ids = narrow_ids(ids)                       # a restricted user's history covers their accounts, whatever the page asks for
    acct_filter = "AND a.Accounts_Id = ANY(%(ids)s)" if ids else ""
    holdings_filter = "WHERE h.Accounts_Id = ANY(%(ids)s)" if ids else ""
    query = f"""
    WITH RECURSIVE
    months AS (
        SELECT (date_trunc('month', %(sd)s::date) + INTERVAL '1 month' - INTERVAL '1 day')::date AS d
        UNION ALL
        SELECT (date_trunc('month', d + INTERVAL '1 month') + INTERVAL '1 month' - INTERVAL '1 day')::date
        FROM months WHERE d < date_trunc('month', CURRENT_DATE)
    ),
    dates AS (
        SELECT d FROM months WHERE d <= CURRENT_DATE
        UNION SELECT CURRENT_DATE::date
        UNION SELECT (CURRENT_DATE - 1)::date
    ),
    historical_assets AS (
        -- is_margin_fin: a margin financing account (database/margin.py) is part of its investment account, so it is
        -- summed into total_invested below, not total_assets — the same split as the Dashboard's cards.
        SELECT dt.d AS date, a.Accounts_Id, a.Currencies_Id,
            a.Accounts_Balance - COALESCE((
                SELECT SUM(Total_Amount) FROM Transactions
                WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d AND NOT COALESCE(Is_Draft, FALSE)
            ), 0) AS balance_at_date,
            EXISTS (SELECT 1 FROM Margin_Offset_Accounts mf WHERE mf.Offset_Accounts_Id = a.Accounts_Id) AS is_margin_fin
        FROM dates dt CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Real Estate', 'Vehicle', 'Asset', 'Liability')
        {acct_filter}
    ),
    historical_cash AS (
        SELECT dt.d AS date, a.Accounts_Id, a.Currencies_Id,
            a.Accounts_Balance - COALESCE((
                SELECT SUM(Total_Amount) FROM Transactions
                WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d AND NOT COALESCE(Is_Draft, FALSE)
            ), 0) AS balance_at_date
        FROM dates dt CROSS JOIN Accounts a
        WHERE a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin','Real Estate','Vehicle','Asset','Liability','Savings')
        {acct_filter}
        UNION ALL
        SELECT dt.d AS date, a.Accounts_Id, a.Currencies_Id,
            a.Accounts_Balance - COALESCE((
                SELECT SUM(Total_Amount) FROM Transactions
                WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d AND NOT COALESCE(Is_Draft, FALSE)
            ), 0) AS balance_at_date
        FROM dates dt CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Other Investment')
        {acct_filter}
    ),
    historical_pension AS (
        -- "Pension" bucket also includes Savings accounts (grouped with Pension in the
        -- Dashboard KPIs/charts as "Pension & Savings") -- Savings accounts have no
        -- Investments rows, so they reuse the Transactions-based balance-at-date formula
        -- (same as historical_cash), not the Investments-based one Pension itself uses.
        SELECT dt.d AS date, a.Accounts_Id, a.Currencies_Id,
            a.Accounts_Balance - COALESCE((
                SELECT SUM(CASE WHEN Action IN ('CashIn','IntInc') THEN Total_Amount_AccCur
                               WHEN Action IN ('CashOut') THEN -Total_Amount_AccCur
                               ELSE 0 END)
                FROM Investments WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d
            ), 0) AS balance_at_date
        FROM dates dt CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Pension')
        {acct_filter}
        UNION ALL
        SELECT dt.d AS date, a.Accounts_Id, a.Currencies_Id,
            a.Accounts_Balance - COALESCE((
                SELECT SUM(Total_Amount) FROM Transactions
                WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d AND NOT COALESCE(Is_Draft, FALSE)
            ), 0) AS balance_at_date
        FROM dates dt CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Savings')
        {acct_filter}
    ),
    historical_inv AS (
        -- Scoped to (Accounts_Id, Securities_Id), not just Securities_Id: a security held
        -- in multiple accounts must have its trade history reversed out per-account, or the
        -- combined correction gets wrongly applied to every account's holdings row. Also
        -- reverses Reinvest/ShrIn/ShrOut (not just Buy/Sell), matching the quantity-affecting
        -- actions used everywhere else (e.g. reports.py's net-worth-by-account query).
        SELECT dt.d AS date, h.Accounts_Id, h.Securities_Id,
            h.Quantity - COALESCE((
                SELECT SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                                 WHEN Action IN ('Sell','ShrOut') THEN -Quantity
                                 ELSE 0 END)
                FROM Investments
                WHERE Securities_Id = h.Securities_Id AND Accounts_Id = h.Accounts_Id AND Date > dt.d
            ), 0) AS qty_at_date
        FROM dates dt CROSS JOIN Holdings h
        {holdings_filter}
    ),
    daily_fx AS (
        SELECT dt.d AS date, c.Currencies_Id,
            (SELECT FX_Rate FROM Historical_FX WHERE Date <= dt.d AND Currencies_Id_1 = c.Currencies_Id ORDER BY Date DESC LIMIT 1) AS fx_rate
        FROM dates dt CROSS JOIN Currencies c
    ),
    {SPLITS_CTE},
    daily_prices AS (
        SELECT dt.d AS date, s.Securities_Id,
            {price_on('s.Securities_Id', 'dt.d')} AS close
        FROM dates dt CROSS JOIN (SELECT DISTINCT Securities_Id FROM Holdings) s
    ),
    final_calculation AS (
        SELECT dt.d AS date,
            (SELECT SUM(CASE WHEN cur.Currencies_ShortName='EUR' THEN ha.balance_at_date
                             ELSE ha.balance_at_date * COALESCE(dfx.fx_rate,1) END)
             FROM historical_assets ha
             JOIN Currencies cur ON ha.Currencies_Id = cur.Currencies_Id
             LEFT JOIN daily_fx dfx ON ha.date=dfx.date AND ha.Currencies_Id=dfx.Currencies_Id
             WHERE ha.date=dt.d AND NOT ha.is_margin_fin) AS total_assets,
            (SELECT SUM(CASE WHEN cur.Currencies_ShortName='EUR' THEN ha.balance_at_date
                             ELSE ha.balance_at_date * COALESCE(dfx.fx_rate,1) END)
             FROM historical_assets ha
             JOIN Currencies cur ON ha.Currencies_Id = cur.Currencies_Id
             LEFT JOIN daily_fx dfx ON ha.date=dfx.date AND ha.Currencies_Id=dfx.Currencies_Id
             WHERE ha.date=dt.d AND ha.is_margin_fin) AS total_margin_fin,
            (SELECT SUM(CASE WHEN cur.Currencies_ShortName='EUR' THEN hc.balance_at_date
                             ELSE hc.balance_at_date * COALESCE(dfx.fx_rate,1) END)
             FROM historical_cash hc
             JOIN Currencies cur ON hc.Currencies_Id = cur.Currencies_Id
             LEFT JOIN daily_fx dfx ON hc.date=dfx.date AND hc.Currencies_Id=dfx.Currencies_Id
             WHERE hc.date=dt.d) AS total_cash,
            (SELECT SUM(CASE WHEN cur.Currencies_ShortName='EUR' THEN hp.balance_at_date
                             ELSE hp.balance_at_date * COALESCE(dfx.fx_rate,1) END)
             FROM historical_pension hp
             JOIN Currencies cur ON hp.Currencies_Id = cur.Currencies_Id
             LEFT JOIN daily_fx dfx ON hp.date=dfx.date AND hp.Currencies_Id=dfx.Currencies_Id
             WHERE hp.date=dt.d) AS total_pension,
            (SELECT SUM(hi.qty_at_date * COALESCE(dp.close,0) *
                CASE WHEN cs.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(dfx_inv.fx_rate,1) END)
             FROM historical_inv hi
             JOIN Securities s ON hi.Securities_Id=s.Securities_Id
             JOIN Currencies cs ON s.Currencies_Id=cs.Currencies_Id
             LEFT JOIN daily_prices dp ON hi.date=dp.date AND hi.Securities_Id=dp.Securities_Id
             LEFT JOIN daily_fx dfx_inv ON hi.date=dfx_inv.date AND s.Currencies_Id=dfx_inv.Currencies_Id
             WHERE hi.date=dt.d) AS total_invested
        FROM dates dt
    )
    SELECT date,
           COALESCE(total_assets,0) AS total_assets,
           COALESCE(total_cash,0) AS total_cash,
           COALESCE(total_pension,0) AS total_pension,
           COALESCE(total_invested,0)+COALESCE(total_margin_fin,0) AS total_invested,
           (COALESCE(total_assets,0)+COALESCE(total_cash,0)+COALESCE(total_pension,0)+COALESCE(total_invested,0)+COALESCE(total_margin_fin,0)) AS total_net_worth
    FROM final_calculation
    ORDER BY date ASC
    """
    params = {"sd": start_date}
    if ids:
        params["ids"] = ids
    with get_db() as conn:
        df = pd.read_sql(query, conn, params=params)
    return _df_to_list(df)


@router.get("/accounts")
def get_accounts(include_future: bool = Query(False), request: Request = None):
    """All accounts with balance, currency and EUR equivalent — for a restricted user, only their accounts.

    include_future=False (default): cash balances exclude transactions dated
    after today (i.e. show today's actual balance, not what's already scheduled).
    include_future=True: Accounts_Balance is used as-is (includes all future-
    dated non-draft transactions that have already been entered).

    Investment accounts (Brokerage, Margin, Other Investment) always show
    the current market value of holdings.  Pension uses Accounts_Balance
    (maintained by update_pension_balances).
    """
    future_clause = "" if include_future else """
        -- subtract future-dated non-draft transactions to get today's balance
        - COALESCE((
            SELECT SUM(t.Total_Amount)
            FROM Transactions t
            WHERE t.Accounts_Id = a.Accounts_Id
              AND t.Date > CURRENT_DATE
              AND t.Is_Draft = FALSE
        ), 0)
    """
    from database.margin import ensure_schema
    ensure_schema()                                    # the Margin_Offset_Accounts table the query below joins
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH latest_fx AS (
                SELECT DISTINCT ON (Currencies_Id_1)
                    Currencies_Id_1, FX_Rate
                FROM Historical_FX
                ORDER BY Currencies_Id_1, Date DESC
            ),
            latest_price AS (
                SELECT DISTINCT ON (Securities_Id)
                    Securities_Id, Close
                FROM Historical_Prices
                ORDER BY Securities_Id, Date DESC
            ),
            holdings_value AS (
                SELECT
                    h.Accounts_Id,
                    SUM(
                        h.Quantity
                        * COALESCE(lp.Close, 0)
                        * CASE WHEN sc.Currencies_ShortName = 'EUR' THEN 1
                               ELSE COALESCE(lfx.FX_Rate, 1) END
                    ) AS value_eur
                FROM Holdings h
                JOIN Securities s  ON s.Securities_Id  = h.Securities_Id
                JOIN Currencies sc ON sc.Currencies_Id = s.Currencies_Id
                LEFT JOIN latest_price lp  ON lp.Securities_Id  = h.Securities_Id
                LEFT JOIN latest_fx   lfx ON lfx.Currencies_Id_1 = s.Currencies_Id
                GROUP BY h.Accounts_Id
            )
            SELECT
                a.Accounts_Id      AS id,
                a.Accounts_Name    AS name,
                a.Accounts_Type    AS type,
                a.Accounts_Balance {future_clause} AS balance,
                a.Is_Active        AS is_active,
                c.Currencies_ShortName AS currency,
                COALESCE(lfx.FX_Rate, 1) AS fx_rate,
                i.Institutions_Name    AS institution,
                a.Institutions_Id      AS institutions_id,
                a.Accounts_Id_Linked   AS accounts_id_linked,
                mo.Offset_Accounts_Id  AS margin_offset_id,      -- a Margin account's financing account (database/margin.py)
                EXISTS (SELECT 1 FROM Margin_Offset_Accounts mf WHERE mf.Offset_Accounts_Id = a.Accounts_Id) AS is_margin_financing,
                COALESCE(a.Credit_Limit, 0) AS credit_limit,
                a.Loan_Type                     AS loan_type,
                a.Loan_Rate_Type                 AS loan_rate_type,
                a.Loan_Interest_Rate_Pct          AS loan_interest_rate_pct,
                a.Loan_Rate_Index                AS loan_rate_index,
                a.Loan_Rate_Spread_Pct            AS loan_rate_spread_pct,
                a.Loan_Linked_Asset_Accounts_Id  AS loan_linked_asset_accounts_id,
                a.Loan_Opening_Date              AS loan_opening_date,
                a.Loan_Original_Balance          AS loan_original_balance,
                a.Loan_Original_Length_Value     AS loan_original_length_value,
                a.Loan_Original_Length_Unit      AS loan_original_length_unit,
                a.Loan_Compounding_Period        AS loan_compounding_period,
                a.Loan_Payment_Frequency         AS loan_payment_frequency,
                a.Loan_Next_Due_Date             AS loan_next_due_date,
                CASE
                    WHEN a.Accounts_Type IN ('Brokerage','Margin','Other Investment')
                    THEN COALESCE(hv.value_eur, 0)
                    WHEN c.Currencies_ShortName = 'EUR'
                    THEN a.Accounts_Balance {future_clause}
                    ELSE (a.Accounts_Balance {future_clause}) * COALESCE(lfx.FX_Rate, 1)
                END AS balance_eur
            FROM Accounts a
            JOIN Currencies c ON a.Currencies_Id = c.Currencies_Id
            LEFT JOIN Institutions i    ON a.Institutions_Id = i.Institutions_Id
            LEFT JOIN latest_fx lfx     ON lfx.Currencies_Id_1 = c.Currencies_Id
            LEFT JOIN holdings_value hv ON hv.Accounts_Id = a.Accounts_Id
            LEFT JOIN Margin_Offset_Accounts mo ON mo.Accounts_Id = a.Accounts_Id
            ORDER BY a.Is_Active DESC, a.Accounts_Type, a.Accounts_Name
        """, conn)
    mine = scope_now()
    if mine is not None:
        df = df[df["id"].isin(mine)]
    return _df_to_list(df)


# The four Dashboard KPI groups, by account type — the same split the Dashboard page uses for its KPI cards.
_KPI_GROUPS = {
    "cash":        ("Cash", ("Cash", "Checking", "Credit Card", "Loan", "Other")),
    "investments": ("Investments", ("Brokerage", "Margin", "Other Investment")),
    "pension":     ("Pension & Savings", ("Pension", "Savings")),
    "assets":      ("Assets", ("Real Estate", "Vehicle", "Asset", "Liability")),
}


def kpi_group(a: dict) -> str | None:
    """The Dashboard KPI an account counts in. A margin financing account (Liability, kept by database/margin.py) is part of its
    investment account — cash + positions + financing = the broker's equity — so it counts with Investments, not Assets."""
    if a.get("is_margin_financing"):
        return "investments"
    return next((g for g, (_, types) in _KPI_GROUPS.items() if a.get("type") in types), None)


@router.get("/account-breakdown")
def get_account_breakdown(group: str = Query(...), account_ids: Optional[str] = Query(None), include_future: bool = Query(False)):
    """One Dashboard KPI (cash / investments / pension / assets) split by account: for each account its value in EUR now and the change since
    yesterday ("daily"), since the end of last month and since the end of last year ("YTD") — the three comparisons the KPI cards show, so the
    accounts add up to the card. account_ids limits it to the accounts the Dashboard currently counts (its options; the Dashboard also counts switched-off accounts that now hold nothing, so a closed account's past is not lost from the comparison).

    The value at a past date is worked out the way the net-worth history is: a cash / savings / asset account's balance less what was booked
    after that date, a pension's the same from its Investments cash movements, an investment account's holdings valued at that day's prices
    and FX — each converted at that day's rate.
    """
    if group not in _KPI_GROUPS:
        raise HTTPException(400, f"group must be one of {sorted(_KPI_GROUPS)}")
    label, types = _KPI_GROUPS[group]
    ids_filter = {int(x) for x in account_ids.split(",") if x.strip()} if account_ids else None
    def counts(a):                 # without a list: the active accounts, plus switched-off ones that now hold nothing (their past still moved the total)
        if ids_filter is not None:
            return a["id"] in ids_filter
        return a.get("is_active") is not False or abs(float(a.get("balance_eur") or 0)) < 0.5
    accounts = [a for a in get_accounts(include_future) if kpi_group(a) == group and counts(a)]
    ids = [int(a["id"]) for a in accounts]
    from datetime import date, timedelta
    today = date.today()
    dates = {"daily": today - timedelta(days=1), "prev_month": today.replace(day=1) - timedelta(days=1), "ytd": date(today.year, 1, 1) - timedelta(days=1)}
    hist: dict = {}
    if ids:
        params = {"ids": ids, "dates": sorted(set(dates.values()))}      # on the 1st, and through January, two or three of them are the same day
        fx = """CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE((
                    SELECT FX_Rate FROM Historical_FX WHERE Date <= dt.d AND Currencies_Id_1 = a.Currencies_Id ORDER BY Date DESC LIMIT 1), 1) END"""
        query = f"""
        WITH dates AS (SELECT unnest(%(dates)s::date[]) AS d), {SPLITS_CTE}
        -- cash, savings, assets, loans, cards: the balance less what was booked after that day
        SELECT dt.d AS d, a.Accounts_Id AS id,
               (a.Accounts_Balance - COALESCE((SELECT SUM(Total_Amount) FROM Transactions t WHERE t.Accounts_Id = a.Accounts_Id AND t.Date > dt.d AND NOT COALESCE(t.Is_Draft, FALSE)), 0)) * {fx} AS v
        FROM dates dt CROSS JOIN Accounts a JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
        WHERE a.Accounts_Id = ANY(%(ids)s) AND a.Accounts_Type NOT IN ('Brokerage', 'Margin', 'Other Investment', 'Pension')
        UNION ALL
        -- pension: the balance less the cash movements booked after that day
        SELECT dt.d, a.Accounts_Id,
               (a.Accounts_Balance - COALESCE((SELECT SUM(CASE WHEN Action IN ('CashIn','IntInc') THEN Total_Amount_AccCur
                                                               WHEN Action IN ('CashOut') THEN -Total_Amount_AccCur ELSE 0 END)
                                               FROM Investments WHERE Accounts_Id = a.Accounts_Id AND Date > dt.d), 0)) * {fx}
        FROM dates dt CROSS JOIN Accounts a JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
        WHERE a.Accounts_Id = ANY(%(ids)s) AND a.Accounts_Type = 'Pension'
        UNION ALL
        -- investment accounts: the holdings as they stood, at that day's prices and FX
        SELECT dt.d, h.Accounts_Id,
               SUM((h.Quantity - COALESCE((SELECT SUM(CASE WHEN i.Action IN ('Buy','Reinvest','ShrIn') THEN i.Quantity
                                                          WHEN i.Action IN ('Sell','ShrOut') THEN -i.Quantity ELSE 0 END)
                                           FROM Investments i WHERE i.Securities_Id = h.Securities_Id AND i.Accounts_Id = h.Accounts_Id AND i.Date > dt.d), 0))
                   * COALESCE({price_on('h.Securities_Id', 'dt.d')}, 0)
                   * CASE WHEN cs.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE((
                         SELECT FX_Rate FROM Historical_FX WHERE Date <= dt.d AND Currencies_Id_1 = s.Currencies_Id ORDER BY Date DESC LIMIT 1), 1) END)
        FROM dates dt CROSS JOIN Holdings h
        JOIN Accounts a ON a.Accounts_Id = h.Accounts_Id
        JOIN Securities s ON s.Securities_Id = h.Securities_Id
        JOIN Currencies cs ON cs.Currencies_Id = s.Currencies_Id
        WHERE h.Accounts_Id = ANY(%(ids)s) AND a.Accounts_Type IN ('Brokerage', 'Margin', 'Other Investment')
        GROUP BY dt.d, h.Accounts_Id
        """
        with get_db() as conn:
            df = pd.read_sql(query, conn, params=params)
        for d, i, v in zip(df["d"], df["id"], df["v"]):
            hist[(int(i), pd.Timestamp(d).date())] = float(v) if v is not None and not pd.isna(v) else 0.0

    out = []
    for a in accounts:
        now = float(a.get("balance_eur") or 0)
        # the balance in the account's own currency: its booked balance, or — for an investment account, whose value is its holdings — the EUR value at today's rate
        rate = float(a.get("fx_rate") or 1)
        if a["currency"] == "EUR":
            native = None
        elif a["type"] in ("Brokerage", "Margin", "Other Investment"):
            native = now / rate if rate else None
        else:
            native = float(a.get("balance") or 0)
        row = {"id": int(a["id"]), "name": a["name"], "type": a["type"], "currency": a["currency"], "institution": a.get("institution"),
               "is_active": a.get("is_active") is not False, "balance_eur": round(now, 2),
               "balance_native": round(native, 2) if native is not None else None}
        for k in ("daily", "prev_month", "ytd"):
            past = hist.get((int(a["id"]), dates[k]), 0.0)
            row[f"{k}_eur"] = round(past, 2)
            row[f"delta_{k}"] = round(now - past, 2)
        out.append(row)
    out.sort(key=lambda r: -abs(r["balance_eur"]))
    total = {"balance_eur": round(sum(r["balance_eur"] for r in out), 2)}
    for k in ("daily", "prev_month", "ytd"):
        total[f"delta_{k}"] = round(sum(r[f"delta_{k}"] for r in out), 2)
    return {"group": group, "label": label, "accounts": out, "total": total, "as_of": today.isoformat()}


@router.get("/alerts")
def get_alerts():
    """Triggered user-defined alerts (price, allocation drift, signal changes, etc.)."""
    try:
        from database.queries import check_triggered_alerts
        return check_triggered_alerts()
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/alerts/imports")
def get_import_alerts():
    """Only the Imports group of GET /alerts: compared again in a moment, where all the alerts take several seconds."""
    try:
        from data.import_checks import get_alerts as import_alerts
        from database.alert_groups import finalize
        return finalize(import_alerts(), {"imports"})
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/alerts/data-checks")
def get_data_check_alerts():
    """Only the alerts of the checks behind the fixers in Tools → Database, looked at again: a moment, where all the alerts take several seconds."""
    try:
        from database.alert_groups import finalize
        from database.data_checks import get_alerts as data_check_alerts
        from database.queries import _get_split_mismatch_alerts
        from api.access import restrict_alerts
        return finalize(restrict_alerts(data_check_alerts() + _get_split_mismatch_alerts()), {"data_checks", "split_mismatch"})
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/dismiss")
def dismiss_alert(alert: dict):
    """Dismiss one alert (as returned by GET /alerts), by its own type's mechanism —
    see database/alert_groups.py."""
    try:
        from database.alert_groups import dismiss
        return {"dismissed": dismiss([alert])}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/dismiss-group/{group}")
def dismiss_alert_group(group: str, body: dict | None = None):
    """Dismiss every current alert in one group (sr, price, signals, events, corporate,
    portfolio) — the other groups are untouched. The page sends the group's rows as it
    shows them (`alerts`), which is instant; only without them are all alerts recomputed
    (several seconds) to find out."""
    from database.alert_groups import GROUPS, dismiss
    if group not in {g for g, _ in GROUPS}:
        raise HTTPException(400, "Unknown alert group")
    try:
        sent = (body or {}).get("alerts") or []
        if sent:
            current = [a for a in sent if isinstance(a, dict)]
        else:
            from database.queries import check_triggered_alerts
            current = [a for a in check_triggered_alerts() if a.get("group") == group]
        return {"dismissed": dismiss(current)}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/acknowledge-signal/{securities_id}")
def acknowledge_signal(securities_id: int):
    """Dismiss a signal-change notification for a security."""
    try:
        from database.queries import acknowledge_signal_notification
        acknowledge_signal_notification(securities_id)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/acknowledge-split/{corporate_actions_id}")
def acknowledge_split(corporate_actions_id: int):
    """Dismiss a new-split notification for a corporate action."""
    try:
        from database.queries import acknowledge_split_notification
        acknowledge_split_notification(corporate_actions_id)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/acknowledge-zone-change/{securities_id}")
def acknowledge_zone_change(securities_id: int):
    """Dismiss an Altman Z-Score zone-change notification for a security."""
    try:
        from database.queries import acknowledge_fundamentals_notification
        acknowledge_fundamentals_notification(securities_id)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.post("/alerts/dismiss-trend/{securities_id}/{alert_type}")
def dismiss_trend_alert(securities_id: int, alert_type: str):
    """Dismiss a golden/death cross or trailing-stop alert — see
    Live_Alert_Dismissals for how the dismissal expires on its own."""
    if alert_type not in ('ma_cross', 'trailing_stop'):
        raise HTTPException(400, "alert_type must be 'ma_cross' or 'trailing_stop'")
    try:
        from database.queries import dismiss_live_alert
        dismiss_live_alert(securities_id, alert_type)
        return {"ok": True}
    except Exception as e:
        raise HTTPException(500, str(e))


@router.get("/upcoming-bills")
def get_upcoming_bills(days: int = Query(14)):
    """Upcoming bills, identified the same way Reports -> Cash Flow Forecast does —
    explicitly scheduled future transactions, active Recurring Templates projected
    from their own next_due_date/periodicity, and statistically-detected recurring
    payee patterns (last 3 complete months) — by calling that same function directly
    rather than a separate, looser heuristic, so the two views always agree on what's
    coming up. Its own dedup (a payee already covered by a scheduled transaction or
    template is excluded from the statistical pass) applies here too.
    """
    from api.routers.reports import get_cash_flow_forecast_full
    # account_ids must be passed explicitly (not left to its Query(None) default) —
    # this is a direct Python call bypassing FastAPI's request cycle, so unlike a
    # real HTTP request, an unpassed default stays the Query sentinel object itself
    # rather than resolving to None, which crashes _parse_account_ids's .split(',').
    fc = get_cash_flow_forecast_full(days=days, months_back=3, account_ids=None, min_balance=0.0, with_alerts=False)

    bills = []
    for r in fc['scheduled']:
        bills.append({
            'date': r['date'], 'payee': r['payees_name'], 'category': r.get('category'),
            'amount_eur': r['amount_eur'], 'type': 'Confirmed',
            'accounts_id': r.get('accounts_id'), 'accounts_name': r.get('accounts_name'),
            'accounts_type': r.get('accounts_type'),
        })
    for r in fc['templates']:
        bills.append({
            'date': r['date'], 'payee': r['payees_name'], 'category': r.get('category'),
            'amount_eur': r['amount_eur'], 'type': 'Template',
            'accounts_id': r.get('accounts_id'), 'accounts_name': r.get('accounts_name'),
            'accounts_type': r.get('accounts_type'),
        })
    for r in fc['recurring']:
        # Statistically-detected patterns aren't scoped to one account (a recurring
        # payee can be paid from different accounts across occurrences) — no account
        # to attach here, unlike the two sources above.
        bills.append({
            'date': r['date'], 'payee': r['payees_name'], 'category': r.get('category'),
            'amount_eur': r['amount_eur'], 'type': 'Projected',
            'accounts_id': None, 'accounts_name': None, 'accounts_type': None,
        })

    bills.sort(key=lambda b: b['date'] or '')
    return bills


@router.get("/anomalies")
def get_anomalies(days: int = Query(30), z: float = Query(2.5)):
    """Unusual transactions: amount >= z std-deviations from payee+category mean."""
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE cat_path AS (
                SELECT Categories_Id, Categories_Name::TEXT AS full_path, Categories_Id_Parent
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, cp.full_path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
                FROM Categories c JOIN cat_path cp ON c.Categories_Id_Parent = cp.Categories_Id
            ),
            fx AS (
                SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
                FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
            ),
            splits_eur AS (
                SELECT
                    t.Transactions_Id                                                  AS transaction_id,
                    t.Accounts_Id                                                      AS account_id,
                    t.Date::text                                                       AS date,
                    p.Payees_Name,
                    cp.full_path                                                       AS category,
                    a.Accounts_Name,
                    s.Amount,
                    ROUND((s.Amount * COALESCE(fx.FX_Rate, 1))::numeric, 2)           AS amount_eur
                FROM Transactions t
                JOIN Accounts a   ON t.Accounts_Id = a.Accounts_Id
                JOIN Currencies c ON a.Currencies_Id = c.Currencies_Id
                LEFT JOIN Payees p    ON t.Payees_Id       = p.Payees_Id
                LEFT JOIN Splits s    ON s.Transactions_Id = t.Transactions_Id
                LEFT JOIN cat_path cp ON cp.Categories_Id  = s.Categories_Id
                LEFT JOIN fx          ON fx.Currencies_Id_1 = c.Currencies_Id
                WHERE t.Date >= CURRENT_DATE - %(days)s * INTERVAL '1 day'
                  AND p.Payees_Name IS NOT NULL
                  AND s.Amount IS NOT NULL
                  AND t.Transfers_Id IS NULL
                  AND t.Is_Draft = FALSE {scope_sql('t.Accounts_Id')}
            ),
            stats AS (
                SELECT
                    Payees_Name, category,
                    AVG(amount_eur)    AS mean_eur,
                    STDDEV(amount_eur) AS std_eur,
                    COUNT(*)           AS sample_size
                FROM splits_eur
                GROUP BY Payees_Name, category
                HAVING COUNT(*) >= 3 AND STDDEV(amount_eur) > 0
            )
            SELECT
                se.transaction_id,
                se.account_id,
                se.date,
                se.Payees_Name AS payees_name,
                se.category,
                se.Accounts_Name AS accounts_name,
                se.amount_eur,
                ROUND(st.mean_eur::numeric, 2)  AS mean_eur,
                ROUND(st.std_eur::numeric, 2)   AS std_eur,
                ROUND(((se.amount_eur - st.mean_eur) / st.std_eur)::numeric, 2) AS z_score
            FROM splits_eur se
            JOIN stats st ON st.Payees_Name = se.Payees_Name
                          AND (st.category = se.category OR (st.category IS NULL AND se.category IS NULL))
            WHERE ABS((se.amount_eur - st.mean_eur) / st.std_eur) >= %(z)s
            ORDER BY ABS((se.amount_eur - st.mean_eur) / st.std_eur) DESC
            LIMIT 30
        """, conn, params={"days": days, "z": z})
    return _df_to_list(df)


@router.get("/weekly-summaries")
def get_weekly_summaries(limit: int = Query(12)):
    """Latest AI-generated weekly financial summaries."""
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT week_start, summary_text
            FROM ai_weekly_summaries
            ORDER BY week_start DESC
            LIMIT %(limit)s
        """, conn, params={"limit": limit})
    return _df_to_list(df)


@router.post("/weekly-summaries/generate")
def generate_weekly_summary(data: dict):
    """Kick off AI summary generation in a background thread; returns immediately."""
    week_start_str = data.get("week_start")
    if not week_start_str:
        raise HTTPException(400, "week_start required")

    job_key = f"weekly:{week_start_str}"
    if _generating.get(job_key):
        return {"status": "generating", "week_start": week_start_str}

    def _run():
        from datetime import date as _date
        from ai.weekly_summary import run as run_weekly
        _generating[job_key] = True
        try:
            run_weekly(week_start=_date.fromisoformat(week_start_str))
        except Exception:
            pass
        finally:
            _generating.pop(job_key, None)

    threading.Thread(target=_run, daemon=True).start()
    return {"status": "generating", "week_start": week_start_str}


@router.get("/monthly-summaries")
def get_monthly_summaries(limit: int = Query(24)):
    """Latest AI-generated monthly financial summaries."""
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT month_start, summary_text
            FROM ai_monthly_summaries
            ORDER BY month_start DESC
            LIMIT %(limit)s
        """, conn, params={"limit": limit})
    return _df_to_list(df)


@router.get("/draft-transactions")
def get_draft_transactions():
    """All pending draft transactions."""
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT t.Transactions_Id AS id,
                   t.Date::text AS date,
                   t.Description AS description,
                   t.Total_Amount AS amount,
                   p.Payees_Name AS payee,
                   a.Accounts_Name AS account,
                   a.Accounts_Id AS account_id
            FROM Transactions t
            JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
            LEFT JOIN Payees p ON t.Payees_Id = p.Payees_Id
            WHERE t.Is_Draft = TRUE {scope_sql('t.Accounts_Id')}
            ORDER BY t.Date DESC, t.Transactions_Id DESC
        """, conn)
    return _df_to_list(df)


@router.get("/uncategorized-transactions")
def get_uncategorized_transactions():
    """Non-transfer cash transactions with no category assigned on any split."""
    with get_db() as conn:
        df = pd.read_sql(f"""
            SELECT t.Transactions_Id AS id,
                   t.Date::text AS date,
                   t.Description AS description,
                   t.Total_Amount AS amount,
                   t.Payees_Id AS payees_id,
                   p.Payees_Name AS payee,
                   a.Accounts_Name AS account,
                   a.Accounts_Id AS account_id
            FROM Transactions t
            JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
            LEFT JOIN Payees p ON t.Payees_Id = p.Payees_Id
            WHERE t.Is_Draft = FALSE
              AND t.Transfers_Id IS NULL
              AND t.Accounts_Id_Target IS NULL
              AND a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin','Real Estate','Vehicle','Asset','Liability') {scope_sql('t.Accounts_Id')}
              AND NOT EXISTS (
                  SELECT 1 FROM Splits s
                  WHERE s.Transactions_Id = t.Transactions_Id AND s.Categories_Id IS NOT NULL
              )
            ORDER BY t.Date DESC, t.Transactions_Id DESC
        """, conn)
    return _df_to_list(df)


@router.post("/confirm-draft/{transaction_id}")
def confirm_draft(transaction_id: int):
    from database.queries import confirm_draft_transaction
    try:
        if not confirm_draft_transaction(transaction_id):
            raise HTTPException(404, "Draft not found")
        return {"message": "Confirmed"}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, str(e))


@router.delete("/delete-draft/{transaction_id}")
def delete_draft(transaction_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Splits WHERE Transactions_Id = %s", (transaction_id,))
        cur.execute("DELETE FROM Transactions WHERE Transactions_Id = %s AND Is_Draft = TRUE", (transaction_id,))
        if cur.rowcount == 0:
            raise HTTPException(404, "Draft not found")
        conn.commit()
        return {"deleted": transaction_id}
    except HTTPException:
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.post("/confirm-all-drafts")
def confirm_all_drafts():
    from database.queries import confirm_all_draft_transactions
    try:
        count = confirm_all_draft_transactions(scope_now())
        return {"confirmed": count}
    except Exception as e:
        raise HTTPException(500, str(e))

@router.post("/monthly-summaries/generate")
def generate_monthly_summary(data: dict):
    """Kick off AI summary generation in a background thread; returns immediately."""
    month_start = data.get("month_start")  # expects 'YYYY-MM-01'
    if not month_start:
        raise HTTPException(400, "month_start required")

    job_key = f"monthly:{month_start}"
    if _generating.get(job_key):
        return {"status": "generating", "month_start": month_start}

    def _run():
        from ai.monthly_summary import run as run_monthly
        _generating[job_key] = True
        try:
            run_monthly(target_month=month_start)
        except Exception:
            pass
        finally:
            _generating.pop(job_key, None)

    threading.Thread(target=_run, daemon=True).start()
    return {"status": "generating", "month_start": month_start}


@router.get("/insights")
def get_insights():
    """Actionable spending insights."""
    insights = []
    with get_db() as conn:
        try:
            df = pd.read_sql(f"""
                WITH RECURSIVE cat_path AS (
                    SELECT Categories_Id, Categories_Name::TEXT AS full_path, Categories_Id_Parent
                    FROM Categories WHERE Categories_Id_Parent IS NULL
                    UNION ALL
                    SELECT c.Categories_Id, cp.full_path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
                    FROM Categories c JOIN cat_path cp ON c.Categories_Id_Parent = cp.Categories_Id
                ),
                last_month AS (
                    SELECT cp.full_path AS category, ABS(SUM(s.Amount)) AS spent
                    FROM Transactions t
                    JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                    JOIN cat_path cp ON cp.Categories_Id = s.Categories_Id
                    WHERE t.Date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '1 month')
                      AND t.Date <  DATE_TRUNC('month', CURRENT_DATE)
                      AND t.Transfers_Id IS NULL AND t.Is_Draft = FALSE AND s.Amount < 0 {scope_sql('t.Accounts_Id')}
                    GROUP BY 1
                ),
                prev_month AS (
                    SELECT cp.full_path AS category, ABS(SUM(s.Amount)) AS spent
                    FROM Transactions t
                    JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                    JOIN cat_path cp ON cp.Categories_Id = s.Categories_Id
                    WHERE t.Date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '2 months')
                      AND t.Date <  DATE_TRUNC('month', CURRENT_DATE - INTERVAL '1 month')
                      AND t.Transfers_Id IS NULL AND t.Is_Draft = FALSE AND s.Amount < 0 {scope_sql('t.Accounts_Id')}
                    GROUP BY 1
                )
                SELECT l.category,
                       ROUND(l.spent::numeric,2) AS this_month,
                       ROUND(COALESCE(p.spent,0)::numeric,2) AS last_month,
                       ROUND((l.spent - COALESCE(p.spent,0))::numeric,2) AS increase,
                       CASE WHEN COALESCE(p.spent,0) > 0
                            THEN ROUND(((l.spent - p.spent) / p.spent * 100)::numeric,1)
                            ELSE NULL END AS pct_change
                FROM last_month l LEFT JOIN prev_month p ON p.category = l.category
                WHERE l.spent > 30 AND l.spent > COALESCE(p.spent,0) * 1.20
                ORDER BY increase DESC LIMIT 3
            """, conn)
            for _, row in df.iterrows():
                pct = row["pct_change"]
                inc = float(row["increase"])
                cat = row["category"]
                is_nan = isinstance(pct, float) and math.isnan(pct)
                change_desc = f"{pct:+.0f}% more than prior month (up EUR {inc:,.0f})" if pct is not None and not is_nan else f"up EUR {inc:,.0f} vs prior month"
                insights.append({"type": "warning" if (pct or 0) < 50 else "danger", "icon": "overspend",
                    "title": f"Overspending: {cat}",
                    "message": f"Last month you spent EUR {float(row['this_month']):,.0f} on {cat} - {change_desc}."})
        except Exception:
            pass
        try:
            df = pd.read_sql(f"""
                SELECT a.Accounts_Id AS account_id, a.Accounts_Name AS name, a.Accounts_Type AS account_type,
                       ROUND(a.Accounts_Balance::numeric,2) AS balance,
                       c.Currencies_ShortName AS currency
                FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
                WHERE a.Is_Active = TRUE AND a.Accounts_Type IN ('Checking','Savings','Cash')
                  AND NOT a.Exclude_Balance_Alerts
                  AND a.Accounts_Balance < 0 {scope_sql('a.Accounts_Id')} ORDER BY a.Accounts_Balance ASC
            """, conn)
            for _, row in df.iterrows():
                insights.append({"type": "danger", "icon": "negative_balance",
                    "title": f"Negative balance: {row['name']}",
                    "message": f"{row['name']} is overdrawn: {row['currency']} {float(row['balance']):,.2f}.",
                    "account_id": int(row["account_id"]), "account_type": row["account_type"], "account_name": row["name"]})
        except Exception:
            pass
        try:
            df = pd.read_sql(f"""
                SELECT a.Accounts_Id AS account_id, a.Accounts_Name AS name, a.Accounts_Type AS account_type,
                       ROUND(ABS(a.Credit_Limit)::numeric,2) AS credit_limit,
                       ROUND((ABS(a.Credit_Limit) + a.Accounts_Balance)::numeric,2) AS remaining,
                       ROUND(((ABS(a.Credit_Limit) + a.Accounts_Balance) / NULLIF(ABS(a.Credit_Limit),0) * 100)::numeric,1) AS pct_remaining,
                       c.Currencies_ShortName AS currency
                FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
                WHERE a.Is_Active = TRUE AND a.Accounts_Type = 'Credit Card'
                  AND NOT a.Exclude_Balance_Alerts
                  AND a.Credit_Limit IS NOT NULL AND a.Credit_Limit <> 0 {scope_sql('a.Accounts_Id')}
                  AND ((ABS(a.Credit_Limit) + a.Accounts_Balance) / NULLIF(ABS(a.Credit_Limit),0) < 0.10
                       OR (ABS(a.Credit_Limit) + a.Accounts_Balance) < 500)
                ORDER BY remaining ASC
            """, conn)
            for _, row in df.iterrows():
                pct_rem = float(row["pct_remaining"]) if row["pct_remaining"] is not None else 0
                insights.append({"type": "danger" if pct_rem < 5 else "warning", "icon": "credit_limit",
                    "title": f"Credit limit nearly reached: {row['name']}",
                    "message": f"{row['name']} has only {row['currency']} {float(row['remaining']):,.0f} ({pct_rem:.1f}%) of its {row['currency']} {float(row['credit_limit']):,.0f} limit remaining.",
                    "account_id": int(row["account_id"]), "account_type": row["account_type"], "account_name": row["name"]})
        except Exception:
            pass
        try:
            df = pd.read_sql(f"""
                WITH stats AS (
                    SELECT COALESCE(p.Payees_Name,'Unknown') AS payee,
                           AVG(ABS(t.Total_Amount)) AS mean_amt,
                           STDDEV(ABS(t.Total_Amount)) AS std_amt,
                           COUNT(*) AS sample_count
                    FROM Transactions t LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                    WHERE t.Date >= CURRENT_DATE - INTERVAL '90 days'
                      AND t.Transfers_Id IS NULL AND t.Total_Amount <> 0 {scope_sql('t.Accounts_Id')}
                    GROUP BY 1 HAVING COUNT(*) >= 3
                )
                SELECT t.Transactions_Id AS transaction_id, t.Accounts_Id AS account_id,
                       t.Date AS date, COALESCE(p.Payees_Name, t.Description, '?') AS payee,
                       t.Description AS description, t.Installment_Group_Id AS installment_group_id,
                       ROUND(t.Total_Amount::numeric,2) AS amount,
                       ROUND(s.mean_amt::numeric,2) AS typical,
                       s.sample_count,
                       -- the same amount charged by the payee before in the window: a repeat, not an outlier
                       (SELECT COUNT(*) FROM Transactions o
                         WHERE o.Payees_Id IS NOT DISTINCT FROM t.Payees_Id AND o.Transactions_Id <> t.Transactions_Id
                           AND o.Date >= CURRENT_DATE - INTERVAL '90 days' AND o.Transfers_Id IS NULL
                           AND ABS(ABS(o.Total_Amount) - ABS(t.Total_Amount)) < 0.01) AS repeats
                FROM Transactions t
                LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                JOIN stats s ON s.payee = COALESCE(p.Payees_Name,'Unknown')
                WHERE t.Date >= CURRENT_DATE - INTERVAL '14 days' AND t.Is_Draft = FALSE {scope_sql('t.Accounts_Id')}
                  AND t.Transfers_Id IS NULL
                  AND ABS(ABS(t.Total_Amount) - s.mean_amt) / NULLIF(s.std_amt,0) >= 2.5
                  AND ABS(ABS(t.Total_Amount) - s.mean_amt) >= 0.25 * s.mean_amt
                ORDER BY ABS(t.Total_Amount) DESC LIMIT 20
            """, conn)
            from api.routers.recurring import _instalment
            shown = 0
            for _, row in df.iterrows():
                desc = str(row.get("description") or "").strip()
                # An instalment (card instalments, or a description ending in a counter such as "13/24") and an amount
                # the payee has charged before are expected, however far from the payee's average they are.
                if pd.notna(row.get("installment_group_id")) or _instalment(desc) or int(row["repeats"] or 0) > 0:
                    continue
                desc_part = f" - {desc}" if desc and desc not in ("?", str(row["payee"])) else ""
                amt, typ = abs(float(row["amount"])), float(row["typical"])
                rel = (amt - typ) / typ * 100 if typ else 0
                how = f"{rel:.0f}% above" if rel >= 0 else f"{-rel:.0f}% below"
                if rel >= 100:
                    how = f"{amt / typ:.1f} times"
                insights.append({"type": "info", "icon": "unusual_tx",
                    "title": f"Unusual transaction: {row['payee']}",
                    "message": f"EUR {amt:,.2f} on {str(row['date'])[:10]} with {row['payee']}{desc_part} - {how} the usual EUR {typ:,.2f} (average of {row['sample_count']} transactions in 90 days).",
                    "transaction_id": int(row["transaction_id"]), "tx_account_id": int(row["account_id"])})
                shown += 1
                if shown >= 3:
                    break
        except Exception:
            pass
        try:
            df = pd.read_sql(f"""
                SELECT DATE_TRUNC('month', t.Date)::date AS month,
                       SUM(CASE WHEN s.Amount > 0 THEN s.Amount ELSE 0 END) AS income,
                       ABS(SUM(CASE WHEN s.Amount < 0 THEN s.Amount ELSE 0 END)) AS expenses
                FROM Transactions t
                JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                WHERE t.Transfers_Id IS NULL AND t.Is_Draft = FALSE
                  AND t.Date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '3 months')
                  AND t.Date <  DATE_TRUNC('month', CURRENT_DATE) {scope_sql('t.Accounts_Id')}
                GROUP BY 1 ORDER BY 1
            """, conn)
            if len(df) >= 2 and float(df["income"].sum()) > 0:
                df["savings_rate"] = ((df["income"] - df["expenses"]) / df["income"] * 100).round(1)
                latest = float(df.iloc[-1]["savings_rate"])
                prev_sr = float(df.iloc[-2]["savings_rate"])
                delta = latest - prev_sr
                income = float(df.iloc[-1]["income"])
                expenses = float(df.iloc[-1]["expenses"])
                m = df.iloc[-1]["month"]
                month_lbl = m.strftime("%B") if hasattr(m, "strftime") else str(m)[:7]
                if latest >= 25 and delta >= 5:
                    insights.append({"type": "success", "icon": "savings_up", "title": "Savings rate improving",
                        "message": f"Your savings rate in {month_lbl} was {latest:.1f}% - up {delta:+.1f} pp vs. the prior month."})
                elif latest < 0:
                    insights.append({"type": "warning", "icon": "savings_deficit",
                        "title": f"Expenses exceed income - {month_lbl}",
                        "message": f"In {month_lbl} expenses (EUR {expenses:,.0f}) exceeded income (EUR {income:,.0f}) by EUR {expenses-income:,.0f}. Check for unlinked transfers."})
                elif latest < 10:
                    insights.append({"type": "warning", "icon": "savings_low",
                        "title": f"Low savings rate - {month_lbl}",
                        "message": f"Savings rate in {month_lbl} was only {latest:.1f}% (EUR {income:,.0f} income, EUR {expenses:,.0f} expenses)."})
        except Exception:
            pass
    # Accounts projected to run short (Reports -> Cash Flow's account alerts), next 30 days.
    try:
        insights.extend(_projected_cash_insights())
    except Exception:
        pass
    # Market Watch: the banner going red / leaving red, and a France–Germany spread in Warning
    try:
        from api.routers.market_watch import get_market_watch_insights
        insights.extend(get_market_watch_insights())
        from api.routers.local_watch import get_local_watch_insights
        insights.extend(get_local_watch_insights())
    except Exception:
        pass
    # ECB / Fed policy-rate changes, €STR/SOFR moves and XEON tracking — see database/rates.py.
    try:
        from database.rates import get_rate_alerts
        insights.extend(get_rate_alerts())
    except Exception:
        pass
    return insights


_PROJECTED_CACHE: dict = {}
PROJECTED_ALERT_DAYS = 30


def _projected_cash_insights() -> list:
    """One insight per account the Cash Flow Forecast projects to fall below its line within
    PROJECTED_ALERT_DAYS (zero for cash accounts, the credit limit for a card). The forecast is the
    same one Reports shows, so the two always agree; the result is kept for two minutes because the
    Dashboard is opened often and the projection is not free. An account that is already below its
    line is skipped — the Negative balance / Credit limit insights above cover it."""
    import time as _time
    key = tuple(scope_now() or ()) if scope_now() is not None else None      # the forecast differs by whose accounts it covers
    hit = _PROJECTED_CACHE.get(key)
    if hit and _time.time() - hit[0] < 120:
        alerts = hit[1]
    else:
        from api.routers.reports import get_cash_flow_forecast_full
        fc = get_cash_flow_forecast_full(days=PROJECTED_ALERT_DAYS, months_back=3, account_ids=None,
                                         min_balance=0.0, with_alerts=True)
        alerts = (fc.get("account_alerts") or {}).get("alerts", [])
        _PROJECTED_CACHE[key] = (_time.time(), alerts)
    out = []
    for a in alerts:
        if a["already_below"]:
            continue
        from datetime import date as _d
        when = _d.fromisoformat(a["breach_date"]).strftime("%d %b")
        msg = (f"{a['name']} is projected to fall below its {'credit limit' if a['type'] == 'Credit Card' else 'zero balance'} "
               f"on {when} (in {a['days_until']} day{'' if a['days_until'] == 1 else 's'}), reaching EUR {a['min_balance_eur']:,.0f} "
               f"on {_d.fromisoformat(a['min_date']).strftime('%d %b')}")
        msg += (f"; back above on {_d.fromisoformat(a['recovery_date']).strftime('%d %b')}." if a["recovery_date"]
                else "; it does not recover within the period.")
        if a["suggested_transfers"]:
            t = a["suggested_transfers"][0]
            msg += f" Suggested: move EUR {t['amount_eur']:,.0f} from {t['from_name']} by {_d.fromisoformat(t['by_date']).strftime('%d %b')}."
        out.append({"type": "danger" if a["severity"] == "critical" else "warning", "icon": "projected_shortfall",
                    "title": f"Cash shortfall ahead: {a['name']}", "message": msg,
                    "account_id": a["account_id"], "account_type": a["type"], "account_name": a["name"]})
    return out
