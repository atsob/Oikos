"""Net Worth → Credit Rating: who stands behind each part of what you own, and how they are rated.

One line per bank account and per holding (a bond fund gives one per rating of its bonds). Each carries two ratings, and the page chooses which counts:
  own    — the bank of a bank account, the issuer of a bond, the company of a share, the bonds inside a fund;
  holder — the bank or broker the account is with.
Of Moody's, S&P and Fitch the lowest counts, as on the Savings page. For a past date the ratings of that day count, as far
as Oikos knows them: it keeps the earlier ones from the first change on (database/ratings.py). Those of the bonds inside a fund are always today's.
"""
import pandas as pd

INVESTMENT_TYPES = ("Brokerage", "Margin", "Pension", "Other Investment")
PROPERTY_TYPES = ("Real Estate", "Vehicle", "Asset")
BANDS = ["AAA", "AA", "A", "BBB", "BB", "B", "CCC or lower"]
_FUND_BANDS = {"aaa": "AAA", "aa": "AA", "a": "A", "bbb": "BBB", "bb": "BB", "b": "B", "below_b": "CCC or lower"}


def band_of(rank: int) -> str:
    """The rating without its notch, from its place in Credit_Ratings_LT (1 = AAA … 10 = BBB-, the last investment grade … 21 = default)."""
    if rank <= 1:
        return "AAA"
    return BANDS[min((rank - 2) // 3 + 1, 6)]


def lowest(scale: dict, moodys, sp, fitch):
    """The lowest of the three as {band, rating, agency}; None when no agency has rated it."""
    found = [(scale[agency][letter], agency, letter) for agency, letter in (("Moody's", moodys), ("S&P", sp), ("Fitch", fitch))
             if letter and letter in scale[agency]]
    if not found:
        return None
    rank, agency, letter = max(found, key=lambda f: f[0])
    return {"band": band_of(rank), "rating": letter, "agency": agency}


def fund_split(comp: dict):
    """[(share of the fund, band or None)] for the bonds in a fund, [] when it holds none. The fund's own cash is left out of the count,
    so a bond fund with 1% cash is all bonds. The rest of a mixed fund (its shares) is what the shares do not add up to."""
    override = comp.get("asset_class_override")
    if override:
        bonds = 1.0 if override == "Bonds" else 0.0
    else:
        parts = {k: float(comp.get(k) or 0) for k in ("stock", "bond", "preferred", "convertible", "other")}
        total = sum(parts.values())
        # mostly cash (a money-market fund): no bonds to rate
        bonds = 0.0 if total <= 0 or float(comp.get("cash") or 0) > max(parts.values()) else max(0.0, parts["bond"]) / total
    if bonds <= 0:
        return []
    # us_government says who issued the bonds, not how they are rated: it overlaps the others
    ratings = {k: float(v or 0) for k, v in (comp.get("bond_ratings") or {}).items() if k != "us_government" and float(v or 0) > 0}
    total = sum(ratings.values())
    if total <= 0:
        return [(bonds, None)]
    return [(bonds * v / total, _FUND_BANDS.get(k)) for k, v in ratings.items()]


def lines(conn, as_of: str) -> list[dict]:
    from api.routers.reports import _pit_cash_balance_expr, _pit_ctes
    fx, prices, h_src = _pit_ctes(as_of)
    p = {"as_of": as_of}
    rows = lambda sql, params=None: pd.read_sql(sql, conn, params=params).astype(object).where(lambda d: d.notna(), None).to_dict("records")  # noqa: E731

    scale = {"Moody's": {}, "S&P": {}, "Fitch": {}}
    for r in rows("SELECT Credit_Ratings_LT_Id AS rank, Moodys AS m, S_P AS s, Fitch AS f FROM Credit_Ratings_LT"):
        scale["Moody's"][r["m"]] = scale["S&P"][r["s"]] = scale["Fitch"][r["f"]] = int(r["rank"])

    # The same balances as /net-worth-by-account: an investment account is what it holds; a pension without holdings is its balance.
    accounts = rows(f"""
        WITH {fx}
        SELECT a.Accounts_Id AS id, a.Accounts_Name AS name, a.Accounts_Type::text AS type,
               i.Institutions_Id AS holder_id, i.Institutions_Name AS holder, i.Moodys AS moodys, i.S_P AS sp, i.Fitch AS fitch,
               CASE WHEN a.Accounts_Type IN ('Pension','Other Investment')
                    THEN GREATEST(0, a.Accounts_Balance - COALESCE((
                        SELECT SUM(CASE WHEN Action IN ('CashIn','IntInc') THEN Total_Amount_AccCur WHEN Action='CashOut' THEN -Total_Amount_AccCur ELSE 0 END)
                        FROM Investments WHERE Accounts_Id=a.Accounts_Id AND Date > %(as_of)s), 0))
                    WHEN a.Accounts_Type IN ('Real Estate','Vehicle','Asset') THEN GREATEST(0, {_pit_cash_balance_expr(as_of)})
                    ELSE {_pit_cash_balance_expr(as_of)} END * COALESCE(fx.FX_Rate, 1) AS value,
               EXISTS (SELECT 1 FROM Investments v WHERE v.Accounts_Id=a.Accounts_Id AND v.Action IN ('Buy','Reinvest','ShrIn','Sell','ShrOut')) AS has_holdings
        FROM Accounts a
        LEFT JOIN Institutions i ON i.Institutions_Id = a.Institutions_Id
        LEFT JOIN fx ON fx.Currencies_Id_1 = a.Currencies_Id""", p)
    holdings = rows(f"""
        WITH {fx}, {prices}, {h_src}
        SELECT h.Accounts_Id AS account_id, s.Securities_Id AS id, s.Securities_Name AS name, s.Securities_Type::text AS type,
               h.Quantity * COALESCE(p.Close, 0) * COALESCE(fx.FX_Rate, 1) AS value,
               iss.Issuers_Id AS issuer_id, iss.Issuers_Name AS issuer, iss.Moodys AS moodys, iss.S_P AS sp, iss.Fitch AS fitch,
               fc.Asset_Class_Override AS asset_class_override, fc.Asset_Stock_Pct AS stock, fc.Asset_Bond_Pct AS bond, fc.Asset_Cash_Pct AS cash,
               fc.Asset_Preferred_Pct AS preferred, fc.Asset_Convertible_Pct AS convertible, fc.Asset_Other_Pct AS other,
               COALESCE(fc.Manual_Overrides->'Bond_Ratings', fc.Bond_Ratings) AS bond_ratings
        FROM h_src h
        JOIN Securities s ON s.Securities_Id = h.Securities_Id
        LEFT JOIN prices p ON p.Securities_Id = h.Securities_Id
        LEFT JOIN fx ON fx.Currencies_Id_1 = s.Currencies_Id
        LEFT JOIN Issuers iss ON iss.Issuers_Id = s.Issuer_Id
        LEFT JOIN Fund_Composition fc ON fc.Securities_Id = h.Securities_Id
        WHERE h.Quantity > 0""", p)

    from database.ratings import on_date
    then = on_date(conn, as_of)
    for kind, key, items in (("institution", "holder_id", accounts), ("issuer", "issuer_id", holdings)):
        for r in items:
            if r[key] is not None and (kind, int(r[key])) in then:
                r["moodys"], r["sp"], r["fitch"] = then[kind, int(r[key])]

    out: list[dict] = []
    by_id = {}

    def add(acc, value, **k):
        if abs(value) >= 0.005:
            out.append({"accounts_id": acc["id"], "account": acc["name"], "account_type": acc["type"], "holder": acc["holder"], "holder_rating": acc["rated"],
                        "securities_id": None, "security": None, "kind": acc["type"], "left_out": None, "own": None, "own_name": None, "own_by": None,
                        "strict": False, "value_eur": round(value, 2), **k})

    for a in accounts:
        a["rated"] = lowest(scale, a["moodys"], a["sp"], a["fitch"])
        by_id[a["id"]] = a
        value = float(a["value"] or 0)
        if a["type"] in ("Brokerage", "Margin") or (a["type"] in INVESTMENT_TYPES and a["has_holdings"]):
            continue
        left_out = "property" if a["type"] in PROPERTY_TYPES else "owed" if value < 0 else None
        add(a, value, left_out=left_out, own=None if left_out else a["rated"], own_name=a["holder"], own_by="bank")

    for h in holdings:
        a = by_id.get(h["account_id"])
        if a is None or a["type"] not in INVESTMENT_TYPES:
            continue
        value, rest = float(h["value"] or 0), 1.0
        base = {"securities_id": h["id"], "security": h["name"], "kind": h["type"]}
        if h["type"] in ("ETF", "Mutual Fund", "Closed-End Fund"):
            for share, band in fund_split(h):
                rest -= share
                add(a, value * share, **base, own=band and {"band": band, "rating": band, "agency": None}, own_name="Bonds in the fund", own_by="fund", strict=True)
        if rest > 1e-6:
            # strict: money lent to someone. When the issuer has no rating, the broker's says nothing about being paid back.
            add(a, value * rest, **base, own=lowest(scale, h["moodys"], h["sp"], h["fitch"]), own_name=h["issuer"], own_by="issuer", strict=h["type"] == "Bond")
    return out
