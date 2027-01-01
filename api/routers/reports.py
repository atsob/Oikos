"""Reports API endpoints: income/expense, P&L, savings rate."""
from fastapi import APIRouter, HTTPException, Query
from typing import Optional
import logging
import math
import datetime as _dt
import pandas as pd
from dateutil.relativedelta import relativedelta
from database.price_splits import PRICE_SPLITS, SPLITS_CTE, price_on, prices_at
from database.connection import get_db, get_connection
from api.access import narrow_ids, scope_now, scope_sql, held_securities, owner_now   # a restricted user's reports cover their own accounts only (api/access.py)

router = APIRouter()


def _df_to_list(df: pd.DataFrame) -> list:
    df = df.copy()
    for col in df.select_dtypes(include=["datetime", "datetimetz"]).columns:
        df[col] = df[col].astype(str)
    records = df.where(pd.notnull(df), other=None).to_dict(orient="records")
    return [{k: None if isinstance(v, float) and math.isnan(v) else v for k, v in r.items()} for r in records]


def _fnum(v, default: float = 0.0) -> float:
    """float(v) but NaN/None-safe (unlike `float(v or default)`, which is wrong for NaN since NaN is truthy)."""
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return default
    return float(v)


def day_fx_sql(date_col: str, currency_col: str = "a.Currencies_Id") -> str:
    """SQL for the EUR rate of a currency on a day: the last rate up to that day, else the first one after it
    (a currency whose rates start later, such as one the euro replaced), else 1."""
    return f"""(CASE WHEN {currency_col} = (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR') THEN 1 ELSE COALESCE(
            (SELECT f.FX_Rate FROM Historical_FX f WHERE f.Currencies_Id_1 = {currency_col} AND f.Date <= {date_col} ORDER BY f.Date DESC LIMIT 1),
            (SELECT f.FX_Rate FROM Historical_FX f WHERE f.Currencies_Id_1 = {currency_col} AND f.Date > {date_col} ORDER BY f.Date LIMIT 1), 1) END)"""


# ── Manual account interest rate schedules (shared by Cash Flow Forecast and the
# Savings tab's own Forecast view) ──────────────────────────────────────────────

def _load_manual_rate_schedules(conn, account_types: list) -> pd.DataFrame:
    """Schedule+tier rows (one row per tier) for every account of the given type(s)
    that has at least one manually-defined interest rate schedule (Static Data ->
    Accounts -> %), joined with that account's current balance/currency/FX rate."""
    types_sql = ", ".join(f"'{t}'" for t in account_types)
    return pd.read_sql(f"""
        WITH NonEURAccounts AS (
            SELECT DISTINCT a.Accounts_Id, a.Currencies_Id
            FROM Accounts a
            WHERE a.Currencies_Id NOT IN (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
        ),
        Last_FXRates AS (
            SELECT nea.Accounts_Id, hfx.FX_Rate
            FROM Historical_FX hfx
            JOIN NonEURAccounts nea ON nea.Currencies_Id = hfx.Currencies_Id_1
            WHERE hfx.Currencies_Id_2 = (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
              AND hfx.Date = (
                    SELECT MAX(h2.Date) FROM Historical_FX h2
                    WHERE h2.Currencies_Id_1 = hfx.Currencies_Id_1 AND h2.Currencies_Id_2 = hfx.Currencies_Id_2
                      AND h2.Date <= CURRENT_DATE
                )
        )
        SELECT
            s.Account_Interest_Rate_Schedules_Id AS schedule_id, s.Accounts_Id AS accounts_id,
            s.Effective_From AS effective_from, s.Compounding_Frequency AS compounding_frequency,
            s.Tiering_Method AS tiering_method,
            t.Tier_Min_Balance AS tier_min, t.Tier_Max_Balance AS tier_max,
            t.Effective_Annual_Yield_Pct AS eay_pct,
            a.Accounts_Name AS accounts_name, a.Accounts_Balance AS current_balance,
            c.Currencies_ShortName AS currency, COALESCE(fx.FX_Rate, 1) AS fx_rate
        FROM Account_Interest_Rate_Schedules s
        JOIN Account_Interest_Rate_Tiers t ON t.Account_Interest_Rate_Schedules_Id = s.Account_Interest_Rate_Schedules_Id
        JOIN Accounts a ON a.Accounts_Id = s.Accounts_Id
        JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
        LEFT JOIN Last_FXRates fx ON fx.Accounts_Id = a.Accounts_Id
        WHERE a.Accounts_Type IN ({types_sql})
        ORDER BY s.Accounts_Id, s.Effective_From, t.Tier_Min_Balance
    """, conn)


def _group_rate_schedules(df_rate_schedules: pd.DataFrame) -> dict:
    """{accounts_id: {'schedules': [...], 'balance', 'currency', 'fx', 'name'}} — each
    schedule dict is {'effective_from', 'frequency', 'method', 'tiers': [(min, max, eay), ...]}."""
    out: dict = {}
    if df_rate_schedules.empty:
        return out
    df = df_rate_schedules.copy()
    df['effective_from'] = pd.to_datetime(df['effective_from']).dt.date
    for accounts_id, grp in df.groupby('accounts_id'):
        first = grp.iloc[0]
        schedules = []
        for (eff_from, freq, method), sgrp in grp.groupby(['effective_from', 'compounding_frequency', 'tiering_method']):
            tiers = sorted(
                ((_fnum(r['tier_min']), (None if pd.isna(r['tier_max']) else _fnum(r['tier_max'])), _fnum(r['eay_pct']))
                 for _, r in sgrp.iterrows()),
                key=lambda x: x[0]
            )
            schedules.append({'effective_from': eff_from, 'frequency': str(freq), 'method': str(method), 'tiers': tiers})
        schedules.sort(key=lambda s: s['effective_from'])
        out[int(accounts_id)] = {
            'schedules': schedules,
            'balance': _fnum(first.get('current_balance')),
            'currency': str(first['currency']),
            'fx': _fnum(first.get('fx_rate'), default=1.0),
            'name': str(first['accounts_name']),
        }
    return out


def _schedule_for_date(schedules: list, d):
    """The schedule with the latest Effective_From <= d, or None if none is effective yet."""
    active = None
    for sch in schedules:
        if sch['effective_from'] <= d:
            active = sch
        else:
            break
    return active


_RATE_FREQ_MONTHS = {'Monthly': 1, 'Quarterly': 3, 'Semi-Annual': 6, 'Annual': 12}


def _tiered_interest(schedule: dict, balance: float, period_days: int) -> float:
    """Interest earned over period_days, applying the schedule's tiering method.
    'Marginal' (tax-bracket style): each tier's own portion of the balance earns that
    tier's own rate. 'Whole Balance': the entire balance earns whichever single tier
    it currently falls into — banks use both depending on the product."""
    if balance <= 0 or period_days <= 0:
        return 0.0
    if schedule['method'] == 'Marginal':
        total = 0.0
        for tmin, tmax, eay in schedule['tiers']:
            if balance <= tmin:
                continue
            portion = (min(balance, tmax) - tmin) if tmax is not None else (balance - tmin)
            if portion > 0 and eay > 0:
                total += portion * ((1 + eay / 100) ** (period_days / 365) - 1)
        return total
    eay = None
    for tmin, _tmax, e in schedule['tiers']:
        if balance >= tmin:
            eay = e
    if not eay or eay <= 0:
        return 0.0
    return balance * ((1 + eay / 100) ** (period_days / 365) - 1)


def _interest_per_day(schedule: dict, balance: float) -> float:
    """One day's interest, a 365th of a year, as banks count it: nothing is earned on interest that has not been paid yet. The yearly rate is worked back from the
    effective yield, not taken from the nominal rate: the yield may be entered after the tax the bank withholds, and that is what arrives."""
    if balance <= 0:
        return 0.0
    n = 12 / _RATE_FREQ_MONTHS.get(schedule['frequency'], 1)

    def rate(eay): return n * ((1 + eay / 100) ** (1 / n) - 1) if eay > 0 else 0.0
    if schedule['method'] == 'Marginal':
        year = sum(max(0.0, (balance if tmax is None else min(balance, tmax)) - tmin) * rate(eay) for tmin, tmax, eay in schedule['tiers'])
    else:
        year = balance * rate(next((eay for tmin, _tmax, eay in reversed(schedule['tiers']) if balance >= tmin), 0.0))
    return year / 365


def _accrued(schedules: list, balance: float, deltas: list, start, end) -> tuple:
    """Interest from `start` up to, not including, `end`, and the balance then without it. Each stretch between two deposits, withdrawals or changes of
    rate earns its own rate on its own balance; before the first rate nothing is earned."""
    total, bal, cur = 0.0, balance, start
    moves = sorted([(d, amount) for d, amount in deltas if start < d < end] + [(s['effective_from'], 0.0) for s in schedules if start < s['effective_from'] < end], key=lambda x: x[0])
    for d, amount in moves + [(end, 0.0)]:
        active = _schedule_for_date(schedules, cur)
        if active:
            total += _interest_per_day(active, bal) * (d - cur).days
        bal, cur = bal + amount, d
    return total, bal


def _whole_months(days: int) -> int:
    """How many months an interest period of so many days is (181 or 184: 6), or 0 when it is not a number of whole months."""
    months = round(days / 30.4375)
    return months if months >= 1 and abs(days - months * 30.4375) <= 4 else 0


def _next_interest_date(d, days: int):
    """The payment after the one on `d`, for an account whose last period had so many days. Banks pay on calendar dates, so whole months are stepped as months,
    from month end to month end: 30 June, 31 December. Counted in days, 181 after 30 June is 28 December, and the payment on the 31st would be missed."""
    months = _whole_months(days)
    if not months:
        return d + _dt.timedelta(days=days)
    month_end = (d + _dt.timedelta(days=1)).day == 1
    return d + relativedelta(months=months, day=31) if month_end else d + relativedelta(months=months)


def _interest_every(days: int) -> str:
    months = _whole_months(days)
    return {0: f'Every {days} days', 1: 'Monthly', 3: 'Quarterly', 6: 'Semi-Annual', 12: 'Annual'}.get(months, f'Every {months} months')


def _project_schedule_payments(schedules: list, balance: float, currency: str, fx: float,
                                accounts_name: str, accounts_id: int, today, cutoff,
                                real_last_date=None, real_cadence_days: Optional[int] = None,
                                balance_deltas: Optional[list] = None) -> list:
    """Walk a manual rate schedule forward from `today` to `cutoff`, returning one row
    per projected interest payment. Anchored to the account's own real, historically-
    observed posting cadence (real_last_date/real_cadence_days) when known — e.g. an
    annually-compounding account's real anniversary date — rather than a schedule's
    Effective_From, since that's just when a rate became valid, not necessarily when
    the account actually capitalizes. Falls back to an Effective_From-anchored cycle
    (fixed to a real calendar pattern, not floating from whenever this runs) only for
    accounts with no real interest-posting history at all."""
    if balance <= 0 or not schedules:
        return []

    if real_last_date is not None and real_cadence_days and real_cadence_days > 0:
        def step(d): return _next_interest_date(d, real_cadence_days)
        anchor = real_last_date
        freq_label = _interest_every(real_cadence_days)
    else:
        freq_months = _RATE_FREQ_MONTHS.get(schedules[0]['frequency'], 1)
        def step(d): return d + relativedelta(months=freq_months)
        anchor = schedules[0]['effective_from']
        freq_label = schedules[0]['frequency']

    cycle_dt = anchor
    while step(cycle_dt) <= today:
        cycle_dt = step(cycle_dt)
    period_start, next_dt = cycle_dt, step(cycle_dt)

    deltas = balance_deltas or []
    rows: list = []
    running_balance = _balance_as_of(balance, deltas, period_start, today)
    while next_dt <= cutoff:
        payment, running_balance = _accrued(schedules, running_balance, deltas, period_start, next_dt)
        running_balance += payment
        if payment > 0:
            rows.append({
                'date': next_dt.isoformat(),
                'payees_name': accounts_name,
                'accounts_id': int(accounts_id),
                'amount': round(payment, 2),
                'amount_eur': round(payment * fx, 2),
                'currency': currency,
                'frequency': freq_label,
            })
        period_start = next_dt
        next_dt = step(next_dt)
    return rows


_ACCT_FLOW_PERIOD_STEP = {
    'Daily': relativedelta(days=1), 'Weekly': relativedelta(weeks=1),
    'Bi-Weekly': relativedelta(weeks=2), 'Monthly': relativedelta(months=1),
    'Bi-Monthly': relativedelta(months=2), 'Quarterly': relativedelta(months=3),
    'Semi-Annual': relativedelta(months=6), 'Annual': relativedelta(years=1),
}


def _account_period_balance_deltas(conn, account_ids, today, cutoff) -> dict:
    """Every known principal-affecting balance change for the given accounts, dated
    up to `cutoff` — both already-posted transactions (deposits, withdrawals,
    transfers in either direction — a lump sum that landed last week is exactly as
    real as one dated tomorrow) and, for what hasn't posted yet, explicitly
    scheduled future transactions plus active Recurring Templates (transfers
    included, both legs) projected forward. Interest-category splits are excluded
    since those are the payments being projected, not deposits into the balance
    that earns them.

    This is what lets an interest projection compound against the account's real
    balance path through an already-open accrual period instead of assuming
    today's snapshot balance held for the whole period — e.g. an account whose
    interest posts annually but which only reached its current balance via a large
    deposit a few days ago would otherwise have a full year of interest projected
    on that balance, when for most of the accrual period the true balance (and
    therefore true accrued interest) was much lower.
    Returns {accounts_id: [(date, amount_in_account_currency), ...]} sorted by date."""
    ids = sorted(int(a) for a in account_ids)
    deltas: dict = {aid: [] for aid in ids}
    if not ids:
        return deltas

    df_posted = pd.read_sql("""
        SELECT t.Accounts_Id AS accounts_id, t.Date AS date,
               CASE WHEN t.Transfers_Id IS NOT NULL THEN t.Total_Amount ELSE s.Amount END AS amount,
               CASE WHEN t.Transfers_Id IS NOT NULL THEN 'Principal'
                    WHEN cat.Categories_Type = 'Interest' THEN 'Interest'
                    ELSE 'Principal' END AS kind
        FROM Transactions t
        LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
        WHERE t.Accounts_Id = ANY(%(ids)s) AND t.Date <= %(cutoff)s
    """, conn, params={"ids": ids, "cutoff": cutoff})
    for _, r in df_posted.iterrows():
        if r['kind'] != 'Principal' or pd.isna(r['amount']):
            continue
        d = pd.Timestamp(r['date']).date()
        deltas[int(r['accounts_id'])].append((d, _fnum(r['amount'])))

    df_tmpl = pd.read_sql("""
        SELECT Accounts_Id AS accounts_id, Accounts_Id_Target AS accounts_id_target,
               Total_Amount AS total_amount, Periodicity AS periodicity,
               COALESCE(Next_Due_Date, CURRENT_DATE) AS next_due_date,
               Total_Occurrences AS total_occurrences, Installment_Frequency AS installment_frequency
        FROM Recurring_Templates
        WHERE Active = TRUE AND NOT Is_Interest
          AND (End_Date IS NULL OR End_Date >= CURRENT_DATE)
          AND (Accounts_Id = ANY(%(ids)s) OR Accounts_Id_Target = ANY(%(ids)s))
    """, conn, params={"ids": ids})

    today_ts = pd.Timestamp(today)
    cutoff_ts = pd.Timestamp(cutoff)
    for _, row in df_tmpl.iterrows():
        step = _ACCT_FLOW_PERIOD_STEP.get(str(row['periodicity']), relativedelta(months=1))
        total_occ = row.get('total_occurrences')
        total_occ = int(total_occ) if pd.notna(total_occ) else None
        inst_step = _ACCT_FLOW_PERIOD_STEP.get(str(row.get('installment_frequency')), relativedelta(months=1))
        src = int(row['accounts_id'])
        tgt = int(row['accounts_id_target']) if pd.notna(row.get('accounts_id_target')) else None
        amount = _fnum(row['total_amount'])
        occ = pd.Timestamp(row['next_due_date'])
        while occ <= today_ts:
            occ += step
        while occ <= cutoff_ts:
            for seq in range(total_occ or 1):
                inst_date = occ if seq == 0 else occ + inst_step * seq
                if inst_date > cutoff_ts:
                    break
                d = inst_date.date()
                if tgt is not None:
                    if src in deltas:
                        deltas[src].append((d, -abs(amount)))
                    if tgt in deltas:
                        deltas[tgt].append((d, abs(amount)))
                elif src in deltas:
                    deltas[src].append((d, amount))
            occ += step

    for aid in deltas:
        deltas[aid].sort(key=lambda x: x[0])
    return deltas


def _compound_with_deltas(balance: float, deltas: list, period_start, period_end, rate_fn) -> tuple:
    """Compounds `balance` from period_start to period_end via `rate_fn(balance, days)`,
    folding in any known dated balance changes (deposits/withdrawals/transfers already
    projected for this account) at the point they actually occur, instead of assuming the
    balance stays frozen for the whole period — the fix for a long (e.g. annual) cadence
    otherwise projecting interest on today's balance for all 365 days even when scheduled
    or recurring cash flow is known to change it before the payment date.
    Returns (interest_earned, ending_balance)."""
    bal = balance
    total = 0.0
    cur = period_start
    for d_date, amount in deltas:
        if d_date <= cur or d_date >= period_end:
            continue
        days = (d_date - cur).days
        if days > 0:
            gain = rate_fn(bal, days)
            total += gain
            bal += gain
        bal += amount
        cur = d_date
    days = (period_end - cur).days
    if days > 0:
        gain = rate_fn(bal, days)
        total += gain
        bal += gain
    return total, bal


def _balance_as_of(current_balance: float, deltas: list, as_of, today) -> float:
    """Back out `current_balance` (the true balance as observed `today`) to what it
    was as of an earlier `as_of` date, by reversing every known delta dated after
    `as_of` up to and including `today` — the starting point an interest
    projection's already-open first accrual period needs, since `current_balance`
    is a snapshot from partway (or all the way) through that period, not from its
    start."""
    if as_of >= today:
        return current_balance
    reversal = sum(amount for d, amount in deltas if as_of < d <= today)
    return current_balance - reversal


@router.get("/income-expense")
def get_income_expense(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    account_ids: Optional[str] = Query(None),
):
    """Monthly income vs expense totals, in EUR at each day's rate. account_ids (comma-separated, an Account Preset) limits it to those accounts."""
    acct = _acct_clause(_parse_account_ids(account_ids if isinstance(account_ids, str) else None, scoped=False), "t.Accounts_Id")   # called from Python, the default is a Query
    query = """
    WITH RECURSIVE CategoryHierarchy AS (
        SELECT Categories_Id, Categories_Name::TEXT AS Full_Path,
               Categories_Type::TEXT AS Categories_Type, Categories_Id_Parent, 0 AS Level
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name,
               c.Categories_Type::TEXT, c.Categories_Id_Parent, ch.Level + 1
        FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
    ),
    tx_with_cat AS (
        SELECT
            date_trunc('month', t.Date)::date AS month,
            COALESCE(s.Amount, t.Total_Amount) * {fx} AS amount,
            COALESCE(cat.Categories_Type, 'Uncategorized') AS cat_type,
            SPLIT_PART(COALESCE(cat.Full_Path, 'Uncategorized'), ' : ', 1) AS top_category,
            COALESCE(cat.Full_Path, 'Uncategorized') AS full_category
        FROM Transactions t
        LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
        JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start_date)s AND %(end_date)s
          AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
          AND t.accounts_id_target IS NULL{acct}
    )
    SELECT month,
           SUM(CASE WHEN cat_type = 'Income' THEN amount ELSE 0 END) AS income,
           SUM(CASE WHEN cat_type = 'Interest' THEN amount ELSE 0 END) AS interest,
           SUM(CASE WHEN cat_type = 'Expense' THEN -amount ELSE 0 END) AS expense,   -- a refund (+) lowers it
           SUM(CASE WHEN cat_type = 'Tax' THEN -amount ELSE 0 END) AS tax
    FROM tx_with_cat
    GROUP BY month
    ORDER BY month ASC
    """.replace("{acct}", acct).replace("{fx}", day_fx_sql("t.Date"))
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": start_date, "end_date": end_date})
    return _df_to_list(df)


@router.get("/top-categories")
def get_top_categories(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    cat_type: str = Query(pattern="^(Tax|Expense|Income|Interest)$"),
    top_n: int = Query(10),
    account_ids: Optional[str] = Query(None),
):
    """Top N income or expense categories for the period, in EUR at each day's rate. account_ids (comma-separated, an Account Preset) limits it to those accounts."""
    acct = _acct_clause(_parse_account_ids(account_ids if isinstance(account_ids, str) else None, scoped=False), "t.Accounts_Id")   # called from Python, the default is a Query
    query = """
    WITH RECURSIVE CategoryHierarchy AS (
        SELECT Categories_Id, Categories_Name::TEXT AS Full_Path,
               Categories_Type::TEXT AS Categories_Type, Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name,
               c.Categories_Type::TEXT, c.Categories_Id_Parent
        FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
    )
    SELECT
        SPLIT_PART(COALESCE(cat.Full_Path,'Uncategorized'),' : ',1) AS category,
        SUM(CASE WHEN cat.Categories_Type IN ('Expense','Tax') THEN -COALESCE(s.Amount, t.Total_Amount)
                 WHEN cat.Categories_Type IN ('Income','Interest') THEN COALESCE(s.Amount, t.Total_Amount)
                 ELSE ABS(COALESCE(s.Amount, t.Total_Amount)) END * {fx}) AS total
    FROM Transactions t
    LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
    LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
    JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start_date)s AND %(end_date)s
      AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
      AND t.accounts_id_target IS NULL
      AND COALESCE(cat.Categories_Type,'Uncategorized') = %(cat_type)s{acct}
    GROUP BY 1
    ORDER BY total DESC
    LIMIT %(top_n)s
    """.replace("{acct}", acct).replace("{fx}", day_fx_sql("t.Date"))
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={
            "start_date": start_date,
            "end_date": end_date,
            "cat_type": cat_type,
            "top_n": top_n,
        })
    return _df_to_list(df)


_INVESTMENT_CHARGE_LABELS = {
    "CUSTODYFEE": "Custody Fee",
    "VAT": "VAT on Fees",
    "CFDFINANCE": "CFD Financing",
    "FINANCINGCOST": "Financing Cost",
    "SERVICEFEE": "Service Fee",
    "COMMISSION": "Commission",
    "SWAP": "Swap Fee",
    "BAL": "Balance Charge",
}


def _investment_cost_category(description: Optional[str]) -> str:
    """Best-effort human label for an Investments-table cost row's Description.

    Broker sync tools log per-charge rows as pipe-delimited machine tags —
    e.g. "SAXO|CHARGE|CUSTODYFEE||2026-08-03|0_1200" or "FXP|MT5|SWAP|21152641" —
    with no Categories_Id at all (unlike cash-side fees, which go through
    Splits/Categories). Parse the charge-type token out of that tag instead of
    lumping everything into one bucket; older, manually-entered rows have no
    such tag and fall back to their raw free-text description as-is.
    """
    if description is None or (isinstance(description, float) and math.isnan(description)):
        return "Miscellaneous Expense"
    d = str(description).strip()
    if not d:
        return "Miscellaneous Expense"
    parts = d.split("|")
    if len(parts) >= 2:
        # A known charge-type token can sit in different positions depending on
        # the broker's own tag format — "SOURCE|CHARGE|TYPE|..." (Saxo),
        # "SOURCE|TYPE|TICKER" (Capital.com), "SOURCE|PLATFORM|TYPE|ticket-id"
        # (FxPro) — so scan every token after the source rather than assuming
        # a fixed position.
        for token in parts[1:]:
            label = _INVESTMENT_CHARGE_LABELS.get(token.upper())
            if label:
                return label
        # Unrecognised but still a structured "SOURCE|TYPE|..." tag: the type
        # token is right after the source, unless that slot is the generic
        # "CHARGE" marker, in which case the real type is the one after it.
        idx = 2 if parts[1].upper() == "CHARGE" and len(parts) > 2 else 1
        token = parts[idx]
        if token and not token.strip("-").isdigit():
            return token.replace("_", " ").title()
    return d


@router.get("/costs-by-broker")
def get_costs_by_broker(
    start_date: str = Query("2000-01-01"),
    end_date: str = Query("2099-12-31"),
):
    """Investment-related costs, grouped by the broker/institution that
    charged them, so the real all-in cost of holding at each one is visible
    in one place instead of scattered across sub-categories. Two sources,
    unioned:
      1. Cash-side fees under the "Investment Expenses" category tree
         (Service Fees, Custody Fees, VAT on Fees, Transfer Fees, Lawyer
         Fees, etc.) — the ones a person categorised by hand.
      2. Investments-table charges recorded directly on the investment
         account itself (Saxo custody/VAT/CFD-financing CashOuts, FxPro MT5
         swap MiscExps, etc.) — these never go through Splits/Categories at
         all, so the cash-side query alone misses them entirely. Action =
         'MiscExp' is definitionally a broker-charged cost and is always
         included; Action = 'CashOut' is ambiguous (real cash withdrawals —
         a pension cash-out, an insurance contract closure — use it too) so
         it's only included when the Description carries the sync tool's
         own "|CHARGE|" tag, which pension/insurance cash-outs never do.
    Deliberately no account-type restriction to Cash/Checking/etc. the way
    Income & Expense has: these fees are typically recorded on an investment
    account's own linked cash sub-account, which is already that type, but a
    fee posted directly on a Brokerage/Margin account itself (accounts_id_target
    IS NULL still excludes transfer-mirror legs either way) should count too.
    """
    cash_query = """
    WITH RECURSIVE CategoryHierarchy AS (
        SELECT Categories_Id, Categories_Name::TEXT AS Full_Path, Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
        FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
    )
    SELECT
        COALESCE(i.Institutions_Name, 'No Institution Set') AS broker,
        COALESCE(c.Categories_Name, 'Uncategorized') AS category,
        'cash' AS source,
        t.Transactions_Id AS transaction_id,
        a.Accounts_Id AS account_id,
        t.Date AS date,
        t.Description AS description,
        a.Accounts_Name AS account_name,
        -- Signed, not ABS(): an Expense-category split is conventionally
        -- negative (negate it here so a plain cost comes out positive), but
        -- a *reimbursement* posted under the same category — e.g. someone
        -- else's share of a lawsuit's legal fees you fronted, credited back
        -- to you — is conventionally positive, and ABS()-ing it would count
        -- it as an ADDITIONAL cost instead of netting it against the real
        -- one. Summed per broker/category below, so it nets correctly there.
        -COALESCE(s.Amount, t.Total_Amount) * {fx} AS amount   -- in EUR at the day's rate
    FROM Transactions t
    JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
    LEFT JOIN Institutions i ON a.Institutions_Id = i.Institutions_Id
    LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
    LEFT JOIN Categories c ON s.Categories_Id = c.Categories_Id
    LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start_date)s AND %(end_date)s
      AND t.Accounts_Id_Target IS NULL
      AND SPLIT_PART(COALESCE(cat.Full_Path, ''), ' : ', 1) = 'Investment Expenses'
    """.replace("{fx}", day_fx_sql("t.Date"))
    investment_query = """
    SELECT
        COALESCE(inst.Institutions_Name, 'No Institution Set') AS broker,
        i.Description AS category,
        'investment' AS source,
        i.Investments_Id AS transaction_id,
        a.Accounts_Id AS account_id,
        i.Date AS date,
        i.Description AS description,
        a.Accounts_Name AS account_name,
        -- Investments.Total_Amount_AccCur is always a positive magnitude —
        -- direction comes from Action, not sign — and every Action reaching
        -- this query (MiscExp, CHARGE-tagged CashOut) is already a genuine
        -- outflow, so ABS() here is a no-op, not a netting risk like the
        -- cash-side query above.
        ABS(i.Total_Amount_AccCur) * {fx} AS amount
    FROM Investments i
    JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
    LEFT JOIN Institutions inst ON a.Institutions_Id = inst.Institutions_Id
    WHERE i.Date BETWEEN %(start_date)s AND %(end_date)s
      AND i.Total_Amount_AccCur != 0
      AND (i.Action = 'MiscExp' OR (i.Action = 'CashOut' AND i.Description ILIKE '%%|CHARGE|%%'))
    """.replace("{fx}", day_fx_sql("i.Date"))
    with get_db() as conn:
        cash_df = pd.read_sql(cash_query, conn, params={"start_date": start_date, "end_date": end_date})
        inv_df = pd.read_sql(investment_query, conn, params={"start_date": start_date, "end_date": end_date})

    if not inv_df.empty:
        inv_df["category"] = inv_df["description"].apply(_investment_cost_category)

    df = pd.concat([cash_df, inv_df], ignore_index=True) if not inv_df.empty else cash_df
    if df.empty:
        return {"by_broker": [], "transactions": []}
    df = df.sort_values("date", ascending=False)

    by_broker = (
        df.groupby("broker")["amount"].sum().sort_values(ascending=False).reset_index()
        .rename(columns={"amount": "total"})
    )
    by_broker_category = df.groupby(["broker", "category"])["amount"].sum().reset_index()
    by_broker["by_category"] = by_broker["broker"].apply(
        lambda b: _df_to_list(by_broker_category[by_broker_category["broker"] == b][["category", "amount"]]
                               .sort_values("amount", ascending=False))
    )

    return {"by_broker": _df_to_list(by_broker), "transactions": _df_to_list(df)}


@router.get("/savings-rate")
def get_savings_rate(months: int = Query(12)):
    """Monthly savings rate for the last N months."""
    query = """
    WITH RECURSIVE CategoryHierarchy AS (
        SELECT Categories_Id, Categories_Name::TEXT AS Full_Path,
               Categories_Type::TEXT AS Categories_Type, Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name,
               c.Categories_Type::TEXT, c.Categories_Id_Parent
        FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
    ),
    monthly AS (
        SELECT
            date_trunc('month', t.Date)::date AS month,
            SUM(CASE WHEN cat.Categories_Type='Income' THEN COALESCE(s.Amount,t.Total_Amount) ELSE 0 END) AS income,
            SUM(CASE WHEN cat.Categories_Type='Expense' THEN -COALESCE(s.Amount,t.Total_Amount) ELSE 0 END) AS expense
        FROM Transactions t
        LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN CategoryHierarchy cat ON s.Categories_Id=cat.Categories_Id
        JOIN Accounts a ON t.Accounts_Id=a.Accounts_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
          AND t.accounts_id_target IS NULL
          AND t.Date >= (CURRENT_DATE - (%(months)s || ' months')::interval)
        GROUP BY 1
    )
    SELECT month,
           income,
           expense,
           CASE WHEN income > 0 THEN ROUND(((income - expense) / income * 100)::numeric, 1) ELSE 0 END AS savings_rate
    FROM monthly
    ORDER BY month ASC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"months": months})
    return _df_to_list(df)


@router.get("/portfolio-summary")
def get_portfolio_summary(account_ids: Optional[str] = Query(None)):
    """Current holdings with value in EUR grouped by account."""
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id")
    query = f"""
    SELECT
        a.Accounts_Id AS accounts_id,
        a.Accounts_Name AS account,
        a.Accounts_Type AS account_type,
        s.Securities_Id AS securities_id,
        s.Securities_Name AS security,
        s.Ticker AS ticker,
        h.Quantity AS quantity,
        COALESCE(
            (SELECT Close FROM Historical_Prices WHERE Securities_Id=h.Securities_Id ORDER BY Date DESC LIMIT 1),
            0
        ) AS last_price,
        COALESCE(
            (SELECT FX_Rate FROM Historical_FX
             WHERE Currencies_Id_1=s.Currencies_Id
             ORDER BY Date DESC LIMIT 1),
            1
        ) AS fx_rate,
        h.Quantity * COALESCE(
            (SELECT Close FROM Historical_Prices WHERE Securities_Id=h.Securities_Id ORDER BY Date DESC LIMIT 1),
            0
        ) * COALESCE(
            (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=s.Currencies_Id ORDER BY Date DESC LIMIT 1),
            1
        ) AS value_eur,
        c.Currencies_ShortName AS currency
    FROM Holdings h
    JOIN Securities s ON h.Securities_Id = s.Securities_Id
    JOIN Accounts a ON h.Accounts_Id = a.Accounts_Id
    JOIN Currencies c ON s.Currencies_Id = c.Currencies_Id
    WHERE h.Quantity != 0{acct_clause}
    ORDER BY value_eur DESC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn)
    return _df_to_list(df)


@router.get("/net-worth-report")
def get_net_worth_report(
    start_date: str = Query("2020-01-01"),
    end_date: str = Query("2099-12-31"),
    grouping: str = Query("month"),
):
    """Historical net worth by period (cash, investments, pension, assets, liabilities) from start_date to end_date (today at most).

    The dates go in as query parameters, not into the SQL text; a value that is not a date is refused.
    """
    from datetime import date as _date
    try:
        sd, ed = _date.fromisoformat(start_date), _date.fromisoformat(end_date)
    except ValueError:
        raise HTTPException(400, "start_date and end_date must be dates (YYYY-MM-DD)")
    trunc_map = {"month": "month", "quarter": "quarter", "year": "year"}
    intv_map  = {"month": "1 month", "quarter": "3 months", "year": "1 year"}
    trunc_unit  = trunc_map.get(grouping, "month")
    pg_interval = intv_map.get(grouping, "1 month")

    query = f"""
    WITH
    period_dates AS (
        SELECT (gs - INTERVAL '1 day')::date AS period_end
        FROM generate_series(
            date_trunc('{trunc_unit}', %(sd)s::date) + '{pg_interval}'::interval,
            date_trunc('{trunc_unit}', LEAST(CURRENT_DATE, %(ed)s::date)),
            '{pg_interval}'::interval
        ) gs
        UNION
        SELECT LEAST(CURRENT_DATE, %(ed)s::date)
        ORDER BY 1
    ),
    daily_fx AS (
        SELECT p.period_end, cur.Currencies_Id,
            (SELECT FX_Rate FROM Historical_FX
             WHERE Currencies_Id_1 = cur.Currencies_Id AND Date <= p.period_end
             ORDER BY Date DESC LIMIT 1) AS fx_rate
        FROM period_dates p
        CROSS JOIN Currencies cur
        WHERE cur.Currencies_ShortName != 'EUR'
    ),
    cash_like AS (
        SELECT
            p.period_end,
            -- A margin financing account (database/margin.py) is part of its investment account: summed with Investments, not Liabilities.
            CASE WHEN EXISTS (SELECT 1 FROM Margin_Offset_Accounts mf WHERE mf.Offset_Accounts_Id = a.Accounts_Id) THEN 'Margin' ELSE a.Accounts_Type END AS Accounts_Type,
            CASE
                WHEN a.Accounts_Type IN ('Real Estate', 'Vehicle', 'Asset')
                THEN GREATEST(0, a.Accounts_Balance - COALESCE((
                    SELECT SUM(Total_Amount) FROM Transactions
                    WHERE Accounts_Id = a.Accounts_Id AND Date > p.period_end AND NOT COALESCE(Is_Draft, FALSE)
                ), 0))
                ELSE (a.Accounts_Balance - COALESCE((
                    SELECT SUM(Total_Amount) FROM Transactions
                    WHERE Accounts_Id = a.Accounts_Id AND Date > p.period_end AND NOT COALESCE(Is_Draft, FALSE)
                ), 0))
            END * COALESCE(
                (SELECT fx_rate FROM daily_fx
                 WHERE period_end = p.period_end AND Currencies_Id = a.Currencies_Id), 1
            ) AS balance_eur
        FROM period_dates p
        CROSS JOIN Accounts a
        WHERE a.Accounts_Type NOT IN ('Brokerage','Margin','Pension','Other Investment')
    ),
    {SPLITS_CTE},
    investment_universe AS (
        SELECT DISTINCT Securities_Id, Accounts_Id
        FROM Investments
        WHERE Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut')
    ),
    inv_accounts AS (
        SELECT DISTINCT Accounts_Id FROM investment_universe
    ),
    investment_holdings AS (
        SELECT
            p.period_end,
            a.Accounts_Type,
            SUM(
                GREATEST(COALESCE((
                    SELECT SUM(CASE
                        WHEN Action IN ('Buy','Reinvest','ShrIn') THEN  Quantity
                        WHEN Action IN ('Sell','ShrOut')          THEN -Quantity
                        ELSE 0 END)
                    FROM Investments i2
                    WHERE i2.Securities_Id = i.Securities_Id
                      AND i2.Accounts_Id   = i.Accounts_Id
                      AND i2.Date          <= p.period_end
                ), 0), 0) *
                COALESCE({price_on('i.Securities_Id', 'p.period_end')}, 0) *
                COALESCE(
                    (SELECT fx_rate FROM daily_fx
                     WHERE period_end = p.period_end AND Currencies_Id = s.Currencies_Id), 1
                )
            ) AS balance_eur
        FROM period_dates p
        CROSS JOIN investment_universe i
        JOIN Accounts   a ON i.Accounts_Id   = a.Accounts_Id
        JOIN Securities s ON i.Securities_Id = s.Securities_Id
        WHERE a.Accounts_Type IN ('Brokerage','Margin','Pension','Other Investment')
        GROUP BY p.period_end, a.Accounts_Type
    ),
    pension_like AS (
        SELECT
            p.period_end,
            a.Accounts_Type,
            GREATEST(0, a.Accounts_Balance - COALESCE((
                SELECT SUM(CASE
                    WHEN Action IN ('CashIn','IntInc') THEN  Total_Amount_AccCur
                    WHEN Action IN ('CashOut')         THEN -Total_Amount_AccCur
                    ELSE 0 END)
                FROM Investments
                WHERE Accounts_Id = a.Accounts_Id AND Date > p.period_end
            ), 0)) * COALESCE(
                (SELECT fx_rate FROM daily_fx
                 WHERE period_end = p.period_end AND Currencies_Id = a.Currencies_Id), 1
            ) AS balance_eur
        FROM period_dates p
        CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Pension','Other Investment')
          AND a.Accounts_Id NOT IN (SELECT Accounts_Id FROM inv_accounts)
    ),
    combined AS (
        SELECT period_end, Accounts_Type, balance_eur FROM cash_like
        UNION ALL
        SELECT period_end, Accounts_Type, balance_eur FROM investment_holdings
        UNION ALL
        SELECT period_end, Accounts_Type, balance_eur FROM pension_like
    )
    SELECT
        period_end AS period,
        SUM(CASE WHEN Accounts_Type IN ('Cash','Checking','Savings','Other')
            THEN balance_eur ELSE 0 END) AS cash,
        SUM(CASE WHEN Accounts_Type IN ('Brokerage','Margin','Other Investment')
            THEN balance_eur ELSE 0 END) AS investments,
        SUM(CASE WHEN Accounts_Type = 'Pension'
            THEN balance_eur ELSE 0 END) AS pension,
        SUM(CASE WHEN Accounts_Type IN ('Real Estate','Vehicle','Asset')
            THEN balance_eur ELSE 0 END) AS assets,
        SUM(CASE WHEN Accounts_Type IN ('Credit Card','Loan','Liability')
            THEN balance_eur ELSE 0 END) AS liabilities,
        SUM(CASE
            WHEN Accounts_Type IN ('Credit Card','Loan','Liability') THEN  balance_eur
            ELSE balance_eur END
        ) AS net_worth
    FROM combined
    GROUP BY period_end
    ORDER BY period_end
    """

    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"sd": sd.isoformat(), "ed": ed.isoformat()})

    if not df.empty:
        df["net_worth"] = (
            df["cash"] + df["investments"] + df["pension"] +
            df["assets"] + df["liabilities"]
        )

    return _df_to_list(df)


@router.get("/pnl")
def get_pnl(
    start_date: str = Query("1900-01-01"),
    end_date: Optional[str] = Query(None),
):
    """
    Investment P&L per security: DTD/WTD/MTD/QTD/YTD/all-time windows.
    Ported verbatim from database/queries.py:get_pnl_report_data().
    """
    from datetime import date as _date
    if end_date is None:
        end_date = _date.today().isoformat()

    query = f"""
    WITH DateRange AS (
        SELECT '{start_date}'::date AS start_date, '{end_date}'::date AS end_date
    ),
        periods AS (
            SELECT
                (date_trunc('day', end_date) - INTERVAL '1 day')::date as dtd_start,
                (date_trunc('week', end_date) - INTERVAL '1 day')::date as wtd_start,
                (date_trunc('month', end_date) - INTERVAL '1 day')::date as mtd_start,
                (date_trunc('quarter', end_date) - INTERVAL '1 day')::date as qtd_start,
                (date_trunc('year', end_date) - INTERVAL '1 day')::date as ytd_start,
                start_date as all_time_start,
                end_date as today
            FROM DateRange
        ),
        historical_entities AS (
            SELECT Accounts_Id, Securities_Id FROM Holdings
            UNION
            SELECT Accounts_Id, Securities_Id FROM Investments
        ),
        -- Splits the stored prices already include (database/price_splits.py). A price from before such a split is in
        -- today's shares while quantities stay as traded, so prices_fx turns each price back into its own day's shares.
        price_splits AS ({PRICE_SPLITS}),
        historical_holdings AS (
            SELECT
                p.*,
                he.Accounts_Id, he.Securities_Id,
                COALESCE(inv.qty_today, 0) as qty_today,
                COALESCE(inv.qty_dtd, 0) as qty_dtd,
                COALESCE(inv.qty_wtd, 0) as qty_wtd,
                COALESCE(inv.qty_mtd, 0) as qty_mtd,
                COALESCE(inv.qty_qtd, 0) as qty_qtd,
                COALESCE(inv.qty_ytd, 0) as qty_ytd
            FROM periods p
            CROSS JOIN historical_entities he
            LEFT JOIN LATERAL (
                SELECT
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.today)     AS qty_today,
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.dtd_start) AS qty_dtd,
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.wtd_start) AS qty_wtd,
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.mtd_start) AS qty_mtd,
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.qtd_start) AS qty_qtd,
                    SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                        FILTER (WHERE Date <= p.ytd_start) AS qty_ytd
                FROM Investments
                WHERE Accounts_Id = he.Accounts_Id AND Securities_Id = he.Securities_Id
            ) inv ON true
        ),
        prices_fx AS (
            SELECT
                hh.*,
                hp_today.Close * COALESCE(mult.mult_today, 1) AS price_today,
                hp_dtd.Close * COALESCE(mult.mult_dtd, 1) AS price_dtd,
                hp_wtd.Close * COALESCE(mult.mult_wtd, 1) AS price_wtd,
                hp_mtd.Close * COALESCE(mult.mult_mtd, 1) AS price_mtd,
                hp_qtd.Close * COALESCE(mult.mult_qtd, 1) AS price_qtd,
                hp_ytd.Close * COALESCE(mult.mult_ytd, 1) AS price_ytd,
                fx_today.FX_Rate AS fx_today,
                fx_dtd.FX_Rate   AS fx_dtd,
                fx_wtd.FX_Rate   AS fx_wtd,
                fx_mtd.FX_Rate   AS fx_mtd,
                fx_qtd.FX_Rate   AS fx_qtd,
                fx_ytd.FX_Rate   AS fx_ytd,
                s.Securities_Name, a.Accounts_Name, s.Currencies_Id AS sec_curr_id
            FROM historical_holdings hh
            JOIN Securities s ON hh.Securities_Id = s.Securities_Id
            JOIN Accounts   a ON hh.Accounts_Id   = a.Accounts_Id
            LEFT JOIN LATERAL (
                SELECT
                    MAX(Date) FILTER (WHERE Date <= hh.today)      AS d_today,
                    MAX(Date) FILTER (WHERE Date <= hh.dtd_start)  AS d_dtd,
                    MAX(Date) FILTER (WHERE Date <= hh.wtd_start)  AS d_wtd,
                    MAX(Date) FILTER (WHERE Date <= hh.mtd_start)  AS d_mtd,
                    MAX(Date) FILTER (WHERE Date <= hh.qtd_start)  AS d_qtd,
                    MAX(Date) FILTER (WHERE Date <= hh.ytd_start)  AS d_ytd
                FROM Historical_Prices WHERE Securities_Id = hh.Securities_Id
            ) pd ON true
            LEFT JOIN LATERAL (
                SELECT
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.today AND pd.d_today > Raw_Until)) AS mult_today,
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.dtd_start AND pd.d_dtd > Raw_Until)) AS mult_dtd,
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.wtd_start AND pd.d_wtd > Raw_Until)) AS mult_wtd,
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.mtd_start AND pd.d_mtd > Raw_Until)) AS mult_mtd,
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.qtd_start AND pd.d_qtd > Raw_Until)) AS mult_qtd,
                    EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.ytd_start AND pd.d_ytd > Raw_Until)) AS mult_ytd
                FROM price_splits WHERE Securities_Id = hh.Securities_Id
            ) mult ON true
            LEFT JOIN Historical_Prices hp_today ON hp_today.Securities_Id = hh.Securities_Id AND hp_today.Date = pd.d_today
            LEFT JOIN Historical_Prices hp_dtd   ON hp_dtd.Securities_Id   = hh.Securities_Id AND hp_dtd.Date   = pd.d_dtd
            LEFT JOIN Historical_Prices hp_wtd   ON hp_wtd.Securities_Id   = hh.Securities_Id AND hp_wtd.Date   = pd.d_wtd
            LEFT JOIN Historical_Prices hp_mtd   ON hp_mtd.Securities_Id   = hh.Securities_Id AND hp_mtd.Date   = pd.d_mtd
            LEFT JOIN Historical_Prices hp_qtd   ON hp_qtd.Securities_Id   = hh.Securities_Id AND hp_qtd.Date   = pd.d_qtd
            LEFT JOIN Historical_Prices hp_ytd   ON hp_ytd.Securities_Id   = hh.Securities_Id AND hp_ytd.Date   = pd.d_ytd
            LEFT JOIN LATERAL (
                SELECT
                    MAX(Date) FILTER (WHERE Date <= hh.today)      AS d_today,
                    MAX(Date) FILTER (WHERE Date <= hh.dtd_start)  AS d_dtd,
                    MAX(Date) FILTER (WHERE Date <= hh.wtd_start)  AS d_wtd,
                    MAX(Date) FILTER (WHERE Date <= hh.mtd_start)  AS d_mtd,
                    MAX(Date) FILTER (WHERE Date <= hh.qtd_start)  AS d_qtd,
                    MAX(Date) FILTER (WHERE Date <= hh.ytd_start)  AS d_ytd
                FROM Historical_FX WHERE Currencies_Id_1 = s.Currencies_Id
            ) fxd ON true
            LEFT JOIN Historical_FX fx_today ON fx_today.Currencies_Id_1 = s.Currencies_Id AND fx_today.Date = fxd.d_today
            LEFT JOIN Historical_FX fx_dtd   ON fx_dtd.Currencies_Id_1   = s.Currencies_Id AND fx_dtd.Date   = fxd.d_dtd
            LEFT JOIN Historical_FX fx_wtd   ON fx_wtd.Currencies_Id_1   = s.Currencies_Id AND fx_wtd.Date   = fxd.d_wtd
            LEFT JOIN Historical_FX fx_mtd   ON fx_mtd.Currencies_Id_1   = s.Currencies_Id AND fx_mtd.Date   = fxd.d_mtd
            LEFT JOIN Historical_FX fx_qtd   ON fx_qtd.Currencies_Id_1   = s.Currencies_Id AND fx_qtd.Date   = fxd.d_qtd
            LEFT JOIN Historical_FX fx_ytd   ON fx_ytd.Currencies_Id_1   = s.Currencies_Id AND fx_ytd.Date   = fxd.d_ytd
        ),
        cash_flows AS (
            -- Reinvest is left out: no money moves, and the new units already count in the value at the end.
            SELECT
                i.Accounts_Id, i.Securities_Id,
                SUM(CASE WHEN i.Date > (SELECT dtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_dtd,
                SUM(CASE WHEN i.Date > (SELECT dtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          ELSE 0 END) ELSE 0 END) AS cf_dtd_eur,
                -- Same flows in the security's own currency (Total_Amount_AccCur is in the
                -- account's currency, cf_dtd_eur in EUR): the Market part of the Market / FX
                -- split below is a local-currency gain, so its flows must be local too.
                SUM(CASE WHEN i.Date > (SELECT dtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_SecCur, 0), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END, NULLIF(i.Total_Amount_AccCur, 0) / NULLIF(i.FX_Rate, 0), i.Quantity * hist_price.Close + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_SecCur, 0), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END, NULLIF(i.Total_Amount_AccCur, 0) / NULLIF(i.FX_Rate, 0), i.Quantity * hist_price.Close - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_dtd_sec,
                SUM(CASE WHEN i.Date > (SELECT wtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_wtd,
                SUM(CASE WHEN i.Date > (SELECT wtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          ELSE 0 END) ELSE 0 END) AS cf_wtd_eur,
                SUM(CASE WHEN i.Date > (SELECT mtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_mtd,
                SUM(CASE WHEN i.Date > (SELECT mtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          ELSE 0 END) ELSE 0 END) AS cf_mtd_eur,
                SUM(CASE WHEN i.Date > (SELECT qtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_qtd,
                SUM(CASE WHEN i.Date > (SELECT qtd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          ELSE 0 END) ELSE 0 END) AS cf_qtd_eur,
                SUM(CASE WHEN i.Date > (SELECT ytd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_ytd,
                SUM(CASE WHEN i.Date > (SELECT ytd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                          ELSE 0 END) ELSE 0 END) AS cf_ytd_eur,
                -- Same flows in the security's own currency (Total_Amount_AccCur is in the
                -- account's currency, cf_ytd_eur in EUR): the Market part of the Market / FX
                -- split below is a local-currency gain, so its flows must be local too.
                SUM(CASE WHEN i.Date > (SELECT ytd_start FROM periods) THEN
                    (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_SecCur, 0), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END, NULLIF(i.Total_Amount_AccCur, 0) / NULLIF(i.FX_Rate, 0), i.Quantity * hist_price.Close + COALESCE(i.Commission, 0))
                          WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_SecCur, 0), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END, NULLIF(i.Total_Amount_AccCur, 0) / NULLIF(i.FX_Rate, 0), i.Quantity * hist_price.Close - COALESCE(i.Commission, 0))
                          ELSE 0 END) ELSE 0 END) AS cf_ytd_sec,
                SUM(CASE WHEN i.Date > (SELECT ytd_start FROM periods) THEN
                    CASE WHEN i.Action IN ('Buy', 'CashOut', 'MiscExp', 'ShrIn')
                            THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'CashIn', 'RtrnCap', 'ShrOut')
                            THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         ELSE 0 END
                ELSE 0 END) AS net_invested_ytd_eur,
                SUM(CASE WHEN i.Action IN ('Buy', 'MiscExp', 'Reinvest', 'Exercise', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0))
                         WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0), i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0))
                         ELSE 0 END) AS cf_all_time,
                SUM(CASE WHEN i.Action IN ('Buy', 'MiscExp', 'Reinvest', 'Exercise', 'ShrIn') THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         ELSE 0 END) AS cf_all_time_eur,
                SUM(CASE WHEN i.Action IN ('Buy', 'CashOut', 'MiscExp', 'ShrIn')
                            THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'CashIn', 'RtrnCap', 'ShrOut')
                            THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         ELSE 0 END) AS net_invested_all_time_eur,
                SUM(CASE WHEN i.Action IN ('Buy', 'CashOut', 'MiscExp', 'ShrIn')
                            THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                         ELSE 0 END) AS gross_invested_all_time_eur
            FROM Investments i
            JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
            JOIN Securities s ON i.Securities_Id = s.Securities_Id
            -- FX on the trade date, or the last stored rate before it (weekends/holidays have no
            -- rate of their own; an exact-date join used to fall back to a rate of 1 there).
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = a.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) hfx ON TRUE
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = s.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) hfx_sec ON TRUE
            LEFT JOIN LATERAL (
                SELECT hp.Close
                FROM Historical_Prices hp
                WHERE hp.Securities_Id = i.Securities_Id
                  AND hp.Date <= i.Date
                ORDER BY hp.Date DESC
                LIMIT 1
            ) hist_price ON i.Action = 'Reinvest'
                        AND (i.Price_Per_Share = 0 OR i.Price_Per_Share IS NULL)
                        AND (i.Total_Amount_SecCur = 0 OR i.Total_Amount_SecCur IS NULL)
            -- Every cf_* window above only has a lower bound (i.Date > period_start) —
            -- without this upper bound, a future-dated transaction (e.g. a dividend
            -- pre-recorded ahead of its actual pay date) leaks into every window
            -- including All-Time, inflating "today's" P&L by an event that hasn't
            -- happened yet. Matches qty_today's own "WHERE Date <= p.today" bound above.
            WHERE i.Date <= (SELECT today FROM periods)
            GROUP BY i.Accounts_Id, i.Securities_Id
        ),
        dividend_yoc AS (
            -- ShrIn deliberately excluded: it's a transfer of already-owned units into
            -- the account (e.g. a Coinbase wallet "receive", or moving a position from
            -- another broker) — real capital that already counts toward cost basis via
            -- Holdings' own BUY_ACTIONS, not investment income. Counting it here too
            -- double-dipped: a single sizeable transfer-in could add a full year of
            -- "yield" on top of the cost basis it had just created, once inflating one
            -- security's YoC to 100% (its only "cost basis" was one ShrIn reward, so
            -- income == cost) and another's to 40%+ from one large incoming transfer.
            SELECT
                i.Securities_Id, i.Accounts_Id,
                SUM(
                    CASE
                        WHEN i.Action = 'Dividend' THEN i.Total_Amount_AccCur
                        WHEN i.Action = 'Reinvest' THEN
                            i.Quantity * COALESCE(
                                NULLIF(i.Price_Per_Share, 0),
                                (SELECT hp.Close FROM Historical_Prices hp
                                 WHERE hp.Securities_Id = i.Securities_Id
                                   AND hp.Date <= i.Date
                                 ORDER BY hp.Date DESC LIMIT 1)
                            )
                        ELSE 0
                    END
                ) AS annual_income
            FROM Investments i
            WHERE i.Action IN ('Dividend', 'Reinvest')
              AND i.Date >= CURRENT_DATE - INTERVAL '1 year'
              AND i.Date <= (SELECT today FROM periods)
            GROUP BY i.Securities_Id, i.Accounts_Id
        ),
        account_direct_flows AS (
            SELECT
                i.Accounts_Id,
                SUM(CASE WHEN i.Action = 'CashIn'
                         THEN i.Total_Amount_AccCur * COALESCE(hfx.FX_Rate, 1) ELSE 0 END) AS direct_cashin_eur
            FROM Investments i
            JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
            -- FX on the trade date, or the last stored rate before it (weekends/holidays have no
            -- rate of their own; an exact-date join used to fall back to a rate of 1 there).
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = a.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) hfx ON TRUE
            WHERE i.Securities_Id IS NULL
              AND i.Date <= (SELECT today FROM periods)
            GROUP BY i.Accounts_Id
        ),
        account_linked_flows AS (
            SELECT
                a.Accounts_Id AS inv_acc_id,
                SUM(-t.Total_Amount * COALESCE(fxl.FX_Rate, 1)) AS linked_cashin_eur
            FROM Accounts a
            INNER JOIN Accounts al ON al.Accounts_Id = a.Accounts_Id_Linked
            INNER JOIN Transactions t
                    ON t.Accounts_Id       = al.Accounts_Id
                   AND t.Accounts_Id_Target = a.Accounts_Id
                   AND t.Total_Amount < 0
                   AND t.Date <= (SELECT today FROM periods)
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = al.Currencies_Id AND Date <= t.Date ORDER BY Date DESC LIMIT 1) fxl ON TRUE
            GROUP BY a.Accounts_Id
        )
        SELECT
            pf.Accounts_Id AS accounts_id,
            pf.Securities_Id AS securities_id,
            pf.Accounts_Name, pf.Securities_Name,
            pf.qty_today,
            pf.price_today,
            c.Currencies_ShortName AS currency,
            (pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) as current_value_eur,
            -- Market part: the period's gain in the security's own currency, at today's rate.
            -- The FX part is pnl_dtd_eur minus this (set after the query), so the two always
            -- add up to the P&L itself, which this split never changes.
            ((pf.qty_today * pf.price_today) - (pf.qty_dtd * pf.price_dtd) - COALESCE(cf.cf_dtd_sec, 0)) * COALESCE(pf.fx_today, 1) as pnl_dtd_market_eur,
            ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_dtd * pf.price_dtd * COALESCE(pf.fx_dtd, 1)) - COALESCE(cf.cf_dtd_eur, 0)) as pnl_dtd_eur,
            CASE WHEN (pf.qty_dtd * pf.price_dtd * COALESCE(pf.fx_dtd, 1)) = 0 THEN 0
                 ELSE (((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_dtd * pf.price_dtd * COALESCE(pf.fx_dtd, 1)) - COALESCE(cf.cf_dtd_eur, 0)) / (pf.qty_dtd * pf.price_dtd * COALESCE(pf.fx_dtd, 1))) * 100
            END as pnl_dtd_percent,
            ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_wtd * pf.price_wtd * COALESCE(pf.fx_wtd, 1)) - COALESCE(cf.cf_wtd_eur, 0)) as pnl_wtd_eur,
            ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_mtd * pf.price_mtd * COALESCE(pf.fx_mtd, 1)) - COALESCE(cf.cf_mtd_eur, 0)) as pnl_mtd_eur,
            ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_qtd * pf.price_qtd * COALESCE(pf.fx_qtd, 1)) - COALESCE(cf.cf_qtd_eur, 0)) as pnl_qtd_eur,
            (COALESCE((pf.qty_today * pf.price_today), 0) - COALESCE((pf.qty_ytd * pf.price_ytd), 0)
             - COALESCE(cf.cf_ytd_sec, 0)) * COALESCE(pf.fx_today, 1) as pnl_ytd_market_eur,
            CASE WHEN pf.qty_today = 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)),0)
                 ELSE COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)),0)
            END - COALESCE(cf.cf_ytd_eur, 0) as pnl_ytd_eur,
            CASE WHEN COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 0) = 0 THEN 0
                 ELSE (((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)),0) - COALESCE(cf.cf_ytd_eur, 0)) / COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 1)) * 100
            END as pnl_ytd_percent,
            CASE WHEN pf.qty_today <> 0 AND pf.qty_ytd = 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE(cf.cf_ytd_eur, 0)
                 WHEN pf.qty_today <> 0 AND pf.qty_ytd <> 0 AND pf.qty_today >= pf.qty_ytd AND COALESCE(cf.net_invested_ytd_eur, 0) >= 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 0) - COALESCE(cf.net_invested_ytd_eur, 0)
                 WHEN pf.qty_today <> 0 AND pf.qty_ytd <> 0 AND pf.qty_today >= pf.qty_ytd AND COALESCE(cf.net_invested_ytd_eur, 0) < 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 0)
                 ELSE 0
            END AS unrealized_pnl_ytd_eur,
            CASE WHEN pf.qty_today = 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)),0)
                 ELSE COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)),0)
            END - COALESCE(cf.cf_ytd_eur, 0)
            -
            CASE WHEN pf.qty_today <> 0 AND pf.qty_ytd = 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE(cf.cf_ytd_eur, 0)
                 WHEN pf.qty_today <> 0 AND pf.qty_ytd <> 0 AND pf.qty_today >= pf.qty_ytd AND COALESCE(cf.net_invested_ytd_eur, 0) >= 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 0) - COALESCE(cf.net_invested_ytd_eur, 0)
                 WHEN pf.qty_today <> 0 AND pf.qty_ytd <> 0 AND pf.qty_today >= pf.qty_ytd AND COALESCE(cf.net_invested_ytd_eur, 0) < 0 THEN COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE((pf.qty_ytd * pf.price_ytd * COALESCE(pf.fx_ytd, 1)), 0)
                 ELSE 0
            END AS realized_pnl_ytd_eur,
            ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - COALESCE(cf.cf_all_time_eur, 0)) as pnl_all_time_eur,
            COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)),0) - COALESCE(cf.net_invested_all_time_eur, 0) as pnl_net_all_time_eur,
            CASE WHEN COALESCE(cf.gross_invested_all_time_eur, 0) = 0 THEN 0
                 ELSE (COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)),0) - COALESCE(cf.net_invested_all_time_eur, 0))
                      / cf.gross_invested_all_time_eur * 100
            END as pnl_net_all_time_percent,
            COALESCE(cf.gross_invested_all_time_eur, 0) as gross_invested_all_time_eur,
            COALESCE(adf.direct_cashin_eur, 0) AS direct_cashin_eur,
            COALESCE(alf.linked_cashin_eur, 0) AS linked_cashin_eur,
            COALESCE(h.Quantity, 0) * pf.price_today * COALESCE(pf.fx_today, 1) - COALESCE(h.Quantity, 0) * COALESCE(h.Fifo_Avg_Cost_EUR, h.Fifo_Avg_Price * COALESCE(pf.fx_today, 1), 0) AS unrealized_pnl_eur,
            COALESCE((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)), 0) - COALESCE(cf.net_invested_all_time_eur, 0)
            - COALESCE(COALESCE(h.Quantity, 0) * pf.price_today * COALESCE(pf.fx_today, 1) - COALESCE(h.Quantity, 0) * COALESCE(h.Fifo_Avg_Cost_EUR, h.Fifo_Avg_Price * COALESCE(pf.fx_today, 1), 0), 0) AS realized_pnl_eur,
            ROUND(dy.annual_income / NULLIF(h.Quantity * h.Fifo_Avg_Price, 0) * 100, 8) AS dividend_yoc_pct
        FROM prices_fx pf
        LEFT JOIN cash_flows cf ON pf.Accounts_Id = cf.Accounts_Id AND pf.Securities_Id = cf.Securities_Id
        LEFT JOIN Holdings h ON h.Accounts_Id = pf.Accounts_Id AND h.Securities_Id = pf.Securities_Id
        LEFT JOIN dividend_yoc dy ON dy.Accounts_Id = pf.Accounts_Id AND dy.Securities_Id = pf.Securities_Id
        LEFT JOIN account_direct_flows adf ON adf.Accounts_Id = pf.Accounts_Id
        LEFT JOIN account_linked_flows alf ON alf.inv_acc_id = pf.Accounts_Id
        LEFT JOIN Currencies c ON c.Currencies_Id = pf.sec_curr_id
        WHERE (pf.qty_today != 0 OR cf.cf_all_time IS NOT NULL)
        ORDER BY pf.Accounts_Name, pf.Securities_Name
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn)
    # FX part of the Market / FX split = the window's P&L minus its market part, so the
    # two add up to pnl_*_eur exactly — the P&L itself is computed as before.
    for w in ("dtd", "ytd"):
        df[f"pnl_{w}_fx_eur"] = df[f"pnl_{w}_eur"].fillna(0) - df[f"pnl_{w}_market_eur"].fillna(0)
    return _df_to_list(df)


@router.get("/pnl-period")
def get_pnl_period(years: Optional[int] = Query(None, ge=1, le=10), from_date: Optional[str] = Query(None), to_date: Optional[str] = Query(None)):
    """Single-period P&L (since N years ago) per (account, security) — same formula as
    get_pnl's YTD window, just measured from a different reference date.

    Deliberately kept as its own endpoint rather than folded into get_pnl, which already
    computes six period variants (DTD/WTD/MTD/QTD/YTD/All-Time) in one query that's
    live-refetched on every P&L/Performance tab load — adding a 7th+ variant there would
    make that query (and its polling) proportionally heavier for everyone, all the time.
    This one only runs when a long-term period (1Y/3Y/5Y) is actually selected in the UI.

    from_date / to_date (YYYY-MM-DD) instead of years: the P&L between two dates — the From-To range of the P&L tab
    (T-1, T-2, T-3 or any custom dates). Prices and FX are those of the last trading day on or before each date."""
    try:
        today = _dt.date.today()
        if from_date:
            ref, to = _dt.date.fromisoformat(from_date), (_dt.date.fromisoformat(to_date) if to_date else today)
        elif years:
            ref, to = today - relativedelta(years=years), today
        else:
            raise ValueError("give years or from_date")
    except ValueError as e:
        raise HTTPException(400, str(e))
    if ref >= to:
        raise HTTPException(400, "The From date must be before the To date")
    query = """
    WITH periods AS (
        SELECT %(ref)s::date AS ref_start, %(to)s::date AS today
    ),
    historical_entities AS (
        SELECT Accounts_Id, Securities_Id FROM Holdings
        UNION
        SELECT Accounts_Id, Securities_Id FROM Investments
    ),
    -- Splits the stored prices already include — see get_pnl.
    price_splits AS (""" + PRICE_SPLITS + """),
    historical_holdings AS (
        SELECT
            p.*, he.Accounts_Id, he.Securities_Id,
            COALESCE(inv.qty_today, 0) AS qty_today,
            COALESCE(inv.qty_ref, 0) AS qty_ref
        FROM periods p
        CROSS JOIN historical_entities he
        LEFT JOIN LATERAL (
            SELECT
                SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                         WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                    FILTER (WHERE Date <= p.today)     AS qty_today,
                SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                         WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                    FILTER (WHERE Date <= p.ref_start) AS qty_ref
            FROM Investments
            WHERE Accounts_Id = he.Accounts_Id AND Securities_Id = he.Securities_Id
        ) inv ON true
    ),
    prices_fx AS (
        SELECT
            hh.*,
            hp_today.Close * COALESCE(mult.mult_today, 1) AS price_today,
            hp_ref.Close * COALESCE(mult.mult_ref, 1) AS price_ref,
            fx_today.FX_Rate AS fx_today,
            fx_ref.FX_Rate   AS fx_ref,
            s.Currencies_Id AS sec_curr_id
        FROM historical_holdings hh
        JOIN Securities s ON hh.Securities_Id = s.Securities_Id
        LEFT JOIN LATERAL (
            SELECT
                MAX(Date) FILTER (WHERE Date <= hh.today)     AS d_today,
                MAX(Date) FILTER (WHERE Date <= hh.ref_start) AS d_ref
            FROM Historical_Prices WHERE Securities_Id = hh.Securities_Id
        ) pd ON true
        LEFT JOIN LATERAL (
            SELECT EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.today AND pd.d_today > Raw_Until))     AS mult_today,
                   EXP(SUM(LN(ratio)) FILTER (WHERE Effective_Date > hh.ref_start AND pd.d_ref > Raw_Until)) AS mult_ref
            FROM price_splits WHERE Securities_Id = hh.Securities_Id
        ) mult ON true
        LEFT JOIN Historical_Prices hp_today ON hp_today.Securities_Id = hh.Securities_Id AND hp_today.Date = pd.d_today
        LEFT JOIN Historical_Prices hp_ref   ON hp_ref.Securities_Id   = hh.Securities_Id AND hp_ref.Date   = pd.d_ref
        LEFT JOIN LATERAL (
            SELECT
                MAX(Date) FILTER (WHERE Date <= hh.today)     AS d_today,
                MAX(Date) FILTER (WHERE Date <= hh.ref_start) AS d_ref
            FROM Historical_FX WHERE Currencies_Id_1 = s.Currencies_Id
        ) fxd ON true
        LEFT JOIN Historical_FX fx_today ON fx_today.Currencies_Id_1 = s.Currencies_Id AND fx_today.Date = fxd.d_today
        LEFT JOIN Historical_FX fx_ref   ON fx_ref.Currencies_Id_1   = s.Currencies_Id AND fx_ref.Date   = fxd.d_ref
    ),
    cash_flows AS (
        -- Reinvest is left out: no money moves, and the new units already count in the value at the end.
        SELECT
            i.Accounts_Id, i.Securities_Id,
            SUM(CASE WHEN i.Date > (SELECT ref_start FROM periods) THEN
                (CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn')
                        THEN COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close + COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                      WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut')
                        THEN -COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(hfx.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(hfx_sec.FX_Rate, 1), CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share - COALESCE(i.Commission, 0) END * COALESCE(hfx_sec.FX_Rate, 1), (i.Quantity * hist_price.Close - COALESCE(i.Commission, 0)) * COALESCE(hfx_sec.FX_Rate, 1))
                      ELSE 0 END)
            ELSE 0 END) AS cf_ref_eur
        FROM Investments i
        JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
        JOIN Securities s ON i.Securities_Id = s.Securities_Id
        -- Rate on the trade date, or the last one before it — see get_pnl's cash_flows.
        LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = a.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) hfx ON TRUE
        LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = s.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) hfx_sec ON TRUE
        LEFT JOIN LATERAL (
            SELECT hp.Close FROM Historical_Prices hp
            WHERE hp.Securities_Id = i.Securities_Id AND hp.Date <= i.Date
            ORDER BY hp.Date DESC LIMIT 1
        ) hist_price ON i.Action = 'Reinvest'
                     AND (i.Price_Per_Share = 0 OR i.Price_Per_Share IS NULL)
                     AND (i.Total_Amount_SecCur = 0 OR i.Total_Amount_SecCur IS NULL)
        -- See the matching comment in get_pnl's cash_flows CTE — without this upper
        -- bound, a future-dated transaction leaks into "today's" P&L.
        WHERE i.Date <= (SELECT today FROM periods)
        GROUP BY i.Accounts_Id, i.Securities_Id
    )
    SELECT
        pf.Accounts_Id AS accounts_id, pf.Securities_Id AS securities_id,
        ((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_ref * pf.price_ref * COALESCE(pf.fx_ref, 1)) - COALESCE(cf.cf_ref_eur, 0)) AS pnl_eur,
        CASE WHEN (pf.qty_ref * pf.price_ref * COALESCE(pf.fx_ref, 1)) = 0 THEN 0
             ELSE (((pf.qty_today * pf.price_today * COALESCE(pf.fx_today, 1)) - (pf.qty_ref * pf.price_ref * COALESCE(pf.fx_ref, 1)) - COALESCE(cf.cf_ref_eur, 0)) / (pf.qty_ref * pf.price_ref * COALESCE(pf.fx_ref, 1))) * 100
        END AS pnl_percent
    FROM prices_fx pf
    LEFT JOIN cash_flows cf ON pf.Accounts_Id = cf.Accounts_Id AND pf.Securities_Id = cf.Securities_Id
    WHERE (pf.qty_today != 0 OR pf.qty_ref != 0 OR cf.cf_ref_eur IS NOT NULL)
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"ref": ref, "to": to})
    return _df_to_list(df)


@router.get("/pnl-summary")
def get_pnl_summary(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    account_ids: Optional[str] = Query(None),
    account_id: Optional[int] = Query(None),
):
    """Monthly P&L summary: realized gains + dividends per month.

    account_ids (comma-separated Accounts_Id; account_id for a single one) limits both figures to those investment accounts — without it
    every account is included.

    Realized gains are the FIFO figure every other realized-P&L report uses (database.queries._compute_realized_pnl_fifo): each sale is matched
    against the lots it actually closes, in the account's currency, then converted to EUR. This endpoint used to compute it as quantity x (price -
    the holding's *current* average cost) — and a position that had been sold out has no holding, so its average cost was 0 and the whole sale
    proceeds counted as gain. A Treasury bill redeemed at par, or a term deposit repaid, showed up as a gain of its full face value (EUR 101k
    in January 2026, EUR 72k in October 2024) instead of the few euros of discount earned.
    """
    from database.queries import _compute_realized_pnl_fifo
    accts = _parse_account_ids(account_ids) or ([account_id] if account_id is not None else None)
    divs_query = """
    SELECT date_trunc('month', i.Date)::date AS month,
           SUM(ABS(i.Total_Amount_AccCur)
               * COALESCE(
                   (SELECT FX_Rate FROM Historical_FX
                    WHERE Currencies_Id_1 = c2.Currencies_Id AND Date <= i.Date
                    ORDER BY Date DESC LIMIT 1), 1
               )) AS dividend_income
    FROM Investments i
    JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
    JOIN Currencies c2 ON c2.Currencies_Id = a.Currencies_Id
    WHERE i.Action IN ('Dividend','Reinvest','IntInc','MiscInc','RtrnCap')
      AND i.Date BETWEEN %(start_date)s AND %(end_date)s""" + (" AND i.Accounts_Id = ANY(%(acct)s)" if accts else "") + """
    GROUP BY 1
    """
    with get_db() as conn:
        fifo = _compute_realized_pnl_fifo(conn, start_date, end_date, accts)
        divs = pd.read_sql(divs_query, conn, params={"start_date": start_date, "end_date": end_date, "acct": accts})
    if fifo is None or fifo.empty:
        realized = pd.DataFrame({"month": pd.Series(dtype="object"), "realized_gain": pd.Series(dtype="float")})
    else:
        realized = fifo.groupby("month_date")["split_amount"].sum().reset_index()
        realized.columns = ["month", "realized_gain"]
        realized["month"] = pd.to_datetime(realized["month"]).dt.date
    df = realized.merge(divs, on="month", how="outer").fillna(0).sort_values("month")
    return _df_to_list(df[["month", "realized_gain", "dividend_income"]])


@router.get("/income-expense-detail")
def get_income_expense_detail(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    grouping: str = Query("month"),
):
    """Income/expense by period and top-level category with hierarchy."""
    trunc = {"month": "month", "quarter": "quarter", "year": "year"}.get(grouping, "month")
    query = f"""
    WITH RECURSIVE CategoryHierarchy AS (
        SELECT Categories_Id, Categories_Name::TEXT AS Full_Path, Categories_Name::TEXT AS top_name,
               Categories_Type::TEXT AS Categories_Type, Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name, ch.top_name,
               c.Categories_Type::TEXT, c.Categories_Id_Parent
        FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
    )
    SELECT
        date_trunc('{trunc}', t.Date)::date AS period,
        COALESCE(cat.top_name, 'Uncategorized') AS top_category,
        COALESCE(cat.Full_Path, 'Uncategorized') AS category,
        COALESCE(cat.Categories_Type, 'Uncategorized') AS cat_type,
        SUM(CASE WHEN cat.Categories_Type IN ('Expense','Tax') THEN -COALESCE(s.Amount, t.Total_Amount)
                 WHEN cat.Categories_Type IN ('Income','Interest') THEN COALESCE(s.Amount, t.Total_Amount)
                 ELSE ABS(COALESCE(s.Amount, t.Total_Amount)) END) AS total
    FROM Transactions t
    LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
    LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
    JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start_date)s AND %(end_date)s
      AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
      AND t.accounts_id_target IS NULL
    GROUP BY 1, 2, 3, 4
    ORDER BY period ASC, total DESC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": start_date, "end_date": end_date})
    return _df_to_list(df)


@router.get("/dividends")
def get_dividends(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    account_ids: Optional[str] = Query(None),
):
    """Dividend income received (from Investments with action=Dividend/DivX). account_ids (comma-separated, an Account Preset) limits it to those accounts."""
    acct = _acct_clause(_parse_account_ids(account_ids if isinstance(account_ids, str) else None, scoped=False), "i.Accounts_Id")   # called from Python, the default is a Query
    query = """
    SELECT
        i.Date::text AS date,
        s.Securities_Name AS security,
        s.Ticker AS ticker,
        a.Accounts_Name AS account,
        i.Total_Amount_AccCur AS amount,
        c2.Currencies_ShortName AS currency,
        COALESCE(
            (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=c2.Currencies_Id ORDER BY Date DESC LIMIT 1), 1
        ) AS fx_rate,
        i.Total_Amount_AccCur * COALESCE(
            (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=c2.Currencies_Id ORDER BY Date DESC LIMIT 1), 1
        ) AS amount_eur
    FROM Investments i
    JOIN Securities s ON i.Securities_Id = s.Securities_Id
    JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
    JOIN Currencies c2 ON a.Currencies_Id = c2.Currencies_Id
    WHERE i.Action IN ('Dividend','IntInc','Reinvest','MiscInc','RtrnCap')
      AND i.Total_Amount_AccCur > 0
      AND i.Date BETWEEN %(start_date)s AND %(end_date)s{acct}
    ORDER BY i.Date DESC
    """.replace("{acct}", acct)
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": start_date, "end_date": end_date})
    return _df_to_list(df)


# ── Dividend & Interest Income Tracker ─────────────────────────────────────────
@router.get("/dividends-tracker")
def get_dividends_tracker(
    period: str = Query("YTD"),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    account_ids: Optional[str] = Query(None),
):
    """Monthly dividend/interest income with FIFO cost basis & annualised YOC per security. account_ids (comma-separated, an Account Preset)
    limits the income, and the buys and sells its cost basis is built from, to those accounts."""
    from datetime import date as _date, timedelta as _td

    today = _date.today()
    period_days = {"1 Year": 365, "2 Years": 730, "3 Years": 1095, "5 Years": 1825}

    if period == "Custom":
        sd = _date.fromisoformat(start_date) if start_date else today - _td(days=365)
        ed = _date.fromisoformat(end_date) if end_date else today
    elif period == "All Time":
        sd, ed = _date(1900, 1, 1), today
    elif period == "YTD":
        sd, ed = _date(today.year, 1, 1), today
    elif period == "Previous Year":
        sd, ed = _date(today.year - 1, 1, 1), _date(today.year - 1, 12, 31)
    elif period in period_days:
        sd, ed = today - _td(days=period_days[period]), today
    else:
        sd, ed = _date(today.year, 1, 1), today

    period_label = {
        "All Time": "All Time", "Custom": "Custom",
        "YTD": f"YTD {today.year}",
        "Previous Year": str(today.year - 1),
    }.get(period, f"Last {period}")

    query = """
        WITH fx AS (
            SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
            FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
        ),
        income AS (
            SELECT
                i.Date,
                DATE_TRUNC('month', i.Date)::date AS month,
                i.Securities_Id,
                s.Securities_Name,
                s.Securities_Type,
                a.Accounts_Id,
                a.Accounts_Name,
                a.Currencies_Id,
                SUM(
                    CASE WHEN i.Action = 'MiscExp'
                    THEN -i.Total_Amount_AccCur * COALESCE(fx.FX_Rate, 1)
                    ELSE  i.Total_Amount_AccCur * COALESCE(fx.FX_Rate, 1)
                    END
                ) AS income_eur,
                i.Action
            FROM Investments i
            JOIN Securities s ON i.Securities_Id = s.Securities_Id
            JOIN Accounts   a ON i.Accounts_Id   = a.Accounts_Id
            LEFT JOIN fx      ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE i.Action IN ('Dividend','IntInc','Reinvest','RtrnCap')
              AND i.Date BETWEEN %(start_date)s AND %(end_date)s /*ACCT_I*/
            GROUP BY i.Date, i.Securities_Id, s.Securities_Name, s.Securities_Type,
                     a.Accounts_Id, a.Accounts_Name, a.Currencies_Id, i.Action
        )
        SELECT
            i.Date AS date,
            i.month,
            i.Securities_Id AS securities_id,
            i.Securities_Name AS securities_name,
            i.Securities_Type AS securities_type,
            i.Accounts_Id AS accounts_id,
            i.Accounts_Name AS accounts_name,
            i.Action AS action,
            ROUND(i.income_eur::numeric, 2) AS income_eur,
            ROUND(COALESCE(fc.cost_eur, 0)::numeric, 2) AS cost_basis_eur,
            fc.position_start_date
        FROM income i
        CROSS JOIN LATERAL (
            WITH buys AS (
                SELECT
                    b.Date AS buy_date,
                    b.Quantity AS buy_qty,
                    ABS(b.Total_Amount_AccCur) * COALESCE(fx2.FX_Rate, 1) / NULLIF(b.Quantity, 0) AS cost_per_unit_eur,
                    SUM(b.Quantity) OVER (ORDER BY b.Date, b.Investments_Id) AS running_buy_qty
                FROM Investments b
                JOIN  Accounts a2 ON b.Accounts_Id      = a2.Accounts_Id
                LEFT JOIN fx fx2  ON fx2.Currencies_Id_1 = a2.Currencies_Id
                WHERE b.Securities_Id = i.Securities_Id
                  AND (
                      b.Action IN ('Buy','ShrIn','Vest')
                      OR (b.Action = 'Reinvest' AND i.Securities_Type NOT IN ('CD','Bond'))
                  )
                  AND b.Date    <= i.Date
                  AND b.Quantity > 0 /*ACCT_B*/
            ),
            sells AS (
                SELECT COALESCE(SUM(s.Quantity), 0) AS total_sell_qty
                FROM Investments s
                WHERE s.Securities_Id = i.Securities_Id
                  AND s.Action IN ('Sell','ShrOut','Expire')
                  AND s.Date     < i.Date /*ACCT_S*/
            ),
            fifo AS (
                SELECT
                    b.buy_date,
                    GREATEST(0.0, LEAST(b.buy_qty, b.running_buy_qty - s.total_sell_qty)) AS remaining_qty,
                    GREATEST(0.0, LEAST(b.buy_qty, b.running_buy_qty - s.total_sell_qty)) * b.cost_per_unit_eur AS lot_cost
                FROM buys b CROSS JOIN sells s
            )
            SELECT
                COALESCE(SUM(lot_cost), 0) AS cost_eur,
                MIN(CASE WHEN remaining_qty > 0 THEN buy_date END) AS position_start_date
            FROM fifo
        ) AS fc
        ORDER BY i.Date DESC, i.income_eur DESC
    """
    acct_ids = _parse_account_ids(account_ids)
    query = (query.replace("/*ACCT_I*/", _acct_clause(acct_ids, "i.Accounts_Id")).replace("/*ACCT_B*/", _acct_clause(acct_ids, "b.Accounts_Id"))
             .replace("/*ACCT_S*/", _acct_clause(acct_ids, "s.Accounts_Id")))
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": str(sd), "end_date": str(ed)})

    if df.empty:
        return {"period_label": period_label, "monthly": [], "by_security": [],
                "by_type": [], "detail": [], "summary": {}}

    df["month"] = pd.to_datetime(df["month"])
    df["date"] = pd.to_datetime(df["date"])
    df["position_start_date"] = pd.to_datetime(df["position_start_date"])

    df = df[df["cost_basis_eur"] > 0].copy()
    if df.empty:
        return {"period_label": period_label, "monthly": [], "by_security": [],
                "by_type": [], "detail": [], "summary": {}}

    period_months = {"1 Year": 12, "2 Years": 24, "3 Years": 36, "5 Years": 60, "Previous Year": 12}
    if period in period_months:
        max_span_days = (period_months[period] - 1) * 365.25 / 12
    elif period in ("Custom", "YTD"):
        custom_months = (ed - sd).days / (365.25 / 12)
        max_span_days = max(custom_months - 1, 0) * 365.25 / 12
    else:
        max_span_days = None

    if max_span_days is not None:
        last_per_sec = df.groupby("securities_name")["date"].transform("max")
        df = df[(last_per_sec - df["date"]).dt.days <= max_span_days].copy()
        if df.empty:
            return {"period_label": period_label, "monthly": [], "by_security": [],
                    "by_type": [], "detail": [], "summary": {}}

    monthly = df.groupby("month")["income_eur"].sum().reset_index().sort_values("month")

    df_sorted = df.sort_values(["securities_name", "date"])

    def _wtd_cost(g):
        abs_inc = g["income_eur"].abs()
        total_w = abs_inc.sum()
        if total_w == 0:
            return g["cost_basis_eur"].iloc[-1]
        return (g["cost_basis_eur"] * abs_inc).sum() / total_w

    rows = []
    for (sec_name, sec_type), g in df_sorted.groupby(["securities_name", "securities_type"]):
        rows.append({
            "securities_id": g["securities_id"].iloc[0],
            "securities_name": sec_name,
            "securities_type": sec_type,
            "period_income_eur": g["income_eur"].sum(),
            "cost_basis_eur": _wtd_cost(g),
            "position_start_date": g["position_start_date"].min(),
            "last_income_date": g["date"].max(),
        })
    df_t12 = pd.DataFrame(rows).sort_values("period_income_eur", ascending=False)

    ann_days_map = {"1 Year": 365, "2 Years": 730, "3 Years": 1095, "5 Years": 1825, "Previous Year": 365}
    if period == "All Time":
        base_ann_days = None  # computed per-security below
    elif period in ann_days_map:
        base_ann_days = ann_days_map[period]
    else:
        base_ann_days = max((ed - sd).days, 1)

    with get_db() as conn2:
        df_sec_meta = pd.read_sql("""
            SELECT Securities_Name, Dividend_Yield AS fwd_yield_pct,
                   Ex_Dividend_Date AS ex_div_date, Dividend_Frequency AS div_frequency
            FROM Securities
            WHERE Dividend_Yield IS NOT NULL OR Ex_Dividend_Date IS NOT NULL OR Dividend_Frequency IS NOT NULL
        """, conn2)
        # All Time: how long each security was held, from its first purchase to today, or to the last sale when none is left
        held_days: dict = {}
        if period == "All Time":
            cur2 = conn2.cursor()
            cur2.execute("""
                SELECT i.Securities_Id,
                       CASE WHEN EXISTS (SELECT 1 FROM Holdings h WHERE h.Securities_Id = i.Securities_Id
                                           AND ABS(h.Quantity) > 0.000001 /*ACCT_H*/) THEN CURRENT_DATE
                            ELSE COALESCE(MAX(i.Date) FILTER (WHERE i.Action IN ('Sell','ShrOut','Expire')), MAX(i.Date)) END
                       - COALESCE(MIN(i.Date) FILTER (WHERE i.Action IN ('Buy','ShrIn','Vest')), MIN(i.Date))
                FROM Investments i
                WHERE i.Securities_Id = ANY(%s) /*ACCT_I*/
                GROUP BY i.Securities_Id
            """.replace("/*ACCT_H*/", _acct_clause(acct_ids, "h.Accounts_Id")).replace("/*ACCT_I*/", _acct_clause(acct_ids, "i.Accounts_Id")),
                         ([int(x) for x in df_t12["securities_id"].unique()],))
            held_days = {a: int(d or 0) for a, d in cur2.fetchall()}

    if not df_sec_meta.empty:
        df_sec_meta.columns = df_sec_meta.columns.str.lower()
        df_t12 = df_t12.merge(df_sec_meta, on="securities_name", how="left")
    else:
        df_t12["fwd_yield_pct"] = None
        df_t12["ex_div_date"] = None
        df_t12["div_frequency"] = None

    # Map frequency to minimum annualization denominator (days per full cycle)
    _freq_min_days = {"Annual": 365, "Semi-Annual": 182, "Quarterly": 91, "Monthly": 30}

    def _ann_days_for_row(row):
        if base_ann_days is None:
            # All Time: the time it was held, never less than a year, so one payment soon after buying is not scaled up
            return max(held_days.get(int(row["securities_id"]), 0), 365)
        freq_floor = _freq_min_days.get(row.get("div_frequency"), 0)
        return max(base_ann_days, freq_floor)

    ann_days_series = df_t12.apply(_ann_days_for_row, axis=1)

    df_t12["yoc_pct"] = (
        df_t12["period_income_eur"] / df_t12["cost_basis_eur"].replace(0, float("nan"))
        * 100 * 365 / ann_days_series
    ).fillna(0)

    total_income = float(df_t12["period_income_eur"].sum())
    # weighted by cost, as on the Forecast view: a position of one euro does not count as much as one of thousands
    yoc_positive = df_t12[df_t12["yoc_pct"] > 0]
    avg_yoc = float((yoc_positive["yoc_pct"] * yoc_positive["cost_basis_eur"]).sum() / yoc_positive["cost_basis_eur"].sum()) if not yoc_positive.empty else None

    by_type = (
        df_t12.groupby("securities_type")["period_income_eur"].sum()
        .reset_index().sort_values("period_income_eur", ascending=False)
    )

    # Inclusive month count spanned by the period (e.g. Jan-Jul = 7), matching the
    # number of bars shown in the monthly chart, not just the months that had income.
    # All Time has no start of its own: it counts from the first income, not from 1900.
    m_from = df["date"].min() if period == "All Time" else sd
    months_in_period = max((ed.year - m_from.year) * 12 + (ed.month - m_from.month) + 1, 1)

    summary = {
        "total_income_eur": round(total_income, 2),
        "securities_paying": len(df_t12),
        "avg_yoc_pct": round(avg_yoc, 4) if avg_yoc is not None else None,
        "avg_monthly_income_eur": round(total_income / months_in_period, 2),
    }

    disp_cols = ["securities_id", "securities_name", "securities_type", "period_income_eur", "cost_basis_eur",
                 "yoc_pct", "fwd_yield_pct", "ex_div_date", "div_frequency"]
    detail_cols = ["date", "month", "securities_id", "securities_name", "accounts_id", "accounts_name", "action", "income_eur"]

    return {
        "period_label": period_label,
        "monthly": _df_to_list(monthly),
        "by_security": _df_to_list(df_t12[disp_cols]),
        "by_type": _df_to_list(by_type),
        "detail": _df_to_list(df_sorted[detail_cols]),
        "summary": summary,
    }


# ── Dividend Forecast ───────────────────────────────────────────────────────────
# ── Shared dividend projection (Dividend Tracker → Forecast and the Cash Flow Forecast) ─────────
# One implementation, so the two reports can't drift apart. A query using it selects, per held
# security, the columns in _DIV_HIST_COLS next to the provider's (dividend_rate, dividend_yield,
# dividend_frequency, ex_dividend_date, dividend_pay_date), last_ex_date, total_qty, fx_rate,
# market_value_eur and trailing_12m_income_eur; it needs the CTE price_latest (Securities_Id, Close).
_DIV_HIST_CTES = """
        div_ttm AS (   -- the security's own dividends of the last 12 months, per share (security currency)
            SELECT Securities_Id, SUM(Amount) AS ttm_per_share, COUNT(*) AS ttm_payments
            FROM Securities_Dividends
            WHERE Ex_Date > CURRENT_DATE - INTERVAL '1 year' AND Ex_Date <= CURRENT_DATE AND Amount IS NOT NULL
            GROUP BY Securities_Id
        ),
        div_span AS (  -- how far back the history goes: a payment count means something only over a full year
            SELECT Securities_Id, MIN(Ex_Date) AS first_ex_date FROM Securities_Dividends GROUP BY Securities_Id
        ),
        isin_freq AS ( -- the frequency the provider gives another listing of the same security (same ISIN)
            SELECT ISIN, MAX(Dividend_Frequency) AS isin_frequency FROM Securities
            WHERE NULLIF(TRIM(ISIN), '') IS NOT NULL AND NULLIF(TRIM(Dividend_Frequency), '') IS NOT NULL
            GROUP BY ISIN
        )"""
_DIV_HIST_COLS = """dt.ttm_per_share, dt.ttm_payments, dsp.first_ex_date, isf.isin_frequency, s.Dividend_Paid_As AS dividend_paid_as,
            CASE WHEN pl.Close > 0 THEN dt.ttm_per_share / pl.Close * 100 END AS calc_yield"""
_DIV_HIST_JOINS = """LEFT JOIN div_ttm dt ON dt.Securities_Id = s.Securities_Id
        LEFT JOIN div_span dsp ON dsp.Securities_Id = s.Securities_Id
        LEFT JOIN isin_freq isf ON isf.ISIN = s.ISIN"""
_DIV_FREQ_PPY = {"monthly": 12, "quarterly": 4, "semi-annual": 2, "bi-annual": 2, "annual": 1, "yearly": 1}


def _div_ppy(freq_str) -> int:
    if not freq_str or (isinstance(freq_str, float) and pd.isna(freq_str)):
        return 4
    return _DIV_FREQ_PPY.get(str(freq_str).strip().lower(), 4)


def _div_add_months(d, n: int):
    import calendar as _cal
    m = d.month + n
    y = d.year + (m - 1) // 12
    m = (m - 1) % 12 + 1
    return d.replace(year=y, month=m, day=min(d.day, _cal.monthrange(y, m)[1]))


def _load_declared_dividends(conn) -> dict:
    """Dividends already in a security's history but not paid yet, by security id, oldest first."""
    df = pd.read_sql("""
        SELECT Securities_Id AS securities_id, Ex_Date AS ex_date, Pay_Date AS pay_date, Amount AS amount, Paid_As AS paid_as
        FROM Securities_Dividends
        WHERE COALESCE(Pay_Date, Ex_Date) > CURRENT_DATE AND Amount > 0
        ORDER BY Ex_Date
    """, conn)
    out: dict = {}
    for d in df.itertuples():
        out.setdefault(int(d.securities_id), []).append(d)
    return out


def _load_dividend_context(conn) -> tuple[dict, dict]:
    """Past ex-dates by security (to tell regular payers from irregular ones) and Interactive Brokers' open dividend
    accruals by security (database/upcoming_dividends.py) — the same sources the Dividend Payment alerts use."""
    df = pd.read_sql("SELECT Securities_Id AS securities_id, Ex_Date AS ex_date, Pay_Date AS pay_date FROM Securities_Dividends", conn)
    hist: dict = {}
    lags: dict = {}
    today = _dt.date.today()
    for d in df.itertuples():
        ex = pd.Timestamp(d.ex_date).date()
        if ex <= today:
            hist.setdefault(int(d.securities_id), []).append(ex)
        if pd.notna(d.pay_date) and 1 <= (pd.Timestamp(d.pay_date).date() - ex).days <= 90:
            lags.setdefault(int(d.securities_id), []).append((pd.Timestamp(d.pay_date).date() - ex).days)
    # the usual ex-date → pay date gap of each security, from its dividends with both dates (the alerts use the same)
    hist["_lag"] = {k: sorted(v)[len(v) // 2] for k, v in lags.items()}
    try:
        from database.upcoming_dividends import ib_dividend_accruals
        acc = ib_dividend_accruals()
    except Exception as e:
        logging.warning(f"IB dividend accruals unavailable: {e}")
        acc = {}
    return hist, acc


def _project_security_dividends(r, declared: list, today, horizon_end, history: Optional[list] = None,
                                accruals: Optional[list] = None, lag_hint: Optional[int] = None) -> Optional[dict]:
    """Annual amount (EUR), frequency and the expected payments up to horizon_end for one held security.
    Annual: provider Dividend Rate → provider yield → the security's own last 12 months of dividends ×
    shares held → own 12-month dividend income. Frequency: provider → past year's payment count when the
    history covers a full year → another listing of the same ISIN → Quarterly assumed. Dividends already
    declared (in the history, not paid yet) come first at their own amount and dates; the following
    payments are projected from the last of them. Each payment says whether it comes as new units instead
    of cash ("units"): a declared dividend's own Paid As, else the security's Dividend_Paid_As.
    None when there is nothing to project."""
    from datetime import timedelta as _td

    def _num(v, default=0.0):
        try:
            f = float(v)
            return default if pd.isna(f) else f
        except Exception:
            return default

    mv, qty = _num(r.get("market_value_eur")), _num(r.get("total_qty"))
    fx = _num(r.get("fx_rate"), 1.0)
    dr, dy = r.get("dividend_rate"), r.get("dividend_yield")
    t12, ttm_ps = _num(r.get("trailing_12m_income_eur")), _num(r.get("ttm_per_share"))

    if pd.notna(dr) and float(dr) > 0 and qty > 0:
        annual, method = float(dr) * qty * fx, "Dividend Rate"     # dr in security currency
    elif pd.notna(dy) and float(dy) > 0 and mv > 0:
        annual, method = mv * float(dy) / 100, "Fwd Yield"
    elif ttm_ps > 0 and qty > 0:
        annual, method = ttm_ps * qty * fx, "Dividend History"   # calculated
    elif t12 > 0:
        annual, method = t12, "Trailing 12m"
    else:
        return None
    if annual <= 0:
        return None
    yield_calculated = not (pd.notna(dy) and float(dy) > 0) and pd.notna(r.get("calc_yield"))
    if yield_calculated:
        dy = float(r["calc_yield"])

    freq = r.get("dividend_frequency")
    if not freq or (isinstance(freq, float) and pd.isna(freq)):
        freq = None
        first = r.get("first_ex_date")
        if pd.notna(first) and pd.Timestamp(first).date() <= today - _td(days=330):
            n = int(_num(r.get("ttm_payments")))
            freq = {1: "Annual", 2: "Semi-Annual", 3: "Quarterly", 4: "Quarterly", 12: "Monthly"}.get(n) or (
                "Monthly" if n >= 10 else None)
        if not freq and isinstance(r.get("isin_frequency"), str):
            freq = r["isin_frequency"]
    ppy = _div_ppy(freq)
    per_pmt = annual / ppy

    raw_ex, raw_pay = r.get("ex_dividend_date"), r.get("dividend_pay_date")
    provider_ex = pd.Timestamp(raw_ex).date() if pd.notna(raw_ex) else None
    # Interactive Brokers' accruals (after the ex-date: IB's own pay date and rate) beat a Dividends-tab row of the same ex-date
    from types import SimpleNamespace as _NS
    declared = [_NS(ex_date=d.ex_date, pay_date=d.pay_date, amount=d.amount, paid_as=getattr(d, "paid_as", None),
                    source="announced" if pd.notna(d.pay_date) else "ex_date") for d in (declared or [])]
    for a in accruals or []:
        if not a.get("gross_rate"):
            continue
        declared = [d for d in declared if not (a.get("ex_date") and pd.Timestamp(d.ex_date).date() == a["ex_date"])]
        declared.append(_NS(ex_date=pd.Timestamp(a.get("ex_date") or a["pay_date"]), pay_date=pd.Timestamp(a["pay_date"]),
                            amount=a["gross_rate"], paid_as=None, source="broker"))
    declared.sort(key=lambda d: pd.Timestamp(d.ex_date))
    ex_anchor = raw_ex if pd.notna(raw_ex) else r.get("last_ex_date")
    if declared:
        # a declared dividend is the best anchor there is; its ex→pay gap beats the provider's dates
        # (which can be stale, or give the ex-date twice)
        last = declared[-1]
        raw_ex = ex_anchor = pd.Timestamp(last.ex_date)
        if pd.notna(last.pay_date):
            raw_pay = pd.Timestamp(last.pay_date)

    # The pay date is a usable anchor only a plausible lag after the ex-date: some sources return
    # stale pay dates (seen: decades back) that would project into unrelated months.
    lag = None
    if pd.notna(raw_ex) and pd.notna(raw_pay):
        cand = (pd.Timestamp(raw_pay).date() - pd.Timestamp(raw_ex).date()).days
        if 1 <= cand <= 90:          # a pay date equal to the ex-date is the ex-date given twice, not a pay date
            lag = cand
    if lag is None and lag_hint:
        lag = int(lag_hint)

    def _dates(anchor):
        interval = max(round(12 / ppy), 1)
        try:
            d = pd.Timestamp(anchor).date() if anchor is not None and not (isinstance(anchor, float) and pd.isna(anchor)) else today
        except Exception:
            d = today
        while d <= today:
            d = _div_add_months(d, interval)
        out = []
        while d <= horizon_end:
            out.append(d)
            d = _div_add_months(d, interval)
        return out

    # each pay date is its ex-date plus the usual gap (stepping the pay date by months on its own drifts a day or two
    # from that, and from the Dividend Payment alerts)
    ex_dates = _dates(ex_anchor)
    pay_dates = [e + _td(days=lag or 0) for e in ex_dates]
    pay_dates = [p for p in pay_dates if p <= horizon_end] if pay_dates else pay_dates
    ex_dates = ex_dates[:len(pay_dates)]
    amounts = [per_pmt] * len(pay_dates)
    sec_units = r.get("dividend_paid_as") == "Units"
    units = [sec_units] * len(pay_dates)
    # a projected ex-date that is the provider's announced next ex-date is "ex_date"; the rest are only expected
    sources = ["ex_date" if (provider_ex and e == provider_ex and provider_ex > today) else "expected" for e in ex_dates]
    if declared:
        lag_d = _td(days=lag or 0)
        dec = [(pd.Timestamp(d.ex_date).date(),
                pd.Timestamp(d.pay_date).date() if pd.notna(d.pay_date) else pd.Timestamp(d.ex_date).date() + lag_d,
                float(d.amount) * qty * fx) for d in declared]
        proj = [(e, p) for e, p in zip(ex_dates, pay_dates) if e > dec[-1][0] and p > dec[-1][1]]
        ex_dates  = [e for e, _, _ in dec] + [e for e, _ in proj]
        pay_dates = [p for _, p, _ in dec] + [p for _, p in proj]
        amounts   = [a for _, _, a in dec] + [per_pmt] * len(proj)
        units     = [(d.paid_as == "Units") if d.paid_as in ("Cash", "Units") else sec_units for d in declared] + [sec_units] * len(proj)
        sources   = [d.source for d in declared] + ["ex_date" if (provider_ex and e == provider_ex and provider_ex > today) else "expected"
                                                    for e, _ in proj]
    # Regular payer: its ex-dates of the last three years kept to the frequency. An irregular one's projected
    # payments still count in the yearly and period totals, but their dates are only a guess.
    from database.upcoming_dividends import keeps_rhythm
    past = list(history or []) + ([provider_ex] if provider_ex and provider_ex <= today else [])
    regular = keeps_rhythm(past, max(round(12 / ppy), 1), today)
    return {
        "annual": annual, "method": method, "per_pmt": per_pmt, "ppy": ppy,
        "frequency": str(freq) if freq else "Quarterly (assumed)",
        "dividend_yield": float(dy) if pd.notna(dy) else None, "yield_calculated": bool(yield_calculated),
        "raw_ex": raw_ex, "raw_pay": raw_pay, "lag": lag, "declared": bool(declared),
        "ex_dates": ex_dates, "pay_dates": pay_dates, "amounts": amounts, "units": units,
        "paid_as_units": sec_units, "sources": sources, "regular": regular,
    }


@router.get("/dividends-forecast")
def get_dividends_forecast(period: str = Query("12m", pattern="^(eoy|6m|12m)$"), account_ids: Optional[str] = Query(None)):
    """Projected dividend income for currently-held dividend-paying securities, over
    a selectable horizon: to end of this calendar year, the next 6 months, or the
    next 12 months (default, matches the original always-12-month behaviour). account_ids
    (comma-separated, an Account Preset) limits the holdings and the trailing income to those accounts."""
    import calendar as _cal
    from datetime import date as _date, timedelta as _timedelta

    today = _date.today()

    def _add_months(d: _date, n: int) -> _date:
        m = d.month + n
        y = d.year + (m - 1) // 12
        m = (m - 1) % 12 + 1
        return d.replace(year=y, month=m, day=min(d.day, _cal.monthrange(y, m)[1]))

    if period == "eoy":
        cutoff_date = _date(today.year, 12, 31)
    elif period == "6m":
        cutoff_date = _add_months(today, 6)
    else:
        cutoff_date = _add_months(today, 12)

    query = """
        WITH fx_latest AS (
            SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
            FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
        ),
        price_latest AS (
            SELECT DISTINCT ON (Securities_Id) Securities_Id, Close
            FROM Historical_Prices ORDER BY Securities_Id, Date DESC
        ),
        holdings_agg AS (
            SELECT h.Securities_Id,
                SUM(h.Quantity) AS total_qty,
                SUM(h.Quantity * COALESCE(h.Fifo_Avg_Cost_EUR, h.Fifo_Avg_Price * COALESCE(fx.FX_Rate, 1), 0)) AS cost_basis_eur
            FROM Holdings h
            JOIN Accounts a ON h.Accounts_Id = a.Accounts_Id
            LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE h.Quantity > 0 /*ACCT_H*/
            GROUP BY h.Securities_Id
        ),
        last_div AS (
            SELECT DISTINCT ON (Securities_Id)
                Securities_Id, Ex_Date AS last_ex_date, Amount AS last_amount
            FROM Securities_Dividends ORDER BY Securities_Id, Ex_Date DESC
        ),
        trailing_income AS (
            SELECT i.Securities_Id,
                SUM(i.Total_Amount_AccCur * COALESCE(fx.FX_Rate, 1)) AS trailing_12m_income_eur
            FROM Investments i
            JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
            LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE i.Action IN ('Dividend','IntInc','Reinvest')
              AND i.Date >= CURRENT_DATE - INTERVAL '12 months' /*ACCT_I*/
            GROUP BY i.Securities_Id
        ),
        """ + _DIV_HIST_CTES + """
        SELECT s.Securities_Id AS securities_id, s.Securities_Name AS securities_name,
            s.Securities_Type AS securities_type,
            ha.total_qty, ha.cost_basis_eur,
            ROUND((ha.total_qty * COALESCE(pl.Close, 0) * COALESCE(fx2.FX_Rate, 1))::numeric, 2) AS market_value_eur,
            COALESCE(fx2.FX_Rate, 1) AS fx_rate,
            s.Dividend_Yield AS dividend_yield, s.Dividend_Rate AS dividend_rate,
            s.Ex_Dividend_Date AS ex_dividend_date, s.Dividend_Pay_Date AS dividend_pay_date,
            s.Dividend_Frequency AS dividend_frequency,
            ld.last_ex_date, ld.last_amount,
            COALESCE(ti.trailing_12m_income_eur, 0) AS trailing_12m_income_eur,
            """ + _DIV_HIST_COLS + """
        FROM Securities s
        JOIN holdings_agg ha ON ha.Securities_Id = s.Securities_Id
        LEFT JOIN price_latest pl  ON pl.Securities_Id  = s.Securities_Id
        LEFT JOIN fx_latest    fx2 ON fx2.Currencies_Id_1 = s.Currencies_Id
        LEFT JOIN last_div     ld  ON ld.Securities_Id  = s.Securities_Id
        LEFT JOIN trailing_income ti ON ti.Securities_Id = s.Securities_Id
        """ + _DIV_HIST_JOINS + """
        WHERE (s.Dividend_Yield IS NOT NULL OR s.Dividend_Rate IS NOT NULL OR ti.trailing_12m_income_eur > 0 OR dt.ttm_per_share > 0)
        ORDER BY s.Securities_Name
    """
    acct_ids = _parse_account_ids(account_ids)
    query = query.replace("/*ACCT_H*/", _acct_clause(acct_ids, "h.Accounts_Id")).replace("/*ACCT_I*/", _acct_clause(acct_ids, "i.Accounts_Id"))
    with get_db() as conn:
        df = pd.read_sql(query, conn)
        declared = _load_declared_dividends(conn)
        div_hist, div_acc = _load_dividend_context(conn)

    if df.empty:
        return {"summary": {}, "monthly_forecast": [], "by_security": [], "upcoming": []}

    rows = []
    # a full 13-month lookahead whatever the period, so "next expected" still shows a date that falls
    # outside a short period; the period-bounded lists drive the in-period total and table
    horizon = _div_add_months(today, 13)
    for _, r in df.iterrows():
        sid_ = int(r["securities_id"])
        pj = _project_security_dividends(r, declared.get(sid_, []), today, horizon, div_hist.get(sid_), div_acc.get(sid_), div_hist["_lag"].get(sid_))
        if pj is None:
            continue
        mv, cost, qty = _fnum(r.get("market_value_eur")), _fnum(r.get("cost_basis_eur")), _fnum(r.get("total_qty"))
        next_ex_dates, next_pay_dates, next_amounts = pj["ex_dates"], pj["pay_dates"], pj["amounts"]
        raw_ex, raw_pay, _lag = pj["raw_ex"], pj["raw_pay"], pj["lag"]
        ex_dates  = [d for d in next_ex_dates if d <= cutoff_date]
        in_period = [(d, a) for d, a in zip(next_pay_dates, next_amounts) if d <= cutoff_date]
        pay_dates = [d for d, _ in in_period]
        units_in_period = [u for d, u in zip(next_pay_dates, pj["units"]) if d <= cutoff_date]

        rows.append({
            "securities_id":            int(r["securities_id"]),
            "securities_name":          str(r["securities_name"]),
            "securities_type":          str(r["securities_type"]),
            "total_qty":                round(qty, 4),
            "market_value_eur":         round(mv, 2),
            "cost_basis_eur":           round(cost, 2),
            "annual_forecast_eur":      round(pj["annual"], 2),
            "period_forecast_eur":      round(sum(a for _, a in in_period), 2),
            "per_payment_eur":          round(next_amounts[0] if next_amounts else pj["per_pmt"], 2),   # the next payment (a declared one at its own amount)
            "declared":                 pj["declared"],
            "next_source":              pj["sources"][0] if pj["sources"] else None,   # broker | announced | ex_date | expected
            "regular":                  pj["regular"],
            # paid in new units instead of cash: still income here, but no cash (the Cash Flow Forecast leaves it out)
            "next_paid_in_units":       bool(pj["units"][0]) if pj["units"] else pj["paid_as_units"],
            "period_units_eur":         round(sum(a for (_, a), u in zip(in_period, units_in_period) if u), 2),
            "payments_per_year":        pj["ppy"],
            "frequency":                pj["frequency"],
            "method":                   pj["method"],
            "dividend_yield":           pj["dividend_yield"],
            "yield_calculated":         pj["yield_calculated"],
            "next_expected_ex_date":    str(next_ex_dates[0])  if next_ex_dates  else None,
            "next_expected_pay_date":   str(next_pay_dates[0]) if next_pay_dates else None,
            "last_known_ex_date":       str(pd.Timestamp(raw_ex).date())  if pd.notna(raw_ex)  else None,
            "last_known_pay_date":      str(pd.Timestamp(raw_pay).date()) if pd.notna(raw_pay) else None,
            "pay_lag_days":             _lag if _lag else None,
            "_ex_dates":                [str(d) for d in ex_dates],
            "_pay_dates":               [str(d) for d in pay_dates],
            "_pay_amounts":             [a for _, a in in_period],
            "_amounts_full":            next_amounts,
            "_units_full":              pj["units"],
            "_sources_full":            pj["sources"],
            # Full 13-month lookahead, independent of the selected period — backs
            # "Upcoming payments (next 3 months)", which stays a fixed near-term
            # view regardless of whether the broader forecast period is EOY/6m/12m.
            "_ex_dates_full":           [str(d) for d in next_ex_dates],
            "_pay_dates_full":          [str(d) for d in next_pay_dates],
        })

    if not rows:
        return {"summary": {}, "monthly_forecast": [], "by_security": [], "upcoming": [], "period": period}

    # Portfolio Yield-on-Cost is a standard *annualized* metric — computed from
    # every forecastable holding's full run-rate/cost basis regardless of which
    # period is selected, so it doesn't swing based on how short a window you pick.
    total_annual  = sum(r["annual_forecast_eur"] for r in rows)
    total_cost    = sum(r["cost_basis_eur"] for r in rows)
    portfolio_yoc = (total_annual / total_cost * 100) if total_cost > 0 else 0

    # The headline figure and monthly chart, in contrast, are bounded to the
    # selected period — the sum of actual projected payments landing within it
    # (respecting each security's real payment dates/frequency), not a naive
    # pro-rata slice of the annual rate.
    total_period  = sum(r["period_forecast_eur"] for r in rows)
    months_in_period = max(1, round((cutoff_date - today).days / 30.44))
    total_monthly = total_period / months_in_period

    monthly_map: dict = {}
    for r in rows:
        for d, a in zip(r["_pay_dates"], r["_pay_amounts"]):
            key = str(_date.fromisoformat(d).replace(day=1))
            monthly_map[key] = round(monthly_map.get(key, 0) + a, 2)
    monthly_forecast = sorted(
        [{"month": k, "income_eur": v} for k, v in monthly_map.items()],
        key=lambda x: x["month"]
    )

    # "Upcoming payments" is always a fixed 3-month near-term look-ahead,
    # independent of the broader EOY/6m/12m period selector — uses the full
    # 13-month date lists rather than the period-bounded ones above.
    cutoff_3m = str(_add_months(today, 3))
    upcoming: list = []
    for r in rows:
        for ex_d, pay_d, amt, un, src in zip(r["_ex_dates_full"], r["_pay_dates_full"], r["_amounts_full"], r["_units_full"], r["_sources_full"]):
            if src == "expected" and not r["regular"]:
                continue     # an irregular payer's projected date is a guess: listed only once announced (as the alerts do)
            if ex_d <= cutoff_3m:
                upcoming.append({
                    "ex_date":         ex_d,
                    "pay_date":        pay_d,
                    "securities_name": r["securities_name"],
                    "per_payment_eur": round(amt, 2),
                    "paid_in_units":   bool(un),
                    "source":          src,
                    "pay_date_known":  src in ("broker", "announced") or (src != "expected" and r["pay_lag_days"] is not None),
                    "frequency":       r["frequency"],
                    "method":          r["method"],
                })
    upcoming.sort(key=lambda x: x["ex_date"])

    # The by-security table is scoped to the selected period: only securities
    # with at least one projected payment inside it are shown (an annual payer
    # due in March isn't relevant to an EOY forecast made in October), ranked
    # by how much of that period's total each contributes.
    by_security = sorted(
        [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows if r["_pay_dates"]],
        key=lambda x: x["period_forecast_eur"], reverse=True
    )

    return {
        "period": period,
        "summary": {
            "total_period_eur":  round(total_period, 2),
            "total_annual_eur":  round(total_annual, 2),
            "total_monthly_eur": round(total_monthly, 2),
            "total_period_units_eur": round(sum(r["period_units_eur"] for r in rows), 2),   # of which paid in units, not cash
            "securities_count":  len(by_security),
            "portfolio_yoc_pct": round(portfolio_yoc, 2),
        },
        "monthly_forecast": monthly_forecast,
        "by_security":      by_security,
        "upcoming":         upcoming,
    }


# ── Dividend Income Recommendations ────────────────────────────────────────────
@router.get("/dividend-recommendations")
def get_dividend_recommendations():
    """Score and rank securities in the database for passive income potential.

    5-factor composite score (0–100):
      Yield (35%) · Sharpe (25%) · Consistency (25%) · Analyst (10%) · 5yr Growth (5%)
    """

    query = """
        WITH fx_latest AS (
            SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
            FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
        ),
        price_latest AS (
            SELECT DISTINCT ON (Securities_Id) Securities_Id, Close
            FROM Historical_Prices ORDER BY Securities_Id, Date DESC
        ),
        holdings_agg AS (
            SELECT h.Securities_Id,
                SUM(h.Quantity) AS total_qty,
                SUM(h.Quantity * COALESCE(h.Fifo_Avg_Cost_EUR,
                    h.Fifo_Avg_Price * COALESCE(fx.FX_Rate, 1), 0)) AS cost_basis_eur
            FROM Holdings h
            JOIN Accounts a ON h.Accounts_Id = a.Accounts_Id
            LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE h.Quantity > 0
            GROUP BY h.Securities_Id
        ),
        trailing_income AS (
            SELECT i.Securities_Id,
                SUM(i.Total_Amount_AccCur * COALESCE(fx.FX_Rate, 1)) AS trailing_12m_income_eur
            FROM Investments i
            JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
            LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE i.Action IN ('Dividend', 'IntInc', 'Reinvest')
              AND i.Date >= CURRENT_DATE - INTERVAL '12 months'
            GROUP BY i.Securities_Id
        ),
        sharpe_data AS (
            SELECT Securities_Id,
                COUNT(*) AS price_days,
                ROUND(((AVG(daily_r) * 252 - 0.03) / NULLIF(STDDEV(daily_r) * SQRT(252), 0))::numeric, 3)
                    AS sharpe_ratio
            FROM (
                SELECT Securities_Id,
                    Close / NULLIF(LAG(Close) OVER (PARTITION BY Securities_Id ORDER BY Date), 0) - 1
                        AS daily_r
                FROM Historical_Prices
                WHERE Date >= CURRENT_DATE - INTERVAL '365 days'
            ) t
            WHERE daily_r IS NOT NULL
            GROUP BY Securities_Id
            HAVING COUNT(*) >= 30
        ),
        div_consistency AS (
            SELECT Securities_Id, COUNT(*) AS div_payments
            FROM Securities_Dividends
            WHERE Ex_Date >= CURRENT_DATE - INTERVAL '3 years'
            GROUP BY Securities_Id
        ),
        -- calculated from the dividend history, used where the provider gives no yield / 5-year average
        div_ttm AS (
            SELECT Securities_Id, SUM(Amount) AS ttm_per_share
            FROM Securities_Dividends
            WHERE Ex_Date > CURRENT_DATE - INTERVAL '1 year' AND Amount IS NOT NULL
            GROUP BY Securities_Id
        ),
        div_year AS (
            SELECT Securities_Id, EXTRACT(YEAR FROM Ex_Date)::int AS yr, SUM(Amount) AS amt
            FROM Securities_Dividends
            WHERE Ex_Date >= date_trunc('year', CURRENT_DATE) - INTERVAL '5 years'
              AND Ex_Date <  date_trunc('year', CURRENT_DATE) AND Amount IS NOT NULL
            GROUP BY 1, 2
        ),
        price_year AS (
            SELECT Securities_Id, EXTRACT(YEAR FROM Date)::int AS yr, AVG(Close) AS avg_close
            FROM Historical_Prices
            WHERE Date >= date_trunc('year', CURRENT_DATE) - INTERVAL '5 years'
              AND Date <  date_trunc('year', CURRENT_DATE) AND Close > 0
            GROUP BY 1, 2
        ),
        div_5y AS (
            SELECT dy.Securities_Id, AVG(dy.amt / py.avg_close * 100) AS calc_five_year_yield
            FROM div_year dy JOIN price_year py ON py.Securities_Id = dy.Securities_Id AND py.yr = dy.yr
            GROUP BY dy.Securities_Id
        )
        SELECT
            s.Securities_Id            AS securities_id,
            s.Securities_Name          AS securities_name,
            s.Securities_Type          AS securities_type,
            COALESCE(NULLIF(TRIM(s.Sector), ''), NULL) AS sector,
            s.Dividend_Yield           AS dividend_yield,
            s.Five_Year_Avg_Yield      AS five_year_avg_yield,
            s.Dividend_Frequency       AS dividend_frequency,
            LOWER(s.Analyst_Rating)    AS analyst_rating,
            s.Analyst_Target_Price     AS analyst_target_price,
            COALESCE(pl.Close, 0) * COALESCE(fx2.FX_Rate, 1) AS current_price_eur,
            ha.total_qty,
            ha.cost_basis_eur,
            ROUND((COALESCE(ha.total_qty, 0) * COALESCE(pl.Close, 0) * COALESCE(fx2.FX_Rate, 1))::numeric, 2)
                AS market_value_eur,
            sd.sharpe_ratio,
            sd.price_days,
            COALESCE(dc.div_payments, 0) AS div_payments,
            COALESCE(ti.trailing_12m_income_eur, 0) AS trailing_12m_income_eur,
            CASE WHEN pl.Close > 0 THEN dt.ttm_per_share / pl.Close * 100 END AS calc_yield,
            d5.calc_five_year_yield
        FROM Securities s
        LEFT JOIN holdings_agg ha   ON ha.Securities_Id = s.Securities_Id
        LEFT JOIN price_latest pl   ON pl.Securities_Id = s.Securities_Id
        LEFT JOIN fx_latest    fx2  ON fx2.Currencies_Id_1 = s.Currencies_Id
        LEFT JOIN sharpe_data  sd   ON sd.Securities_Id = s.Securities_Id
        LEFT JOIN div_consistency dc ON dc.Securities_Id = s.Securities_Id
        LEFT JOIN trailing_income ti ON ti.Securities_Id = s.Securities_Id
        LEFT JOIN div_ttm dt ON dt.Securities_Id = s.Securities_Id
        LEFT JOIN div_5y  d5 ON d5.Securities_Id = s.Securities_Id
        WHERE (s.Dividend_Yield IS NOT NULL OR s.Dividend_Rate IS NOT NULL
               OR ti.trailing_12m_income_eur > 0 OR dc.div_payments > 0)
        ORDER BY s.Securities_Name
    """

    with get_db() as conn:
        df = pd.read_sql(query, conn)

    if df.empty:
        return []

    def _sf(v):
        try:
            f = float(v)
            return None if pd.isna(f) else f
        except Exception:
            return None

    def _ff(v, d=0.0):
        return _sf(v) or d

    _ANALYST_SCORE = {
        "strong_buy": 100, "buy": 75, "outperform": 75,
        "hold": 50, "neutral": 50, "market_perform": 50,
        "underperform": 25, "sell": 0, "strong_sell": 0,
    }

    rows = []
    for _, r in df.iterrows():
        dy      = _ff(r.get("dividend_yield"))
        t12     = _ff(r.get("trailing_12m_income_eur"))
        mv      = _ff(r.get("market_value_eur"))
        cost    = _ff(r.get("cost_basis_eur"))
        qty     = _ff(r.get("total_qty"))
        five_yr = _ff(r.get("five_year_avg_yield"))
        div_pay = int(_ff(r.get("div_payments")))
        sharpe  = _sf(r.get("sharpe_ratio"))
        _ar     = r.get("analyst_rating")
        analyst = (str(_ar).strip().lower() or None) if isinstance(_ar, str) else None   # NULL comes back as NaN: not "nan"
        calc_y  = _ff(r.get("calc_yield"))
        calc_5y = _ff(r.get("calc_five_year_yield"))

        # Effective yield: provider's → last 12 months of the dividend history over the latest close → own income over market value
        if dy > 0:
            eff_yield, yield_src = dy, "provider"
        elif calc_y > 0:
            eff_yield, yield_src = calc_y, "history"
        elif mv > 0 and t12 > 0:
            eff_yield, yield_src = t12 / mv * 100, "income"
        else:
            eff_yield, yield_src = 0, None
        five_yr_calc = five_yr <= 0 and calc_5y > 0
        if five_yr_calc:
            five_yr = calc_5y

        if eff_yield <= 0 and div_pay == 0:
            continue  # no dividend signal at all

        # ── Factor scores (0–100) ─────────────────────────────────────────────
        # Yield: 0%→0, 8%+→100 (cap at 8% to avoid trap yields skewing ranking)
        yield_score = min(eff_yield / 8.0 * 100, 100)

        # Sharpe: maps [-0.5, 2.0] → [0, 100]
        sharpe_score = max(min((sharpe + 0.5) / 2.5 * 100, 100), 0) if sharpe is not None else None

        # Consistency: quarterly payer over 3yr = 12 payments = 100
        consistency_score = min(div_pay / 12.0 * 100, 100)

        # 5yr growth: current yield above 5yr avg signals rising dividends
        if five_yr > 0 and eff_yield > 0:
            growth_score = min(max(eff_yield / five_yr * 50, 0), 100)
        else:
            growth_score = None

        # Analyst signal
        analyst_score = _ANALYST_SCORE.get(analyst) if analyst else None

        # Weighted composite (re-normalise across available components)
        _components = {
            "yield":       (yield_score,      0.35),
            "consistency": (consistency_score, 0.25),
        }
        if sharpe_score  is not None: _components["sharpe"]  = (sharpe_score,  0.25)
        if growth_score  is not None: _components["growth"]  = (growth_score,  0.05)
        if analyst_score is not None: _components["analyst"] = (analyst_score, 0.10)

        total_w   = sum(w for _, w in _components.values())
        composite = sum(s * w for s, w in _components.values()) / total_w if total_w else 0

        # ── Tags ──────────────────────────────────────────────────────────────
        tags: list[str] = []
        if eff_yield >= 4:           tags.append("High Yield")
        if consistency_score >= 70:  tags.append("Consistent")
        if sharpe is not None and sharpe >= 0.8: tags.append("Good Sharpe")
        if five_yr > 0 and eff_yield > five_yr:  tags.append("Yield Growing")
        if analyst_score is not None and analyst_score >= 75: tags.append("Analyst: Buy")

        freq = r.get("dividend_frequency")
        freq_str = str(freq) if freq is not None and not (isinstance(freq, float) and pd.isna(freq)) else None

        rows.append({
            "securities_id":       int(r["securities_id"]),
            "securities_name":     str(r["securities_name"]),
            "securities_type":     str(r["securities_type"]),
            "sector":              str(r["sector"]) if r.get("sector") and not (isinstance(r["sector"], float) and pd.isna(r["sector"])) else None,
            "effective_yield_pct": round(eff_yield, 2),
            "five_year_avg_yield": round(five_yr, 2) if five_yr > 0 else None,
            "yield_source":        yield_src,          # provider | history | income: anything but provider is calculated
            "five_year_calculated": five_yr_calc,
            "dividend_frequency":  freq_str,
            "analyst_rating":      analyst or None,
            "analyst_target_eur":  round(float(r["analyst_target_price"]) * _ff(r.get("current_price_eur"), 1) / _ff(r.get("current_price_eur"), 1), 2) if _sf(r.get("analyst_target_price")) else None,
            "sharpe_ratio":        round(sharpe, 2) if sharpe is not None else None,
            "price_days":          int(_ff(r.get("price_days"))) if r.get("price_days") is not None else None,
            "div_payments_3yr":    div_pay,
            "trailing_12m_eur":    round(t12, 2),
            "market_value_eur":    round(mv, 2) if mv > 0 else None,
            "cost_basis_eur":      round(cost, 2) if cost > 0 else None,
            "is_held":             qty > 0,
            "yield_score":         round(yield_score, 1),
            "sharpe_score":        round(sharpe_score, 1) if sharpe_score is not None else None,
            "consistency_score":   round(consistency_score, 1),
            "growth_score":        round(growth_score, 1) if growth_score is not None else None,
            "analyst_score":       analyst_score,
            "composite_score":     round(composite, 1),
            "tags":                tags,
        })

    rows.sort(key=lambda x: x["composite_score"], reverse=True)
    return rows


def _get_all_inv_txns_for_gains(conn) -> pd.DataFrame:
    """All buy/sell investment transactions with EUR amounts for FIFO/LIFO lot matching.

    Excludes future-dated rows (i.Date <= CURRENT_DATE) — a Sell captured ahead of
    its actual trade date shouldn't show up as an already-realized gain, and letting
    it into the lot walk would also skew the cost basis carried into later, genuinely-
    realized sales. Same principle as update_holdings() in database/crud.py and P&L's
    own cash-flow windows (get_pnl/get_pnl_period)."""
    query = """
        WITH txn_with_eur AS (
            SELECT
                i.Investments_Id,
                i.Securities_Id,
                i.Accounts_Id,
                i.Date,
                i.Action,
                i.Instrument_Type,
                ABS(COALESCE(i.Quantity, 0)) AS quantity,
                i.Price_Per_Share,
                CASE
                    -- The linked cash row is in its own account's currency (a GBP cash account, say), so it needs that currency's rate of the day.
                    WHEN i.Transactions_Id IS NOT NULL AND t_cash.Total_Amount IS NOT NULL
                        THEN ABS(t_cash.Total_Amount) * COALESCE(fx_cash.FX_Rate, 1.0)
                    WHEN i.Total_Amount_AccCur IS NOT NULL AND i.Total_Amount_AccCur != 0
                        THEN CASE WHEN c.Currencies_ShortName != 'EUR'
                            THEN ABS(i.Total_Amount_AccCur) * COALESCE(
                                (SELECT fx.FX_Rate FROM Historical_FX fx
                                 WHERE fx.Currencies_Id_1 = c.Currencies_Id
                                   AND fx.Date <= i.Date
                                 ORDER BY fx.Date DESC LIMIT 1), 1.0)
                            ELSE ABS(i.Total_Amount_AccCur)
                        END
                    -- Total_Amount_AccCur missing/zero (e.g. a same-day sell+rebuy cost-basis
                    -- reset with no recorded cash amount) — fall back to price*qty*FX_Rate
                    -- rather than dropping the row, which would silently distort later lot
                    -- matching (a skipped buy/sell shifts which lots later sells consume).
                    ELSE ABS(i.Price_Per_Share) * ABS(COALESCE(i.Quantity, 0)) * COALESCE(i.FX_Rate, 1.0)
                         * CASE WHEN c.Currencies_ShortName != 'EUR' THEN COALESCE(
                                (SELECT fx.FX_Rate FROM Historical_FX fx
                                 WHERE fx.Currencies_Id_1 = c.Currencies_Id
                                   AND fx.Date <= i.Date
                                 ORDER BY fx.Date DESC LIMIT 1), 1.0) ELSE 1.0 END
                END AS amount_eur
            FROM Investments i
            JOIN Accounts   ai  ON ai.Accounts_Id = i.Accounts_Id
            -- Total_Amount_AccCur is in the investment account's currency, not the security's: a USD share in a EUR account is already in EUR.
            JOIN Currencies c   ON c.Currencies_Id = ai.Currencies_Id
            LEFT JOIN Transactions t_cash ON t_cash.Transactions_Id = i.Transactions_Id
            LEFT JOIN Accounts a_cash ON a_cash.Accounts_Id = t_cash.Accounts_Id
            LEFT JOIN LATERAL (SELECT fx.FX_Rate FROM Historical_FX fx
                               WHERE fx.Currencies_Id_1 = a_cash.Currencies_Id AND fx.Date <= i.Date
                               ORDER BY fx.Date DESC LIMIT 1) fx_cash ON TRUE
            WHERE i.Action IN ('Buy','Sell','Reinvest','ShrIn','ShrOut','Expire','CashIn','CashOut')
              AND i.Date <= CURRENT_DATE
        )
        SELECT
            te.*,
            s.Securities_Name                  AS securities_name,
            a.Accounts_Name                    AS account_name,
            -- Instrument-type override takes precedence over security-level Is_Tax_Exempt
            CASE WHEN ito.Tax_Category_Override IS NOT NULL THEN FALSE
                 ELSE COALESCE(s.Is_Tax_Exempt, FALSE) END          AS is_tax_exempt,
            s.Securities_Type                                        AS securities_type,
            COALESCE(ito.Tax_Category_Override, s.Tax_Category)     AS tax_category,
            tcr.Gains_Taxable                                        AS gains_taxable,
            tcr.Gains_Rate                                           AS gains_rate,
            tcr.Gains_Tax_Code                                       AS gains_tax_code
        FROM txn_with_eur te
        JOIN Securities s ON s.Securities_Id = te.Securities_Id
        JOIN Accounts   a ON a.Accounts_Id   = te.Accounts_Id
        LEFT JOIN Instrument_Type_Tax_Override ito ON ito.Instrument_Type = te.Instrument_Type::text
        LEFT JOIN Tax_Category_Rules           tcr ON tcr.Tax_Category = COALESCE(ito.Tax_Category_Override, s.Tax_Category)
        WHERE COALESCE(tcr.Show_In_Capital_Gains, TRUE) = TRUE
        ORDER BY te.Securities_Id, te.Accounts_Id, te.Date, te.Investments_Id
    """
    df = pd.read_sql(query, conn)
    if not df.empty:
        df['date'] = pd.to_datetime(df['date'])
    return df


def _compute_lot_gains(df_all: pd.DataFrame, tax_year: int, method: str = 'FIFO', detail: bool = False) -> pd.DataFrame:
    """FIFO or LIFO lot matching.

    Tracks both long lots and short lots per (security, account). A sell first
    closes long lots (recognised now); any quantity left over opens/extends a
    short position instead of being treated as free profit — the previous
    version simply stopped once the lot queue ran dry, but still used the
    *full* sale amount as proceeds against only the partially-matched cost
    basis, silently inflating gains for any account that ever sold short (e.g.
    margin/CFD accounts). A buy mirrors this: it first covers outstanding
    short lots (recognised now, gain = the original short-sale proceeds minus
    this cover's cost) before any leftover opens a new long lot. Ordinary
    long-only accounts are numerically unaffected.

    detail=True adds a `lots` column: for each gain row, the lots the sale used (when and where they were acquired, how, how much of each and what it cost).
    """
    from collections import deque
    BUY_ACTIONS  = {'Buy', 'Reinvest', 'ShrIn', 'CashIn'}
    SELL_ACTIONS = {'Sell', 'Expire', 'ShrOut', 'CashOut'}
    is_lifo = (method == 'LIFO')
    results = []

    for (sec_id, acc_id), grp in df_all.groupby(['securities_id', 'accounts_id'], sort=False):
        long_lots: deque = deque()
        short_lots: deque = deque()

        grp_sorted = grp.sort_values(['date', 'investments_id']).reset_index(drop=True)

        # Saxo (confirmed live, and reportedly automatic on its side) occasionally merges
        # several open tax lots into one by recording a same-day Sell immediately followed
        # by a Buy of the identical quantity, both linked to a real Cash Register
        # transaction with Total_Amount = 0 — no real disposal happened, it's a lot-
        # consolidation bookkeeping entry, not a trade. Taking it at face value as a real
        # Sell+Buy would wipe out the position's actual cost basis (the Sell closes it for
        # €0 proceeds — a fabricated full loss) and open a brand-new zero-cost lot (the
        # Buy), which then overstates every later sale's taxable gain by drawing on that
        # phantom zero-cost lot first under FIFO/LIFO. Detected by that same signature —
        # zero recorded amount on both legs, which this function's own price*qty*FX
        # fallback (see get_capital_gains_raw's query) never produces on its own, only a
        # real linked zero-amount transaction does — and skipped entirely: the original
        # lot(s) stay in the queue completely untouched, preserving both their real cost
        # basis and their real acquisition date (and so their long/short-term holding
        # period) for every sale that follows.
        merge_pair_idx: set = set()
        for i in range(len(grp_sorted) - 1):
            r1, r2 = grp_sorted.iloc[i], grp_sorted.iloc[i + 1]
            a1 = float(r1['amount_eur']) if pd.notna(r1['amount_eur']) else 0.0
            a2 = float(r2['amount_eur']) if pd.notna(r2['amount_eur']) else 0.0
            if (r1['action'] == 'Sell' and r2['action'] == 'Buy'
                    and r1['date'] == r2['date']
                    and abs(float(r1['quantity']) - float(r2['quantity'])) < 1e-9
                    and a1 == 0.0 and a2 == 0.0):
                merge_pair_idx.add(i)
                merge_pair_idx.add(i + 1)

        def make_row(row, date, action, qty, proceeds, cost, first_date):
            days_held = (date - first_date).days if first_date else 0
            results.append({
                'securities_id':   sec_id,
                'security':        row['securities_name'],
                'ticker':          None,
                'accounts_id':     int(row['accounts_id']),
                'account':         row['account_name'],
                'date':            date.date().isoformat(),
                'action':          action,
                'quantity':        qty,
                'sell_price':      row.get('price_per_share'),
                'avg_cost':        cost / qty if qty > 1e-9 else None,
                'proceeds_eur':    proceeds,
                'cost_eur':        cost,
                'gain_loss_eur':   proceeds - cost,
                'holding_type':    'Long-term' if days_held >= 365 else 'Short-term',
                'is_tax_exempt':   bool(row.get('is_tax_exempt', False)),
                'instrument_type': row.get('instrument_type'),
                'securities_type': row.get('securities_type'),
                'tax_category':    row.get('tax_category'),
                'gains_taxable':   bool(row['gains_taxable']) if pd.notna(row.get('gains_taxable')) else None,
                'gains_rate':      float(row['gains_rate']) if pd.notna(row.get('gains_rate')) else None,
                'gains_tax_code':  row.get('gains_tax_code') if pd.notna(row.get('gains_tax_code')) else None,
            })

        for idx, row in grp_sorted.iterrows():
            if idx in merge_pair_idx:
                continue
            action = row['action']
            qty    = float(row['quantity'])   if pd.notna(row['quantity'])   else 0.0
            amount = float(row['amount_eur']) if pd.notna(row['amount_eur']) else 0.0
            date = row['date']
            if qty <= 1e-9:
                continue
            cost_ps = amount / qty

            if action in BUY_ACTIONS:
                remaining = qty
                cover_cost, cover_proceeds, cover_qty, first_short_date = 0.0, 0.0, 0.0, None
                while remaining > 1e-9 and short_lots:
                    lot = short_lots[-1] if is_lifo else short_lots[0]
                    if first_short_date is None:
                        first_short_date = lot['date']
                    consumed = min(lot['qty'], remaining)
                    cover_proceeds += consumed * lot['cost_ps']  # what the short sale originally received
                    cover_cost     += consumed * cost_ps         # what covering it now costs
                    cover_qty      += consumed
                    lot['qty']     -= consumed
                    remaining      -= consumed
                    if lot['qty'] < 1e-9:
                        (short_lots.pop() if is_lifo else short_lots.popleft())
                if cover_qty > 1e-9 and date.year == tax_year:
                    make_row(row, date, action, cover_qty, cover_proceeds, cover_cost, first_short_date)
                if remaining > 1e-9:
                    long_lots.append({'date': date, 'qty': remaining, 'cost_ps': cost_ps, 'action': action, 'account': row.get('account_name')})

            elif action in SELL_ACTIONS:
                remaining = qty
                close_cost, close_proceeds, close_qty, first_buy_date = 0.0, 0.0, 0.0, None
                pieces = []
                while remaining > 1e-9 and long_lots:
                    lot = long_lots[-1] if is_lifo else long_lots[0]
                    if first_buy_date is None:
                        first_buy_date = lot['date']
                    consumed = min(lot['qty'], remaining)
                    close_cost     += consumed * lot['cost_ps']
                    close_proceeds += consumed * cost_ps
                    close_qty      += consumed
                    if detail:
                        pieces.append({'date': lot['date'].date().isoformat(), 'quantity': consumed, 'cost_eur': consumed * lot['cost_ps'],
                                       'action': lot.get('action'), 'account': lot.get('account')})
                    lot['qty']     -= consumed
                    remaining      -= consumed
                    if lot['qty'] < 1e-9:
                        (long_lots.pop() if is_lifo else long_lots.popleft())
                if close_qty > 1e-9 and date.year == tax_year:
                    make_row(row, date, action, close_qty, close_proceeds, close_cost, first_buy_date)
                    if detail:
                        results[-1]['lots'] = pieces
                        results[-1]['sell_account'] = row.get('account_name')
                if remaining > 1e-9:
                    short_lots.append({'date': date, 'qty': remaining, 'cost_ps': cost_ps})

    cols = ['securities_id','security','ticker','accounts_id','account','date','action','quantity',
            'sell_price','avg_cost','proceeds_eur','cost_eur','gain_loss_eur',
            'holding_type','is_tax_exempt','instrument_type','securities_type',
            'tax_category','gains_taxable','gains_rate','gains_tax_code']
    if detail:
        cols = cols + ['lots', 'sell_account']
    return pd.DataFrame(results, columns=cols) if results else pd.DataFrame(columns=cols)


def _compute_wac_gains(df_all: pd.DataFrame, tax_year: int) -> pd.DataFrame:
    """Weighted-Average-Cost gains, using a single running average per position.

    Maintains one (qty, avg_cost) pair per (security, account) for the long
    side and one for the short side. A buy blends into the long average (or
    first covers any outstanding short at that short's own average cost); a
    sell is costed at the current long average — which does NOT change as a
    result of the sell, only the quantity shrinks — (or opens/extends a short
    position at the sale's own average price if oversold). The average resets
    only when the corresponding quantity hits exactly zero.

    The previous implementation recomputed an average from every buy since
    the last time the position was fully flat, which double-counted buy
    quantity/value already consumed by an earlier partial sell within the
    same still-open episode, overstating cost basis on later sells in that
    episode. This version tracks the position continuously instead.
    """
    BUY_ACTIONS  = {'Buy', 'Reinvest', 'ShrIn', 'CashIn'}
    SELL_ACTIONS = {'Sell', 'Expire', 'ShrOut', 'CashOut'}
    results = []

    for (sec_id, acc_id), grp in df_all.groupby(['securities_id', 'accounts_id'], sort=False):
        long_qty, long_avg_cost, long_open_date = 0.0, 0.0, None
        short_qty, short_avg_cost, short_open_date = 0.0, 0.0, None

        grp_sorted = grp.sort_values(['date', 'investments_id']).reset_index(drop=True)

        # Same Saxo lot-consolidation signature handled in _compute_lot_gains: a same-day
        # zero-amount Sell immediately followed by a zero-amount Buy of identical quantity
        # is a broker-side bookkeeping merge, not a real disposal — skip both legs so the
        # average cost and open date carry through untouched.
        merge_pair_idx: set = set()
        for i in range(len(grp_sorted) - 1):
            r1, r2 = grp_sorted.iloc[i], grp_sorted.iloc[i + 1]
            a1 = float(r1['amount_eur']) if pd.notna(r1['amount_eur']) else 0.0
            a2 = float(r2['amount_eur']) if pd.notna(r2['amount_eur']) else 0.0
            if (r1['action'] == 'Sell' and r2['action'] == 'Buy'
                    and r1['date'] == r2['date']
                    and abs(float(r1['quantity']) - float(r2['quantity'])) < 1e-9
                    and a1 == 0.0 and a2 == 0.0):
                merge_pair_idx.add(i)
                merge_pair_idx.add(i + 1)

        def make_row(row, date, action, qty, proceeds, cost, open_date):
            days_held = (date - open_date).days if open_date else 0
            results.append({
                'securities_id':   sec_id,
                'security':        row['securities_name'],
                'ticker':          None,
                'accounts_id':     int(row['accounts_id']),
                'account':         row['account_name'],
                'date':            date.date().isoformat(),
                'action':          action,
                'quantity':        qty,
                'sell_price':      row.get('price_per_share'),
                'avg_cost':        cost / qty if qty > 1e-9 else None,
                'proceeds_eur':    proceeds,
                'cost_eur':        cost,
                'gain_loss_eur':   proceeds - cost,
                'holding_type':    'Long-term' if days_held >= 365 else 'Short-term',
                'is_tax_exempt':   bool(row.get('is_tax_exempt', False)),
                'instrument_type': row.get('instrument_type'),
                'securities_type': row.get('securities_type'),
                'tax_category':    row.get('tax_category'),
                'gains_taxable':   bool(row['gains_taxable']) if pd.notna(row.get('gains_taxable')) else None,
                'gains_rate':      float(row['gains_rate']) if pd.notna(row.get('gains_rate')) else None,
                'gains_tax_code':  row.get('gains_tax_code') if pd.notna(row.get('gains_tax_code')) else None,
            })

        for idx, row in grp_sorted.iterrows():
            if idx in merge_pair_idx:
                continue
            action = row['action']
            qty    = float(row['quantity'])   if pd.notna(row['quantity'])   else 0.0
            amount = float(row['amount_eur']) if pd.notna(row['amount_eur']) else 0.0
            date = row['date']
            if qty <= 1e-9:
                continue
            cost_ps = amount / qty

            if action in BUY_ACTIONS:
                remaining = qty
                if short_qty > 1e-9:
                    cover_qty = min(short_qty, remaining)
                    cover_proceeds = cover_qty * short_avg_cost  # the short sale's original proceeds/share
                    cover_cost     = cover_qty * cost_ps         # cost to cover now
                    if date.year == tax_year:
                        make_row(row, date, action, cover_qty, cover_proceeds, cover_cost, short_open_date)
                    short_qty -= cover_qty
                    remaining -= cover_qty
                    if short_qty < 1e-9:
                        short_qty, short_avg_cost, short_open_date = 0.0, 0.0, None
                if remaining > 1e-9:
                    if long_qty < 1e-9:
                        long_open_date = date
                    new_qty = long_qty + remaining
                    long_avg_cost = (long_qty * long_avg_cost + remaining * cost_ps) / new_qty
                    long_qty = new_qty

            elif action in SELL_ACTIONS:
                remaining = qty
                if long_qty > 1e-9:
                    close_qty = min(long_qty, remaining)
                    close_cost     = close_qty * long_avg_cost   # fixed average — unaffected by this sell
                    close_proceeds = close_qty * cost_ps
                    if date.year == tax_year:
                        make_row(row, date, action, close_qty, close_proceeds, close_cost, long_open_date)
                    long_qty -= close_qty
                    remaining -= close_qty
                    if long_qty < 1e-9:
                        long_qty, long_avg_cost, long_open_date = 0.0, 0.0, None
                if remaining > 1e-9:
                    if short_qty < 1e-9:
                        short_open_date = date
                    new_qty = short_qty + remaining
                    short_avg_cost = (short_qty * short_avg_cost + remaining * cost_ps) / new_qty
                    short_qty = new_qty

    cols = ['securities_id','security','ticker','accounts_id','account','date','action','quantity',
            'sell_price','avg_cost','proceeds_eur','cost_eur','gain_loss_eur',
            'holding_type','is_tax_exempt','instrument_type','securities_type',
            'tax_category','gains_taxable','gains_rate','gains_tax_code']
    return pd.DataFrame(results, columns=cols) if results else pd.DataFrame(columns=cols)


@router.get("/capital-gains")
def get_capital_gains(year: int = Query(None), method: str = Query('WAC'), account_ids: Optional[str] = Query(None)):
    """Realized capital gains for a tax year. account_ids (comma-separated, an Account Preset) limits it to those accounts.

    method: WAC (Weighted Average Cost), FIFO, or LIFO.
    - WAC: per-sell WAC using only buys in the current open position (resets after full close).
    - FIFO/LIFO: lot-based matching from first or last purchased lots.
    - Excludes ShrOut (non-taxable corporate action shares-out).
    """
    from datetime import date as _date
    if year is None:
        with get_db() as conn:
            yr_df = pd.read_sql(
                "SELECT EXTRACT(YEAR FROM Date)::int AS yr FROM Investments WHERE Action IN ('Sell','Expire') ORDER BY Date DESC LIMIT 1",
                conn
            )
        year = int(yr_df.iloc[0]["yr"]) if not yr_df.empty else _date.today().year

    with get_db() as conn:
        df_all = _get_all_inv_txns_for_gains(conn)
    _ids = _parse_account_ids(account_ids)
    if _ids and not df_all.empty:
        df_all = df_all[df_all['accounts_id'].isin(_ids)]

    if method.upper() in ('FIFO', 'LIFO'):
        df = _compute_lot_gains(df_all, year, method=method.upper())
        return _df_to_list(df)

    df = _compute_wac_gains(df_all, year)
    return _df_to_list(df)


# ── Crypto tax (Greece) ─────────────────────────────────────────────────────────────────────────────────────
# What Reports -> Investment Tax -> Crypto adds to the Capital Gains tab: all wallets pooled into one FIFO / LIFO queue per coin (Greek tax counts what
# you disposed of, not where it sat), moves between your own wallets taken out, a loss carry-forward over the next five years, the tax at the
# configured rate, the rewards (staking, earn) received, and the figures for the Form E1 codes — the things the TaxApps.gr crypto calculator asks for,
# worked out from the ledger instead of typed in.
CRYPTO_LOSS_YEARS = 5
TRANSFER_QTY_TOLERANCE = 0.03       # an own-wallet transfer arrives a little short of what left: the network fee
TRANSFER_DAYS = 3


def _drop_own_transfers(df: pd.DataFrame) -> tuple[pd.DataFrame, int]:
    """Takes out pairs of ShrOut / ShrIn of the same coin within a few days and of nearly the same quantity — a move between your own wallets, which is
    not a disposal. (A swap is a different coin on each side, so it stays.) Returns the rest and how many pairs were removed."""
    outs, ins = df[df["action"] == "ShrOut"], df[df["action"] == "ShrIn"]
    drop, taken = set(), set()
    for oi, o in outs.sort_values("date").iterrows():
        q = float(o["quantity"] or 0)
        if q <= 0:
            continue
        cand = ins[(ins["securities_id"] == o["securities_id"]) & (~ins.index.isin(taken))
                   & ((ins["date"] - o["date"]).abs() <= pd.Timedelta(days=TRANSFER_DAYS))
                   & (ins["quantity"].astype(float) <= q * 1.0001) & (ins["quantity"].astype(float) >= q * (1 - TRANSFER_QTY_TOLERANCE))]
        if cand.empty:
            continue
        ci = (cand["date"] - o["date"]).abs().idxmin()
        drop.update([oi, ci]); taken.add(ci)
    return df.drop(index=list(drop)), len(drop) // 2


def _progressive_tax(income: float) -> float:
    """Greek income tax on `income` alone, on the scale of the retirement planner's Greek profile (no credit): the rewards taxed as income, as if they were
    the only income — a rough figure, the real one depends on everything else you earned."""
    from database.retirement import GREEK_TAX
    tax, lo = 0.0, 0.0
    for ub, rate in GREEK_TAX["brackets"]:
        hi = float("inf") if ub is None else float(ub)
        tax += rate / 100.0 * max(min(income, hi) - lo, 0.0)
        lo = hi
    return tax


@router.get("/crypto-tax")
def get_crypto_tax(year: int = Query(None), method: str = Query("FIFO"), exemption: float = Query(0.0), rate: Optional[float] = Query(None),
                   account_ids: Optional[str] = Query(None), losses_from: int = Query(0), rewards_income: Optional[bool] = Query(None),
                   exclude_account_ids: Optional[str] = Query(None)):
    """Crypto tax for a year: disposals (FIFO / LIFO over all wallets together), the loss carry-forward, tax due, rewards and the Form E1 figures.
    `rate` defaults to the gains rate of the 'Crypto' tax category; `exemption` is a yearly amount of gain left untaxed (0 unless the law gives one);
    `account_ids` limits it to some accounts (the crypto CFD account, say, can be left out); `losses_from` is the first year whose losses can be carried forward
    (0 = all — crypto gains were not taxed in every year, so losses from before the tax started may not count).
    `rewards_income`: staking / earn rewards are income when received (their value then is taxed as income and is the cost of the coins) — the 'Crypto'
    category's setting unless given; off means they are not taxed on receipt and cost nothing, so the whole value is a gain when sold."""
    from datetime import date as _date
    method = method.upper() if method.upper() in ("FIFO", "LIFO") else "FIFO"
    year = year or _date.today().year
    with get_db() as conn:
        df_all = _get_all_inv_txns_for_gains(conn)
        rules = pd.read_sql("SELECT Gains_Rate, Income_Tax_Rate, Reinvest_Taxable FROM Tax_Category_Rules WHERE Tax_Category = 'Crypto'", conn)
    gains_rate = float(rules["gains_rate"].iloc[0]) if not rules.empty and pd.notna(rules["gains_rate"].iloc[0]) else 15.0
    income_rate = float(rules["income_tax_rate"].iloc[0]) if not rules.empty and pd.notna(rules["income_tax_rate"].iloc[0]) else 15.0
    rate = gains_rate if rate is None else float(rate)
    if rewards_income is None:
        rewards_income = bool(rules["reinvest_taxable"].iloc[0]) if not rules.empty and pd.notna(rules["reinvest_taxable"].iloc[0]) else True

    notes = ["Estimate, not advice: it does not replace the tax return. Check the rules and the E1 codes with your accountant or the AADE guidance.",
             "Crypto-to-crypto swaps and spending crypto are treated as disposals, as the TaxApps.gr calculator does; sources disagree about swaps."]
    empty = {"year": year, "method": method, "rate": rate, "exemption": exemption, "income_rate": income_rate, "accounts": [], "summary": {}, "years": [],
             "disposals": [], "rewards": {"total": 0.0, "rows": []}, "e1": [], "notes": notes, "transfers_removed": 0}
    if df_all.empty:
        return empty
    is_crypto = (df_all["securities_type"].astype(str) == "Crypto") | (df_all["tax_category"].astype(str) == "Crypto")
    crypto = df_all[is_crypto].copy()
    if crypto.empty:
        return empty
    accounts = [{"id": int(i), "name": str(n), "rows": int(c)} for (i, n), c in crypto.groupby(["accounts_id", "account_name"]).size().items()]
    ids = _parse_account_ids(account_ids)
    if ids:
        crypto = crypto[crypto["accounts_id"].isin(ids)]
    skip = _parse_account_ids(exclude_account_ids, scoped=False)
    if skip:
        crypto = crypto[~crypto["accounts_id"].isin(skip)]
    crypto, n_transfers = _drop_own_transfers(crypto)
    pooled = crypto.copy()
    pooled["accounts_id"] = 0                      # one queue per coin across wallets; each row keeps its account's name for display
    if not rewards_income:
        pooled.loc[pooled["action"] == "Reinvest", "amount_eur"] = 0.0

    first_year = int(pooled["date"].dt.year.min()) if not pooled.empty else year
    results = {}
    disposals = []
    for y in range(first_year, year + 1):
        g = _compute_lot_gains(pooled, y, method=method, detail=(y == year))
        results[y] = float(g["gain_loss_eur"].sum()) if not g.empty else 0.0
        if y == year and not g.empty:
            for r in g.sort_values("date").to_dict("records"):
                lots = [{**l, "quantity": float(l["quantity"]), "cost_eur": round(float(l["cost_eur"]), 2),
                         "how": {"Buy": "Bought", "Reinvest": "Reward (staking / earn)", "ShrIn": "Received (swap or transfer in)", "CashIn": "Cash in"}.get(l["action"], l["action"])}
                        for l in (r.get("lots") or [])]
                disposals.append({"date": r["date"], "security": r["security"], "account": r.get("sell_account"), "lots": lots[:200], "lots_total": len(lots),
                                  "kind": "Swap (coin sold for another)" if r["action"] == "ShrOut" else "Sale", "quantity": float(r["quantity"]), "proceeds_eur": round(float(r["proceeds_eur"]), 2), "cost_eur": round(float(r["cost_eur"]), 2),
                                  "gain_loss_eur": round(float(r["gain_loss_eur"]), 2), "holding_type": r["holding_type"]})

    pools: list[list[float]] = []                  # [loss year, remaining]
    years = []
    for y in range(first_year, year + 1):
        pools = [pl for pl in pools if y - pl[0] <= CRYPTO_LOSS_YEARS and pl[1] > 0.005]
        res, used = results[y], 0.0
        if res > 0:
            left = res
            for pl in pools:                       # the oldest loss first
                take = min(pl[1], left); pl[1] -= take; left -= take; used += take
            after_losses = left
        else:
            after_losses = 0.0
            if res < 0 and y >= losses_from:
                pools.append([y, -res])
        taxable = max(after_losses - max(exemption, 0.0), 0.0)
        years.append({"year": y, "result": round(res, 2), "losses_used": round(used, 2), "taxable": round(taxable, 2), "tax": round(taxable * rate / 100.0, 2),
                      "losses_available": round(sum(pl[1] for pl in pools), 2),
                      "loss_years": [{"year": int(pl[0]), "remaining": round(pl[1], 2), "expires": int(pl[0]) + CRYPTO_LOSS_YEARS} for pl in pools if pl[1] > 0.005]})
    cur = years[-1] if years else {"year": year, "result": 0.0, "losses_used": 0.0, "taxable": 0.0, "tax": 0.0, "losses_available": 0.0, "loss_years": []}

    yr = crypto[crypto["date"].dt.year == year]
    purchases = float(yr[yr["action"] == "Buy"]["amount_eur"].sum())
    rw = yr[yr["action"] == "Reinvest"]
    rewards_rows = [{"security": str(n), "quantity": float(g["quantity"].sum()), "value_eur": round(float(g["amount_eur"].sum()), 2), "payments": int(len(g))}
                    for n, g in rw.groupby("securities_name")]      # `crypto`, not `pooled`: the value when received is shown whether or not it is taxed then
    rewards_rows.sort(key=lambda r: -r["value_eur"])
    rewards_total = round(sum(r["value_eur"] for r in rewards_rows), 2)
    proceeds = round(sum(d["proceeds_eur"] for d in disposals), 2)
    cost = round(sum(d["cost_eur"] for d in disposals), 2)
    e1 = [
        {"codes": "743 – 744", "label": "Amount spent purchasing crypto in the year", "amount": round(purchases, 2)},
        {"codes": "865 – 866", "label": "Capital gain from sales (after losses brought forward)", "amount": cur["taxable"]},
        {"codes": "781 – 782", "label": "Return of invested capital — the cost of what was sold, not taxed again", "amount": cost},
    ]
    return {
        "year": year, "method": method, "rate": rate, "exemption": exemption, "income_rate": income_rate, "accounts": accounts, "transfers_removed": n_transfers,
        "summary": {"disposals": len(disposals), "proceeds_eur": proceeds, "cost_eur": cost, "result_eur": cur["result"], "losses_used_eur": cur["losses_used"],
                    "taxable_eur": cur["taxable"], "tax_eur": cur["tax"], "losses_available_eur": cur["losses_available"], "purchases_eur": round(purchases, 2)},
        "years": years, "disposals": disposals,
        "rewards": {"total": rewards_total, "rows": rewards_rows, "taxable": bool(rewards_income),
                    "tax_at_rate": round(rewards_total * income_rate / 100.0, 2) if rewards_income else 0.0,
                    "tax_progressive": round(_progressive_tax(rewards_total), 2) if rewards_income else 0.0},
        "e1": e1, "notes": notes,
    }


# ── Tax return summary ───────────────────────────────────────────────────────────────────────────────────
def _tl(account, security, date, label, amount, proceeds=None, cost=None, withheld=None) -> dict:
    """One line of what a Tax Report figure is made of (shown account -> security -> line): amount, and where they apply the proceeds / cost / tax withheld."""
    def n(v):
        try:
            v = float(v)
        except (TypeError, ValueError):
            return None
        return None if v != v else round(v, 2)
    return {"account": str(account or "—"), "security": str(security or "—"), "date": str(date or "")[:10], "label": str(label or ""),
            "amount": n(amount) or 0.0, "proceeds": n(proceeds), "cost": n(cost), "withheld": n(withheld)}


def _gain_lines(x) -> list[dict]:
    return [_tl(r["account"], r["security"], r["date"], f"{r['action']} {float(r['quantity']):g} @ {float(r['sell_price']):,.4f}" if pd.notna(r.get("sell_price")) else r["action"],
                r["gain_loss_eur"], r["proceeds_eur"], r["cost_eur"]) for r in x.sort_values("date").to_dict("records")]


def _income_lines(x) -> list[dict]:
    return [_tl(r["account_name"], r["securities_name"], r["date"], r["action"], r["amount_eur"], withheld=abs(float(r["tax_amount_eur"])) if pd.notna(r.get("tax_amount_eur")) else None)
            for r in x.sort_values("date").to_dict("records")]


def _source_maps() -> tuple[dict, dict]:
    """(security id -> country, account id -> country of its institution) for the Tax Report: a security's source is where the issuer is registered — its ISIN prefix
    (XS / EU are not countries) — else the Country set on the security (which is also used for exposure), else its issuer's; an account's country comes from its
    institution's BIC (characters 5-6), else its IBAN prefix."""
    with get_db() as conn:
        sec = pd.read_sql("SELECT s.Securities_Id AS sid, s.Country AS c1, s.ISIN AS isin, i.Country AS c3 FROM Securities s LEFT JOIN Issuers i ON i.Issuers_Id = s.Issuer_Id", conn)
        acc = pd.read_sql("SELECT a.Accounts_Id AS aid, i.BIC_Code AS bic, a.IBAN AS iban FROM Accounts a LEFT JOIN Institutions i ON i.Institutions_Id = a.Institutions_Id", conn)
    txt = lambda v: v.strip().upper() if isinstance(v, str) else ""
    def sec_cc(r):
        pre = txt(r["isin"])[:2]
        return (pre if pre and pre not in ("XS", "EU") else "") or txt(r["c1"]) or txt(r["c3"])
    def acc_cc(r):
        return txt(r["bic"])[4:6] or txt(r["iban"])[:2]
    return ({int(r["sid"]): sec_cc(r) for _, r in sec.iterrows()}, {int(r["aid"]): acc_cc(r) for _, r in acc.iterrows()})


SECURITIES_LOSS_YEARS = 5          # a loss on securities (ΚΦΕ art. 42) can be offset against the gains of the next five years (Greece)


def _category_codes() -> dict:
    """The tax-return lines set on each Tax Category (Static Data -> Tax Categories): its gains (home issuer / foreign issuer) and its dividends (home / foreign company)."""
    with get_db() as conn:
        df = pd.read_sql("SELECT tax_category, gains_tax_code, gains_tax_code_foreign, dividend_tax_code, dividend_tax_code_foreign FROM Tax_Category_Rules", conn)
    return {r["tax_category"]: {k: (str(r[k]).strip() or None) if pd.notna(r[k]) else None for k in df.columns if k != "tax_category"} for _, r in df.iterrows()}


def _taxable_results(g: pd.DataFrame, sec_cc: dict, home: str, by_origin: bool) -> list[dict]:
    """One result per tax category (and, where the form asks for it, per origin of the issuer — "domestic" when its country is `home`, else "foreign") from a year's
    capital gains rows, crypto left out: net result, whether the category is taxable (the Capital Gains tab's rule), its rate and the rows."""
    if g is None or g.empty:
        return []
    g = g[(g["tax_category"].astype(str) != "Crypto") & (g["securities_type"].astype(str) != "Crypto")]
    if g.empty:
        return []
    out = []
    for cat, xc in g.groupby(g["tax_category"].fillna("Other")):
        taxable = bool(((xc["gains_taxable"] == True) & (xc["is_tax_exempt"] != True)).any())     # noqa: E712 — same rule as the Capital Gains tab
        rate = float(xc["gains_rate"].dropna().iloc[0]) if xc["gains_rate"].notna().any() else 0.0
        code_cat = xc["gains_tax_code"].dropna().iloc[0] if xc["gains_tax_code"].notna().any() else None
        orgs = pd.Series([("domestic" if sec_cc.get(int(s_), "") == home else "foreign") if (by_origin and taxable and pd.notna(s_)) else "" for s_ in xc["securities_id"]], index=xc.index)      # only taxable gains are declared by origin; exempt ones all go to one line
        for org in sorted(set(orgs)):
            x = xc[orgs == org]
            out.append({"cat": cat, "org": org, "x": x, "net": float(x["gain_loss_eur"].astype(float).sum()), "taxable": taxable, "rate": rate, "code_cat": code_cat,
                        "mixed": len(set(orgs)) > 1})
    return out


def _gains_by_year(years, method: str, account_ids) -> dict:
    """The capital gains rows of each year, computed from one read of the ledger (the Tax Return's loss carry-forward needs the earlier years)."""
    with get_db() as conn:
        df_all = _get_all_inv_txns_for_gains(conn)
    ids = _parse_account_ids(account_ids)
    if ids and not df_all.empty:
        df_all = df_all[df_all["accounts_id"].isin(ids)]
    if df_all.empty:
        return {}
    return {y: (_compute_lot_gains(df_all, y, method=method) if method in ("FIFO", "LIFO") else _compute_wac_gains(df_all, y)) for y in years}


def _carry_pools(results: dict, year: int, years_kept: int = SECURITIES_LOSS_YEARS) -> list[list[float]]:
    """Losses still to offset at the start of `year`: [year of the loss, domestic part, foreign part]. `results` maps each earlier year to its (domestic, foreign)
    net result of the taxable categories. A year's loss is offset against the gains of the following years, the oldest first, for `years_kept` years; the part of
    a loss that is Greek or foreign follows the origin of the losing results."""
    pools: list[list[float]] = []
    for y in range(year - years_kept, year):
        pools = [p for p in pools if y - p[0] <= years_kept and p[1] + p[2] > 0.005]
        rd, rf = results.get(y, (0.0, 0.0))
        net = rd + rf
        if net > 0:
            left = net
            for p in pools:                                    # the oldest loss first
                tot = p[1] + p[2]
                take = min(tot, left)
                p[1], p[2] = p[1] - take * p[1] / tot, p[2] - take * p[2] / tot
                left -= take
        elif net < 0:
            ld, lf = max(-rd, 0.0), max(-rf, 0.0)
            pools.append([y, -net * ld / (ld + lf), -net * lf / (ld + lf)])
    return [p for p in pools if year - p[0] <= years_kept and p[1] + p[2] > 0.005]


@router.get("/tax-return")
def get_tax_return(year: int = Query(None), method: str = Query("FIFO"), account_ids: Optional[str] = Query(None),
                   rewards_income: Optional[bool] = Query(None), crypto_exemption: float = Query(0.0), crypto_rate: Optional[float] = Query(None),
                   crypto_losses_from: int = Query(0), crypto_exclude: Optional[str] = Query(None), securities_losses_from: int = Query(0)):
    """Every figure a tax return needs for a year, gathered from the other tax reports and labelled with the code of the line it goes on (database/tax_return.py:
    the codes follow the Country of Usage). Capital gains by tax category, crypto, dividends, interest and bank interest, and an estimate of the tax. account_ids
    (an Account Preset) limits it to those accounts. The crypto figures follow the Crypto tab's own settings (rewards_income, crypto_exemption, crypto_rate,
    crypto_losses_from, crypto_exclude), which the screen passes along. securities_losses_from is the first year whose losses on securities count towards the
    carry-forward (Greece, 873-874): 0 (not set) shows the losses of the last five years for information only and does not net them in the estimate, because they
    only count if they were declared in those years' returns and a computed old loss (a futures contract closed at 0, say) may not be one. Each figure carries the transactions it is made of (`lines`) and the tax withheld at source
    on them; the withheld tax also has rows of its own, with codes. Estimates only."""
    from datetime import date as _date
    from database.tax_return import country_codes, resolve
    year = year or _date.today().year
    method = method.upper() if method.upper() in ("WAC", "FIFO", "LIFO") else "FIFO"
    setup = country_codes()
    eur = lambda v: round(float(v or 0), 2)
    sections: list[dict] = []
    est_tax = {"gains": 0.0, "crypto": 0.0, "rewards": 0.0, "income": 0.0}

    def row(key, label, amount, detail="", category_code=None, lines=None, info=False, kind=None):
        default = resolve({**setup, "overrides": {}}, key, category_code)
        held = [l_["withheld"] for l_ in (lines or []) if l_.get("withheld") is not None]
        return {"key": key, "label": label, "amount": eur(amount), "detail": detail, "code": resolve(setup, key, category_code), "default": default, "custom": key in setup["overrides"],
                "lines": lines or [], "withheld": round(sum(held), 2) if held else None, "info": info, "kind": kind}

    # 1. capital gains, one row per tax category (crypto has its own section). Where the country's form asks for it (Greece, Table 4Ε) a category with issuers of both origins has one row for
    # each: a Greek issuer's gain goes on 829-830 (with its tax number), a foreign one's on 865-866, losses on 871-872 with the origin chosen. Losses of the last five years that are not
    # yet offset are a figure of their own (873-874), and the tax estimate nets the year's losses and those carried forward.
    rules = setup.get("income") or {}                       # the country's codes for interest by source and by who withheld the tax (Greece: Table 4Δ1); none for other countries
    home, home_name = setup["code"], (setup.get("name") or setup["code"])
    sec_cc, acct_cc = _source_maps() if rules else ({}, {})
    by_origin = bool(rules.get("gain_domestic") and rules.get("gain_foreign"))
    cat_codes = _category_codes()                           # the lines set on each Tax Category come first, the country's built-in ones after
    g = pd.DataFrame(get_capital_gains(year=year, method=method, account_ids=account_ids))
    rows = []
    pos = pos_w = neg = 0.0                                 # taxable categories: positive results, their rate-weighted sum, and the losses
    for gr in _taxable_results(g, sec_cc, home, by_origin):
        cat, org, x, net, taxable, rate = gr["cat"], gr["org"], gr["x"], gr["net"], gr["taxable"], gr["rate"]
        gain = x["gain_loss_eur"].astype(float)
        if taxable:
            if net > 0:
                pos, pos_w = pos + net, pos_w + net * rate
            else:
                neg -= net
        split = gr["mixed"]
        suffix = ":domestic" if split and org == "domestic" else ""
        tag = ((f" (issuer: {home_name})" if org == "domestic" else " (issuer: abroad)") if split else "")
        key = f"gains:{cat}{suffix}" if net >= 0 or not taxable else f"losses:{cat}{suffix}"
        cc_ = cat_codes.get(cat) or {}
        code = None if (taxable and net < 0) else ((cc_.get("gains_tax_code_foreign") or cc_.get("gains_tax_code")) if org == "foreign" else cc_.get("gains_tax_code"))
        if not code and by_origin:
            code = (rules.get(f"gain_{org}") if net >= 0 else None) if taxable else rules.get("gain_exempt")
        code = code or None
        rows.append(row(key, f"{cat}{tag} — net {'gain' if net >= 0 else 'loss'}", net,
                        f"sold for {eur(x['proceeds_eur'].astype(float).sum()):,.2f}, cost {eur(x['cost_eur'].astype(float).sum()):,.2f}, gains {eur(gain[gain > 0].sum()):,.2f}, losses {eur(gain[gain < 0].sum()):,.2f}"
                        + (f"; taxable at {rate:g}%" if taxable else "; gains exempt in this category")
                        + ("; enter the issuer's tax number (ΑΦΜ)" if taxable and by_origin and org == "domestic" and net > 0 else ""), code, _gain_lines(x)))
    carried = []
    if by_origin:
        past = _gains_by_year(range(year - SECURITIES_LOSS_YEARS, year), method.upper(), account_ids)
        results = {}
        for y_, gy in past.items():
            rd = rf = 0.0
            for gr in _taxable_results(gy, sec_cc, home, True):
                if gr["taxable"]:
                    if gr["org"] == "domestic":
                        rd += gr["net"]
                    else:
                        rf += gr["net"]
            results[y_] = (rd, rf)
        counted = securities_losses_from > 0
        carried = _carry_pools({y_: v for y_, v in results.items() if not counted or y_ >= securities_losses_from}, year)
        for org, i_, word in (("domestic", 1, home_name), ("foreign", 2, "abroad")):
            amt = sum(p[i_] for p in carried)
            if amt > 0.004:
                rows.append(row("losses:carried" + (":domestic" if org == "domestic" else ""), f"Losses of earlier years still to offset (issuer: {word})", amt,
                                (f"losses of the last {SECURITIES_LOSS_YEARS} years not yet offset, the oldest first; they are taken off this year's gains when the return is settled"
                                 if counted else f"computed from the last {SECURITIES_LOSS_YEARS} years, for information: not counted until you set the first year whose losses were declared (Losses count from)"),
                                rules.get("loss_carried") or None,
                                [_tl("All accounts", f"Loss of {p[0]}", "", f"still to offset; usable up to {p[0] + SECURITIES_LOSS_YEARS}", p[i_]) for p in carried if p[i_] > 0.004],
                                info=not counted))
    carried_total = sum(p[1] + p[2] for p in carried) if securities_losses_from > 0 else 0.0
    est_tax["gains"] += max(pos - neg - carried_total, 0.0) * ((pos_w / pos) if pos else 0.0) / 100.0
    sections.append({"title": "Capital gains and losses (securities, by tax category)", "rows": rows})

    # 2. crypto
    c = get_crypto_tax(year=year, method="LIFO" if method == "LIFO" else "FIFO", exemption=crypto_exemption, rate=crypto_rate, account_ids=account_ids,
                       losses_from=crypto_losses_from, rewards_income=rewards_income, exclude_account_ids=crypto_exclude)
    cs = c["summary"]
    est_tax["crypto"] += cs.get("tax_eur", 0.0)
    disp = c.get("disposals") or []
    crows = [
        row("crypto:purchases", "Amount spent buying crypto in the year", cs.get("purchases_eur", 0.0)),
        row("crypto:gain", "Capital gain after losses brought forward", cs.get("taxable_eur", 0.0),
            f"result {cs.get('result_eur', 0):,.2f}, losses used {cs.get('losses_used_eur', 0):,.2f}; tax at {c['rate']:g}% = {cs.get('tax_eur', 0):,.2f}",
            category_code=(cat_codes.get("Crypto") or {}).get("gains_tax_code"),
            lines=[_tl(d_["account"], d_["security"], d_["date"], f"{d_['kind']} {d_['quantity']:g}", d_["gain_loss_eur"], d_["proceeds_eur"], d_["cost_eur"]) for d_ in disp]),
        row("crypto:capital", "Invested capital returned (cost of what was sold)", cs.get("cost_eur", 0.0), f"sold for {cs.get('proceeds_eur', 0):,.2f}",
            lines=[_tl(d_["account"], d_["security"], d_["date"], f"{d_['kind']} {d_['quantity']:g}", d_["cost_eur"], d_["proceeds_eur"], d_["cost_eur"]) for d_ in disp]),
        row("crypto:losses_cf", "Crypto losses still to carry forward", cs.get("losses_available_eur", 0.0), "information, five years", info=True),
    ]
    rw = c["rewards"]
    if rw.get("total"):
        est_tax["rewards"] += rw.get("tax_at_rate", 0.0)
        crows.append(row("crypto:rewards", "Crypto rewards received (staking, earn)", rw["total"],
                         ("income when received; est. tax " + f"{rw.get('tax_at_rate', 0):,.2f} at {c['income_rate']:g}%") if rw.get("taxable") else "not taxed when received",
                         lines=[_tl("All accounts", w_["security"], "", f"{w_['quantity']:g} received in {w_.get('payments', 0)} payments", w_["value_eur"]) for w_ in (rw.get("rows") or [])],
                         info=not rw.get("taxable")))
    sections.append({"title": "Cryptocurrency", "rows": crows})

    # 3. dividends and interest from securities, by category (crypto rewards are above)
    d = pd.DataFrame(get_dividend_income_tax(year=year, account_ids=account_ids))
    drows, irows, wrows = [], [], []
    if not d.empty:
        d = d[(d["tax_category"].astype(str) != "Crypto") & (d["action"] != "RtrnCap")]
        # A category with both taxable and tax-exempt income (bond interest: some bonds are exempt, some are not) is reported as two figures, each with its own code.
        d = d.assign(_cat=d["tax_category"].fillna("Other"), _ex=d["is_tax_exempt"].fillna(False).astype(bool), _src="", _wcls="", _rt="")
        # interest whose rate changed on a date (Greek listed corporate bonds from 12 Apr 2025) is its own figure: the Tax Return asks for the cause and the rate separately
        d["_rt"] = [f"{float(r_):g}" if (pd.notna(ch_) and bool(ch_)) else "" for r_, ch_ in zip(d["income_tax_rate"], d["rate_changed"])]
        if rules and not d.empty:
            def _source(r):
                cc = sec_cc.get(int(r["securities_id"])) if pd.notna(r["securities_id"]) else ""
                cc = cc or acct_cc.get(int(r["accounts_id"]), "")          # a deposit or a bond without a country: where it is held
                return "domestic" if cc == home else "foreign"
            def _who(r):                                                   # who withheld: the issuer or bank (home-country interest), a home-country custodian, or a foreign one
                if r["_src"] == "domestic":
                    return "domestic"
                if acct_cc.get(int(r["accounts_id"]), "") != home:
                    return "abroad"
                if r["section"] == "dividend":
                    # A home-country broker does not withhold on a foreign company's dividend (the form calls it a mistake when one does): the tax in the account is the foreign
                    # country's — Belgium 30%, Canada 25% — unless it is about the home rate (Greece 5%), which only the home country would charge. The home rate is the
                    # country's own, not the Tax Category's (a category's rate may stand for what the source country usually withholds).
                    gross, wht, local = r.get("amount_eur"), r.get("tax_amount_eur"), setup.get("dividend_rate")
                    try:
                        pct = abs(float(wht)) / float(gross) * 100
                        return "custodian" if local is not None and abs(pct - float(local)) <= 0.6 else "abroad"
                    except (TypeError, ValueError, ZeroDivisionError):
                        return "abroad"
                return "custodian"
            d["_src"] = d.apply(_source, axis=1)
            d["_wcls"] = d.apply(_who, axis=1)
        mixed_ex = {k for k, v in d.groupby(["section", "_cat"])["_ex"].nunique().items() if v > 1}
        mixed_src = {k for k, v in d.groupby(["section", "_cat", "_ex"])["_src"].nunique().items() if v > 1}
        mixed_rt = {k for k, v in d.groupby(["section", "_cat", "_ex", "_src"])["_rt"].nunique().items() if v > 1}
        for (sec, cat, ex, src, rt), x in d.groupby(["section", "_cat", "_ex", "_src", "_rt"]):
            word = "dividends" if sec == "dividend" else "interest"
            split_ex, split_src = (sec, cat) in mixed_ex, (sec, cat, ex) in mixed_src
            # the taxable domestic part (or a category that is all one kind) keeps the key it always had; exempt interest always has its own key (its code is another table's)
            suffix = (":exempt" if ex and (split_ex or sec == "interest") else "") + (":foreign" if split_src and src == "foreign" else "") + (f":rate{rt}" if rt else "")
            tag = ((" (tax-exempt)" if ex else " (taxable)") if split_ex else (" (tax-exempt)" if ex else "")) + ((f" (source: {home_name})" if src == "domestic" else " (source: abroad)") if split_src else "")
            rfrom = x["rate_from"].dropna().iloc[0] if "rate_from" in x and x["rate_from"].notna().any() else None
            if rfrom:                                                       # a rate that changed on a date: say which side of it this figure is
                when = pd.Timestamp(rfrom).strftime("%d %b %Y").lstrip("0")
                tag += f" (from {when}: {rt}%)" if rt else (f" (before {when})" if (sec, cat, ex, src) in mixed_rt else "")
            gross = float(x["amount_eur"].astype(float).sum())
            wht = float(x["tax_amount_eur"].astype(float).abs().sum()) if x["tax_amount_eur"].notna().any() else 0.0
            due = float(x["local_tax_liability"].astype(float).sum() if x["local_tax_liability"].notna().any() else 0.0) + float(x["income_tax_liability"].astype(float).sum() if x["income_tax_liability"].notna().any() else 0.0)
            est_tax["income"] += due
            exempt = bool(ex)
            code_cat = (rules.get(f"{sec}_exempt" if exempt else f"{sec}_{src}") or None) if rules else None
            if sec == "dividend" and not exempt:                            # the line set on the Tax Category, by where the company is, comes first
                code_cat = ((cat_codes.get(cat) or {}).get("dividend_tax_code_foreign") if src == "foreign" else None) or (cat_codes.get(cat) or {}).get("dividend_tax_code") or code_cat
            target = drows if sec == "dividend" else irows
            target.append(row(f"{'dividends' if sec == 'dividend' else 'interest'}:{cat}{suffix}", f"{cat} — {word}{tag}", gross,
                              f"withheld abroad {wht:,.2f}; tax still due {due:,.2f}" + ("; exempt category" if exempt else ""), code_cat, _income_lines(x)))
            # the tax withheld, one figure per who withheld it where the country's form distinguishes them
            wcls = sorted(set(x["_wcls"])) if rules else [""]
            for wc in wcls:
                xw = x[x["_wcls"] == wc] if wc else x
                w = float(xw["tax_amount_eur"].astype(float).abs().sum()) if xw["tax_amount_eur"].notna().any() else 0.0
                if w <= 0.004:
                    continue
                multi = len(wcls) > 1
                wsuffix = suffix + (f":{wc}" if multi and wc != "domestic" else "")
                wtag = tag + ({"custodian": f" (by a bank or custodian in {home_name})", "abroad": " (withheld abroad)"}.get(wc, "") if multi else "")
                wrows.append(row(f"withheld:{word}:{cat}{wsuffix}", f"{cat} — tax withheld on {word}{wtag}", w, f"on {word} of {float(xw['amount_eur'].astype(float).sum()):,.2f}",
                                 (rules.get(f"withheld_{sec}_{wc}") or None) if wc else None,
                                 [{**l_, "amount": l_["withheld"], "withheld": None} for l_ in _income_lines(xw) if l_["withheld"]], kind="withheld"))
    sections.append({"title": "Dividends", "rows": drows})
    b = pd.DataFrame(get_bank_interest_tax(year=year, account_ids=account_ids))
    if not b.empty:
        # Bank and savings interest: by the country of the bank (a Greek bank's interest is of Greek source, another's from abroad), each with the country's codes when it has them
        b = b.assign(_src=[("domestic" if acct_cc.get(int(a_), "") == home else "foreign") if rules else "" for a_ in b["accounts_id"]])
        multi_src = b["_src"].nunique() > 1
        for src, x in b.groupby("_src"):
            gross = float(x["amount_eur"].astype(float).sum())
            wht = float(x["tax_amount_eur"].astype(float).abs().sum()) if x["tax_amount_eur"].notna().any() else 0.0
            suffix = ":foreign" if multi_src and src == "foreign" else ""
            tag = ((f" (source: {home_name})" if src == "domestic" else " (source: abroad)") if multi_src else "")
            recs = x.sort_values("date").to_dict("records")
            irows.append(row(f"bank_interest{suffix}", f"Bank and savings interest{tag}", gross, f"withheld at source {wht:,.2f}", (rules.get(f"interest_{src}") or None) if src else None,
                             [_tl(r["account_name"], r["payee"] or r["category"], r["date"], r["category"], r["amount_eur"], withheld=abs(float(r["tax_amount_eur"])) if pd.notna(r.get("tax_amount_eur")) else None)
                              for r in recs]))
            if wht > 0.004:
                wcode = rules.get("withheld_interest_domestic" if src == "domestic" else "withheld_interest_abroad") if src else None
                wrows.append(row(f"withheld:bank_interest{suffix}", f"Bank and savings interest — tax withheld{tag}", wht, f"on interest of {gross:,.2f}", wcode or None,
                                 [_tl(r["account_name"], r["payee"] or r["category"], r["date"], r["category"], abs(float(r["tax_amount_eur"]))) for r in recs
                                  if pd.notna(r.get("tax_amount_eur")) and abs(float(r["tax_amount_eur"])) > 0.004], kind="withheld"))
    sections.append({"title": "Interest", "rows": irows})
    sections.append({"title": "Tax withheld at source (to credit against the tax due)", "rows": wrows})

    total = sum(est_tax.values())
    sections.append({"title": "Estimated tax (indicative)", "rows": [
        row("est:gains", "On capital gains of taxable categories", est_tax["gains"], "net of the year's losses and, for Greece, the losses carried forward from the last five years"),
        row("est:crypto", "On crypto gains", est_tax["crypto"]), row("est:rewards", "On crypto rewards", est_tax["rewards"]),
        row("est:income", "Still due on dividends and interest", est_tax["income"], "after tax withheld abroad"), row("est:total", "Total", total)]})
    return {"year": year, "method": method, "country": {k: setup[k] for k in ("code", "name", "form", "has_profile")}, "sections": sections,
            "codes_set": {k: setup["overrides"][k] for k in setup["overrides"]},
            "notes": ["Estimates, not advice: they do not replace the return. Check every amount and code against the form's instructions or with your accountant.",
                      "Dividends and interest use the tax rules of each category (Static Data -> Tax Categories); the crypto figures follow the Crypto tab's rules."]}


@router.put("/tax-return/codes")
def put_tax_return_codes(body: dict):
    """Save the codes typed over on the Tax Return screen, for the Country of Usage ({key: code}; an empty code removes the override's text)."""
    from database.tax_return import save_overrides
    return save_overrides(body.get("codes") or {})


@router.get("/budget-vs-actual")
def get_budget_vs_actual(year: int = Query(2024), ref_years: int = Query(2)):
    """Budget vs actual — matches Streamlit get_budget_vs_actual with FX conversion."""
    query = """
    WITH RECURSIVE cat_path AS (
        SELECT Categories_Id,
               Categories_Name::TEXT AS full_path,
               Categories_Type::TEXT AS Categories_Type,
               Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id,
               cp.full_path || ' : ' || c.Categories_Name,
               c.Categories_Type::TEXT,
               c.Categories_Id_Parent
        FROM Categories c
        JOIN cat_path cp ON c.Categories_Id_Parent = cp.Categories_Id
    ),
    fx AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
    ),
    hist_annual AS (
        SELECT s.Categories_Id,
               EXTRACT(year FROM t.Date)::int AS yr,
               (-SUM(s.Amount *
                   CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
                        ELSE COALESCE(fx.FX_Rate, 1) END)) AS annual_spend
        FROM Splits s
        JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
        JOIN Categories c   ON c.Categories_Id   = s.Categories_Id
        JOIN Accounts a     ON a.Accounts_Id      = t.Accounts_Id
        JOIN Currencies cur ON cur.Currencies_Id  = a.Currencies_Id
        LEFT JOIN fx        ON fx.Currencies_Id_1 = a.Currencies_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
          AND c.Categories_Type NOT IN ('Income','Transfer','Trading','Investment','Interest','Dividend')
          AND EXTRACT(year FROM t.Date) >= EXTRACT(year FROM CURRENT_DATE) - %(ref_years)s
          AND EXTRACT(year FROM t.Date) <  EXTRACT(year FROM CURRENT_DATE)
        GROUP BY s.Categories_Id, EXTRACT(year FROM t.Date)
    ),
    hist AS (
        SELECT Categories_Id, ROUND(AVG(annual_spend)::numeric, 2) AS avg_annual
        FROM hist_annual GROUP BY Categories_Id
    ),
    actual_year AS (
        SELECT s.Categories_Id,
               ROUND((-SUM(s.Amount *
                   CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
                        ELSE COALESCE(fx.FX_Rate, 1) END))::numeric, 2) AS actual_amount
        FROM Splits s
        JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
        JOIN Categories c   ON c.Categories_Id   = s.Categories_Id
        JOIN Accounts a     ON a.Accounts_Id      = t.Accounts_Id
        JOIN Currencies cur ON cur.Currencies_Id  = a.Currencies_Id
        LEFT JOIN fx        ON fx.Currencies_Id_1 = a.Currencies_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
          AND c.Categories_Type NOT IN ('Income','Transfer','Trading','Investment','Interest','Dividend')
          AND EXTRACT(year FROM t.Date) = %(year)s
        GROUP BY s.Categories_Id
    ),
    prior_year AS (
        SELECT s.Categories_Id,
               ROUND((-SUM(s.Amount *
                   CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
                        ELSE COALESCE(fx.FX_Rate, 1) END))::numeric, 2) AS prior_amount
        FROM Splits s
        JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
        JOIN Categories c   ON c.Categories_Id   = s.Categories_Id
        JOIN Accounts a     ON a.Accounts_Id      = t.Accounts_Id
        JOIN Currencies cur ON cur.Currencies_Id  = a.Currencies_Id
        LEFT JOIN fx        ON fx.Currencies_Id_1 = a.Currencies_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
          AND c.Categories_Type NOT IN ('Income','Transfer','Trading','Investment','Interest','Dividend')
          AND EXTRACT(year FROM t.Date) = %(year)s - 1
        GROUP BY s.Categories_Id
    ),
    budgets AS (
        SELECT Categories_Id, Budget_Amount
        FROM Annual_Budgets WHERE Year = %(year)s AND Owner_Users_Id IS NOT DISTINCT FROM %(owner)s
    )
    SELECT
        c.Categories_Id                                          AS categories_id,
        c.full_path                                             AS categories_name,
        COALESCE(h.avg_annual, 0)                              AS avg_annual_hist,
        COALESCE(py.prior_amount, 0)                           AS prior_year_amount,
        COALESCE(b.Budget_Amount, 0)                           AS budget_amount,
        COALESCE(ay.actual_amount, 0)                          AS actual_amount,
        COALESCE(b.Budget_Amount, 0) - COALESCE(ay.actual_amount, 0) AS variance_eur,
        CASE WHEN COALESCE(b.Budget_Amount, 0) > 0
             THEN ROUND((COALESCE(ay.actual_amount, 0) / b.Budget_Amount * 100)::numeric, 1)
             ELSE NULL END                                      AS variance_pct,
        (COALESCE(ay.actual_amount, 0) > COALESCE(b.Budget_Amount, 0)) AS over_budget
    FROM cat_path c
    LEFT JOIN hist         h  ON h.Categories_Id  = c.Categories_Id
    LEFT JOIN prior_year   py ON py.Categories_Id = c.Categories_Id
    LEFT JOIN actual_year  ay ON ay.Categories_Id = c.Categories_Id
    LEFT JOIN budgets       b  ON b.Categories_Id  = c.Categories_Id
    WHERE (h.Categories_Id IS NOT NULL OR ay.Categories_Id IS NOT NULL
           OR py.Categories_Id IS NOT NULL OR b.Categories_Id IS NOT NULL)
      AND c.Categories_Type NOT IN ('Income','Transfer','Trading','Investment','Interest','Dividend')
    ORDER BY c.full_path
    """
    # Ensure the table exists before querying
    from database.queries import ensure_budgets_table
    ensure_budgets_table()
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"year": year, "ref_years": ref_years, "owner": owner_now()})
        carried = _budget_carried(conn, year)
    rows = _df_to_list(df)
    for r in rows:
        c = carried.get(int(r["categories_id"]))
        r["carry_over"], r["carried_in"] = c is not None, c or 0.0
        available, actual = float(r["budget_amount"]) + r["carried_in"], float(r["actual_amount"])
        r["available_amount"] = round(available, 2)
        if c:                                       # measured against what is there to spend: the year's budget and what earlier years left (or overspent)
            r["variance_eur"], r["over_budget"] = round(available - actual, 2), actual > available
            r["variance_pct"] = round(actual / available * 100, 1) if available > 0 else None
    return rows


def _budget_carried(conn, year: int) -> dict[int, float]:
    """What each category with carry-over on brings into `year`: each year's budget and what came into it, less what was spent, from the first year chosen on. A year
    without a budget ends the chain, so its spending is not held against the next. Same spending as the report: no transfers, in EUR at the latest rate."""
    with conn.cursor() as cur:
        cur.execute("SELECT Categories_Id, From_Year FROM Budget_Carryover WHERE Owner_Users_Id IS NOT DISTINCT FROM %s", (owner_now(),))
        since = {int(c): int(y) for c, y in cur.fetchall()}
        ids = [c for c, y in since.items() if y < year]
        out = {c: 0.0 for c in since}
        if not ids:
            return out
        first = min(since[c] for c in ids)
        cur.execute("""SELECT Categories_Id, Year, Budget_Amount FROM Annual_Budgets
                       WHERE Owner_Users_Id IS NOT DISTINCT FROM %s AND Categories_Id = ANY(%s) AND Year >= %s AND Year < %s AND Budget_Amount > 0""", (owner_now(), ids, first, year))
        budget = {(int(c), int(y)): float(b) for c, y, b in cur.fetchall()}
        cur.execute("""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
            SELECT s.Categories_Id, EXTRACT(year FROM t.Date)::int,
                   -SUM(s.Amount * CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END)
            FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL AND s.Categories_Id = ANY(%s) AND t.Date >= make_date(%s, 1, 1) AND t.Date < make_date(%s, 1, 1)
            GROUP BY 1, 2""", (ids, first, year))
        spent = {(int(c), int(y)): float(v or 0) for c, y, v in cur.fetchall()}
    for c in ids:
        left = 0.0
        for y in range(since[c], year):
            left = left + budget[c, y] - spent.get((c, y), 0.0) if (c, y) in budget else 0.0
        out[c] = round(left, 2)
    return out


@router.post("/budgets/carry-over")
def set_budget_carry_over(data: dict):
    """Turn carry-over on for a category — what `year`'s previous year leaves goes into `year`, and so on from there — or off."""
    try:
        cat, year = int(data["categories_id"]), int(data["year"])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "categories_id and year are required")
    if not 1990 <= year <= 2200:
        raise HTTPException(400, "Unreadable year")
    with get_db() as conn, conn.cursor() as cur:
        if data.get("on"):
            cur.execute("""INSERT INTO Budget_Carryover (Categories_Id, Owner_Users_Id, From_Year) VALUES (%s, %s, %s)
                           ON CONFLICT (Categories_Id, (COALESCE(Owner_Users_Id, 0))) DO UPDATE SET From_Year = EXCLUDED.From_Year""", (cat, owner_now(), year - 1))
        else:
            cur.execute("DELETE FROM Budget_Carryover WHERE Categories_Id = %s AND Owner_Users_Id IS NOT DISTINCT FROM %s", (cat, owner_now()))
    return {"ok": True}


@router.get("/debts")
def get_debts():
    """What is owed on the active loans and credit cards, for the debt plan: the balance to date, the yearly rate and the payment, where Oikos knows them."""
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
            SELECT a.Accounts_Id, a.Accounts_Name, a.Accounts_Type::text,
                   (COALESCE(a.Accounts_Balance, 0) - COALESCE((SELECT SUM(t.Total_Amount) FROM Transactions t
                        WHERE t.Accounts_Id = a.Accounts_Id AND t.Date > CURRENT_DATE AND NOT COALESCE(t.Is_Draft, FALSE)), 0))
                     * CASE WHEN c.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END,
                   CASE WHEN c.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END,
                   a.Loan_Interest_Rate_Pct, a.Loan_Original_Balance, a.Loan_Original_Length_Value, a.Loan_Original_Length_Unit,
                   r.Purchase_Rate_Pct + r.Levy_Pct, r.Min_Payment_Pct, r.Min_Payment_Amount
            FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
            LEFT JOIN LATERAL (SELECT * FROM Card_Interest_Rates k WHERE k.Accounts_Id = a.Accounts_Id AND k.Effective_From <= CURRENT_DATE
                               ORDER BY k.Effective_From DESC LIMIT 1) r ON TRUE
            WHERE a.Is_Active AND a.Accounts_Type::text IN ('Loan', 'Credit Card') ORDER BY a.Accounts_Name""")
        rows = cur.fetchall()
    out = []
    for aid, name, kind, bal, fx, loan_rate, orig, length, unit, card_rate, min_pct, min_amt in rows:
        owed = -float(bal or 0)
        if owed < 0.01:
            continue
        rate = loan_rate if kind == "Loan" else card_rate
        pay = None
        if kind == "Loan" and orig and length and rate is not None:
            n = int(length) * (12 if str(unit or "").lower().startswith("year") else 1)
            m, p = float(rate) / 1200, abs(float(orig)) * float(fx)
            pay = p / n if m == 0 else p * m / (1 - (1 + m) ** -n)
        elif kind != "Loan" and (min_pct or min_amt):
            pay = max(owed * float(min_pct or 0) / 100, float(min_amt or 0) * float(fx))
        out.append({"accounts_id": aid, "name": name, "type": kind, "balance_eur": round(owed, 2), "rate_pct": None if rate is None else round(float(rate), 4),
                    "payment_eur": None if pay is None else round(min(pay, owed), 2)})
    return out


@router.get("/annual-income")
def get_annual_income(year: int = Query(2024)):
    """Total income (Income + Dividend + Interest) for the year, FX-converted to EUR."""
    query = """
    WITH fx AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
    )
    SELECT COALESCE(SUM(
        s.Amount *
        CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
             ELSE COALESCE(fx.FX_Rate, 1) END
    ), 0) AS total_income_eur
    FROM Splits s
    JOIN Transactions t  ON t.Transactions_Id = s.Transactions_Id
    JOIN Categories   c  ON c.Categories_Id   = s.Categories_Id
    JOIN Accounts     a  ON a.Accounts_Id      = t.Accounts_Id
    JOIN Currencies   cur ON cur.Currencies_Id = a.Currencies_Id
    LEFT JOIN fx          ON fx.Currencies_Id_1 = a.Currencies_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
      AND c.Categories_Type IN ('Income','Dividend','Interest')
      AND EXTRACT(year FROM t.Date) = %(year)s
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"year": year})
    return {"total_income_eur": float(df["total_income_eur"].iloc[0])}


@router.get("/ytd-expense-transactions")
def get_ytd_expense_transactions(year: int = Query(2024)):
    """All expense transactions for the year with full category path, for drill-down."""
    query = """
    WITH RECURSIVE cat_path AS (
        SELECT Categories_Id, Categories_Name::TEXT AS full_path, Categories_Type::TEXT, Categories_Id_Parent
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, cp.full_path || ' : ' || c.Categories_Name, c.Categories_Type::TEXT, c.Categories_Id_Parent
        FROM Categories c JOIN cat_path cp ON c.Categories_Id_Parent = cp.Categories_Id
    ),
    fx AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
    )
    SELECT
        t.Date::date::text          AS date,
        COALESCE(p.Payees_Name, '') AS payee,
        cp.full_path                AS category,
        ROUND((ABS(s.Amount) *
               CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
                    ELSE COALESCE(fx.FX_Rate, 1) END)::numeric, 2) AS amount_eur,
        COALESCE(t.Description, '') AS notes
    FROM Splits s
    JOIN Transactions t  ON t.Transactions_Id  = s.Transactions_Id
    JOIN cat_path cp     ON cp.Categories_Id   = s.Categories_Id
    JOIN Accounts a      ON a.Accounts_Id       = t.Accounts_Id
    JOIN Currencies cur  ON cur.Currencies_Id   = a.Currencies_Id
    LEFT JOIN fx         ON fx.Currencies_Id_1  = a.Currencies_Id
    LEFT JOIN Payees p   ON p.Payees_Id         = t.Payees_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
      AND cp.Categories_Type NOT IN ('Income','Transfer','Trading','Investment','Interest','Dividend')
      AND EXTRACT(year FROM t.Date) = %(year)s
    ORDER BY t.Date DESC, ABS(s.Amount) DESC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"year": year})
    return _df_to_list(df)


@router.get("/cash-flow-forecast")
def get_cash_flow_forecast(months_ahead: int = Query(6)):
    """Cash flow forecast from recurring templates — all active, projecting next occurrence."""
    import datetime as _dt
    query = """
    SELECT
        rt.templates_id AS template_id,
        rt.name,
        a.accounts_name AS account,
        py.payees_name AS payee,
        rt.total_amount AS amount,
        rt.next_due_date AS next_due_date_raw,
        rt.periodicity
    FROM Recurring_Templates rt
    LEFT JOIN Accounts a  ON a.accounts_id  = rt.accounts_id
    LEFT JOIN Payees   py ON py.payees_id   = rt.payees_id
    WHERE rt.active = TRUE
      AND (rt.end_date IS NULL OR rt.end_date >= CURRENT_DATE)
    ORDER BY rt.next_due_date ASC NULLS LAST
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn)

    if df.empty:
        return []

    # Project next_due_date forward to the next upcoming occurrence
    cutoff = _dt.date.today() + _dt.timedelta(days=months_ahead * 30)
    period_days = {
        'Daily': 1, 'Weekly': 7, 'Bi-Weekly': 14, 'Monthly': 30,
        'Bi-Monthly': 61, 'Quarterly': 91, 'Semi-Annual': 182, 'Annual': 365,
    }
    rows = []
    today = _dt.date.today()
    for _, r in df.iterrows():
        raw = r['next_due_date_raw']
        if raw is None or (hasattr(raw, '__class__') and str(raw) == 'NaT'):
            proj = today
        else:
            proj = raw.date() if hasattr(raw, 'date') else _dt.date.fromisoformat(str(raw)[:10])

        # Advance past-due date forward by one period at a time (max 500 steps)
        step = period_days.get(r.get('periodicity') or 'Monthly', 30)
        steps = 0
        while proj < today and steps < 500:
            proj += _dt.timedelta(days=step)
            steps += 1

        if proj <= cutoff:
            rows.append({
                'template_id': r['template_id'],
                'name': r['name'],
                'account': r['account'],
                'payee': r['payee'],
                'amount': r['amount'],
                'next_due_date': proj.isoformat(),
                'periodicity': r['periodicity'],
            })

    rows.sort(key=lambda x: x['next_due_date'])
    return rows


_TTL_CACHE: dict = {}


def _ttl_cached(key: str, ttl_seconds: float, fn):
    """Cache a DataFrame-returning call for a short time. The two helpers it wraps are global (not
    per account) and take 1-2 seconds each, which dominated the forecast's response time."""
    import time as _time
    mine = scope_now()
    key = f"{key}|{sorted(mine) if mine is not None else 'all'}"      # what a restricted user's connection sees is not what an admin's does
    hit = _TTL_CACHE.get(key)
    if hit and _time.time() - hit[0] < ttl_seconds:
        return hit[1].copy()
    df = fn()
    _TTL_CACHE[key] = (_time.time(), df)
    return df.copy()


def _seasonal_rows(today, cutoff, acct_ids, covered_payees: set, covered_pairs: set = frozenset()) -> list:
    """Spending in Seasonal categories (a flagged category and every category below it), projected
    from the same dates one and two years back.

    Each past transaction is moved forward by one and by two years; a moved date that falls within
    (today, cutoff] counts, divided by the number of past years of history that date has (2 when the
    accounts in scope go back far enough and the date is within a year from today, else 1), so the
    result is the average of the last two years. Transfers, categories excluded from the forecast, payees with a scheduled transaction or
    template, and payee + category pairs already detected as recurring are left out, so a monthly
    rent filed under a seasonal category is not counted twice. Rows are summed per day, account and
    category; amounts are in EUR at the latest rate.
    """
    import datetime as _dt
    from dateutil.relativedelta import relativedelta
    acct_clause = _acct_clause(acct_ids, 't.Accounts_Id')
    start = today - relativedelta(years=2)
    with get_db() as conn:
        df = pd.read_sql(f"""
            WITH RECURSIVE seas AS (
                SELECT Categories_Id FROM Categories WHERE COALESCE(Seasonal, FALSE)
                UNION
                SELECT c.Categories_Id FROM Categories c JOIN seas ON c.Categories_Id_Parent = seas.Categories_Id
            ),
            ch AS (
                SELECT Categories_Id, Categories_Name::TEXT AS Full_Path FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
            ),
            fx AS (
                SELECT c0.Currencies_Id,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            )
            SELECT t.Date AS date, t.Accounts_Id AS accounts_id, COALESCE(p.Payees_Name, '') AS payees_name,
                   ch.Full_Path AS category, c.Currencies_ShortName AS currency,
                   (s.Amount * COALESCE(fx.FX_Rate, 1))::float AS amount_eur
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id = a.Currencies_Id
            JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
            JOIN seas ON seas.Categories_Id = s.Categories_Id
            JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
            JOIN ch ON ch.Categories_Id = s.Categories_Id
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date > %(start)s AND t.Date <= %(today)s
              AND t.Transfers_Id IS NULL
              AND NOT COALESCE(cat.Exclude_From_Forecast, FALSE)
              {acct_clause}
        """, conn, params={'start': start, 'today': today})
        first = pd.read_sql(f"SELECT MIN(t.Date) AS d FROM Transactions t WHERE TRUE {acct_clause}", conn)['d'].iloc[0]
    if df.empty or first is None or pd.isna(first):
        return []
    first = pd.Timestamp(first).date()
    # Years of history behind a future date: the same date 1 and 2 years back, where that date is
    # already past and within the accounts' history. Past the first 12 months of the horizon, the
    # date a year back is itself still in the future, so only the one from two years back counts.
    years_of = lambda d: sum(1 for k in (1, 2) if first <= d - relativedelta(years=k) <= today)
    agg: dict = {}
    for r in df.itertuples(index=False):
        pn = (r.payees_name or '').strip().lower()
        if pn in covered_payees or (pn, r.category) in covered_pairs:
            continue
        d0 = pd.Timestamp(r.date).date()
        for k in (1, 2):
            d = d0 + relativedelta(years=k)
            n = years_of(d)
            if not (today < d <= cutoff) or n == 0:
                continue
            key = (d.isoformat(), int(r.accounts_id), r.category)
            a = agg.setdefault(key, {'amount_eur': 0.0, 'payees': set(), 'currency': r.currency, 'years': n})
            a['amount_eur'] += float(r.amount_eur) / n
            if r.payees_name:
                a['payees'].add(r.payees_name)
    rows = []
    for (d, aid, cat), a in agg.items():
        if abs(a['amount_eur']) < 0.005:
            continue
        p = sorted(a['payees'])
        rows.append({'accounts_id': aid, 'date': d, 'category': cat, 'amount_eur': round(a['amount_eur'], 2),
                     'payees_name': p[0] if len(p) == 1 else (f"{p[0]} +{len(p) - 1} more" if p else ''),
                     'years': a['years'], 'currency': a['currency']})
    rows.sort(key=lambda x: x['date'])
    return rows


@router.get("/cash-flow-forecast-full")
def get_cash_flow_forecast_full(
    days: int = Query(60),
    months_back: int = Query(2),
    account_ids: Optional[str] = Query(None),
    min_balance: float = Query(0.0),
    with_alerts: bool = Query(True),
    seasonal: bool = Query(False),
    most_months: bool = Query(False),
    from_date: Optional[str] = Query(None),
    owed: bool = Query(False),
):
    """
    Full cash-flow forecast replicating the Streamlit view, plus recurring templates:
    - Explicitly scheduled future transactions (Date > today, within horizon)
    - Active Recurring Templates, projected forward from their own next_due_date/periodicity
    - Recurring patterns detected from last N complete months, projected forward
      (a payee + category with an active template is excluded, and one with scheduled
      transactions is projected only after the last of them, so no bill is counted twice)
    account_ids (comma-separated), when given, scopes every source to just those accounts —
    same Account Preset mechanism as Net Worth/Inv. Portfolio/Inv. Performance.
    seasonal: add "Seasonal (est.)" rows — spending in categories flagged Seasonal (or below one),
      taken from the same dates one and two years back and averaged, minus payees the other
      sources already project (see _seasonal_rows).
    most_months: a payee + category counts as recurring when it misses at most one month of a 3-4
      month window, or a quarter of a longer one (not every one), and its interval is the median gap, so one missed month
      neither drops a regular bill nor stretches its interval.
    owed: add what others are still to pay back (Recurring → Owed to me) on its due dates; repayments whose date has passed are given
      but not counted, since nobody knows when they come. The account alerts do not count on any of it. For admins.
    min_balance / with_alerts control the account-level alerts (api/routers/cash_alerts.py):
    min_balance is the floor a cash account should not fall below; with_alerts=False skips them
    (the Dashboard only needs the totals).
    Returns: { scheduled, templates, recurring, owed, metrics, account_alerts }
    """
    import datetime as _dt
    from dateutil.relativedelta import relativedelta
    from database.queries import _ensure_account_interest_rate_schema

    # Called directly (the Dashboard does) the Query defaults above arrive as Query objects.
    min_balance = float(min_balance) if isinstance(min_balance, (int, float)) else 0.0
    with_alerts = with_alerts if isinstance(with_alerts, bool) else True
    seasonal = seasonal if isinstance(seasonal, bool) else False
    most_months = most_months if isinstance(most_months, bool) else False
    owed = owed if isinstance(owed, bool) else False
    # from_date (YYYY-MM-DD) limits the rows and totals returned to [from_date, cutoff], such as next
    # calendar year. Everything is still projected from today, and the account alerts still cover
    # today → cutoff, since a balance on from_date depends on what happens before it.
    from_date = from_date if isinstance(from_date, str) and from_date else None

    today = _dt.date.today()
    cutoff = today + _dt.timedelta(days=days)
    _PERIOD_STEP = {
        'Daily': relativedelta(days=1), 'Weekly': relativedelta(weeks=1),
        'Bi-Weekly': relativedelta(weeks=2), 'Monthly': relativedelta(months=1),
        'Bi-Monthly': relativedelta(months=2), 'Quarterly': relativedelta(months=3),
        'Semi-Annual': relativedelta(months=6), 'Annual': relativedelta(years=1),
    }
    # Upper bound raised from 6 to 12 to accommodate the frontend's YTD option (complete
    # calendar months elapsed this year), which can be as high as 11 in December.
    mb = max(2, min(12, int(months_back)))
    import math as _math
    # one missed month is allowed from a 3-month window up (2 of 3, 3 of 4), then a quarter of them (5 of 6, 9 of 11)
    min_months = max(2, min(mb - 1, _math.ceil(mb * 0.75))) if most_months else mb
    acct_ids = _parse_account_ids(account_ids)
    acct_clause_a = _acct_clause(acct_ids, 'a.Accounts_Id')
    owed_to_me = None
    not_owed = ''       # repayments of a debt are projected from the debt, so they make no pattern of their own
    if owed:
        from database.owed import outlook
        owed_to_me = outlook(acct_ids)
        if owed_to_me['tracked']:
            not_owed = f"AND t.Transactions_Id NOT IN ({','.join(str(int(x)) for x in owed_to_me['tracked'])})"

    with get_db() as conn:
        df_future = pd.read_sql(f"""
            WITH RECURSIVE CategoryHierarchy AS (
                SELECT Categories_Id, Categories_Name::TEXT AS Full_Path, Categories_Id_Parent
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
                FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
            ),
            LatestFX AS (
                SELECT c0.Currencies_Id AS Currencies_Id_1,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            )
            SELECT
                t.Date,
                p.Payees_Name,
                a.Accounts_Id,
                a.Accounts_Name,
                a.Accounts_Type,
                c.Currencies_ShortName AS currency,
                CASE WHEN c.Currencies_ShortName = 'EUR' THEN s.Amount
                     ELSE s.Amount * COALESCE(fx.FX_Rate, 1) END AS amount_eur,
                cat.Full_Path AS category
            FROM Transactions t
            JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
            JOIN Currencies c ON a.Currencies_Id = c.Currencies_Id
            LEFT JOIN Payees p ON t.Payees_Id = p.Payees_Id
            LEFT JOIN Splits s ON t.Transactions_Id = s.Transactions_Id
            LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
            LEFT JOIN LatestFX fx ON fx.Currencies_Id_1 = c.Currencies_Id
            WHERE t.Date > CURRENT_DATE
              AND t.Transfers_Id IS NULL
              {acct_clause_a}
            ORDER BY t.Date ASC
        """, conn)

        df_templates = pd.read_sql(f"""
            WITH RECURSIVE CategoryHierarchy AS (
                SELECT Categories_Id, Categories_Name::TEXT AS Full_Path, Categories_Id_Parent
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
                FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
            ),
            LatestFX AS (
                SELECT c0.Currencies_Id AS Currencies_Id_1,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            ),
            tmpl_categories AS (
                SELECT rts.templates_id, STRING_AGG(DISTINCT c.Full_Path, ', ') AS category
                FROM Recurring_Template_Splits rts
                LEFT JOIN CategoryHierarchy c ON c.Categories_Id = rts.Categories_Id
                GROUP BY rts.templates_id
            )
            SELECT
                rt.templates_id AS template_id,
                COALESCE(py.Payees_Name, rt.name) AS payees_name,
                a.Accounts_Id AS accounts_id,
                a.Accounts_Name AS accounts_name,
                a.Accounts_Type AS accounts_type,
                tc.category,
                rt.total_amount AS amount,
                CASE WHEN cur.Currencies_ShortName = 'EUR' THEN rt.total_amount
                     ELSE rt.total_amount * COALESCE(fx.FX_Rate, 1) END AS amount_eur,
                cur.Currencies_ShortName AS currency,
                COALESCE(rt.next_due_date, CURRENT_DATE) AS next_due_date,
                rt.periodicity,
                rt.total_occurrences,
                rt.installment_frequency
            FROM Recurring_Templates rt
            JOIN Accounts a ON a.Accounts_Id = rt.accounts_id
            JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
            LEFT JOIN Payees py ON py.Payees_Id = rt.payees_id
            LEFT JOIN LatestFX fx ON fx.Currencies_Id_1 = a.Currencies_Id
            LEFT JOIN tmpl_categories tc ON tc.templates_id = rt.templates_id
            WHERE rt.active = TRUE
              AND rt.accounts_id_target IS NULL
              AND NOT rt.is_interest          -- the interest projection below has it
              AND (rt.end_date IS NULL OR rt.end_date >= CURRENT_DATE)
              {acct_clause_a}
        """, conn)

        df_recurring = pd.read_sql(f"""
            WITH RECURSIVE CategoryHierarchy AS (
                SELECT Categories_Id, Categories_Name::TEXT AS Full_Path, Categories_Id_Parent
                FROM Categories WHERE Categories_Id_Parent IS NULL
                UNION ALL
                SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name, c.Categories_Id_Parent
                FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
            ),
            recent AS (
                SELECT
                    t.Payees_Id, p.Payees_Name,
                    s.Categories_Id, cat.Categories_Name,
                    DATE_TRUNC('month', t.Date)::date AS month_start,
                    t.Date,
                    SUM(s.Amount) AS amount,
                    a.Currencies_Id
                FROM Transactions t
                JOIN  Accounts a  ON a.Accounts_Id  = t.Accounts_Id
                LEFT JOIN Payees p ON p.Payees_Id   = t.Payees_Id
                LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
                LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
                WHERE t.Date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '{mb} months'
                  AND t.Date <  DATE_TRUNC('month', CURRENT_DATE)
                  AND t.Payees_Id IS NOT NULL
                  AND t.Transfers_Id IS NULL
                  AND NOT COALESCE(cat.Exclude_From_Forecast, FALSE)
                  {not_owed}
                  {acct_clause_a}
                GROUP BY t.Payees_Id, p.Payees_Name, s.Categories_Id, cat.Categories_Name,
                         t.Date, DATE_TRUNC('month', t.Date)::date, a.Currencies_Id
            ),
            qualified AS (
                SELECT Payees_Id, Categories_Id, Currencies_Id
                FROM   recent
                GROUP  BY Payees_Id, Categories_Id, Currencies_Id
                HAVING COUNT(DISTINCT month_start) >= {min_months}
            ),
            tx_freq AS (
                SELECT r.Payees_Id, r.Categories_Id, r.Currencies_Id,
                       COUNT(*)::float / {mb} AS avg_tx_per_month
                FROM recent r
                JOIN qualified q ON q.Payees_Id=r.Payees_Id AND q.Categories_Id=r.Categories_Id AND q.Currencies_Id=r.Currencies_Id
                GROUP BY r.Payees_Id, r.Categories_Id, r.Currencies_Id
            ),
            tx_lag AS (
                SELECT r.Payees_Id, r.Categories_Id, r.Currencies_Id,
                       (r.Date - LAG(r.Date) OVER (
                           PARTITION BY r.Payees_Id, r.Categories_Id, r.Currencies_Id ORDER BY r.Date
                       ))::float AS days_since_prev
                FROM recent r
                JOIN qualified q ON q.Payees_Id=r.Payees_Id AND q.Categories_Id=r.Categories_Id AND q.Currencies_Id=r.Currencies_Id
            ),
            interval_tx AS (
                SELECT Payees_Id, Categories_Id, Currencies_Id,
                       COALESCE(AVG(days_since_prev), 30) AS avg_interval
                FROM   tx_lag
                GROUP  BY Payees_Id, Categories_Id, Currencies_Id
            ),
            monthly_repr AS (
                SELECT r.Payees_Id, r.Payees_Name, r.Categories_Id, r.Categories_Name,
                       r.month_start, r.Currencies_Id, MIN(r.Date) AS repr_date
                FROM recent r
                JOIN qualified q ON q.Payees_Id=r.Payees_Id AND q.Categories_Id=r.Categories_Id AND q.Currencies_Id=r.Currencies_Id
                GROUP BY r.Payees_Id, r.Payees_Name, r.Categories_Id, r.Categories_Name, r.month_start, r.Currencies_Id
            ),
            monthly_lag AS (
                SELECT *,
                       (repr_date - LAG(repr_date) OVER (
                           PARTITION BY Payees_Id, Categories_Id, Currencies_Id ORDER BY month_start
                       ))::float AS days_since_prev
                FROM monthly_repr
            ),
            interval_monthly AS (
                SELECT Payees_Id, Categories_Id, Currencies_Id,
                       COALESCE({'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY days_since_prev)' if most_months else 'AVG(days_since_prev)'}, 30) AS avg_interval
                FROM   monthly_lag
                GROUP  BY Payees_Id, Categories_Id, Currencies_Id
            ),
            amount_stats AS (
                SELECT r.Payees_Id, r.Categories_Id, r.Currencies_Id,
                       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY r.amount) AS median_amount,
                       MAX(r.Date) AS last_date
                FROM recent r
                JOIN qualified q ON q.Payees_Id=r.Payees_Id AND q.Categories_Id=r.Categories_Id AND q.Currencies_Id=r.Currencies_Id
                GROUP BY r.Payees_Id, r.Categories_Id, r.Currencies_Id
            ),
            names AS (
                SELECT DISTINCT ON (Payees_Id, Categories_Id, Currencies_Id)
                       Payees_Id, Payees_Name, Categories_Id, Categories_Name, Currencies_Id
                FROM   monthly_repr
            ),
            stats AS (
                SELECT n.Payees_Id, n.Payees_Name, n.Categories_Id, n.Categories_Name,
                       am.median_amount AS avg_amount,
                       CASE WHEN tf.avg_tx_per_month > 1.5 THEN it.avg_interval
                            ELSE im.avg_interval END AS avg_days_between,
                       am.last_date, n.Currencies_Id
                FROM names n
                JOIN amount_stats   am ON am.Payees_Id=n.Payees_Id AND am.Categories_Id=n.Categories_Id AND am.Currencies_Id=n.Currencies_Id
                JOIN tx_freq        tf ON tf.Payees_Id=n.Payees_Id AND tf.Categories_Id=n.Categories_Id AND tf.Currencies_Id=n.Currencies_Id
                JOIN interval_tx    it ON it.Payees_Id=n.Payees_Id AND it.Categories_Id=n.Categories_Id AND it.Currencies_Id=n.Currencies_Id
                JOIN interval_monthly im ON im.Payees_Id=n.Payees_Id AND im.Categories_Id=n.Categories_Id AND im.Currencies_Id=n.Currencies_Id
            ),
            fx AS (
                SELECT c0.Currencies_Id AS Currencies_Id_1,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            )
            SELECT
                s.Payees_Id AS payees_id, s.Categories_Id AS categories_id, s.Currencies_Id AS currencies_id,
                s.Payees_Name,
                COALESCE(cat.Full_Path, s.Categories_Name) AS category,
                ROUND(s.avg_days_between::numeric, 0)    AS avg_days_between,
                s.last_date,
                (s.last_date + ROUND(s.avg_days_between)::int)::date AS next_expected_date,
                c.Currencies_ShortName                   AS currency,
                ROUND((s.avg_amount * COALESCE(fx.FX_Rate, 1))::numeric, 2) AS avg_amount_eur
            FROM   stats s
            JOIN   Currencies c ON c.Currencies_Id    = s.Currencies_Id
            LEFT   JOIN fx      ON fx.Currencies_Id_1 = s.Currencies_Id
            LEFT   JOIN CategoryHierarchy cat ON cat.Categories_Id = s.Categories_Id
            ORDER  BY next_expected_date ASC
        """, conn)

        # The account each detected pattern most often hits — lets the account-level alerts
        # attribute an estimated payment to an account.
        df_recurring_acct = pd.read_sql(f"""
            SELECT t.Payees_Id AS payees_id, s.Categories_Id AS categories_id, a.Currencies_Id AS currencies_id,
                   t.Accounts_Id AS accounts_id, COUNT(*) AS n
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
            LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
            WHERE t.Date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '{mb} months'
              AND t.Date <  DATE_TRUNC('month', CURRENT_DATE)
              AND t.Payees_Id IS NOT NULL
              AND t.Transfers_Id IS NULL
              AND NOT COALESCE(cat.Exclude_From_Forecast, FALSE)
              {not_owed}
              {acct_clause_a}
            GROUP BY t.Payees_Id, s.Categories_Id, a.Currencies_Id, t.Accounts_Id
        """, conn)

        df_div = pd.read_sql(f"""
            WITH fx_latest AS (
                SELECT c0.Currencies_Id AS Currencies_Id_1,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            ),
            price_latest AS (
                SELECT s0.Securities_Id,
                       (SELECT h.Close FROM Historical_Prices h WHERE h.Securities_Id = s0.Securities_Id
                        ORDER BY h.Date DESC LIMIT 1) AS Close
                FROM Securities s0
            ),
            holdings_agg AS (
                SELECT h.Securities_Id, SUM(h.Quantity) AS total_qty
                FROM Holdings h
                JOIN Accounts a ON a.Accounts_Id = h.Accounts_Id
                WHERE h.Quantity > 0
                  {acct_clause_a}
                GROUP BY h.Securities_Id
            ),
            last_div AS (
                SELECT DISTINCT ON (Securities_Id) Securities_Id, Ex_Date AS last_ex_date
                FROM Securities_Dividends ORDER BY Securities_Id, Ex_Date DESC
            ),
            trailing_income AS (
                SELECT i.Securities_Id,
                    SUM(i.Total_Amount_AccCur * COALESCE(fx.FX_Rate, 1)) AS trailing_12m_income_eur
                FROM Investments i
                JOIN Accounts a ON i.Accounts_Id = a.Accounts_Id
                LEFT JOIN fx_latest fx ON fx.Currencies_Id_1 = a.Currencies_Id
                WHERE i.Action IN ('Dividend','IntInc','Reinvest')
                  AND i.Date >= CURRENT_DATE - INTERVAL '12 months'
                  {acct_clause_a}
                GROUP BY i.Securities_Id
            ),{_DIV_HIST_CTES}
            SELECT s.Securities_Id AS securities_id, s.Securities_Name AS securities_name,
                ha.total_qty,
                ROUND((ha.total_qty * COALESCE(pl.Close, 0) * COALESCE(fx2.FX_Rate, 1))::numeric, 2) AS market_value_eur,
                COALESCE(fx2.FX_Rate, 1) AS fx_rate,
                s.Dividend_Yield AS dividend_yield, s.Dividend_Rate AS dividend_rate,
                s.Ex_Dividend_Date AS ex_dividend_date, s.Dividend_Pay_Date AS dividend_pay_date,
                s.Dividend_Frequency AS dividend_frequency,
                ld.last_ex_date,
                COALESCE(ti.trailing_12m_income_eur, 0) AS trailing_12m_income_eur,
                {_DIV_HIST_COLS}
            FROM Securities s
            JOIN holdings_agg ha ON ha.Securities_Id = s.Securities_Id
            LEFT JOIN price_latest pl  ON pl.Securities_Id  = s.Securities_Id
            LEFT JOIN fx_latest    fx2 ON fx2.Currencies_Id_1 = s.Currencies_Id
            LEFT JOIN last_div     ld  ON ld.Securities_Id  = s.Securities_Id
            LEFT JOIN trailing_income ti ON ti.Securities_Id = s.Securities_Id
            {_DIV_HIST_JOINS}
            WHERE (s.Dividend_Yield IS NOT NULL OR s.Dividend_Rate IS NOT NULL OR ti.trailing_12m_income_eur > 0 OR dt.ttm_per_share > 0)
        """, conn)
        declared_divs = _load_declared_dividends(conn)
        div_hist, div_acc = _load_dividend_context(conn)

        df_savings = _ttl_cached("cf_savings_last", 300, lambda: _savings_last_period_df(conn))
        if acct_ids and not df_savings.empty:
            df_savings = df_savings[df_savings['accounts_id'].astype(int).isin(acct_ids)].copy()

        _ensure_account_interest_rate_schema()
        df_rate_schedules = _ttl_cached("cf_rate_schedules", 300,
                                        lambda: _load_manual_rate_schedules(conn, ['Savings', 'Checking']))
        if acct_ids and not df_rate_schedules.empty:
            df_rate_schedules = df_rate_schedules[df_rate_schedules['accounts_id'].astype(int).isin(acct_ids)].copy()

        interest_acct_ids = set()
        if not df_savings.empty:
            interest_acct_ids |= set(df_savings['accounts_id'].astype(int))
        if not df_rate_schedules.empty:
            interest_acct_ids |= set(df_rate_schedules['accounts_id'].astype(int))
        account_balance_deltas = _account_period_balance_deltas(conn, interest_acct_ids, today, cutoff)

        df_bonds = pd.read_sql(f"""
            WITH fx AS (
                SELECT c0.Currencies_Id AS Currencies_Id_1,
                       (SELECT h.FX_Rate FROM Historical_FX h WHERE h.Currencies_Id_1 = c0.Currencies_Id
                        ORDER BY h.Date DESC LIMIT 1) AS FX_Rate
                FROM Currencies c0
            )
            SELECT h.Securities_Id AS securities_id, s.Securities_Name AS securities_name,
                   h.Accounts_Id AS accounts_id, a.Accounts_Name AS accounts_name,
                   a.Accounts_Type AS accounts_type, h.Quantity AS quantity,
                   s.Maturity_Date AS maturity_date, s.Coupon_Rate AS coupon_rate,
                   s.Face_Value AS face_value, s.Coupon_Frequency AS coupon_frequency,
                   c.Currencies_ShortName AS currency, COALESCE(fx.FX_Rate, 1) AS fx_rate
            FROM Holdings h
            JOIN Securities s ON h.Securities_Id = s.Securities_Id
            JOIN Accounts a ON h.Accounts_Id = a.Accounts_Id
            JOIN Currencies c ON s.Currencies_Id = c.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
            WHERE h.Quantity > 0 AND s.Securities_Type = 'Bond' AND s.Maturity_Date IS NOT NULL
              {acct_clause_a}
        """, conn)

    # Filter scheduled to horizon
    if not df_future.empty:
        df_future['date'] = pd.to_datetime(df_future['date'])
        df_f = df_future[df_future['date'].dt.date <= cutoff].copy()
    else:
        df_f = pd.DataFrame()

    # Project each active template forward from its own next_due_date, one step at a
    # time, for every occurrence that falls strictly after today and within the
    # horizon. next_due_date already reflects whatever generate_drafts() last
    # advanced it to, so this never re-projects an occurrence that's already been
    # materialized into an actual (draft or confirmed) Transactions row.
    template_rows = []
    if not df_templates.empty:
        df_templates['next_due_date'] = pd.to_datetime(df_templates['next_due_date'])
        today_ts = pd.Timestamp(today)
        cutoff_ts = pd.Timestamp(cutoff)
        for _, row in df_templates.iterrows():
            step = _PERIOD_STEP.get(str(row['periodicity']), relativedelta(months=1))
            total_occ = row.get('total_occurrences')
            total_occ = int(total_occ) if pd.notna(total_occ) else None
            inst_step = _PERIOD_STEP.get(str(row.get('installment_frequency')), relativedelta(months=1))
            occ = row['next_due_date']
            while occ <= today_ts:
                occ += step
            while occ <= cutoff_ts:
                # An installment-series template's due draft, once confirmed, expands into
                # total_occurrences payments spaced by Installment_Frequency (see
                # database/queries.py::_maybe_expand_installment_series) -- project every one
                # of them here too, not just the single upcoming due date, so the forecast
                # (and the Template In/Out totals derived from it) reflect the series' true
                # future cash impact instead of undercounting it as one payment.
                for seq in range(total_occ or 1):
                    inst_date = occ if seq == 0 else occ + inst_step * seq
                    if inst_date.date() > cutoff:
                        break
                    template_rows.append({
                        'date': inst_date.date().isoformat(),
                        'payees_name': str(row['payees_name'] or ''),
                        'accounts_id': int(row['accounts_id']),
                        'accounts_name': str(row['accounts_name'] or ''),
                        'accounts_type': str(row['accounts_type'] or ''),
                        'category': str(row.get('category') or ''),
                        'amount_eur': float(row['amount_eur'] if pd.notna(row['amount_eur']) else 0),
                        'currency': str(row['currency'] or 'EUR'),
                        'periodicity': str(row['periodicity'] or '') if not total_occ
                                       else f"Installment {seq + 1}/{total_occ}",
                    })
                occ += step
    template_rows.sort(key=lambda x: x['date'])

    # Deduplicate per payee + category. A detected pattern is dropped when an active Recurring
    # Template covers the same payee + category (or the payee, for a template with no category):
    # the template already projects it for the whole horizon. A pattern with scheduled
    # transactions for the same payee + category is projected only after the last of them, so a
    # tax paid in scheduled instalments carries on once they end, while another category of the
    # same payee (a second tax, say) is still detected on its own.
    _norm = lambda v: str(v or '').strip().lower()
    tmpl_payees: set = set()      # templates with no category cover their payee outright
    tmpl_pairs: set = set()
    if not df_templates.empty:
        for _r in df_templates.itertuples(index=False):
            pn = _norm(_r.payees_name)
            if not pn:
                continue
            cats = [c.strip() for c in str(_r.category or '').split(', ') if c.strip()] if pd.notna(_r.category) else []
            if cats:
                tmpl_pairs |= {(pn, c) for c in cats}
            else:
                tmpl_payees.add(pn)
    sched_last: dict = {}         # (payee, category) -> last scheduled date (beyond the horizon too)
    if not df_future.empty:
        for _r in df_future.itertuples(index=False):
            key = (_norm(_r.payees_name), str(_r.category or ''))
            if not key[0]:
                continue
            d = pd.Timestamp(_r.date).date()
            if d > sched_last.get(key, d - _dt.timedelta(days=1)):
                sched_last[key] = d
    if not df_recurring.empty:
        _pn = df_recurring['payees_name'].map(_norm)
        _cat = df_recurring['category'].fillna('').astype(str)
        _keep = [not (p in tmpl_payees or (p, c) in tmpl_pairs) for p, c in zip(_pn, _cat)]
        df_recurring = df_recurring[_keep].copy()

    owed_rows, owed_late = [], []
    if owed_to_me:
        # a template that brings in the same repayments already projects them
        templ_in = [(_norm(_r.payees_name), float(_r.amount or 0)) for _r in df_templates.itertuples(index=False)] if not df_templates.empty else []
        for r in owed_to_me['rows']:
            if any(p == _norm(r['payees_name']) and a > 0 and abs(a - r['amount']) <= 0.01 * r['amount'] for p, a in templ_in):
                continue
            if r['overdue']:
                owed_late.append(r)
            elif r['date'] <= cutoff.isoformat():
                owed_rows.append(r)

    # Project recurring patterns as concrete future occurrences
    recur_rows = []
    recur_account: dict = {}
    if not df_recurring_acct.empty:
        _top = df_recurring_acct.sort_values('n').drop_duplicates(['payees_id', 'categories_id', 'currencies_id'], keep='last')
        for _r in _top.itertuples(index=False):
            recur_account[(int(_r.payees_id), -1 if pd.isna(_r.categories_id) else int(_r.categories_id), int(_r.currencies_id))] = int(_r.accounts_id)
    if not df_recurring.empty:
        df_recurring['next_expected_date'] = pd.to_datetime(df_recurring['next_expected_date'])
        today_ts = pd.Timestamp(today)
        cutoff_ts = pd.Timestamp(cutoff)
        for _, row in df_recurring.iterrows():
            avg_d = float(row['avg_days_between']) if pd.notna(row['avg_days_between']) else None
            if not avg_d or avg_d < 1:
                continue
            next_dt = row['next_expected_date']
            after = sched_last.get((_norm(row['payees_name']), str(row.get('category') or '')))
            start_ts = max(today_ts, pd.Timestamp(after)) if after else today_ts
            while next_dt <= start_ts:
                next_dt += pd.Timedelta(days=avg_d)
            while next_dt <= cutoff_ts:
                recur_rows.append({
                    'after_scheduled': after.isoformat() if after else None,
                    'accounts_id': recur_account.get((int(row['payees_id']),
                                                      -1 if pd.isna(row['categories_id']) else int(row['categories_id']),
                                                      int(row['currencies_id']))),
                    'date': next_dt.date().isoformat(),
                    'payees_name': str(row['payees_name'] or ''),
                    'category': str(row.get('category') or ''),
                    'amount_eur': float(row['avg_amount_eur']),
                    'avg_days_between': int(round(avg_d)),
                    'currency': str(row['currency'] or 'EUR'),
                })
                next_dt += pd.Timedelta(days=avg_d)

    recur_rows.sort(key=lambda x: x['date'])

    seasonal_rows = []
    if seasonal:
        # Scheduled transactions, templates and detected patterns each cover their own payee +
        # category (a supermarket that recurs under Groceries still counts under Vacation); a
        # template with no category covers its payee outright.
        covered_pairs = set(tmpl_pairs) | set(sched_last)
        covered_pairs |= {(_norm(r['payees_name']), r.get('category') or '') for r in recur_rows if r.get('payees_name')}
        seasonal_rows = _seasonal_rows(today, cutoff, acct_ids, tmpl_payees, covered_pairs)

    # Project dividend income for currently-held dividend-paying securities with the same shared
    # projection as the Dividend Tracker's Forecast view (_project_security_dividends: declared
    # dividends first, then provider rate/yield → dividend history → own income), up to this horizon.
    dividend_rows = []
    for _, r in df_div.iterrows():
        sid_ = int(r["securities_id"])
        pj = _project_security_dividends(r, declared_divs.get(sid_, []), today, cutoff, div_hist.get(sid_), div_acc.get(sid_), div_hist["_lag"].get(sid_))
        if pj is None:
            continue
        for d, amt, un, src in zip(pj["pay_dates"], pj["amounts"], pj["units"], pj["sources"]):
            if un:
                continue   # paid in new units, not cash: no cash flow
            if today < d <= cutoff:
                dividend_rows.append({
                    'date': d.isoformat(),
                    'payees_name': str(r['securities_name']),
                    'securities_id': int(r['securities_id']),
                    'amount_eur': round(amt, 2),
                    'currency': 'EUR',
                    'frequency': pj["frequency"],
                    'source': src if (src != 'expected' or pj["regular"]) else 'expected_irregular',
                })

    dividend_rows.sort(key=lambda x: x['date'])

    # Project interest income. Accounts with a user-defined rate schedule (Static Data
    # → Accounts → Interest Rates) use that — a balance-tiered %, dated by
    # Effective_From, compounded at the schedule's own frequency. All other Savings
    # accounts fall back to the last-real-interest-period APY%/cadence compounding
    # logic used by the Savings tab's own Forecast view (/savings-forecast). Either
    # way, compounding happens in the account's own currency; only the resulting
    # payments are converted to EUR here, for a consistent cash-flow total.
    interest_rows = []

    schedules_by_account = _group_rate_schedules(df_rate_schedules)
    manual_account_ids = set(schedules_by_account.keys())

    # Real, historically-observed posting cadence per account (Savings only — Checking
    # accounts never have one), used to anchor a manual schedule's projection to the
    # account's actual capitalization dates rather than its Effective_From.
    real_cadence: dict = {}
    if not df_savings.empty:
        for _, r in df_savings.iterrows():
            hd, ld = r.get('holding_days_last'), r.get('last_interest_date')
            if pd.notna(hd) and pd.notna(ld) and int(hd) > 0:
                real_cadence[int(r['accounts_id'])] = (pd.Timestamp(ld).date(), int(hd))

    for accounts_id, info in schedules_by_account.items():
        real_last, real_cad = real_cadence.get(accounts_id, (None, None))
        interest_rows.extend(_project_schedule_payments(
            info['schedules'], info['balance'], info['currency'], info['fx'],
            info['name'], accounts_id, today, cutoff,
            real_last_date=real_last, real_cadence_days=real_cad,
            balance_deltas=account_balance_deltas.get(accounts_id),
        ))

    if not df_savings.empty:
        for _, r in df_savings.iterrows():
            if int(r['accounts_id']) in manual_account_ids:
                continue

            balance = _fnum(r.get("current_balance"))
            apy = _fnum(r.get("apy_pct_last"))
            hd = r.get("holding_days_last")
            cadence_days = int(hd) if pd.notna(hd) else 0
            last_date = r.get("last_interest_date")
            fx = _fnum(r.get("fx_rate"), default=1.0)

            if balance <= 0 or apy <= 0 or cadence_days <= 0 or pd.isna(last_date):
                continue

            next_dt = period_start = pd.Timestamp(last_date).date()
            while next_dt <= today:
                period_start, next_dt = next_dt, _next_interest_date(next_dt, cadence_days)

            deltas = account_balance_deltas.get(int(r['accounts_id']), [])
            running_balance = _balance_as_of(balance, deltas, period_start, today)
            while next_dt <= cutoff:
                payment, running_balance = _compound_with_deltas(
                    running_balance, deltas, period_start, next_dt,
                    lambda b, d, apy=apy: b * ((1 + apy / 100) ** (d / 365) - 1),
                )
                interest_rows.append({
                    'date': next_dt.isoformat(),
                    'payees_name': str(r['accounts_name']),
                    'accounts_id': int(r['accounts_id']),
                    'amount_eur': round(payment * fx, 2),
                    'currency': str(r['currency']),
                    'frequency': _interest_every(cadence_days),
                })
                period_start, next_dt = next_dt, _next_interest_date(next_dt, cadence_days)

    interest_rows.sort(key=lambda x: x['date'])

    # Project bond coupon payments and maturity (face value) redemptions for
    # currently-held bonds, same fields/conventions as the Bond Schedule tab
    # (/xray-style — see get_bond_schedule): 'At Maturity' frequency means the
    # whole return is embedded in the discount purchase price rather than paid
    # as a separate coupon (e.g. Hellenic T-Bills), so only the face-value
    # redemption is projected for those, not a periodic coupon on top of it.
    # Coupon dates are anchored to the bond's own Maturity_Date, stepping back
    # by one coupon period at a time — there's no stored issue/settlement date
    # to anchor forward from instead.
    _COUPON_STEP = {
        'Monthly':     (relativedelta(months=1), 12),
        'Quarterly':   (relativedelta(months=3), 4),
        'Semi-Annual': (relativedelta(months=6), 2),
    }
    _DEFAULT_COUPON_STEP = (relativedelta(years=1), 1)  # Annual, or any other non-"At Maturity" value

    bond_rows = []
    for _, r in df_bonds.iterrows():
        qty = _fnum(r.get('quantity'))
        face = _fnum(r.get('face_value'))
        raw_maturity = r.get('maturity_date')
        if qty <= 0 or face <= 0 or pd.isna(raw_maturity):
            continue
        maturity_d = pd.Timestamp(raw_maturity).date()
        if maturity_d <= today or maturity_d > cutoff:
            continue

        coupon_rate = _fnum(r.get('coupon_rate'))
        freq = str(r.get('coupon_frequency') or 'Annual')
        fx = _fnum(r.get('fx_rate'), default=1.0)
        total_face_native = qty * face
        currency = str(r.get('currency') or 'EUR')
        name = str(r.get('securities_name') or '')
        sec_id = int(r['securities_id'])
        acct_id = int(r['accounts_id'])
        acct_name = str(r.get('accounts_name') or '')
        acct_type = str(r.get('accounts_type') or '')

        if freq != 'At Maturity' and coupon_rate > 0:
            step, periods_per_year = _COUPON_STEP.get(freq, _DEFAULT_COUPON_STEP)
            coupon_native = total_face_native * coupon_rate / 100 / periods_per_year
            d = maturity_d
            while d > today:
                d -= step
            d += step
            while d <= cutoff:
                if d > today and d < maturity_d:  # the maturity-date coupon is folded into the redemption row below
                    bond_rows.append({
                        'date': d.isoformat(), 'kind': 'Coupon',
                        'payees_name': name, 'securities_id': sec_id,
                        'accounts_id': acct_id, 'accounts_name': acct_name, 'accounts_type': acct_type,
                        'amount_eur': round(coupon_native * fx, 2),
                        'currency': currency, 'frequency': freq,
                    })
                d += step
            final_coupon_native = coupon_native
        else:
            final_coupon_native = 0.0

        bond_rows.append({
            'date': maturity_d.isoformat(), 'kind': 'Maturity',
            'payees_name': name, 'securities_id': sec_id,
            'accounts_id': acct_id, 'accounts_name': acct_name, 'accounts_type': acct_type,
            'amount_eur': round((total_face_native + final_coupon_native) * fx, 2),
            'currency': currency, 'frequency': freq,
        })

    bond_rows.sort(key=lambda x: x['date'])

    # Build scheduled list
    scheduled = []
    if not df_f.empty:
        for _, row in df_f.iterrows():
            scheduled.append({
                'date': str(row['date'])[:10],
                'payees_name': str(row['payees_name'] or ''),
                'accounts_id': int(row['accounts_id']),
                'accounts_name': str(row['accounts_name'] or ''),
                'accounts_type': str(row['accounts_type'] or ''),
                'category': str(row.get('category') or ''),
                'amount_eur': float(row['amount_eur'] if pd.notna(row['amount_eur']) else 0),
                'currency': str(row['currency'] or 'EUR'),
            })

    account_alerts = None
    if with_alerts:
        from api.routers.cash_alerts import build_account_alerts
        # What each account currently earns (% a year), so a transfer can be taken from the one that
        # earns least: its manual rate schedule's tier for today's balance, else the last real
        # interest period's APY for a Savings account, else nothing.
        rates: dict = {}
        if not df_savings.empty:
            for _, r in df_savings.iterrows():
                rates[int(r['accounts_id'])] = _fnum(r.get('apy_pct_last'))
        for _aid, _info in schedules_by_account.items():
            _sch = _schedule_for_date(_info['schedules'], today)
            if _sch and _sch['tiers']:
                _bal = max(_info['balance'], 0.0)
                rates[_aid] = (_tiered_interest(_sch, _bal, 365) / _bal * 100.0) if _bal > 0 else _sch['tiers'][0][2]
        with get_db() as conn:
            account_alerts = build_account_alerts(conn, today, cutoff, acct_ids, min_balance, recur_rows + seasonal_rows, interest_rows, rates)

    if from_date:
        _in = lambda rows: [r for r in rows if str(r.get('date', ''))[:10] >= from_date]
        scheduled, template_rows, recur_rows, seasonal_rows = _in(scheduled), _in(template_rows), _in(recur_rows), _in(seasonal_rows)
        dividend_rows, interest_rows, bond_rows = _in(dividend_rows), _in(interest_rows), _in(bond_rows)
        owed_rows = _in(owed_rows)

    sched_in  = sum(r['amount_eur'] for r in scheduled if r['amount_eur'] > 0)
    sched_out = sum(r['amount_eur'] for r in scheduled if r['amount_eur'] < 0)
    tmpl_in   = sum(r['amount_eur'] for r in template_rows if r['amount_eur'] > 0)
    tmpl_out  = sum(r['amount_eur'] for r in template_rows if r['amount_eur'] < 0)
    seas_in   = sum(r['amount_eur'] for r in seasonal_rows if r['amount_eur'] > 0)
    seas_out  = sum(r['amount_eur'] for r in seasonal_rows if r['amount_eur'] < 0)
    recur_in  = sum(r['amount_eur'] for r in recur_rows if r['amount_eur'] > 0)
    recur_out = sum(r['amount_eur'] for r in recur_rows if r['amount_eur'] < 0)
    div_in    = sum(r['amount_eur'] for r in dividend_rows)
    int_in    = sum(r['amount_eur'] for r in interest_rows)
    bond_in   = sum(r['amount_eur'] for r in bond_rows)
    owed_in   = sum(r['amount_eur'] for r in owed_rows)

    return {
        'account_alerts': account_alerts,
        'scheduled': scheduled,
        'templates': template_rows,
        'recurring': recur_rows,
        'seasonal': seasonal_rows,
        'dividends': dividend_rows,
        'interest': interest_rows,
        'bonds': bond_rows,
        'owed': owed_rows,
        'owed_late': owed_late,
        'metrics': {
            'sched_in':  round(sched_in,  2),
            'sched_out': round(sched_out, 2),
            'tmpl_in':   round(tmpl_in,   2),
            'tmpl_out':  round(tmpl_out,  2),
            'recur_in':  round(recur_in,  2),
            'recur_out': round(recur_out, 2),
            'seas_in':   round(seas_in,   2),
            'seas_out':  round(seas_out,  2),
            'div_in':    round(div_in,    2),
            'int_in':    round(int_in,    2),
            'bond_in':   round(bond_in,   2),
            'owed_in':   round(owed_in,   2),
            'net_total': round(sched_in + sched_out + tmpl_in + tmpl_out + recur_in + recur_out + seas_in + seas_out + div_in + int_in + bond_in + owed_in, 2),
        },
    }


@router.get("/budgets")
def get_budgets(year: int = Query(2024), month: Optional[int] = Query(None)):
    """Budget entries by category and year — the user's own (the household's, for an admin)."""
    from database.queries import ensure_budgets_table
    ensure_budgets_table()
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT b.Budget_Id AS id, b.Year AS year, b.Categories_Id AS categories_id,
                   c.Categories_Name AS category_name, b.Budget_Amount AS budget_amount
            FROM Annual_Budgets b
            JOIN Categories c ON c.Categories_Id = b.Categories_Id
            WHERE b.Year = %(year)s AND b.Owner_Users_Id IS NOT DISTINCT FROM %(owner)s
            ORDER BY c.Categories_Name
        """, conn, params={"year": year, "owner": owner_now()})
    return _df_to_list(df)


@router.post("/budgets")
def upsert_budget(data: dict):
    from database.connection import get_connection
    from database.queries import ensure_budgets_table
    from fastapi import HTTPException
    ensure_budgets_table()
    conn = get_connection()
    try:
        cur = conn.cursor()
        bid = data.get('id')
        if bid:
            cur.execute(
                "UPDATE Annual_Budgets SET Budget_Amount=%s WHERE Budget_Id=%s AND Owner_Users_Id IS NOT DISTINCT FROM %s",
                (data.get('budget_amount'), bid, owner_now())
            )
            if cur.rowcount == 0:
                raise HTTPException(404, "No such budget")
        else:
            cur.execute("""
                INSERT INTO Annual_Budgets (Year, Categories_Id, Budget_Amount, Owner_Users_Id)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (Year, Categories_Id, (COALESCE(Owner_Users_Id, 0))) DO UPDATE SET Budget_Amount = EXCLUDED.Budget_Amount
                RETURNING Budget_Id
            """, (data.get('year'), data.get('categories_id'), data.get('budget_amount'), owner_now()))
            row = cur.fetchone()
            if row:
                bid = row[0]
        conn.commit()
        return {"id": bid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/budgets/{bid}")
def delete_budget(bid: int):
    from database.connection import get_connection
    from fastapi import HTTPException
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("DELETE FROM Annual_Budgets WHERE Budget_Id=%s AND Owner_Users_Id IS NOT DISTINCT FROM %s", (bid, owner_now()))
        conn.commit()
        return {"deleted": bid}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.get("/category-breakdown")
def get_category_breakdown(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
):
    """Hierarchical category spending breakdown."""
    with get_db() as conn:
        df = pd.read_sql("""
        WITH RECURSIVE CategoryHierarchy AS (
            SELECT Categories_Id, Categories_Name::TEXT AS Full_Path,
                   Categories_Type::TEXT AS Categories_Type, Categories_Id_Parent, 0 AS Level
            FROM Categories WHERE Categories_Id_Parent IS NULL
            UNION ALL
            SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name,
                   c.Categories_Type::TEXT, c.Categories_Id_Parent, ch.Level + 1
            FROM Categories c JOIN CategoryHierarchy ch ON c.Categories_Id_Parent = ch.Categories_Id
        )
        SELECT
            COALESCE(cat.Full_Path, 'Uncategorized') AS category,
            cat.Categories_Type AS type,
            SUM(CASE WHEN cat.Categories_Type IN ('Expense','Tax') THEN -COALESCE(s.Amount, t.Total_Amount)
                 WHEN cat.Categories_Type IN ('Income','Interest') THEN COALESCE(s.Amount, t.Total_Amount)
                 ELSE ABS(COALESCE(s.Amount, t.Total_Amount)) END) AS total
        FROM Transactions t
        LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN CategoryHierarchy cat ON s.Categories_Id = cat.Categories_Id
        JOIN Accounts a ON t.Accounts_Id = a.Accounts_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start_date)s AND %(end_date)s
          AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
          AND t.accounts_id_target IS NULL
        GROUP BY 1, 2
        ORDER BY total DESC
        """, conn, params={"start_date": start_date, "end_date": end_date})
    return _df_to_list(df)


# ── Net Worth by Account (pivot data) ────────────────────────────────────────
@router.get("/net-worth-by-account")
def get_net_worth_by_account(
    start_date: str = Query("2020-01-01"),
    end_date: str = Query("2099-12-31"),
    grouping: str = Query("month"),
):
    trunc_map = {"month": "month", "quarter": "quarter", "year": "year"}
    intv_map  = {"month": "1 month", "quarter": "3 months", "year": "1 year"}
    trunc_unit  = trunc_map.get(grouping, "month")
    pg_interval = intv_map.get(grouping, "1 month")

    eff_end = f"LEAST('{end_date}'::date, CURRENT_DATE)"
    query = f"""
    WITH
    -- Just the "natural" bucket-end dates (unchanged from before the Start Date baseline
    -- feature) — used below to tell a genuine display bucket apart from period_dates' extra
    -- start_date-only row.
    natural_periods AS (
        SELECT (gs - INTERVAL '1 day')::date AS period_end
        FROM generate_series(
            date_trunc('{trunc_unit}', '{start_date}'::date) + '{pg_interval}'::interval,
            date_trunc('{trunc_unit}', {eff_end}),
            '{pg_interval}'::interval
        ) gs
        UNION SELECT {eff_end}
    ),
    period_dates AS (
        -- Also includes the exact start_date as its own period (not just bucket-end dates), so
        -- the earliest period is the same real anchor point regardless of grouping — without
        -- this, Year grouping's first bucket lands ~1 year after start_date while Month's lands
        -- only ~1 month after it, making the "change since start_date" KPI silently measure
        -- from a different date per grouping. A plain single-column UNION so that when
        -- start_date already falls exactly on a bucket-end date (e.g. 2020-12-31 with Year
        -- grouping), it collapses back to one row rather than two identical-period_end rows —
        -- two rows here would make every downstream `(SELECT fx_rate FROM daily_fx WHERE
        -- period_end=... )` scalar subquery return more than one row and error out.
        SELECT period_end FROM natural_periods
        UNION SELECT '{start_date}'::date ORDER BY 1
    ),
    daily_fx AS (
        SELECT p.period_end, cur.Currencies_Id,
            (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=cur.Currencies_Id AND Date<=p.period_end ORDER BY Date DESC LIMIT 1) AS fx_rate
        FROM period_dates p CROSS JOIN Currencies cur WHERE cur.Currencies_ShortName != 'EUR'
    ),
    cash_bal AS (
        SELECT p.period_end, a.Accounts_Id, a.Accounts_Name, a.Accounts_Type, a.Is_Active,
            CASE WHEN a.Accounts_Type IN ('Real Estate','Vehicle','Asset')
                 THEN GREATEST(0, a.Accounts_Balance - COALESCE((SELECT SUM(Total_Amount) FROM Transactions WHERE Accounts_Id=a.Accounts_Id AND Date>p.period_end AND NOT COALESCE(Is_Draft, FALSE)),0))
                 ELSE a.Accounts_Balance - COALESCE((SELECT SUM(Total_Amount) FROM Transactions WHERE Accounts_Id=a.Accounts_Id AND Date>p.period_end AND NOT COALESCE(Is_Draft, FALSE)),0)
            END * COALESCE((SELECT fx_rate FROM daily_fx WHERE period_end=p.period_end AND Currencies_Id=a.Currencies_Id),1) AS balance_eur
        FROM period_dates p CROSS JOIN Accounts a
        WHERE a.Accounts_Type NOT IN ('Brokerage','Margin','Pension','Other Investment')
    ),
    {SPLITS_CTE},
    inv_universe AS (SELECT DISTINCT Securities_Id, Accounts_Id FROM Investments WHERE Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut')),
    inv_accounts AS (SELECT DISTINCT Accounts_Id FROM inv_universe),
    inv_bal AS (
        SELECT p.period_end, a.Accounts_Id, a.Accounts_Name, a.Accounts_Type, a.Is_Active,
            SUM(GREATEST(COALESCE((
                SELECT SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                FROM Investments i2 WHERE i2.Securities_Id=iu.Securities_Id AND i2.Accounts_Id=iu.Accounts_Id AND i2.Date<=p.period_end
            ),0),0) * COALESCE({price_on('iu.Securities_Id', 'p.period_end')},0)
            * COALESCE((SELECT fx_rate FROM daily_fx WHERE period_end=p.period_end AND Currencies_Id=s.Currencies_Id),1)) AS balance_eur
        FROM period_dates p CROSS JOIN inv_universe iu
        JOIN Accounts a ON iu.Accounts_Id=a.Accounts_Id
        JOIN Securities s ON iu.Securities_Id=s.Securities_Id
        WHERE a.Accounts_Type IN ('Brokerage','Margin','Pension','Other Investment')
        GROUP BY p.period_end, a.Accounts_Id, a.Accounts_Name, a.Accounts_Type, a.Is_Active
    ),
    pension_bal AS (
        SELECT p.period_end, a.Accounts_Id, a.Accounts_Name, a.Accounts_Type, a.Is_Active,
            GREATEST(0, a.Accounts_Balance - COALESCE((
                SELECT SUM(CASE WHEN Action IN ('CashIn','IntInc') THEN Total_Amount_AccCur WHEN Action='CashOut' THEN -Total_Amount_AccCur ELSE 0 END)
                FROM Investments WHERE Accounts_Id=a.Accounts_Id AND Date>p.period_end
            ),0)) * COALESCE((SELECT fx_rate FROM daily_fx WHERE period_end=p.period_end AND Currencies_Id=a.Currencies_Id),1) AS balance_eur
        FROM period_dates p CROSS JOIN Accounts a
        WHERE a.Accounts_Type IN ('Pension','Other Investment')
          AND a.Accounts_Id NOT IN (SELECT Accounts_Id FROM inv_accounts)
    )
    SELECT period_end::text AS period,
           (period_end = '{start_date}'::date) AS is_baseline,
           EXISTS(SELECT 1 FROM natural_periods np WHERE np.period_end = combined.period_end) AS is_display_period,
           accounts_id, accounts_name, accounts_type, is_active,
           ROUND(COALESCE(balance_eur,0)::numeric,2) AS balance_eur,
           -- a margin financing account (database/margin.py) is grouped with Investments, not Other Liabilities
           EXISTS (SELECT 1 FROM Margin_Offset_Accounts mf WHERE mf.Offset_Accounts_Id = combined.accounts_id) AS is_margin_financing
    FROM (SELECT * FROM cash_bal UNION ALL SELECT * FROM inv_bal UNION ALL SELECT * FROM pension_bal) combined
    WHERE balance_eur IS NOT NULL
    ORDER BY period_end, accounts_type, accounts_name
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn)
    return _df_to_list(df)


@router.get("/credit-rating")
def get_credit_rating(end_date: str = Query("2099-12-31")):
    """Every bank account and holding with the rating behind it (database/credit_rating.py). All accounts: the page narrows them to the preset."""
    from database.credit_rating import BANDS, lines
    try:
        as_of = min(_dt.date.fromisoformat(end_date), _dt.date.today()).isoformat()
    except ValueError:
        raise HTTPException(422, "end_date must be a date (YYYY-MM-DD)")
    with get_db() as conn:
        return {"as_of": as_of, "bands": BANDS, "lines": lines(conn, as_of)}


# ── Investment Positions History ──────────────────────────────────────────────
@router.get("/investment-positions-history")
def get_investment_positions_history(start_date: str = Query("2020-01-01"), account_ids: Optional[str] = Query(None)):
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "Accounts_Id")
    query = f"""
    WITH RECURSIVE months AS (
        SELECT (date_trunc('month', %(start_date)s::date) + INTERVAL '1 month' - INTERVAL '1 day')::date AS d
        UNION ALL
        SELECT (date_trunc('month', d + INTERVAL '1 month') + INTERVAL '1 month' - INTERVAL '1 day')::date
        FROM months WHERE d < date_trunc('month', CURRENT_DATE)
    ),
    dates AS (SELECT d FROM months WHERE d <= CURRENT_DATE UNION SELECT CURRENT_DATE::date),
    {SPLITS_CTE},
    inv_universe AS (SELECT DISTINCT Securities_Id, Accounts_Id FROM Investments WHERE Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut'){acct_clause}),
    qty_at AS (
        SELECT dt.d AS date_pt, iu.Securities_Id, iu.Accounts_Id,
            GREATEST(COALESCE((
                SELECT SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                FROM Investments WHERE Securities_Id=iu.Securities_Id AND Accounts_Id=iu.Accounts_Id AND Date<=dt.d
            ),0),0) AS qty_at_date
        FROM dates dt CROSS JOIN inv_universe iu
    )
    SELECT qa.date_pt::text AS date, a.Accounts_Id AS accounts_id, a.Accounts_Name AS accounts_name,
        SUM(qa.qty_at_date
            * COALESCE({price_on('qa.Securities_Id', 'qa.date_pt')},0)
            * COALESCE((SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=s.Currencies_Id AND Date<=qa.date_pt ORDER BY Date DESC LIMIT 1),1)
        ) AS value_eur
    FROM qty_at qa
    JOIN Accounts a ON qa.Accounts_Id=a.Accounts_Id
    JOIN Securities s ON qa.Securities_Id=s.Securities_Id
    WHERE qa.qty_at_date > 0
    GROUP BY qa.date_pt, a.Accounts_Id, a.Accounts_Name
    ORDER BY qa.date_pt ASC, a.Accounts_Name ASC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": start_date})
    return _df_to_list(df)


@router.get("/holdings-snapshot")
def get_holdings_snapshot(as_of: str = Query(None), account_ids: Optional[str] = Query(None)):
    """Per-security holdings snapshot at a given date (default: today)."""
    as_of_date = as_of or "CURRENT_DATE"
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "Accounts_Id")
    # Use parameter binding for user-supplied dates; fall back to CURRENT_DATE literal
    params: dict = {}
    if as_of:
        date_expr = "%(as_of)s::date"
        params["as_of"] = as_of
    else:
        date_expr = "CURRENT_DATE"
    query = f"""
    WITH inv_universe AS (
        SELECT DISTINCT Securities_Id, Accounts_Id
        FROM Investments WHERE Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut'){acct_clause}
    ),
    qty_at AS (
        SELECT iu.Securities_Id, iu.Accounts_Id,
            GREATEST(COALESCE((
                SELECT SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                               WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                FROM Investments
                WHERE Securities_Id = iu.Securities_Id
                  AND Accounts_Id   = iu.Accounts_Id
                  AND Date <= {date_expr}
            ), 0), 0) AS qty
        FROM inv_universe iu
    ),
    prices_at AS ({prices_at(date_expr)}),
    fx_at AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX
        WHERE Date <= {date_expr}
        ORDER BY Currencies_Id_1, Date DESC
    )
    SELECT
        a.Accounts_Id                                              AS accounts_id,
        a.Accounts_Name                                            AS account,
        a.Accounts_Type                                            AS account_type,
        s.Securities_Name                                          AS security,
        s.Ticker                                                   AS ticker,
        s.Securities_Type                                          AS type,
        c.Currencies_ShortName                                     AS currency,
        q.qty                                                      AS quantity,
        COALESCE(p.Close, 0)                                       AS price,
        p.Date::text                                               AS price_date,
        ROUND((q.qty * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1))::numeric, 2) AS value_eur
    FROM qty_at q
    JOIN Accounts   a  ON a.Accounts_Id   = q.Accounts_Id
    JOIN Securities s  ON s.Securities_Id = q.Securities_Id
    JOIN Currencies c  ON c.Currencies_Id = s.Currencies_Id
    LEFT JOIN prices_at p  ON p.Securities_Id  = q.Securities_Id
    LEFT JOIN fx_at     fx ON fx.Currencies_Id_1 = s.Currencies_Id
    WHERE q.qty > 0
    ORDER BY a.Accounts_Name, value_eur DESC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params=params if params else None)
    return _df_to_list(df)


# ── FX Exposure ───────────────────────────────────────────────────────────────
# ── Portfolio X-Ray ──────────────────────────────────────────────────────────
# Look-through ETF/Mutual Fund composition (cached in Fund_Composition /
# Fund_Top_Holdings by data/downloaders.py::download_fund_composition, sourced
# from yfinance's get_funds_data()) blended with direct stock/bond holdings,
# so allocation/sector/overlap views reflect what's actually inside the funds
# rather than treating each fund as an opaque single bucket. Every blended
# view adds an 'Uncovered Fund Exposure' bucket for held funds with no/partial
# Fund_Composition row, so totals still reconcile to ~100% of portfolio value.

@router.get("/xray/sector-weighting")
def get_xray_sector_weighting(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Sector summary, plus a per-security detail breakdown (which security
    contributed how much/what % to each sector, and which industry within that
    sector for direct holdings — Yahoo's fund sector weightings have no
    industry-level breakdown, so fund-attributed rows carry a NULL industry)
    for the UI's click-to-drill-down: sector -> industry -> securities.
    compare_date, when given, additionally computes the same breakdown as of that
    past date (point-in-time holdings/prices — see _pit_ctes) under "compare"/
    "compare_date". Sector weightings themselves always reflect today's fund
    data — Oikos has no historical version of a fund's own internal makeup."""
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        pit_params = {"as_of": as_of} if as_of else None
        holdings_cte = f"""
    WITH {fx_cte},
    {prices_cte},
    {h_src_cte},
    holdings_value AS (
        SELECT h.Securities_Id, s.Securities_Type::text AS sec_type,
               COALESCE(
                   NULLIF(TRIM(s.Sector),''),
                   CASE s.Securities_Type::text WHEN 'Crypto' THEN 'Crypto' WHEN 'Commodity' THEN 'Commodities' END,
                   'Other / Unknown'
               ) AS sector,
               SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur
        FROM h_src h JOIN Securities s ON h.Securities_Id=s.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
        WHERE h.Quantity > 0{acct_clause}
        GROUP BY h.Securities_Id, s.Securities_Type, sector
    )
    """
        detail_cte = """
    , direct_detail AS (
        SELECT hv.sector,
               COALESCE(NULLIF(TRIM(s.Industry),''), 'Other / Unknown') AS industry,
               hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur
        FROM holdings_value hv JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type NOT IN ('ETF','Mutual Fund')
    ),
    fund_detail_split AS (
        -- Yahoo's own sector-weighting keys are underscore_separated except
        -- 'realestate' (no underscore) — special-cased so it reads "Real Estate"
        -- like the GICS sector name direct holdings already use, instead of
        -- "Realestate" landing as a separate, near-duplicate bucket. Yahoo's
        -- fund sector weightings have no industry-level breakdown, so these
        -- rows carry a NULL industry — the UI groups them into their own
        -- "Fund Look-Through" bucket rather than dropping them silently.
        -- COALESCE(Manual_Overrides->'Sector_Weightings', Sector_Weightings) throughout
        -- this CTE (and its IS NULL/NOT NULL siblings below) lets a manually-entered
        -- breakdown (Security Detail -> Composition & Holdings, for a fund Yahoo has no
        -- sector data for at all) stand in for Yahoo's own, same convention as every
        -- other *_Override field.
        SELECT CASE WHEN je.key = 'realestate' THEN 'Real Estate' ELSE INITCAP(REPLACE(je.key,'_',' ')) END AS sector,
               NULL::text AS industry,
               hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker,
               hv.value_eur * je.value::numeric AS value_eur
        FROM holdings_value hv
        JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        CROSS JOIN LATERAL jsonb_each_text(COALESCE(fc.Manual_Overrides->'Sector_Weightings', fc.Sector_Weightings)) AS je(key, value)
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND COALESCE(fc.Manual_Overrides->'Sector_Weightings', fc.Sector_Weightings) IS NOT NULL
    ),
    fund_detail_override AS (
        -- Yahoo has no sector weightings for this fund, but the user already
        -- manually classified it via the Asset Class Override (e.g. a physical
        -- commodity ETC) — reuse that instead of leaving it "Uncovered".
        SELECT fc.Asset_Class_Override AS sector, NULL::text AS industry, hv.Securities_Id AS securities_id,
               s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur
        FROM holdings_value hv
        JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND COALESCE(fc.Manual_Overrides->'Sector_Weightings', fc.Sector_Weightings) IS NULL AND fc.Asset_Class_Override IS NOT NULL
    ),
    fund_detail_bond_fallback AS (
        -- Yahoo doesn't provide GICS-style sector weightings for bond funds at
        -- all (sector weighting is an equity-fund concept) — a bond-dominant
        -- fund isn't really "uncovered", it just has no sector breakdown to
        -- give. Bucketed separately from Bond Quality's own credit-rating
        -- split (Fund_Composition.Bond_Ratings), which is a different, more
        -- reliable signal than trying to infer a single sector from it.
        SELECT 'Bonds (No Sector Data)' AS sector, NULL::text AS industry, hv.Securities_Id AS securities_id,
               s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur
        FROM holdings_value hv
        JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND COALESCE(fc.Manual_Overrides->'Sector_Weightings', fc.Sector_Weightings) IS NULL AND fc.Asset_Class_Override IS NULL
          AND COALESCE(fc.Asset_Bond_Pct,0) >= 0.7
    ),
    fund_detail AS (
        SELECT * FROM fund_detail_split
        UNION ALL SELECT * FROM fund_detail_override
        UNION ALL SELECT * FROM fund_detail_bond_fallback
    ),
    uncovered_detail AS (
        SELECT 'Uncovered Fund Exposure' AS sector, NULL::text AS industry, hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur
        FROM holdings_value hv JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund')
          AND NOT EXISTS (
              SELECT 1 FROM Fund_Composition fc WHERE fc.Securities_Id=hv.Securities_Id
                AND (COALESCE(fc.Manual_Overrides->'Sector_Weightings', fc.Sector_Weightings) IS NOT NULL OR fc.Asset_Class_Override IS NOT NULL OR COALESCE(fc.Asset_Bond_Pct,0) >= 0.7)
          )
    ),
    detail_combined AS (
        SELECT * FROM direct_detail
        UNION ALL SELECT * FROM fund_detail
        UNION ALL SELECT * FROM uncovered_detail
    )
    """
        summary_query = holdings_cte + detail_cte + """
    , totals AS (SELECT SUM(value_eur) AS grand_total FROM detail_combined)
    SELECT sector, ROUND(SUM(value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(value_eur)/NULLIF((SELECT grand_total FROM totals),0)*100)::numeric,2) AS pct
    FROM detail_combined GROUP BY sector ORDER BY value_eur DESC
    """
        detail_query = holdings_cte + detail_cte + """
    , sector_totals AS (SELECT sector, SUM(value_eur) AS sector_total FROM detail_combined GROUP BY sector)
    SELECT dc.sector, dc.industry, dc.securities_id, dc.name, dc.ticker,
           ROUND(SUM(dc.value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(dc.value_eur)/NULLIF(st.sector_total,0)*100)::numeric,2) AS pct
    FROM detail_combined dc JOIN sector_totals st ON st.sector = dc.sector
    GROUP BY dc.sector, dc.industry, dc.securities_id, dc.name, dc.ticker, st.sector_total
    ORDER BY dc.sector, value_eur DESC
    """
        with get_db() as conn:
            summary_df = pd.read_sql(summary_query, conn, params=pit_params)
            detail_df = pd.read_sql(detail_query, conn, params=pit_params)
        return {"summary": _df_to_list(summary_df), "detail": _df_to_list(detail_df)}

    result = _run(None)
    if compare_date:
        result["compare"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


@router.get("/xray/asset-allocation")
def get_xray_asset_allocation(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Asset-class summary, plus a per-security detail breakdown (which security
    contributed how much/what % to each class) for the UI's click-to-drill-down.
    Cash/Bank accounts (Cash, Checking, Savings, Credit Card) in the preset also
    contribute their balance to the 'Cash' bucket — Holdings alone would
    otherwise never surface real cash, only a fund's own cash sleeve.
    compare_date, when given, additionally computes the same breakdown as of that
    past date (point-in-time holdings/prices/cash balances — see _pit_ctes/
    _pit_cash_balance_expr) and returns it under "compare"/"compare_date". Fund
    composition (the split within fund_detail_split below) always reflects today's
    data, since Oikos has no historical version of a fund's own internal makeup."""
    parsed_acct_ids = _parse_account_ids(account_ids)
    acct_clause = _acct_clause(parsed_acct_ids, "h.Accounts_Id")
    cash_clause = _acct_clause(parsed_acct_ids, "a.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        cash_balance_expr = _pit_cash_balance_expr(as_of)
        pit_params = {"as_of": as_of} if as_of else None
        holdings_cte = f"""
        WITH {fx_cte},
        {prices_cte},
        {h_src_cte},
        holdings_value AS (
            SELECT h.Securities_Id, s.Securities_Type::text AS sec_type,
                   SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur,
                   SUM(h.Quantity * COALESCE(hc.Fifo_Avg_Cost_EUR, hc.Fifo_Avg_Price * COALESCE(fx.FX_Rate,1), 0)) AS cost_basis_eur
            FROM h_src h JOIN Securities s ON h.Securities_Id=s.Securities_Id
            LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
            LEFT JOIN Holdings hc ON hc.Securities_Id=h.Securities_Id AND hc.Accounts_Id=h.Accounts_Id
            WHERE h.Quantity > 0{acct_clause}
            GROUP BY h.Securities_Id, s.Securities_Type
        )
        """
        detail_cte = f"""
        , direct_cash AS (
            SELECT 'Cash' AS asset_class, NULL::integer AS securities_id, a.Accounts_Name AS name, NULL::text AS ticker,
                   {cash_balance_expr} * COALESCE(fx.FX_Rate,1) AS value_eur,
                   NULL::numeric AS sec_cost_basis_eur, NULL::numeric AS sec_total_value_eur
            FROM Accounts a
            LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
            WHERE a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin','Real Estate','Vehicle','Asset','Liability')
              AND a.Is_Active = TRUE AND a.Accounts_Balance != 0{cash_clause}
        ),
    direct_detail AS (
        SELECT CASE
                 WHEN hv.sec_type = 'Stock' THEN 'Stocks'
                 WHEN hv.sec_type = 'Bond' THEN 'Bonds'
                 WHEN hv.sec_type = 'CD' THEN 'Cash'
                 WHEN hv.sec_type = 'Crypto' THEN 'Crypto'
                 WHEN hv.sec_type = 'Commodity' THEN 'Commodities'
                 ELSE 'Other'
               END AS asset_class,
               hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur,
               hv.cost_basis_eur AS sec_cost_basis_eur, hv.value_eur AS sec_total_value_eur
        FROM holdings_value hv JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type NOT IN ('ETF','Mutual Fund')
    ),
    fund_detail_override AS (
        -- Manual override (e.g. a physical commodity ETC Yahoo lumps entirely
        -- into its generic "other" bucket) — routes the fund's whole value to
        -- one class instead of splitting across Yahoo's 6 asset buckets.
        SELECT fc.Asset_Class_Override AS asset_class, hv.Securities_Id AS securities_id,
               s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur,
               hv.cost_basis_eur AS sec_cost_basis_eur, hv.value_eur AS sec_total_value_eur
        FROM holdings_value hv
        JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND fc.Asset_Class_Override IS NOT NULL
    ),
    fund_detail_split AS (
        -- A fund's own cash sleeve (an equity or bond ETF keeps a little cash to
        -- settle trades and flows) is folded into the fund's main class, so the
        -- Cash bucket holds real cash: cash accounts, CDs and funds that are
        -- mostly cash (cash their largest class, e.g. a money-market fund).
        SELECT CASE WHEN b.asset_class = 'Cash' THEN dom.asset_class ELSE b.asset_class END AS asset_class,
               hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker,
               hv.value_eur * b.pct AS value_eur,
               hv.cost_basis_eur AS sec_cost_basis_eur, hv.value_eur AS sec_total_value_eur
        FROM holdings_value hv
        JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        CROSS JOIN LATERAL (VALUES
            ('Stocks',      fc.Asset_Stock_Pct),
            ('Bonds',       fc.Asset_Bond_Pct),
            ('Cash',        fc.Asset_Cash_Pct),
            ('Preferred',   fc.Asset_Preferred_Pct),
            ('Convertible', fc.Asset_Convertible_Pct),
            ('Other',       fc.Asset_Other_Pct)
        ) AS b(asset_class, pct)
        CROSS JOIN LATERAL (
            -- the fund's largest class (ties: the listed order, Cash last)
            SELECT m.asset_class FROM (VALUES
                ('Stocks', fc.Asset_Stock_Pct, 1), ('Bonds', fc.Asset_Bond_Pct, 2),
                ('Preferred', fc.Asset_Preferred_Pct, 3), ('Convertible', fc.Asset_Convertible_Pct, 4),
                ('Other', fc.Asset_Other_Pct, 5), ('Cash', fc.Asset_Cash_Pct, 6)
            ) AS m(asset_class, pct, ord)
            WHERE m.pct IS NOT NULL
            ORDER BY m.pct DESC, m.ord
            LIMIT 1
        ) AS dom
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND fc.Asset_Class_Override IS NULL
          AND b.pct IS NOT NULL AND b.pct > 0
    ),
    fund_detail AS (
        SELECT * FROM fund_detail_override
        UNION ALL SELECT * FROM fund_detail_split
    ),
    uncovered_detail AS (
        SELECT 'Uncovered Fund Exposure' AS asset_class,
               hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker, hv.value_eur,
               hv.cost_basis_eur AS sec_cost_basis_eur, hv.value_eur AS sec_total_value_eur
        FROM holdings_value hv JOIN Securities s ON s.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund')
          AND NOT EXISTS (
              SELECT 1 FROM Fund_Composition fc WHERE fc.Securities_Id=hv.Securities_Id
                AND fc.Asset_Class_Override IS NOT NULL
          )
          AND NOT EXISTS (
              SELECT 1 FROM Fund_Composition fc WHERE fc.Securities_Id=hv.Securities_Id
                AND (fc.Asset_Stock_Pct IS NOT NULL OR fc.Asset_Bond_Pct IS NOT NULL OR fc.Asset_Cash_Pct IS NOT NULL)
          )
    ),
    detail_combined AS (
        SELECT * FROM direct_cash
        UNION ALL SELECT * FROM direct_detail
        UNION ALL SELECT * FROM fund_detail
        UNION ALL SELECT * FROM uncovered_detail
    )
    """
        summary_query = holdings_cte + detail_cte + """
    , totals AS (SELECT SUM(value_eur) AS grand_total FROM detail_combined)
    , by_class AS (SELECT asset_class, SUM(value_eur) AS value_eur FROM detail_combined GROUP BY asset_class)
    SELECT bc.asset_class, ROUND(bc.value_eur::numeric,2) AS value_eur,
           ROUND((bc.value_eur/NULLIF(t.grand_total,0)*100)::numeric,2) AS pct,
           COALESCE(xat.Target_Pct, 0) AS target_pct,
           ROUND((bc.value_eur/NULLIF(t.grand_total,0)*100 - COALESCE(xat.Target_Pct,0))::numeric,2) AS delta_pct,
           ROUND(((COALESCE(xat.Target_Pct,0) - bc.value_eur/NULLIF(t.grand_total,0)*100)/100*t.grand_total)::numeric,2) AS rebalance_eur
    FROM by_class bc
    CROSS JOIN totals t
    LEFT JOIN XRay_Allocation_Targets xat ON xat.Asset_Class = bc.asset_class
    ORDER BY bc.value_eur DESC
    """
        detail_query = holdings_cte + detail_cte + """
    , class_totals AS (SELECT asset_class, SUM(value_eur) AS class_total FROM detail_combined GROUP BY asset_class)
    SELECT dc.asset_class, dc.securities_id, dc.name, dc.ticker,
           ROUND(SUM(dc.value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(dc.value_eur)/NULLIF(ct.class_total,0)*100)::numeric,2) AS pct,
           CASE WHEN MAX(dc.sec_cost_basis_eur) > 0
                THEN ROUND(((MAX(dc.sec_total_value_eur) - MAX(dc.sec_cost_basis_eur)) / MAX(dc.sec_cost_basis_eur) * 100)::numeric, 2)
                ELSE NULL END AS unrealized_pnl_pct
    FROM detail_combined dc JOIN class_totals ct ON ct.asset_class = dc.asset_class
    GROUP BY dc.asset_class, dc.securities_id, dc.name, dc.ticker, ct.class_total
    ORDER BY dc.asset_class, value_eur DESC
    """
        with get_db() as conn:
            summary_df = pd.read_sql(summary_query, conn, params=pit_params)
            detail_df = pd.read_sql(detail_query, conn, params=pit_params)
        return {"summary": _df_to_list(summary_df), "detail": _df_to_list(detail_df)}

    result = _run(None)
    if compare_date:
        result["compare"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


@router.get("/xray/asset-allocation-targets")
def get_xray_asset_allocation_targets():
    """Saved target percentages for X-Ray Asset Allocation's look-through classes."""
    with get_db() as conn:
        df = pd.read_sql(
            "SELECT Asset_Class AS asset_class, Target_Pct AS target_pct FROM XRay_Allocation_Targets ORDER BY Asset_Class",
            conn,
        )
    return _df_to_list(df)


@router.post("/xray/asset-allocation-targets")
def save_xray_asset_allocation_targets(payload: dict):
    """Upsert {asset_class: target_pct} map into XRay_Allocation_Targets."""
    with get_db() as conn:
        cur = conn.cursor()
        for asset_class, pct in payload.items():
            cur.execute(
                """INSERT INTO XRay_Allocation_Targets (Asset_Class, Target_Pct)
                   VALUES (%s, %s)
                   ON CONFLICT (Asset_Class)
                   DO UPDATE SET Target_Pct = EXCLUDED.Target_Pct""",
                (asset_class, float(pct)),
            )
    return {"ok": True}


# Morningstar's two 3x3 grids, as stored in Fund_Composition.Morningstar_Style_Box / Category_Override (data/morningstar.py).
_STYLE_GRID = {
    "Large Value", "Large Blend", "Large Growth", "Mid-Cap Value", "Mid-Cap Blend", "Mid-Cap Growth",
    "Small Value", "Small Blend", "Small Growth",
    "High Quality / Limited Duration", "High Quality / Moderate Duration", "High Quality / Extensive Duration",
    "Medium Quality / Limited Duration", "Medium Quality / Moderate Duration", "Medium Quality / Extensive Duration",
    "Low Quality / Limited Duration", "Low Quality / Moderate Duration", "Low Quality / Extensive Duration",
}


def _fund_style_row(r) -> dict:
    """One fund's place in the Style Box report: its grid square (None when it has no grid — commodity and money-market funds), the bucket
    it falls into otherwise, and its Morningstar category. A square or category set by hand wins over Morningstar's."""
    def num(k):
        v = r.get(k)
        return 0.0 if v is None or pd.isna(v) else float(v)

    def txt(k):                                   # pandas hands a missing text back as NaN, which is truthy
        v = r.get(k)
        return None if v is None or (isinstance(v, float) and pd.isna(v)) or v == "" else v

    box = txt("category_override") or txt("morningstar_style_box")
    grid = box if box in _STYLE_GRID else None
    cat = txt("morningstar_category_override") or txt("morningstar_category") or txt("category_name")
    text = f"{box or ''} {cat or ''}".lower()
    ac = txt("asset_class_override")
    if grid:
        other = None
    elif "commodit" in text or ac == "Commodities":
        other = "Commodities"
    elif "money market" in text or ac == "Cash" or num("asset_cash_pct") >= 0.7:
        other = "Cash & money market"
    elif "allocation" in text:
        other = "Allocation funds"
    else:
        other = "No Style Box"
    if not cat:                                  # no category anywhere: say what the fund is made of
        if num("asset_stock_pct") >= 0.7:
            cat = "Equity Fund (Uncategorized)"
        elif num("asset_bond_pct") >= 0.7:
            cat = "Bond Fund (Uncategorized)"
        elif num("asset_cash_pct") >= 0.7:
            cat = "Cash Fund (Uncategorized)"
        elif num("asset_stock_pct") > 0 and num("asset_bond_pct") > 0:
            cat = "Allocation Fund (Uncategorized)"
        else:
            cat = "N/A (no data)"
    return {
        "style_box": grid, "other": other, "category": cat,
        "broad_category": txt("morningstar_broad_category") or cat,
        "manual_style": bool(txt("category_override")),
        "manual_category": bool(txt("morningstar_category_override")),
    }


@router.get("/xray/style-box")
def get_xray_style_box(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Style Box report, as one flat list of holdings ("items") that the page groups two ways:
    - by Morningstar Style Box — the 3x3 equity grid (size x style) and the 3x3 bond grid (credit quality x duration); what has no grid
      (direct stocks/bonds, cash, commodity and money-market funds) goes to a few plain buckets (item.other);
    - by Morningstar Category (item.category, or item.broad_category for Morningstar's coarser group).
    Each item is a direct holding, a cash account or a fund, with its EUR value. A Style Box / category set by hand on the fund's Security
    Detail page wins over Morningstar's (data/morningstar.py). Cash & Savings accounts in the preset contribute a 'Cash' item, same
    account-type exclusion list the Asset Allocation X-Ray's cash bucket uses.
    compare_date, when given, additionally computes the same list as of that past date (point-in-time holdings/prices/cash balances — see
    _pit_ctes/_pit_cash_balance_expr) under "compare"/"compare_date". Category data itself always reflects today's fund data."""
    parsed_acct_ids = _parse_account_ids(account_ids)
    acct_clause = _acct_clause(parsed_acct_ids, "h.Accounts_Id")
    cash_clause = _acct_clause(parsed_acct_ids, "a.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        cash_balance_expr = _pit_cash_balance_expr(as_of)
        pit_params = {"as_of": as_of} if as_of else None
        holdings_cte = f"""
    WITH {fx_cte},
    {prices_cte},
    {h_src_cte},
    holdings_value AS (
        SELECT h.Securities_Id, s.Securities_Type::text AS sec_type,
               SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur
        FROM h_src h JOIN Securities s ON h.Securities_Id=s.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
        WHERE h.Quantity > 0{acct_clause}
        GROUP BY h.Securities_Id, s.Securities_Type
    )
    """
        holdings_query = holdings_cte + """
    SELECT hv.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker, hv.sec_type, hv.value_eur,
           fc.Category_Override AS category_override, fc.Morningstar_Style_Box AS morningstar_style_box,
           fc.Morningstar_Category_Override AS morningstar_category_override, fc.Morningstar_Category AS morningstar_category,
           fc.Morningstar_Broad_Category AS morningstar_broad_category, fc.Category_Name AS category_name,
           fc.Asset_Stock_Pct AS asset_stock_pct, fc.Asset_Bond_Pct AS asset_bond_pct, fc.Asset_Cash_Pct AS asset_cash_pct,
           fc.Asset_Class_Override AS asset_class_override
    FROM holdings_value hv
    JOIN Securities s ON s.Securities_Id = hv.Securities_Id
    LEFT JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
    """
        cash_query = holdings_cte + f"""
    , direct_cash AS (
        SELECT a.Accounts_Name AS name, {cash_balance_expr} * COALESCE(fx.FX_Rate,1) AS value_eur
        FROM Accounts a
        LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
        WHERE a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin','Real Estate','Vehicle','Asset','Liability')
          AND a.Is_Active = TRUE AND a.Accounts_Balance != 0{cash_clause}
    )
    SELECT name, value_eur FROM direct_cash
    """
        with get_db() as conn:
            hold_df = pd.read_sql(holdings_query, conn, params=pit_params)
            cash_df = pd.read_sql(cash_query, conn, params=pit_params)
        items = []
        for r in hold_df.to_dict(orient="records"):
            value = float(r["value_eur"] or 0)
            base = {"securities_id": int(r["securities_id"]), "name": r["name"], "ticker": r["ticker"], "value_eur": round(value, 2)}
            if r["sec_type"] in ("ETF", "Mutual Fund"):
                items.append({**base, "kind": "Fund", **_fund_style_row(r)})
            else:
                kind = {"Stock": "Direct Stocks", "Bond": "Direct Bonds", "Commodity": "Direct Commodities"}.get(r["sec_type"], "Direct Other")
                # in the grid view's plain buckets a direct commodity joins the commodity funds; the Category view keeps it as a direct holding
                other = "Commodities" if r["sec_type"] == "Commodity" else kind
                items.append({**base, "kind": kind, "style_box": None, "other": other, "category": kind, "broad_category": kind,
                              "manual_style": False, "manual_category": False})
        for r in cash_df.to_dict(orient="records"):
            if r["value_eur"] is None or pd.isna(r["value_eur"]):
                continue
            items.append({"securities_id": None, "name": r["name"], "ticker": None, "value_eur": round(float(r["value_eur"]), 2), "kind": "Cash",
                          "style_box": None, "other": "Cash", "category": "Cash", "broad_category": "Cash",
                          "manual_style": False, "manual_category": False})
        return {"items": [i for i in items if i["value_eur"]]}

    result = _run(None)
    if compare_date:
        result["compare"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


@router.get("/xray/bond-quality")
def get_xray_bond_quality(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Credit-quality + duration blend, plus a per-security detail breakdown for the
    UI's click-to-drill-down. Direct-bond duration is a years-to-maturity
    approximation (Maturity_Date - the as-of date, or today), not modified
    duration like the fund side. compare_date, when given, additionally computes
    the same breakdown as of that past date (point-in-time holdings/prices — see
    _pit_ctes) under "compare"/"compare_date". Credit-rating/duration data itself
    always reflects today's fund data — Oikos has no historical version of it."""
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        as_of_expr = "%(as_of)s::date" if as_of else "CURRENT_DATE"
        pit_params = {"as_of": as_of} if as_of else None
        holdings_cte = f"""
    WITH {fx_cte},
    {prices_cte},
    {h_src_cte},
    holdings_value AS (
        SELECT h.Securities_Id, s.Securities_Type::text AS sec_type, s.Maturity_Date, s.Issuer_Id,
               s.Securities_Name AS name, s.Ticker AS ticker,
               SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur
        FROM h_src h JOIN Securities s ON h.Securities_Id=s.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
        WHERE h.Quantity > 0{acct_clause}
        GROUP BY h.Securities_Id, s.Securities_Type, s.Maturity_Date, s.Issuer_Id, s.Securities_Name, s.Ticker
    )
    """
        detail_cte = f"""
    , fund_bond AS (
        -- Normalizes Yahoo's lowercase snake_case rating keys (aaa, bbb, us_government, ...)
        -- onto the same labels direct_bond hardcodes below, so e.g. a fund's 'bbb' bucket
        -- merges with a direct bond's 'BBB' instead of showing up as a separate 'Bbb' row.
        -- COALESCE(Manual_Overrides->'Bond_Ratings', Bond_Ratings) (and its IS NULL/NOT
        -- NULL siblings below, in `uncovered`) lets a manually-entered breakdown stand in
        -- for Yahoo's own, same convention as every other *_Override field.
        SELECT CASE UPPER(je.key)
                 WHEN 'AAA' THEN 'AAA'
                 WHEN 'AA' THEN 'AA'
                 WHEN 'A' THEN 'A'
                 WHEN 'BBB' THEN 'BBB'
                 WHEN 'BB' THEN 'BB'
                 WHEN 'B' THEN 'B'
                 WHEN 'BELOW_B' THEN 'Below B'
                 WHEN 'US_GOVERNMENT' THEN 'Us Government'
                 WHEN 'OTHER' THEN 'Other'
                 ELSE INITCAP(REPLACE(je.key,'_',' '))
               END AS quality,
               hv.Securities_Id AS securities_id, hv.name, hv.ticker,
               hv.value_eur * je.value::numeric AS value_eur,
               COALESCE((fc.Manual_Overrides->>'Bond_Duration')::numeric, fc.Bond_Duration) AS duration_years
        FROM holdings_value hv
        JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        CROSS JOIN LATERAL jsonb_each_text(COALESCE(fc.Manual_Overrides->'Bond_Ratings', fc.Bond_Ratings)) AS je(key, value)
        WHERE hv.sec_type IN ('ETF','Mutual Fund') AND COALESCE(fc.Manual_Overrides->'Bond_Ratings', fc.Bond_Ratings) IS NOT NULL
          -- a fund pinned to another asset class (cash, commodities, "other" — e.g. a swap-based fund) holds no credit exposure to rate
          AND (fc.Asset_Class_Override IS NULL OR fc.Asset_Class_Override = 'Bonds')
    ),
    direct_bond AS (
        -- Maps a linked Issuer's Moody's notch straight to a quality bucket;
        -- a bond with no issuer, or an issuer with no rating set, falls
        -- through to 'Direct / Unrated' (the prior always-on default).
        SELECT CASE
                 WHEN iss.Moodys = 'Aaa' THEN 'AAA'
                 WHEN iss.Moodys IN ('Aa1','Aa2','Aa3') THEN 'AA'
                 WHEN iss.Moodys IN ('A1','A2','A3') THEN 'A'
                 WHEN iss.Moodys IN ('Baa1','Baa2','Baa3') THEN 'BBB'
                 WHEN iss.Moodys IN ('Ba1','Ba2','Ba3') THEN 'BB'
                 WHEN iss.Moodys IN ('B1','B2','B3') THEN 'B'
                 WHEN iss.Moodys IN ('Caa1','Caa2','Caa3','Ca','C') THEN 'Below B'
                 ELSE 'Direct / Unrated'
               END AS quality,
               hv.Securities_Id AS securities_id, hv.name, hv.ticker, hv.value_eur,
               CASE WHEN hv.Maturity_Date IS NOT NULL
                    THEN EXTRACT(EPOCH FROM (hv.Maturity_Date::timestamp - {as_of_expr}::timestamp)) / (365.25*86400)
               END AS duration_years
        FROM holdings_value hv
        LEFT JOIN Issuers iss ON iss.Issuers_Id = hv.Issuer_Id
        WHERE hv.sec_type = 'Bond'
    ),
    uncovered AS (
        -- Only funds that actually hold bonds but lack a ratings breakdown belong here.
        -- Excludes funds we already know hold no bonds at all (e.g. commodity ETCs with
        -- Asset_Class_Override set, or Asset_Bond_Pct=0) so they don't inflate this bucket.
        SELECT 'Uncovered Fund Bond Exposure' AS quality,
               hv.Securities_Id AS securities_id, hv.name, hv.ticker, hv.value_eur,
               NULL::numeric AS duration_years
        FROM holdings_value hv
        LEFT JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
        WHERE hv.sec_type IN ('ETF','Mutual Fund')
          AND COALESCE(fc.Manual_Overrides->'Bond_Ratings', fc.Bond_Ratings) IS NULL
          AND (fc.Asset_Class_Override IS NULL OR fc.Asset_Class_Override = 'Bonds')
          AND COALESCE(fc.Asset_Bond_Pct, 1) > 0
    ),
    detail_combined AS (
        SELECT * FROM fund_bond
        UNION ALL SELECT * FROM direct_bond
        UNION ALL SELECT * FROM uncovered
    )
    """
        # "Us Government" isn't a rating rung alongside AAA/AA/A/BBB/... — it's Yahoo's
        # own issuer-type flag (government vs. corporate) living in the same flat
        # bond_ratings dict as the credit-rating buckets, and it doesn't sum to 100%
        # against them (e.g. a fund reporting a=59%, bbb=32%, aaa=9%, us_government=100%
        # all at once). Summing it into the same total as the rating buckets double-
        # counts exposure, so it's excluded from the rated total/percentages here and
        # surfaced separately as an informational stat instead.
        def _quality_rank(col: str) -> str:
            return f"""
            CASE {col}
                WHEN 'AAA' THEN 1 WHEN 'AA' THEN 2 WHEN 'A' THEN 3 WHEN 'BBB' THEN 4
                WHEN 'BB' THEN 5 WHEN 'B' THEN 6 WHEN 'Below B' THEN 7 WHEN 'Other' THEN 8
                WHEN 'Direct / Unrated' THEN 9 WHEN 'Uncovered Fund Bond Exposure' THEN 10
                ELSE 11
            END
        """
        summary_query = holdings_cte + detail_cte + f"""
    , rated AS (SELECT * FROM detail_combined WHERE quality != 'Us Government')
    , totals AS (SELECT SUM(value_eur) AS grand_total FROM rated)
    SELECT quality, ROUND(SUM(value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(value_eur)/NULLIF((SELECT grand_total FROM totals),0)*100)::numeric,2) AS pct,
           ROUND((SUM(value_eur * duration_years) / NULLIF(SUM(CASE WHEN duration_years IS NOT NULL THEN value_eur END), 0))::numeric,2) AS avg_duration_years
    FROM rated GROUP BY quality ORDER BY {_quality_rank('quality')}
    """
        us_gov_query = holdings_cte + detail_cte + """
    , rated AS (SELECT * FROM detail_combined WHERE quality != 'Us Government')
    , totals AS (SELECT SUM(value_eur) AS grand_total FROM rated)
    SELECT ROUND(SUM(value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(value_eur)/NULLIF((SELECT grand_total FROM totals),0)*100)::numeric,2) AS pct,
           ROUND((SUM(value_eur * duration_years) / NULLIF(SUM(CASE WHEN duration_years IS NOT NULL THEN value_eur END), 0))::numeric,2) AS avg_duration_years
    FROM detail_combined WHERE quality = 'Us Government'
    """
        detail_query = holdings_cte + detail_cte + f"""
    , quality_totals AS (SELECT quality, SUM(value_eur) AS quality_total FROM detail_combined GROUP BY quality)
    SELECT dc.quality, dc.securities_id, dc.name, dc.ticker,
           ROUND(SUM(dc.value_eur)::numeric,2) AS value_eur,
           ROUND((SUM(dc.value_eur)/NULLIF(qt.quality_total,0)*100)::numeric,2) AS pct,
           ROUND(AVG(dc.duration_years)::numeric,2) AS duration_years
    FROM detail_combined dc JOIN quality_totals qt ON qt.quality = dc.quality
    GROUP BY dc.quality, dc.securities_id, dc.name, dc.ticker, qt.quality_total
    ORDER BY dc.quality = 'Us Government', {_quality_rank('dc.quality')}, value_eur DESC
    """
        with get_db() as conn:
            summary_df = pd.read_sql(summary_query, conn, params=pit_params)
            us_gov_df = pd.read_sql(us_gov_query, conn, params=pit_params)
            detail_df = pd.read_sql(detail_query, conn, params=pit_params)
        us_gov_row = _df_to_list(us_gov_df)
        us_gov = us_gov_row[0] if us_gov_row and us_gov_row[0].get("value_eur") is not None else None
        return {"summary": _df_to_list(summary_df), "detail": _df_to_list(detail_df), "us_government": us_gov}

    result = _run(None)
    if compare_date:
        result["compare"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


@router.get("/xray/stock-overlap")
def get_xray_stock_overlap(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Ungrouped rows — one per direct-stock holding, one per fund constituent (top-10
    only). Frontend groups by symbol to compute true cross-portfolio concentration.
    compare_date, when given, additionally computes the same rows as of that past
    date (point-in-time holdings/prices — see _pit_ctes) under "compare"/
    "compare_date". Fund top-holdings/weights themselves always reflect today's
    fund data — Oikos has no historical version of a fund's own constituents."""
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        pit_params = {"as_of": as_of} if as_of else None
        query = f"""
    WITH {fx_cte},
    {prices_cte},
    {h_src_cte},
    holdings_value AS (
        SELECT h.Securities_Id, s.Securities_Type::text AS sec_type, s.Securities_Name, s.Yahoo_Ticker,
               SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur
        FROM h_src h JOIN Securities s ON s.Securities_Id=h.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
        WHERE h.Quantity>0{acct_clause}
        GROUP BY h.Securities_Id, s.Securities_Type, s.Securities_Name, s.Yahoo_Ticker
    ),
    totals AS (SELECT SUM(value_eur) AS grand_total FROM holdings_value),
    direct_stock AS (
        SELECT Yahoo_Ticker AS symbol, Securities_Name AS name, 'Direct' AS source_type,
               NULL::text AS source_label, value_eur, Securities_Id AS securities_id
        FROM holdings_value
        WHERE sec_type NOT IN ('ETF','Mutual Fund') AND Yahoo_Ticker IS NOT NULL AND Yahoo_Ticker <> ''
    ),
    fund_constituents AS (
        -- A fund's top-10 constituent is "registered" if its symbol matches an existing
        -- Securities row (e.g. you also hold it directly, or previously imported it from
        -- here) — lets the frontend offer a one-click "Import from Yahoo" only where a
        -- security genuinely doesn't exist yet, instead of guessing from Yahoo_Ticker text.
        SELECT fth.Symbol AS symbol, fth.Holding_Name AS name, 'Fund' AS source_type,
               s.Securities_Name AS source_label, hv.value_eur * fth.Weight_Pct AS value_eur,
               sec2.Securities_Id AS securities_id
        FROM Fund_Top_Holdings fth
        JOIN holdings_value hv ON hv.Securities_Id = fth.Securities_Id
        JOIN Securities s ON s.Securities_Id = fth.Securities_Id
        LEFT JOIN LATERAL (
                SELECT s2.Securities_Id, s2.Securities_Name FROM Securities s2
                WHERE s2.Yahoo_Ticker = fth.Symbol
                ORDER BY s2.Is_Active DESC,
                         EXISTS (SELECT 1 FROM Holdings hh WHERE hh.Securities_Id = s2.Securities_Id AND hh.Quantity > 0) DESC,
                         s2.Securities_Id
                LIMIT 1
            ) sec2 ON TRUE
        WHERE hv.sec_type IN ('ETF','Mutual Fund')
    )
    SELECT symbol, name, source_type, source_label, ROUND(value_eur::numeric,2) AS value_eur, securities_id,
           (SELECT grand_total FROM totals) AS total_portfolio_eur
    FROM direct_stock
    UNION ALL
    SELECT symbol, name, source_type, source_label, ROUND(value_eur::numeric,2) AS value_eur, securities_id,
           (SELECT grand_total FROM totals) AS total_portfolio_eur
    FROM fund_constituents
    ORDER BY value_eur DESC
    """
        with get_db() as conn:
            df = pd.read_sql(query, conn, params=pit_params)
        return _df_to_list(df)

    result = {"rows": _run(None)}
    if compare_date:
        result["compare_rows"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


@router.get("/xray/expense-ratio")
def get_xray_expense_ratio(account_ids: Optional[str] = Query(None), compare_date: Optional[str] = Query(None)):
    """Weighted-average expense ratio across held funds, plus coverage_pct (fund
    €-value with a known expense ratio ÷ total fund €-value) so the UI can show
    e.g. '0.12% (covers 94% of fund holdings by value)' rather than implying completeness.
    Also returns a per-fund breakdown (value, % of fund holdings, own expense ratio).
    compare_date, when given, additionally computes the same breakdown as of that
    past date (point-in-time holdings/prices — see _pit_ctes) under "compare"/
    "compare_date". Each fund's own expense ratio always reflects today's data —
    Oikos has no historical version of a fund's own expense ratio."""
    acct_clause = _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id")

    def _run(as_of: Optional[str]):
        fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of)
        pit_params = {"as_of": as_of} if as_of else None
        holdings_cte = f"""
    WITH {fx_cte},
    {prices_cte},
    {h_src_cte},
    holdings_value AS (
        SELECT h.Securities_Id, s.Securities_Type::text AS sec_type,
               SUM(h.Quantity * COALESCE(p.Close,0) * COALESCE(fx.FX_Rate,1)) AS value_eur
        FROM h_src h JOIN Securities s ON h.Securities_Id=s.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id=h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
        WHERE h.Quantity > 0{acct_clause} AND s.Securities_Type IN ('ETF','Mutual Fund')
        GROUP BY h.Securities_Id, s.Securities_Type
    )
    """
        # COALESCE(Expense_Ratio_Override, Expense_Ratio_Pct): a manually-set override
        # (Security Detail -> Composition & Holdings, for funds Yahoo doesn't report an
        # expense ratio for) takes precedence over the Yahoo-sourced value everywhere
        # this metric is used, same as Category/Asset_Class_Override already do for
        # Style Box/Asset Allocation.
        summary_query = holdings_cte + """
    SELECT
        ROUND((SUM(CASE WHEN COALESCE(fc.Expense_Ratio_Override, fc.Expense_Ratio_Pct) IS NOT NULL THEN hv.value_eur * COALESCE(fc.Expense_Ratio_Override, fc.Expense_Ratio_Pct) ELSE 0 END)
               / NULLIF(SUM(CASE WHEN COALESCE(fc.Expense_Ratio_Override, fc.Expense_Ratio_Pct) IS NOT NULL THEN hv.value_eur ELSE 0 END),0) * 100)::numeric,4) AS weighted_expense_ratio_pct,
        ROUND((SUM(CASE WHEN COALESCE(fc.Expense_Ratio_Override, fc.Expense_Ratio_Pct) IS NOT NULL THEN hv.value_eur ELSE 0 END)
               / NULLIF(SUM(hv.value_eur),0) * 100)::numeric,2) AS coverage_pct,
        ROUND(SUM(hv.value_eur)::numeric,2) AS total_fund_value_eur
    FROM holdings_value hv
    LEFT JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
    """
        funds_query = holdings_cte + """
    , totals AS (SELECT SUM(value_eur) AS grand_total FROM holdings_value)
    SELECT s.Securities_Id AS securities_id, s.Securities_Name AS name, s.Ticker AS ticker,
           ROUND(hv.value_eur::numeric,2) AS value_eur,
           ROUND((hv.value_eur / NULLIF((SELECT grand_total FROM totals),0) * 100)::numeric,2) AS pct,
           ROUND((COALESCE(fc.Expense_Ratio_Override, fc.Expense_Ratio_Pct) * 100)::numeric,4) AS expense_ratio_pct,
           fc.Expense_Ratio_Override IS NOT NULL AS expense_ratio_is_override
    FROM holdings_value hv
    JOIN Securities s ON s.Securities_Id = hv.Securities_Id
    LEFT JOIN Fund_Composition fc ON fc.Securities_Id = hv.Securities_Id
    ORDER BY hv.value_eur DESC
    """
        with get_db() as conn:
            summary_df = pd.read_sql(summary_query, conn, params=pit_params)
            funds_df = pd.read_sql(funds_query, conn, params=pit_params)
        summary = _df_to_list(summary_df)
        return {"summary": summary[0] if summary else None, "funds": _df_to_list(funds_df)}

    result = _run(None)
    if compare_date:
        result["compare"] = _run(compare_date)
        result["compare_date"] = compare_date
    return result


# ── Spending by Payee ─────────────────────────────────────────────────────────
@router.get("/spending-by-payee")
def get_spending_by_payee(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    top_n: int = Query(20),
):
    query = """
    WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
    SELECT COALESCE(py.Payees_Name,'(Unknown)') AS payee,
           COUNT(DISTINCT t.Transactions_Id) AS tx_count,
           ABS(SUM(s.Amount * CASE WHEN cur.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END)) AS amount_eur,
           MIN(t.Date)::text AS first_seen, MAX(t.Date)::text AS last_seen
    FROM Splits s
    JOIN Transactions t ON t.Transactions_Id=s.Transactions_Id
    JOIN Categories c ON c.Categories_Id=s.Categories_Id
    JOIN Accounts a ON a.Accounts_Id=t.Accounts_Id
    JOIN Currencies cur ON cur.Currencies_Id=a.Currencies_Id
    LEFT JOIN fx ON fx.Currencies_Id_1=a.Currencies_Id
    LEFT JOIN Payees py ON py.Payees_Id=t.Payees_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND c.Categories_Type='Expense'
      AND t.accounts_id_target IS NULL
      AND t.Date BETWEEN %(start_date)s AND %(end_date)s
      AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
    GROUP BY COALESCE(py.Payees_Name,'(Unknown)')
    ORDER BY amount_eur DESC
    LIMIT %(top_n)s
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"start_date": start_date, "end_date": end_date, "top_n": top_n})
    return _df_to_list(df)


# ── Spending Trends ───────────────────────────────────────────────────────────
@router.get("/spending-trends")
def get_spending_trends(months: int = Query(12)):
    query = """
    WITH RECURSIVE cat_root AS (
        SELECT Categories_Id, Categories_Name::text AS top_category, Categories_Type::text AS cat_type
        FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, cr.top_category, cr.cat_type
        FROM Categories c JOIN cat_root cr ON c.Categories_Id_Parent=cr.Categories_Id
    ),
    fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
    SELECT DATE_TRUNC('month', t.Date)::date::text AS month,
           cr.top_category AS category,
           (-SUM(s.Amount * CASE WHEN cur.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END)) AS amount_eur
    FROM Splits s
    JOIN Transactions t ON t.Transactions_Id=s.Transactions_Id
    JOIN cat_root cr ON cr.Categories_Id=s.Categories_Id
    JOIN Accounts a ON a.Accounts_Id=t.Accounts_Id
    JOIN Currencies cur ON cur.Currencies_Id=a.Currencies_Id
    LEFT JOIN fx ON fx.Currencies_Id_1=a.Currencies_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND cr.cat_type='Expense'
      AND t.accounts_id_target IS NULL
      AND a.Accounts_Type IN ('Cash','Checking','Savings','Credit Card','Loan','Other')
      AND t.Date >= (CURRENT_DATE - (%(months)s || ' months')::interval)
      AND t.Date < DATE_TRUNC('month', CURRENT_DATE)
    GROUP BY DATE_TRUNC('month', t.Date), cr.top_category
    ORDER BY month, category
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"months": months})
    return _df_to_list(df)


# ── Savings Rate Detail (dual-axis chart) ─────────────────────────────────────
@router.get("/savings-rate-detail")
def get_savings_rate_detail(months: int = Query(24)):
    query = """
    WITH fx AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
    ),
    splits_cat AS (
        SELECT
            DATE_TRUNC('month', t.Date)::date AS month,
            c.Categories_Type,
            s.Amount *
                CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1
                     ELSE COALESCE(fx.FX_Rate, 1) END AS amount_eur
        FROM Splits s
        JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
        JOIN Categories c   ON c.Categories_Id   = s.Categories_Id
        JOIN Accounts a     ON a.Accounts_Id      = t.Accounts_Id
        JOIN Currencies cur ON cur.Currencies_Id  = a.Currencies_Id
        LEFT JOIN fx        ON fx.Currencies_Id_1 = a.Currencies_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
          AND c.Categories_Type NOT IN ('Transfer','Trading','Investment')
          AND t.Date < DATE_TRUNC('month', CURRENT_DATE)
          AND t.Date >= DATE_TRUNC('month', CURRENT_DATE) - (%(months)s || ' months')::INTERVAL
    )
    SELECT
        month,
        ROUND(SUM(CASE WHEN Categories_Type IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END)::numeric, 2) AS income_eur,
        ROUND(ABS(SUM(CASE WHEN Categories_Type NOT IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END))::numeric, 2) AS expenses_eur,
        ROUND((SUM(CASE WHEN Categories_Type IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END)
             - ABS(SUM(CASE WHEN Categories_Type NOT IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END)))::numeric, 2) AS savings_eur,
        CASE WHEN SUM(CASE WHEN Categories_Type IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END) > 0
             THEN ROUND(((SUM(CASE WHEN Categories_Type IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END)
                        - ABS(SUM(CASE WHEN Categories_Type NOT IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END)))
                       / SUM(CASE WHEN Categories_Type IN ('Income','Dividend','Interest') THEN amount_eur ELSE 0 END) * 100)::numeric, 1)
             ELSE 0 END AS savings_rate_pct
    FROM splits_cat
    GROUP BY month
    ORDER BY month ASC
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"months": months})
    return _df_to_list(df)


# ── Monthly portfolio values helper ───────────────────────────────────────────
def _get_monthly_portfolio_values(start_date: str, end_date: str, conn, account_ids: Optional[list] = None) -> pd.DataFrame:
    acct_clause = _acct_clause(account_ids, "Accounts_Id") if account_ids else ""
    query = f"""
    WITH RECURSIVE months AS (
        SELECT (date_trunc('month', %(start_date)s::date) + INTERVAL '1 month' - INTERVAL '1 day')::date AS d
        UNION ALL
        SELECT (date_trunc('month', d + INTERVAL '1 month') + INTERVAL '1 month' - INTERVAL '1 day')::date
        FROM months WHERE d < date_trunc('month', %(end_date)s::date)
    ),
    dates AS (SELECT d FROM months WHERE d <= %(end_date)s::date UNION SELECT %(end_date)s::date),
    {SPLITS_CTE},
    inv_universe AS (SELECT DISTINCT Securities_Id, Accounts_Id FROM Investments WHERE Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut'){acct_clause}),
    qty_at AS (
        SELECT dt.d AS date_pt, iu.Securities_Id, iu.Accounts_Id,
            GREATEST(COALESCE((
                SELECT SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END)
                FROM Investments WHERE Securities_Id=iu.Securities_Id AND Accounts_Id=iu.Accounts_Id AND Date<=dt.d
            ),0),0) AS qty_at_date
        FROM dates dt CROSS JOIN inv_universe iu
    )
    SELECT qa.date_pt::text AS date,
        SUM(qa.qty_at_date
            * COALESCE({price_on('qa.Securities_Id', 'qa.date_pt')},0)
            * COALESCE((SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=s.Currencies_Id AND Date<=qa.date_pt ORDER BY Date DESC LIMIT 1),1)
        ) AS portfolio_value_eur
    FROM qty_at qa
    JOIN Securities s ON qa.Securities_Id=s.Securities_Id
    WHERE qa.qty_at_date > 0
    GROUP BY qa.date_pt ORDER BY qa.date_pt
    """
    return pd.read_sql(query, conn, params={"start_date": start_date, "end_date": end_date})


# ── TWR / MWR ─────────────────────────────────────────────────────────────────
def _xirr(cashflows: list, dates: list) -> float:
    """Solve for annualised IRR given irregular cash flows using Brent's method."""
    from datetime import date as _date
    if len(cashflows) < 2:
        return 0.0
    d0 = dates[0]
    years = [(d - d0).days / 365.25 for d in dates]

    def npv(r):
        if r <= -1:
            return float('inf')
        return sum(cf / (1 + r) ** t for cf, t in zip(cashflows, years))

    # Try a wide bracket first, fall back to sign-search
    try:
        import scipy.optimize as _opt
        return float(_opt.brentq(npv, -0.999, 50.0, maxiter=500, xtol=1e-6))
    except Exception:
        pass
    # Newton fallback
    r = 0.1
    for _ in range(200):
        f = npv(r)
        df = sum(-t * cf / (1 + r) ** (t + 1) for cf, t in zip(cashflows, years))
        if df == 0:
            break
        r -= f / df
        if abs(f) < 1e-8:
            break
    return round(r, 6) if -1 < r < 50 else 0.0


def _mwr_flow(action: str, account_type: str, amount: float):
    """Signed external cash flow (investor's view: money put in is negative, money taken out or
    received is positive) an Investments row represents for the MWR/XIRR calculation — None when
    the row isn't a flow at all (a zero-amount flow is 0.0, which is different).

    The "portfolio" the MWR measures is the securities held plus Pension balances (that is what
    get_investable_portfolio_value, the terminal value, counts), so a row only counts when it
    moves money across that boundary:
      Pension accounts hold a balance and no securities: CashIn (contribution) is money put in,
        CashOut (withdrawal) money taken out; IntInc accrues inside the balance, so it is return,
        not a flow (counting it too double-counted interest the terminal value already holds).
      Everywhere else the securities are the portfolio and the account's cash balance is not:
        Buy/MiscExp/ShrIn put money in; Sell/Dividend/IntInc/RtrnCap/ShrOut pay it out. CashIn/
        CashOut only move cash that is outside the portfolio anyway, and Reinvest turns income
        into more of the same holding without anything leaving — neither is a flow (Reinvest was
        counted as a payout while the reinvested shares sat in the terminal value too, and a
        brokerage deposit was counted as a payout while Pension deposits had the wrong sign)."""
    amt = abs(amount)
    if account_type == "Pension":
        return -amt if action == "CashIn" else (amt if action == "CashOut" else None)
    if action in ("Buy", "MiscExp", "ShrIn"):
        return -amt
    if action in ("Sell", "Dividend", "IntInc", "RtrnCap", "ShrOut"):
        return amt
    return None


def _investable_value_as_of(as_of, acct_ids) -> float:
    """Portfolio value in EUR as of a date, for the MWR calculation: securities held (replayed
    from Investments and priced at the last close/FX on or before the date — the X-Ray
    compare-date technique, _pit_ctes) plus Pension balances (replayed with the same rule
    crud.update_pension_balances uses, restricted to rows dated on/before the date). Oikos
    stores no history of portfolio value, so a past value can only be rebuilt like this. Pass
    today to get the terminal value — it matches database.queries.get_investable_portfolio_value
    to the cent. Other Investment accounts are deliberately not counted as balances: their
    balance is only the mirror image of their own Buy/Sell rows (a savings-fund account shows
    a negative balance equal to what it holds), so adding it would cancel the holdings; they are
    treated like brokerage accounts, securities only, as _mwr_flow does."""
    fx_cte, prices_cte, h_src_cte = _pit_ctes(as_of.isoformat())
    ids = list(acct_ids) if acct_ids else []
    hold_clause = _acct_clause(ids, "h.Accounts_Id")
    acct_clause = _acct_clause(ids, "a.Accounts_Id")
    with get_db() as conn:
        row = pd.read_sql(f"""
            WITH {fx_cte}, {prices_cte}, {h_src_cte},
            hold AS (
                SELECT COALESCE(SUM(h.Quantity * p.Close *
                           CASE WHEN c.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END), 0) AS v
                FROM h_src h
                JOIN Securities s ON s.Securities_Id = h.Securities_Id
                JOIN Currencies c ON c.Currencies_Id = s.Currencies_Id
                JOIN prices p ON p.Securities_Id = h.Securities_Id
                LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
                WHERE h.Quantity <> 0{hold_clause}
            ),
            bal AS (
                SELECT COALESCE(SUM(
                    COALESCE((SELECT SUM(CASE WHEN t.Action IN ('CashIn','IntInc') THEN t.Total_Amount_AccCur
                                              WHEN t.Action = 'CashOut' THEN -t.Total_Amount_AccCur ELSE 0 END)
                              FROM Investments t WHERE t.Accounts_Id = a.Accounts_Id AND t.Date <= %(as_of)s), 0)
                    * CASE WHEN c.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE(fx.FX_Rate, 1) END
                ), 0) AS v
                FROM Accounts a
                JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
                LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id
                WHERE a.Is_Active = TRUE AND a.Accounts_Type = 'Pension'{acct_clause}
            )
            SELECT hold.v + bal.v AS total FROM hold, bal
        """, conn, params={"as_of": as_of.isoformat()})
    return float(row.iloc[0]["total"] or 0)


@router.get("/twr")
def get_twr(
    lookback_days: int = Query(756),
    account_ids: Optional[str] = Query(None),
):
    import numpy as np
    from datetime import date as _date, timedelta
    from database.queries import get_price_returns, get_portfolio_weights

    acct_ids = tuple(_parse_account_ids(account_ids)) if _parse_account_ids(account_ids) else None
    cf_acct_clause = _acct_clause(list(acct_ids) if acct_ids else [], "i.Accounts_Id")

    empty = {
        "twr_window_pct": 0, "twr_ann_pct": 0, "mwr_pct": None,
        "mwr_window_ann_pct": None, "mwr_window_cum_pct": None, "mwr_window_start_value": None,
        "mwr_window_from": None, "mwr_window_days": None,
        "terminal_value": None, "terminal_date": None,
        "trading_days": 0, "date_from": None, "date_to": None,
        "chart": [], "cashflows": [], "insufficient": True,
    }

    # ── Daily TWR via price returns (same engine as Risk Metrics) ──────────────
    df_prices = get_price_returns(lookback_days, acct_ids)
    if df_prices is None or df_prices.empty:
        return empty

    daily_returns = df_prices.ffill(limit=5).pct_change(fill_method=None).dropna(how='all')
    if daily_returns.empty or len(daily_returns) < 5:
        return empty

    df_weights = get_portfolio_weights(acct_ids)
    if not df_weights.empty:
        wmap  = dict(zip(df_weights["ticker"], df_weights["weight"]))
        avail = [c for c in daily_returns.columns if c in wmap]
        if avail:
            w = pd.Series([wmap[t] for t in avail], index=avail)
            w = w / w.sum()
            port_returns = daily_returns[avail].fillna(0).dot(w)
        else:
            port_returns = daily_returns.mean(axis=1)
    else:
        port_returns = daily_returns.mean(axis=1)

    cum = (1 + port_returns).cumprod()
    twr_total = float(cum.iloc[-1]) - 1.0
    n_days = len(port_returns)
    twr_ann = float((1 + twr_total) ** (252 / n_days) - 1) if n_days >= 2 else twr_total

    chart = [
        {"date": str(d)[:10], "twr_cumulative_pct": round((v - 1) * 100, 4)}
        for d, v in cum.items()
    ]

    # ── MWR / XIRR (all-time, regardless of lookback) ─────────────────────────
    # Use Buy/Sell/Dividend/IntInc as the investor cash-flow series.
    # Buy/ShrIn   → investor cash out  → negative CF
    # Sell/ShrOut → investor cash in   → positive CF
    # Dividend/IntInc/RtrnCap   → positive CF
    # Terminal value (current portfolio) → positive CF
    # ShrIn/ShrOut must be included: this query can be scoped to a subset of
    # accounts via cf_acct_clause, and a same-security transfer crossing that
    # scope boundary is a real contribution/withdrawal for the scoped account,
    # not investment performance (same bug as the period-P&L cash_flows CTE).
    with get_db() as conn:
        cf_df = pd.read_sql(f"""
            SELECT i.Date::date AS cf_date,
                   i.Action,
                   acc.Accounts_Name AS account_name,
                   acc.Accounts_Type AS account_type,
                   COALESCE(s.Securities_Name, '') AS security_name,
                   CASE
                     WHEN i.Action IN ('Buy','MiscExp','ShrIn') THEN
                       COALESCE(NULLIF(i.Total_Amount_AccCur,0),
                                i.Quantity * i.Price_Per_Share + COALESCE(i.Commission,0))
                          * COALESCE(
                              (SELECT FX_Rate FROM Historical_FX
                               WHERE Currencies_Id_1=acc.Currencies_Id AND Date<=i.Date
                               ORDER BY Date DESC LIMIT 1), 1)
                     WHEN i.Action IN ('Sell','Dividend','IntInc','Reinvest','RtrnCap','CashIn','CashOut','ShrOut') THEN
                       COALESCE(NULLIF(i.Total_Amount_AccCur,0),
                                i.Quantity * i.Price_Per_Share - COALESCE(i.Commission,0))
                          * COALESCE(
                              (SELECT FX_Rate FROM Historical_FX
                               WHERE Currencies_Id_1=acc.Currencies_Id AND Date<=i.Date
                               ORDER BY Date DESC LIMIT 1), 1)
                     ELSE 0
                   END AS amount_eur
            FROM Investments i
            JOIN Accounts acc ON acc.Accounts_Id=i.Accounts_Id
            LEFT JOIN Securities s ON s.Securities_Id=i.Securities_Id
            WHERE i.Action IN ('Buy','Sell','Dividend','IntInc','Reinvest','RtrnCap','MiscExp','CashIn','CashOut','ShrIn','ShrOut')
              AND i.Date <= CURRENT_DATE
            {cf_acct_clause}
            ORDER BY i.Date
        """, conn)

    today = _date.today()
    port_val = _investable_value_as_of(today, acct_ids)

    # Every row that is a real external flow, signed (see _mwr_flow); the same list feeds both
    # MWR figures and the Cash Flow Detail table.
    flows: list = []
    for _, row in cf_df.iterrows():
        d = row["cf_date"]
        d = d.date() if hasattr(d, "date") else d
        cf = _mwr_flow(str(row["action"]), str(row["account_type"]), _fnum(row["amount_eur"]))
        if cf is not None:
            flows.append((d, cf, row))

    def _xirr_pct(cfs: list, dts: list):
        if len(cfs) >= 2 and any(c < 0 for c in cfs) and any(c > 0 for c in cfs):
            return _xirr(cfs, dts)
        return None

    # ── MWR / XIRR, all-time ──────────────────────────────────────────────────
    mwr_pct = None
    r_all = _xirr_pct([cf for _, cf, _ in flows] + [port_val], [d for d, _, _ in flows] + [today])
    if r_all is not None:
        mwr_pct = round(r_all * 100, 2)

    # ── MWR / XIRR over the selected lookback window ──────────────────────────
    # The portfolio value just before the window's first return day is the opening
    # "investment"; deposits/withdrawals/income inside the window follow; today's value is
    # the terminal flow. XIRR is already a yearly rate, so that is the annualised figure; the
    # cumulative figure restates it as the total return over the window's actual length.
    mwr_window_ann_pct = mwr_window_cum_pct = mwr_window_start_value = mwr_window_from = None
    mwr_window_days = None
    try:
        w_start = port_returns.index[0]
        w_start = (w_start.date() if hasattr(w_start, "date") else w_start) - timedelta(days=1)
        v0 = _investable_value_as_of(w_start, acct_ids)
        if v0 > 0 and port_val > 0 and (today - w_start).days >= 7:
            inside = [(d, cf) for d, cf, _ in flows if d > w_start]
            r = _xirr_pct([-v0] + [cf for _, cf in inside] + [port_val],
                          [w_start] + [d for d, _ in inside] + [today])
            if r is not None:
                mwr_window_days = (today - w_start).days
                mwr_window_ann_pct = round(r * 100, 2)
                mwr_window_cum_pct = round(((1 + r) ** (mwr_window_days / 365.25) - 1) * 100, 2)
                mwr_window_start_value = round(v0, 2)
                mwr_window_from = w_start.isoformat()
    except Exception:
        pass

    cashflows = [{
        "date": d.isoformat(),
        "action": str(row["action"]),
        "account": str(row["account_name"]),
        "security": str(row["security_name"]),
        "amount_eur": _fnum(row["amount_eur"]),
        "cf_eur": round(cf, 2),
    } for d, cf, row in flows]

    return {
        "twr_window_pct": round(twr_total * 100, 2),
        "twr_ann_pct": round(twr_ann * 100, 2),
        "mwr_pct": mwr_pct,
        "mwr_window_ann_pct": mwr_window_ann_pct,
        "mwr_window_cum_pct": mwr_window_cum_pct,
        "mwr_window_start_value": mwr_window_start_value,
        "mwr_window_from": mwr_window_from,
        "mwr_window_days": mwr_window_days,
        "terminal_value": round(port_val, 2),
        "terminal_date": today.isoformat(),
        "trading_days": n_days,
        "date_from": str(port_returns.index[0])[:10],
        "date_to": str(port_returns.index[-1])[:10],
        "chart": chart,
        "cashflows": cashflows,
        "insufficient": n_days < 10,
    }


# ── Risk Metrics ──────────────────────────────────────────────────────────────
@router.get("/risk-metrics")
def get_risk_metrics(
    lookback_days: int = Query(756),
    benchmark_sec_id: Optional[int] = Query(None),
    account_ids: Optional[str] = Query(None),
):
    import numpy as np
    from database.queries import (
        get_price_returns, get_portfolio_weights,
        get_investable_portfolio_value, get_benchmark_returns,
    )
    acct_ids = tuple(_parse_account_ids(account_ids)) if _parse_account_ids(account_ids) else None

    df_prices = get_price_returns(lookback_days, acct_ids)
    empty = {"ann_vol_pct": None, "sharpe": None, "sortino": None, "max_drawdown_pct": None,
             "var_95_pct": None, "cvar_95_pct": None, "var_95_eur": None, "cvar_95_eur": None,
             "beta": None, "alpha": None, "trading_days": 0, "date_from": None, "date_to": None,
             "portfolio_value": 0, "rolling_sharpe": [], "insufficient": True}

    if df_prices is None or df_prices.empty or df_prices.shape[1] < 1:
        return empty

    daily_returns = df_prices.ffill(limit=5).pct_change(fill_method=None).dropna(how='all')
    if daily_returns.empty or len(daily_returns) < 10:
        return empty

    df_weights = get_portfolio_weights(acct_ids)
    if not df_weights.empty:
        wmap  = dict(zip(df_weights["ticker"], df_weights["weight"]))
        avail = [c for c in daily_returns.columns if c in wmap]
        if avail:
            w = pd.Series([wmap[t] for t in avail], index=avail)
            w = w / w.sum()
            port_returns = daily_returns[avail].fillna(0).dot(w)
        else:
            port_returns = daily_returns.mean(axis=1)
    else:
        port_returns = daily_returns.mean(axis=1)

    portfolio_value = float(get_investable_portfolio_value(acct_ids))

    rf_rate    = 0.03
    ann_vol    = float(port_returns.std() * np.sqrt(252))
    ann_return = float((1 + port_returns.mean()) ** 252 - 1)
    excess     = ann_return - rf_rate
    sharpe     = excess / ann_vol if ann_vol > 0 else 0.0

    down_ret = port_returns[port_returns < 0]
    down_dev = float(down_ret.std() * np.sqrt(252)) if len(down_ret) > 0 else 0.0
    sortino  = excess / down_dev if down_dev > 0 else 0.0

    cum_ret  = (1 + port_returns).cumprod()
    roll_max = cum_ret.cummax()
    drawdown = (cum_ret - roll_max) / roll_max
    max_dd   = float(drawdown.min())

    var_95      = float(np.percentile(port_returns, 5))
    tail        = port_returns[port_returns <= var_95]
    cvar_95     = float(tail.mean()) if len(tail) > 0 else var_95
    var_95_eur  = round(abs(var_95)  * portfolio_value, 0)
    cvar_95_eur = round(abs(cvar_95) * portfolio_value, 0)

    beta  = None
    alpha = None
    if benchmark_sec_id is not None:
        bench_prices = get_benchmark_returns(benchmark_sec_id, lookback_days)
        if not bench_prices.empty:
            all_dates     = port_returns.index.union(bench_prices.index).sort_values()
            bench_aligned = bench_prices.reindex(all_dates).ffill().reindex(port_returns.index)
            bench_ret     = bench_aligned.pct_change(fill_method=None).dropna()
            common_idx    = port_returns.index.intersection(bench_ret.index)
            if len(common_idx) >= 30:
                p = port_returns.loc[common_idx].values
                b = bench_ret.loc[common_idx].values
                bench_var = float(np.var(b))
                if bench_var > 0:
                    beta  = round(float(np.cov(p, b)[0, 1] / bench_var), 3)
                    bench_ann_ret = float((1 + bench_ret.mean()) ** 252 - 1)
                    alpha = round(float(ann_return - (rf_rate + beta * (bench_ann_ret - rf_rate))) * 100, 2)

    n_days    = len(port_returns)
    date_from = port_returns.index.min().strftime("%Y-%m-%d")
    date_to   = port_returns.index.max().strftime("%Y-%m-%d")
    # "All" (36500 days) asks for whatever history there is: it is thin only when there are under 30 days of it
    insufficient = n_days < (30 if lookback_days >= 36500 else lookback_days * 0.5)

    rolling_sharpe = port_returns.rolling(30).apply(
        lambda x: (x.mean() * 252 - rf_rate) / (x.std() * np.sqrt(252)) if x.std() > 0 else 0,
        raw=True,
    )
    rs_df = pd.DataFrame({"date": port_returns.index.strftime("%Y-%m-%d"), "sharpe": rolling_sharpe.round(4)}).dropna()

    return {
        "ann_vol_pct":       round(ann_vol * 100, 2),
        "sharpe":            round(sharpe, 3),
        "sortino":           round(sortino, 3),
        "max_drawdown_pct":  round(max_dd * 100, 2),
        "var_95_pct":        round(var_95 * 100, 2),
        "cvar_95_pct":       round(cvar_95 * 100, 2),
        "var_95_eur":        var_95_eur,
        "cvar_95_eur":       cvar_95_eur,
        "beta":              beta,
        "alpha":             alpha,
        "trading_days":      n_days,
        "date_from":         date_from,
        "date_to":           date_to,
        "portfolio_value":   round(portfolio_value, 0),
        "rolling_sharpe":    rs_df.to_dict(orient="records"),
        "insufficient":      insufficient,
    }


# ── Benchmark candidates (for Risk Metrics benchmark selector) ────────────────
@router.get("/benchmark-candidates")
def get_benchmark_candidates_endpoint(
    min_days: int = Query(30),
    types: Optional[str] = Query(None),
    exclude_id: Optional[int] = Query(None),
):
    from database.queries import get_benchmark_candidates
    type_list = tuple(t.strip() for t in types.split(",") if t.strip()) if types else ('Market Index',)
    df = get_benchmark_candidates(min_days=min_days, types=type_list, exclude_id=exclude_id)
    return _df_to_list(df)


# ── Tax-Loss Harvesting ───────────────────────────────────────────────────────
@router.get("/tax-loss-harvesting")
def get_tax_loss_harvesting(account_ids: Optional[str] = Query(None)):
    """Positions held at an unrealized loss (account_ids: only in those accounts), each with its effective tax category and whether a loss there is worth anything for tax (`tax_value`:
    "taxable" when gains in the category are taxed, "none" when they are exempt — a loss that nothing can be offset against)."""
    query = """
    WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC),
    latest_price AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices ORDER BY Securities_Id, Date DESC)
    SELECT s.Securities_Id AS securities_id, s.Securities_Name, s.Securities_Type::text, s.Ticker,
           SUM(h.Quantity) AS quantity,
           lp.Close AS current_price,
           AVG(h.Fifo_Avg_Price) AS cost_basis,
           ROUND((SUM(h.Quantity * lp.Close) * COALESCE(fx.FX_Rate,1))::numeric,2) AS current_value_eur,
           ROUND((SUM(h.Quantity * h.Fifo_Avg_Price) * COALESCE(fx.FX_Rate,1))::numeric,2) AS cost_basis_eur,
           ROUND(((SUM(h.Quantity * lp.Close) - SUM(h.Quantity * h.Fifo_Avg_Price)) * COALESCE(fx.FX_Rate,1))::numeric,2) AS unrealized_loss_eur,
           ROUND(((SUM(h.Quantity * lp.Close) - SUM(h.Quantity * h.Fifo_Avg_Price)) / NULLIF(SUM(h.Quantity * h.Fifo_Avg_Price),0) * 100)::numeric,2) AS loss_pct
    FROM Holdings h
    JOIN Securities s ON s.Securities_Id=h.Securities_Id
    LEFT JOIN latest_price lp ON lp.Securities_Id=h.Securities_Id
    LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
    WHERE h.Quantity > 0 /*ACCT_H*/
    GROUP BY s.Securities_Id, s.Securities_Name, s.Securities_Type, s.Ticker, lp.Close, fx.FX_Rate
    HAVING (SUM(h.Quantity * lp.Close) - SUM(h.Quantity * h.Fifo_Avg_Price)) * COALESCE(fx.FX_Rate,1) < 0
    ORDER BY unrealized_loss_eur ASC
    """
    query = query.replace("/*ACCT_H*/", _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id"))
    with get_db() as conn:
        df = pd.read_sql(query, conn)
        meta = pd.read_sql("""
            SELECT s.Securities_Id AS securities_id,
                   COALESCE(ito.Tax_Category_Override, s.Tax_Category) AS tax_category,
                   tcr.Gains_Taxable AS gains_taxable, tcr.Gains_Rate AS gains_rate,
                   CASE WHEN ito.Tax_Category_Override IS NOT NULL THEN FALSE ELSE COALESCE(s.Is_Tax_Exempt, FALSE) END AS is_tax_exempt
            FROM Securities s
            LEFT JOIN Instrument_Type_Tax_Override ito ON ito.Instrument_Type = s.Securities_Type::text
            LEFT JOIN Tax_Category_Rules tcr ON tcr.Tax_Category = COALESCE(ito.Tax_Category_Override, s.Tax_Category)
        """, conn)
    if df.empty:
        return []
    df = df.merge(meta, on="securities_id", how="left")
    df["tax_category"] = df["tax_category"].fillna("Unclassified")
    taxable = (df["gains_taxable"] == True) & (df["is_tax_exempt"] != True)          # same rule as the Capital Gains tab: no rule or exempt = not taxed
    df["tax_value"] = taxable.map({True: "taxable", False: "none"})
    return _df_to_list(df)


@router.get("/tax-loss-harvesting/summary")
def get_tax_loss_harvesting_summary(year: int = Query(None), method: str = Query("FIFO"), rewards_income: Optional[bool] = Query(None), exemption: float = Query(0.0),
                                    losses_from: int = Query(0), crypto_rate: Optional[float] = Query(None), exclude_account_ids: Optional[str] = Query(None),
                                    account_ids: Optional[str] = Query(None)):
    """Tax-loss harvesting by tax category for a tax year. A loss only helps against gains of its own taxable category, so for each one: the loss on offer,
    the gains realised so far in `year` (Crypto: what is left taxable after the losses already carried forward — the Crypto tab's figure, worked out with the Crypto
    tab's own settings: `rewards_income`, `exemption`, `losses_from`, `crypto_rate` and the accounts left out), and the most
    tax the loss could save, loss (up to the gain) × rate. Positions in exempt categories are totalled separately: selling them offsets nothing."""
    from datetime import date as _date
    year = year or _date.today().year
    method = method.upper() if method.upper() in ("WAC", "FIFO", "LIFO") else "FIFO"
    rows = pd.DataFrame(get_tax_loss_harvesting(account_ids=account_ids))
    out = {"year": year, "method": method, "categories": [], "exempt": {"loss_eur": 0.0, "positions": 0, "categories": []},
           "totals": {"taxable_loss_eur": 0.0, "saving_eur": 0.0, "exempt_loss_eur": 0.0}}
    if rows.empty:
        return out
    rows["unrealized_loss_eur"] = rows["unrealized_loss_eur"].astype(float)
    with get_db() as conn:
        df_all = _get_all_inv_txns_for_gains(conn)
        rules = pd.read_sql("SELECT Tax_Category, Display_Name, Gains_Rate FROM Tax_Category_Rules", conn).set_index("tax_category")
    _ids = _parse_account_ids(account_ids)
    if _ids and not df_all.empty:
        df_all = df_all[df_all["accounts_id"].isin(_ids)]
    gains = _compute_wac_gains(df_all, year) if method == "WAC" else _compute_lot_gains(df_all, year, method=method)
    realised = {}
    if not gains.empty:
        eff = gains[(gains["gains_taxable"] == True) & (gains["is_tax_exempt"] != True)]
        realised = eff.groupby(eff["tax_category"].fillna("Other"))["gain_loss_eur"].sum().to_dict()

    for cat, g in rows[rows["tax_value"] == "taxable"].groupby("tax_category"):
        loss = round(float(-g["unrealized_loss_eur"].sum()), 2)
        rate = float(g["gains_rate"].dropna().iloc[0]) if g["gains_rate"].notna().any() else 0.0
        item = {"category": cat, "display_name": (rules["display_name"].get(cat) if cat in rules.index else None) or cat, "rate": rate, "loss_eur": loss,
                "positions": int(len(g)), "gains_eur": round(float(realised.get(cat, 0.0)), 2), "carry_forward_eur": None, "note": ""}
        if cat == "Crypto":
            c = get_crypto_tax(year=year, method="LIFO" if method == "LIFO" else "FIFO", exemption=exemption, rate=crypto_rate, account_ids=account_ids, losses_from=losses_from,
                               rewards_income=rewards_income, exclude_account_ids=exclude_account_ids)
            item["rate"] = rate = c["rate"]
            item["gains_eur"] = c["summary"]["result_eur"]
            item["capacity_eur"] = c["summary"]["taxable_eur"]
            item["carry_forward_eur"] = c["summary"]["losses_available_eur"]
            item["note"] = ("Crypto losses offset crypto gains only, for the next five years. The Crypto tab's gain after the losses already carried forward is what is left to offset."
                            if c["summary"]["taxable_eur"] <= 0 else "Crypto losses offset crypto gains only; this is the gain left after the losses already carried forward.")
        else:
            item["capacity_eur"] = round(max(item["gains_eur"], 0.0), 2)
            item["note"] = "Offsets realised gains of this category in the same year; an excess may carry forward up to five years (not modelled here)."
        item["saving_eur"] = round(min(loss, item["capacity_eur"]) * rate / 100.0, 2)
        out["categories"].append(item)
    out["categories"].sort(key=lambda i: -i["loss_eur"])
    ex = rows[rows["tax_value"] != "taxable"]
    if not ex.empty:
        out["exempt"] = {"loss_eur": round(float(-ex["unrealized_loss_eur"].sum()), 2), "positions": int(len(ex)),
                         "categories": [{"category": c, "loss_eur": round(float(-g["unrealized_loss_eur"].sum()), 2), "positions": int(len(g))}
                                        for c, g in ex.groupby("tax_category")]}
    out["totals"] = {"taxable_loss_eur": round(sum(i["loss_eur"] for i in out["categories"]), 2), "saving_eur": round(sum(i["saving_eur"] for i in out["categories"]), 2),
                     "exempt_loss_eur": out["exempt"]["loss_eur"]}
    return out


# ── Dividend Income for Tax ───────────────────────────────────────────────────
@router.get("/dividend-income-tax")
def get_dividend_income_tax(year: int = Query(None), account_ids: Optional[str] = Query(None)):
    """Investment income (dividends, reinvested, interest, RtrnCap) for a tax year.
    Uses effective tax category (instrument-type override > security tax_category) to:
    - Route CD/Bond IntInc to 'interest' section, others to 'dividend'
    - Exclude Reinvest for tax-exempt categories (UCITS, Local Listed, Foreign Listed)
    - Compute local_tax_liability = max(0, gross * local_rate% - abs(withholding))
    """
    from datetime import date as _date
    if year is None:
        year = _date.today().year
    query = """
    WITH eff AS (
        -- Effective tax category: instrument-type override wins over security's category
        SELECT
            i.Investments_Id,
            COALESCE(ito.Tax_Category_Override, s.Tax_Category) AS eff_tax_cat
        FROM Investments i
        JOIN Securities s ON s.Securities_Id = i.Securities_Id
        LEFT JOIN Instrument_Type_Tax_Override ito
               ON ito.Instrument_Type = i.Instrument_Type::text
        WHERE i.Action IN ('Dividend','IntInc','Reinvest','RtrnCap')
          AND EXTRACT(YEAR FROM i.Date) = %(year)s
          AND i.Total_Amount_AccCur <> 0
    )
    SELECT
        i.Date::text                        AS date,
        s.Securities_Id                     AS securities_id,
        s.Securities_Name                   AS securities_name,
        a.Accounts_Id                       AS accounts_id,
        a.Accounts_Name                     AS account_name,
        i.Action                            AS action,
        eff.eff_tax_cat                     AS tax_category,
        COALESCE(s.Is_Tax_Exempt, FALSE)    AS is_tax_exempt,
        -- Section: CD/Bond IntInc → 'interest', everything else → 'dividend'
        CASE
            WHEN i.Action = 'IntInc'
             AND eff.eff_tax_cat IN ('CD','Bond') THEN 'interest'
            ELSE 'dividend'
        END AS section,
        -- Tax rates from the effective tax category rules
        tcr.Dividend_Local_Tax_Rate         AS dividend_local_tax_rate,
        tcr.Income_Tax_Rate                 AS income_tax_rate,
        s.Sector                            AS sector,
        iss.Issuers_Name                    AS issuer,
        iss.Is_Government                   AS issuer_gov,
        -- amount_eur: convert Total_Amount_AccCur using the *account* currency
        CASE
            WHEN ca.Currencies_ShortName = 'EUR'
                THEN i.Total_Amount_AccCur
            ELSE i.Total_Amount_AccCur * COALESCE(
                    (SELECT fx.FX_Rate FROM Historical_FX fx
                     WHERE fx.Currencies_Id_1 = ca.Currencies_Id AND fx.Date <= i.Date
                     ORDER BY fx.Date DESC LIMIT 1),
                    (SELECT fx.FX_Rate FROM Historical_FX fx
                     WHERE fx.Currencies_Id_1 = ca.Currencies_Id
                     ORDER BY fx.Date ASC LIMIT 1),
                    1.0)
        END AS amount_eur,
        i.Tax_Amount AS tax_amount,
        -- tax_amount_eur: same FX logic on Tax_Amount (stored in account currency)
        CASE
            WHEN i.Tax_Amount IS NULL THEN NULL
            WHEN ca.Currencies_ShortName = 'EUR'
                THEN i.Tax_Amount
            ELSE i.Tax_Amount * COALESCE(
                    (SELECT fx.FX_Rate FROM Historical_FX fx
                     WHERE fx.Currencies_Id_1 = ca.Currencies_Id AND fx.Date <= i.Date
                     ORDER BY fx.Date DESC LIMIT 1),
                    (SELECT fx.FX_Rate FROM Historical_FX fx
                     WHERE fx.Currencies_Id_1 = ca.Currencies_Id
                     ORDER BY fx.Date ASC LIMIT 1),
                    1.0)
        END AS tax_amount_eur
    FROM Investments i
    JOIN Securities   s   ON s.Securities_Id  = i.Securities_Id
    JOIN Accounts     a   ON a.Accounts_Id    = i.Accounts_Id
    JOIN Currencies   ca  ON ca.Currencies_Id = a.Currencies_Id
    JOIN eff              ON eff.Investments_Id = i.Investments_Id
    LEFT JOIN Issuers iss ON iss.Issuers_Id = s.Issuer_Id
    LEFT JOIN Tax_Category_Rules tcr ON tcr.Tax_Category = eff.eff_tax_cat
    WHERE i.Action IN ('Dividend','IntInc','Reinvest','RtrnCap')
      AND EXTRACT(YEAR FROM i.Date) = %(year)s
      AND i.Total_Amount_AccCur <> 0
      -- Exclude Reinvest for categories where it is not taxable
      AND NOT (
          i.Action = 'Reinvest'
          AND COALESCE(tcr.Reinvest_Taxable, FALSE) = FALSE
      )
    ORDER BY i.Date DESC, s.Securities_Name
    """
    # Bond/T-bill maturity interest: Sell of Show_In_Capital_Gains=FALSE bonds
    # The "gain" (proceeds - cost) is the interest at maturity, not a capital gain.
    maturity_query = """
    WITH buy_cost AS (
        SELECT i.Securities_Id, i.Accounts_Id,
               SUM(ABS(i.Total_Amount_AccCur)) AS total_cost
        FROM Investments i
        JOIN Securities s ON s.Securities_Id = i.Securities_Id
        JOIN Tax_Category_Rules tcr ON tcr.Tax_Category = s.Tax_Category
        WHERE i.Action = 'Buy'
          AND COALESCE(tcr.Show_In_Capital_Gains, TRUE) = FALSE
          AND s.Tax_Category != 'CD'  -- CDs already have IntInc, skip
        GROUP BY i.Securities_Id, i.Accounts_Id
    )
    SELECT
        i.Date::text                        AS date,
        s.Securities_Id                     AS securities_id,
        s.Securities_Name                   AS securities_name,
        a.Accounts_Id                       AS accounts_id,
        a.Accounts_Name                     AS account_name,
        'MaturityInc'                       AS action,
        s.Tax_Category                      AS tax_category,
        COALESCE(s.Is_Tax_Exempt, FALSE)    AS is_tax_exempt,
        'interest'                          AS section,
        NULL::numeric                       AS dividend_local_tax_rate,
        tcr.Income_Tax_Rate                 AS income_tax_rate,
        -- Interest = proceeds - cost basis
        ABS(i.Total_Amount_AccCur) - COALESCE(bc.total_cost, 0) AS amount_eur,
        NULL::numeric                       AS tax_amount,
        NULL::numeric                       AS tax_amount_eur
    FROM Investments i
    JOIN Securities s ON s.Securities_Id = i.Securities_Id
    JOIN Accounts   a ON a.Accounts_Id   = i.Accounts_Id
    JOIN Tax_Category_Rules tcr ON tcr.Tax_Category = s.Tax_Category
    LEFT JOIN buy_cost bc ON bc.Securities_Id = i.Securities_Id
                         AND bc.Accounts_Id   = i.Accounts_Id
    WHERE i.Action IN ('Sell','Expire')
      AND EXTRACT(YEAR FROM i.Date) = %(year)s
      AND COALESCE(tcr.Show_In_Capital_Gains, TRUE) = FALSE
      AND s.Tax_Category != 'CD'
      AND ABS(i.Total_Amount_AccCur) - COALESCE(bc.total_cost, 0) > 0.005
    ORDER BY i.Date DESC, s.Securities_Name
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"year": year})
        df_mat = pd.read_sql(maturity_query, conn, params={"year": year})
    if not df_mat.empty:
        df = pd.concat([df, df_mat], ignore_index=True)
        df = df.sort_values('date', ascending=False)
    _ids = _parse_account_ids(account_ids)
    if _ids and not df.empty:
        df = df[df['accounts_id'].isin(_ids)]
    # Compute local_tax_liability in Python: max(0, gross_eur * rate/100 - abs(withholding_eur))
    def _local_liability(row):
        if row.get('action') == 'RtrnCap':
            return None  # not income; reduces cost basis — no tax liability
        rate = row.get('dividend_local_tax_rate')
        gross = row.get('amount_eur') or 0
        wht = abs(row.get('tax_amount_eur') or 0)
        if rate is None or gross <= 0:
            return None
        return max(0.0, round(gross * float(rate) / 100 - wht, 4))
    def _income_tax_liability(row):
        """For CD/Bond interest rows: max(0, gross * income_tax_rate% - abs(wht))."""
        if row.get('section') != 'interest' or row.get('is_tax_exempt'):
            return None
        rate = row.get('income_tax_rate')
        gross = row.get('amount_eur') or 0
        wht = abs(row.get('tax_amount_eur') or 0)
        if rate is None or gross <= 0:
            return None
        return max(0.0, round(gross * float(rate) / 100 - wht, 4))

    records = _df_to_list(df)
    # A rate that changes on a date (Greece: listed corporate bond interest, 15% up to 11 Apr 2025, 5% after): the row's own date picks the rate, so the tax still due is right
    # on both sides of the date. rate_changed marks the rows whose rate is not the Tax Category's; rate_from is the date of the rule that covers the row.
    from database.tax_return import rate_change, PROFILES
    from database.local_markets import home_country
    from api.routers.country_exposure import _is_government
    cc = home_country()
    # A Tax Category's dividend rate also pre-fills the tax withheld when a dividend is entered (Security Detail -> Corporate Actions), so a foreign category carries the
    # source country's rate (Canada 25%, Belgium 30%). What the home country charges is its own flat rate (Greece 5%): the tax still due is worked out at the lower of the two,
    # so a category set to 0 (exempt) stays exempt and the source country's withholding is credited against 5%, not against 25% or 30%.
    home_rate = (PROFILES.get(cc) or {}).get('dividend_rate')
    for r in records:
        r['dividend_category_rate'] = r.get('dividend_local_tax_rate')
        if home_rate is not None and r.get('dividend_local_tax_rate') is not None and not pd.isna(r['dividend_local_tax_rate']):
            r['dividend_local_tax_rate'] = min(float(r['dividend_local_tax_rate']), float(home_rate))
        r['rate_changed'], r['rate_from'] = False, None
        if r.get('section') == 'interest' and not r.get('is_tax_exempt') and r.get('tax_category'):
            gov = _is_government(r.get('sector'), r.get('issuer'), r.get('securities_name'), r.get('issuer_gov'))
            rule = rate_change(cc, 'interest', str(r['tax_category']), gov, r.get('date') or '')
            if rule:
                r['rate_from'] = rule['from']
                if rule['applies']:
                    r['income_tax_rate'], r['rate_changed'] = rule['rate'], True
    for r in records:
        r['local_tax_liability'] = _local_liability(r)
        r['income_tax_liability'] = _income_tax_liability(r)
    return records


@router.get("/bank-interest-tax")
def get_bank_interest_tax(year: int = Query(None), account_ids: Optional[str] = Query(None)):
    """Bank & Savings interest from non-investment accounts for a tax year.
    Mirrors Streamlit get_bank_interest_report.
    """
    from datetime import date as _date
    if year is None:
        year = _date.today().year
    query = """
    WITH interest_splits AS (
        -- Interest income splits (positive amounts in Interest/income-interest categories)
        SELECT
            s.Splits_Id,
            s.Transactions_Id,
            s.Amount,
            c.Categories_Name  AS category,
            SUM(s.Amount) OVER (PARTITION BY s.Transactions_Id) AS total_interest_in_txn
        FROM Splits s
        JOIN Categories c ON c.Categories_Id = s.Categories_Id
        WHERE s.Amount > 0
          AND (
              c.Categories_Type = 'Interest'
              OR (c.Categories_Type IN ('Income','Dividend')
                  AND LOWER(c.Categories_Name) LIKE '%%interest%%')
          )
    ),
    tax_splits AS (
        -- Total tax withheld per transaction (negative splits in Tax categories)
        SELECT
            s.Transactions_Id,
            SUM(s.Amount) AS tax_amount
        FROM Splits s
        JOIN Categories c ON c.Categories_Id = s.Categories_Id
        WHERE s.Amount < 0
          AND (
              c.Categories_Type = 'Tax'
              OR LOWER(c.Categories_Name) LIKE '%%tax%%'
          )
        GROUP BY s.Transactions_Id
    )
    SELECT
        t.Date::text                    AS date,
        a.Accounts_Id                   AS accounts_id,
        a.Accounts_Name                 AS account_name,
        a.Accounts_Type                 AS account_type,
        COALESCE(p.Payees_Name, '—')    AS payee,
        i.category                      AS category,
        cur.Currencies_ShortName        AS currency,
        i.Amount * CASE
            WHEN cur.Currencies_ShortName = 'EUR' THEN 1.0
            ELSE COALESCE(
                (SELECT hfx.FX_Rate FROM Historical_FX hfx
                 WHERE hfx.Currencies_Id_1 = cur.Currencies_Id AND hfx.Date <= t.Date
                 ORDER BY hfx.Date DESC LIMIT 1),
                1.0)
        END                             AS amount_eur,
        -- Distribute tax proportionally: each split gets tax * (split / total_interest)
        (ts.tax_amount * (i.Amount / NULLIF(i.total_interest_in_txn, 0))) * CASE
            WHEN cur.Currencies_ShortName = 'EUR' THEN 1.0
            ELSE COALESCE(
                (SELECT hfx.FX_Rate FROM Historical_FX hfx
                 WHERE hfx.Currencies_Id_1 = cur.Currencies_Id AND hfx.Date <= t.Date
                 ORDER BY hfx.Date DESC LIMIT 1),
                1.0)
        END                             AS tax_amount_eur
    FROM interest_splits i
    JOIN Transactions t   ON t.Transactions_Id = i.Transactions_Id
    JOIN Accounts     a   ON a.Accounts_Id     = t.Accounts_Id
    JOIN Currencies   cur ON cur.Currencies_Id = a.Currencies_Id
    LEFT JOIN Payees  p   ON p.Payees_Id       = t.Payees_Id
    LEFT JOIN tax_splits ts ON ts.Transactions_Id = t.Transactions_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Transfers_Id IS NULL
      AND a.Accounts_Type NOT IN ('Brokerage','Pension','Other Investment','Margin')
      AND EXTRACT(YEAR FROM t.Date) = %(year)s
    ORDER BY t.Date DESC, a.Accounts_Name
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn, params={"year": year})
    _ids = _parse_account_ids(account_ids)
    if _ids and not df.empty:
        df = df[df['accounts_id'].isin(_ids)]
    return _df_to_list(df)


# ── Price Changes ─────────────────────────────────────────────────────────────
@router.get("/price-changes")
def get_price_changes():
    query = """
    WITH latest AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close AS price_today FROM Historical_Prices ORDER BY Securities_Id, Date DESC),
    holdings_agg AS (SELECT Securities_Id, SUM(Quantity) AS qty FROM Holdings GROUP BY Securities_Id),
    periods AS (
        SELECT
           (CURRENT_DATE - INTERVAL '1 day')::date AS dtd,
           (date_trunc('week', CURRENT_DATE) - INTERVAL '1 day')::date AS wtd,
           (date_trunc('month', CURRENT_DATE) - INTERVAL '1 day')::date AS mtd,
           (date_trunc('quarter', CURRENT_DATE) - INTERVAL '1 day')::date AS qtd,
           (date_trunc('year', CURRENT_DATE) - INTERVAL '1 day')::date AS ytd,
           (CURRENT_DATE - INTERVAL '6 months')::date AS semi,
           (CURRENT_DATE - INTERVAL '1 year')::date AS y1,
           (CURRENT_DATE - INTERVAL '2 years')::date AS y2,
           (CURRENT_DATE - INTERVAL '3 years')::date AS y3,
           (CURRENT_DATE - INTERVAL '5 years')::date AS y5
    )
    SELECT s.Securities_Id AS securities_id, s.Securities_Name, s.Ticker, s.Securities_Type::text,
           l.price_today,
           ROUND(((l.price_today - p_dtd.Close)/NULLIF(p_dtd.Close,0)*100)::numeric,2) AS dtd_pct,
           ROUND(((l.price_today - p_wtd.Close)/NULLIF(p_wtd.Close,0)*100)::numeric,2) AS wtd_pct,
           ROUND(((l.price_today - p_mtd.Close)/NULLIF(p_mtd.Close,0)*100)::numeric,2) AS mtd_pct,
           ROUND(((l.price_today - p_qtd.Close)/NULLIF(p_qtd.Close,0)*100)::numeric,2) AS qtd_pct,
           ROUND(((l.price_today - p_ytd.Close)/NULLIF(p_ytd.Close,0)*100)::numeric,2) AS ytd_pct,
           ROUND(((l.price_today - p_semi.Close)/NULLIF(p_semi.Close,0)*100)::numeric,2) AS semi_pct,
           ROUND(((l.price_today - p_y1.Close)/NULLIF(p_y1.Close,0)*100)::numeric,2) AS y1_pct,
           ROUND(((l.price_today - p_y2.Close)/NULLIF(p_y2.Close,0)*100)::numeric,2) AS y2_pct,
           ROUND(((l.price_today - p_y3.Close)/NULLIF(p_y3.Close,0)*100)::numeric,2) AS y3_pct,
           ROUND(((l.price_today - p_y5.Close)/NULLIF(p_y5.Close,0)*100)::numeric,2) AS y5_pct,
           ROUND((COALESCE(ha.qty,0) * l.price_today * COALESCE(fx.FX_Rate,1))::numeric,2) AS value_eur,
           (COALESCE(ha.qty,0) > 0) AS is_held
    FROM Securities s
    JOIN latest l ON l.Securities_Id=s.Securities_Id
    LEFT JOIN holdings_agg ha ON ha.Securities_Id=s.Securities_Id
    CROSS JOIN periods per
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.dtd ORDER BY Date DESC LIMIT 1) p_dtd ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.wtd ORDER BY Date DESC LIMIT 1) p_wtd ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.mtd ORDER BY Date DESC LIMIT 1) p_mtd ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.qtd ORDER BY Date DESC LIMIT 1) p_qtd ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.ytd ORDER BY Date DESC LIMIT 1) p_ytd ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.semi ORDER BY Date DESC LIMIT 1) p_semi ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.y1 ORDER BY Date DESC LIMIT 1) p_y1 ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.y2 ORDER BY Date DESC LIMIT 1) p_y2 ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.y3 ORDER BY Date DESC LIMIT 1) p_y3 ON true
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id=s.Securities_Id AND Date<=per.y5 ORDER BY Date DESC LIMIT 1) p_y5 ON true
    LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1=s.Currencies_Id ORDER BY Date DESC LIMIT 1) fx ON true
    WHERE s.Is_Active
    ORDER BY value_eur DESC NULLS LAST
    """
    with get_db() as conn:
        df = pd.read_sql(query, conn)
    return _df_to_list(df)


# ── Goals ─────────────────────────────────────────────────────────────────────
def _ensure_goals_table(cur):
    cur.execute("""
        CREATE TABLE IF NOT EXISTS Goals (
            Goal_Id SERIAL PRIMARY KEY,
            Goal_Name VARCHAR(200) NOT NULL,
            Target_Amount NUMERIC(15,2) NOT NULL,
            Target_Date DATE,
            Current_Amount NUMERIC(15,2) DEFAULT 0,
            Notes TEXT,
            Is_Active BOOLEAN DEFAULT TRUE,
            Created_At TIMESTAMP DEFAULT NOW()
        )
    """)
    # the household's goals (an admin's: no owner) or a restricted user's own
    cur.execute("ALTER TABLE Goals ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE")


@router.get("/goals")
def get_goals():
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_goals_table(cur)
        conn.commit()
    finally:
        conn.close()
    with get_db() as conn:
        df = pd.read_sql("""
            SELECT Goal_Id AS goal_id, Goal_Name AS goal_name,
                   Target_Amount AS target_amount, Current_Amount AS current_amount,
                   Target_Date::text AS target_date, Notes AS notes,
                   CASE WHEN Target_Amount > 0 THEN ROUND((Current_Amount / Target_Amount * 100)::numeric,1) ELSE 0 END AS progress_pct
            FROM Goals WHERE Is_Active=TRUE AND Owner_Users_Id IS NOT DISTINCT FROM %(owner)s ORDER BY Target_Date ASC NULLS LAST, Goal_Id
        """, conn, params={"owner": owner_now()})
    return _df_to_list(df)


@router.post("/goals")
def upsert_goal(data: dict):
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_goals_table(cur)
        gid = data.get("goal_id")
        if gid:
            cur.execute("""
                UPDATE Goals SET Goal_Name=%s, Target_Amount=%s, Target_Date=%s,
                    Current_Amount=%s, Notes=%s WHERE Goal_Id=%s AND Owner_Users_Id IS NOT DISTINCT FROM %s
            """, (data.get("goal_name"), data.get("target_amount"),
                  data.get("target_date") or None, data.get("current_amount", 0),
                  data.get("notes") or None, gid, owner_now()))
            if cur.rowcount == 0:
                raise HTTPException(404, "No such goal")
        else:
            cur.execute("""
                INSERT INTO Goals (Goal_Name, Target_Amount, Target_Date, Current_Amount, Notes, Owner_Users_Id)
                VALUES (%s, %s, %s, %s, %s, %s) RETURNING Goal_Id
            """, (data.get("goal_name"), data.get("target_amount"),
                  data.get("target_date") or None, data.get("current_amount", 0),
                  data.get("notes") or None, owner_now()))
            gid = cur.fetchone()[0]
        conn.commit()
        return {"goal_id": gid}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/goals/{goal_id}")
def delete_goal(goal_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("UPDATE Goals SET Is_Active=FALSE WHERE Goal_Id=%s AND Owner_Users_Id IS NOT DISTINCT FROM %s", (goal_id, owner_now()))
        conn.commit()
        return {"deleted": goal_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Savings Accounts — Yield over Cost & APY ───────────────────────────────────
def _savings_last_period_df(conn) -> pd.DataFrame:
    """Per-savings-account current balance and most recent real interest period's
    YOC%/APY% — independent of any selected date range. Shared basis for the Savings
    tab's "Detail for Last Interest Period" table, the Forecast tab's projections
    (/savings-forecast), and the Recommendations tab's account ranking
    (/savings-recommendations)."""
    query = """
    WITH CategorizedSplits AS (
        SELECT
            t.Accounts_Id, t.Transactions_Id, t.Date, t.Transfers_Id,
            CASE WHEN t.Transfers_Id IS NOT NULL THEN t.Total_Amount ELSE s.Amount END AS Amount,
            cat.Categories_Type,
            CASE WHEN t.Transfers_Id IS NOT NULL THEN 'Principal'
                 WHEN cat.Categories_Type = 'Interest' THEN 'Interest'
                 ELSE 'Principal' END AS Kind
        FROM Transactions t
        LEFT JOIN Splits s   ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
        LEFT JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND a.Accounts_Type = 'Savings'
    ),
    NonEURAccounts AS (
        SELECT DISTINCT a.Accounts_Id, a.Currencies_Id
        FROM Accounts a
        WHERE a.Currencies_Id NOT IN (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
    ),
    Last_FXRates AS (
        SELECT nea.Accounts_Id, hfx.FX_Rate
        FROM Historical_FX hfx
        JOIN NonEURAccounts nea ON nea.Currencies_Id = hfx.Currencies_Id_1
        WHERE hfx.Currencies_Id_2 = (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
          AND hfx.Date = (
                SELECT MAX(h2.Date) FROM Historical_FX h2
                WHERE h2.Currencies_Id_1 = hfx.Currencies_Id_1 AND h2.Currencies_Id_2 = hfx.Currencies_Id_2
                  AND h2.Date <= CURRENT_DATE
              )
    ),
    AccountStats AS (
        SELECT
            cs.Accounts_Id,
            MIN(cs.Date) AS first_tx_date,
            MAX(cs.Date) AS last_tx_date,
            SUM(CASE WHEN cs.Kind = 'Principal' THEN COALESCE(cs.Amount,0) ELSE 0 END) AS principal,
            SUM(CASE WHEN cs.Kind = 'Principal' THEN COALESCE(cs.Amount,0) * COALESCE(fx.FX_Rate,1) ELSE 0 END) AS principal_eur,
            SUM(CASE WHEN cs.Kind = 'Interest' THEN COALESCE(cs.Amount,0) ELSE 0 END) AS total_interest,
            SUM(CASE WHEN cs.Kind = 'Interest' THEN COALESCE(cs.Amount,0) * COALESCE(fx.FX_Rate,1) ELSE 0 END) AS total_interest_eur
        FROM CategorizedSplits cs
        LEFT JOIN Last_FXRates fx ON fx.Accounts_Id = cs.Accounts_Id
        GROUP BY cs.Accounts_Id
    ),
    InterestDates AS (
        SELECT cs.Accounts_Id, cs.Date AS interest_date,
               ROW_NUMBER() OVER (PARTITION BY cs.Accounts_Id ORDER BY cs.Date DESC) AS rn
        FROM (SELECT DISTINCT Accounts_Id, Date FROM CategorizedSplits WHERE Kind = 'Interest') cs
    ),
    LastInterestDate  AS (SELECT Accounts_Id, interest_date AS last_interest_date  FROM InterestDates WHERE rn = 1),
    PriorInterestDate AS (SELECT Accounts_Id, interest_date AS prior_interest_date FROM InterestDates WHERE rn = 2),
    LastPeriodInterest AS (
        SELECT cs.Accounts_Id,
               SUM(cs.Amount) AS last_interest_sum,
               SUM(cs.Amount * COALESCE(fx.FX_Rate,1)) AS last_interest_sum_eur
        FROM CategorizedSplits cs
        JOIN LastInterestDate li ON li.Accounts_Id = cs.Accounts_Id
        LEFT JOIN Last_FXRates fx ON fx.Accounts_Id = cs.Accounts_Id
        WHERE cs.Kind = 'Interest' AND cs.Date = li.last_interest_date
        GROUP BY cs.Accounts_Id
    ),
    PeriodDates AS (
        SELECT pid.Accounts_Id,
               pid.prior_interest_date + generate_series(0, (lid.last_interest_date - pid.prior_interest_date) - 1)::int AS calendar_day
        FROM PriorInterestDate pid
        JOIN LastInterestDate lid ON pid.Accounts_Id = lid.Accounts_Id
    ),
    DailyBalances AS (
        SELECT pd.Accounts_Id, pd.calendar_day,
               (SELECT SUM(cs.Amount) FROM CategorizedSplits cs
                WHERE cs.Accounts_Id = pd.Accounts_Id AND cs.Date <= pd.calendar_day) AS daily_balance
        FROM PeriodDates pd
    ),
    PeriodAverageBalance AS (
        SELECT dbal.Accounts_Id, AVG(dbal.daily_balance) AS avg_period_balance
        FROM DailyBalances dbal
        GROUP BY dbal.Accounts_Id
    )
    SELECT
        a.Accounts_Id AS accounts_id,
        a.Accounts_Name AS accounts_name,
        a.Accounts_Type AS accounts_type,
        c.Currencies_ShortName AS currency,
        a.Accounts_Balance AS current_balance,
        COALESCE(fx3.FX_Rate, 1) AS fx_rate,
        ast.first_tx_date::text AS first_tx_date,
        ast.last_tx_date::text AS last_tx_date,
        lid.last_interest_date::text AS last_interest_date,
        ast.principal,
        ast.principal_eur,
        ast.total_interest,
        ast.total_interest_eur,
        pid.prior_interest_date::text AS prior_interest_date,
        lpi.last_interest_sum,
        pab.avg_period_balance
    FROM Accounts a
    JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
    LEFT JOIN AccountStats ast ON ast.Accounts_Id = a.Accounts_Id
    LEFT JOIN PriorInterestDate pid ON pid.Accounts_Id = a.Accounts_Id
    LEFT JOIN LastInterestDate lid ON lid.Accounts_Id = a.Accounts_Id
    LEFT JOIN LastPeriodInterest lpi ON lpi.Accounts_Id = a.Accounts_Id
    LEFT JOIN PeriodAverageBalance pab ON pab.Accounts_Id = a.Accounts_Id
    LEFT JOIN Last_FXRates fx3 ON fx3.Accounts_Id = a.Accounts_Id
    WHERE a.Accounts_Type = 'Savings'
    ORDER BY a.Accounts_Name
    """
    df = pd.read_sql(query, conn)
    if df.empty:
        return df

    for dc in ["first_tx_date", "last_tx_date", "last_interest_date", "prior_interest_date"]:
        df[dc] = pd.to_datetime(df[dc], errors="coerce")

    period_start = df["prior_interest_date"].fillna(df["first_tx_date"])
    df["period_start_date"] = period_start
    df["holding_days_last"] = (df["last_interest_date"] - period_start).dt.days.clip(lower=1)

    avg_p_safe = df["avg_period_balance"].replace(0, float("nan"))
    df["avg_principal_last"] = avg_p_safe
    df["annual_interest_cash_last"] = df["last_interest_sum"] / df["holding_days_last"] * 365
    df["annual_yoc_pct_last"] = (df["annual_interest_cash_last"] / avg_p_safe * 100).fillna(0)

    r_last = df["last_interest_sum"] / avg_p_safe
    df["apy_pct_last"] = (((1 + r_last) ** (365 / df["holding_days_last"]) - 1) * 100).fillna(0)
    return df


@router.get("/savings-accounts")
def get_savings_accounts(
    period: str = Query("All Time"),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
):
    """Per-savings-account interest income and yield for a selected period (the
    Dividend-Tracker-style Actual view), plus each account's most recent real interest
    period, which stays independent of the selected period since it's also the basis
    Forecast (/savings-forecast) projects forward from."""
    from datetime import date as _date, timedelta as _td

    today = _date.today()
    period_days = {"1 Year": 365, "2 Years": 730, "3 Years": 1095, "5 Years": 1825}
    if period == "Custom":
        sd = _date.fromisoformat(start_date) if start_date else today - _td(days=365)
        ed = _date.fromisoformat(end_date) if end_date else today
    elif period == "All Time":
        sd, ed = _date(1900, 1, 1), today
    elif period == "YTD":
        sd, ed = _date(today.year, 1, 1), today
    elif period == "Previous Year":
        sd, ed = _date(today.year - 1, 1, 1), _date(today.year - 1, 12, 31)
    elif period in period_days:
        sd, ed = today - _td(days=period_days[period]), today
    else:
        sd, ed = _date(today.year, 1, 1), today
    period_label = {
        "All Time": "All Time", "Custom": "Custom",
        "YTD": f"YTD {today.year}",
        "Previous Year": str(today.year - 1),
    }.get(period, f"Last {period}")

    splits_query = """
    WITH NonEURAccounts AS (
        SELECT DISTINCT a.Accounts_Id, a.Currencies_Id
        FROM Accounts a
        WHERE a.Accounts_Type = 'Savings'
          AND a.Currencies_Id NOT IN (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
    ),
    Last_FXRates AS (
        SELECT nea.Accounts_Id, hfx.FX_Rate
        FROM Historical_FX hfx
        JOIN NonEURAccounts nea ON nea.Currencies_Id = hfx.Currencies_Id_1
        WHERE hfx.Currencies_Id_2 = (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR')
          AND hfx.Date = (
                SELECT MAX(h2.Date) FROM Historical_FX h2
                WHERE h2.Currencies_Id_1 = hfx.Currencies_Id_1 AND h2.Currencies_Id_2 = hfx.Currencies_Id_2
                  AND h2.Date <= CURRENT_DATE
              )
    )
    SELECT t.Accounts_Id AS accounts_id, t.Date::text AS date,
           CASE WHEN t.Transfers_Id IS NOT NULL THEN t.Total_Amount ELSE s.Amount END AS amount,
           CASE WHEN t.Transfers_Id IS NOT NULL THEN 'Principal'
                WHEN cat.Categories_Type = 'Interest' THEN 'Interest'
                ELSE 'Principal' END AS kind,
           COALESCE(fx.FX_Rate, 1) AS fx_rate
    FROM Transactions t
    LEFT JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
    LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
    JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
    LEFT JOIN Last_FXRates fx ON fx.Accounts_Id = t.Accounts_Id
    WHERE NOT COALESCE(t.Is_Draft, FALSE) AND a.Accounts_Type = 'Savings'
    ORDER BY t.Accounts_Id, t.Date
    """
    accounts_query = """
        SELECT a.Accounts_Id AS accounts_id, a.Accounts_Name AS accounts_name,
               a.Accounts_Type AS accounts_type, c.Currencies_ShortName AS currency,
               a.Accounts_Balance AS current_balance
        FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
        WHERE a.Accounts_Type = 'Savings'
        ORDER BY a.Accounts_Name
    """
    with get_db() as conn:
        last_period_df = _savings_last_period_df(conn)
        splits_df = pd.read_sql(splits_query, conn)
        accounts_df = pd.read_sql(accounts_query, conn)

    if accounts_df.empty:
        return {"period": period, "period_label": period_label, "summary": {}, "detail": [], "detail_last": [], "monthly": []}

    detail_cols_last = [
        "accounts_id", "accounts_name", "accounts_type", "currency", "current_balance",
        "avg_principal_last", "last_interest_sum", "annual_interest_cash_last",
        "annual_yoc_pct_last", "apy_pct_last",
        "holding_days_last", "period_start_date", "last_interest_date",
    ]
    detail_last_records = _df_to_list(last_period_df[detail_cols_last].copy()) if not last_period_df.empty else []

    # Period-scoped Detail: a time-weighted walk of each account's running-balance step
    # function across [sd, ed], instead of a per-calendar-day SQL scan — cheap even for
    # an "All Time" window spanning decades, since it only visits actual transaction
    # dates rather than every day in between.
    splits_df["date"] = pd.to_datetime(splits_df["date"]).dt.date
    detail_rows: list = []
    monthly_totals: dict = {}
    for _, acc in accounts_df.iterrows():
        aid = int(acc["accounts_id"])
        acc_splits = splits_df[splits_df["accounts_id"] == aid].sort_values("date")
        if acc_splits.empty:
            continue

        in_period = acc_splits[(acc_splits["date"] >= sd) & (acc_splits["date"] <= ed)]
        principal_rows = in_period[in_period["kind"] == "Principal"]
        interest_rows  = in_period[in_period["kind"] == "Interest"]
        principal_period     = float(principal_rows["amount"].sum())
        principal_period_eur = float((principal_rows["amount"] * principal_rows["fx_rate"]).sum())
        interest_period       = float(interest_rows["amount"].sum())
        interest_period_eur   = float((interest_rows["amount"] * interest_rows["fx_rate"]).sum())
        if interest_period == 0 and principal_period == 0:
            continue

        # All Time runs, for each account, from its first transaction to today, or to its last one when it is empty since
        acc_sd, acc_ed = sd, ed
        if period == "All Time":
            acc_sd = in_period["date"].min()
            if abs(float(in_period["amount"].sum())) < 0.005:
                acc_ed = in_period["date"].max()
        balance = float(acc_splits.loc[acc_splits["date"] < sd, "amount"].sum())
        day_events = in_period.groupby("date")["amount"].sum()
        cursor = acc_sd
        weighted_sum = 0.0
        for ev_date, amt in day_events.items():
            weighted_sum += balance * (ev_date - cursor).days
            balance += float(amt)
            cursor = ev_date
        weighted_sum += balance * ((acc_ed - cursor).days + 1)
        holding_days_period = max((acc_ed - acc_sd).days + 1, 1)
        avg_balance_period = weighted_sum / holding_days_period

        annual_interest_cash = interest_period / holding_days_period * 365
        avg_safe = avg_balance_period if avg_balance_period > 0 else None
        annual_yoc_pct = (annual_interest_cash / avg_safe * 100) if avg_safe else 0.0
        r = (interest_period / avg_safe) if avg_safe else 0.0
        apy_pct = (((1 + r) ** (365 / holding_days_period) - 1) * 100) if avg_safe and r > -1 else 0.0

        detail_rows.append({
            "accounts_id": aid, "accounts_name": acc["accounts_name"],
            "accounts_type": acc["accounts_type"], "currency": acc["currency"],
            "principal": round(principal_period, 2), "principal_eur": round(principal_period_eur, 2),
            "total_interest": round(interest_period, 2), "total_interest_eur": round(interest_period_eur, 2),
            "annual_interest_cash": round(annual_interest_cash, 2),
            "avg_balance": round(avg_balance_period, 2),
            "current_balance": float(acc["current_balance"]),
            "annual_yoc_pct": round(annual_yoc_pct, 4), "apy_pct": round(apy_pct, 4),
            "holding_days": holding_days_period,
        })

        for _, ev in interest_rows.iterrows():
            key = str(ev["date"].replace(day=1))
            monthly_totals[key] = monthly_totals.get(key, 0.0) + float(ev["amount"]) * float(ev["fx_rate"])

    total_principal_eur = sum(r["principal_eur"] for r in detail_rows)
    total_interest_eur = sum(r["total_interest_eur"] for r in detail_rows)
    yocs = [r["annual_yoc_pct"] for r in detail_rows if r["annual_yoc_pct"] != 0]
    apys = [r["apy_pct"] for r in detail_rows if r["apy_pct"] != 0]
    avg_yoc = sum(yocs) / len(yocs) if yocs else None
    avg_apy = sum(apys) / len(apys) if apys else None

    # Inclusive calendar-month count spanned by [sd, ed] (e.g. Jan-Jul = 7), matching
    # the number of bars the monthly chart could show, not just the months that
    # actually had interest — same convention as Dividend Tracker's own Actual view.
    # All Time has no start of its own: it counts from the first interest, not from 1900.
    m_from = _date.fromisoformat(min(monthly_totals)) if period == "All Time" and monthly_totals else sd
    months_in_period = max((ed.year - m_from.year) * 12 + (ed.month - m_from.month) + 1, 1)

    summary = {
        "savings_accounts_count": len(detail_rows),
        "total_principal_eur": round(total_principal_eur, 2),
        "total_interest_eur": round(total_interest_eur, 2),
        "avg_monthly_interest_eur": round(total_interest_eur / months_in_period, 2),
        "avg_yoc_pct": round(avg_yoc, 4) if avg_yoc is not None else None,
        "avg_apy_pct": round(avg_apy, 4) if avg_apy is not None else None,
    }
    monthly = sorted([{"month": k, "income_eur": round(v, 2)} for k, v in monthly_totals.items()], key=lambda x: x["month"])

    return {
        "period": period,
        "period_label": period_label,
        "summary": summary,
        "detail": detail_rows,
        "detail_last": detail_last_records,
        "monthly": monthly,
    }


@router.get("/savings-forecast")
def get_savings_forecast(period: str = Query("12m", pattern="^(eoy|6m|12m)$")):
    """Projects future interest income for savings accounts. An account with a
    user-defined rate schedule (Static Data -> Accounts -> %) uses that — a
    balance-tiered %, anchored to the account's own real posting cadence where one is
    known; otherwise, compounds the current balance forward at its last real interest
    period's APY% and payment cadence — the savings equivalent of Dividend Tracker
    Forecast's "project from what you actually have," using APY (compounding) since
    savings accounts have no stated forward yield to fall back on."""
    import calendar as _cal
    from datetime import date as _date

    today = _date.today()

    def _add_months(d: _date, n: int) -> _date:
        m = d.month + n
        y = d.year + (m - 1) // 12
        m = (m - 1) % 12 + 1
        return d.replace(year=y, month=m, day=min(d.day, _cal.monthrange(y, m)[1]))

    if period == "eoy":
        cutoff = _date(today.year, 12, 31)
    elif period == "6m":
        cutoff = _add_months(today, 6)
    else:
        cutoff = _add_months(today, 12)

    with get_db() as conn:
        df = _savings_last_period_df(conn)
        from database.queries import _ensure_account_interest_rate_schema
        _ensure_account_interest_rate_schema()
        df_rate_schedules = _load_manual_rate_schedules(conn, ['Savings'])
        interest_acct_ids = set()
        if not df.empty:
            interest_acct_ids |= set(df['accounts_id'].astype(int))
        if not df_rate_schedules.empty:
            interest_acct_ids |= set(df_rate_schedules['accounts_id'].astype(int))
        account_balance_deltas = _account_period_balance_deltas(conn, interest_acct_ids, today, cutoff)
    schedules_by_account = _group_rate_schedules(df_rate_schedules)

    if df.empty:
        return {"period": period, "summary": {}, "monthly_forecast": [], "by_account": []}

    monthly_map: dict = {}
    rows: list = []
    for _, r in df.iterrows():
        accounts_id = int(r["accounts_id"])
        balance = _fnum(r.get("current_balance"))
        apy = _fnum(r.get("apy_pct_last"))
        hd = r.get("holding_days_last")
        cadence_days = int(hd) if pd.notna(hd) else 0
        last_date = r.get("last_interest_date")
        fx = _fnum(r.get("fx_rate"), default=1.0)

        manual = schedules_by_account.get(accounts_id)
        if manual and balance > 0:
            real_last = pd.Timestamp(last_date).date() if pd.notna(last_date) else None
            payments = _project_schedule_payments(
                manual['schedules'], balance, str(r['currency']), fx,
                str(r['accounts_name']), accounts_id, today, cutoff,
                real_last_date=real_last, real_cadence_days=cadence_days or None,
                balance_deltas=account_balance_deltas.get(accounts_id),
            )
            if not payments:
                continue
            for p in payments:
                key = p['date'][:7] + '-01'
                monthly_map[key] = monthly_map.get(key, 0.0) + p['amount_eur']
            period_total_eur = sum(p['amount_eur'] for p in payments)
            active_now = _schedule_for_date(manual['schedules'], today) or manual['schedules'][0]
            display_apy = _tiered_interest(active_now, balance, 365) / balance * 100
            rows.append({
                "accounts_id":            accounts_id,
                "accounts_name":          str(r["accounts_name"]),
                "accounts_type":          str(r["accounts_type"]),
                "currency":               str(r["currency"]),
                "current_balance":        round(balance, 2),
                "current_balance_eur":    round(balance * fx, 2),
                "apy_pct":                round(display_apy, 4),
                "cadence_days":           cadence_days or None,
                "period_forecast_eur":    round(period_total_eur, 2),
                "projected_balance_eur":  round(balance * fx + period_total_eur, 2),
                "next_payment_date":      payments[0]['date'],
                "payments_in_period":     len(payments),
            })
            continue

        if balance <= 0 or apy <= 0 or cadence_days <= 0 or pd.isna(last_date):
            continue

        next_date = period_start = pd.Timestamp(last_date).date()
        while next_date <= today:
            period_start, next_date = next_date, _next_interest_date(next_date, cadence_days)

        # Compounding happens in the account's own currency (balance, APY%, and
        # cadence are all intrinsic to it) — only the resulting payments are
        # converted to EUR afterward, for cross-currency totals/monthly chart.
        # Known balance changes within the accrual period — already-posted deposits/
        # withdrawals/transfers as well as known future ones — are folded in via
        # _compound_with_deltas so a long cadence (e.g. an annual payer) doesn't just
        # apply APY to today's frozen balance for the whole period, and the current,
        # still-open accrual period starts from its own real starting balance rather
        # than today's snapshot.
        deltas = account_balance_deltas.get(accounts_id, [])
        period_total = 0.0
        payments: list = []
        running_balance = _balance_as_of(balance, deltas, period_start, today)
        while next_date <= cutoff:
            payment, running_balance = _compound_with_deltas(
                running_balance, deltas, period_start, next_date,
                lambda b, d, apy=apy: b * ((1 + apy / 100) ** (d / 365) - 1),
            )
            period_total += payment
            payments.append((next_date, payment))
            period_start, next_date = next_date, _next_interest_date(next_date, cadence_days)

        if not payments:
            continue

        for pay_date, amt in payments:
            key = str(pay_date.replace(day=1))
            monthly_map[key] = monthly_map.get(key, 0.0) + amt * fx

        rows.append({
            "accounts_id":            accounts_id,
            "accounts_name":          str(r["accounts_name"]),
            "accounts_type":          str(r["accounts_type"]),
            "currency":               str(r["currency"]),
            "current_balance":        round(balance, 2),
            "current_balance_eur":    round(balance * fx, 2),
            "apy_pct":                round(apy, 4),
            "cadence_days":           cadence_days,
            "period_forecast_eur":    round(period_total * fx, 2),
            "projected_balance_eur":  round(running_balance, 2),
            "next_payment_date":      str(payments[0][0]),
            "payments_in_period":     len(payments),
        })

    if not rows:
        return {"period": period, "summary": {}, "monthly_forecast": [], "by_account": []}

    total_period    = sum(r["period_forecast_eur"] for r in rows)
    total_balance   = sum(r["current_balance_eur"] for r in rows)
    total_annual    = sum(r["current_balance_eur"] * r["apy_pct"] / 100 for r in rows)
    months_in_period = max(1, round((cutoff - today).days / 30.44))
    total_monthly   = total_period / months_in_period
    portfolio_apy   = (total_annual / total_balance * 100) if total_balance > 0 else 0

    by_account = sorted(rows, key=lambda x: x["period_forecast_eur"], reverse=True)
    monthly_forecast = sorted([{"month": k, "income_eur": round(v, 2)} for k, v in monthly_map.items()], key=lambda x: x["month"])

    return {
        "period": period,
        "summary": {
            "total_period_eur":  round(total_period, 2),
            "total_annual_eur":  round(total_annual, 2),
            "total_monthly_eur": round(total_monthly, 2),
            "accounts_count":    len(by_account),
            "portfolio_apy_pct": round(portfolio_apy, 2),
        },
        "monthly_forecast": monthly_forecast,
        "by_account":       by_account,
    }


def _worst_institution_rating(row) -> dict:
    """Given a row with moodys/sp/fitch (rank, quality, letter) triples already
    joined against Credit_Ratings_LT, picks the single most conservative (numerically
    highest Credit_Ratings_LT_Id) of whichever agencies actually rated the institution
    — a bank rated AA by S&P but unrated by Moody's/Fitch is judged on that AA, but one
    rated AA by S&P and BBB- by Fitch is judged on the BBB-, not averaged or best-cased.
    investment_grade is derived from the rank number (<=10, i.e. Aaa/AAA down to
    Baa3/BBB-) rather than Credit_Ratings_LT's own free-text Quality column, since
    that column's wording isn't a consistent Investment/Non-Investment Grade binary
    (e.g. 'Upper Medium', 'Prime') — the numeric scale is the reliable part of the
    table. Returns {'letter', 'agency', 'quality', 'investment_grade'} all None when
    the institution (or the account has none set) has no rating from any agency at
    all — distinct from a confirmed rating, not defaulted to either extreme."""
    candidates = []
    for agency, rank_col, quality_col, letter_col in (
        ('Moody\'s', 'moodys_rank', 'moodys_quality', 'moodys'),
        ('S&P',      'sp_rank',     'sp_quality',     'sp'),
        ('Fitch',    'fitch_rank',  'fitch_quality',  'fitch'),
    ):
        rank = row.get(rank_col)
        if pd.notna(rank):
            candidates.append((int(rank), agency, row.get(quality_col), row.get(letter_col)))
    if not candidates:
        return {'letter': None, 'agency': None, 'quality': None, 'investment_grade': None}
    candidates.sort(key=lambda x: x[0], reverse=True)
    rank, agency, quality, letter = candidates[0]
    return {
        'letter': letter,
        'agency': agency,
        'quality': quality,
        'investment_grade': rank <= 10,
    }


@router.get("/savings-recommendations")
def get_savings_recommendations():
    """Ranks your existing savings accounts by expected APY% — a manually-defined rate
    schedule (Static Data -> Accounts -> %) where one exists, since that reflects the
    bank's currently-published rate rather than what a past period happened to pay;
    otherwise the last-real-period APY% — and flags idle balances sitting in 0%-yield
    Cash/Checking accounts with a suggestion to move them into your best-performing
    savings account in the same currency instead. There's no external market of
    savings accounts to recommend opening — only your own.

    Each account also carries its institution's credit rating (the most conservative
    of Moody's/S&P/Fitch, wherever set on Static Data -> Institutions) so a high-APY
    account at a weak or unrated institution isn't recommended as if it were risk-free
    — ranking still sorts by APY (yield is a fact; how much risk to accept for it is a
    personal call this app doesn't make for you), but every ranking row and idle-cash
    target surfaces the rating, and a target that's sub-investment-grade or entirely
    unrated is flagged rather than silently treated as equivalent to a AAA bank.
    """
    MATERIALITY_EUR = 50  # ignore idle balances too small to bother moving

    with get_db() as conn:
        savings_df = _savings_last_period_df(conn)
        from database.queries import _ensure_account_interest_rate_schema
        _ensure_account_interest_rate_schema()
        schedules_by_account = _group_rate_schedules(_load_manual_rate_schedules(conn, ['Savings']))
        idle_df = pd.read_sql("""
            SELECT a.Accounts_Id AS accounts_id, a.Accounts_Name AS accounts_name,
                   a.Accounts_Type AS accounts_type, c.Currencies_ShortName AS currency,
                   a.Accounts_Balance AS balance
            FROM Accounts a JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
            WHERE a.Accounts_Type IN ('Cash','Checking') AND a.Accounts_Balance > 0
            ORDER BY a.Accounts_Balance DESC
        """, conn)
        fx_df = pd.read_sql("""
            SELECT c.Currencies_ShortName AS currency,
                   COALESCE((
                       SELECT hfx.FX_Rate FROM Historical_FX hfx
                       WHERE hfx.Currencies_Id_1 = c.Currencies_Id
                         AND hfx.Currencies_Id_2 = (SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName='EUR')
                       ORDER BY hfx.Date DESC LIMIT 1
                   ), 1) AS fx_rate
            FROM Currencies c
        """, conn)
        ratings_df = pd.read_sql("""
            SELECT a.Accounts_Id AS accounts_id,
                   i.Institutions_Name AS institution_name,
                   i.Moodys AS moodys, crm.Credit_Ratings_LT_Id AS moodys_rank, crm.Quality AS moodys_quality,
                   i.S_P    AS sp,     crs.Credit_Ratings_LT_Id AS sp_rank,     crs.Quality AS sp_quality,
                   i.Fitch  AS fitch,  crf.Credit_Ratings_LT_Id AS fitch_rank, crf.Quality AS fitch_quality
            FROM Accounts a
            LEFT JOIN Institutions i ON i.Institutions_Id = a.Institutions_Id
            LEFT JOIN Credit_Ratings_LT crm ON crm.Moodys = i.Moodys
            LEFT JOIN Credit_Ratings_LT crs ON crs.S_P    = i.S_P
            LEFT JOIN Credit_Ratings_LT crf ON crf.Fitch  = i.Fitch
            WHERE a.Accounts_Type = 'Savings'
        """, conn)
    fx_map = dict(zip(fx_df["currency"], fx_df["fx_rate"]))
    fx_map.setdefault("EUR", 1.0)
    ratings_by_account = {int(r["accounts_id"]): r for _, r in ratings_df.iterrows()}

    ranking: list = []
    if not savings_df.empty:
        for _, r in savings_df.iterrows():
            accounts_id = int(r["accounts_id"])
            balance = _fnum(r.get("current_balance"))
            apy_pct = _fnum(r.get("apy_pct_last"))
            yoc_pct = _fnum(r.get("annual_yoc_pct_last"))
            manual = schedules_by_account.get(accounts_id)
            manual_rate = False
            if manual and balance > 0:
                active = _schedule_for_date(manual['schedules'], _dt.date.today()) or manual['schedules'][0]
                blended = _tiered_interest(active, balance, 365) / balance * 100
                apy_pct = yoc_pct = blended
                manual_rate = True
            rating_row = ratings_by_account.get(accounts_id)
            rating = _worst_institution_rating(rating_row) if rating_row is not None else \
                {'letter': None, 'agency': None, 'quality': None, 'investment_grade': None}
            ranking.append({
                "accounts_id":        accounts_id,
                "accounts_name":      str(r["accounts_name"]),
                "currency":           str(r["currency"]),
                "current_balance":    round(balance, 2),
                "apy_pct":            round(apy_pct, 4),
                "annual_yoc_pct":     round(yoc_pct, 4),
                "last_interest_date": str(r["last_interest_date"].date()) if pd.notna(r.get("last_interest_date")) else None,
                "manual_rate":        manual_rate,
                "institution_name":       str(rating_row["institution_name"]) if rating_row is not None and pd.notna(rating_row.get("institution_name")) else None,
                "rating":                 rating['letter'],
                "rating_agency":          rating['agency'],
                "rating_quality":         rating['quality'],
                "investment_grade":       rating['investment_grade'],
            })
        ranking.sort(key=lambda x: x["apy_pct"], reverse=True)

    # Best savings account per currency — an idle EUR balance can only usefully move
    # into a EUR savings account, not a GBP one, without introducing FX risk/cost.
    best_by_currency: dict = {}
    for r in ranking:
        cur = r["currency"]
        if r["apy_pct"] > 0 and (cur not in best_by_currency or r["apy_pct"] > best_by_currency[cur]["apy_pct"]):
            best_by_currency[cur] = r

    idle_opportunities: list = []
    for _, r in idle_df.iterrows():
        cur = str(r["currency"])
        balance = _fnum(r.get("balance"))
        best = best_by_currency.get(cur)
        if not best or balance < MATERIALITY_EUR:
            continue
        potential_gain = balance * best["apy_pct"] / 100
        idle_opportunities.append({
            "accounts_id":               int(r["accounts_id"]),
            "accounts_name":             str(r["accounts_name"]),
            "accounts_type":             str(r["accounts_type"]),
            "currency":                  cur,
            "balance":                   round(balance, 2),
            "target_accounts_id":        best["accounts_id"],
            "target_accounts_name":      best["accounts_name"],
            "target_apy_pct":            best["apy_pct"],
            "target_institution_name":   best["institution_name"],
            "target_rating":             best["rating"],
            "target_rating_quality":     best["rating_quality"],
            "target_investment_grade":   best["investment_grade"],
            "potential_annual_gain":     round(potential_gain, 2),
            "potential_annual_gain_eur": round(potential_gain * fx_map.get(cur, 1), 2),
        })
    idle_opportunities.sort(key=lambda x: x["potential_annual_gain_eur"], reverse=True)

    return {
        "ranking": ranking,
        "idle_opportunities": idle_opportunities,
        "total_potential_gain_eur": round(sum(o["potential_annual_gain_eur"] for o in idle_opportunities), 2),
    }


# ── Bond Schedule ─────────────────────────────────────────────────────────────
@router.get("/bond-schedule")
def get_bond_schedule(account_ids: Optional[str] = Query(None)):
    """Bond holdings with their coupons and maturities; account_ids (comma-separated, an Account Preset) limits them to those accounts."""
    query = """
    WITH fx AS (
        SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate
        FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC
    ),
    bond_holdings AS (
        SELECT h.Securities_Id AS securities_id, s.Securities_Name, h.Quantity,
               s.Maturity_Date, s.Coupon_Rate, s.Face_Value, s.Coupon_Frequency,
               s.Currencies_Id, c.Currencies_ShortName AS currency,
               COALESCE(h.Fifo_Avg_Price, h.Simple_Avg_Price) AS unit_cost
        FROM Holdings h
        JOIN Securities s ON h.Securities_Id = s.Securities_Id
        JOIN Currencies c ON s.Currencies_Id = c.Currencies_Id
        WHERE h.Quantity > 0 AND s.Securities_Type = 'Bond' /*ACCT_H*/
    )
    SELECT
        bh.securities_id,
        bh.Securities_Name,
        bh.Quantity,
        bh.Face_Value,
        ROUND((bh.Quantity * COALESCE(bh.Face_Value,0))::numeric, 2) AS total_face_native,
        ROUND((bh.Quantity * COALESCE(bh.Face_Value,0) * COALESCE(fx.FX_Rate,1))::numeric, 2) AS total_face_eur,
        bh.Coupon_Rate,
        bh.Coupon_Frequency,
        -- A zero-coupon bond or T-bill ('At Maturity') pays its income as the discount: face value at
        -- maturity less what it cost. That is its next payment; its annual income is the yield on face.
        ROUND((CASE WHEN bh.Coupon_Frequency = 'At Maturity' THEN
                   CASE WHEN bh.unit_cost IS NOT NULL AND bh.unit_cost < bh.Face_Value AND bh.Maturity_Date > CURRENT_DATE
                        THEN bh.Quantity * (bh.Face_Value - bh.unit_cost)
                        ELSE 0 END
               ELSE bh.Quantity * COALESCE(bh.Face_Value,0) * COALESCE(bh.Coupon_Rate,0) / 100 *
                   CASE bh.Coupon_Frequency WHEN 'Semi-Annual' THEN 0.5
                       WHEN 'Quarterly' THEN 0.25 WHEN 'Monthly' THEN 1.0/12 ELSE 1.0 END
               END * COALESCE(fx.FX_Rate,1))::numeric, 2) AS next_coupon_eur,
        ROUND((bh.Quantity * COALESCE(bh.Face_Value,0) * COALESCE(bh.Coupon_Rate,0) / 100
            * COALESCE(fx.FX_Rate,1))::numeric, 2) AS annual_coupon_eur,
        bh.Maturity_Date::text AS maturity_date,
        (bh.Maturity_Date - CURRENT_DATE) AS days_to_maturity,
        bh.currency
    FROM bond_holdings bh
    LEFT JOIN fx ON fx.Currencies_Id_1 = bh.Currencies_Id
    ORDER BY bh.Maturity_Date ASC NULLS LAST
    """
    query = query.replace("/*ACCT_H*/", _acct_clause(_parse_account_ids(account_ids), "h.Accounts_Id"))
    with get_db() as conn:
        df = pd.read_sql(query, conn)
    return _df_to_list(df)


_COUPONS_PER_YEAR = {"Annual": 1, "Semi-Annual": 2, "Quarterly": 4, "Monthly": 12}


@router.get("/bond-income")
def get_bond_income(account_ids: Optional[str] = Query(None)):
    """Bond interest received (by quarter, split into bonds still held and bonds no longer held), the coupons and
    redemptions still to come from the bonds held, the face value left outstanding as they mature, and every bond's
    transactions. Amounts in EUR: received at the rate of their day, projected at the latest rate."""
    ids = _parse_account_ids(account_ids)
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute(f"""
            SELECT i.Securities_Id, s.Securities_Name, i.Date, i.Action::text, i.Quantity::float,
                   i.Total_Amount_AccCur::float, a.Accounts_Name, s.Coupon_Frequency, i.Accounts_Id,
                   COALESCE((SELECT FX_Rate FROM Historical_FX f WHERE f.Currencies_Id_1 = a.Currencies_Id AND f.Date <= i.Date
                             ORDER BY f.Date DESC LIMIT 1), 1)::float AS fx,
                   i.Description
            FROM Investments i
            JOIN Securities s ON s.Securities_Id = i.Securities_Id
            JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
            WHERE s.Securities_Type = 'Bond' {_acct_clause(ids, "i.Accounts_Id")}
            ORDER BY i.Date
        """)
        tx = cur.fetchall()
        cur.execute(f"""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)
            SELECT s.Securities_Id, s.Securities_Name, SUM(h.Quantity)::float, s.Face_Value::float, s.Coupon_Rate::float,
                   s.Coupon_Frequency, s.Maturity_Date, COALESCE(fx.FX_Rate, 1)::float, c.Currencies_ShortName,
                   SUM(h.Quantity * COALESCE(h.Fifo_Avg_Price, h.Simple_Avg_Price))::float
            FROM Holdings h
            JOIN Securities s ON s.Securities_Id = h.Securities_Id
            JOIN Currencies c ON c.Currencies_Id = s.Currencies_Id
            LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
            WHERE h.Quantity > 0 AND s.Securities_Type = 'Bond' {_acct_clause(ids, "h.Accounts_Id")}
            GROUP BY s.Securities_Id, s.Securities_Name, s.Face_Value, s.Coupon_Rate, s.Coupon_Frequency, s.Maturity_Date, fx.FX_Rate, c.Currencies_ShortName
        """)
        held = cur.fetchall()
        cur.close()

    held_ids = {h[0] for h in held}
    received: dict = {}
    transactions: dict = {}
    lots: dict = {}   # (account, security) -> [quantity, cost] of an 'At Maturity' bond still held
    for sid, name, d, action, qty, amt, acc, freq, acc_id, fx, desc in tx:
        transactions.setdefault(sid, []).append({"date": str(d), "action": action, "quantity": qty, "amount": amt,
                                                 "account": acc, "description": desc})
        income = 0.0
        if action in ("IntInc", "Dividend") and amt:
            income = amt
        elif freq == "At Maturity" and qty:
            # A T-bill or zero-coupon bond pays its income as the discount: redeemed (or sold) for more than it cost.
            lot = lots.setdefault((acc_id, sid), [0.0, 0.0])
            if action in ("Buy", "ShrIn"):
                lot[0] += abs(qty); lot[1] += abs(amt or 0)
            elif action in ("Sell", "ShrOut") and lot[0] > 0:
                q_ = min(abs(qty), lot[0]); cost = lot[1] * q_ / lot[0]
                if action == "Sell":
                    income = abs(amt or 0) * q_ / abs(qty) - cost
                lot[0] -= q_; lot[1] -= cost
        if income:
            q = f"{d.year}-Q{(d.month - 1) // 3 + 1}"
            e = received.setdefault(q, {"quarter": q, "held_eur": 0.0, "prior_eur": 0.0})
            e["held_eur" if sid in held_ids else "prior_eur"] += income * fx

    today = _dt.date.today()
    projected, outstanding = [], []
    for sid, name, qty, face, rate, freq, maturity, fx, ccy, cost in held:
        face_total = (qty or 0) * (face or 0)
        if maturity is None:
            continue
        n = _COUPONS_PER_YEAR.get(freq or "")
        if n and rate:
            coupon = face_total * rate / 100 / n
            k = 0
            while True:   # coupon dates step back from maturity by whole periods
                d = maturity - relativedelta(months=12 // n * k)
                if d <= today:
                    break
                projected.append({"date": str(d), "securities_id": sid, "security": name, "kind": "coupon",
                                  "amount_eur": round(coupon * fx, 2), "amount": round(coupon, 2), "currency": ccy})
                k += 1
        elif freq == "At Maturity" and maturity > today:
            # Income at maturity: the discount (face value less what the position cost), else the yield for the time left.
            disc = face_total - cost if cost and cost < face_total else (face_total * rate / 100 * max(0.0, (maturity - today).days / 365.25) if rate else 0.0)
            if disc > 0:
                projected.append({"date": str(maturity), "securities_id": sid, "security": name, "kind": "coupon",
                                  "amount_eur": round(disc * fx, 2), "amount": round(disc, 2), "currency": ccy})
        if maturity > today:
            projected.append({"date": str(maturity), "securities_id": sid, "security": name, "kind": "redemption",
                              "amount_eur": round(face_total * fx, 2), "amount": round(face_total, 2), "currency": ccy})
        outstanding.append((maturity, face_total * fx))
    projected.sort(key=lambda r: r["date"])
    for q in sorted({f"{r['date'][:4]}-Q{(int(r['date'][5:7]) - 1) // 3 + 1}" for r in projected if r["kind"] == "coupon"}):
        received.setdefault(q, {"quarter": q, "held_eur": 0.0, "prior_eur": 0.0})
    by_q_proj: dict = {}
    for r in projected:
        if r["kind"] == "coupon":
            q = f"{r['date'][:4]}-Q{(int(r['date'][5:7]) - 1) // 3 + 1}"
            by_q_proj[q] = by_q_proj.get(q, 0.0) + r["amount_eur"]
    quarters = [{"quarter": q, "held_eur": round(e["held_eur"], 2), "prior_eur": round(e["prior_eur"], 2),
                 "projected_eur": round(by_q_proj.get(q, 0.0), 2)} for q, e in sorted(received.items())]
    # Face value still outstanding: today, then the day after each maturity.
    steps = [{"date": str(today), "face_eur": round(sum(v for m, v in outstanding if m > today), 2)}]
    for m in sorted({m for m, _ in outstanding if m > today}):
        steps.append({"date": str(m), "face_eur": round(sum(v for mm, v in outstanding if mm > m), 2)})
    return {"quarters": quarters, "projected": projected, "outstanding": steps,
            "transactions": {str(k): v for k, v in transactions.items()}}


_FLOW_GROUPS = {   # account type -> node when grouping by type
    "Cash": "Cash & Bank", "Checking": "Cash & Bank", "Other": "Cash & Bank", "Savings": "Savings",
    "Credit Card": "Credit Cards", "Brokerage": "Investments", "Margin": "Investments", "Other Investment": "Investments",
    "Pension": "Pension", "Loan": "Loans", "Liability": "Loans", "Real Estate": "Property & Assets",
    "Vehicle": "Property & Assets", "Asset": "Property & Assets",
}


@router.get("/funds-flow")
def get_funds_flow(start_date: str = Query(...), end_date: str = Query(...), group: str = Query("type"),
                   max_categories: int = Query(10)):
    """Where money came from, which accounts it went through and where it went, between two dates: income by category into the
    accounts, transfers between them, and spending by category out of them, in EUR at each day's rate. Accounts are grouped by
    type, by institution or shown one by one (group = type | institution | account); transfers within one group are counted apart."""
    with get_db() as conn:
        cur = conn.cursor()
        fx = """COALESCE((SELECT FX_Rate FROM Historical_FX f WHERE f.Currencies_Id_1 = a.Currencies_Id AND f.Date <= {d}
                          ORDER BY f.Date DESC LIMIT 1), 1)::float"""
        cur.execute(f"""
            SELECT a.Accounts_Id, a.Accounts_Name, a.Accounts_Type::text, COALESCE(i.Institutions_Name, 'No institution')
            FROM Accounts a LEFT JOIN Institutions i ON i.Institutions_Id = a.Institutions_Id
            WHERE TRUE {scope_sql('a.Accounts_Id')}
        """)
        accts = {r[0]: r[1:] for r in cur.fetchall()}
        # Income and spending: the category splits of every transaction that is not a transfer, netted per category and account
        # (a refund lowers that category's spending instead of showing as income).
        cur.execute(f"""
            SELECT t.Accounts_Id, COALESCE(pc.Categories_Name, c.Categories_Name), c.Categories_Type::text,
                   SUM(s.Amount * {fx.format(d='t.Date')})::float
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
            LEFT JOIN Categories c ON c.Categories_Id = s.Categories_Id
            LEFT JOIN Categories pc ON pc.Categories_Id = c.Categories_Id_Parent
            WHERE t.Is_Draft = FALSE AND t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL
              AND t.Date BETWEEN %(s)s AND %(e)s {scope_sql('t.Accounts_Id')}
            GROUP BY 1, 2, 3
        """, {"s": start_date, "e": end_date})
        cat_rows = cur.fetchall()
        # Transfers: the outgoing leg of each (or the only leg, when the other side is an investment account:
        # money coming back from one has an incoming leg only, with or without a transfer number).
        cur.execute(f"""
            SELECT t.Accounts_Id, t.Accounts_Id_Target, SUM(-t.Total_Amount * {fx.format(d='t.Date')})::float
            FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            WHERE t.Is_Draft = FALSE AND t.Accounts_Id_Target IS NOT NULL AND t.Total_Amount < 0
              AND t.Date BETWEEN %(s)s AND %(e)s {scope_sql('t.Accounts_Id')}
            GROUP BY 1, 2
            UNION ALL
            SELECT t.Accounts_Id_Target, t.Accounts_Id, SUM(t.Total_Amount * {fx.format(d='t.Date')})::float
            FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            WHERE t.Is_Draft = FALSE AND t.Accounts_Id_Target IS NOT NULL AND t.Total_Amount > 0
              AND NOT EXISTS (SELECT 1 FROM Transactions o WHERE o.Transfers_Id = t.Transfers_Id AND o.Transactions_Id <> t.Transactions_Id
                              AND NOT o.Is_Draft AND o.Total_Amount < 0)
              AND t.Date BETWEEN %(s)s AND %(e)s {scope_sql('t.Accounts_Id')}
            GROUP BY 1, 2
        """, {"s": start_date, "e": end_date})
        transfer_rows = cur.fetchall()
        # Income and costs earned inside investment accounts.
        cur.execute(f"""
            SELECT i.Accounts_Id, CASE WHEN i.Action = 'MiscExp' THEN 'Investment costs' ELSE 'Investment income' END,
                   SUM(i.Total_Amount_AccCur * {fx.format(d='i.Date')})::float
            FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
            WHERE i.Action IN ('Dividend', 'IntInc', 'MiscInc', 'MiscExp') AND i.Date BETWEEN %(s)s AND %(e)s
              {scope_sql('i.Accounts_Id')}
            GROUP BY 1, 2
        """, {"s": start_date, "e": end_date})
        inv_rows = cur.fetchall()
        # Money paid into or out of an investment or pension account that has no transaction in another account; and the part of a transaction without a category line.
        cur.execute(f"""
            SELECT i.Accounts_Id, SUM(CASE WHEN i.Action = 'CashIn' THEN 1 ELSE -1 END * ABS(i.Total_Amount_AccCur) * {fx.format(d='i.Date')})::float
            FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
            WHERE i.Action IN ('CashIn', 'CashOut') AND i.Transfers_Id IS NULL AND i.Date BETWEEN %(s)s AND %(e)s {scope_sql('i.Accounts_Id')}
            GROUP BY 1, i.Action
            UNION ALL
            SELECT t.Accounts_Id, SUM((t.Total_Amount - COALESCE(x.Amount, 0)) * {fx.format(d='t.Date')})::float
            FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN LATERAL (SELECT SUM(s.Amount) AS Amount FROM Splits s WHERE s.Transactions_Id = t.Transactions_Id) x ON TRUE
            WHERE t.Is_Draft = FALSE AND t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL
              AND t.Date BETWEEN %(s)s AND %(e)s {scope_sql('t.Accounts_Id')}
            GROUP BY 1
        """, {"s": start_date, "e": end_date})
        other_rows = cur.fetchall()
        cur.close()

    def node(acc_id):
        a = accts.get(acc_id)
        if not a:
            return None
        if group == "account":
            return a[0]
        if group == "institution":
            return a[2]
        return _FLOW_GROUPS.get(a[1], "Other accounts")

    income, spend, transfers, moved = {}, {}, {}, {}
    by_cat: dict = {}
    internal = 0.0
    # A category counts on the side its type says (an expense category's refunds lower its spending); an uncategorized amount by its sign.
    for acc, cat, ctype, amt in cat_rows:
        n = node(acc)
        if n is None or not amt:
            continue
        if cat and cat.startswith("_"):   # Quicken's built-in categories (_IntInc, _DivInc, …)
            cat = {"_IntInc": "Interest", "_DivInc": "Dividends"}.get(cat, cat.lstrip("_"))
        kind = (ctype or "").lower()
        if not cat:
            side = "income" if amt > 0 else "spending"
        else:
            side = "income" if kind in ("income", "dividend", "interest") else "moved" if kind in ("transfer", "trading", "investment") else "spending"
        by_cat[(side, n, cat)] = by_cat.get((side, n, cat), 0.0) + amt
    refunds = given_back = 0.0
    for (side, n, cat), amt in by_cat.items():
        if side == "moved":                       # the user's own money under a category that is neither income nor spending, such as a pension paid out
            k = (cat, n, "moved_in") if amt > 0 else (n, cat, "moved_out"); moved[k] = moved.get(k, 0.0) + abs(amt)
        elif side == "income":
            if amt >= 0:
                k = (cat or "Uncategorized income", n); income[k] = income.get(k, 0.0) + amt
            else:                                 # more given back than received: drawn the other way, and taken off the income
                given_back -= amt; k = (n, "Income given back", "moved_out"); moved[k] = moved.get(k, 0.0) - amt
        elif amt <= 0:
            k = (n, cat or "Uncategorized spending"); spend[k] = spend.get(k, 0.0) - amt
        else:                                     # more refunded than spent
            refunds += amt; k = ("Refunds", n, "moved_in"); moved[k] = moved.get(k, 0.0) + amt
    for acc, amt in other_rows:
        n = node(acc)
        if n is None or not amt or abs(amt) < 0.005:
            continue
        k = ("Other money in", n, "moved_in") if amt > 0 else (n, "Other money out", "moved_out")
        moved[k] = moved.get(k, 0.0) + abs(amt)
    for acc, inv_kind, amt in inv_rows:
        n = node(acc)
        if n is None or not amt:
            continue
        if inv_kind == "Investment income" and amt > 0:
            income[(inv_kind, n)] = income.get((inv_kind, n), 0.0) + amt
        else:
            spend[(n, "Investment costs")] = spend.get((n, "Investment costs"), 0.0) + abs(amt)
    for src, dst, amt in transfer_rows:
        a, b = node(src), node(dst)
        if a is None or b is None or not amt:
            continue
        if a == b:
            internal += amt
        else:
            transfers[(a, b)] = transfers.get((a, b), 0.0) + amt

    def top(d: dict, idx: int, other: str) -> dict:
        tot: dict = {}
        for k, v in d.items():
            tot[k[idx]] = tot.get(k[idx], 0.0) + v
        keep = set(sorted(tot, key=tot.get, reverse=True)[:max(3, max_categories)])
        out: dict = {}
        for k, v in d.items():
            kk = k if k[idx] in keep else ((other, k[1]) if idx == 0 else (k[0], other))
            out[kk] = out.get(kk, 0.0) + v
        return out

    income = top(income, 0, "Other income")
    spend = top(spend, 1, "Other spending")
    links = ([{"source": s, "target": t, "value": round(v, 2), "kind": "income"} for (s, t), v in income.items() if v >= 0.5] +
             [{"source": s, "target": t, "value": round(v, 2), "kind": "transfer"} for (s, t), v in transfers.items() if v >= 0.5] +
             [{"source": s, "target": t, "value": round(v, 2), "kind": "spending"} for (s, t), v in spend.items() if v >= 0.5] +
             [{"source": s, "target": t, "value": round(v, 2), "kind": k} for (s, t, k), v in moved.items() if v >= 0.5])
    total_in, total_out = sum(income.values()) - given_back, sum(spend.values()) - refunds
    return {"links": links, "income_total": round(total_in, 2), "spending_total": round(total_out, 2),
            "net": round(total_in - total_out, 2), "internal_transfers": round(internal, 2),
            "income_nodes": sorted({k[0] for k in income}), "spending_nodes": sorted({k[1] for k in spend})}


def _parse_account_ids(account_ids: Optional[str], scoped: bool = True) -> Optional[list]:
    """The accounts a report covers: those asked for (comma-separated Accounts_Id), or None for all of them. For a restricted user the list is always held to
    their own accounts — when they ask for none, it is all of theirs — so every report built on it is scoped without further ado. `scoped=False` is for a list that
    only *removes* accounts (an exclusion list), where narrowing to the user's accounts would turn 'none' into 'all'."""
    ids = [int(x) for x in account_ids.split(",") if x.strip()] if account_ids else None
    ids = ids or None
    return narrow_ids(ids) if scoped else ids


def _acct_clause(account_ids: Optional[list], col: str = "h.Accounts_Id") -> str:
    if not account_ids:
        return ""
    ids_sql = ",".join(str(i) for i in account_ids)
    return f" AND {col} IN ({ids_sql})"


# ── Point-in-time holdings/prices/cash — shared by the X-Ray (Portfolio Analysis)
# endpoints' "compare vs a past date" support ────────────────────────────────────
# There's no historical snapshot table for Holdings (it's a live-only cache, one
# row per position, overwritten as trades happen) or for Fund_Composition (sector
# weights/asset mix/bond ratings/category/expense ratio — one row per security,
# always "as of today"). So a past date can only ever make the *holdings quantity
# and price/FX* side of these breakdowns point-in-time; fund composition stays
# current, the same approximation the "live" view already makes for today. This
# mirrors the replay-from-Investments-ledger technique /holdings-snapshot already
# uses for Detail Analysis's own "As of date", and the "current balance minus
# transactions after the date" technique /net-worth-report already uses for
# Cash/Checking/Savings/Credit Card accounts.
def _pit_ctes(as_of: Optional[str]) -> tuple[str, str, str]:
    """(fx_cte, prices_cte, h_src_cte) text for the WITH clause — h_src exposes
    (Securities_Id, Accounts_Id, Quantity) either from the live Holdings table
    (as_of=None) or replayed from Investments up to as_of. Bind %(as_of)s via
    params={'as_of': as_of} when as_of is given."""
    if not as_of:
        return (
            "fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC)",
            "prices AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices ORDER BY Securities_Id, Date DESC)",
            "h_src AS (SELECT Securities_Id, Accounts_Id, Quantity FROM Holdings)",
        )
    return (
        "fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX WHERE Date <= %(as_of)s ORDER BY Currencies_Id_1, Date DESC)",
        f"prices AS ({prices_at('%(as_of)s::date')})",
        """h_src AS (
            SELECT Securities_Id, Accounts_Id,
                   SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                            WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END) AS Quantity
            FROM Investments
            WHERE Date <= %(as_of)s
            GROUP BY Securities_Id, Accounts_Id
            HAVING SUM(CASE WHEN Action IN ('Buy','Reinvest','ShrIn') THEN Quantity
                             WHEN Action IN ('Sell','ShrOut') THEN -Quantity ELSE 0 END) > 0.00000001
        )""",
    )


def _pit_cash_balance_expr(as_of: Optional[str]) -> str:
    """SQL expression (referencing alias `a` for Accounts) for a cash-like account's
    balance as of a date — its current balance minus every transaction posted after
    that date — or the live balance when as_of is None."""
    if not as_of:
        return "a.Accounts_Balance"
    return """(a.Accounts_Balance - COALESCE((
        SELECT SUM(Total_Amount) FROM Transactions WHERE Accounts_Id = a.Accounts_Id AND Date > %(as_of)s AND NOT COALESCE(Is_Draft, FALSE)
    ), 0))"""


# ── Portfolio Presets ───────────────────────────────────────────────────────────
# Report_Scope keeps each report section's preset names in their own namespace
# ('inv_performance' | 'net_worth' | 'inv_positions') — see the ALTER TABLE in
# database/connection.py's _run_startup_migrations for how an existing table
# (created before Report_Scope existed) gets upgraded.
_PRESETS_READY = False


def _ensure_presets_table(cur):
    cur.execute("""
        CREATE TABLE IF NOT EXISTS Portfolio_Presets (
            Preset_Id    SERIAL PRIMARY KEY,
            Report_Scope VARCHAR(32) NOT NULL DEFAULT 'inv_performance',
            Preset_Name  VARCHAR(100) NOT NULL,
            Account_Ids  INTEGER[] NOT NULL DEFAULT '{}',
            Created_At   TIMESTAMP DEFAULT NOW(),
            Updated_At   TIMESTAMP DEFAULT NOW()
        )
    """)
    global _PRESETS_READY
    if not _PRESETS_READY:
        # a preset is the household's (an admin's: no owner) or a restricted user's own, and the same name can be used by each of them
        cur.execute("ALTER TABLE Portfolio_Presets ADD COLUMN IF NOT EXISTS Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE")
        cur.execute("ALTER TABLE Portfolio_Presets DROP CONSTRAINT IF EXISTS portfolio_presets_report_scope_preset_name_key")
        cur.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_portfolio_presets_owner ON Portfolio_Presets (Report_Scope, Preset_Name, (COALESCE(Owner_Users_Id, 0)))")
        _PRESETS_READY = True


@router.get("/portfolio-presets")
def get_portfolio_presets(report_scope: str = Query("inv_performance")):
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_presets_table(cur)
        conn.commit()
        df = pd.read_sql("""
            SELECT Preset_Id AS preset_id, Preset_Name AS preset_name, Account_Ids AS account_ids
            FROM Portfolio_Presets WHERE Report_Scope = %(report_scope)s AND Owner_Users_Id IS NOT DISTINCT FROM %(owner)s ORDER BY Preset_Name
        """, conn, params={"report_scope": report_scope, "owner": owner_now()})
        rows = _df_to_list(df)
        mine = scope_now()
        if mine is not None:           # a restricted user sees only their own presets, and of those only what is still made of their accounts
            rows = [r for r in rows if r.get("account_ids") and set(r["account_ids"]) <= set(mine)]
        return rows
    finally:
        conn.close()


@router.post("/portfolio-presets")
def upsert_portfolio_preset(data: dict):
    name = (data.get("name") or "").strip()
    account_ids = data.get("account_ids") or []
    report_scope = data.get("report_scope") or "inv_performance"
    if not name:
        raise HTTPException(400, "Preset name is required")
    mine = scope_now()
    if mine is not None and not set(int(a) for a in account_ids) <= set(mine):
        raise HTTPException(403, "That account is not one of yours")
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_presets_table(cur)
        cur.execute("""
            INSERT INTO Portfolio_Presets (Report_Scope, Preset_Name, Account_Ids, Owner_Users_Id, Updated_At)
            VALUES (%s, %s, %s, %s, NOW())
            ON CONFLICT (Report_Scope, Preset_Name, (COALESCE(Owner_Users_Id, 0))) DO UPDATE
                SET Account_Ids = EXCLUDED.Account_Ids, Updated_At = NOW()
        """, (report_scope, name, account_ids, owner_now()))
        conn.commit()
        return {"saved": name}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# The reports that offer the presets of a scope each remember their own choice, by the preset's name (usePersist preset_sel_…)
_PRESET_CHOICES = {"net_worth": ("net_worth", "year_review", "inv_tax", "retirement")}


@router.put("/portfolio-presets/{preset_id}")
def rename_portfolio_preset(preset_id: int, data: dict):
    """Give a preset another name. The reports it is chosen in keep it, and so do its Year in Review summaries."""
    name = str(data.get("name") or "").strip()
    if not name or name == "Full Portfolio":
        raise HTTPException(400, "Enter a name (not 'Full Portfolio')")
    if len(name) > 100:
        raise HTTPException(400, "A preset name can have up to 100 characters")
    from psycopg2.errors import UniqueViolation
    owner = owner_now()
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_presets_table(cur)
        cur.execute("SELECT Preset_Name, Report_Scope FROM Portfolio_Presets WHERE Preset_Id = %s AND Owner_Users_Id IS NOT DISTINCT FROM %s FOR UPDATE",
                    (preset_id, owner))
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "That preset no longer exists")
        old, scope = row
        keys = [f"preset_sel_{k}" for k in _PRESET_CHOICES.get(scope, (scope,))]
        if name != old:
            try:
                cur.execute("UPDATE Portfolio_Presets SET Preset_Name = %s, Updated_At = NOW() WHERE Preset_Id = %s", (name, preset_id))
            except UniqueViolation:
                raise HTTPException(409, f"There is already a preset named '{name}'")
            if scope == "net_worth":
                from ai.annual_summary import preset_renamed
                cur.execute("SELECT to_regclass('ai_annual_summaries')")
                if cur.fetchone()[0]:
                    preset_renamed(cur, preset_id, old, name)
            # whoever uses this preset: its owner, or for the household's the admins and the read-only users who see the household's
            who = ("Users_Id = %s" if owner is not None else
                   "(Users_Id IS NULL OR Users_Id IN (SELECT Users_Id FROM Users WHERE Role = 'admin' OR (Role = 'readonly' AND Shares_Household)))")
            cur.execute(f"UPDATE User_Preferences SET Pref_Value = to_jsonb(%s::text), Updated_At = NOW() WHERE Pref_Key = ANY(%s) AND Pref_Value = to_jsonb(%s::text) AND {who}",
                        (name, keys, old, *([owner] if owner is not None else [])))
        conn.commit()
        return {"preset_id": preset_id, "name": name, "old_name": old, "choices": keys}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


@router.delete("/portfolio-presets/{preset_id}")
def delete_portfolio_preset(preset_id: int):
    conn = get_connection()
    try:
        cur = conn.cursor()
        _ensure_presets_table(cur)
        cur.execute("DELETE FROM Portfolio_Presets WHERE Preset_Id = %s AND Owner_Users_Id IS NOT DISTINCT FROM %s", (preset_id, owner_now()))
        conn.commit()
        return {"deleted": preset_id}
    except Exception as e:
        conn.rollback()
        raise HTTPException(500, str(e))
    finally:
        conn.close()


# ── Benchmark comparison ───────────────────────────────────────────────────────
def _account_weighted_index(conn, acct_ids: Optional[list], lookback_days: int, total_return: bool = False) -> Optional["pd.Series"]:
    """A daily-linked return index for the given account scope, indexed to 100 at the
    first day it has a holding — reconstructed from the ACTUAL securities held on each
    day (replayed from Investments transactions, not today's holdings extrapolated
    backward), each priced with its own daily quote forward-filled across non-trading
    days or a temporary gap (so a missing quote falls back to the latest one available,
    same convention _normalize_to_port already uses to line comparison series up).

    Each day's return is computed from the PRIOR day's quantities priced on both days —
    r(t) = Σ qty(t-1)·(price(t) - price(t-1)) / Σ |qty(t-1)|·price(t-1) — which is what keeps that day's
    own buys/sells out of the return itself: a security bought today only starts
    contributing to tomorrow's return (today's purchase is capital added, not
    performance), and one sold today still earns full credit for today's price move
    before dropping out of tomorrow's basis. This is the standard daily-linked TWR
    construction, and — because it uses whatever was actually held on each past day
    rather than today's holdings — also naturally includes a security's real price
    history for the period you actually held it, even if you've since sold out of it
    entirely (the old "today's Holdings, weights held constant" approximation dropped a
    sold position from the whole index, including the years you did hold it).

    Transactions are replayed from the account's FULL history regardless of
    lookback_days — only the resulting quantity series, and the price fetch below, are
    scoped to the window. Filtering transactions to the window itself would see only
    a sell for a position opened before it (and hold-with-no-trade positions wouldn't
    show up in the window at all), understating quantity or driving it negative for the
    days it's still actually held — which, multiplied against that day's price, is what
    produced a spurious four-digit-percent one-day swing on real data before this fix.

    total_return=True adds the distributions back (Securities_Dividends): a security's amount per share on its ex-date is added to that
    day's price in the numerator, for the quantity held the day before — the distribution is reinvested at the ex-date close, as in a
    total-return index, so a distributing fund and an accumulating one are on the same footing. The number of distributions counted is left
    on the result's .attrs['distributions']."""
    from datetime import date as _date, timedelta
    tx_clause = _acct_clause(acct_ids, "i.Accounts_Id")
    tx_df = pd.read_sql(f"""
        SELECT i.Date::date AS date, s.Securities_Name AS ticker, i.Action AS action, i.Quantity AS quantity
        FROM Investments i
        JOIN Securities s ON s.Securities_Id = i.Securities_Id
        WHERE i.Action IN ('Buy','Sell','Reinvest','ShrIn','ShrOut'){tx_clause}
        ORDER BY i.Date
    """, conn)
    if tx_df.empty:
        return None

    prices_df = pd.read_sql(f"""
        WITH txsec AS (
            SELECT DISTINCT i.Securities_Id, s.Securities_Name AS ticker
            FROM Investments i
            JOIN Securities s ON s.Securities_Id = i.Securities_Id
            WHERE i.Action IN ('Buy','Sell','Reinvest','ShrIn','ShrOut'){tx_clause}
        ),
        price_counts AS (
            SELECT hp.Securities_Id FROM Historical_Prices hp
            JOIN txsec ON txsec.Securities_Id = hp.Securities_Id
            GROUP BY hp.Securities_Id HAVING COUNT(*) >= 30
        ),
        window_start AS (SELECT (CURRENT_DATE - (%(lb)s || ' days')::INTERVAL)::date AS d),
        window_prices AS (
            SELECT hp.Securities_Id, hp.Date, hp.Close
            FROM Historical_Prices hp
            JOIN price_counts pc ON pc.Securities_Id = hp.Securities_Id
            WHERE hp.Date >= (SELECT d FROM window_start)
        ),
        -- Last known price strictly before the window, one per security — seeds the
        -- ffill below for anything quoted too infrequently to have a point right at the
        -- window's start (e.g. a bond priced every few months). Without this, such a
        -- security has no price at all until its next quote happens to land inside the
        -- window, at which point it silently contributes $0 (not "unknown") to the
        -- prior day's basis — a real position materializing "from nowhere" produces a
        -- spurious multi-hundred-percent one-day return, same failure mode as the
        -- negative-quantity bug above, different root cause.
        carry_in AS (
            SELECT DISTINCT ON (hp.Securities_Id) hp.Securities_Id, hp.Date, hp.Close
            FROM Historical_Prices hp
            JOIN price_counts pc ON pc.Securities_Id = hp.Securities_Id
            WHERE hp.Date < (SELECT d FROM window_start)
            ORDER BY hp.Securities_Id, hp.Date DESC
        )
        SELECT p.Date AS date, txsec.ticker AS ticker, p.Close AS close
        FROM (SELECT * FROM window_prices UNION ALL SELECT * FROM carry_in) p
        JOIN txsec ON txsec.Securities_Id = p.Securities_Id
        ORDER BY p.Date
    """, conn, params={"lb": lookback_days})
    if prices_df.empty:
        return None

    prices_df["date"] = pd.to_datetime(prices_df["date"])
    # Prices and quantities on one basis, today's shares: the prices that do not include a split are divided by its ratio, and the
    # quantities held before any split multiplied by it — otherwise the day of the split looks like a gain or a loss.
    splits = pd.read_sql(f"""SELECT s.Securities_Name AS ticker, ps.Effective_Date AS eff, ps.ratio::float AS ratio, ps.Raw_Until AS raw_until
                             FROM ({PRICE_SPLITS}) ps JOIN Securities s ON s.Securities_Id = ps.Securities_Id""", conn)
    splits = splits[splits["ticker"].isin(prices_df["ticker"].unique())]
    for sp in splits[splits["raw_until"] > _date(1900, 1, 1)].itertuples():
        as_quoted = (prices_df["ticker"] == sp.ticker) & (prices_df["date"] < pd.Timestamp(sp.eff)) & (prices_df["date"] <= pd.Timestamp(sp.raw_until))
        prices_df.loc[as_quoted, "close"] /= sp.ratio
    price_wide_seeded = prices_df.pivot_table(index="date", columns="ticker", values="close", aggfunc="mean").sort_index()
    # Forward-fill across the seeded range (which can start earlier than the requested
    # window, per the carry-in rows above), THEN trim back to the real window — so a
    # thinly-quoted security's stale seed price is used to correctly value day 1 of the
    # window, without that seed's own (possibly much earlier) date leaking into the
    # displayed range.
    window_start_ts = pd.Timestamp(_date.today() - timedelta(days=lookback_days))
    price_ffill = price_wide_seeded.ffill()
    price_ffill = price_ffill[price_ffill.index >= window_start_ts]
    price_wide = price_wide_seeded[price_wide_seeded.index >= window_start_ts]

    tx_df["date"] = pd.to_datetime(tx_df["date"])
    tx_df["delta"] = tx_df.apply(
        lambda r: r["quantity"] if r["action"] in ("Buy", "Reinvest", "ShrIn") else -r["quantity"], axis=1,
    )
    qty_changes = tx_df.pivot_table(index="date", columns="ticker", values="delta", aggfunc="sum")

    # Securities below the price_counts >= 30 threshold above (too little price history
    # to chart day-to-day) can't be priced through the window — excluded the same way
    # the old approximation excluded thinly-covered securities.
    common = price_wide.columns.intersection(qty_changes.columns)
    if len(common) == 0:
        return None
    price_wide = price_wide[common]
    price_ffill = price_ffill[common]
    qty_changes = qty_changes[common]

    # Cumulative quantity as of each transaction date, then forward-filled onto the
    # price calendar — a holding's quantity is unchanged between trades, exactly like
    # the real portfolio's. Reindexed onto the UNION of both calendars first so a trade
    # landing on a day with no price quote (e.g. a weekend settlement) still ffills
    # correctly onto the next priced day, rather than being silently dropped.
    qty_cum = qty_changes.cumsum()
    full_idx = price_wide.index.union(qty_cum.index).sort_values()
    qty_daily = qty_cum.reindex(full_idx).ffill().reindex(price_wide.index).fillna(0)
    for sp in splits.itertuples():
        if sp.ticker in qty_daily.columns:
            qty_daily.loc[qty_daily.index < pd.Timestamp(sp.eff), sp.ticker] *= sp.ratio

    prior_qty = qty_daily.shift(1)
    div_wide = None
    if total_return:
        div_wide, _n = _distributions_wide(conn, list(common), price_ffill.index)
    value_at_prior_qty_today = (prior_qty * (price_ffill + div_wide if div_wide is not None else price_ffill)).sum(axis=1)
    value_at_prior_qty_yesterday = (prior_qty * price_ffill.shift(1)).sum(axis=1)
    # Measured against everything at risk, short positions included at their size: longs less shorts can be close to zero, which
    # would turn a small move into a return of hundreds of percent. Without short positions it is simply the value held.
    at_risk = (prior_qty.abs() * price_ffill.shift(1)).sum(axis=1)
    port_ret = ((value_at_prior_qty_today - value_at_prior_qty_yesterday) / at_risk.where(at_risk > 0)).fillna(0)

    # First valid day is the one right after quantities first become nonzero (i.e. the
    # day following the account's very first purchase in this window) — everything
    # before that has no holding at all, not a 0% return.
    has_basis = prior_qty.abs().sum(axis=1) > 0
    if not has_basis.any():
        return None
    port_ret = port_ret[port_ret.index >= has_basis.idxmax()]
    port_ret.iloc[0] = 0

    out = (1 + port_ret).cumprod() * 100
    if div_wide is not None:                       # only the distributions that fell on a day the account held the security
        held = (prior_qty > 0).reindex(div_wide.index).fillna(False)
        out = out.copy()
        out.attrs["distributions"] = int(((div_wide > 0) & held).to_numpy().sum())
    return out


def _distributions_wide(conn, tickers: list, index):
    """Amount per share of every distribution (Securities_Dividends) of the given securities (by name), laid on the price calendar `index`:
    each lands on the first priced day on or after its ex-date, none before the second day of the window. -> (DataFrame, count)"""
    out = pd.DataFrame(0.0, index=index, columns=tickers)
    if len(index) < 2 or not tickers:
        return out, 0
    df = pd.read_sql("""
        SELECT s.Securities_Name AS ticker, d.Ex_Date AS ex_date, d.Amount AS amount
        FROM Securities_Dividends d JOIN Securities s ON s.Securities_Id = d.Securities_Id
        WHERE s.Securities_Name IN %(t)s AND d.Ex_Date > %(from)s AND d.Amount > 0
    """, conn, params={"t": tuple(tickers), "from": index[0].date()})
    n = 0
    for r in df.itertuples():
        pos = index.searchsorted(pd.Timestamp(r.ex_date))
        if 0 < pos < len(index):
            out.iloc[pos, out.columns.get_loc(r.ticker)] += float(r.amount)
            n += 1
    return out, n


def _total_return_close(close: "pd.Series", divs: "pd.DataFrame") -> tuple:
    """A price series turned into a total-return one: each distribution (columns ex_date, amount) is added to the price on its ex-date
    (first priced day on or after it) and reinvested there. The first price is kept as the start, so the result is on the price's own scale.
    -> (series, number of distributions added)"""
    c = close.dropna()
    if len(c) < 2 or divs is None or divs.empty:
        return close, 0
    extra = pd.Series(0.0, index=c.index)
    n = 0
    for r in divs.itertuples():
        pos = c.index.searchsorted(pd.Timestamp(r.ex_date))
        if 0 < pos < len(c):
            extra.iloc[pos] += float(r.amount)
            n += 1
    ratio = (c + extra) / c.shift(1)
    ratio.iloc[0] = 1.0
    return c.iloc[0] * ratio.cumprod(), n


def _security_distributions(conn, sec_id: int, from_date) -> "pd.DataFrame":
    return pd.read_sql("SELECT Ex_Date AS ex_date, Amount AS amount FROM Securities_Dividends WHERE Securities_Id = %(i)s AND Ex_Date > %(f)s AND Amount > 0 ORDER BY Ex_Date",
                       conn, params={"i": sec_id, "f": from_date})


def _clamp_lookback_to_inception(conn, acct_ids: Optional[list], lookback_days: int) -> int:
    """Caps lookback_days at this account scope's first-ever investment activity —
    _account_weighted_index already has no quantity basis (and so no return) before an
    account's first purchase, so this is now purely a performance guard: without it, a
    long lookback (5Y/All) on a young account still fetches and processes decades of
    Investments/Historical_Prices data it can never use any of."""
    from datetime import date as _date
    clause = _acct_clause(acct_ids, "Accounts_Id")
    row = pd.read_sql(f"SELECT MIN(Date) AS d FROM Investments WHERE 1=1{clause}", conn)
    d = row["d"].iloc[0] if not row.empty else None
    if d is None or pd.isna(d):
        return lookback_days
    inception = d.date() if hasattr(d, 'date') else d
    max_days = (_date.today() - inception).days + 1
    return min(lookback_days, max_days) if max_days > 0 else lookback_days


def _normalize_to_port(idx: "pd.Series", port_index) -> "pd.Series":
    """Reindex a comparison series onto the portfolio's own date index and rescale it to
    start at 100 on the same first date, so every comparison line — regardless of its own
    native price history — is directly overlayable against the portfolio index."""
    s = idx.reindex(port_index).ffill().bfill()
    first = s.iloc[0] if not pd.isna(s.iloc[0]) else (s.dropna().iloc[0] if not s.dropna().empty else None)
    return s / first * 100 if first else pd.Series(index=port_index, dtype=float)


@router.get("/benchmark")
def get_benchmark(
    benchmark_ids: Optional[str] = Query(None),
    compare_account_ids: Optional[str] = Query(None),
    lookback_days: int = Query(252),
    account_ids: Optional[str] = Query(None),
    resample: str = Query("Daily"),
    ytd: bool = Query(False),
    base_securities_id: Optional[int] = Query(None),
    total_return: bool = Query(False),
):
    """Portfolio (weighted avg of holdings) vs any number of comparison series — market
    indexes/securities (benchmark_ids, comma-separated Securities_Id) and/or other
    accounts' own weighted performance (compare_account_ids, comma-separated Accounts_Id,
    each its own line rather than blended together) — all indexed to 100 at the same start
    date. ytd=true overrides lookback_days to "since Jan 1 this year".

    base_securities_id switches the base line from the account-weighted portfolio to a
    single security's own price history instead (Security Detail's Benchmark tab) —
    account_ids is ignored in that mode. Either way the base line is still returned
    under the "portfolio" key for a uniform response shape; base_label says what it
    actually is ("Portfolio" for the account mode, the security's own name otherwise).

    Returns {"base_label", "series": [{"key","label","type"}, ...], "rows": [{"date",
    "portfolio", <key>: value, ...}, ...]} — one row per date, with a dynamically-named
    column per comparison series (rather than a single fixed "benchmark" column) since
    there can now be any number of them.

    total_return=true adds distributions back (the Dividends data, Securities_Dividends) to every line — a security's price series and the
    account lines alike — as if each were reinvested on its ex-date, so a distributing fund is compared with an accumulating one (or with an
    index) on the same footing. Each series says how many distributions were added ("distributions"); a market index has none.
    """
    if ytd:
        from datetime import date as _date
        _today = _date.today()
        lookback_days = (_today - _date(_today.year, 1, 1)).days + 1

    acct_ids = _parse_account_ids(account_ids)
    bench_ids = [b for b in (_parse_account_ids(benchmark_ids) or []) if b != base_securities_id]
    cmp_acct_ids = _parse_account_ids(compare_account_ids, scoped=False)
    if cmp_acct_ids and scope_now() is not None:           # a restricted user compares only their own accounts
        cmp_acct_ids = [i for i in cmp_acct_ids if i in set(scope_now())] or None
    base_dist = None

    with get_db() as conn:
        if base_securities_id:
            sec_row = pd.read_sql(
                "SELECT Securities_Name AS name FROM Securities WHERE Securities_Id = %(id)s",
                conn, params={"id": base_securities_id},
            )
            if sec_row.empty:
                raise HTTPException(404, "Security not found")
            base_label = sec_row["name"].iloc[0]
            base_df = pd.read_sql("""
                SELECT Date AS date, Close AS close FROM Historical_Prices
                WHERE Securities_Id = %(id)s AND Date >= CURRENT_DATE - (%(lb)s || ' days')::INTERVAL
                ORDER BY Date
            """, conn, params={"id": base_securities_id, "lb": lookback_days})
            if base_df.empty:
                return {"base_label": base_label, "series": [], "rows": []}
            base_df["date"] = pd.to_datetime(base_df["date"])
            base_close = base_df.set_index("date")["close"]
            if total_return:
                base_close, base_dist = _total_return_close(base_close, _security_distributions(conn, base_securities_id, base_close.index[0].date()))
            first = base_close.iloc[0] if not pd.isna(base_close.iloc[0]) else (base_close.dropna().iloc[0] if not base_close.dropna().empty else None)
            port_idx = base_close / first * 100 if first else None
            if port_idx is None:
                return {"base_label": base_label, "series": [], "rows": []}
        else:
            base_label = "Portfolio"
            lookback_days = _clamp_lookback_to_inception(conn, acct_ids, lookback_days)
            port_idx = _account_weighted_index(conn, acct_ids, lookback_days, total_return)
            if port_idx is None:
                return {"base_label": base_label, "series": [], "rows": []}
            if total_return:
                base_dist = port_idx.attrs.get("distributions", 0)

        acct_names: dict = {}
        if cmp_acct_ids:
            df = pd.read_sql(
                "SELECT Accounts_Id AS accounts_id, Accounts_Name AS accounts_name FROM Accounts WHERE Accounts_Id IN %(ids)s",
                conn, params={"ids": tuple(cmp_acct_ids)},
            )
            acct_names = dict(zip(df["accounts_id"], df["accounts_name"]))

        sec_names: dict = {}
        if bench_ids:
            df2 = pd.read_sql(
                "SELECT Securities_Id AS securities_id, Securities_Name AS securities_name FROM Securities WHERE Securities_Id IN %(ids)s",
                conn, params={"ids": tuple(bench_ids)},
            )
            sec_names = dict(zip(df2["securities_id"], df2["securities_name"]))

        series_meta: list = []
        raw = {"portfolio": port_idx}                    # every series on its own, before they are lined up

        for aid in (cmp_acct_ids or []):
            idx = _account_weighted_index(conn, [aid], lookback_days, total_return)
            if idx is None:
                continue
            key = f"acct_{aid}"
            raw[key] = idx
            series_meta.append({"key": key, "label": acct_names.get(aid, f"Account {aid}"), "type": "account",
                                "distributions": idx.attrs.get("distributions", 0) if total_return else None})

        for bid in (bench_ids or []):
            bench_df = pd.read_sql("""
                SELECT Date AS date, Close AS close FROM Historical_Prices
                WHERE Securities_Id = %(bid)s AND Date >= CURRENT_DATE - (%(lb)s || ' days')::INTERVAL
                ORDER BY Date
            """, conn, params={"bid": bid, "lb": lookback_days})
            if bench_df.empty:
                continue
            bench_df["date"] = pd.to_datetime(bench_df["date"])
            idx = bench_df.set_index("date")["close"]
            n_dist = None
            if total_return:
                idx, n_dist = _total_return_close(idx, _security_distributions(conn, bid, idx.index[0].date()))
            key = f"idx_{bid}"
            raw[key] = idx
            series_meta.append({"key": key, "label": sec_names.get(bid, f"Security {bid}"), "type": "index", "distributions": n_dist})

    # One common window: it starts on the LATEST first price of any line. A security with a shorter history than the lookback used to be drawn
    # flat at 100 before its first price and then rebased to 100 at that first price, so it was never on the same footing as the others (a fund
    # launched in 2023 read -4.9% against +25.8% for one that had been there all five years). Now every line is rebased to 100 on that common
    # first day, nothing is invented before a price exists, and the response says which line set the start.
    from datetime import date as _date, timedelta as _td
    firsts = {k: v.dropna().index[0] for k, v in raw.items() if not v.dropna().empty}
    common_start = max(firsts.values())
    port_index = port_idx.index[port_idx.index >= common_start]
    if len(port_index) < 2:                               # nothing left to compare over: fall back to the base line's own window
        common_start, port_index = firsts["portfolio"], port_idx.index
    combined = pd.DataFrame(index=port_index)
    for k, v in raw.items():
        aligned = v.reindex(v.index.union(port_index)).ffill().reindex(port_index)
        first = aligned.dropna().iloc[0] if not aligned.dropna().empty else None
        combined[k] = aligned / first * 100 if first else float("nan")
    for m in series_meta:
        m["first_date"] = firsts[m["key"]].strftime("%Y-%m-%d") if m["key"] in firsts else None
    requested_from = _date.today() - _td(days=lookback_days)
    limited_by = None
    if common_start.date() > requested_from + _td(days=7):
        k = max(firsts, key=firsts.get)
        limited_by = base_label if k == "portfolio" else next((m["label"] for m in series_meta if m["key"] == k), None)

    resample_map = {"Daily": None, "Weekly": "W", "Monthly": "ME"}
    freq = resample_map.get(resample)
    if freq:
        combined = combined.resample(freq).last().dropna(how="all")

    rows = []
    for d, row in combined.iterrows():
        entry = {
            "date": d.strftime("%Y-%m-%d"),
            "portfolio": round(float(row["portfolio"]), 4) if not pd.isna(row["portfolio"]) else None,
        }
        for s in series_meta:
            v = row.get(s["key"])
            entry[s["key"]] = round(float(v), 4) if v is not None and not pd.isna(v) else None
        rows.append(entry)

    return {"base_label": base_label, "series": series_meta, "rows": rows, "total_return": total_return, "base_distributions": base_dist,
            "from_date": common_start.strftime("%Y-%m-%d"), "requested_from": requested_from.strftime("%Y-%m-%d"), "limited_by": limited_by}


# ── Correlation matrix ─────────────────────────────────────────────────────────
@router.get("/correlation")
def get_correlation(
    lookback_days: int = Query(252),
    max_holdings: int = Query(20),
    account_ids: Optional[str] = Query(None),
):
    acct_ids = _parse_account_ids(account_ids)
    weights_clause = _acct_clause(acct_ids, "h.Accounts_Id")
    with get_db() as conn:
        weights_df = pd.read_sql(f"""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC),
                 lp  AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices ORDER BY Securities_Id, Date DESC)
            SELECT s.Securities_Name AS ticker,
                   SUM(h.Quantity * COALESCE(lp.Close,0) * CASE WHEN c.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END) AS value_eur
            FROM Holdings h
            JOIN Securities s ON s.Securities_Id=h.Securities_Id
            JOIN Currencies c ON c.Currencies_Id=s.Currencies_Id
            JOIN lp ON lp.Securities_Id=h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
            WHERE h.Quantity > 0{weights_clause}
            GROUP BY s.Securities_Name
            HAVING SUM(h.Quantity * COALESCE(lp.Close,0) * CASE WHEN c.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END) > 0
            ORDER BY value_eur DESC
            LIMIT %(max_h)s
        """, conn, params={"max_h": max_holdings})

        if weights_df.empty:
            return {"tickers": [], "matrix": []}

        tickers = tuple(weights_df["ticker"].tolist())
        prices_df = pd.read_sql("""
            SELECT hp.Date AS date, s.Securities_Name AS ticker, hp.Close AS close
            FROM Historical_Prices hp
            JOIN Securities s ON s.Securities_Id = hp.Securities_Id
            WHERE s.Securities_Name IN %(tickers)s
              AND hp.Date >= CURRENT_DATE - (%(lb)s || ' days')::INTERVAL
            ORDER BY hp.Date
        """, conn, params={"tickers": tickers, "lb": lookback_days})

    if prices_df.empty:
        return {"tickers": [], "matrix": []}

    prices_df["date"] = pd.to_datetime(prices_df["date"])
    wide = prices_df.pivot_table(index="date", columns="ticker", values="close", aggfunc="mean").ffill()
    ret = wide.pct_change().dropna(how="all")
    corr = ret.corr()
    tickers = corr.columns.tolist()
    matrix = [[round(float(v), 4) if not pd.isna(v) else None for v in row] for row in corr.values]
    return {"tickers": tickers, "matrix": matrix}


# ── Monte Carlo projection ──────────────────────────────────────────────────────
@router.get("/monte-carlo")
def get_monte_carlo(
    years_ahead: int = Query(10),
    num_sims: int = Query(500),
    monthly_contrib: float = Query(500.0),
    lookback_days: int = Query(756),
    account_ids: Optional[str] = Query(None),
    initial_value: Optional[float] = Query(None),
    override_return_pct: Optional[float] = Query(None),
    override_vol_pct: Optional[float] = Query(None),
):
    import numpy as np
    acct_ids = _parse_account_ids(account_ids)
    held_clause = _acct_clause(acct_ids, "h.Accounts_Id")

    with get_db() as conn:
        prices_df = pd.read_sql(f"""
            WITH held AS (
                SELECT DISTINCT h.Securities_Id FROM Holdings h WHERE h.Quantity > 0{held_clause}
            ),
            price_counts AS (
                SELECT hp.Securities_Id FROM Historical_Prices hp
                JOIN held ON held.Securities_Id = hp.Securities_Id
                GROUP BY hp.Securities_Id HAVING COUNT(*) >= 30
            )
            SELECT hp.Date AS date, s.Securities_Name AS ticker, hp.Close AS close
            FROM Historical_Prices hp
            JOIN price_counts pc ON pc.Securities_Id = hp.Securities_Id
            JOIN Securities s ON s.Securities_Id = hp.Securities_Id
            WHERE hp.Date >= CURRENT_DATE - (%(lb)s || ' days')::INTERVAL
            ORDER BY hp.Date
        """, conn, params={"lb": lookback_days})

        weights_df = pd.read_sql(f"""
            WITH fx AS (SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1, FX_Rate FROM Historical_FX ORDER BY Currencies_Id_1, Date DESC),
                 lp  AS (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close FROM Historical_Prices ORDER BY Securities_Id, Date DESC)
            SELECT s.Securities_Name AS ticker,
                   SUM(h.Quantity * COALESCE(lp.Close,0) * CASE WHEN c.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END) AS value_eur
            FROM Holdings h
            JOIN Securities s ON s.Securities_Id=h.Securities_Id
            JOIN Currencies c ON c.Currencies_Id=s.Currencies_Id
            JOIN lp ON lp.Securities_Id=h.Securities_Id
            LEFT JOIN fx ON fx.Currencies_Id_1=s.Currencies_Id
            WHERE h.Quantity > 0{held_clause}
            GROUP BY s.Securities_Name
            HAVING SUM(h.Quantity * COALESCE(lp.Close,0) * CASE WHEN c.Currencies_ShortName='EUR' THEN 1 ELSE COALESCE(fx.FX_Rate,1) END) > 0
        """, conn)

    current_value = float(weights_df["value_eur"].sum()) if not weights_df.empty else 0.0
    init_val = initial_value if initial_value is not None else current_value

    ann_return = None
    ann_vol = None
    if not prices_df.empty and not weights_df.empty:
        prices_df["date"] = pd.to_datetime(prices_df["date"])
        wide = prices_df.pivot_table(index="date", columns="ticker", values="close", aggfunc="mean")
        total = weights_df["value_eur"].sum()
        weights_df["weight"] = weights_df["value_eur"] / total
        w = weights_df.set_index("ticker")["weight"]
        common = wide.columns.intersection(w.index)
        wide = wide[common]
        w = w[common]
        if w.sum() > 0:
            w = w / w.sum()
            ret = wide.ffill().pct_change().dropna(how="all").fillna(0)
            port_ret = ret.dot(w)
            if len(port_ret) > 5:
                ann_return = float(port_ret.mean() * 252)
                ann_vol = float(port_ret.std() * np.sqrt(252))

    if ann_return is None:
        ann_return, ann_vol = 0.06, 0.12

    used_return = (override_return_pct / 100) if override_return_pct is not None else ann_return
    used_vol = (override_vol_pct / 100) if override_vol_pct is not None else ann_vol

    n_steps = max(1, years_ahead * 12)
    monthly_mean = (1 + used_return) ** (1 / 12) - 1
    monthly_vol = used_vol / np.sqrt(12)

    rng = np.random.default_rng(42)
    sim_returns = rng.normal(monthly_mean, monthly_vol, size=(num_sims, n_steps))
    paths = np.zeros((num_sims, n_steps + 1))
    paths[:, 0] = init_val
    for t in range(1, n_steps + 1):
        paths[:, t] = paths[:, t - 1] * (1 + sim_returns[:, t - 1]) + monthly_contrib

    p10 = np.percentile(paths, 10, axis=0)
    p50 = np.percentile(paths, 50, axis=0)
    p90 = np.percentile(paths, 90, axis=0)

    chart = [{"month": m, "p10": round(float(p10[m]), 2), "p50": round(float(p50[m]), 2), "p90": round(float(p90[m]), 2)}
             for m in range(n_steps + 1)]

    targets = [50000, 100000, 250000, 500000, 1000000]
    final_vals = paths[:, -1]
    probabilities = [{"target": t, "probability_pct": round(float((final_vals >= t).mean() * 100), 1)} for t in targets]

    return {
        "calibration": {
            "ann_return_pct": round(ann_return * 100, 2),
            "ann_vol_pct": round(ann_vol * 100, 2),
        },
        "used": {
            "ann_return_pct": round(used_return * 100, 2),
            "ann_vol_pct": round(used_vol * 100, 2),
            "initial_value": round(init_val, 2),
        },
        "chart": chart,
        "probabilities": probabilities,
    }


# ── Portfolio Signals (Securities & Portfolio Analysis) ────────────────────────
@router.get("/portfolio-signals")
def get_portfolio_signals_endpoint(held_only: bool = Query(False)):
    """Every active security's signals — prices and changes, volatility, Sharpe, moving averages and their direction, trailing stop, analyst
    and fair-value upside, F/Z scores, the Final Signal and the Action verdict. held_only=true limits it to open positions."""
    from database.queries import get_portfolio_signals
    df = get_portfolio_signals(None)
    if df is None or df.empty:
        return []
    if held_only:
        df = df[df["current_qty"].fillna(0).astype(float) > 0]
    rows = _df_to_list(df)
    # Action: the stored, smoothed verdict (database/action_signal.py), worded for held / not held; and sector
    from database.action_signal import action_map, label
    am = action_map()
    with get_db() as conn:
        meta = pd.read_sql("SELECT Securities_Id AS sid, Securities_Type::text AS stype, Sector AS sector FROM Securities", conn)
    meta_by = {int(r.sid): r for r in meta.itertuples()}
    for r in rows:
        m = meta_by.get(int(r["securities_id"]))
        r["sector"] = (m.sector if m is not None and isinstance(m.sector, str) else None)
        a = am.get(int(r["securities_id"]))
        held = float(r.get("current_qty") or 0) > 0
        r["action"] = label(a["level"], held) if a else None
        r["action_score"] = a["score"] if a else None
        r["action_why"] = a["why"] if a else ""
    return rows


@router.get("/action-signals")
def get_action_signals_endpoint(held_only: bool = Query(False), action: Optional[str] = Query(None), changed_only: bool = Query(False),
                                types: Optional[str] = Query(None), shortlist: bool = Query(False), min_score: float = Query(6.0), per_sector: int = Query(2)):
    """The Action verdict of every security, compact: name, ticker, held, value, verdict (Add / Hold / Reduce / Sell for positions, Buy / Watch / Avoid
    otherwise), the smoothed score, the reasons behind it, the last move between Reduce / Sell, Hold and Add, and the Final Signal. Held positions
    first, biggest first. held_only=true: open positions only. action: comma-separated verdicts to keep (e.g. "Reduce,Sell").
    changed_only=true: those whose last move between the outer groups has not been dismissed yet (the Dashboard's Action Change alerts).
    types: comma-separated security types to keep (e.g. "Stock,ETF"). shortlist=true: Buy candidates only — not held, verdict Buy, score at least
    min_score (default 6), best first, at most per_sector (default 2) from one sector; of the given types, by default all but indexes, CDs and employee options."""
    from database.action_signal import action_rows, shortlist as _shortlist
    rows = action_rows()
    tset = {t.strip() for t in types.split(",") if t.strip()} if types else None
    if shortlist:
        return _shortlist(rows, min_score, per_sector, tset)
    if tset:
        rows = [r for r in rows if r.get("type") in tset]
    if held_only:
        rows = [r for r in rows if r["held"]]
    if action:
        want = {a.strip().lower() for a in action.split(",") if a.strip()}
        rows = [r for r in rows if (r["action"] or "").lower() in want]
    if changed_only:
        rows = [r for r in rows if r["alert_pending"]]
    return rows


@router.post("/action-backtest")
def start_action_backtest(data: dict):
    """Start a back-test of the Action score against a benchmark (data/action_backtest.py) in the background; returns {job_id}.
    Body: mode ("price" = the price-driven points since 2016, "log" = the daily Action log), scope ("all" | "holdings" | "accounts" | "security"),
    account_ids, securities_id, benchmark_id (omit for the one set under App Settings, 0 = the average of what is tested), start."""
    from data.action_backtest import start_job
    return {"job_id": start_job(data or {})}


@router.get("/action-backtest/{job_id}")
def get_action_backtest(job_id: str):
    """Progress and, when done, the result of a back-test started with POST /action-backtest."""
    from data.action_backtest import job_status
    j = job_status(job_id)
    if j is None:
        raise HTTPException(404, "Unknown or expired back-test")
    return j


@router.get("/action-history")
def get_action_history_endpoint(securities_id: Optional[int] = Query(None), from_date: Optional[str] = Query(None), limit: int = Query(5000)):
    """The daily log of every security's Action (score, raw score, verdict, held, the reasons), newest first — what the score is later tested against.
    One row per security per day since logging began."""
    from database.action_signal import history_rows
    return history_rows(securities_id, from_date, min(max(limit, 1), 50000))


@router.get("/fundamental-scores")
def get_fundamental_scores_endpoint():
    """Piotroski F-Score and Altman Z-Score for stocks with cached financial
    statements — see database/queries.py::get_fundamental_scores for the
    methodology and data/downloaders.py::download_securities_fundamentals for
    where the underlying statements come from (Yahoo Finance, monthly, stocks
    only). Only securities with at least one fiscal year on file are returned —
    the frontend merges this into its existing securities list by securities_id
    and shows a dash for anything unmatched (ETFs/funds/bonds, or a stock Yahoo
    has no statements for)."""
    from database.queries import get_fundamental_scores
    df = get_fundamental_scores()
    if df is None or df.empty:
        return []
    return _df_to_list(df)


# ── Income & Expense Full (Streamlit-equivalent) ───────────────────────────────
@router.get("/income-expense-full")
def get_income_expense_full(
    start_date: str = Query("2024-01-01"),
    end_date: str = Query("2099-12-31"),
    cash_account_types: str = Query("Cash,Checking,Savings,Credit Card,Loan,Real Estate,Vehicle,Asset,Liability,Other"),
    inv_account_types: str = Query("Brokerage,Other Investment,Margin"),
    category_id: Optional[int] = Query(None),
):
    from database.queries import get_income_expense_data
    cash_list = [t.strip() for t in cash_account_types.split(",") if t.strip()]
    inv_list = [t.strip() for t in inv_account_types.split(",") if t.strip()]
    df = get_income_expense_data(start_date, end_date, category_id, cash_list, inv_list)
    if df is None or df.empty:
        return []
    # Normalise column name casing coming from DB
    df.columns = [c.lower() for c in df.columns]
    if "date" in df.columns:
        df["date"] = df["date"].astype(str).str[:10]
    if "month_date" in df.columns:
        df["month_date"] = df["month_date"].astype(str).str[:10]
    return _df_to_list(df)


# ── Custom Reports ─────────────────────────────────────────────────────────────

def _fetch_presets_fresh() -> list:
    """Query Custom_Report_Presets directly — bypasses @st.cache_data on get_custom_report_presets."""
    import json
    from database.queries import _ensure_custom_reports_table
    conn = get_connection()
    try:
        _ensure_custom_reports_table(conn)
        df = pd.read_sql(
            "SELECT Preset_Id AS preset_id, Preset_Name AS preset_name, Config AS config "
            "FROM Custom_Report_Presets WHERE Owner_Users_Id IS NOT DISTINCT FROM %(owner)s ORDER BY Preset_Name",
            conn, params={"owner": owner_now()},
        )
    finally:
        conn.close()
    rows = []
    for _, r in df.iterrows():
        cfg = r["config"]
        if isinstance(cfg, str):
            cfg = json.loads(cfg)
        rows.append({"preset_id": int(r["preset_id"]), "preset_name": r["preset_name"], "config": cfg or {}})
    return rows


@router.get("/custom-report-presets")
def list_custom_report_presets():
    return _fetch_presets_fresh()


@router.post("/custom-report-presets")
def save_custom_report_preset(body: dict):
    import json
    from database.queries import _ensure_custom_reports_table
    name = body.get("preset_name", "").strip()
    if not name:
        raise HTTPException(400, "preset_name is required")
    config = body.get("config", {})
    conn = get_connection()
    try:
        _ensure_custom_reports_table(conn)
        with conn.cursor() as cur:
            cur.execute("""
                INSERT INTO Custom_Report_Presets (Preset_Name, Config, Owner_Users_Id, Updated_At)
                VALUES (%s, %s::jsonb, %s, NOW())
                ON CONFLICT (Preset_Name, (COALESCE(Owner_Users_Id, 0))) DO UPDATE
                    SET Config = EXCLUDED.Config, Updated_At = NOW()
            """, (name, json.dumps(config), owner_now()))
        conn.commit()
    finally:
        conn.close()
    return {"ok": True}


@router.delete("/custom-report-presets/{preset_id}")
def remove_custom_report_preset(preset_id: int):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM Custom_Report_Presets WHERE Preset_Id = %s AND Owner_Users_Id IS NOT DISTINCT FROM %s", (preset_id, owner_now()))
        conn.commit()
    finally:
        conn.close()
    return {"ok": True}


@router.get("/custom-report-filter-data")
def get_custom_report_filter_data():
    """Return all accounts, expense categories, payees and securities for the Custom Report filters."""
    from database.queries import get_all_payees, get_all_securities_for_filter, get_expense_categories
    from database.connection import get_connection as _gc
    conn = _gc()
    try:
        import pandas as _pd
        accounts_df = _pd.read_sql("""
            SELECT a.Accounts_Id AS accounts_id, a.Accounts_Name AS accounts_name
            FROM Accounts a
            WHERE a.Is_Active = TRUE
            ORDER BY a.Accounts_Name
        """, conn)
    finally:
        conn.close()
    payees_df = get_all_payees()
    cats_df   = get_expense_categories()
    secs_df   = get_all_securities_for_filter()
    return {
        "accounts":   _df_to_list(accounts_df),
        "categories": _df_to_list(cats_df),
        "payees":     _df_to_list(payees_df),
        "securities": _df_to_list(secs_df),
    }


@router.post("/custom-report/run")
def run_custom_report(body: dict):
    from database.queries import get_custom_report_data, get_custom_report_investment_data
    date_from        = body["date_from"]
    date_to          = body["date_to"]
    grouping         = body.get("grouping", "month")
    account_ids      = body.get("account_ids") or None
    category_ids     = body.get("category_ids") or None
    payee_names      = body.get("payee_names") or None
    security_ids     = body.get("security_ids") or None
    include_transfers = body.get("include_transfers", False)
    use_account_currency = body.get("use_account_currency", False)
    investment_mode  = body.get("investment_mode", False)

    if investment_mode:
        df = get_custom_report_investment_data(
            date_from, date_to, grouping,
            security_ids=security_ids or [],
            account_ids=account_ids,
            use_account_currency=use_account_currency,
        )
    else:
        df = get_custom_report_data(
            date_from, date_to, grouping,
            account_ids=account_ids,
            category_ids=category_ids,
            payee_names=payee_names,
            security_ids=security_ids,
            include_transfers=include_transfers,
            use_account_currency=use_account_currency,
        )
    return _df_to_list(df)


@router.post("/custom-report/drill-down")
def custom_report_drill_down(body: dict):
    from database.queries import get_custom_report_drill_down
    df = get_custom_report_drill_down(
        body["date_from"], body["date_to"],
        category_path=body.get("category_path"),
        account_ids=body.get("account_ids") or None,
        category_ids=body.get("category_ids") or None,
        payee_names=body.get("payee_names") or None,
        security_ids=body.get("security_ids") or None,
        include_transfers=body.get("include_transfers", False),
        use_account_currency=body.get("use_account_currency", False),
    )
    return _df_to_list(df)


@router.post("/custom-report/investment-drill-down")
def custom_report_investment_drill_down(body: dict):
    from database.queries import get_custom_report_investment_drill_down
    df = get_custom_report_investment_drill_down(
        body["date_from"], body["date_to"],
        security_name=body.get("security_name"),
        account_ids=body.get("account_ids") or None,
        use_account_currency=body.get("use_account_currency", False),
    )
    return _df_to_list(df)


# ── Export to Excel ────────────────────────────────────────────────────────────
# The report page sends every table it shows (frontend/src/lib/exportTable.ts), already typed: a number, a
# number with its decimals {"n": -650, "dp": 2}, a percentage {"p": 0.125, "dp": 1}, a date {"d": "2027-07-15"}, text or null. One sheet per table, the first row bold with
# a filter, frozen below it, columns sized to their content. Nothing is read from the database here: the file holds
# exactly what the user has on screen.
_XL_BAD = set('[]:*?/\\')


@router.post("/export-xlsx")
def export_report_xlsx(payload: dict):
    import io
    from fastapi.responses import StreamingResponse
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    sheets = payload.get('sheets') or []
    if not isinstance(sheets, list) or not sheets:
        raise HTTPException(400, "No tables to export")
    if len(sheets) > 200 or sum(len(s.get('rows') or []) for s in sheets if isinstance(s, dict)) > 500_000:
        raise HTTPException(413, "Too much to export at once")
    date_fmt = {'DD/MM/YYYY': 'dd/mm/yyyy', 'MM/DD/YYYY': 'mm/dd/yyyy'}.get(str(payload.get('date_format')), 'yyyy-mm-dd')

    wb = Workbook()
    wb.remove(wb.active)
    used: set = set()
    head_font, head_fill = Font(bold=True), PatternFill('solid', fgColor='E2E8F0')
    for i, sh in enumerate(sheets):
        if not isinstance(sh, dict):
            continue
        base = ''.join('_' if ch in _XL_BAD else ch for ch in str(sh.get('name') or f'Table {i + 1}')).strip("' ")[:31] or f'Table {i + 1}'
        name, k = base, 2
        while name.lower() in used:
            suffix = f' ({k})'
            name, k = base[:31 - len(suffix)] + suffix, k + 1
        used.add(name.lower())
        ws = wb.create_sheet(name)
        widths: dict = {}
        for r, row in enumerate(sh.get('rows') or [], start=1):
            if not isinstance(row, list):
                continue
            for c, v in enumerate(row, start=1):
                fmt, shown = None, v
                dp = min(int(v.get('dp') or 0), 10) if isinstance(v, dict) and isinstance(v.get('dp'), int) else None
                if isinstance(v, dict) and 'n' in v and isinstance(v['n'], (int, float)):
                    v, fmt, shown = v['n'], '#,##0.' + '0' * (dp or 2), f"{v['n']:,.{dp or 2}f}"
                elif isinstance(v, dict) and 'p' in v and isinstance(v['p'], (int, float)):
                    pd_ = 2 if dp is None else dp
                    v, fmt, shown = v['p'], '0' + ('.' + '0' * pd_ if pd_ else '') + '%', f"{v['p'] * 100:.{pd_}f}%"
                elif isinstance(v, dict) and 'd' in v:
                    try:
                        v, fmt, shown = _dt.date.fromisoformat(str(v['d'])), date_fmt, '00/00/0000'
                    except ValueError:
                        v = shown = str(v['d'])
                elif isinstance(v, bool):
                    v = shown = 'Yes' if v else 'No'
                elif isinstance(v, (int, float)):
                    if isinstance(v, float) and not math.isfinite(v):
                        v = None
                    else:
                        fmt = ('#,##0' if abs(v) >= 10000 else '0') if float(v).is_integer() else '#,##0.00'
                        shown = f'{v:,.2f}'
                elif v is not None:
                    v = shown = str(v)[:32000]
                cell = ws.cell(row=r, column=c, value=v)
                if fmt:
                    cell.number_format = fmt
                if r == 1:
                    cell.font, cell.fill = head_font, head_fill
                if shown is not None:
                    widths[c] = max(widths.get(c, 0), len(str(shown)))
        for c, w in widths.items():
            ws.column_dimensions[get_column_letter(c)].width = min(max(w + 2, 8), 60)
        if ws.max_row > 1:
            ws.freeze_panes = 'A2'
            ws.auto_filter.ref = ws.dimensions
    if not wb.worksheets:
        raise HTTPException(400, "No tables to export")
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(buf, media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                             headers={'Content-Disposition': 'attachment; filename="report.xlsx"'})


# ── Year in Review (ai/annual_summary.py) ─────────────────────────────────────
# The figures are worked out live (and kept for a few minutes); the AI's text is stored with the figures it was written
# from, so the tab can say when late statements, dividends or prices have changed them since — and Re-run AI rewrites it.
# account_ids (an Account Preset, comma-separated) limits everything to those accounts, with its own stored summary.
import threading as _threading
import time as _time

_YR_CACHE: dict[tuple[int, str], tuple[float, dict]] = {}
_YR_CACHE_SECONDS = 300


def _yr_key(account_ids: Optional[str]) -> str:
    from ai.annual_summary import accounts_key
    try:
        return accounts_key(_parse_account_ids(account_ids if isinstance(account_ids, str) else None, scoped=False))
    except ValueError:
        raise HTTPException(400, "account_ids must be comma-separated account numbers")


# Shared with the scheduler (ai/annual_summary.py); imported when used — the ai package loads the AI agent on import.
def _yr_state(year: int, key: str):
    from ai.annual_summary import run_state
    return run_state(year, key)


def _yr_claim(year: int, key: str):
    from ai.annual_summary import claim_run
    return claim_run(year, key)


def _yr_finish(year: int, error, key: str):
    from ai.annual_summary import finish_run
    finish_run(year, error, key)


def _year_figures(year: int, key: str, preset_name: Optional[str], fresh: bool = False) -> dict:
    from ai.annual_summary import compute_figures
    hit = _YR_CACHE.get((year, key))
    if hit and not fresh and _time.time() - hit[0] < _YR_CACHE_SECONDS:
        return {**hit[1], "preset_name": (preset_name or None) if key else None}
    fig = compute_figures(year, [int(x) for x in key.split(",")] if key else None, preset_name)
    _YR_CACHE[(year, key)] = (_time.time(), fig)
    return fig


@router.get("/year-review")
def get_year_review(year: Optional[int] = Query(None), fresh: bool = Query(False),
                    account_ids: Optional[str] = Query(None), preset_name: Optional[str] = Query(None)):
    """The year's figures, the AI's summary of it (if written) and which headline figures changed since it was —
    for every account, or for those of an Account Preset (account_ids)."""
    from ai.annual_summary import load, changed_since, years_with_summary
    key = _yr_key(account_ids)
    preset_name = preset_name if isinstance(preset_name, str) else None       # called from Python, the defaults are Query objects
    fresh = fresh is True
    today = _dt.date.today()
    with get_db() as conn:
        first = pd.read_sql("SELECT EXTRACT(YEAR FROM MIN(Date))::int AS y FROM Transactions", conn)["y"].iloc[0]
    first_year = int(first) if first is not None and not pd.isna(first) else today.year
    years = list(range(today.year, first_year - 1, -1))
    if year is None:                          # December: the year now ending; otherwise the year just finished
        year = today.year if today.month == 12 or today.year - 1 < first_year else today.year - 1
    if year > today.year or year < first_year:
        raise HTTPException(400, f"Choose a year from {first_year} to {today.year}")
    allowed = scope_now()
    s = load(year, key, preset_name, allowed)
    running, error = _yr_state(year, key)
    try:
        # A summary finished since this process last worked the figures out: work them out again, so "changed since" compares like with like
        hit = _YR_CACHE.get((year, key))
        stale_cache = s and hit and s["generated_at"] and _dt.datetime.fromisoformat(s["generated_at"]).timestamp() > hit[0]
        fig = _year_figures(year, key, preset_name, fresh or bool(stale_cache))
    except Exception as e:
        logging.exception("Year in Review figures for %s failed", year)
        raise HTTPException(500, f"The figures for {year} could not be worked out: {e}")
    summary = None
    if s:
        summary = {"text": s["text"], "generated_at": s["generated_at"], "changed": changed_since(s["figures"], fig),
                   "written_partial": bool((s["figures"] or {}).get("partial")),
                   "written_to": (s["figures"] or {}).get("end"), "preset_name": s.get("preset_name"),
                   "accounts_added": s["accounts_added"], "accounts_removed": s["accounts_removed"]}
    return {"year": year, "years": years, "with_summary": years_with_summary(key, preset_name, allowed), "figures": fig, "summary": summary,
            "running_since": running, "last_error": error}


@router.get("/year-review/details")
def get_year_review_details(year: int = Query(...), part: str = Query(...), account_ids: Optional[str] = Query(None), category: Optional[str] = Query(None)):
    """What is behind one figure of the Year in Review (ai/year_review_details.py)."""
    from ai.year_review_details import PARTS, details
    if part not in PARTS or year > _dt.date.today().year or year < 1900:
        raise HTTPException(400, "Unknown figure or year")
    key = _yr_key(account_ids)
    try:
        total = _year_figures(year, key, None)["net_worth"].get("rest") if part == "rest" else None
        return details(year, part, [int(x) for x in key.split(",")] if key else None, category, total)
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/year-review/generate")
def generate_year_review(data: dict):
    """Write (or re-write) the year's AI summary in the background — the local model can take half an hour; the tab polls.
    account_ids / preset_name: for the accounts of an Account Preset (its own summary) rather than every account."""
    try:
        year = int(data.get("year"))
    except (TypeError, ValueError):
        raise HTTPException(400, "year required")
    if year > _dt.date.today().year:
        raise HTTPException(400, f"{year} has not started yet")
    ids = data.get("account_ids")
    key = _yr_key(",".join(str(i) for i in ids) if isinstance(ids, list) else ids)
    preset_name = (str(data.get("preset_name") or "").strip() or None) if key else None
    started = _yr_claim(year, key)
    if started is None:
        running, _ = _yr_state(year, key)
        return {"status": "running", "year": year, "running_since": running}

    def _run():
        from ai.annual_summary import run
        err = None
        try:
            run(year, [int(x) for x in key.split(",")] if key else None, preset_name)
        except Exception as e:
            logging.exception("Year in Review AI for %s failed", year)
            err = str(e) or type(e).__name__
        finally:
            _YR_CACHE.pop((year, key), None)
            _yr_finish(year, err, key)

    _threading.Thread(target=_run, daemon=True).start()
    return {"status": "running", "year": year, "running_since": started}


# ── Credit Cards: rates, what an unpaid statement would cost, interest and fees charged, recommendations ──────
@router.get("/credit-cards")
def get_credit_cards():
    """Reports → Credit Cards (database/card_interest.py)."""
    from database.card_interest import report
    from api.access import scope_now
    return report(ids=None if scope_now() is None else sorted(scope_now()))


@router.post("/credit-cards/checked/{transaction_id}")
def mark_card_interest_checked(transaction_id: int, data: dict):
    """An interest charge you have looked into (with the bank, say): it leaves the warning, with your note."""
    from database.card_interest import mark_checked
    mark_checked(transaction_id, data.get("note"))
    return {"checked": transaction_id}


@router.delete("/credit-cards/checked/{transaction_id}")
def unmark_card_interest_checked(transaction_id: int):
    from database.card_interest import unmark_checked
    unmark_checked(transaction_id)
    return {"unchecked": transaction_id}


@router.post("/credit-cards/dismiss")
def dismiss_card_recommendation(data: dict):
    """Dismiss a Credit Cards recommendation by its key ({"key", "dismissed": false} brings it back)."""
    from database.card_interest import set_dismissed
    set_dismissed(str(data["key"]), bool(data.get("dismissed", True)))
    return {"ok": True}
