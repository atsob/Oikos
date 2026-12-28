"""
Year in Review: what is behind each figure
==========================================
One function per figure of the tab, each returning a few small tables whose total is the figure itself, worked out with the
same queries as ai/annual_summary.py. "Other changes" is what no other figure covers, so it is taken apart per account:

  bank, cash, card and loan accounts   change in balance = entries with a category + entries without one + transfers + currency
  investment accounts                  change in value − result of the securities − what your other accounts paid in

A table is {title, note, columns: [{key, label, kind}], rows, total}. Row keys that are not columns: accounts_id with
accounts_type (link to the account), transactions_id / investments_id (link to the entry), group (a line that opens).
"""

from datetime import date, timedelta

from ai.annual_summary import _NW_PART, _cash_flow, _csv, _f, _ids, _part_moves, _moved_in, _pension_parts, _year_bounds, accounts_key
from database.connection import get_connection

PARTS = ("net_worth", "income", "expense", "tax", "saved", "investments", "pension", "assets", "moved", "rest")
CASH_TYPES = ("Cash", "Checking", "Savings", "Credit Card", "Loan", "Other")
INV_TYPES = ("Brokerage", "Margin", "Other Investment")
_CAT_TYPES = {"income": ("Income", "Interest"), "expense": ("Expense",), "tax": ("Tax",)}
_PART_LABEL = {"cash": "Cash", "investments": "Investments", "pension": "Pension", "assets": "Property & other assets", "liabilities": "Debts"}


def _rows(sql: str, params: dict) -> list[dict]:
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(sql, params)
        names = [d[0] for d in cur.description]
        return [dict(zip(names, r)) for r in cur.fetchall()]
    finally:
        conn.close()


def _col(key: str, label: str, kind: str = "text") -> dict:
    return {"key": key, "label": label, "kind": kind}


def _table(title: str, columns: list[dict], rows: list[dict], total: dict | None = None, note: str | None = None) -> dict:
    return {"title": title, "note": note, "columns": columns, "rows": rows, "total": total}


def _sum(rows: list[dict], key: str) -> float:
    return round(sum(_f(r.get(key)) for r in rows), 2)


def _accounts(start: str, end: str, ids: list[int] | None) -> list[dict]:
    """Every account's value on the last day before *start* and on *end*, as Reports → Net Worth has it."""
    from api.routers.reports import get_net_worth_by_account
    before = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    keep = set(ids) if ids else None
    out: dict[int, dict] = {}
    for r in get_net_worth_by_account(start_date=before, end_date=end, grouping="year"):
        p, a = str(r["period"]), int(r["accounts_id"])
        if p not in (before, end) or (keep is not None and a not in keep):
            continue
        part = "investments" if r.get("is_margin_financing") else _NW_PART.get(str(r["accounts_type"]), "cash")
        d = out.setdefault(a, {"accounts_id": a, "account": r["accounts_name"], "accounts_type": r["accounts_type"], "part": part, "start": 0.0, "end": 0.0})
        d["start" if p == before else "end"] = _f(r["balance_eur"])
    for d in out.values():
        d["change"] = round(d["end"] - d["start"], 2)
    return list(out.values())


def _by_part(rows: list[dict]) -> list[dict]:
    order = list(_PART_LABEL)
    rows = [{**r, "part_label": _PART_LABEL[r["part"]]} for r in rows if abs(r["start"]) >= 0.005 or abs(r["end"]) >= 0.005]
    return sorted(rows, key=lambda r: (order.index(r["part"]), -abs(r["change"]), r["account"]))


_VALUE_COLS = [_col("start", "At the start", "eur"), _col("end", "At the end", "eur"), _col("change", "Change", "signed")]


def _tx(where: str, params: dict, amount: str = "t.Total_Amount", joins: str = "", order: str = "ABS(x.amount) DESC") -> list[dict]:
    """Transactions with their amount in EUR at the day's rate (+ = into the account it is entered in)."""
    from api.routers.reports import day_fx_sql
    rows = _rows(f"""
        SELECT * FROM (
            SELECT t.Transactions_Id AS transactions_id, t.Accounts_Id AS accounts_id, a.Accounts_Type::text AS accounts_type, t.Date::text AS date,
                   a.Accounts_Name AS account, b.Accounts_Name AS other_account, p.Payees_Name AS payee,
                   t.Description AS description, ({amount} * {day_fx_sql('t.Date')})::float AS amount
            FROM Transactions t
            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            LEFT JOIN Accounts b ON b.Accounts_Id = t.Accounts_Id_Target
            LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
            {joins}
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s {where}) x
        ORDER BY {order}, x.date""", params)
    for r in rows:
        r["what"] = r.pop("payee") or r["description"] or "—"
        r["description"] = r["description"] if r["description"] != r["what"] else None
    return rows


_CATS = """
    WITH RECURSIVE ch AS (
        SELECT Categories_Id, Categories_Name::text AS path, Categories_Type::text AS typ FROM Categories WHERE Categories_Id_Parent IS NULL
        UNION ALL
        SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name, c.Categories_Type::text FROM Categories c JOIN ch ON ch.Categories_Id = c.Categories_Id_Parent)"""


def _category_totals(types: tuple, start: str, end: str, ids: list[int] | None) -> dict[str, float]:
    from api.routers.reports import day_fx_sql
    sign = "" if types[0] == "Income" else "-"
    rows = _rows(f"""{_CATS}
        SELECT ch.path, ({sign}SUM(s.Amount * {day_fx_sql('t.Date')}))::float AS total
        FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN ch ON ch.Categories_Id = s.Categories_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s AND t.Accounts_Id_Target IS NULL AND ch.typ = ANY(%(types)s)
          AND a.Accounts_Type::text = ANY(%(cash)s) {'AND t.Accounts_Id = ANY(%(ids)s)' if ids else ''}
        GROUP BY 1""", {"start": start, "end": end, "ids": ids, "types": list(types), "cash": list(CASH_TYPES)})
    return {r["path"]: _f(r["total"]) for r in rows}


def _category_tx(part: str, category: str, p: dict, ids: list[int] | None) -> list[dict]:
    """The entries behind one category of Income, Spending or Tax, one line per split."""
    found = _rows(f"{_CATS} SELECT Categories_Id AS id FROM ch WHERE path = %(path)s AND typ = ANY(%(types)s)", {"path": category, "types": list(_CAT_TYPES[part])})
    return _tx(f"""AND t.Accounts_Id_Target IS NULL AND s.Categories_Id = ANY(%(cats)s) AND a.Accounts_Type::text = ANY(%(cash)s)
                   {'AND t.Accounts_Id = ANY(%(ids)s)' if ids else ''}""",
               {**p, "cats": [r["id"] for r in found], "cash": list(CASH_TYPES)},
               amount="s.Amount" if part == "income" else "-s.Amount", joins="JOIN Splits s ON s.Transactions_Id = t.Transactions_Id", order="x.date DESC")


_TX_COLS = [_col("date", "Date", "date"), _col("account", "Account"), _col("what", "Payee"), _col("description", "Description"), _col("amount", "Amount", "signed")]
_TRANSFER_COLS = [_col("date", "Date", "date"), _col("account", "Account"), _col("other_account", "Other account"), _col("description", "Description"), _col("amount", "Amount", "signed")]


def _money(part: str, year: int, start: str, end: str, prev_end: str, ids) -> tuple[float, list[dict]]:
    now = _category_totals(_CAT_TYPES[part], start, end, ids)
    before = _category_totals(_CAT_TYPES[part], f"{year - 1}-01-01", prev_end, ids)
    rows = [{"category": c, "group": c, "now": round(now.get(c, 0.0), 2), "before": round(before.get(c, 0.0), 2),
             "change": round(now.get(c, 0.0) - before.get(c, 0.0), 2)} for c in set(now) | set(before)]
    rows = sorted((r for r in rows if abs(r["now"]) >= 0.005 or abs(r["before"]) >= 0.005), key=lambda r: (-r["now"], -r["before"], r["category"]))
    total = round(sum(now.values()), 2)
    prev_total = round(sum(before.values()), 2)
    good = "signed" if part == "income" else "signed_cost"
    return total, [_table("By category", [_col("category", "Category"), _col("now", str(year), "eur"), _col("before", str(year - 1), "eur"), _col("change", "Change", good)],
                          rows, {"category": "Total", "now": total, "before": prev_total, "change": round(total - prev_total, 2)},
                          "Click a category to see its entries.")]


def _saved(year: int, start: str, end: str, prev_end: str, ids) -> tuple[float, list[dict]]:
    now, before = _cash_flow(start, end, ids), _cash_flow(f"{year - 1}-01-01", prev_end, ids)
    lines = [("Income", "income", 1), ("Interest", "interest", 1), ("Spending", "expense", -1), ("Tax", "tax", -1)]
    rows = [{"line": label, "now": round(sign * now[k], 2), "before": round(sign * before[k], 2), "change": round(sign * (now[k] - before[k]), 2)} for label, k, sign in lines]
    cols = [_col("now", str(year), "signed"), _col("before", str(year - 1), "signed"), _col("change", "Change", "signed")]
    months = [{"month": m["month"] + "-01", "income": m["income"], "expense": m["expense"], "net": m["net"]} for m in now["monthly"]]
    return now["net"], [
        _table("How it adds up", [_col("line", "")] + cols, rows, {"line": "Saved", "now": now["net"], "before": before["net"], "change": round(now["net"] - before["net"], 2)}),
        _table("Month by month", [_col("month", "Month", "month"), _col("income", "Income & interest", "eur"), _col("expense", "Spending & tax", "eur"), _col("net", "Saved", "signed")],
               months, {"month": "Total", "income": _sum(months, "income"), "expense": _sum(months, "expense"), "net": now["net"]})]


def _pnl(end: str, ids) -> list[dict]:
    from api.routers.reports import get_pnl
    keep = set(ids) if ids else None
    return [r for r in get_pnl(start_date="1900-01-01", end_date=end) if keep is None or int(r["accounts_id"]) in keep]


def _investments(end: str, ids) -> tuple[float, list[dict]]:
    rows = [{"securities_id": r["securities_id"], "security": r["securities_name"], "account": r["accounts_name"], "market": _f(r.get("pnl_ytd_market_eur")),
             "fx": _f(r.get("pnl_ytd_fx_eur")), "result": _f(r.get("pnl_ytd_eur"))} for r in _pnl(end, ids)]
    total = {"security": "Total", "market": _sum(rows, "market"), "fx": _sum(rows, "fx"), "result": _sum(rows, "result")}
    rows = sorted((r for r in rows if max(abs(r["market"]), abs(r["fx"]), abs(r["result"])) >= 0.005), key=lambda r: -r["result"])
    return total["result"], [_table("By security", [_col("security", "Security"), _col("account", "Account"), _col("market", "Price & income", "signed"),
                                                     _col("fx", "Currency", "signed"), _col("result", "Result", "signed")], rows, total)]


def _pension_payouts(p: dict, ids) -> list[dict]:
    """The payouts entered in a bank account under a category that is no income: the same rule as annual_summary._part_moves."""
    return _tx(f"""AND t.Accounts_Id_Target IS NULL AND c.Categories_Type::text = 'Investment' AND s.Amount > 0 AND a.Accounts_Type::text = ANY(%(cash)s)
              {'AND t.Accounts_Id = ANY(%(ids)s)' if ids else ''}
              AND NOT EXISTS (SELECT 1 FROM Investments l WHERE l.Transactions_Id = t.Transactions_Id)
              AND EXISTS (SELECT 1 FROM Investments i JOIN Accounts pa ON pa.Accounts_Id = i.Accounts_Id
                          WHERE pa.Accounts_Type = 'Pension' AND i.Action = 'CashOut' AND i.Date BETWEEN %(start)s AND %(end)s
                            AND t.Date BETWEEN i.Date - 7 AND i.Date + 60 AND s.Amount <= i.Total_Amount_AccCur + 0.01
                            {'AND pa.Accounts_Id = ANY(%(ids)s)' if ids else ''})""",
               {**p, "cash": list(CASH_TYPES)}, amount="s.Amount", joins="JOIN Splits s ON s.Transactions_Id = t.Transactions_Id JOIN Categories c ON c.Categories_Id = s.Categories_Id")


def _part(part: str, start: str, end: str, p: dict, ids) -> tuple[float, list[dict]]:
    """Pension, or property and other assets: the change in value, the money that went to and from your accounts, and what was entered."""
    accts = [r for r in _by_part(_accounts(start, end, ids)) if r["part"] == part]
    types = ["Pension"] if part == "pension" else ["Real Estate", "Vehicle", "Asset"]
    moves = _tx(f"""AND b.Accounts_Type::text = ANY(%(types)s) AND a.Accounts_Type::text = ANY(%(cash)s)
                    {'AND t.Accounts_Id = ANY(%(ids)s) AND b.Accounts_Id = ANY(%(ids)s)' if ids else ''}""",
                {**p, "types": types, "cash": list(CASH_TYPES)}, order="x.date")
    if part == "pension":
        moves = sorted(moves + _pension_payouts(p, ids), key=lambda r: r["date"])
    received = _part_moves(start, end, ids)[part]
    value = _sum(accts, "change")
    total = round(value + received, 2)
    made_of = []
    if part == "pension":
        conn = get_connection()
        try:
            split = _pension_parts(conn.cursor(), start, end, ids)
        finally:
            conn.close()
        off, added = round(split["off"], 2), round(split["added"], 2)
        lines = [("Interest and value changes", round(total + off - added, 2)), ("Paid in from outside your bank accounts, for example by an employer", added),
                 ("Tax or fees withheld from the payout", -off)]
        if off or added:
            made_of = [_table("What it is made of", [_col("line", ""), _col("amount", "Amount", "signed")], [{"line": n, "amount": v} for n, v in lines if abs(v) >= 0.005],
                              {"line": "Gain or loss", "amount": total})]
    tables = [_table("How it adds up", [_col("line", ""), _col("amount", "Amount", "signed")],
                     [{"line": "Change in value", "amount": value}, {"line": "Received by your bank accounts, less what they paid in", "amount": received}],
                     {"line": "Gain or loss", "amount": total}),
              *made_of,
              _table("Change in value, by account", [_col("account", "Account")] + _VALUE_COLS, accts,
                     {"account": "Total", "start": _sum(accts, "start"), "end": _sum(accts, "end"), "change": value})]
    if moves:
        tables.append(_table("Money to and from your bank accounts", _TX_COLS, moves, {"date": "Total", "amount": received}, "+ received from it, − paid into it."))
    if part == "pension":
        entries = _rows(f"""
            SELECT i.Investments_Id AS investments_id, i.Accounts_Id AS accounts_id, a.Accounts_Type::text AS accounts_type, i.Date::text AS date, a.Accounts_Name AS account,
                   CASE i.Action::text WHEN 'CashIn' THEN 'Contribution' WHEN 'IntInc' THEN 'Interest or growth' WHEN 'CashOut' THEN 'Paid out' ELSE i.Action::text END AS action,
                   i.Description AS description, (CASE WHEN i.Action = 'CashOut' THEN -1 ELSE 1 END * i.Total_Amount_AccCur)::float AS amount
            FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
            WHERE a.Accounts_Type = 'Pension' AND i.Action IN ('CashIn', 'IntInc', 'CashOut') AND i.Date BETWEEN %(start)s AND %(end)s {'AND i.Accounts_Id = ANY(%(ids)s)' if ids else ''}
            ORDER BY i.Date, i.Investments_Id""", p)
        cols = [_col("date", "Date", "date"), _col("account", "Account"), _col("action", "Entry"), _col("description", "Description"), _col("amount", "Amount", "signed")]
        title = "Entered in the pension accounts"
    else:
        entries = _tx(f"AND a.Accounts_Type::text = ANY(%(types)s) {'AND t.Accounts_Id = ANY(%(ids)s)' if ids else ''}", {**p, "types": types}, order="x.date")
        cols, title = _TX_COLS, "Entered in these accounts"
    if entries:
        tables.append(_table(title, cols, entries, {"date": "Total", "amount": _sum(entries, "amount")}))
    return total, tables


def _moved(start: str, end: str, p: dict, ids) -> tuple[float, list[dict]]:
    if not ids:
        return 0.0, []
    rows = _tx("AND t.Accounts_Id = ANY(%(ids)s) AND t.Accounts_Id_Target IS NOT NULL AND NOT (t.Accounts_Id_Target = ANY(%(ids)s))", p)
    total = _moved_in(start, end, ids)
    by: dict[str, float] = {}
    for r in rows:
        by[r["other_account"]] = by.get(r["other_account"], 0.0) + r["amount"]
    groups = [{"other_account": k, "amount": round(v, 2)} for k, v in sorted(by.items(), key=lambda x: -abs(x[1]))]
    return total, [_table("By account outside the preset", [_col("other_account", "Account"), _col("amount", "Amount", "signed")], groups, {"other_account": "Total", "amount": total},
                          "+ came in from it, − went out to it."),
                   _table("Transfers", _TRANSFER_COLS, rows, {"date": "Total", "amount": total})]


def _rest(start: str, end: str, ids: list[int] | None, total: float) -> list[dict]:
    """"Other changes" taken apart (see the top of this file). Whatever the lines do not explain is its own last line, so they always add up."""
    from api.routers.reports import day_fx_sql
    p = {"start": start, "end": end, "ids": ids, "cash": list(CASH_TYPES)}
    accts = {r["accounts_id"]: r for r in _accounts(start, end, ids)}
    pnl: dict[int, float] = {}
    for r in _pnl(end, ids):
        pnl[int(r["accounts_id"])] = pnl.get(int(r["accounts_id"]), 0.0) + _f(r.get("pnl_ytd_eur"))
    mine = "AND t.Accounts_Id = ANY(%(ids)s)" if ids else ""
    # what each account's own entries add up to: with a category that counts in Saved, all without a transfer, and transfers per other account
    own = {r["a"]: r for r in _rows(f"""
        SELECT x.a, SUM(x.total)::float AS total, SUM(x.counted)::float AS counted FROM (
            SELECT t.Accounts_Id AS a, t.Total_Amount * {day_fx_sql('t.Date')} AS total,
                   CASE WHEN a.Accounts_Type::text = ANY(%(cash)s) THEN {day_fx_sql('t.Date')} * COALESCE((SELECT SUM(s.Amount) FROM Splits s JOIN Categories c ON c.Categories_Id = s.Categories_Id
                         WHERE s.Transactions_Id = t.Transactions_Id AND c.Categories_Type::text IN ('Income', 'Interest', 'Expense', 'Tax')), 0) ELSE 0 END AS counted
            FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s AND t.Accounts_Id_Target IS NULL {mine}) x GROUP BY 1""", p)}
    transfers = _rows(f"""
        SELECT t.Accounts_Id AS a, t.Accounts_Id_Target AS b, SUM(t.Total_Amount * {day_fx_sql('t.Date')})::float AS amount
        FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s AND t.Accounts_Id_Target IS NOT NULL {mine} GROUP BY 1, 2""", p)

    def ledger(a: int) -> bool:           # an account whose balance is made of its transactions: banks, cash, cards, loans, other debts
        return a in accts and accts[a]["accounts_type"] not in INV_TYPES + ("Pension", "Real Estate", "Vehicle", "Asset")

    payouts = _pension_payouts(p, ids)
    paid_out: dict[int, float] = {}
    for r in payouts:
        paid_out[r["accounts_id"]] = paid_out.get(r["accounts_id"], 0.0) + r["amount"]

    out_of: dict[int, float] = {}
    paid: dict[int, float] = {}
    between: dict[tuple, float] = {}
    for t in transfers:
        if not ledger(t["a"]):
            continue
        out_of[t["a"]] = out_of.get(t["a"], 0.0) + t["amount"]
        if ledger(t["b"]):
            key = tuple(sorted((t["a"], t["b"])))
            between[key] = between.get(key, 0.0) + t["amount"]
        elif t["b"] in accts and accts[t["b"]]["accounts_type"] in INV_TYPES:
            paid[t["b"]] = paid.get(t["b"], 0.0) - t["amount"]

    lines: dict[str, list[dict]] = {k: [] for k in REST_LINES}

    def add(line: str, a: int, amount: float, **more):
        if abs(amount) >= 0.005:
            r = accts.get(a) or {"accounts_type": None, "account": f"Account {a}"}
            lines[line].append({"accounts_id": a, "accounts_type": r["accounts_type"], "account": r["account"], "amount": amount, **more})

    flows = {r["a"]: r for r in _investment_flows(p, ids)}
    lender = {r["b"]: r["a"] for r in _rows("SELECT Accounts_Id AS a, Offset_Accounts_Id AS b FROM Margin_Offset_Accounts", {})}
    lent: dict[int, float] = {}                 # what a margin loan's own account booked belongs with the purchases it paid for
    for a, r in accts.items():
        if ledger(a):
            o = own.get(a) or {"total": 0.0, "counted": 0.0}
            add("currency", a, r["change"] - o["total"] - out_of.get(a, 0.0))
            other = o["total"] - o["counted"] - paid_out.get(a, 0.0)
            if lender.get(a) in accts:
                lent[lender[a]] = lent.get(lender[a], 0.0) + other
            else:
                add("uncounted", a, other)
    for a in set(accts) | set(pnl):
        kind = accts[a]["accounts_type"] if a in accts else "Brokerage"
        if ledger(a):
            continue
        if kind not in INV_TYPES:               # securities held inside a pension: their result is in both figures
            add("both", a, -pnl.get(a, 0.0))
            continue
        f = flows.get(a) or {}
        change = accts[a]["change"] if a in accts else 0.0
        put_in = change - pnl.get(a, 0.0)       # what the result takes as money put into the securities, less money taken out
        entries = sum(_f(f.get(k)) for k in ("cash", "shares"))
        add("exercise", a, _f(f.get("exercise")))
        add("shares", a, _f(f.get("shares")))
        add("other_cash", a, _f(f.get("other_cash")))
        add("valued", a, put_in - entries)
        add("cash", a, _f(f.get("cash")) - paid.get(a, 0.0) - _f(f.get("exercise")) - _f(f.get("other_cash")) + lent.get(a, 0.0))
    for (a, b), v in between.items():
        add("transfers", a, v, other_account=accts[b]["account"])

    rows = []
    for key, (label, why) in REST_LINES.items():
        children = sorted(({**x, "amount": round(x["amount"], 2)} for x in lines[key]), key=lambda x: -abs(x["amount"]))
        amount = round(sum(x["amount"] for x in lines[key]), 2)
        children = [x for x in children if abs(x["amount"]) >= 0.01]
        if not children or abs(amount) < 0.05:      # nothing, or two sides that cancel out: left to the rounding line
            continue
        cols = [_col("account", "Account")] + ([_col("other_account", "Other account")] if key == "transfers" else []) + [_col("amount", "Amount", "signed")]
        rows.append({"line": label, "why": why, "amount": amount, "children": {"columns": cols, "rows": children}})
    rows.sort(key=lambda r: -abs(r["amount"]))
    left = round(total - sum(r["amount"] for r in rows), 2)
    if abs(left) >= 0.005:
        rows.append({"line": "Rounding" if abs(left) < 0.1 else "Not explained", "why": None, "amount": left})
    return [_table("What it is made of", [_col("line", ""), _col("amount", "Amount", "signed")], rows, {"line": "Other changes", "amount": total}, "Click a line to see the accounts.")]


REST_LINES = {
    "exercise": ("Stock options and share awards exercised", "Money or shares you received from them. The investment result does not count it."),
    "currency": ("Currency moves on foreign money", "The balance of accounts in another currency, worth more or less in euros than before."),
    "valued": ("Positions valued differently", "Net worth and the investment result do not value these positions the same way, mostly a short position, which net worth does not count."),
    "shares": ("Shares moved in or out", "Shares or coins that arrived or left without a purchase or sale. Between two of your own accounts, the two sides cancel out."),
    "other_cash": ("Fees and interest of the broker", "Cash charged or paid by the broker that belongs to no security, so it is in no security's result."),
    "cash": ("Purchases and sales without matching cash", "What was bought and sold in the account differs from what your bank accounts paid and received: paid in another year, held as cash at the broker, or entered on one side only."),
    "uncounted": ("Entries that are neither income nor spending", "Entries with no category, or with a category of another type, in bank, cash, card and loan accounts."),
    "both": ("Investments inside a pension", "Their result is part of both the investment result and the pension, so it is taken off once."),
    "transfers": ("Transfers between your own accounts", "The two sides differ by a little: different exchange rates, or one side entered in another year."),
}


def _investment_flows(p: dict, ids) -> list[dict]:
    """Per investment account, what its entries add up to in EUR: as the investment result counts them (reports.get_pnl, cf_ytd_eur), and what it leaves out."""
    return _rows(f"""
        WITH e AS (
            SELECT i.Accounts_Id AS a, i.Action::text AS action, i.Securities_Id AS sec, i.Transactions_Id AS tx,
                   COALESCE(NULLIF(i.Total_Amount_AccCur, 0) * COALESCE(fa.FX_Rate, 1), NULLIF(i.Total_Amount_SecCur, 0) * COALESCE(fs.FX_Rate, 1),
                            CASE WHEN i.Price_Per_Share > 0 THEN i.Quantity * i.Price_Per_Share + sg.n * COALESCE(i.Commission, 0) END * COALESCE(fs.FX_Rate, 1), 0) * sg.n AS flow,
                   COALESCE(i.Total_Amount_AccCur, 0) * COALESCE(fa.FX_Rate, 1) AS amount
            FROM Investments i JOIN Accounts a ON a.Accounts_Id = i.Accounts_Id
            LEFT JOIN Securities s ON s.Securities_Id = i.Securities_Id
            CROSS JOIN LATERAL (SELECT CASE WHEN i.Action IN ('Buy', 'MiscExp', 'ShrIn') THEN 1 WHEN i.Action IN ('Sell', 'Dividend', 'IntInc', 'RtrnCap', 'ShrOut') THEN -1 ELSE 0 END AS n) sg
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = a.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) fa ON TRUE
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = s.Currencies_Id AND Date <= i.Date ORDER BY Date DESC LIMIT 1) fs ON TRUE
            WHERE i.Date BETWEEN %(start)s AND %(end)s {'AND i.Accounts_Id = ANY(%(ids)s)' if ids else ''}),
        booked AS (      -- the bank side of what belongs to no security's result
            SELECT t.Accounts_Id_Target AS a, SUM(t.Total_Amount * COALESCE(f.FX_Rate, 1)) AS amount
            FROM Transactions t JOIN Accounts b ON b.Accounts_Id = t.Accounts_Id
            LEFT JOIN LATERAL (SELECT FX_Rate FROM Historical_FX WHERE Currencies_Id_1 = b.Currencies_Id AND Date <= t.Date ORDER BY Date DESC LIMIT 1) f ON TRUE
            WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date BETWEEN %(start)s AND %(end)s {'AND t.Accounts_Id = ANY(%(ids)s)' if ids else ''}
              AND t.Transactions_Id IN (SELECT tx FROM e WHERE tx IS NOT NULL AND (sec IS NULL OR action IN ('CashIn', 'CashOut', 'MiscInc'))) GROUP BY 1)
        SELECT e.a, SUM(CASE WHEN sec IS NOT NULL AND action NOT IN ('ShrIn', 'ShrOut') THEN flow ELSE 0 END)::float AS cash,
               SUM(CASE WHEN action IN ('ShrIn', 'ShrOut') THEN flow ELSE 0 END)::float AS shares,
               SUM(CASE WHEN action = 'Exercise' THEN e.amount ELSE 0 END)::float AS exercise,
               COALESCE(MAX(b.amount), 0)::float AS other_cash
        FROM e LEFT JOIN booked b ON b.a = e.a GROUP BY e.a""", p)


def details(year: int, part: str, account_ids=None, category: str | None = None, total: float | None = None) -> dict:
    """The tables behind one figure. *category* (Income, Spending and Tax): the entries of that category only.
    *total* is the figure on the page, which "Other changes" is taken apart to."""
    if part not in PARTS:
        raise ValueError("unknown figure")
    ids = _ids(accounts_key(account_ids))
    start, end, partial = _year_bounds(year)
    prev_end = f"{year - 1}{end[4:]}" if partial else f"{year - 1}-12-31"
    if prev_end[5:] == "02-29":
        prev_end = f"{year - 1}-02-28"
    p = {"start": start, "end": end, "ids": ids}
    if category is not None:
        if part not in _CAT_TYPES:
            raise ValueError("this figure has no categories")
        rows = _category_tx(part, category, p, ids)
        return {"tables": [_table(category, _TX_COLS[:-1] + [_col("amount", "Amount", "eur")], rows)]}
    if part in _CAT_TYPES:
        value, tables = _money(part, year, start, end, prev_end, ids)
    elif part == "net_worth":
        rows = _by_part(_accounts(start, end, ids))
        value = _sum(rows, "end")
        tables = [_table("By account", [_col("part_label", "Part"), _col("account", "Account")] + _VALUE_COLS, rows,
                         {"part_label": "Net worth", "start": _sum(rows, "start"), "end": value, "change": _sum(rows, "change")})]
    elif part == "saved":
        value, tables = _saved(year, start, end, prev_end, ids)
    elif part == "investments":
        value, tables = _investments(end, ids)
    elif part in ("pension", "assets"):
        value, tables = _part(part, start, end, p, ids)
    elif part == "moved":
        value, tables = _moved(start, end, p, ids)
    else:
        value = _f(total)
        tables = _rest(start, end, ids, value)
    return {"year": year, "part": part, "start": start, "end": end, "total": value, "tables": tables}
