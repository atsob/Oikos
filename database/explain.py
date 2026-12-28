"""Explain this: why a payment, a category over its budget or a change in net worth is what it is.

The reasons are looked up in the user's own data and shown as they are. No AI writes here: tried on these facts, the local model kept the amounts but tied them
together wrongly, and they already are plain sentences. Each function returns {title, main, facts: [text]}: main is the reason that matters most."""
from datetime import date, timedelta

from database.connection import get_db

_FX = "(CASE WHEN cur.Currencies_ShortName = 'EUR' THEN 1 ELSE COALESCE((SELECT f.FX_Rate FROM Historical_FX f WHERE f.Currencies_Id_1 = a.Currencies_Id AND f.Date <= t.Date ORDER BY f.Date DESC LIMIT 1), 1) END)"
_CAT = """WITH RECURSIVE ch AS (SELECT Categories_Id, Categories_Name::text AS path, Categories_Type::text AS type FROM Categories WHERE Categories_Id_Parent IS NULL
    UNION ALL SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name, c.Categories_Type::text FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)"""


def _eur(v: float) -> str:
    return f"{'-' if round(v, 2) < 0 else ''}€{abs(v):,.2f}"


def _signed(v: float) -> str:
    return ("+" if v > 0 else "") + _eur(v)


def _d(d) -> str:
    return (d if isinstance(d, date) else date.fromisoformat(str(d)[:10])).strftime("%d/%m/%Y")


def _times(n: int) -> str:
    return "once" if n == 1 else f"{n} times"


# ── A transaction ─────────────────────────────────────────────────────────────

def transaction(tx_id: int) -> dict:
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("""SELECT t.Date, t.Total_Amount::float8, t.Payees_Id, p.Payees_Name, t.Description, a.Accounts_Name, cur.Currencies_ShortName, t.Accounts_Id,
                              t.Transfers_Id IS NOT NULL OR t.Accounts_Id_Target IS NOT NULL, COALESCE(t.Is_Draft, FALSE)
                       FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
                       LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id WHERE t.Transactions_Id = %s""", (tx_id,))
        row = cur.fetchone()
        if not row:
            raise ValueError("This transaction no longer exists")
        day, amount, payee_id, payee, text, account, ccy, account_id, transfer, draft = row
        money = (lambda v: _eur(v)) if ccy == "EUR" else (lambda v: f"{v:,.2f} {ccy}")
        size, what = abs(amount), "received" if amount > 0 else "paid"
        facts = [f"{money(size)} {what} on {_d(day)}{' as a transfer' if transfer else ''}, account {account}" + (f", payee {payee}" if payee else "") + (f", description “{text}”" if text else "") + "."]
        main = "It moves money between your accounts, so it is neither income nor spending." if transfer else "Nothing about it stands out."
        if draft:
            facts.append("It is a draft, so it does not count yet.")
        cur.execute(_CAT + """ SELECT ch.path, ch.Categories_Id, ch.type, SUM(s.Amount)::float8 FROM Splits s JOIN ch ON ch.Categories_Id = s.Categories_Id
                              WHERE s.Transactions_Id = %s GROUP BY 1, 2, 3 ORDER BY ABS(SUM(s.Amount)) DESC""", (tx_id,))
        cats = cur.fetchall()
        if len(cats) > 1:
            facts.append("It is split over " + ", ".join(f"{c[0]} {money(abs(c[3]))}" for c in cats[:6]) + ".")
        same = "t.Payees_Id = %(payee)s AND t.Transactions_Id <> %(id)s AND SIGN(t.Total_Amount) = SIGN(%(amount)s::numeric) AND a.Currencies_Id = (SELECT Currencies_Id FROM Accounts WHERE Accounts_Id = %(account)s) AND NOT COALESCE(t.Is_Draft, FALSE)"
        p = {"payee": payee_id, "id": tx_id, "amount": amount, "account": account_id, "day": day}
        if payee_id and not transfer:
            cur.execute(f"""SELECT t.Date, ABS(t.Total_Amount)::float8, a.Accounts_Name FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
                            WHERE {same} AND t.Date <= %(day)s ORDER BY t.Date DESC, t.Transactions_Id DESC""", p)
            before = cur.fetchall()
            year = sorted(v for d, v, _ in before if d >= day - timedelta(days=365))
            if not before:
                main = f"It is the first time you {'received money from' if amount > 0 else 'paid'} {payee}."
            else:
                facts.append(f"The time before was {money(before[0][1])} on {_d(before[0][0])}.")
                if len(year) >= 3:
                    middle = year[len(year) // 2] if len(year) % 2 else (year[len(year) // 2 - 1] + year[len(year) // 2]) / 2
                    k = size / middle if middle else 1
                    how = f"{k:.1f} times that" if k >= 1.5 else "less than half of that" if k < 0.5 else "about the same" if 0.9 <= k <= 1.1 else "a little more" if k > 1 else "a little less"
                    main = f"It is {k:.1f} times what is usual for {payee}." if k >= 1.5 else f"It is much less than usual for {payee}." if k < 0.5 else f"It is about what is usual for {payee}."
                    facts.append(f"In the 12 months before, {payee} came up {_times(len(year))}, usually for about {money(middle)} (from {money(year[0])} to {money(year[-1])}). This one is {how}.")
                if len(before) >= 4 and size > max(v for _, v, _ in before) + 0.005:
                    facts.append(f"It is the largest one ever for {payee}; the largest before was {money(max(v for _, v, _ in before))}.")
                elif len(before) >= 4 and (bigger := next((d for d, v, _ in before if v >= size - 0.005), None)) and (day - bigger).days > 180:
                    facts.append(f"It is the largest one for {payee} since {_d(bigger)}.")
                twin = next(((d, a) for d, v, a in before if abs(v - size) < 0.005 and (day - d).days <= 2), None)
                if twin and size >= 5:
                    main = "It may be there twice."
                    facts.append(f"The same amount to the same payee is also there on {_d(twin[0])} in {twin[1]}: check that it was not charged twice.")
                steady = [d for d, v, _ in before if abs(v - size) < 0.005 and d < day - timedelta(days=2)]
                if len(steady) >= 3:
                    facts.append(f"Exactly this amount was there {_times(len(steady))} before, the last time on {_d(steady[0])}.")
            cur.execute("""SELECT Name, Periodicity, Total_Occurrences FROM Recurring_Templates t WHERE Payees_Id = %s AND Active AND ABS(ABS(Total_Amount) - %s) <= 0.05 * %s ORDER BY Templates_Id LIMIT 1""", (payee_id, size, size))
            if r := cur.fetchone():
                facts.append(f"It matches your recurring template “{r[0]}” ({str(r[1]).lower()}).")
        if cats and cats[0][2] not in ("Transfer", "Investment", "Trading") and not transfer:
            path, cid, kind, _ = cats[0]
            first = day.replace(day=1)
            nxt = (first + timedelta(days=32)).replace(day=1)
            start = first.replace(year=first.year - 1)
            sign = 1 if amount > 0 else -1
            cur.execute(f"""SELECT date_trunc('month', t.Date)::date, SUM(s.Amount * {_FX})::float8 FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
                            JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id
                            WHERE s.Categories_Id = %s AND t.Date >= %s AND t.Date < %s AND t.Transfers_Id IS NULL AND NOT COALESCE(t.Is_Draft, FALSE) GROUP BY 1""", (cid, start, nxt))
            months = {m: v * sign for m, v in cur.fetchall()}
            usual = sum(v for m, v in months.items() if m < first) / 12
            if months.get(first) and usual > 0:
                facts.append(f"{path} is at {_eur(months[first])} in {first:%B %Y}, this one included; an average month of the 12 before was {_eur(usual)}.")
        return {"title": f"{payee or text or 'Transaction'}, {money(amount)}", "main": main, "facts": facts}


# ── A category against its budget ─────────────────────────────────────────────

def budget(year: int, category_id: int) -> dict:
    from api.routers.reports import get_budget_vs_actual
    row = next((r for r in get_budget_vs_actual(year=year, ref_years=2) if int(r["categories_id"]) == category_id), None)
    if not row:
        raise ValueError("Nothing was spent or planned in this category")
    today = date.today()
    running = year == today.year
    end = today if running else date(year, 12, 31)
    prev_end = end.replace(year=year - 1, day=min(end.day, 28) if end.month == 2 else end.day)
    name, spent, have = row["categories_name"], float(row["actual_amount"]), float(row["available_amount"])
    facts = [f"{name}: {_eur(spent)} spent in {year}{' so far' if running else ''}, " + (f"with {_eur(have)} to spend." if have else "and no budget is set for it.")]
    if row["carried_in"]:
        facts.append(f"Of that, {_signed(row['carried_in'])} came over from the years before.")
    if have > 0:
        facts.append(f"That is {_eur(spent - have)} over the budget." if spent > have else f"{_eur(have - spent)} is left." if have - spent >= 0.005 else "The budget is used up exactly.")
        if running and spent > 0:
            due = have * ((today - date(year, 1, 1)).days + 1) / 365
            facts.append(f"By today {_eur(due)} would be in step with the year.")
    with get_db() as conn, conn.cursor() as cur:
        cur.execute(f"""SELECT t.Date, COALESCE(p.Payees_Name, t.Description, '(no payee)'), (-s.Amount * {_FX})::float8, COALESCE(NULLIF(s.Memo, ''), t.Description, '')
                        FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id
                        JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND s.Categories_Id = %s AND t.Transfers_Id IS NULL AND ((t.Date BETWEEN %s AND %s) OR (t.Date BETWEEN %s AND %s)) ORDER BY 3 DESC""",
                    (category_id, date(year, 1, 1), end, date(year - 1, 1, 1), prev_end))
        rows = cur.fetchall()
    now, before = [r for r in rows if r[0].year == year], [r for r in rows if r[0].year == year - 1]
    if before:
        was = sum(r[2] for r in before)
        facts.append(f"In {'the same days of ' if running else ''}{year - 1} it was {_eur(was)}, " + ("the same as now" if abs(spent - was) < 0.005 else f"so {_eur(abs(spent - was))} {'more' if spent > was else 'less'} now")
                     + f". Payments: {len(now)} now, {len(before)} then.")
    by, by_before = {}, {}
    for d, group in ((by, now), (by_before, before)):
        for r in group:
            d[r[1]] = d.get(r[1], 0) + r[2]
    top = sorted(by.items(), key=lambda x: -x[1])[:4]
    if top and len(now) > 1:
        facts.append("Most went to " + ", ".join(f"{n} {_eur(v)}" for n, v in top if v > 0) + ".")
    more = sorted(((n, by.get(n, 0) - by_before.get(n, 0)) for n in set(by) | set(by_before)), key=lambda x: -x[1])
    if before and (up := [(n, v) for n, v in more[:3] if v >= max(20, 0.05 * abs(spent))]):
        facts.append(f"The biggest increases against {year - 1}: " + ", ".join(f"{n} {_signed(v)}" for n, v in up) + ".")
    for r in [r for r in now[:3] if r[2] >= 0.15 * max(spent, 1)] if len(now) > 3 else []:
        facts.append(f"One large payment: {_eur(r[2])} to {r[1]} on {_d(r[0])}" + (f" ({r[3]})" if r[3] and r[3] != r[1] else "") + ".")
    over, large = spent - have, now[0] if now else None
    if not spent:
        main = "Nothing has been spent."
    elif large and large[2] >= 0.4 * spent and len(now) > 1:
        main = f"Mostly one payment: {_eur(large[2])} to {large[1]} on {_d(large[0])}."
    elif before and more and more[0][1] >= max(20, 0.1 * spent):
        main = f"Mostly {more[0][0]}: {_eur(more[0][1])} more than {'in the same days of ' if running else 'in '}{year - 1}."
    elif top:
        main = f"Mostly {top[0][0]}: {_eur(top[0][1])} of {_eur(spent)}."
    else:
        main = "It is made of many small payments."
    if have > 0 and over > 0:
        main = f"{_eur(over)} over. {main}"
    refunds = [r for r in now if r[2] < 0]
    if refunds:
        facts.append(f"Refunds took {_eur(-sum(r[2] for r in refunds))} off.")
    return {"title": f"{name}, {year}", "main": main, "facts": facts}


# ── A change in net worth ─────────────────────────────────────────────────────

_PART = {"cash": "Cash accounts", "investments": "Investments", "pension": "Pension", "assets": "Property, vehicles and other assets", "liabilities": "Credit cards and loans"}


def net_worth(start: str, end: str, account_ids: list[int] | None = None) -> dict:
    from ai.annual_summary import _NW_PART, _cash_flow, _moved_in, _part_moves, _pension_parts
    from api.routers.reports import get_net_worth_by_account, get_pnl_period
    a, b = date.fromisoformat(start), min(date.fromisoformat(end), date.today())
    if a >= b:
        raise ValueError("The From date must be before the To date")
    keep = set(account_ids) if account_ids else None
    mine = lambda i: keep is None or (i is not None and int(i) in keep)
    was: dict[str, float] = {}
    now: dict[str, float] = {}
    accounts: dict[str, float] = {}
    for r in get_net_worth_by_account(start_date=a.isoformat(), end_date=b.isoformat(), grouping="year"):
        side = str(r["period"])[:10]
        if not mine(r["accounts_id"]) or side not in (a.isoformat(), b.isoformat()):
            continue
        v = float(r["balance_eur"] or 0)
        part = "investments" if r.get("is_margin_financing") else _NW_PART.get(str(r["accounts_type"]), "cash")
        sums, sign = (was, -1) if side == a.isoformat() else (now, 1)
        sums[part] = sums.get(part, 0) + v
        accounts[r["accounts_name"]] = accounts.get(r["accounts_name"], 0) + sign * v
    total_was, total = sum(was.values()), sum(now.values())
    change = total - total_was
    facts = [f"Net worth went from {_eur(total_was)} on {_d(a)} to {_eur(total)} on {_d(b)}: {_signed(change)}"
             + (f" ({change / total_was * 100:+.1f}%)." if total_was > 0 else ".")]
    first = (a + timedelta(days=1)).isoformat()                                                 # the balance of the first day is already in it
    flow = _cash_flow(first, b.isoformat(), account_ids)
    came, went = flow["income"] + flow["interest"], flow["expense"] + flow["tax"]
    facts.append(f"Saved from income: {_signed(flow['net'])} ({_eur(came)} came in, {_eur(went)} was spent, taxes included).")
    pnl: dict[int, float] = {}
    for r in get_pnl_period(years=None, from_date=a.isoformat(), to_date=b.isoformat()):
        if mine(r["accounts_id"]) and r["pnl_eur"] is not None and float(r["pnl_eur"]) == float(r["pnl_eur"]):
            pnl[int(r["securities_id"])] = pnl.get(int(r["securities_id"]), 0) + float(r["pnl_eur"])
    explained = flow["net"]
    reasons = [(flow["net"], f"you {'saved' if flow['net'] >= 0 else 'spent more than came in, by'} {_eur(abs(flow['net']))}")]
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Securities_Id, Securities_Name FROM Securities WHERE Securities_Id = ANY(%s)", (list(pnl),))
        names = dict(cur.fetchall())
        cur.execute("SELECT DISTINCT i.Securities_Id FROM Investments i JOIN Accounts x ON x.Accounts_Id = i.Accounts_Id WHERE x.Accounts_Type = 'Pension'")
        pension_only = {r[0] for r in cur.fetchall()}
        moves = _part_moves(first, b.isoformat(), account_ids)
        market = {i: v for i, v in pnl.items() if i not in pension_only}
        if market:
            result = sum(market.values())
            explained += result
            reasons.append((result, f"investments {'gained' if result >= 0 else 'lost'} {_eur(abs(result))}"))
            ranked = sorted(market.items(), key=lambda x: -x[1])
            text = f"Investments {'gained' if result >= 0 else 'lost'} {_eur(abs(result))} with prices, currencies and income together."
            if up := [f"{names.get(i)} {_signed(v)}" for i, v in ranked[:3] if v >= max(1, abs(change) * 0.01)]:
                text += " Best: " + ", ".join(up) + "."
            if down := [f"{names.get(i)} {_signed(v)}" for i, v in ranked[:-4:-1] if v <= -max(1, abs(change) * 0.01)]:
                text += " Worst: " + ", ".join(down) + "."
            facts.append(text)
        pension = _pension_parts(cur, first, b.isoformat(), account_ids)
        if pension["off"] >= 1:
            explained -= pension["off"]
            reasons.append((-pension["off"], f"{_eur(pension['off'])} was withheld from the pension payout as tax or fees"))
            facts.append(f"{_eur(pension['off'])} was withheld from the pension payout as tax or fees: {_eur(pension['paid'])} was paid out and {_eur(pension['paid'] - pension['off'])} reached your bank account.")
        if pension["added"] >= 1:
            explained += pension["added"]
            reasons.append((pension["added"], f"{_eur(pension['added'])} was paid into the pension from outside your bank accounts"))
            facts.append(f"{_eur(pension['added'])} was paid into the pension from outside your bank accounts, for example by an employer.")
        for part, label in (("pension", "The pension itself"), ("assets", "Property, vehicles and other assets")):
            gain = now.get(part, 0) - was.get(part, 0) + moves[part]
            if part == "pension":
                gain += (pension["off"] if pension["off"] >= 1 else 0) - (pension["added"] if pension["added"] >= 1 else 0)
            if abs(gain) >= 1:
                explained += gain
                reasons.append((gain, f"{label[0].lower() + label[1:]} {'gained' if gain > 0 else 'lost'} {_eur(abs(gain))}"))
                facts.append(f"{label} {'gained' if gain > 0 else 'lost'} {_eur(abs(gain))}" + (" in interest and value changes." if part == "pension" else ", apart from money you moved in or out."))
        moved_in, rest = _moved_in(first, b.isoformat(), account_ids), change - explained
        if abs(moved_in) >= 1 and abs(rest - moved_in) <= 0.25 * abs(moved_in):
            rest -= moved_in
            text = f"{_eur(abs(moved_in))} was moved {'in from' if moved_in > 0 else 'out to'} accounts that are not in this preset"
            reasons.append((moved_in, text))
            facts.append(text + ".")
        elif abs(moved_in) >= 1 and abs(rest) >= 1:              # the other side of these moves is in the preset in another way (a trade): only the two together mean something
            text = f"{_eur(abs(rest))} {'came in from' if rest > 0 else 'went to'} accounts that are not in this preset, other things included"
            reasons.append((rest, text))
            facts.append(text + ".")
            rest = 0
        if abs(rest) >= max(10, 0.02 * abs(change)):
            facts.append(f"{_signed(rest)} is from other things, such as transfers with accounts that are not in this list, share moves, broker fees and currency moves on cash.")
        cur.execute(_CAT + f""" SELECT t.Date, COALESCE(p.Payees_Name, t.Description, ''), ch.path, (s.Amount * {_FX})::float8
                        FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id JOIN ch ON ch.Categories_Id = s.Categories_Id
                        JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id JOIN Currencies cur ON cur.Currencies_Id = a.Currencies_Id LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                        WHERE NOT COALESCE(t.Is_Draft, FALSE) AND t.Date > %s AND t.Date <= %s AND t.Transfers_Id IS NULL AND t.Accounts_Id_Target IS NULL AND ch.type IN ('Income', 'Expense', 'Tax')
                          AND (%s::int[] IS NULL OR t.Accounts_Id = ANY(%s::int[])) ORDER BY ABS(s.Amount) DESC LIMIT 4""", (a, b, account_ids, account_ids))
        big = [r for r in cur.fetchall() if abs(r[3]) >= max(100, 0.05 * abs(change))]
    if big:
        facts.append("The largest single amounts: " + "; ".join(f"{_signed(r[3])} {r[1]} on {_d(r[0])} ({r[2]})" for r in big) + ".")
    moved = sorted(((n, v) for n, v in accounts.items() if abs(v) >= max(1, 0.05 * abs(change))), key=lambda x: -abs(x[1]))[:5]
    if moved:
        facts.append("The accounts that changed most: " + ", ".join(f"{n} {_signed(v)}" for n, v in moved) + ".")
    same = sorted((x for x in reasons if x[0] * change > 0), key=lambda x: -abs(x[0]))
    other = sorted((x for x in reasons if x[0] * change < 0 and abs(x[0]) >= 0.1 * abs(change)), key=lambda x: -abs(x[0]))
    main = f"Net worth went {'up' if change > 0 else 'down'} by {_eur(abs(change))}" + (", mainly because " + " and ".join(t for _, t in same[:2 if len(same) > 1 and abs(same[1][0]) >= 0.25 * abs(same[0][0]) else 1]) if same else "")
    main += (", while " + other[0][1] if other else "") + "."
    return {"title": f"Net worth, {_d(a)} to {_d(b)}", "main": main, "facts": facts}
