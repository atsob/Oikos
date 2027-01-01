import os
import time
import logging
import psycopg2
from contextlib import contextmanager
from psycopg2 import pool, extensions
from langchain_community.utilities import SQLDatabase
from config.settings import ENV_CONFIG, DB_URI

log = logging.getLogger(__name__)

DB_CONFIG = {
    'dbname':   ENV_CONFIG['db_name'],
    'user':     ENV_CONFIG['db_user'],
    'password': ENV_CONFIG['db_password'],
    'host':     ENV_CONFIG['db_host'],
    'port':     int(ENV_CONFIG['db_port']),
    'connect_timeout': 10,
    # Apply the local timezone to every session so TIMESTAMPTZ columns are
    # returned in local time (EET/EEST) rather than the PostgreSQL server's UTC.
    # This is a session-level SET; it does not alter the server configuration.
    'options':  f"-c TimeZone={ENV_CONFIG['db_timezone']}",
}

_pool: "pool.SimpleConnectionPool | None" = None

_TZ = ENV_CONFIG['db_timezone']   # e.g. "Europe/Athens"


def _apply_tz(conn) -> None:
    """Explicitly SET TIME ZONE on *conn*.

    Belt-and-suspenders alongside the `options` parameter in DB_CONFIG:
    pooled connections created before a code reload would not have the
    `options` applied, so we enforce the timezone on every checkout too.
    """
    try:
        cur = conn.cursor()
        cur.execute(f"SET TIME ZONE %s", (_TZ,))
        cur.close()
        conn.commit()
    except Exception as exc:
        log.debug("_apply_tz failed: %s", exc)


def _identify(conn) -> None:
    """Whose request the connection serves, for the change history (database/change_log.py). Never in the way of the work itself."""
    try:
        from database.change_log import identify
        with conn.cursor() as cur:
            identify(cur)
        conn.commit()
    except Exception as exc:
        log.warning("change history: connection not identified: %s", exc)
        conn.rollback()


# ── a restricted user's reads ─────────────────────────────────────────────────────────────────────
# For a limited / read-only user's *read* requests (api/access.py binds the accounts to the request) the tables that hold account data are shadowed, on that
# connection only, by temporary views showing nothing but the user's accounts. A temp schema is searched before `public`, so every unqualified query — the
# Dashboard's, the reports', the forecasts', the alerts' — sees only those accounts without a line of it knowing so. It is a second layer behind the explicit
# scoping in the endpoints, and it fails closed: if the views cannot be made, the request fails. Writes never see the views: the balance trigger and the checks
# that look up what a row belongs to must see every row.
_SCOPED_VIEWS = (
    ("Accounts",                        "SELECT * FROM public.Accounts WHERE Accounts_Id IN ({ids})"),
    ("Transactions",                    "SELECT * FROM public.Transactions WHERE Accounts_Id IN ({ids})"),
    ("Splits",                          "SELECT * FROM public.Splits WHERE Transactions_Id IN (SELECT Transactions_Id FROM public.Transactions WHERE Accounts_Id IN ({ids}))"),
    ("Investments",                     "SELECT * FROM public.Investments WHERE Accounts_Id IN ({ids})"),
    ("Holdings",                        "SELECT * FROM public.Holdings WHERE Accounts_Id IN ({ids})"),
    ("Recurring_Templates",             "SELECT * FROM public.Recurring_Templates WHERE Accounts_Id IN ({ids})"),
    ("Recurring_Template_Splits",       "SELECT * FROM public.Recurring_Template_Splits WHERE Templates_Id IN (SELECT Templates_Id FROM public.Recurring_Templates WHERE Accounts_Id IN ({ids}))"),
    ("Account_Interest_Rate_Schedules", "SELECT * FROM public.Account_Interest_Rate_Schedules WHERE Accounts_Id IN ({ids})"),
    ("Account_Interest_Rate_Tiers",     "SELECT * FROM public.Account_Interest_Rate_Tiers WHERE Account_Interest_Rate_Schedules_Id IN "
                                        "(SELECT Account_Interest_Rate_Schedules_Id FROM public.Account_Interest_Rate_Schedules WHERE Accounts_Id IN ({ids}))"),
    ("V_Transactions_Eur",              "SELECT * FROM public.V_Transactions_Eur WHERE Accounts_Id IN ({ids})"),
)


def _apply_scope(conn) -> bool:
    """Shadow the account tables with the current user's views (see above). Returns True when it did, so the checkout can undo it."""
    try:
        from api.access import view_scope
    except Exception:
        return False
    ids = view_scope()
    if ids is None:
        return False
    id_list = ",".join(str(int(i)) for i in ids) or "NULL"
    conn.autocommit = True                 # autocommit, so a later rollback in the request cannot take the views with it
    try:
        with conn.cursor() as cur:
            for name, body in _SCOPED_VIEWS:
                cur.execute(f"CREATE OR REPLACE TEMP VIEW {name} AS " + body.format(ids=id_list))
    finally:
        conn.autocommit = False
    return True


def _clear_scope(conn) -> None:
    """Take the views off a pooled connection before it goes back."""
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            for name, _ in _SCOPED_VIEWS:
                cur.execute(f"DROP VIEW IF EXISTS pg_temp.{name}")
    finally:
        conn.autocommit = False


_RETRY_ATTEMPTS = 3
_RETRY_BASE_DELAY = 1.5   # seconds; doubles each attempt


def _retry(fn, label: str = "DB operation"):
    """Call *fn()* up to _RETRY_ATTEMPTS times, backing off on OperationalError."""
    delay = _RETRY_BASE_DELAY
    last_exc = None
    for attempt in range(1, _RETRY_ATTEMPTS + 1):
        try:
            return fn()
        except (psycopg2.OperationalError, psycopg2.InterfaceError) as exc:
            last_exc = exc
            if attempt < _RETRY_ATTEMPTS:
                log.warning("%s failed (attempt %d/%d): %s — retrying in %.1fs",
                            label, attempt, _RETRY_ATTEMPTS, exc, delay)
                time.sleep(delay)
                delay *= 2
    raise last_exc


def _get_pool() -> pool.SimpleConnectionPool:
    global _pool
    if _pool is None or _pool.closed:
        _pool = pool.SimpleConnectionPool(1, 20, **DB_CONFIG)
    return _pool


def _reset_pool():
    """Close all pooled connections and force a fresh pool on next use."""
    global _pool
    try:
        if _pool is not None and not _pool.closed:
            _pool.closeall()
    except Exception:
        pass
    _pool = None


def _is_conn_alive(conn) -> bool:
    """Ping the server to verify the connection is actually usable."""
    if conn is None or conn.closed != 0:
        return False
    try:
        conn.cursor().execute("SELECT 1")
        return True
    except Exception:
        return False


@contextmanager
def get_db():
    """Yield a pooled connection with auto commit/rollback and stale-connection recovery.

    If the checked-out connection is dead (network drop, server restart) it is
    discarded and a fresh connection is opened before yielding to the caller.
    If that also fails the pool is fully reset and one more attempt is made.
    """
    p = _get_pool()
    conn = p.getconn()

    # Discard stale connections silently; replace with a fresh one.
    if not _is_conn_alive(conn):
        try:
            p.putconn(conn, close=True)
        except Exception:
            pass
        try:
            conn = _retry(lambda: p.getconn(), "pool checkout")
        except Exception:
            _reset_pool()
            p = _get_pool()
            conn = p.getconn()

    # Enforce local timezone on every checkout (handles pool connections that
    # were created before the DB_CONFIG `options` setting was in place).
    _apply_tz(conn)
    _identify(conn)
    try:
        scoped = _apply_scope(conn)
    except Exception:
        try:
            p.putconn(conn, close=True)         # a connection that half-made the views is never reused, and the request fails rather than run unscoped
        except Exception:
            pass
        raise

    try:
        yield conn
        conn.commit()
    except Exception:
        if _is_conn_alive(conn):
            try:
                conn.rollback()
            except Exception:
                pass
        raise
    finally:
        if scoped:
            try:
                _clear_scope(conn)
            except Exception:
                try:
                    p.putconn(conn, close=True)
                except Exception:
                    pass
                conn = None
        if conn is None:
            pass
        elif _is_conn_alive(conn):
            p.putconn(conn)
        else:
            try:
                p.putconn(conn, close=True)
            except Exception:
                pass


def _bootstrap_schema_if_empty(conn) -> bool:
    """Apply the full schema (Oikos.sql) on a brand-new, empty database.
    Returns True if this call just created the schema, False if it already existed.

    Self-hosting shouldn't require anyone to know to hand-run a .sql file
    before the app will start — a fresh `docker-compose up` against an empty
    Postgres database should just work. Everything below (_run_startup_migrations)
    only ever ALTERs/adds to tables that are assumed to already exist, so
    without this, that whole function silently no-ops (every ALTER TABLE fails
    "relation does not exist" and is swallowed) and the app is left with zero
    tables. Detected via one representative table (Accounts) rather than
    tracking a separate "schema version" row — cheap, and Oikos.sql's own
    statements are already idempotent, so even a partially-applied prior
    attempt is safe to retry.
    """
    cur = conn.cursor()
    cur.execute("SELECT to_regclass('public.accounts')")
    if cur.fetchone()[0] is not None:
        return False  # already initialized
    schema_path = os.path.join(os.path.dirname(__file__), "Oikos.sql")
    with open(schema_path, encoding="utf-8") as f:
        schema_sql = f.read()
    cur.execute(schema_sql)
    conn.commit()
    log.info("Empty database detected — applied Oikos.sql to bootstrap the schema.")
    return True


def _seed_reference_data(conn) -> None:
    """Populate a freshly-bootstrapped database with starter reference data.

    Only ever called right after _bootstrap_schema_if_empty() creates the schema
    on a brand-new database — never on an existing install — so there's no
    risk of duplicating or overwriting a real user's data. The data itself
    (database/seed_data.py) is a hand-curated, de-identified export: no family
    names, personal accounts, or named individuals, per the exclusions worked
    out when this was added (see CHANGELOG).
    """
    from database import seed_data as sd

    cur = conn.cursor()

    cur.executemany(
        """INSERT INTO Credit_Ratings_LT
               (Credit_Ratings_LT_Id, Quality, Description, Moodys, S_P, Fitch)
           VALUES (%s, %s, %s, %s, %s, %s)
           ON CONFLICT (Credit_Ratings_LT_Id) DO NOTHING""",
        sd.CREDIT_RATINGS_LT,
    )

    cur.executemany(
        "INSERT INTO Currencies (Currencies_Shortname, Currencies_Name) VALUES (%s, %s) "
        "ON CONFLICT (Currencies_Shortname) DO NOTHING",
        sd.CURRENCIES,
    )
    cur.execute("UPDATE Currencies SET Download_FX = FALSE WHERE Currencies_ShortName IN %s", (sd.CURRENCIES_NO_FX,))

    cur.executemany(
        """INSERT INTO Institutions
               (Institutions_Name, Institutions_Type, Bic_Code, Website, Notes, Moodys, S_P, Fitch)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
           ON CONFLICT (Institutions_Name) DO NOTHING""",
        sd.INSTITUTIONS,
    )
    cur.execute("UPDATE Institutions SET Ratings_Checked = %s WHERE COALESCE(Moodys, S_P, Fitch) IS NOT NULL", (sd.RATINGS_CHECKED,))

    # Oikos.sql already inserts a base set of Tax_Category_Rules / Instrument_Type_Tax_Override
    # rows (ON CONFLICT DO NOTHING there). This seed's set is a superset with a few refined
    # values, so upsert on top of those rather than plain INSERT.
    cur.executemany(
        """INSERT INTO Tax_Category_Rules
               (Tax_Category, Display_Name, Gains_Taxable, Gains_Rate, Gains_Tax_Code,
                Dividend_Local_Tax_Rate, Dividend_Wht_Creditable, Reinvest_Taxable,
                Income_Tax_Rate, Notes, Show_In_Capital_Gains)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
           ON CONFLICT (Tax_Category) DO UPDATE SET
               Display_Name = EXCLUDED.Display_Name,
               Gains_Taxable = EXCLUDED.Gains_Taxable,
               Gains_Rate = EXCLUDED.Gains_Rate,
               Gains_Tax_Code = EXCLUDED.Gains_Tax_Code,
               Dividend_Local_Tax_Rate = EXCLUDED.Dividend_Local_Tax_Rate,
               Dividend_Wht_Creditable = EXCLUDED.Dividend_Wht_Creditable,
               Reinvest_Taxable = EXCLUDED.Reinvest_Taxable,
               Income_Tax_Rate = EXCLUDED.Income_Tax_Rate,
               Notes = EXCLUDED.Notes,
               Show_In_Capital_Gains = EXCLUDED.Show_In_Capital_Gains""",
        sd.TAX_CATEGORY_RULES,
    )
    cur.executemany(
        """UPDATE Tax_Category_Rules
           SET Gains_Tax_Code = %s, Gains_Tax_Code_Foreign = %s, Dividend_Tax_Code = %s, Dividend_Tax_Code_Foreign = %s
           WHERE Tax_Category = %s""",
        [(g, gf, d, df, cat) for cat, (g, gf, d, df) in sd.TAX_CATEGORY_CODES.items()],
    )

    cur.executemany(
        """INSERT INTO Instrument_Type_Tax_Override (Instrument_Type, Tax_Category_Override, Notes)
           VALUES (%s, %s, %s)
           ON CONFLICT (Instrument_Type) DO UPDATE SET
               Tax_Category_Override = EXCLUDED.Tax_Category_Override,
               Notes = EXCLUDED.Notes""",
        sd.INSTRUMENT_TYPE_TAX_OVERRIDE,
    )

    cur.executemany(
        """INSERT INTO Securities
               (Ticker, Securities_Name, Securities_Type, Currencies_Id, Sector, Industry,
                Yahoo_Ticker, Tv_Symbol, Tv_Exchange, Isin, Tax_Category, Is_Active, Is_Tax_Exempt)
           SELECT %s, %s, %s, Currencies_Id, %s, %s, %s, %s, %s, %s, %s, %s, %s
           FROM Currencies WHERE Currencies_Shortname = %s
           ON CONFLICT (Ticker) DO NOTHING""",
        [(t, name, typ, sector, industry, yt, tvs, tve, isin, taxcat, active, taxexempt, ccy)
         for (t, name, typ, ccy, sector, industry, yt, tvs, tve, isin, taxcat, active, taxexempt)
         in sd.SECURITIES],
    )
    # Funds whose distributions are paid as new units (Reinvest), not cash.
    cur.executemany(
        "UPDATE Securities SET Dividend_Paid_As = 'Units' WHERE Ticker = %s",
        [(t,) for t in sd.SECURITIES_DIVIDENDS_IN_UNITS],
    )

    # Where each seeded fund's country/currency breakdown is refreshed from (the monthly Fund Country Exposure
    # job), and single-country index funds, which are 100% that country by definition.
    cur.executemany(
        """INSERT INTO Fund_Country_Sources (Securities_Id, Provider, Url, Kind)
           SELECT Securities_Id, %s, %s, %s FROM Securities WHERE Ticker = %s
           ON CONFLICT (Securities_Id) DO NOTHING""",
        [(prov, url, kind, t) for (t, prov, url, kind) in sd.FUND_COUNTRY_SOURCES],
    )
    cur.executemany(
        """INSERT INTO Fund_Country_Exposure (Securities_Id, Kind, Country, Weight_Pct, Source, As_Of, Origin)
           SELECT Securities_Id, %s, %s, %s, %s, CURRENT_DATE, 'index' FROM Securities WHERE Ticker = %s
           ON CONFLICT DO NOTHING""",
        [(kind, ctry, w, src, t) for (t, kind, ctry, w, src) in sd.FUND_COUNTRY_INDEX],
    )

    # Categories form a tree (up to 3 levels deep); insert parent-before-child,
    # remapping each source install's old id to the new one via RETURNING so
    # child rows can point at the right freshly-generated parent id.
    old_to_new: dict[int, int] = {}
    remaining = list(sd.CATEGORIES)
    while remaining:
        ready = [r for r in remaining if r[2] is None or r[2] in old_to_new]
        if not ready:
            log.warning("Seed categories: %d rows have unresolved parents — skipping them.", len(remaining))
            break
        for old_id, name, old_parent, ctype in ready:
            new_parent = old_to_new[old_parent] if old_parent is not None else None
            cur.execute(
                "INSERT INTO Categories (Categories_Name, Categories_Id_Parent, Categories_Type) "
                "VALUES (%s, %s, %s) RETURNING Categories_Id",
                (name, new_parent, ctype),
            )
            old_to_new[old_id] = cur.fetchone()[0]
        remaining = [r for r in remaining if r[0] not in old_to_new]

    cur.executemany(
        "INSERT INTO Payees (Payees_Name) VALUES (%s) ON CONFLICT (Payees_Name) DO NOTHING",
        [(p,) for p in sd.PAYEES],
    )

    conn.commit()
    log.info(
        "Seeded reference data: %d currencies, %d institutions, %d tax rules, "
        "%d instrument tax overrides, %d securities, %d categories, %d payees.",
        len(sd.CURRENCIES), len(sd.INSTITUTIONS), len(sd.TAX_CATEGORY_RULES),
        len(sd.INSTRUMENT_TYPE_TAX_OVERRIDE), len(sd.SECURITIES), len(old_to_new), len(sd.PAYEES),
    )


# Key of the advisory lock that serialises _run_startup_migrations across processes: any fixed number, unique within
# Oikos (nothing else in Oikos takes advisory locks).
_STARTUP_LOCK_KEY = 0x0150_1C05


def extra_schema() -> list[str]:
    """Tables and columns kept with the code that uses them: made at startup, and again after a restore of a backup from before they existed."""
    from database import asset_values, attachments, inventory, labels
    return labels.SCHEMA + inventory.SCHEMA + attachments.SCHEMA + asset_values.SCHEMA + [
        # Budget carry-over (Reports → Budget & Spending): From_Year is the first year whose leftover goes into the next one
        """CREATE TABLE IF NOT EXISTS Budget_Carryover (
               Budget_Carryover_Id SERIAL PRIMARY KEY,
               Categories_Id  INTEGER NOT NULL REFERENCES Categories(Categories_Id) ON DELETE CASCADE,
               Owner_Users_Id INTEGER REFERENCES Users(Users_Id) ON DELETE CASCADE,
               From_Year      INTEGER NOT NULL
           )""",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_budget_carryover ON Budget_Carryover (Categories_Id, (COALESCE(Owner_Users_Id, 0)))",
    ]


def _run_startup_migrations():
    """Run idempotent DDL migrations on startup (once per process)."""
    _STMTS = [
        # A read-only user that sees the household's Plan, Retirement plans, Budgets and Goals instead of its own (an MCP server's login) — api/access.owner_now
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Shares_Household BOOLEAN NOT NULL DEFAULT FALSE",
        # Reports -> Credit Cards: an interest charge you have looked into (with the bank, say), with a note — database/card_interest.py
        """CREATE TABLE IF NOT EXISTS Card_Interest_Checks (
            Transactions_Id  INTEGER PRIMARY KEY REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
            Note             VARCHAR(255),
            Checked_At       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )""",
        # Recurring: a template's entry already in Oikos (imported, or typed before it came due), linked instead of a draft
        # copy being made; 'linked' until acknowledged, 'seen', or 'rejected' (never offered again) — database/recurring_match.py
        """CREATE TABLE IF NOT EXISTS Recurring_Matches (
            Recurring_Matches_Id  SERIAL PRIMARY KEY,
            Templates_Id          INTEGER NOT NULL REFERENCES Recurring_Templates(Templates_Id) ON DELETE CASCADE,
            Transactions_Id       INTEGER NOT NULL REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
            Due_Date              DATE NOT NULL,
            How                   VARCHAR(10) NOT NULL DEFAULT 'auto',
            Status                VARCHAR(10) NOT NULL DEFAULT 'linked',
            Matched_At            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (Templates_Id, Transactions_Id)
        )""",
        # Reports -> Credit Cards: each card's interest rates as the bank's rate sheet gives them, kept as a history (database/card_interest.py)
        """CREATE TABLE IF NOT EXISTS Card_Interest_Rates (
            Card_Interest_Rates_Id  SERIAL PRIMARY KEY,
            Accounts_Id             INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
            Effective_From          DATE NOT NULL,
            Purchase_Rate_Pct       NUMERIC(7,4) NOT NULL,
            Cash_Rate_Pct           NUMERIC(7,4),
            Levy_Pct                NUMERIC(6,4) NOT NULL DEFAULT 0.60,
            Late_Surcharge_Pct      NUMERIC(6,4) NOT NULL DEFAULT 0,
            Min_Payment_Pct         NUMERIC(6,3),
            Min_Payment_Amount      NUMERIC(14,2),
            Notes                   VARCHAR(255),
            UNIQUE (Accounts_Id, Effective_From)
        )""",
        # Reports -> Year in Review: the AI's annual summary, with the figures it was written from (ai/annual_summary.py) — one per year
        # and set of accounts ('' = every account, else an Account Preset's sorted ids). A table made by an early build with Year alone as
        # its key gets the two columns and the two-column key.
        """CREATE TABLE IF NOT EXISTS AI_Annual_Summaries (
               Year         INTEGER NOT NULL,
               Accounts_Key TEXT NOT NULL DEFAULT '',
               Preset_Name  TEXT,
               Generated_At TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
               Summary_Text TEXT NOT NULL,
               Figures      JSONB,
               PRIMARY KEY (Year, Accounts_Key)
           )""",
        "ALTER TABLE AI_Annual_Summaries ADD COLUMN IF NOT EXISTS Accounts_Key TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE AI_Annual_Summaries ADD COLUMN IF NOT EXISTS Preset_Name TEXT",
        "ALTER TABLE AI_Annual_Summaries ADD COLUMN IF NOT EXISTS Preset_Id INTEGER",      # which preset, whatever its name is by now
        """DO $$ DECLARE pk TEXT; BEGIN
               SELECT c.conname INTO pk FROM pg_constraint c WHERE c.conrelid = 'ai_annual_summaries'::regclass AND c.contype = 'p'
                      AND array_length(c.conkey, 1) = 1;
               IF pk IS NOT NULL THEN
                   EXECUTE format('ALTER TABLE AI_Annual_Summaries DROP CONSTRAINT %I', pk);
                   ALTER TABLE AI_Annual_Summaries ADD PRIMARY KEY (Year, Accounts_Key);
               END IF;
           END $$""",
        # Securities_Dividends: a dividend per share to 8 decimals, as brokers announce it (was 6, so 0.56071234 was kept as 0.560712)
        """DO $$ BEGIN
               IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'securities_dividends'
                          AND column_name = 'amount' AND numeric_scale < 8) THEN
                   ALTER TABLE Securities_Dividends ALTER COLUMN Amount TYPE NUMERIC(18,8);
               END IF;
           END $$""",
        # Tax_Category_Rules: the tax-return line of a category's gains on a foreign issuer's securities (Gains_Tax_Code is the home issuer's) and of its dividends, by issuer
        "ALTER TABLE Tax_Category_Rules ADD COLUMN IF NOT EXISTS Gains_Tax_Code_Foreign    VARCHAR(20)",
        "ALTER TABLE Tax_Category_Rules ADD COLUMN IF NOT EXISTS Dividend_Tax_Code         VARCHAR(20)",
        "ALTER TABLE Tax_Category_Rules ADD COLUMN IF NOT EXISTS Dividend_Tax_Code_Foreign VARCHAR(20)",
        # Currencies: whether the FX download fetches the currency's rates. Retired currencies are switched off
        # once, when the column is added, so switching one back on in Market Data -> Currencies sticks.
        """DO $$ BEGIN
               IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                              WHERE table_name = 'currencies' AND column_name = 'download_fx') THEN
                   ALTER TABLE Currencies ADD COLUMN Download_FX BOOLEAN NOT NULL DEFAULT TRUE;
                   UPDATE Currencies SET Download_FX = FALSE WHERE Currencies_ShortName IN ('CYP');
               END IF;
           END $$""",
        # Investments: the cash the broker actually booked for a trade (signed, account currency); NULL = derive it from Total_Amount_AccCur. See database/margin.py.
        "ALTER TABLE Investments ADD COLUMN IF NOT EXISTS Booked_Cash_AccCur NUMERIC(28, 18)",
        # Historical_Prices: provenance columns
        "ALTER TABLE Historical_Prices ADD COLUMN IF NOT EXISTS Source        VARCHAR(50)",
        "ALTER TABLE Historical_Prices ADD COLUMN IF NOT EXISTS Downloaded_At TIMESTAMPTZ",
        "CREATE INDEX IF NOT EXISTS idx_price_source ON Historical_Prices(Source)",
        # Holdings: staking flag (migration 004)
        "ALTER TABLE Holdings ADD COLUMN IF NOT EXISTS Staking BOOLEAN DEFAULT FALSE",
        # News: opt-in per-payee tracking flag, and the News_Items table itself
        "ALTER TABLE Payees ADD COLUMN IF NOT EXISTS Track_For_News BOOLEAN DEFAULT FALSE",
        """CREATE TABLE IF NOT EXISTS News_Items (
               News_Id      SERIAL PRIMARY KEY,
               Source_Type  VARCHAR(20) NOT NULL CHECK (Source_Type IN ('Security', 'Institution', 'Payee')),
               Source_Id    INTEGER NOT NULL,
               Title        TEXT NOT NULL,
               Url          TEXT NOT NULL,
               Publisher    VARCHAR(150),
               Summary      TEXT,
               Published_At TIMESTAMPTZ,
               Fetched_At   TIMESTAMPTZ DEFAULT NOW(),
               Is_Read      BOOLEAN DEFAULT FALSE,
               UNIQUE(Source_Type, Source_Id, Url)
           )""",
        "CREATE INDEX IF NOT EXISTS idx_news_items_source    ON News_Items(Source_Type, Source_Id)",
        "CREATE INDEX IF NOT EXISTS idx_news_items_published ON News_Items(Published_At DESC)",
        # AI helper view: transactions with amounts converted to EUR via latest FX rate
        """CREATE OR REPLACE VIEW v_transactions_eur AS
           SELECT
               t.transactions_id,
               t.date,
               t.description,
               t.total_amount,
               c.currencies_shortname                                             AS currency,
               COALESCE(
                   (SELECT fx.fx_rate FROM historical_fx fx
                    WHERE fx.currencies_id_1 = a.currencies_id
                    ORDER BY fx.date DESC LIMIT 1), 1
               )                                                                  AS fx_rate,
               t.total_amount * COALESCE(
                   (SELECT fx.fx_rate FROM historical_fx fx
                    WHERE fx.currencies_id_1 = a.currencies_id
                    ORDER BY fx.date DESC LIMIT 1), 1
               )                                                                  AS amount_eur,
               t.payees_id,
               p.payees_name                                                      AS payee,
               a.accounts_id,
               a.accounts_name,
               a.accounts_type,
               t.accounts_id_target
           FROM transactions t
           JOIN accounts a    ON a.accounts_id    = t.accounts_id
           JOIN currencies c  ON c.currencies_id  = a.currencies_id
           LEFT JOIN payees p ON p.payees_id      = t.payees_id""",
        # Portfolio_Presets: scope column so the same table can hold separately-named
        # presets per report (Inv. Performance, Net Worth, Investment Position)
        # instead of one global Preset_Name namespace.
        "ALTER TABLE Portfolio_Presets ADD COLUMN IF NOT EXISTS Report_Scope VARCHAR(32) NOT NULL DEFAULT 'inv_performance'",
        "ALTER TABLE Portfolio_Presets DROP CONSTRAINT IF EXISTS portfolio_presets_preset_name_key",
        # A name is unique per report and owner (uq_portfolio_presets_owner), so a Limited user can use a name the household has too.
        "ALTER TABLE Portfolio_Presets DROP CONSTRAINT IF EXISTS portfolio_presets_scope_name_unique",
        # Recurring_Templates.Periodicity: normalise to the hyphenated vocabulary
        # ('Bi-Weekly', 'Bi-Monthly', 'Semi-Annual', 'Annual') used everywhere else —
        # Recurring.tsx's dropdown and the CASE statements in api/routers/recurring.py.
        # "Save as recurring template" on an existing transaction used to write
        # 'Biweekly'/'Semiannually'/'Annually' instead, which the real scheduled
        # draft generator (database/crud.py) didn't recognise and silently advanced
        # as if Monthly. Data-only fix; harmless no-op once already applied.
        "UPDATE Recurring_Templates SET Periodicity = 'Annual' WHERE Periodicity = 'Annually'",
        "UPDATE Recurring_Templates SET Periodicity = 'Semi-Annual' WHERE Periodicity = 'Semiannually'",
        "UPDATE Recurring_Templates SET Periodicity = 'Bi-Weekly' WHERE Periodicity = 'Biweekly'",
        # Portfolio X-Ray: cached ETF/Mutual Fund look-through composition (sector
        # weights, asset mix, top holdings, expense ratio) from yfinance's
        # get_funds_data(), refreshed monthly by the scheduler / on-demand.
        """CREATE TABLE IF NOT EXISTS Fund_Composition (
               Securities_Id                  INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Asset_Cash_Pct                 NUMERIC(6,4),
               Asset_Stock_Pct                NUMERIC(6,4),
               Asset_Bond_Pct                 NUMERIC(6,4),
               Asset_Preferred_Pct            NUMERIC(6,4),
               Asset_Convertible_Pct          NUMERIC(6,4),
               Asset_Other_Pct                NUMERIC(6,4),
               Sector_Weightings              JSONB,
               Category_Name                  VARCHAR(100),
               Fund_Family                    VARCHAR(150),
               Legal_Type                     VARCHAR(50),
               Expense_Ratio_Pct              NUMERIC(6,4),
               Category_Avg_Expense_Ratio_Pct NUMERIC(6,4),
               Total_Net_Assets               NUMERIC(20,2),
               Holdings_Turnover_Pct          NUMERIC(6,4),
               Bond_Ratings                   JSONB,
               Bond_Duration                  NUMERIC(8,4),
               Bond_Maturity                  NUMERIC(8,4),
               Equity_PE                      NUMERIC(10,4),
               Equity_PB                      NUMERIC(10,4),
               Equity_PS                      NUMERIC(10,4),
               Equity_PCF                     NUMERIC(10,4),
               Equity_Median_Market_Cap       NUMERIC(20,2),
               Equity_3yr_Earnings_Growth_Pct NUMERIC(8,4),
               Last_Updated                   TIMESTAMPTZ DEFAULT NOW(),
               Fetch_Error                    TEXT
           )""",
        """CREATE TABLE IF NOT EXISTS Fund_Top_Holdings (
               Fund_Holding_Id  SERIAL PRIMARY KEY,
               Securities_Id    INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Rank             SMALLINT NOT NULL,
               Symbol           VARCHAR(20) NOT NULL,
               Holding_Name     VARCHAR(200),
               Weight_Pct       NUMERIC(6,4) NOT NULL,
               UNIQUE(Securities_Id, Rank)
           )""",
        "CREATE INDEX IF NOT EXISTS idx_fund_top_holdings_symbol ON Fund_Top_Holdings(Symbol)",
        # Security Detail Overview tab: cached daily quote fields (day/52-week
        # range, volume, P/E, market cap) from yfinance's ticker.info, kept
        # in their own 1:1 child table rather than bloating Securities.
        # Price feeds that keep failing: a security with 3+ failed fetches in a row from one source is retried only every
        # 6 hours (data/downloaders.py), and Market Data → Price Feeds lists it. A successful fetch deletes the row.
        """CREATE TABLE IF NOT EXISTS Price_Feed_Status (
               Securities_Id    INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Source           VARCHAR(20) NOT NULL,          -- 'yahoo' | 'tradingview'
               Fail_Count       INTEGER NOT NULL DEFAULT 0,    -- consecutive failed price fetches
               First_Failed_At  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
               Last_Failed_At   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
               Last_Error       TEXT,
               PRIMARY KEY (Securities_Id, Source)
           )""",
        # The broker's own closing price of each held security (IB Flex "Open Positions" mark price), saved on every
        # Flex fetch. Market Data → Price Feeds compares it with Oikos's price for the same day to catch a security
        # priced from the wrong exchange.
        """CREATE TABLE IF NOT EXISTS Broker_Prices (
               Securities_Id  INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Source         VARCHAR(20) NOT NULL,          -- 'ib'
               Price_Date     DATE NOT NULL,
               Price          NUMERIC(20,8) NOT NULL,
               Currency       VARCHAR(10),
               Exchange       VARCHAR(30),
               Symbol         VARCHAR(40),
               Saved_At       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
               PRIMARY KEY (Securities_Id, Source, Price_Date)
           )""",
        """CREATE TABLE IF NOT EXISTS Securities_Quote (
               Securities_Id     INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Prev_Close        NUMERIC(20,8),
               Day_Open          NUMERIC(20,8),
               Day_High          NUMERIC(20,8),
               Day_Low           NUMERIC(20,8),
               Week52_High       NUMERIC(20,8),
               Week52_Low        NUMERIC(20,8),
               Volume            BIGINT,
               Avg_Volume        BIGINT,
               Trailing_PE       NUMERIC(10,4),
               Market_Cap        NUMERIC(20,2),
               Quote_Updated_At  TIMESTAMPTZ
           )""",
        # Issuers: name + Moody's/S&P/Fitch ratings, mirroring Institutions'
        # rating columns (same Credit_Ratings_LT FK). Kept as its own table
        # rather than reusing Institutions, since an issuer isn't a financial
        # institution the user holds accounts with. Originally shipped as
        # "Bond Issuers" (bond-only); renamed to the generic "Issuers" since
        # it's also meant to cover fund/ETF issuers, not just bond issuers —
        # these three renames are one-time migrations for installs that
        # already have the old names; harmless no-ops once already applied
        # (each catches the "doesn't exist" error a repeat run would raise).
        """DO $$ BEGIN
               ALTER TABLE Bond_Issuers RENAME TO Issuers;
           EXCEPTION WHEN undefined_table THEN NULL;
           END $$""",
        """DO $$ BEGIN
               ALTER TABLE Issuers RENAME COLUMN Bond_Issuers_Id TO Issuers_Id;
           EXCEPTION WHEN undefined_table OR undefined_column THEN NULL;
           END $$""",
        """DO $$ BEGIN
               ALTER TABLE Issuers RENAME COLUMN Bond_Issuers_Name TO Issuers_Name;
           EXCEPTION WHEN undefined_table OR undefined_column THEN NULL;
           END $$""",
        """DO $$ BEGIN
               ALTER TABLE Securities RENAME COLUMN Bond_Issuer_Id TO Issuer_Id;
           EXCEPTION WHEN undefined_column THEN NULL;
           END $$""",
        """CREATE TABLE IF NOT EXISTS Issuers (
               Issuers_Id   SERIAL PRIMARY KEY,
               Issuers_Name VARCHAR(150) UNIQUE NOT NULL,
               Moodys       VARCHAR(4) REFERENCES Credit_Ratings_LT(Moodys),
               S_P          VARCHAR(4) REFERENCES Credit_Ratings_LT(S_P),
               Fitch        VARCHAR(4) REFERENCES Credit_Ratings_LT(Fitch),
               Notes        TEXT
           )""",
        # Must run after Issuers is created (FK target).
        "ALTER TABLE Securities ADD COLUMN IF NOT EXISTS Issuer_Id INTEGER REFERENCES Issuers(Issuers_Id) ON DELETE SET NULL",
        # X-Ray Style Box: manual category override for funds Yahoo doesn't
        # supply a Morningstar-style category for (mostly non-US ETFs).
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Category_Override VARCHAR(50)",
        # Morningstar Style Box (Large Value … Small Growth for equity funds, "Medium Quality / Moderate Duration" … for bond funds)
        # and Morningstar Category, fetched by ISIN (data/morningstar.py). Category_Override above stays the manual Style Box;
        # Morningstar_Category_Override is the manual category, for a fund Morningstar does not cover.
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Style_Box VARCHAR(50)",
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Category VARCHAR(100)",
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Category_Override VARCHAR(100)",
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Broad_Category VARCHAR(100)",
        # a dividend corporate action: Effective_Date is the payment date (when the transactions are booked); Ex_Date decides who is eligible
        "ALTER TABLE Corporate_Actions ADD COLUMN IF NOT EXISTS Ex_Date DATE",
        # date of the portfolio Morningstar's asset mix / sector weights are from (data/morningstar.py)
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Portfolio_Date DATE",
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Id VARCHAR(20)",
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Morningstar_Updated TIMESTAMPTZ",
        # X-Ray Asset Allocation: manual asset-class override for funds Yahoo's
        # generic 6-bucket asset_classes split can't classify correctly (e.g.
        # physical commodity ETCs land 100% in "other" — Yahoo has no
        # commodity-specific bucket). When set, the fund's whole value routes
        # to this one class instead of being split across the 6 Yahoo buckets.
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Asset_Class_Override VARCHAR(20)",
        # Some exchanges quote in a minor currency unit Yahoo reports as its own
        # currency code — e.g. London Stock Exchange ordinary shares in GBp/GBX
        # (pence) rather than GBP (pounds), a factor of 100 apart. Price_Scale
        # lets downloaders normalize every price/quote field for that security
        # back to its actual major-unit currency before storing it, instead of
        # silently treating "552.1 GBp" as "552.1 GBP".
        "ALTER TABLE Securities ADD COLUMN IF NOT EXISTS Price_Scale NUMERIC(10,4) DEFAULT 1",
        # X-Ray Asset Allocation: target percentages keyed by X-Ray's look-through
        # asset classes (Stocks/Cash/Bonds/Commodities/Crypto/Other/Preferred/
        # Convertible) — separate from Allocation_Targets (keyed by Securities_Type,
        # used by the older non-look-through Inv. Portfolio -> Allocation tab, kept
        # unchanged), since a fund's value now splits across multiple classes here
        # rather than counting entirely under one Securities_Type bucket.
        """CREATE TABLE IF NOT EXISTS XRay_Allocation_Targets (
               Asset_Class VARCHAR(30) PRIMARY KEY,
               Target_Pct  NUMERIC(5,2) NOT NULL DEFAULT 0
           )""",
        # One-time best-effort seed from the older Allocation_Targets, for whichever
        # classes map 1:1 (Stock->Stocks, Bond->Bonds, Cash & Savings->Cash,
        # Commodity->Commodities, Crypto->Crypto). ETF has no equivalent here — its
        # value is now split across other classes via fund look-through — so it's
        # left out; ON CONFLICT DO NOTHING makes this purely a first-run seed, never
        # overwriting a target the user has since set directly on the new table.
        """INSERT INTO XRay_Allocation_Targets (Asset_Class, Target_Pct)
           SELECT CASE Securities_Type
                    WHEN 'Stock' THEN 'Stocks'
                    WHEN 'Bond' THEN 'Bonds'
                    WHEN 'Cash & Savings' THEN 'Cash'
                    WHEN 'Commodity' THEN 'Commodities'
                    WHEN 'Crypto' THEN 'Crypto'
                  END AS asset_class,
                  Target_Pct
           FROM Allocation_Targets
           WHERE Securities_Type IN ('Stock','Bond','Cash & Savings','Commodity','Crypto')
           ON CONFLICT (Asset_Class) DO NOTHING""",
        # Login auth (migration 014) — see api/routers/auth.py, api/deps.py.
        # Sessions.Token_Hash stores a SHA-256 hash of the session cookie's random
        # token, never the raw token, so a leaked DB backup can't hand over live sessions.
        """CREATE TABLE IF NOT EXISTS Users (
               Users_Id      SERIAL PRIMARY KEY,
               Username      VARCHAR(100) UNIQUE NOT NULL,
               Password_Hash TEXT NOT NULL,
               Created_At    TIMESTAMPTZ DEFAULT now()
           )""",
        """CREATE TABLE IF NOT EXISTS Sessions (
               Sessions_Id SERIAL PRIMARY KEY,
               Token_Hash  TEXT UNIQUE NOT NULL,
               Users_Id    INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
               Created_At  TIMESTAMPTZ DEFAULT now(),
               Expires_At  TIMESTAMPTZ NOT NULL
           )""",
        # Roles: admin (everything), limited (read and write on the accounts mapped to the user) and readonly (read only on those accounts) — see api/access.py.
        # Every user that existed before is an admin.
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Role TEXT NOT NULL DEFAULT 'admin'",
        # Margin positions (database/margin.py creates these too, on first use): queries that count a margin financing account with Investments join them.
        """CREATE TABLE IF NOT EXISTS Margin_Offset_Accounts (
               Accounts_Id        INTEGER PRIMARY KEY REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
               Offset_Accounts_Id INTEGER NOT NULL REFERENCES Accounts(Accounts_Id)
           )""",
        """CREATE TABLE IF NOT EXISTS Margin_Legs (
               Transactions_Id INTEGER PRIMARY KEY REFERENCES Transactions(Transactions_Id) ON DELETE CASCADE,
               Investments_Id  INTEGER UNIQUE REFERENCES Investments(Investments_Id) ON DELETE SET NULL
           )""",
        # Failed sign-ins, for the login lockout (api/routers/auth.py): a username or an address with too many recent failures is refused for a while.
        """CREATE TABLE IF NOT EXISTS Login_Failures (
               Login_Failures_Id SERIAL PRIMARY KEY,
               Username          VARCHAR(100) NOT NULL,
               Ip                VARCHAR(64)  NOT NULL,
               Failed_At         TIMESTAMPTZ  NOT NULL DEFAULT now()
           )""",
        "CREATE INDEX IF NOT EXISTS idx_login_failures_at ON Login_Failures(Failed_At)",
        # Two-factor sign-in (api/mfa.py, api/routers/auth.py): the authenticator secret (encrypted, with a key kept outside
        # the database), when it was turned on, the recovery codes (hashed) and the last code's time step (a code works once).
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Secret_Enc TEXT",
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Enabled_At TIMESTAMPTZ",
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Recovery TEXT",
        "ALTER TABLE Users ADD COLUMN IF NOT EXISTS Mfa_Last_Step BIGINT",
        # A session opened with the second step done (or by a user without two-factor) — a user with two-factor on needs one.
        "ALTER TABLE Sessions ADD COLUMN IF NOT EXISTS Mfa BOOLEAN NOT NULL DEFAULT FALSE",
        # Between the password and the code: a short-lived token in its own cookie (purpose 'code' or 'setup').
        """CREATE TABLE IF NOT EXISTS Mfa_Pending (
               Token_Hash TEXT PRIMARY KEY,
               Users_Id   INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
               Purpose    TEXT NOT NULL,
               Expires_At TIMESTAMPTZ NOT NULL
           )""",
        # Devices that skip the code for 30 days ("Trust this device"); the cookie's token is stored hashed.
        """CREATE TABLE IF NOT EXISTS Trusted_Devices (
               Trusted_Devices_Id SERIAL PRIMARY KEY,
               Users_Id     INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
               Token_Hash   TEXT UNIQUE NOT NULL,
               Label        TEXT,
               Created_At   TIMESTAMPTZ NOT NULL DEFAULT now(),
               Last_Used_At TIMESTAMPTZ,
               Expires_At   TIMESTAMPTZ NOT NULL
           )""",
        # Currency alerts (fx_above / fx_below on Alerts): the currency and the one its rate is quoted in
        "ALTER TABLE IF EXISTS Alerts ADD COLUMN IF NOT EXISTS Currencies_Id INTEGER REFERENCES Currencies(Currencies_Id) ON DELETE CASCADE",
        "ALTER TABLE IF EXISTS Alerts ADD COLUMN IF NOT EXISTS Currencies_Id_Quote INTEGER REFERENCES Currencies(Currencies_Id) ON DELETE CASCADE",
        """CREATE TABLE IF NOT EXISTS User_Account_Access (
               Users_Id    INTEGER NOT NULL REFERENCES Users(Users_Id) ON DELETE CASCADE,
               Accounts_Id INTEGER NOT NULL REFERENCES Accounts(Accounts_Id) ON DELETE CASCADE,
               PRIMARY KEY (Users_Id, Accounts_Id)
           )""",
        # Installment series (migration 015) — a Recurring_Templates row with
        # Total_Occurrences set generates its first occurrence like any normal
        # template, then confirming it generates the rest. See
        # database/queries.py::_confirm_draft_row.
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Total_Occurrences INTEGER",
        """DO $$ BEGIN
               ALTER TABLE Recurring_Templates ADD CONSTRAINT recurring_templates_total_occurrences_check
                   CHECK (Total_Occurrences IS NULL OR Total_Occurrences >= 2);
           EXCEPTION WHEN duplicate_object THEN NULL;
           END $$""",
        # Installment series v2 (migration 016) — Total_Occurrences no longer deactivates the
        # template after one series; each cycle's draft, once confirmed, expands into a fresh
        # N-installment series spaced by Installment_Frequency, while the template itself keeps
        # recurring independently on Periodicity/Next_Due_Date/End_Date. See
        # database\queries.py::_maybe_expand_installment_series.
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Installment_Frequency VARCHAR(20)",
        # Accounts: per-account switch for balance alerts, and a credit card's statement day.
        # Recurring_Templates: a credit-card payment whose amount is calculated from the statement.
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Exclude_Balance_Alerts BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Statement_Day SMALLINT CHECK (Statement_Day BETWEEN 1 AND 31)",
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Is_Card_Payment BOOLEAN NOT NULL DEFAULT FALSE",
        # An account's interest payment whose amount and tax are calculated (database/interest_payments.py)
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Is_Interest BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Interest_Tax_Pct NUMERIC(6,3)",
        "ALTER TABLE Recurring_Templates ADD COLUMN IF NOT EXISTS Interest_Day_Count SMALLINT",
        # Exposure by country: a security's / issuer's country (ISO alpha-2), whether an issuer is a government,
        # and a fund's own country breakdown (share of the fund per kind and country).
        "ALTER TABLE Securities ADD COLUMN IF NOT EXISTS Country VARCHAR(2)",
        # How a security's dividends reach you: 'Units' = new units/shares instead of cash (e.g. a fund that
        # distributes in units, or a standing reinvestment plan); NULL = Cash. A dividend-history row can override
        # it for one dividend (a scrip option taken for that dividend).
        "ALTER TABLE Securities ADD COLUMN IF NOT EXISTS Dividend_Paid_As VARCHAR(10) CHECK (Dividend_Paid_As IN ('Cash', 'Units'))",
        "ALTER TABLE Securities_Dividends ADD COLUMN IF NOT EXISTS Paid_As VARCHAR(10) CHECK (Paid_As IN ('Cash', 'Units'))",
        # a Dividend corporate action paid in units books Reinvest transactions (new units at Reinvest_Price, no cash)
        "ALTER TABLE Corporate_Actions ADD COLUMN IF NOT EXISTS Paid_As VARCHAR(10) CHECK (Paid_As IN ('Cash', 'Units'))",
        "ALTER TABLE Corporate_Actions ADD COLUMN IF NOT EXISTS Reinvest_Price NUMERIC(18, 8)",
        "ALTER TABLE Issuers ADD COLUMN IF NOT EXISTS Country VARCHAR(2)",
        "ALTER TABLE Issuers ADD COLUMN IF NOT EXISTS Is_Government BOOLEAN",
        # credit ratings: when they were last checked and where, and what they were before (database/ratings.py)
        "ALTER TABLE Institutions ADD COLUMN IF NOT EXISTS Ratings_Checked DATE",
        "ALTER TABLE Institutions ADD COLUMN IF NOT EXISTS Ratings_Source VARCHAR(500)",
        "ALTER TABLE Issuers ADD COLUMN IF NOT EXISTS Ratings_Checked DATE",
        "ALTER TABLE Issuers ADD COLUMN IF NOT EXISTS Ratings_Source VARCHAR(500)",
        """CREATE TABLE IF NOT EXISTS Credit_Rating_History (
               Rating_History_Id SERIAL PRIMARY KEY,
               Institutions_Id   INTEGER REFERENCES Institutions(Institutions_Id) ON DELETE CASCADE,
               Issuers_Id        INTEGER REFERENCES Issuers(Issuers_Id) ON DELETE CASCADE,
               Moodys            VARCHAR(4),
               S_P               VARCHAR(4),
               Fitch             VARCHAR(4),
               Valid_From        DATE,
               Recorded_At       TIMESTAMPTZ DEFAULT NOW(),
               CHECK (num_nonnulls(Institutions_Id, Issuers_Id) = 1)
           )""",
        "ALTER TABLE Credit_Rating_History ADD COLUMN IF NOT EXISTS Source TEXT",
        """CREATE TABLE IF NOT EXISTS Fund_Country_Exposure (
               Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Kind          VARCHAR(20) NOT NULL CHECK (Kind IN ('Stocks', 'Government Bonds', 'Corporate Bonds', 'Other')),
               Country       VARCHAR(2) NOT NULL,
               Weight_Pct    NUMERIC(8, 4) NOT NULL CHECK (Weight_Pct >= 0),
               Source        VARCHAR(100),
               As_Of         DATE,
               Updated_At    TIMESTAMPTZ DEFAULT NOW(),
               PRIMARY KEY (Securities_Id, Kind, Country)
           )""",
        # Where a fund's country rows came from ('manual' = typed in; otherwise the provider the downloader used),
        # and which provider page to refresh them from.
        "ALTER TABLE Fund_Country_Exposure ADD COLUMN IF NOT EXISTS Origin VARCHAR(20) NOT NULL DEFAULT 'manual'",
        # a fund's own breakdown by currency (the currencies its holdings are in; a hedged fund is simply its share-class currency)
        """CREATE TABLE IF NOT EXISTS Fund_Currency_Exposure (
               Securities_Id INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Currency      VARCHAR(3) NOT NULL,
               Weight_Pct    NUMERIC(8, 4) NOT NULL CHECK (Weight_Pct >= 0),
               Source        VARCHAR(100),
               As_Of         DATE,
               Updated_At    TIMESTAMPTZ DEFAULT NOW(),
               Origin        VARCHAR(20) NOT NULL DEFAULT 'manual',
               PRIMARY KEY (Securities_Id, Currency)
           )""",
        # a generic holdings-file provider (any CSV/XLSX of holdings with a country or ISIN column)
        "ALTER TABLE Fund_Country_Sources DROP CONSTRAINT IF EXISTS fund_country_sources_provider_check",
        """DO $$ BEGIN
               ALTER TABLE Fund_Country_Sources ADD CONSTRAINT fund_country_sources_provider_check
                   CHECK (Provider IN ('ishares', 'vanguard', 'justetf', 'file', 'invesco', 'vaneck'));
           EXCEPTION WHEN duplicate_object THEN NULL; END $$""",
        """CREATE TABLE IF NOT EXISTS Fund_Country_Sources (
               Securities_Id INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Provider      VARCHAR(20) NOT NULL CHECK (Provider IN ('ishares', 'vanguard', 'justetf', 'file', 'invesco', 'vaneck')),
               Url           TEXT,
               Kind          VARCHAR(20) CHECK (Kind IN ('Stocks', 'Government Bonds', 'Corporate Bonds', 'Other')),
               Updated_At    TIMESTAMPTZ DEFAULT NOW()
           )""",
        # a source set before the Invesco provider existed was stored as a generic file link
        "UPDATE Fund_Country_Sources SET Provider = 'invesco' WHERE Provider = 'file' AND Url ILIKE '%invesco.com%'",
        "UPDATE Fund_Country_Sources SET Provider = 'vaneck' WHERE Provider = 'file' AND Url ILIKE '%vaneck.com%'",
        # Market Watch: one row of readings per day (for back-testing the rules) and the list of status changes;
        # Local Market Watch keeps its own daily log, one row per day and country
        """CREATE TABLE IF NOT EXISTS Market_Watch_Log (
               Log_Date   DATE PRIMARY KEY,
               Overall    VARCHAR(10),
               Fcf        VARCHAR(10),
               Spreads    VARCHAR(10),
               Ten_Year   VARCHAR(10),
               Breadth    VARCHAR(10),
               Readings   JSONB,
               Created_At TIMESTAMPTZ DEFAULT NOW()
           )""",
        # every back-test run with the rule version (a hash of the thresholds) and why it ran, so runs can be compared
        """CREATE TABLE IF NOT EXISTS Market_Watch_Backtests (
               Run_Id          SERIAL PRIMARY KEY,
               Run_At          TIMESTAMPTZ DEFAULT NOW(),
               Trigger         VARCHAR(30),
               Rule_Version    VARCHAR(16),
               Summary         JSONB,
               Result          JSONB,
               Material_Change TEXT,
               Scope           VARCHAR(20) NOT NULL DEFAULT 'market'
           )""",
        "ALTER TABLE Market_Watch_Backtests ADD COLUMN IF NOT EXISTS Scope VARCHAR(20) NOT NULL DEFAULT 'market'",
        """CREATE TABLE IF NOT EXISTS Local_Watch_Log (
               Log_Date   DATE NOT NULL,
               Country    VARCHAR(2) NOT NULL,
               Overall    VARCHAR(10),
               Trend      VARCHAR(10),
               Breadth    VARCHAR(10),
               Banks      VARCHAR(10),
               Sovereign  VARCHAR(10),
               Readings   JSONB,
               Created_At TIMESTAMPTZ DEFAULT NOW(),
               PRIMARY KEY (Log_Date, Country)
           )""",
        "DROP TABLE IF EXISTS Greece_Watch_Log",
        "DELETE FROM Market_Watch_Events WHERE Indicator LIKE 'gr_%'",          # the Greece-only watch, replaced by Local Market Watch before release
        """CREATE TABLE IF NOT EXISTS Market_Watch_Events (
               Event_Id    SERIAL PRIMARY KEY,
               Event_At    TIMESTAMPTZ DEFAULT NOW(),
               Indicator   VARCHAR(20) NOT NULL,
               From_Status VARCHAR(10),
               To_Status   VARCHAR(10),
               Message     TEXT
           )""",
        "ALTER TABLE Transactions ADD COLUMN IF NOT EXISTS Installment_Group_Id INTEGER",
        "ALTER TABLE Transactions ADD COLUMN IF NOT EXISTS Installment_Seq INTEGER",
        # A pending draft's own choice between a single transaction and a series, whatever its template says
        # (database/queries.py::_draft_series). NULL = as the template, 1 = single, 2+ = that many installments.
        "ALTER TABLE Transactions ADD COLUMN IF NOT EXISTS Draft_Installments INTEGER",
        "ALTER TABLE Transactions ADD COLUMN IF NOT EXISTS Draft_Installment_Frequency VARCHAR(20)",
        """CREATE INDEX IF NOT EXISTS idx_transactions_installment_group
               ON Transactions(Installment_Group_Id) WHERE Installment_Group_Id IS NOT NULL""",
        # Cash Flow Forecast: opt-out flag for the statistically-detected "Projected
        # Recurring Payments" section — a category like "Reimbursed Expenses :
        # Insurance" only recurs when a matching medical expense happens to occur,
        # so the pattern-detection algorithm's guess is often wrong for it. Does not
        # affect explicitly Scheduled Transactions or active Recurring_Templates,
        # since those reflect real user intent rather than an inferred pattern.
        "ALTER TABLE Categories ADD COLUMN IF NOT EXISTS Exclude_From_Forecast BOOLEAN DEFAULT FALSE",
        # Cash Flow Forecast -> Seasonal spending: a flagged category (and every category below it)
        # is projected from the same months of the last two years, for spending that comes back
        # every summer or Christmas but not every month (holidays, gifts).
        "ALTER TABLE Categories ADD COLUMN IF NOT EXISTS Seasonal BOOLEAN DEFAULT FALSE",
        # Inv. Portfolio -> Expense Ratio: manual expense-ratio override for funds
        # Yahoo doesn't report one for (e.g. some non-US/simulated ETFs), stored as
        # a fraction like the Yahoo-sourced Expense_Ratio_Pct it overrides (0.0020 =
        # 0.20%) so the two are interchangeable wherever the report reads either.
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Expense_Ratio_Override NUMERIC(6,4)",
        # Composition & Holdings tab: catch-all manual override store for the rest of
        # Fund_Composition's Yahoo-sourced scalar fields (family, legal type, total net
        # assets, holdings turnover, bond duration/maturity, equity P/E-P/B-P/S-P/CF,
        # median market cap, 3yr earnings growth) — one JSONB column keyed by the DB
        # column name, e.g. {"Bond_Duration": 4.2}, rather than a dedicated *_Override
        # column per field like Category/Asset_Class/Expense_Ratio above. Never touched
        # by download_fund_composition's upsert, so a manually-entered value here always
        # survives a future re-download even if Yahoo comes back with nothing (or, for
        # a numeric field, a bogus 0) for that fund.
        "ALTER TABLE Fund_Composition ADD COLUMN IF NOT EXISTS Manual_Overrides JSONB",
        # Composition & Holdings -> Top Holdings: distinguishes a manually added/edited
        # row from one download_fund_composition wrote. Its refresh does DELETE-then-
        # reinsert scoped to Source='yahoo' only, so a manual row (added because Yahoo's
        # own top-10 stops short of what you want tracked, or to correct one Yahoo got
        # wrong) survives a future re-download instead of being wiped by it. Existing
        # rows all predate this column and are genuinely Yahoo's, hence the backfilled
        # default rather than NULL.
        "ALTER TABLE Fund_Top_Holdings ADD COLUMN IF NOT EXISTS Source VARCHAR(10) NOT NULL DEFAULT 'yahoo'",
        # Static Data -> Accounts: Loan-specific details (Quicken-style), only shown/
        # editable for Accounts_Type='Loan'. Rate_Type picks which of the two rate
        # representations applies — a single fixed Interest_Rate_Pct, or a floating
        # rate defined as an Index name (free text, e.g. "Euribor 12M") plus a
        # Spread_Pct added on top; no live index-rate feed exists, so a Variable
        # loan's actual current % isn't computed anywhere, just its definition.
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Type VARCHAR(30)",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Rate_Type VARCHAR(10) DEFAULT 'Fixed'",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Interest_Rate_Pct NUMERIC(7,4)",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Rate_Index VARCHAR(50)",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Rate_Spread_Pct NUMERIC(7,4)",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Linked_Asset_Accounts_Id INTEGER REFERENCES Accounts(Accounts_Id) ON DELETE SET NULL",
        # Static Data -> Accounts: additional Loan setup terms (Quicken-style) so the
        # Loan Amortization calculator can compute an accurate remaining schedule and
        # payoff date anchored to the loan's real history, instead of only "today
        # forward assuming monthly everything". Payment_Frequency/Compounding_Period
        # reuse TxModal's own PERIODICITIES vocabulary (Daily/Weekly/Bi-Weekly/Monthly/
        # Bi-Monthly/Quarterly/Semi-Annual/Annual) for consistency with Recurring
        # Templates. Next_Due_Date backs the Dashboard heads-up alert for an upcoming
        # payment.
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Opening_Date DATE",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Original_Balance NUMERIC(18,2)",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Original_Length_Value INTEGER",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Original_Length_Unit VARCHAR(10) DEFAULT 'Years'",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Compounding_Period VARCHAR(20) DEFAULT 'Monthly'",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Payment_Frequency VARCHAR(20) DEFAULT 'Monthly'",
        "ALTER TABLE Accounts ADD COLUMN IF NOT EXISTS Loan_Next_Due_Date DATE",
        # Balance trigger fix: Pension/Brokerage/Other Investment/Margin accounts
        # maintain Accounts_Balance from the Investments table (see database/crud.py:
        # update_pension_balances / update_investment_balances), not from
        # Transactions. Without this exclusion, any Transactions row touching one of
        # these accounts (directly, or as Accounts_Id_Target via the single-row
        # transfer model) silently overwrote its correct Investments-derived balance
        # with an incomplete/wrong sum. See database/migrations/017_investment_balance_trigger_fix.sql
        # and CHANGELOG 2026-09-09.
        """
        CREATE OR REPLACE FUNCTION public.update_accounts_balance_with_transfer()
            RETURNS trigger
            LANGUAGE plpgsql
        AS $$
        BEGIN
            IF (TG_OP = 'INSERT') THEN
                IF NEW.Is_Draft THEN RETURN NULL; END IF;
                UPDATE Accounts
                   SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
                 WHERE Accounts_Id = NEW.Accounts_Id
                   AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                IF NEW.Accounts_Id_Target IS NOT NULL AND NEW.Total_Amount_Target IS NOT NULL THEN
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount_Target
                     WHERE Accounts_Id = NEW.Accounts_Id_Target
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                END IF;

            ELSIF (TG_OP = 'DELETE') THEN
                IF OLD.Is_Draft THEN RETURN NULL; END IF;
                UPDATE Accounts
                   SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
                 WHERE Accounts_Id = OLD.Accounts_Id
                   AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                IF OLD.Accounts_Id_Target IS NOT NULL AND OLD.Total_Amount_Target IS NOT NULL THEN
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount_Target
                     WHERE Accounts_Id = OLD.Accounts_Id_Target
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                END IF;

            ELSIF (TG_OP = 'UPDATE') THEN
                IF OLD.Is_Draft AND NEW.Is_Draft THEN
                    RETURN NULL;
                ELSIF OLD.Is_Draft AND NOT NEW.Is_Draft THEN
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
                     WHERE Accounts_Id = NEW.Accounts_Id
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                    IF NEW.Accounts_Id_Target IS NOT NULL AND NEW.Total_Amount_Target IS NOT NULL THEN
                        UPDATE Accounts
                           SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount_Target
                         WHERE Accounts_Id = NEW.Accounts_Id_Target
                           AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                    END IF;
                ELSIF NOT OLD.Is_Draft AND NEW.Is_Draft THEN
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
                     WHERE Accounts_Id = OLD.Accounts_Id
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                    IF OLD.Accounts_Id_Target IS NOT NULL AND OLD.Total_Amount_Target IS NOT NULL THEN
                        UPDATE Accounts
                           SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount_Target
                         WHERE Accounts_Id = OLD.Accounts_Id_Target
                           AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                    END IF;
                ELSE
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance - OLD.Total_Amount
                     WHERE Accounts_Id = OLD.Accounts_Id
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                    UPDATE Accounts
                       SET Accounts_Balance = Accounts_Balance + NEW.Total_Amount
                     WHERE Accounts_Id = NEW.Accounts_Id
                       AND Accounts_Type NOT IN ('Pension', 'Brokerage', 'Other Investment', 'Margin');
                END IF;
            END IF;
            RETURN NULL;
        END;
        $$;
        """,
        # Piotroski F-Score / Altman Z-Score (Securities Analysis): raw per-fiscal-
        # year balance-sheet/income-statement/cash-flow line items (stocks only —
        # ETFs/funds/bonds have no financial statements), plus a fetch-status row
        # per security so "not yet checked" is distinguishable from "checked, Yahoo
        # has nothing." See database/queries.py::get_fundamental_scores and
        # data/downloaders.py::download_securities_fundamentals.
        """CREATE TABLE IF NOT EXISTS Securities_Fundamentals (
               Securities_Id       INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Fiscal_Year_End     DATE NOT NULL,
               Total_Assets        NUMERIC,
               Total_Liabilities   NUMERIC,
               Current_Assets      NUMERIC,
               Current_Liabilities NUMERIC,
               Long_Term_Debt      NUMERIC,
               Retained_Earnings   NUMERIC,
               Shares_Outstanding  NUMERIC,
               Total_Revenue       NUMERIC,
               Gross_Profit        NUMERIC,
               Ebit                NUMERIC,
               Net_Income          NUMERIC,
               Operating_Cash_Flow NUMERIC,
               PRIMARY KEY (Securities_Id, Fiscal_Year_End)
           )""",
        """CREATE TABLE IF NOT EXISTS Securities_Fundamentals_Status (
               Securities_Id INTEGER PRIMARY KEY REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Last_Updated  TIMESTAMPTZ,
               Fetch_Error   TEXT
           )""",
        # Interest rates (Market Data -> Rates; see database/rates.py): Rate_Series holds each
        # rate's definition, Historical_Rates its daily values (like Securities / Historical_Prices),
        # Rate_Tracking which fund to compare against which overnight rate. Same DDL as Oikos.sql,
        # which a brand-new install gets first; this covers existing installs. The seed below runs
        # after _seed_reference_data on a fresh install too, so a new database starts with these series.
        """CREATE TABLE IF NOT EXISTS Rate_Series (
               Rate_Series_Id  SERIAL PRIMARY KEY,
               Code            VARCHAR(30)  UNIQUE NOT NULL,
               Name            VARCHAR(100) NOT NULL,
               Currencies_Id   INTEGER REFERENCES Currencies(Currencies_Id),
               Rate_Type       VARCHAR(20)  NOT NULL DEFAULT 'Overnight'
                               CHECK (Rate_Type IN ('Overnight', 'Policy', 'Target Upper', 'Target Lower', 'Other')),
               Provider        VARCHAR(20)  NOT NULL DEFAULT 'MANUAL'
                               CHECK (Provider IN ('ECB', 'NYFED', 'FRED', 'BOE', 'SNB', 'BOC', 'BOJ', 'RBA', 'MANUAL')),
               Provider_Key    VARCHAR(200),
               Provider_Field  VARCHAR(50),
               Is_Active       BOOLEAN NOT NULL DEFAULT TRUE,
               Alerts_Enabled  BOOLEAN NOT NULL DEFAULT TRUE,
               Sort_Order      INTEGER NOT NULL DEFAULT 100,
               Notes           TEXT
           )""",
        """CREATE TABLE IF NOT EXISTS Historical_Rates (
               Rate_Series_Id  INTEGER NOT NULL REFERENCES Rate_Series(Rate_Series_Id) ON DELETE CASCADE,
               Date            DATE NOT NULL,
               Rate_Pct        NUMERIC(10, 5) NOT NULL,
               Source          VARCHAR(50),
               Downloaded_At   TIMESTAMPTZ,
               PRIMARY KEY (Rate_Series_Id, Date)
           )""",
        "CREATE INDEX IF NOT EXISTS idx_rates_series_date ON Historical_Rates(Rate_Series_Id, Date DESC)",
        """CREATE TABLE IF NOT EXISTS Rate_Tracking (
               Rate_Tracking_Id    SERIAL PRIMARY KEY,
               Securities_Id       INTEGER NOT NULL REFERENCES Securities(Securities_Id) ON DELETE CASCADE,
               Rate_Series_Id      INTEGER NOT NULL REFERENCES Rate_Series(Rate_Series_Id) ON DELETE CASCADE,
               Window_Days         INTEGER NOT NULL DEFAULT 90 CHECK (Window_Days >= 7),
               Alert_Threshold_PP  NUMERIC(5, 2) NOT NULL DEFAULT 0.25,
               Is_Active           BOOLEAN NOT NULL DEFAULT TRUE,
               UNIQUE (Securities_Id, Rate_Series_Id)
           )""",
        # The central-bank sources added for GBP, CHF, CAD, JPY and AUD (an existing install had the narrower list)
        """DO $$ BEGIN
               IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rate_series_provider_check' AND pg_get_constraintdef(oid) LIKE '%BOE%') THEN
                   ALTER TABLE Rate_Series DROP CONSTRAINT IF EXISTS rate_series_provider_check;
                   ALTER TABLE Rate_Series ADD CONSTRAINT rate_series_provider_check
                       CHECK (Provider IN ('ECB', 'NYFED', 'FRED', 'BOE', 'SNB', 'BOC', 'BOJ', 'RBA', 'MANUAL'));
               END IF;
           END $$""",
        # Default series. ON CONFLICT only fills a missing currency, so it never overwrites an edit
        # (rename, deactivate, re-key) made from the UI.
        """INSERT INTO Rate_Series (Code, Name, Currencies_Id, Rate_Type, Provider, Provider_Key, Provider_Field, Sort_Order, Notes)
           SELECT v.code, v.name, c.Currencies_Id, v.rate_type, v.provider, v.pkey, v.pfield, v.ord, v.notes
           FROM (VALUES
               ('ESTR',      'Euro short-term rate (€STR)',     'EUR', 'Overnight',    'ECB',   'EST/B.EU000A2X2A25.WT',      NULL::text,       10, 'ECB overnight unsecured benchmark, published each TARGET business day.'),
               ('ECB_DFR',   'ECB deposit rate',                'EUR', 'Policy',       'ECB',   'FM/D.U2.EUR.4F.KR.DFR.LEV',  NULL::text,       20, 'ECB deposit facility rate — the euro policy rate.'),
               ('SOFR',      'Secured overnight financing rate (SOFR)', 'USD', 'Overnight', 'NYFED', 'secured/sofr',        'percentRate',    30, 'U.S. dollar counterpart of €STR, based on overnight Treasury repo.'),
               ('EFFR',      'Effective federal funds rate (EFFR)',     'USD', 'Overnight', 'NYFED', 'unsecured/effr',     'percentRate',    40, 'Volume-weighted median of overnight unsecured interbank lending.'),
               ('FED_UPPER', 'Fed funds target (upper bound)',  'USD', 'Target Upper', 'NYFED', 'unsecured/effr',            'targetRateTo',   50, 'FOMC target range, from the targetRateTo field of the NY Fed EFFR feed.'),
               ('FED_LOWER', 'Fed funds target (lower bound)',  'USD', 'Target Lower', 'NYFED', 'unsecured/effr',            'targetRateFrom', 60, 'FOMC target range, from the targetRateFrom field of the NY Fed EFFR feed.'),
               ('SONIA',     'Sterling Overnight Index Average (SONIA)', 'GBP', 'Overnight', 'BOE',   'IUDSOIA',                NULL::text,       70, 'Bank of England: the sterling overnight benchmark (unsecured), published each London business day.'),
               ('BOE_BANK',  'Bank of England Bank Rate',       'GBP', 'Policy',       'BOE',   'IUDBEDR',                    NULL::text,       80, 'The Bank of England policy rate.'),
               ('SARON',     'Swiss Average Rate Overnight (SARON)', 'CHF', 'Overnight', 'SNB',  'snbgwdzid/SARON',         NULL::text,       90, 'Swiss National Bank data portal: the Swiss franc overnight benchmark (secured, repo-based).'),
               ('SNB_POLICY', 'SNB policy rate',                'CHF', 'Policy',       'SNB',   'snbgwdzid/LZ',               NULL::text,      100, 'The Swiss National Bank policy rate (Leitzins).'),
               ('CORRA',     'Canadian Overnight Repo Rate Average (CORRA)', 'CAD', 'Overnight', 'BOC', 'AVG.INTWO',          NULL::text,      110, 'Bank of Canada Valet: the Canadian dollar overnight benchmark (repo-based).'),
               ('BOC_TARGET', 'Bank of Canada target rate',     'CAD', 'Policy',       'BOC',   'V39079',                     NULL::text,      120, 'The Bank of Canada target for the overnight rate.'),
               ('TONA',      'Tokyo Overnight Average rate (TONA)', 'JPY', 'Overnight', 'BOJ',  'FM01/STRDCLUCON',            NULL::text,      130, 'Bank of Japan: uncollateralised overnight call rate (daily average) — the yen overnight benchmark.'),
               ('BOJ_BASIC', 'BoJ basic loan rate',             'JPY', 'Policy',       'BOJ',   'IR01/MADR1Z@D',              NULL::text,      140, 'The Bank of Japan basic discount / loan rate: it moves with the policy rate, so it shows when the BoJ changes it (the policy rate itself is a target for the call rate, not a published series).'),
               ('AONIA',     'Australian overnight cash rate (AONIA)', 'AUD', 'Overnight', 'RBA',  'f1-data/FIRMMCRID',       NULL::text,      150, 'Reserve Bank of Australia: interbank overnight cash rate.'),
               ('RBA_CASH',  'RBA cash rate target',            'AUD', 'Policy',       'RBA',   'f1-data/FIRMMCRTD',          NULL::text,      160, 'The Reserve Bank of Australia cash rate target.')
           ) AS v(code, name, ccy, rate_type, provider, pkey, pfield, ord, notes)
           LEFT JOIN Currencies c ON c.Currencies_ShortName = v.ccy
           ON CONFLICT (Code) DO UPDATE
               SET Currencies_Id = COALESCE(Rate_Series.Currencies_Id, EXCLUDED.Currencies_Id)""",
        # Default tracking pair, XEON vs €STR. Only before any rate has ever been downloaded (and
        # while nothing is configured), so removing it later in the UI sticks.
        """INSERT INTO Rate_Tracking (Securities_Id, Rate_Series_Id)
           SELECT s.Securities_Id, r.Rate_Series_Id
           FROM Securities s, Rate_Series r
           WHERE s.Ticker = 'XEON.DE' AND r.Code = 'ESTR'
             AND NOT EXISTS (SELECT 1 FROM Rate_Tracking)
             AND NOT EXISTS (SELECT 1 FROM Historical_Rates)
           ON CONFLICT DO NOTHING""",
    ]
    try:
        conn = psycopg2.connect(**DB_CONFIG)
        # One process at a time: every web worker and the scheduler run this on start. On a brand-new database they
        # all tried to create the schema at once and tripped over each other ("duplicate key ... pg_extension_name_index",
        # "tuple concurrently updated"). A session-level advisory lock, released when this connection closes, makes the
        # others wait until the first has finished; they then find the schema there and only run the idempotent steps.
        lock_cur = conn.cursor()
        lock_cur.execute("SELECT pg_advisory_lock(%s)", (_STARTUP_LOCK_KEY,))
        lock_cur.close()
        conn.commit()
        try:
            just_bootstrapped = _bootstrap_schema_if_empty(conn)
        except Exception as bootstrap_exc:
            just_bootstrapped = False
            conn.rollback()
            log.warning("Schema bootstrap failed: %s", bootstrap_exc)
        if just_bootstrapped:
            try:
                _seed_reference_data(conn)
            except Exception as seed_exc:
                conn.rollback()
                log.warning("Reference data seeding failed: %s", seed_exc)
        mig_cur  = conn.cursor()
        from database.change_log import SCHEMA as _CHANGE_LOG
        for stmt in _STMTS + _CHANGE_LOG + extra_schema():
            try:
                mig_cur.execute(stmt)
                conn.commit()
            except Exception as stmt_exc:
                conn.rollback()
                log.warning("Startup migration statement failed: %s — %s", stmt, stmt_exc)
        mig_cur.close()
        conn.close()
        log.info("Startup migrations completed.")
    except Exception as exc:
        log.warning("Startup migration connection failed: %s", exc)


_run_startup_migrations()


def get_connection() -> extensions.connection:
    """Open and return a plain (non-pooled) connection with retry on transient failure.

    Kept for backward compatibility. Prefer get_db() for new code.
    """
    conn = _retry(lambda: psycopg2.connect(**DB_CONFIG), "get_connection")
    _apply_tz(conn)
    _identify(conn)
    try:
        _apply_scope(conn)                  # the connection is the caller's to close, and the views go with it
    except Exception:
        conn.close()
        raise
    return conn


def get_sql_database() -> SQLDatabase:
    """Return a LangChain SQLDatabase with pool_pre_ping so stale connections
    are transparently replaced, and retry on the initial connect."""
    def _build():
        return SQLDatabase.from_uri(
            DB_URI,
            engine_args={"pool_pre_ping": True, "connect_args": {"connect_timeout": 10}},
            include_tables=[
                'accounts', 'transactions', 'splits',
                'categories', 'currencies', 'institutions',
                'historical_fx', 'historical_prices', 'holdings',
                'investments', 'payees', 'securities',
            ],
            sample_rows_in_table_info=0
        )
    return _retry(_build, "get_sql_database")