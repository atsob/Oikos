"""Recurring payments of the Cash Flow Forecast: which payee + category pairs come back, how often, and how much to expect.

Which and how often   from the last `months` complete months: a pair counts when it appears in at least `min_months` of them. Its interval is the
                      average gap between payments when there are more than one or two a month, else the gap between the months' first payments.
How much              what was really paid over the last 12 complete months (fewer for a payee that is new), refunds deducted, spread evenly over
                      the interval. A typical payment repeated at a fixed interval was the rule before: one month with larger or smaller amounts
                      then moved the whole year, and refunds were not seen. Checked on past data, this was closer and far steadier.
                      A payment of the same amount once a month (a subscription, a rent) keeps that amount, so a new price counts at once.

A receipt paid in instalments ("Groceries (3/12)", database/instalments.py) says nothing about the next one, so where a pair also has ordinary
payments often enough, only those count and its scheduled instalments do not hold them back (`ordinary`). A pair that is paid in instalments only
is projected after the last scheduled one when it comes back, such as a yearly tax or insurance: two series or more in the last 24 months. A single
series is one purchase, and ends with its last instalment.
"""
from __future__ import annotations

from datetime import date

import pandas as pd
from dateutil.relativedelta import relativedelta

from database.instalments import parse

YEAR_MONTHS = 12
SERIES_MONTHS = 24     # how far back a second series of instalments is looked for
_SAME = 0.02            # a fixed monthly payment: all of the window's amounts within 2 % of each other
COLUMNS = ["payees_id", "categories_id", "currencies_id", "payees_name", "category", "avg_days_between", "last_date", "next_expected_date",
           "currency", "avg_amount_eur", "ordinary"]


def is_instalment(description) -> bool:
    return isinstance(description, str) and parse(description) is not None


def _comes_back(descriptions) -> bool:
    """Payments that are all instalments: of more than one bill or purchase?"""
    found = [parse(x) for x in descriptions if isinstance(x, str)]
    return len({(f[0].lower(), f[2]) for f in found if f}) > 1


def _pattern(rows: pd.DataFrame, month: date, months: int, most_months: bool) -> tuple[int, float, date] | None:
    """(interval in days, amount per payment, last date) from one pair's payments of the last 12 months."""
    year = rows.groupby("date")["amount"].sum().sort_index()          # one payment per day
    window = year[[d >= month - relativedelta(months=months) for d in year.index]]
    if window.empty:
        return None
    days = list(window.index)
    often = len(days) / months > 1.5
    if often:
        gaps = pd.Series([(b - a).days for a, b in zip(days, days[1:])])
        interval = gaps.mean()
    else:
        firsts = sorted({(d.year, d.month): d for d in reversed(days)}.values())
        gaps = pd.Series([(b - a).days for a, b in zip(firsts, firsts[1:])])
        interval = (gaps.median() if most_months else gaps.mean()) if len(gaps) else 30
    interval = max(1, int(interval + 0.5))

    typical = float(window.median())
    if not often and ((window - typical).abs() <= _SAME * abs(typical)).all():
        return interval, typical, days[-1]
    first = year.index[0]
    span = min(YEAR_MONTHS, max(months, (month.year - first.year) * 12 + month.month - first.month))
    amount = float(year.sum()) / (month - (month - relativedelta(months=span))).days * interval
    if amount * typical <= 0:           # refunds took back all that was paid: nothing to expect
        return None
    return interval, amount, days[-1]


def detect(conn, today: date, months: int, min_months: int, most_months: bool, where: str = "") -> pd.DataFrame:
    """One row per recurring pair (COLUMNS). where: further SQL conditions on Transactions t / Accounts a."""
    month = today.replace(day=1)
    df = pd.read_sql(f"""
        WITH RECURSIVE ch AS (
            SELECT Categories_Id, Categories_Name::TEXT AS Full_Path FROM Categories WHERE Categories_Id_Parent IS NULL
            UNION ALL
            SELECT c.Categories_Id, ch.Full_Path || ' : ' || c.Categories_Name FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id
        )
        SELECT t.Payees_Id AS payees_id, p.Payees_Name AS payees_name, COALESCE(s.Categories_Id, -1) AS categories_id,
               COALESCE(ch.Full_Path, cat.Categories_Name) AS category, a.Currencies_Id AS currencies_id, c.Currencies_ShortName AS currency,
               t.Date AS date, t.Description AS description, s.Amount::float AS amount
        FROM Transactions t
        JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        JOIN Currencies c ON c.Currencies_Id = a.Currencies_Id
        JOIN Payees p ON p.Payees_Id = t.Payees_Id
        JOIN Splits s ON s.Transactions_Id = t.Transactions_Id
        LEFT JOIN Categories cat ON cat.Categories_Id = s.Categories_Id
        LEFT JOIN ch ON ch.Categories_Id = s.Categories_Id
        WHERE t.Date >= %(start)s AND t.Date < %(month)s AND t.Transfers_Id IS NULL AND s.Amount IS NOT NULL
          AND NOT COALESCE(cat.Exclude_From_Forecast, FALSE) {where}
    """, conn, params={"start": month - relativedelta(months=SERIES_MONTHS), "month": month})
    if df.empty:
        return pd.DataFrame(columns=COLUMNS)
    fx = pd.read_sql("""SELECT DISTINCT ON (Currencies_Id_1) Currencies_Id_1 AS cid, FX_Rate::float AS rate FROM Historical_FX
                        ORDER BY Currencies_Id_1, Date DESC""", conn).set_index("cid")["rate"].to_dict()
    df["date"] = pd.to_datetime(df["date"]).dt.date
    df["instalment"] = df["description"].map(is_instalment)
    begin, year_ago = month - relativedelta(months=months), month - relativedelta(months=max(YEAR_MONTHS, months))

    def enough(rows: pd.DataFrame) -> bool:
        return len({(d.year, d.month) for d in rows["date"] if d >= begin}) >= min_months

    out = []
    for (pid, cat_id, cur_id), rows in df.groupby(["payees_id", "categories_id", "currencies_id"], sort=False):
        if not enough(rows):
            continue
        plain = rows[~rows["instalment"]]
        ordinary = enough(plain)
        if not ordinary and rows[rows["date"] >= begin]["instalment"].all() and not _comes_back(rows["description"]):
            continue
        used = plain if ordinary else rows
        found = _pattern(used[used["date"] >= year_ago], month, months, most_months)
        if not found:
            continue
        interval, amount, last = found
        r = rows.iloc[0]
        out.append([int(pid), None if cat_id == -1 else int(cat_id), int(cur_id), r["payees_name"], r["category"], interval, last,
                    last + relativedelta(days=interval), r["currency"], round(amount * fx.get(cur_id, 1.0), 2), ordinary])
    return pd.DataFrame(out, columns=COLUMNS).sort_values("next_expected_date", ignore_index=True)
