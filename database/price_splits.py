"""Which stock splits the stored prices already include.

Quantities are kept as traded: a split is its own ShrIn / ShrOut entry on the day it happened. Stored prices are not always
on that basis. A history downloaded after a split comes adjusted for it (the days before the split are already in today's
shares), while prices typed in, imported, or downloaded before the split and never replaced are what was quoted on the day.
Only for the first kind must a price before the split be turned back into that day's shares: price × ratio.

`PRICE_SPLITS` is a CTE body with one row (Securities_Id, Effective_Date, ratio, Raw_Until) for each split of a security after
its first transaction. Stored prices up to Raw_Until are as quoted on their day; those after it, and before the split, include it.
Raw_Until is the split's own date when the prices do not include it at all. It can also lie before the split: a history can be
mixed, old prices as quoted and later ones adjusted.
How it is decided, for each split:
  1. the stored closes around it, when both lie within a month of it: a jump of the split's size means "not included";
  2. otherwise the last trade before it against the close stored for that day: the same price means "not included";
  3. with neither, or for a split too small (under 5%) to tell from an ordinary price move, "included", as downloads are.
For a split that is included, prices are as quoted from the last trade before it at the price stored for that day until they jump
by about the split's size, or else until the first gap of over a month. With neither, the trade was entered in the new shares.
The same split recorded twice under nearby dates (record and effective date) counts once.

To value a holding on a past day use `price_on` (one price, in a query that has `SPLITS_CTE`) or `prices_at` (all prices of a day).
"""

PRICE_SPLITS = """
    WITH known AS (
        SELECT Securities_Id, ratio, MIN(Effective_Date) AS Effective_Date
        FROM (
            SELECT Securities_Id, Effective_Date, ratio,
                   SUM(is_new) OVER (PARTITION BY Securities_Id, ratio ORDER BY Effective_Date) AS cluster_id
            FROM (
                SELECT Securities_Id, Effective_Date, ratio,
                       CASE WHEN Effective_Date - LAG(Effective_Date) OVER (PARTITION BY Securities_Id, ratio ORDER BY Effective_Date) <= 10
                            THEN 0 ELSE 1 END AS is_new
                FROM (SELECT Securities_Id, Effective_Date, Ratio_New / NULLIF(Ratio_Old, 0) AS ratio
                      FROM Corporate_Actions
                      WHERE Action_Type IN ('Split', 'Reverse Split') AND Effective_Date <= CURRENT_DATE
                        AND Effective_Date > (SELECT MIN(i.Date) FROM Investments i WHERE i.Securities_Id = Corporate_Actions.Securities_Id)) b
                WHERE ratio > 0
            ) f
        ) c
        GROUP BY Securities_Id, ratio, cluster_id
    ),
    -- each trade against the close stored for its day: was that close as quoted, or adjusted for the splits that came later?
    trades AS (
        SELECT i.Securities_Id, i.Date, bool_or(ABS(LN(c.Close / i.Price_Per_Share)) < ABS(LN(c.Close / i.Price_Per_Share) + l.later)) AS raw
        FROM Investments i
        JOIN LATERAL (SELECT SUM(LN(ratio)) AS later FROM known WHERE Securities_Id = i.Securities_Id AND Effective_Date > i.Date) l ON ABS(l.later) >= 0.05
        JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id = i.Securities_Id AND Close > 0
                        AND Date <= i.Date AND Date >= i.Date - 5 ORDER BY Date DESC LIMIT 1) c ON TRUE
        WHERE i.Action IN ('Buy', 'Sell') AND i.Price_Per_Share > 0
        GROUP BY 1, 2
    )
    SELECT k.Securities_Id, k.Effective_Date, k.ratio, 
           CASE WHEN v.included THEN COALESCE(j.Date, DATE '0001-01-01') ELSE k.Effective_Date END AS Raw_Until
    FROM known k
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id = k.Securities_Id AND Close > 0
                         AND Date < k.Effective_Date AND Date >= k.Effective_Date - 31 ORDER BY Date DESC LIMIT 1) b ON TRUE
    LEFT JOIN LATERAL (SELECT Close FROM Historical_Prices WHERE Securities_Id = k.Securities_Id AND Close > 0
                         AND Date >= k.Effective_Date AND Date <= k.Effective_Date + 31 ORDER BY Date LIMIT 1) a ON TRUE
    LEFT JOIN LATERAL (SELECT raw FROM trades WHERE Securities_Id = k.Securities_Id AND Date < k.Effective_Date ORDER BY Date DESC LIMIT 1) t ON TRUE
    LEFT JOIN LATERAL (SELECT Date FROM trades WHERE Securities_Id = k.Securities_Id AND Date < k.Effective_Date AND raw ORDER BY Date DESC LIMIT 1) r ON TRUE
    LEFT JOIN LATERAL (
        SELECT COALESCE(MIN(Date) FILTER (WHERE ABS(LN(k.ratio)) >= 0.6 AND ABS(step + LN(k.ratio)) < ABS(step)), MIN(Date) FILTER (WHERE gap > 31)) AS Date
        FROM (SELECT Date, LN(LEAD(Close) OVER (ORDER BY Date) / Close) AS step, LEAD(Date) OVER (ORDER BY Date) - Date AS gap
              FROM Historical_Prices WHERE Securities_Id = k.Securities_Id AND Close > 0 AND Date >= r.Date AND Date < k.Effective_Date) p) j ON r.Date IS NOT NULL
    CROSS JOIN LATERAL (SELECT CASE WHEN ABS(LN(k.ratio)) >= 0.05 AND a.Close IS NOT NULL AND b.Close IS NOT NULL
                                    THEN ABS(LN(a.Close / b.Close)) <= ABS(LN(a.Close / b.Close) + LN(k.ratio))
                                    ELSE NOT COALESCE(t.raw, FALSE) END AS included) v
"""

SPLITS_CTE = f"price_splits AS MATERIALIZED ({PRICE_SPLITS})"


def price_on(security: str, day: str) -> str:
    """SQL: the last close of a security on or before a day, in that day's shares, for a quantity as it was held then.
    Both are SQL expressions; the query needs SPLITS_CTE among its CTEs."""
    return f"""(SELECT hp.Close * COALESCE((SELECT EXP(SUM(LN(ps.ratio))) FROM price_splits ps
                                          WHERE ps.Securities_Id = hp.Securities_Id AND ps.Effective_Date > {day} AND hp.Date > ps.Raw_Until), 1)
             FROM Historical_Prices hp WHERE hp.Securities_Id = {security} AND hp.Date <= {day} ORDER BY hp.Date DESC LIMIT 1)"""


def prices_at(day: str) -> str:
    """SQL: a whole query (or CTE body) with the same price for every security: Securities_Id, Close, Date."""
    return f"""WITH {SPLITS_CTE}
            SELECT d.Securities_Id, d.Close * COALESCE((SELECT EXP(SUM(LN(ps.ratio))) FROM price_splits ps
                                                      WHERE ps.Securities_Id = d.Securities_Id AND ps.Effective_Date > {day} AND d.Date > ps.Raw_Until), 1) AS Close, d.Date
            FROM (SELECT DISTINCT ON (Securities_Id) Securities_Id, Close, Date FROM Historical_Prices
                  WHERE Date <= {day} ORDER BY Securities_Id, Date DESC) d"""
