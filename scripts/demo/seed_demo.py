"""Fill an empty Oikos database with a made-up household for the public demo.

Run inside the demo's app container, against the demo's own database only:
    python scripts/demo/seed_demo.py /seed/prices.csv

Every name, amount and account is invented: a couple with a salary, rent, a card, savings, a broker and a workplace pension, three
years of history ending today. Prices are real public closing prices for a few well-known securities, read from prices.csv
(ticker,date,close — and FX:USD,date,rate for USD→EUR), which docker/demo/reset.sh exports each night. The result has the same
shape every night (fixed random seed), moved forward to the current date.

The visitor's user is created here: "demo", read-only, mapped to every account and sharing the household's Plan, Retirement plans
and Budgets. Its password is random and thrown away — the demo's sign-in is the one-click button (api/demo.py).
"""
import csv
import datetime as dt
import os
import random
import secrets
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import bcrypt

from database.connection import get_connection

TODAY = dt.date.today()
START = dt.date(TODAY.year - 3, TODAY.month, 1)
DEMO_USER = (os.environ.get("OIKOS_DEMO_USER") or "demo").strip()
TICKERS = {"VWCE.DE": "ETF", "EUNL.DE": "ETF", "AAPL": "Stock", "MSFT": "Stock"}

random.seed(42)
conn = get_connection()
conn.autocommit = False
cur = conn.cursor()


def one(sql, args=()):
    cur.execute(sql, args)
    r = cur.fetchone()
    return r[0] if r else None


def currency(code):
    return one("SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = %s", (code,))


def category(path, kind="Expense"):
    """A category by its full path ("Bills : Water & Sewer"), created where missing. By path, not by bare name: the reference
    data has the same name in several places (Water exists only under Vacation : Lodging)."""
    parent = None
    for name in [x.strip() for x in path.split(":")]:
        cid = one("""SELECT Categories_Id FROM Categories WHERE Categories_Name = %s AND Categories_Id_Parent IS NOT DISTINCT FROM %s
                     ORDER BY Categories_Id LIMIT 1""", (name, parent))
        parent = cid or one("""INSERT INTO Categories (Categories_Name, Categories_Type, Categories_Id_Parent) VALUES (%s, %s, %s)
                               RETURNING Categories_Id""", (name, kind, parent))
    return parent


_payees = {}


def payee(name):
    if name not in _payees:
        _payees[name] = one("SELECT Payees_Id FROM Payees WHERE Payees_Name = %s", (name,)) \
            or one("INSERT INTO Payees (Payees_Name) VALUES (%s) RETURNING Payees_Id", (name,))
    return _payees[name]


def month_iter():
    d = START
    while d <= TODAY:
        yield d
        d = (d + dt.timedelta(days=32)).replace(day=1)


def on(m, day):
    x = m.replace(day=min(day, 28))
    return x if x <= TODAY else None


# ── safety: only ever an empty database ────────────────────────────────────────────────────────────────────────────────────
if one("SELECT count(*) FROM Accounts") or one("SELECT count(*) FROM Transactions"):
    sys.exit("This database already has accounts or transactions: the demo seed only fills an empty one.")

EUR, USD = currency("EUR"), currency("USD")

# ── prices (public market data) ───────────────────────────────────────────────────────────────────────────────────────────
px, fx = {}, {}
sec = {t: one("SELECT Securities_Id FROM Securities WHERE Ticker = %s ORDER BY Securities_Id LIMIT 1", (t,)) for t in TICKERS}
missing = [t for t, i in sec.items() if not i]
if missing:
    sys.exit(f"Securities missing from the reference data: {missing}")
# The funds' published breakdown (asset mix, sectors, countries, Morningstar style), for Portfolio X-Ray: funds.json next to
# prices.csv, exported by reset.sh. Optional: without it the X-Ray shows the funds as "uncovered".
FUND_COLS = ["asset_cash_pct", "asset_stock_pct", "asset_bond_pct", "asset_preferred_pct", "asset_convertible_pct", "asset_other_pct",
             "sector_weightings", "category_name", "fund_family", "legal_type", "expense_ratio_pct", "category_avg_expense_ratio_pct",
             "total_net_assets", "bond_ratings", "equity_pe", "equity_pb", "equity_ps", "equity_pcf", "equity_median_market_cap",
             "morningstar_style_box", "morningstar_category", "morningstar_broad_category", "morningstar_portfolio_date"]
funds_file = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), "funds.json")
if os.path.exists(funds_file):
    import json
    from psycopg2.extras import Json
    for f in json.load(open(funds_file)) or []:
        sid = sec.get(f.get("ticker"))
        if not sid:
            continue
        vals = [Json(f.get(c)) if c in ("sector_weightings", "bond_ratings") and f.get(c) is not None else f.get(c) for c in FUND_COLS]
        cur.execute(f"""INSERT INTO Fund_Composition (Securities_Id, {", ".join(FUND_COLS)}, Last_Updated)
                        VALUES (%s, {", ".join(["%s"] * len(FUND_COLS))}, now())
                        ON CONFLICT (Securities_Id) DO UPDATE SET {", ".join(f"{c} = EXCLUDED.{c}" for c in FUND_COLS)}""", [sid] + vals)
        cur.execute("DELETE FROM Fund_Country_Exposure WHERE Securities_Id = %s", (sid,))
        for e in f.get("countries") or []:
            cur.execute("""INSERT INTO Fund_Country_Exposure (Securities_Id, Kind, Country, Weight_Pct, Source, As_Of, Origin)
                           VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                        (sid, e["kind"], e["country"], e["weight_pct"], e.get("source"), e.get("as_of"), e.get("origin")))

with open(sys.argv[1], newline="") as fh:
    for ticker, day, value in csv.reader(fh):
        if ticker == "FX:USD":
            fx[day] = float(value)
        elif ticker in sec:
            px[(ticker, day)] = float(value)
cur.executemany("INSERT INTO Historical_Prices (Securities_Id, Date, Close, Source) VALUES (%s, %s, %s, 'demo') ON CONFLICT DO NOTHING",
                [(sec[t], d, c) for (t, d), c in px.items()])
cur.executemany("INSERT INTO Historical_FX (Currencies_Id_1, Currencies_Id_2, Date, FX_Rate) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                [(USD, EUR, d, r) for d, r in fx.items()])


def near(table, key, d):
    for k in range(10):
        day = str(d - dt.timedelta(days=k))
        v = table.get((key, day) if key else day)
        if v:
            return v, day
    return None, None


# ── institutions and accounts ─────────────────────────────────────────────────────────────────────────────────────────────
def institution(name, kind):
    return one("INSERT INTO Institutions (Institutions_Name, Institutions_Type) VALUES (%s, %s) RETURNING Institutions_Id", (name, kind))


BANK, BROKER, PENSION = institution("Demo Bank", "Bank"), institution("Demo Broker", "Broker"), institution("Demo Pension Fund", "Pension Fund")
# Net Worth → Credit Rating: made-up ratings for the made-up bank and broker, the real ones for the two companies
cur.execute("UPDATE Institutions SET Moodys = 'Baa1', S_P = 'BBB', Fitch = 'BBB+', Ratings_Checked = CURRENT_DATE WHERE Institutions_Id = %s", (BANK,))
cur.execute("UPDATE Institutions SET S_P = 'A-', Ratings_Checked = CURRENT_DATE WHERE Institutions_Id = %s", (BROKER,))
for ticker, name, moodys, sp in (("AAPL", "Apple Inc", "Aaa", "AA+"), ("MSFT", "Microsoft Corp", "Aaa", "AAA")):
    issuer = one("INSERT INTO Issuers (Issuers_Name, Moodys, S_P, Ratings_Checked) VALUES (%s, %s, %s, CURRENT_DATE) RETURNING Issuers_Id", (name, moodys, sp))
    cur.execute("UPDATE Securities SET Issuer_Id = %s WHERE Ticker = %s", (issuer, ticker))


def account(name, kind, inst, **kw):
    cols = ["Accounts_Name", "Accounts_Type", "Institutions_Id", "Currencies_Id", "Is_Active"] + list(kw)
    vals = [name, kind, inst, EUR, True] + list(kw.values())
    return one(f"INSERT INTO Accounts ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(vals))}) RETURNING Accounts_Id", vals)


CHK = account("Everyday Checking", "Checking", BANK)
SAV = account("Rainy-Day Savings", "Savings", BANK)
CARD = account("Visa Card", "Credit Card", BANK, Credit_Limit=3000, Statement_Day=5)
BCASH = account("Brokerage Cash", "Cash", BROKER)
BRK = account("Brokerage", "Brokerage", BROKER, Accounts_Id_Linked=BCASH)
PEN = account("Workplace Pension", "Pension", PENSION)
CAR = account("Family Car", "Vehicle", None)

# Short name used below → the category's path and type.
C = {n: category(path, k) for n, path, k in [
    ("Wages & Salary", "Wages & Salary", "Income"), ("Bonus", "Wages & Salary : Bonus", "Income"),
    ("Interest Income", "Interest Income", "Interest"), ("Rent", "Household : Rent", "Expense"),
    ("Electricity", "Bills : Electricity", "Expense"), ("Internet", "Bills : Telephone & Internet", "Expense"),
    ("Water", "Bills : Water & Sewer", "Expense"), ("Groceries", "Groceries", "Expense"), ("Restaurants", "Food : Dining Out", "Expense"),
    ("Fuel", "Automobile : Gasoline", "Expense"), ("Pharmacy", "Healthcare : Prescriptions", "Expense"), ("Clothing", "Clothing", "Expense"),
    ("Holidays", "Vacation : Travel", "Expense"), ("Gym", "Leisure : Gym", "Expense"), ("Streaming", "Leisure : Streaming", "Expense"),
    ("Furniture", "Household : Furnishings", "Expense"), ("Pension", "Insurance : Pension", "Expense"), ("Depreciation", "Automobile : Depreciation", "Expense"),
    # Type Transfer: kept out of income and spending, and the opening balances are no longer "uncategorized" on the Dashboard.
    ("Opening Balance", "Opening Balance", "Transfer")]}

# ── everyday money ────────────────────────────────────────────────────────────────────────────────────────────────────────
rows = []            # (account, date, payee, description, amount, category, transfer target)


def tx(acc, d, pay, amt, cat=None, desc="", target=None):
    if d:
        rows.append((acc, d, payee(pay) if pay else None, desc, round(amt, 2), C.get(cat) if cat else None, target))


tx(CHK, START, "Opening Balance", 4200, "Opening Balance", "Opening balance")
tx(SAV, START, "Opening Balance", 6000, "Opening Balance", "Opening balance")
tx(CAR, START, "Opening Balance", 21000, "Opening Balance", "Purchase value")
card_month = {}
pension = [(START, "CashIn", 18000, "Transferred-in pension")]
for m in month_iter():
    salary = 3400 if m < dt.date(TODAY.year, 1, 1) else 3550

    def card(day, pay, amt, cat, desc=""):
        x = on(m, day)
        if x:
            tx(CARD, x, pay, -amt, cat, desc)
            card_month[(x.year, x.month)] = card_month.get((x.year, x.month), 0) + amt

    tx(CHK, on(m, 25), "Acme Ltd", salary, "Wages & Salary", "Salary")
    if m.month == 12:
        tx(CHK, on(m, 20), "Acme Ltd", 1500, "Bonus", "Year-end bonus")
    tx(CHK, on(m, 2), "Home Lettings", -950, "Rent", "Rent")
    tx(CHK, on(m, 8), "Power Co", -round(random.uniform(55, 120), 2), "Electricity", "Electricity")
    tx(CHK, on(m, 12), "Fiber Net", -42.90, "Internet", "Home internet and phone")
    if m.month % 2 == 0:
        tx(CHK, on(m, 15), "Water Co", -round(random.uniform(22, 35), 2), "Water", "Water")
    tx(CHK, on(m, 3), "City Gym", -45, "Gym", "Membership")
    tx(CHK, on(m, 26), None, -400, None, "Monthly saving", SAV)
    tx(CHK, on(m, 26), None, -720, None, "Monthly investing", BCASH)
    tx(CHK, on(m, 27), "Demo Pension Fund", -200, "Pension", "Voluntary pension contribution")
    if on(m, 27):
        pension.append((on(m, 27), "CashIn", 200, "Voluntary contribution"))
    if on(m, 25):
        pension.append((on(m, 25), "CashIn", 250, "Employer contribution"))
    tx(SAV, on(m, 28), "Demo Bank", round(random.uniform(9, 16), 2), "Interest Income", "Interest")
    for wd in (2, 9, 16, 23):
        card(wd + random.randint(0, 3), "Super Market", round(random.uniform(55, 135), 2), "Groceries")
    for _ in range(random.randint(1, 3)):
        card(random.randint(1, 28), "Corner Bistro", round(random.uniform(28, 85), 2), "Restaurants")
    for _ in range(2):
        card(random.randint(1, 28), "Fuel Station", round(random.uniform(48, 70), 2), "Fuel")
    card(6, "StreamFlix", 13.99, "Streaming")
    card(11, "TuneBox", 10.99, "Streaming")
    if random.random() < 0.4:
        card(random.randint(1, 28), "Pharmacy", round(random.uniform(12, 45), 2), "Pharmacy")
    if random.random() < 0.35:
        card(random.randint(1, 28), "Style Store", round(random.uniform(40, 160), 2), "Clothing")
    if m.month in (7, 8) and random.random() < 0.8:
        card(random.randint(1, 28), "Travel Booking", round(random.uniform(350, 900), 2), "Holidays", "Summer holiday")
    if m.month == 1 and m > START:
        tx(CAR, on(m, 15), None, -2100, "Depreciation", "Yearly depreciation")
# A sofa in 12 instalments that stopped after the sixth: Recurring → Missing, and its alert on the Dashboard
sofa = (TODAY.replace(day=10) - dt.timedelta(days=31 * 8)).replace(day=10)
for k in range(1, 7):
    tx(CHK, sofa, "Nordic Sofas", -60, "Furniture", f"Corner sofa - {k:02d}/12")
    sofa = (sofa.replace(day=1) + dt.timedelta(days=32)).replace(day=10)
for (y, mo), amt in card_month.items():
    pay = (dt.date(y, mo, 1) + dt.timedelta(days=32)).replace(day=5)
    if pay <= TODAY:
        tx(CHK, pay, None, -round(amt, 2), None, "Card payment", CARD)

for acc, d, pay, desc, amt, cat, tgt in rows:
    cleared = d <= TODAY - dt.timedelta(days=3)
    reconciled = d < TODAY.replace(day=1)
    if tgt:
        t = one("SELECT nextval('transfers_id_seq')")
        for a, b, v in ((acc, tgt, amt), (tgt, acc, -amt)):
            cur.execute("""INSERT INTO Transactions (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared, Reconciled, Is_Draft,
                           Accounts_Id_Target, Transfers_Id) VALUES (%s, %s, %s, %s, %s, %s, %s, false, %s, %s)""",
                        (a, d, pay, desc, v, cleared, reconciled, b, t))
    else:
        tid = one("""INSERT INTO Transactions (Accounts_Id, Date, Payees_Id, Description, Total_Amount, Cleared, Reconciled, Is_Draft)
                     VALUES (%s, %s, %s, %s, %s, %s, %s, false) RETURNING Transactions_Id""", (acc, d, pay, desc, amt, cleared, reconciled))
        cur.execute("INSERT INTO Splits (Transactions_Id, Categories_Id, Amount) VALUES (%s, %s, %s)", (tid, cat, amt))

# Pension: contributions and yearly returns, no securities
for y in range(START.year, TODAY.year):
    pension.append((dt.date(y, 12, 31), "IntInc", round(random.uniform(1300, 2100), 2), "Annual return"))
for d, action, amt, desc in pension:
    if d >= START:
        cur.execute("""INSERT INTO Investments (Accounts_Id, Date, Action, Quantity, Price_Per_Share, Commission, Total_Amount_AccCur,
                       Total_Amount_SecCur, FX_Rate, Description) VALUES (%s, %s, %s, 0, 0, 0, %s, %s, 1, %s)""", (PEN, d, action, amt, amt, desc))
conn.commit()

# ── investing: monthly ETF buys, two shares twice a year (the app's own code books the cash legs) ──────────────────────
from api.routers.investments import create_investment  # noqa: E402

buys = 0


def buy(ticker, d, budget):
    global buys
    p, day = near(px, ticker, d)
    if not p:
        return
    usd = ticker in ("AAPL", "MSFT")
    r = near(fx, None, d)[0] if usd else 1.0
    if not r:
        return
    q = max(1, int(budget / (p * r)))
    comm = 2.0 if usd else 1.5
    create_investment({"accounts_id": BRK, "securities_id": sec[ticker], "date": day, "action": "Buy", "quantity": q, "price_per_share": p,
                       "commission": comm, "fx_rate": r, "total_amount_acccur": round(q * p * r + comm, 2),
                       "total_amount_seccur": round(q * p + comm / r, 2), "instrument_type": TICKERS[ticker], "cash_account_id": BCASH})
    buys += 1


for m in month_iter():
    d = on(m, 28)
    if not d:
        continue
    buy("VWCE.DE" if m.month % 3 else "EUNL.DE", d, 420)
    if m.month in (3, 9):
        buy("AAPL", d, 900)
    if m.month in (6, 12):
        buy("MSFT", d, 900)

# ── plans, budgets, goals, recurring, card rate ───────────────────────────────────────────────────────────────────────────
nxt = lambda day: (TODAY.replace(day=day) if TODAY.day < day else (TODAY.replace(day=1) + dt.timedelta(days=32)).replace(day=day))
for name, acc, pay, amt, day, tgt in [("Salary", CHK, "Acme Ltd", 3550, 25, None), ("Rent", CHK, "Home Lettings", -950, 2, None),
                                      ("Internet", CHK, "Fiber Net", -42.90, 12, None), ("Gym", CHK, "City Gym", -45, 3, None),
                                      ("Monthly saving", CHK, None, -400, 26, SAV), ("Monthly investing", CHK, None, -720, 26, BCASH)]:
    cur.execute("""INSERT INTO Recurring_Templates (Name, Accounts_Id, Payees_Id, Description, Total_Amount, Periodicity, Next_Due_Date,
                   Auto_Confirm, Active, Accounts_Id_Target) VALUES (%s, %s, %s, %s, %s, 'Monthly', %s, false, true, %s)""",
                (name, acc, payee(pay) if pay else None, name, amt, nxt(day), tgt))
from database.queries import ensure_budgets_table  # noqa: E402  (Annual_Budgets is created on first use)

ensure_budgets_table()
# A monthly budget for every spending category, all of last year and this year (Budget & Spending compares year to date).
for cat, amt in [("Rent", 950), ("Groceries", 420), ("Restaurants", 150), ("Fuel", 130), ("Electricity", 95), ("Internet", 43),
                 ("Water", 15), ("Gym", 45), ("Streaming", 25), ("Pharmacy", 15), ("Clothing", 70), ("Holidays", 110),
                 ("Pension", 200), ("Depreciation", 175)]:
    for y in (TODAY.year - 1, TODAY.year):
        for mo in range(1, 13):
            cur.execute("INSERT INTO Budgets (Year, Month, Categories_Id, Budget_Amount) VALUES (%s, %s, %s, %s)", (y, mo, C[cat], amt))
        # Budget & Spending compares against the yearly budget (Annual_Budgets); no owner = the household's
        cur.execute("INSERT INTO Annual_Budgets (Year, Categories_Id, Budget_Amount) VALUES (%s, %s, %s)", (y, C[cat], amt * 12))
cur.execute("INSERT INTO Goals (Goal_Name, Target_Amount, Target_Date, Current_Amount, Notes, Is_Active) VALUES (%s, %s, %s, %s, %s, true)",
            ("Emergency fund: six months of spending", 15000, dt.date(TODAY.year + 1, 6, 30), 0, "Kept in Rainy-Day Savings"))
cur.execute("INSERT INTO Goals (Goal_Name, Target_Amount, Target_Date, Current_Amount, Notes, Is_Active) VALUES (%s, %s, %s, %s, %s, true)",
            ("New car deposit", 8000, dt.date(TODAY.year + 2, 3, 31), 2500, None))
for k, (title, details) in enumerate([("Review the card statement", "Check every line before the payment date"),
                                       ("Rebalance the brokerage", "ETFs back to 80%, shares 20%"),
                                       ("Raise the pension contribution", "From 200 to 250 a month after the pay rise"),
                                       ("Compare home insurance quotes", None)]):
    cur.execute("""INSERT INTO Plan_Items (Plan_Name, Due_Date, Title, Details, Status, Sort_Order) VALUES (%s, %s, %s, %s, 'open', %s)""",
                ("Household " + str(TODAY.year + (1 if TODAY.month == 12 else 0)), TODAY + dt.timedelta(days=3 + 9 * k), title, details, k))
# Two kinds of label: one per summer holiday, and one for everything the home costs, which the Rent and Internet templates carry too.
home = one("INSERT INTO Labels (Labels_Name, Notes) VALUES ('Home', 'What the flat costs') RETURNING Labels_Id")
cur.execute("UPDATE Transactions t SET Labels_Ids = ARRAY[%s] FROM Splits s WHERE s.Transactions_Id = t.Transactions_Id AND s.Categories_Id = ANY(%s)",
            (home, [C[c] for c in ("Rent", "Electricity", "Water", "Internet")]))
cur.execute("UPDATE Recurring_Templates SET Labels_Ids = ARRAY[%s] WHERE Name IN ('Rent', 'Internet')", (home,))
cur.execute("SELECT DISTINCT EXTRACT(YEAR FROM t.Date)::int FROM Transactions t JOIN Splits s USING (Transactions_Id) WHERE s.Categories_Id = %s ORDER BY 1", (C["Holidays"],))
for (y,) in cur.fetchall():
    trip = one("INSERT INTO Labels (Labels_Name) VALUES (%s) RETURNING Labels_Id", (f"Summer holiday {y}",))
    cur.execute("""UPDATE Transactions t SET Labels_Ids = ARRAY[%s] FROM Splits s
                   WHERE s.Transactions_Id = t.Transactions_Id AND s.Categories_Id = %s AND EXTRACT(YEAR FROM t.Date) = %s""", (trip, C["Holidays"], y))
# What is left of these yearly budgets goes into the next year
for cat in ("Holidays", "Clothing"):
    cur.execute("INSERT INTO Budget_Carryover (Categories_Id, From_Year) VALUES (%s, %s)", (C[cat], TODAY.year - 1))
cur.execute("""INSERT INTO Card_Interest_Rates (Accounts_Id, Effective_From, Purchase_Rate_Pct, Cash_Rate_Pct, Levy_Pct, Late_Surcharge_Pct)
               VALUES (%s, %s, 17.5, 19.5, 0.6, 2.5)""", (CARD, START))

# ── the visitor's user ────────────────────────────────────────────────────────────────────────────────────────────────────
hash_ = bcrypt.hashpw(secrets.token_urlsafe(32).encode(), bcrypt.gensalt()).decode()
uid = one("""INSERT INTO Users (Username, Password_Hash, Role, Shares_Household) VALUES (%s, %s, 'readonly', true)
             ON CONFLICT (Username) DO UPDATE SET Role = 'readonly', Shares_Household = true, Password_Hash = EXCLUDED.Password_Hash
             RETURNING Users_Id""", (DEMO_USER, hash_))
cur.execute("DELETE FROM User_Account_Access WHERE Users_Id = %s", (uid,))
cur.executemany("INSERT INTO User_Account_Access (Users_Id, Accounts_Id) VALUES (%s, %s)",
                [(uid, a) for a in (CHK, SAV, CARD, BCASH, BRK, PEN, CAR)])
conn.commit()
conn.close()

# ── balances and holdings, as the app computes them ───────────────────────────────────────────────────────────────────────
from database.crud import update_accounts_balances, update_holdings, update_investment_balances  # noqa: E402

update_accounts_balances()
update_investment_balances()
update_holdings()
print(f"demo seeded: {len(rows)} transactions, {buys} buys, {len(px)} prices, {len(fx)} fx rates, user {DEMO_USER}")
