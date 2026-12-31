import logging
import math
import yfinance as yf
import pdfplumber
import requests
import csv
import io
import re
import threading
import time
import pandas as pd
from tvDatafeed import TvDatafeed, Interval
from database.connection import get_connection
from ai.llm import get_custom_session
from datetime import datetime, timedelta
from decimal import Decimal
from config.settings import ENV_CONFIG
from psycopg2.extras import execute_batch, Json


# ── Trading-day validation ─────────────────────────────────────────────────────
# Maps TradingView TV_Exchange codes → exchange_calendars calendar IDs.
# Securities whose exchange is NOT listed get a weekday-only (Mon-Fri) check.
# Securities in _TV_ALWAYS_OPEN (crypto, FX 24/7) bypass the day filter entirely.
_TV_TO_XCAL: dict[str, str] = {
    "ATHEX":    "ASEX",    # Athens Stock Exchange
    "AMEX":     "XASE",    # NYSE American
    "BME":      "XMAD",    # Bolsa de Madrid
    "EURONEXT": "XPAR",    # Euronext (Paris as default)
    "FWB":      "XFRA",    # Frankfurt
    "NASDAQ":   "NASDAQ",
    "NYSE":     "NYSE",
    "NYMEX":    "NYMEX",   # Commodities futures
    "TSX":      "TSX",     # Toronto
    "VIE":      "XWBO",    # Vienna
    "XETR":     "XETR",    # Frankfurt XETRA
    "ICE":      "ICE",     # ICE Futures
    "SWB":      "XSTU",    # Stuttgart
    "CBOE":     "CFE",     # CBOE Futures
}

# Exchanges that trade around the clock — never filter by day
_TV_ALWAYS_OPEN: frozenset = frozenset({
    "COINBASE", "KRAKEN", "OKX", "BINANCE", "GEMINI",
    "BITSTAMP", "KUCOIN", "BYBIT", "CRYPTO",
})

# FX / commodity data providers on TradingView.
# These trade Mon–Fri (no fixed exchange calendar) so today's price is valid
# on any weekday regardless of time-of-day.  They are NOT 24/7 (stop on
# weekends) so they don't belong in _TV_ALWAYS_OPEN.
_TV_WEEKDAY_OPEN: frozenset = frozenset({
    "FX_IDC",      # TradingView FX / commodity composite feed (XAGEUR, XAUUSD …)
    "TVC",         # TradingView Composite (indices, metals, economic data)
    "OANDA",       # OANDA FX rates
    "FOREXCOM",    # Forex.com
    "FXCM",        # FXCM
    "CURRENCYCOM", # Currency.com
    "CAPITALCOM",  # Capital.com CFDs
    "PYTH",        # Pyth Network oracle prices
    "ICEUS",       # ICE US (some commodity indices on TV)
})

_xcal_cache: dict[str, object] = {}   # cache calendar objects (one per process)


# A download of all securities leaves out the inactive ones, unless some are still held (their value needs a price).
# A download of one chosen security always runs.
WANTED_ONLY = """ AND (Is_Active OR EXISTS (SELECT 1 FROM Holdings h
                    WHERE h.Securities_Id = Securities.Securities_Id AND ABS(h.Quantity) > 1e-9))"""


def _is_tv_trading_day(dt_str: str, tv_exchange: str) -> bool:
    """Return True if *dt_str* is a valid trading session for *tv_exchange*.

    Logic (in order):
      1. Crypto / always-open exchanges → True unconditionally.
      2. Saturday / Sunday → False for all equity/futures/FX exchanges.
      3. FX / commodity weekday-open exchanges → True on weekdays.
      4. Exchange in _TV_TO_XCAL → query the exchange_calendars holiday calendar.
      5. Unknown exchange → weekday check already passed in step 2; allow.
    """
    exch = (tv_exchange or "").upper().strip()

    # 1. Crypto — 24/7, no restriction
    if exch in _TV_ALWAYS_OPEN:
        return True

    from datetime import date as _date
    try:
        dt = _date.fromisoformat(dt_str)
    except ValueError:
        return True     # unparseable date — don't block it

    # 2. Weekends are never trading days for equity/futures/FX markets
    if dt.weekday() >= 5:       # 5 = Saturday, 6 = Sunday
        return False

    # 3. FX / commodity weekday-open — valid on any weekday (no holiday calendar)
    if exch in _TV_WEEKDAY_OPEN:
        return True

    # 4. Full holiday calendar via exchange_calendars
    cal_code = _TV_TO_XCAL.get(exch)
    if cal_code:
        try:
            import exchange_calendars as _xcals
            if cal_code not in _xcal_cache:
                _xcal_cache[cal_code] = _xcals.get_calendar(cal_code)
            return bool(_xcal_cache[cal_code].is_session(dt_str))
        except Exception as _e:
            logging.debug("exchange_calendars check failed for %s %s: %s", cal_code, dt_str, _e)

    # 4. Exchange not in map — weekday check already passed; allow
    return True


def _today_price_state(tv_exchange: str) -> str:
    """Return the current state of today's session for *tv_exchange*.

    Returns one of:
      "pre_market"  — session hasn't started yet → skip (TradingView returns garbage)
      "open"        — session is in progress    → allow (live intraday price)
      "closed"      — session ended + 15 min    → allow (final authoritative close)
      "holiday"     — no session today          → skip (handled by Guard 2 already)

    For crypto (_TV_ALWAYS_OPEN): always "open".
    For FX/commodity weekday-open exchanges (_TV_WEEKDAY_OPEN): "open" on
      weekdays, "holiday" on weekends.
    For exchanges not in any known set: consistent with _is_tv_trading_day() —
      allow on weekdays ("open"), block on weekends ("holiday").
    """
    from datetime import datetime, timezone, timedelta, date as _date

    exch = (tv_exchange or "").upper().strip()

    if exch in _TV_ALWAYS_OPEN:
        return "open"

    # FX / commodity weekday-open exchanges — valid any time on weekdays
    if exch in _TV_WEEKDAY_OPEN:
        return "open" if _date.today().weekday() < 5 else "holiday"

    cal_code = _TV_TO_XCAL.get(exch)
    if not cal_code:
        # Exchange not in any known set.  Consistent with _is_tv_trading_day():
        # allow on weekdays, block on weekends.  This covers FX/commodity pairs
        # whose TV exchange code is not yet in _TV_WEEKDAY_OPEN (e.g. new data
        # providers) rather than silently dropping today's valid price.
        return "open" if _date.today().weekday() < 5 else "holiday"

    try:
        import exchange_calendars as _xcals
        today_str = _date.today().isoformat()

        if cal_code not in _xcal_cache:
            _xcal_cache[cal_code] = _xcals.get_calendar(cal_code)
        cal = _xcal_cache[cal_code]

        if not cal.is_session(today_str):
            return "holiday"

        now_utc   = datetime.now(timezone.utc)
        open_utc  = cal.session_open(today_str).tz_convert("UTC").to_pydatetime()
        close_utc = cal.session_close(today_str).tz_convert("UTC").to_pydatetime()

        if now_utc < open_utc:
            return "pre_market"
        if now_utc < close_utc + timedelta(minutes=15):
            return "open"
        return "closed"

    except Exception as exc:
        # "unknown" makes Guard 1.5 skip today's price for every security on this
        # exchange — a missing/broken exchange_calendars install silently does this
        # for every mapped exchange, every day, so this needs to be loud, not debug.
        logging.warning("_today_price_state(%s) failed, treating as unknown: %s", exch, exc)
        return "unknown"


# Kept for backward-compat (used in tests)
def _market_closed_for_today(tv_exchange: str) -> bool:
    return _today_price_state(tv_exchange) == "closed"


def download_historical_fx(tsperiod=None, currencies_id=None):
    """Download historical FX rates from Yahoo Finance.

    Parameters
    ----------
    tsperiod : str, optional
        Yahoo Finance period string (e.g. "1mo", "1y"). Defaults to "1m".
    currencies_id : int, optional
        When provided, only download rates for this single Currencies_Id.
        When omitted (None), download rates for every non-EUR currency whose
        Download_FX is on. A single currency asked for by id is downloaded either way.
    """
    conn = get_connection()
    cur = conn.cursor()
    custom_session = get_custom_session()

    if not tsperiod:
        tsperiod="1m"

    try:
        cur.execute("SELECT Currencies_Id FROM Currencies WHERE Currencies_ShortName = 'EUR'")
        target_id = cur.fetchone()[0]

        if currencies_id is not None:
            cur.execute(
                "SELECT Currencies_Id, Currencies_ShortName FROM Currencies "
                "WHERE Currencies_Id = %s AND Currencies_ShortName != 'EUR'",
                (int(currencies_id),),
            )
        else:
            cur.execute(
                "SELECT Currencies_Id, Currencies_ShortName FROM Currencies "
                "WHERE Currencies_ShortName != 'EUR' AND Download_FX"
            )
        currencies = cur.fetchall()
        
        for base_id, symbol in currencies:
            logging.info(f"Downloading historical data for {symbol}...")
            ticker_symbol = f"EUR{symbol}=X"
            ticker = yf.Ticker(ticker_symbol, session=custom_session)
            hist = ticker.history(period=tsperiod)
            
            if hist.empty:
                logging.warning(f"No data found for {ticker_symbol}")
                continue
            
            for date, row in hist.iterrows():
                rate_to_eur = float(1 / row['Close'])
                formatted_date = date.strftime('%Y-%m-%d')
                
                cur.execute("""
                    INSERT INTO Historical_FX (Currencies_Id_1, Currencies_Id_2, Date, FX_Rate)
                    VALUES (%s, %s, %s, %s)
                    ON CONFLICT (Currencies_Id_1, Currencies_Id_2, Date)
                    DO UPDATE SET FX_Rate = EXCLUDED.FX_Rate
                """, (base_id, target_id, formatted_date, rate_to_eur))
            
            conn.commit()
            logging.info(f"Completed import for {symbol}")
            
    except Exception as e:
        logging.error(f"❌ Error: {e}")
        logging.error(f"Error: {e}")
    finally:
        cur.close()
        conn.close()

def _ts_to_date(ts):
    """Convert a Yahoo Finance Unix timestamp (int or None) to a date, or None."""
    if not ts:
        return None
    try:
        return datetime.fromtimestamp(int(ts)).date()
    except (OSError, OverflowError, ValueError):
        return None


def _compute_fair_values(cur, eps_updates):
    """Recompute Fair_Value on Securities_Quote for each (sec_id, trailing_eps,
    forward_eps) in eps_updates, using that security's OWN historical median P/E
    (from Historical_Prices joined against Securities_Annual_EPS, just upserted by
    the caller) times its current normalized EPS.

    This is an approximation of GuruFocus's "GF Value" concept — reversion to a
    stock's own historical trading multiple — not a reproduction of their exact,
    undisclosed formula: Yahoo's free tier only exposes ~4 years of annual EPS
    (GuruFocus typically uses a decade-plus), and GuruFocus blends multiple
    multiples (P/E, P/S, P/B) plus its own growth model rather than P/E alone.
    Tested against a real published GF Value (AAPL) during development — this
    approach lands within ~10%, versus ~30% off for a pure growth-rate heuristic.

    Skipped (leaves Fair_Value NULL) for a security with no positive EPS (trailing
    or forward), no annual EPS history at all, or fewer than 6 monthly price points
    to compute a median from — not enough basis for a trustworthy estimate.

    A dedicated pass rather than folded into the scalar quote/dividend updates above
    since it re-reads years of Historical_Prices per security — meaningfully heavier
    than a single-row upsert — and only for securities that actually got EPS data
    this run.
    """
    if not eps_updates:
        return 0

    norm_eps_map = {}
    for sec_id, trailing_eps, forward_eps in eps_updates:
        vals = [v for v in (trailing_eps, forward_eps) if v is not None and v > 0]
        if vals:
            norm_eps_map[sec_id] = sum(vals) / len(vals)
    if not norm_eps_map:
        return 0

    sec_ids = list(norm_eps_map.keys())
    cur.execute("""
        SELECT Securities_Id, Fiscal_Year_End, Diluted_EPS
        FROM Securities_Annual_EPS
        WHERE Securities_Id = ANY(%s) AND Diluted_EPS IS NOT NULL
        ORDER BY Securities_Id, Fiscal_Year_End
    """, (sec_ids,))
    eps_df = pd.DataFrame(cur.fetchall(), columns=['securities_id', 'fiscal_year_end', 'diluted_eps'])
    if eps_df.empty:
        return 0
    eps_df['fiscal_year_end'] = pd.to_datetime(eps_df['fiscal_year_end'])

    fair_value_updates = []
    for sec_id, norm_eps in norm_eps_map.items():
        eps_hist = eps_df[eps_df['securities_id'] == sec_id].sort_values('fiscal_year_end')
        if eps_hist.empty:
            continue

        # Monthly-sampled (not daily) price history — a median needs a
        # representative spread, not every trading day, and this keeps years of
        # history cheap to pull per security across a few hundred securities.
        cur.execute("""
            SELECT DISTINCT ON (date_trunc('month', Date)) Date, Close
            FROM Historical_Prices
            WHERE Securities_Id = %s AND Date >= %s
            ORDER BY date_trunc('month', Date), Date DESC
        """, (sec_id, eps_hist['fiscal_year_end'].iloc[0].date()))
        px_rows = cur.fetchall()
        if len(px_rows) < 6:
            continue

        px_df = pd.DataFrame(px_rows, columns=['date', 'close'])
        px_df['date'] = pd.to_datetime(px_df['date'])
        px_df = px_df.sort_values('date')

        merged = pd.merge_asof(
            px_df, eps_hist[['fiscal_year_end', 'diluted_eps']],
            left_on='date', right_on='fiscal_year_end', direction='backward',
        )
        merged = merged.dropna(subset=['diluted_eps'])
        merged = merged[merged['diluted_eps'] > 0]
        if len(merged) < 6:
            continue

        pe_series = merged['close'].astype(float) / merged['diluted_eps'].astype(float)
        # Clamp to a sane range — a thin/volatile EPS history can otherwise produce
        # an implied multiple in the hundreds (near-zero past earnings) or single
        # digits (a one-off earnings spike), neither of which is a usable "normal"
        # multiple to project forward.
        median_pe = max(3.0, min(float(pe_series.median()), 100.0))

        fair_value_updates.append((
            round(median_pe * norm_eps, 4), round(median_pe, 4),
            round(norm_eps, 4), int(len(eps_hist)), sec_id,
        ))

    if fair_value_updates:
        execute_batch(cur, """
            UPDATE Securities_Quote
            SET Fair_Value = %s, Fair_Value_Pe = %s, Fair_Value_Eps = %s, Fair_Value_Years = %s
            WHERE Securities_Id = %s
        """, fair_value_updates, page_size=200)

    return len(fair_value_updates)


class _YahooCrumbWatch(logging.Handler):
    """Notes, per thread, that yfinance logged a 401: "Invalid Crumb", or "User is unable to access
    this feature" while Yahoo refuses its details service altogether. yfinance doesn't raise on
    it: ticker.info just comes back partly empty, which would look like a security with no sector
    and overwrite its quote with blanks. An invalid crumb happens to the first few parallel requests of a run,
    before yfinance has fetched its crumb."""

    def __init__(self):
        super().__init__(level=logging.ERROR)
        self._local = threading.local()

    def emit(self, record):
        msg = record.getMessage()
        if "Invalid Crumb" in msg or "HTTP Error 401" in msg:
            self._local.hit = True

    def reset(self):
        self._local.hit = False

    def hit(self) -> bool:
        return getattr(self._local, "hit", False)


def download_securities_info_from_yahoo(target_sec_id=None):
    """Download securities information from Yahoo Finance.

    Fetches sector, industry, analyst rating, target price, dividend summary
    fields (yield, rate, ex-date, pay-date, payout ratio, 5Y avg yield), and
    trailing/forward EPS + historical annual EPS (income_stmt — Yahoo's free
    tier only exposes ~4 years) for all securities that have a Yahoo_Ticker
    defined. The EPS data feeds a Fair Value estimate (this security's own
    historical median P/E, from Historical_Prices joined against the annual
    EPS points, times current normalized EPS) written to Securities_Quote —
    see _compute_fair_values below for the actual calculation.

    Requests are made in parallel (up to MAX_WORKERS concurrent threads) to
    minimise wall-clock time; DB writes are batched into a single
    executemany + commit.

    Dividend fields come from the same ticker.info call — no extra API
    requests.  Historical dividend records and frequency are downloaded
    separately via download_dividend_history().
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed
    from database.queries import _ensure_fair_value_schema

    MAX_WORKERS = 5   # conservative — avoids Yahoo rate-limiting
    CRUMB_RETRY_DELAYS = (3, 10)   # seconds before each one-at-a-time retry of a crumb failure

    _ensure_fair_value_schema()

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()
    crumb_watch = _YahooCrumbWatch()

    def _fetch(sec_id, sec_name, symbol):
        """Fetch Yahoo info for one ticker; returns a result tuple."""
        try:
            ticker = yf.Ticker(symbol, session=custom_session)
            crumb_watch.reset()
            info   = ticker.info
            if crumb_watch.hit():
                raise RuntimeError("Invalid Crumb (Yahoo 401)")
            if len(info or {}) <= 1:      # refused without a word, or delisted: what is stored is better than nothing
                raise RuntimeError("Yahoo returned no details")

            # ── Existing fields ────────────────────────────────────────────
            sector   = info.get('sector')   or None
            industry = info.get('industry') or None
            _raw     = info.get('recommendationKey')
            rating   = (
                None
                if (not _raw or str(_raw).strip().lower() in ('none', 'n/a', ''))
                else str(_raw).strip().lower()
            )
            # ISIN — not in ticker.info; requires the dedicated ticker.isin
            # property which hits a separate Yahoo search endpoint.
            # Validate: must be exactly 12 alphanumeric characters.
            isin = None
            try:
                _isin_raw = ticker.isin
                if (isinstance(_isin_raw, str)
                        and len(_isin_raw.strip()) == 12
                        and _isin_raw.strip().upper() not in ('-', 'N/A', 'NONE')):
                    isin = _isin_raw.strip().upper()
            except Exception:
                pass   # not available for this ticker — leave as None

            # ── Dividend summary (free — already in ticker.info) ───────────
            # Yahoo's dividendYield is already expressed as a percentage value
            # (e.g. 0.96 means 0.96%, 3.55 means 3.55%) — store as-is, no ×100.
            _dy = info.get('dividendYield')
            div_yield = round(float(_dy), 4) if _dy else None

            div_rate = info.get('dividendRate') or None  # annual per share

            # fiveYearAvgDividendYield is already in % (e.g. 2.34).
            _fa = info.get('fiveYearAvgDividendYield')
            five_yr_avg = round(float(_fa), 4) if _fa else None

            # payoutRatio is a decimal (0.45 = 45 %); store as %.
            _pr = info.get('payoutRatio')
            payout = round(float(_pr) * 100, 4) if _pr else None

            ex_div_date  = _ts_to_date(info.get('exDividendDate'))
            div_pay_date = _ts_to_date(
                info.get('dividendDate') or info.get('lastDividendDate')
            )

            # ── Quote summary (free — already in ticker.info) ──────────────
            # Powers Security Detail's Overview tab. Price/change themselves
            # aren't stored here — Price already comes from Historical_Prices
            # (latest_price), Change is derived client-side from that vs.
            # Prev_Close, avoiding a stale duplicate of data we already have.
            def _clamped(raw, max_abs):
                """None if raw isn't a finite number or exceeds the target
                NUMERIC column's precision — e.g. a distressed penny stock's
                near-zero earnings can make Yahoo's trailingPE absurdly large
                (into the millions), which would otherwise raise a Postgres
                'numeric field overflow' on this one row and, since every
                security's quote/sector/dividend/ISIN update shares a single
                transaction, silently discard the entire batch's results."""
                if raw is None:
                    return None
                try:
                    val = float(raw)
                except (TypeError, ValueError):
                    return None
                if not math.isfinite(val) or abs(val) >= max_abs:
                    return None
                return val

            # Some exchanges quote in a minor currency unit Yahoo reports as
            # its own currency code — e.g. London Stock Exchange ordinary
            # shares in "GBp"/"GBX" (pence) rather than "GBP" (pounds), a
            # factor of 100 apart. Every price-like field below (but not
            # dividendRate, dividendYield, trailingPE, or marketCap — Yahoo
            # already reports those in the major unit even for GBp tickers)
            # needs dividing by this scale before storing, or a GBp security's
            # market value ends up ~100x too high everywhere in the app.
            price_scale = 100.0 if str(info.get('currency') or '').strip() in ('GBp', 'GBX') else 1.0

            def _scaled(raw):
                return (raw / price_scale) if raw else None

            target_price = _scaled(info.get('targetMeanPrice'))

            quote = (
                _scaled(info.get('previousClose')),
                _scaled(info.get('open')),
                _scaled(info.get('dayHigh')),
                _scaled(info.get('dayLow')),
                _scaled(info.get('fiftyTwoWeekHigh')),
                _scaled(info.get('fiftyTwoWeekLow')),
                info.get('volume') or None,
                info.get('averageVolume') or None,
                _clamped(info.get('trailingPE'), 10 ** 6),   # NUMERIC(10,4)
                _clamped(info.get('marketCap'), 10 ** 18),   # NUMERIC(20,2)
            )

            # ── EPS (fair-value input) ──────────────────────────────────────
            # trailing/forward EPS are free fields on the same info dict already
            # fetched above. Historical annual EPS needs a separate property —
            # income_stmt — which isn't available for every security type (ETFs,
            # crypto, bonds, some foreign listings raise or return None here),
            # so it's wrapped on its own rather than failing the whole fetch.
            trailing_eps = _scaled(info.get('trailingEps'))
            forward_eps  = _scaled(info.get('forwardEps'))
            annual_eps = []
            try:
                stmt = ticker.income_stmt
                if stmt is not None and 'Diluted EPS' in stmt.index:
                    for dt, val in stmt.loc['Diluted EPS'].items():
                        if val is not None and math.isfinite(float(val)):
                            annual_eps.append((pd.Timestamp(dt).date(), _scaled(float(val))))
            except Exception:
                pass

            return (sec_id, sec_name, symbol,
                    sector, industry, rating, target_price,
                    div_yield, div_rate, five_yr_avg, payout,
                    ex_div_date, div_pay_date,
                    isin,
                    quote,
                    price_scale,
                    (trailing_eps, forward_eps, annual_eps),
                    None)
        except Exception as exc:
            return (sec_id, sec_name, symbol,
                    None, None, None, None,
                    None, None, None, None,
                    None, None,
                    None,
                    None,
                    None,
                    None,
                    str(exc))

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL
              AND  Yahoo_Ticker != ''
              AND  Securities_Name NOT LIKE 'Hellenic T-Bill%'
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {int(target_sec_id)}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"

        cur.execute(base_query)
        securities = cur.fetchall()

        if not securities:
            logging.warning("No matching securities found with a valid Yahoo Ticker.")
            return

        total = len(securities)
        print(f"Fetching Yahoo info for {total} securities (up to {MAX_WORKERS} in parallel)…")
        logging.info(f"Fetching Yahoo info for {total} securities…")

        # ── Parallel fetch ────────────────────────────────────────────────────
        results = []
        futures = {}
        yf_logger = logging.getLogger("yfinance")
        yf_logger.addHandler(crumb_watch)
        try:
            conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads
            with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
                for sec_id, sec_name, symbol in securities:
                    f = pool.submit(_fetch, sec_id, sec_name, symbol)
                    futures[f] = sec_name

                for f in as_completed(futures):
                    results.append(f.result())

            # ── Retry crumb failures, one at a time, once yfinance has its crumb ──
            # A row still failing keeps its error, so the batch update below skips it
            # and leaves its stored sector, dividends and quote as they were.
            for delay in CRUMB_RETRY_DELAYS:
                failed = [r for r in results if r[-1] and "Invalid Crumb" in r[-1]]
                if not failed:
                    break
                logging.info(f"Yahoo info: retrying {len(failed)} security(ies) after an Invalid Crumb error, in {delay}s…")
                time.sleep(delay)
                in_a_row = 0
                for r in failed:
                    again = _fetch(r[0], r[1], r[2])
                    results[results.index(r)] = again
                    in_a_row = in_a_row + 1 if again[-1] else 0
                    if in_a_row >= 5:     # Yahoo is refusing everything: asking for the rest would only prolong it
                        break
            still_failed = [r[2] for r in results if r[-1] and "Invalid Crumb" in r[-1]]
            if still_failed:
                logging.warning(f"Yahoo info: still an Invalid Crumb for {len(still_failed)} security(ies): {', '.join(still_failed[:20])}{'…' if len(still_failed) > 20 else ''} — left unchanged this run.")
        finally:
            yf_logger.removeHandler(crumb_watch)

        # ── Batch DB update ───────────────────────────────────────────────────
        sec_industry_updates = []    # rows that have sector/industry
        div_updates          = []    # ALL rows that returned without error
        isin_updates         = []    # (isin, sec_id) where Yahoo returned an ISIN
        quote_updates        = []    # ALL rows that returned without error
        price_scale_updates  = []    # (price_scale, sec_id) — only when non-default (100)
        eps_updates          = []    # (sec_id, trailing_eps, forward_eps) — always, even with no annual history
        annual_eps_rows      = []    # (sec_id, fiscal_year_end, diluted_eps)

        for row in results:
            (sec_id, sec_name, symbol,
             sector, industry, rating, target_price,
             div_yield, div_rate, five_yr_avg, payout,
             ex_div_date, div_pay_date,
             isin,
             quote,
             price_scale,
             eps_data,
             err) = row

            if err:
                print(f"  ⚠️ Error fetching {sec_name} ({symbol}): {err}")
                logging.warning(f"Yahoo info error for {sec_name} ({symbol}): {err}")
                continue

            # Sector / industry update (only when both are present)
            if sector and industry:
                print(f"  ✔ {sec_name}: sector={sector}, industry={industry}, "
                      f"rating={rating}, target={target_price}")
                logging.info(f"Yahoo info {sec_name}: sector={sector}, "
                             f"industry={industry}, rating={rating}, target={target_price}")
                sec_industry_updates.append(
                    (sector, industry, rating, target_price, sec_id)
                )
            else:
                print(f"  ⚠️ No sector/industry for {sec_name} ({symbol})")
                logging.warning(f"No sector/industry for {sec_name} ({symbol})")

            # Dividend update (always, even for crypto/ETFs with no sector)
            has_div = any(v is not None for v in
                          (div_yield, div_rate, ex_div_date, div_pay_date))
            if has_div:
                print(f"       div: yield={div_yield}% rate={div_rate} "
                      f"ex={ex_div_date} pay={div_pay_date} "
                      f"payout={payout}% 5yr={five_yr_avg}%")
            div_updates.append(
                (div_yield, div_rate, five_yr_avg, payout,
                 ex_div_date, div_pay_date, sec_id)
            )

            # ISIN update (separate — only when Yahoo returned a valid ISIN)
            if isin:
                print(f"       isin={isin}")
                isin_updates.append((isin, sec_id))

            # Quote update (Security Detail Overview tab)
            quote_updates.append((sec_id, *quote))

            # Price_Scale update — only written when non-default (100), since
            # the column already defaults to 1 and there's no need to touch
            # every security's row on every run just to reassert that default.
            if price_scale and price_scale != 1.0:
                price_scale_updates.append((price_scale, sec_id))

            # EPS (fair-value input) — trailing/forward kept in memory only, for
            # _compute_fair_values below; annual history is the one that's persisted.
            trailing_eps, forward_eps, annual_eps = eps_data
            eps_updates.append((sec_id, trailing_eps, forward_eps))
            for fy_end, eps_val in annual_eps:
                if eps_val is not None:
                    annual_eps_rows.append((sec_id, fy_end, eps_val))

        if sec_industry_updates:
            cur.executemany("""
                UPDATE Securities
                SET    Sector               = %s,
                       Industry             = %s,
                       Analyst_Rating       = COALESCE(%s, Analyst_Rating),
                       Analyst_Target_Price = COALESCE(%s, Analyst_Target_Price)
                WHERE  Securities_Id = %s
            """, sec_industry_updates)

        if div_updates:
            cur.executemany("""
                UPDATE Securities
                SET    Dividend_Yield      = COALESCE(%s, Dividend_Yield),
                       Dividend_Rate       = COALESCE(%s, Dividend_Rate),
                       Five_Year_Avg_Yield = COALESCE(%s, Five_Year_Avg_Yield),
                       Payout_Ratio        = COALESCE(%s, Payout_Ratio),
                       Ex_Dividend_Date    = COALESCE(%s, Ex_Dividend_Date),
                       Dividend_Pay_Date   = COALESCE(%s, Dividend_Pay_Date)
                WHERE  Securities_Id = %s
            """, div_updates)

        # ISIN: dedicated pass — only fills NULL/empty slots, never overwrites
        # a manually entered ISIN with Yahoo's value.
        if isin_updates:
            cur.executemany("""
                UPDATE Securities
                SET    ISIN = %s
                WHERE  Securities_Id = %s
                  AND  (ISIN IS NULL OR ISIN = '')
            """, isin_updates)
            print(f"  ISIN: {len(isin_updates)} securities with Yahoo ISIN "
                  f"(only NULL/empty slots written).")

        if quote_updates:
            execute_batch(cur, """
                INSERT INTO Securities_Quote
                    (Securities_Id, Prev_Close, Day_Open, Day_High, Day_Low,
                     Week52_High, Week52_Low, Volume, Avg_Volume, Trailing_PE, Market_Cap,
                     Quote_Updated_At)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    Prev_Close = EXCLUDED.Prev_Close, Day_Open = EXCLUDED.Day_Open,
                    Day_High = EXCLUDED.Day_High, Day_Low = EXCLUDED.Day_Low,
                    Week52_High = EXCLUDED.Week52_High, Week52_Low = EXCLUDED.Week52_Low,
                    Volume = EXCLUDED.Volume, Avg_Volume = EXCLUDED.Avg_Volume,
                    Trailing_PE = EXCLUDED.Trailing_PE, Market_Cap = EXCLUDED.Market_Cap,
                    Quote_Updated_At = NOW()
            """, quote_updates, page_size=500)

        if price_scale_updates:
            cur.executemany("""
                UPDATE Securities SET Price_Scale = %s WHERE Securities_Id = %s
            """, price_scale_updates)
            print(f"  Price_Scale: {len(price_scale_updates)} securities quoted in a "
                  f"minor currency unit (e.g. GBp/GBX pence) — scale factor recorded.")

        if annual_eps_rows:
            execute_batch(cur, """
                INSERT INTO Securities_Annual_EPS (Securities_Id, Fiscal_Year_End, Diluted_EPS)
                VALUES (%s, %s, %s)
                ON CONFLICT (Securities_Id, Fiscal_Year_End) DO UPDATE SET
                    Diluted_EPS = EXCLUDED.Diluted_EPS
            """, annual_eps_rows, page_size=500)

        fair_value_count = _compute_fair_values(cur, eps_updates)

        conn.commit()
        print(f"Yahoo info update complete — "
              f"{len(sec_industry_updates)} sector/industry, "
              f"{sum(1 for r in div_updates)} dividend fields, "
              f"{len(isin_updates)} ISIN(s), "
              f"{len(price_scale_updates)} Price_Scale, "
              f"{fair_value_count} Fair Value updated "
              f"(out of {total} securities).")
        logging.info(f"Yahoo info update complete — {len(sec_industry_updates)} "
                     f"sector/industry, dividend fields for {len(div_updates)} securities, "
                     f"{len(isin_updates)} ISIN(s), {fair_value_count} Fair Value written.")

    except Exception as e:
        logging.error(f"❌ Error: {e}")
        logging.error(f"Error: {e}")
    finally:
        cur.close()
        conn.close()


def download_dividend_history(target_sec_id=None):
    """Download full historical dividend records from Yahoo Finance.

    Populates the Securities_Dividends table (one row per ex-date per
    security) and back-fills Dividend_Frequency on the Securities row by
    analysing how many payments occurred in the most recent full calendar
    year.

    This is kept separate from download_securities_info_from_yahoo because
    ticker.dividends is a heavier API call (returns a time series, not just
    a scalar) and is not needed as frequently.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()

    def _infer_frequency(dividends: "pd.Series") -> "str | None":
        """Return frequency label from a yfinance dividends Series.

        Strategy:
        1. Try the most recent *completed* calendar year (i.e. not the current
           partial year) — most reliable signal.
        2. If no completed year has data, fall back to a trailing-12-month
           window anchored to the latest ex-date.
        3. As a last resort, use the current partial year.

        This avoids mis-classifying a quarterly payer as Semi-Annual simply
        because only 2 of 4 payments have occurred in the current year.
        """
        if dividends is None or dividends.empty:
            return None

        import datetime as _dt

        def _label(count: int) -> str:
            if count >= 10:
                return "Monthly"
            if count >= 4:
                return "Quarterly"
            if count >= 2:
                return "Semi-Annual"
            return "Annual"

        current_year = _dt.date.today().year

        # 1. Most recent completed calendar year with at least one payment
        completed_years = sorted(
            [yr for yr in dividends.index.year.unique() if yr < current_year],
            reverse=True,
        )
        for yr in completed_years:
            count = int((dividends.index.year == yr).sum())
            if count > 0:
                return _label(count)

        # 2. Trailing 12-month window anchored to the latest ex-date
        latest = dividends.index.max()
        cutoff = latest - pd.DateOffset(months=12)
        trailing = dividends[dividends.index > cutoff]
        if not trailing.empty:
            return _label(len(trailing))

        # 3. Current partial year as last resort
        count = int((dividends.index.year == current_year).sum())
        if count > 0:
            return _label(count)

        return None

    def _fetch(sec_id, sec_name, symbol, price_scale):
        try:
            import logging as _logging
            # yfinance logs period errors at ERROR level before raising — suppress them
            _yf_logger = _logging.getLogger("yfinance")
            _prev_level = _yf_logger.level
            _yf_logger.setLevel(_logging.CRITICAL)
            try:
                ticker = yf.Ticker(symbol, session=custom_session)
                divs   = ticker.dividends       # pandas Series, index = ex-date
            finally:
                _yf_logger.setLevel(_prev_level)
            if divs is None or divs.empty:
                return sec_id, sec_name, symbol, [], None, None
            rows = []
            skipped = 0
            price = latest_price_by_sec.get(sec_id)
            for ts, amount in divs.items():
                ex_date = ts.date() if hasattr(ts, 'date') else None
                if ex_date is None or amount <= 0:
                    continue
                # Like Historical_Prices, yfinance's dividends series for a
                # GBp/GBX (pence) security comes back in the minor unit —
                # scale it to the major unit so it lines up with the
                # already-scaled price and with Dividend_Rate (which Yahoo
                # reports in the major unit directly). Otherwise a per-share
                # amount looks ~100x too large next to the security's price.
                scaled_amount = float(amount) / price_scale
                # Yahoo's per-security dividend series isn't retroactively
                # adjusted for reverse splits the way price history is —
                # tickers that underwent a severe consolidation (e.g. Greek
                # banks recapitalized 2013-2015) report genuine pre-split
                # amounts still denominated in old-share terms, which land
                # many orders of magnitude above any plausible modern
                # per-share dividend (seen: >€40,000/share for a stock
                # trading at a few euros). A real per-share dividend can't
                # exceed the share's own trading price by much, so reject
                # anything wildly out of line with the latest known close
                # rather than storing it and re-corrupting the history on
                # every future re-download.
                if price and scaled_amount > price * 5:
                    skipped += 1
                    continue
                rows.append((sec_id, ex_date, scaled_amount))
            if skipped:
                print(f"  ⚠️ {sec_name}: skipped {skipped} implausible dividend amount(s) "
                      f"(> 5x latest price {price})")
            frequency = _infer_frequency(divs)
            return sec_id, sec_name, symbol, rows, frequency, None
        except Exception as exc:
            return sec_id, sec_name, symbol, [], None, str(exc)

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker, COALESCE(Price_Scale, 1)
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL
              AND  Yahoo_Ticker != ''
              AND  Securities_Name NOT LIKE 'Hellenic T-Bill%'
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {int(target_sec_id)}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"

        cur.execute(base_query)
        securities = cur.fetchall()

        if not securities:
            logging.warning("No securities with Yahoo Ticker found.")
            return

        cur.execute("""
            SELECT DISTINCT ON (Securities_Id) Securities_Id, Close
            FROM Historical_Prices
            ORDER BY Securities_Id, Date DESC
        """)
        latest_price_by_sec = {row[0]: float(row[1]) for row in cur.fetchall() if row[1] is not None}

        total = len(securities)
        print(f"Downloading dividend history for {total} securities…")

        futures = {}
        results = []
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            for sec_id, sec_name, symbol, price_scale in securities:
                f = pool.submit(_fetch, sec_id, sec_name, symbol, float(price_scale or 1))
                futures[f] = sec_name
            for f in as_completed(futures):
                results.append(f.result())

        all_rows      = []   # (sec_id, ex_date, amount) for Securities_Dividends
        freq_updates  = []   # (frequency, sec_id) for Securities

        for sec_id, sec_name, symbol, rows, frequency, err in results:
            if err:
                print(f"  ⚠️ {sec_name} ({symbol}): {err}")
                logging.warning(f"Dividend history error {sec_name}: {err}")
                continue
            if not rows:
                print(f"  — {sec_name}: no dividends")
                continue
            print(f"  ✔ {sec_name}: {len(rows)} records, frequency={frequency}")
            all_rows.extend(rows)
            if frequency:
                freq_updates.append((frequency, sec_id))

        # ── Upsert dividend rows ──────────────────────────────────────────────
        if all_rows:
            execute_batch(cur, """
                INSERT INTO Securities_Dividends (Securities_Id, Ex_Date, Amount)
                VALUES (%s, %s, %s)
                ON CONFLICT (Securities_Id, Ex_Date)
                DO UPDATE SET Amount = EXCLUDED.Amount
            """, all_rows, page_size=500)

        # ── Back-fill frequency on Securities ────────────────────────────────
        if freq_updates:
            cur.executemany("""
                UPDATE Securities
                SET    Dividend_Frequency = %s
                WHERE  Securities_Id = %s
            """, freq_updates)

        conn.commit()
        print(f"Dividend history complete — "
              f"{len(all_rows)} records upserted across "
              f"{sum(1 for r in results if r[3])} securities.")
        logging.info(f"Dividend history: {len(all_rows)} rows upserted.")

    except Exception as e:
        logging.error(f"❌ Error: {e}")
        logging.error(f"Error: {e}")
    finally:
        cur.close()
        conn.close()


def download_stock_splits(target_sec_id=None):
    """Download stock split history from Yahoo Finance into corporate_actions.

    Creates plain reference records only (Split / Reverse Split, ratio_new=<Yahoo's
    ratio>, ratio_old=1 — same multiplier convention the Corporate Action Preview/
    Execute flow already uses) — it doesn't touch Investments/Holdings, same as how
    Download Dividend History populates Securities_Dividends without creating actual
    dividend transactions. To apply a downloaded split to shares you actually held
    on that date, use the Corporate Actions tab's own Split entry (Preview → Execute)
    with the same date/ratio, same as recording one manually.

    corporate_actions has no unique constraint on (securities_id, effective_date,
    action_type), so re-running this checks for an existing Split/Reverse Split row
    on the same date before inserting, to stay idempotent.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()

    def _fetch(sec_id, sec_name, symbol):
        try:
            import logging as _logging
            _yf_logger = _logging.getLogger("yfinance")
            _prev_level = _yf_logger.level
            _yf_logger.setLevel(_logging.CRITICAL)
            try:
                ticker = yf.Ticker(symbol, session=custom_session)
                splits = ticker.splits      # pandas Series, index = effective date, value = ratio
            finally:
                _yf_logger.setLevel(_prev_level)
            if splits is None or splits.empty:
                return sec_id, sec_name, symbol, [], None
            rows = []
            for ts, ratio in splits.items():
                eff_date = ts.date() if hasattr(ts, 'date') else None
                ratio = float(ratio)
                if eff_date is None or ratio <= 0 or ratio == 1:
                    continue
                if ratio >= 1:
                    action_type, desc = 'Split', f"{ratio:g}-for-1 stock split (Yahoo Finance)"
                else:
                    action_type, desc = 'Reverse Split', f"1-for-{1/ratio:g} reverse split (Yahoo Finance)"
                rows.append((sec_id, action_type, eff_date, ratio, 1.0, desc))
            return sec_id, sec_name, symbol, rows, None
        except Exception as exc:
            return sec_id, sec_name, symbol, [], str(exc)

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL
              AND  Yahoo_Ticker != ''
              AND  Securities_Name NOT LIKE 'Hellenic T-Bill%'
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {int(target_sec_id)}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"

        cur.execute(base_query)
        securities = cur.fetchall()

        if not securities:
            logging.warning("No securities with Yahoo Ticker found.")
            return

        total = len(securities)
        print(f"Downloading stock split history for {total} securities…")

        results = []
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futures = {pool.submit(_fetch, sid, sname, sym): sname for sid, sname, sym in securities}
            for f in as_completed(futures):
                results.append(f.result())

        all_rows = []   # (sec_id, action_type, eff_date, ratio_new, ratio_old, description)
        for sec_id, sec_name, symbol, rows, err in results:
            if err:
                print(f"  ⚠️ {sec_name} ({symbol}): {err}")
                logging.warning(f"Stock split history error {sec_name}: {err}")
                continue
            if rows:
                print(f"  ✔ {sec_name}: {len(rows)} split(s)")
                all_rows.extend(rows)

        if not all_rows:
            print("Stock split history complete — no splits found.")
            return

        sec_ids = list({r[0] for r in all_rows})
        cur.execute(
            "SELECT securities_id, effective_date, action_type FROM corporate_actions "
            "WHERE securities_id = ANY(%s) AND action_type IN ('Split','Reverse Split')",
            (sec_ids,),
        )
        existing = {(r[0], r[1], r[2]) for r in cur.fetchall()}
        new_rows = [r for r in all_rows if (r[0], r[2], r[1]) not in existing]

        new_ca_ids = []
        if new_rows:
            for row in new_rows:
                cur.execute("""
                    INSERT INTO corporate_actions
                        (securities_id, action_type, effective_date, ratio_new, ratio_old, description)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    RETURNING corporate_actions_id
                """, row)
                new_ca_ids.append(cur.fetchone()[0])
            conn.commit()

            from database.queries import record_new_split_notifications
            record_new_split_notifications(new_ca_ids)

        skipped = len(all_rows) - len(new_rows)
        print(f"Stock split history complete — {len(new_rows)} new record(s) inserted"
              f"{f', {skipped} already on record' if skipped else ''}.")
        logging.info(f"Stock splits: {len(new_rows)} rows inserted.")

    except Exception as e:
        logging.error(f"❌ Error: {e}")
    finally:
        cur.close()
        conn.close()


_FUND_COMPOSITION_COLUMNS = [
    "Asset_Cash_Pct", "Asset_Stock_Pct", "Asset_Bond_Pct", "Asset_Preferred_Pct",
    "Asset_Convertible_Pct", "Asset_Other_Pct", "Sector_Weightings", "Category_Name",
    "Fund_Family", "Legal_Type", "Expense_Ratio_Pct", "Category_Avg_Expense_Ratio_Pct",
    "Total_Net_Assets", "Holdings_Turnover_Pct", "Bond_Ratings",
    # Bond_Duration / Bond_Maturity are no longer taken from Yahoo (often wrong for UCITS ETFs): data/morningstar.py fills them.
    "Equity_PE", "Equity_PB", "Equity_PS", "Equity_PCF",
    "Equity_Median_Market_Cap", "Equity_3yr_Earnings_Growth_Pct",
]


def download_fund_composition(target_sec_id=None):
    """Download ETF/Mutual Fund look-through composition from Yahoo Finance.

    Populates Fund_Composition (one row per fund: asset mix, sector weights,
    Morningstar-style category, expense ratio, bond quality/duration, equity
    valuation stats) and Fund_Top_Holdings (up to 10 constituent tickers per
    fund) via yfinance's Ticker.get_funds_data(). Powers the Portfolio X-Ray
    report — this is the fund side of that blend; direct stock/bond holdings
    need no cached data since their own Securities row already has what's needed.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()

    def _df_val(df, row_label, own_col=True):
        """Best-effort lookup into a get_funds_data() stats DataFrame.

        These DataFrames are indexed by attribute name with two columns: the
        fund's own ticker symbol (varies per call, so accessed positionally)
        and 'Category Average'. Any missing row/column/NA yields None rather
        than raising, since coverage is inherently spotty for many funds.
        """
        try:
            if df is None or row_label not in df.index:
                return None
            col = df.columns[0] if own_col else "Category Average"
            if col not in df.columns:
                return None
            val = df.loc[row_label, col]
            if val is None or pd.isna(val):
                return None
            return float(val)
        except Exception:
            return None

    def _fetch(sec_id, sec_name, symbol):
        try:
            import logging as _logging
            _yf_logger = _logging.getLogger("yfinance")
            _prev_level = _yf_logger.level
            _yf_logger.setLevel(_logging.CRITICAL)
            try:
                fd = yf.Ticker(symbol, session=custom_session).get_funds_data()
            finally:
                _yf_logger.setLevel(_prev_level)
            if fd is None:
                return sec_id, sec_name, symbol, None, [], "get_funds_data() returned no data"

            def _safe(fn):
                try:
                    return fn()
                except Exception:
                    return None

            asset_classes = _safe(lambda: fd.asset_classes) or {}
            sector_w      = _safe(lambda: fd.sector_weightings) or {}
            overview      = _safe(lambda: fd.fund_overview) or {}
            ops_df        = _safe(lambda: fd.fund_operations)
            bond_ratings  = _safe(lambda: fd.bond_ratings) or {}
            bond_h_df     = _safe(lambda: fd.bond_holdings)
            eq_h_df       = _safe(lambda: fd.equity_holdings)
            top_df        = _safe(lambda: fd.top_holdings)

            composition = {
                "Asset_Cash_Pct":        asset_classes.get("cashPosition"),
                "Asset_Stock_Pct":       asset_classes.get("stockPosition"),
                "Asset_Bond_Pct":        asset_classes.get("bondPosition"),
                "Asset_Preferred_Pct":   asset_classes.get("preferredPosition"),
                "Asset_Convertible_Pct": asset_classes.get("convertiblePosition"),
                "Asset_Other_Pct":       asset_classes.get("otherPosition"),
                "Sector_Weightings":     Json(sector_w) if sector_w else None,
                "Category_Name":         overview.get("categoryName"),
                "Fund_Family":           overview.get("family"),
                "Legal_Type":            overview.get("legalType"),
                "Expense_Ratio_Pct":         _df_val(ops_df, "Annual Report Expense Ratio", own_col=True),
                "Category_Avg_Expense_Ratio_Pct": _df_val(ops_df, "Annual Report Expense Ratio", own_col=False),
                "Total_Net_Assets":          _df_val(ops_df, "Total Net Assets", own_col=True),
                "Holdings_Turnover_Pct":     _df_val(ops_df, "Annual Holdings Turnover", own_col=True),
                "Bond_Ratings":          Json(bond_ratings) if bond_ratings else None,
                "Equity_PE":             _df_val(eq_h_df, "Price/Earnings", own_col=True),
                "Equity_PB":             _df_val(eq_h_df, "Price/Book", own_col=True),
                "Equity_PS":             _df_val(eq_h_df, "Price/Sales", own_col=True),
                "Equity_PCF":            _df_val(eq_h_df, "Price/Cashflow", own_col=True),
                "Equity_Median_Market_Cap":       _df_val(eq_h_df, "Median Market Cap", own_col=True),
                "Equity_3yr_Earnings_Growth_Pct": _df_val(eq_h_df, "3 Year Earnings Growth", own_col=True),
            }
            top_rows = []
            if top_df is not None and not top_df.empty:
                for rank, (tkr, row) in enumerate(top_df.iterrows(), start=1):
                    weight = row.get("Holding Percent")
                    if weight is None or pd.isna(weight):
                        continue
                    top_rows.append((sec_id, rank, str(tkr), row.get("Name"), float(weight)))
            return sec_id, sec_name, symbol, composition, top_rows, None
        except Exception as exc:
            return sec_id, sec_name, symbol, None, [], str(exc)

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL AND Yahoo_Ticker != ''
              AND  Securities_Type IN ('ETF', 'Mutual Fund')
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {int(target_sec_id)}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"
        cur.execute(base_query)
        funds = cur.fetchall()

        if not funds:
            logging.warning("No ETF/Mutual Fund securities with Yahoo Ticker found.")
            return

        total = len(funds)
        print(f"Downloading fund composition for {total} fund(s)…")

        results = []
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futures = {pool.submit(_fetch, sec_id, sec_name, symbol): sec_name
                       for sec_id, sec_name, symbol in funds}
            for f in as_completed(futures):
                results.append(f.result())

        comp_rows, holdings_by_sec, error_rows = [], {}, []

        for sec_id, sec_name, symbol, comp, top_rows, err in results:
            if err or comp is None:
                print(f"  ⚠️ {sec_name} ({symbol}): {err}")
                error_rows.append((sec_id, err))
                continue
            # get_funds_data() can return a real (non-None, no-exception) object
            # for a ticker Yahoo simply has no fund data for — e.g. a niche
            # domestic ETF — with every field empty rather than raising. Treated
            # as a normal success, this used to blindly upsert Fund_Composition
            # with all-NULL values and unconditionally DELETE Fund_Top_Holdings
            # (nothing to re-insert, since top_rows is also empty) — silently
            # wiping any previously-fetched *or manually-curated* composition
            # data instead of leaving it alone. Treat "nothing came back" the
            # same as a fetch failure: skip the write, keep whatever's there.
            if all(comp[c] is None for c in _FUND_COMPOSITION_COLUMNS) and not top_rows:
                print(f"  ⚠️ {sec_name} ({symbol}): Yahoo returned no fund data — leaving existing composition untouched")
                error_rows.append((sec_id, "Yahoo returned no fund data"))
                continue
            print(f"  ✔ {sec_name}: composition cached ({len(top_rows)} top holdings)")
            comp_rows.append((sec_id, *[comp[c] for c in _FUND_COMPOSITION_COLUMNS]))
            holdings_by_sec[sec_id] = top_rows

        if comp_rows:
            # An Asset Mix typed in on the fund's page (Manual_Overrides 'Asset_Mix') is kept; Yahoo's mix replaces it only after a reset.
            _mix_cols = {"Asset_Cash_Pct", "Asset_Stock_Pct", "Asset_Bond_Pct", "Asset_Preferred_Pct", "Asset_Convertible_Pct", "Asset_Other_Pct"}
            # Nothing from Yahoo (a hiccup, or a fund it has no mix for) does not wipe what Morningstar filled in (data/morningstar.py).
            set_clause = ", ".join(
                f"{c} = CASE WHEN Fund_Composition.Manual_Overrides ? 'Asset_Mix' THEN Fund_Composition.{c} ELSE COALESCE(EXCLUDED.{c}, Fund_Composition.{c}) END"
                if c in _mix_cols else (f"{c} = COALESCE(EXCLUDED.{c}, Fund_Composition.{c})" if c == "Sector_Weightings" else f"{c} = EXCLUDED.{c}")
                for c in _FUND_COMPOSITION_COLUMNS)
            execute_batch(cur, f"""
                INSERT INTO Fund_Composition (Securities_Id, {", ".join(_FUND_COMPOSITION_COLUMNS)}, Last_Updated, Fetch_Error)
                VALUES (%s, {", ".join(["%s"] * len(_FUND_COMPOSITION_COLUMNS))}, NOW(), NULL)
                ON CONFLICT (Securities_Id) DO UPDATE SET
                    {set_clause}, Last_Updated = NOW(), Fetch_Error = NULL
            """, comp_rows, page_size=500)

        for sec_id, rows in holdings_by_sec.items():
            # Scoped to Source='yahoo' so a manually added/edited row (always at Rank
            # >= 100 — see api/routers/securities.py's add/edit endpoints) survives this
            # refresh instead of being wiped by it.
            cur.execute("DELETE FROM Fund_Top_Holdings WHERE Securities_Id = %s AND Source = 'yahoo'", (sec_id,))
            if rows:
                execute_batch(cur, """
                    INSERT INTO Fund_Top_Holdings (Securities_Id, Rank, Symbol, Holding_Name, Weight_Pct, Source)
                    VALUES (%s, %s, %s, %s, %s, 'yahoo')
                """, rows, page_size=500)

        if error_rows:
            execute_batch(cur, """
                INSERT INTO Fund_Composition (Securities_Id, Last_Updated, Fetch_Error)
                VALUES (%s, NOW(), %s)
                ON CONFLICT (Securities_Id) DO UPDATE SET Fetch_Error = EXCLUDED.Fetch_Error, Last_Updated = NOW()
            """, error_rows, page_size=500)

        conn.commit()
        from data.morningstar import clean_non_equity_sectors      # Yahoo's equity sector weights on a bond / cash / commodity fund are noise
        clean_non_equity_sectors(cur)
        conn.commit()
        print(f"Fund composition complete — {len(comp_rows)} fund(s) cached, {len(error_rows)} error(s).")
        logging.info(f"Fund composition: {len(comp_rows)} funds cached, {len(error_rows)} errors.")

    except Exception as e:
        logging.error(f"❌ Error: {e}")
    finally:
        cur.close()
        conn.close()


_FUNDAMENTALS_COLUMNS = [
    "Total_Assets", "Total_Liabilities", "Current_Assets", "Current_Liabilities",
    "Long_Term_Debt", "Retained_Earnings", "Shares_Outstanding", "Total_Revenue",
    "Gross_Profit", "Ebit", "Net_Income", "Operating_Cash_Flow",
]


def download_securities_fundamentals(target_sec_id=None):
    """Download per-fiscal-year balance-sheet/income-statement/cash-flow line items
    from Yahoo Finance for stocks, feeding the Piotroski F-Score and Altman Z-Score
    computed live in database/queries.py::get_fundamental_scores.

    Scoped to Securities_Type = 'Stock' — ETFs, funds, bonds, and crypto have no
    financial statements, and yfinance's free-tier coverage for statements is
    already spottier than its price/quote data (empty for many smaller or non-US
    tickers), so a per-security fetch failure or empty result is recorded in
    Securities_Fundamentals_Status rather than treated as fatal, matching
    Fund_Composition's Fetch_Error convention.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()

    def _row(df, *labels):
        """First matching row (by label, in preference order) from a yfinance
        statement DataFrame, as a Series indexed by fiscal-year-end date — or None
        if the DataFrame is empty or has none of the labels (line-item naming and
        coverage both vary by company)."""
        if df is None or df.empty:
            return None
        for label in labels:
            if label in df.index:
                return df.loc[label]
        return None

    def _val(row, dt):
        if row is None or dt not in row.index:
            return None
        try:
            v = float(row.get(dt))
        except (TypeError, ValueError):
            return None
        return v if math.isfinite(v) else None

    def _fetch(sec_id, sec_name, symbol):
        try:
            import logging as _logging
            _yf_logger = _logging.getLogger("yfinance")
            _prev_level = _yf_logger.level
            _yf_logger.setLevel(_logging.CRITICAL)
            try:
                ticker = yf.Ticker(symbol, session=custom_session)
                bs  = ticker.balance_sheet
                inc = ticker.income_stmt
                cf  = ticker.cashflow
            finally:
                _yf_logger.setLevel(_prev_level)

            rows = {
                "Total_Assets":        _row(bs, "Total Assets"),
                "Total_Liabilities":   _row(bs, "Total Liabilities Net Minority Interest"),
                "Current_Assets":      _row(bs, "Current Assets"),
                "Current_Liabilities": _row(bs, "Current Liabilities"),
                # Some companies only report the combined line with capital leases.
                "Long_Term_Debt":      _row(bs, "Long Term Debt", "Long Term Debt And Capital Lease Obligation"),
                "Retained_Earnings":   _row(bs, "Retained Earnings"),
                # Share Issued as fallback — Ordinary Shares Number is occasionally
                # absent for foreign-listed or recently-IPO'd tickers.
                "Shares_Outstanding":  _row(bs, "Ordinary Shares Number", "Share Issued"),
                "Total_Revenue":       _row(inc, "Total Revenue"),
                "Gross_Profit":        _row(inc, "Gross Profit"),
                "Ebit":                _row(inc, "EBIT"),
                "Net_Income":          _row(inc, "Net Income"),
                "Operating_Cash_Flow": _row(cf, "Operating Cash Flow"),
            }
            if all(r is None for r in rows.values()):
                return sec_id, sec_name, symbol, [], "No financial statements available from Yahoo"

            fiscal_years = set()
            for r in rows.values():
                if r is not None:
                    fiscal_years.update(r.index)

            year_rows = []
            for dt in fiscal_years:
                values = tuple(_val(rows[c], dt) for c in _FUNDAMENTALS_COLUMNS)
                if any(v is not None for v in values):
                    year_rows.append((sec_id, pd.Timestamp(dt).date(), *values))

            if not year_rows:
                return sec_id, sec_name, symbol, [], "Statements returned but no usable line items"
            return sec_id, sec_name, symbol, year_rows, None
        except Exception as exc:
            return sec_id, sec_name, symbol, [], str(exc)

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL AND Yahoo_Ticker != ''
              AND  Securities_Type = 'Stock'
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {int(target_sec_id)}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"
        cur.execute(base_query)
        stocks = cur.fetchall()

        if not stocks:
            logging.warning("No Stock securities with a Yahoo Ticker found.")
            return

        total = len(stocks)
        print(f"Downloading fundamentals for {total} stock(s)…")

        results = []
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futures = {pool.submit(_fetch, sec_id, sec_name, symbol): sec_name
                       for sec_id, sec_name, symbol in stocks}
            for f in as_completed(futures):
                results.append(f.result())

        fundamentals_rows, ok_ids, error_rows = [], [], []
        for sec_id, sec_name, symbol, year_rows, err in results:
            if err:
                print(f"  ⚠️ {sec_name} ({symbol}): {err}")
                error_rows.append((sec_id, err))
                continue
            print(f"  ✔ {sec_name}: {len(year_rows)} fiscal year(s) cached")
            fundamentals_rows.extend(year_rows)
            ok_ids.append(sec_id)

        if fundamentals_rows:
            set_clause = ", ".join(f"{c} = EXCLUDED.{c}" for c in _FUNDAMENTALS_COLUMNS)
            execute_batch(cur, f"""
                INSERT INTO Securities_Fundamentals
                    (Securities_Id, Fiscal_Year_End, {", ".join(_FUNDAMENTALS_COLUMNS)})
                VALUES (%s, %s, {", ".join(["%s"] * len(_FUNDAMENTALS_COLUMNS))})
                ON CONFLICT (Securities_Id, Fiscal_Year_End) DO UPDATE SET {set_clause}
            """, fundamentals_rows, page_size=500)

        if ok_ids:
            execute_batch(cur, """
                INSERT INTO Securities_Fundamentals_Status (Securities_Id, Last_Updated, Fetch_Error)
                VALUES (%s, NOW(), NULL)
                ON CONFLICT (Securities_Id) DO UPDATE SET Last_Updated = NOW(), Fetch_Error = NULL
            """, [(sec_id,) for sec_id in ok_ids], page_size=500)

        if error_rows:
            execute_batch(cur, """
                INSERT INTO Securities_Fundamentals_Status (Securities_Id, Last_Updated, Fetch_Error)
                VALUES (%s, NOW(), %s)
                ON CONFLICT (Securities_Id) DO UPDATE SET Fetch_Error = EXCLUDED.Fetch_Error, Last_Updated = NOW()
            """, error_rows, page_size=500)

        conn.commit()
        print(f"Fundamentals download complete — {len(ok_ids)} stock(s) cached, {len(error_rows)} error(s).")
        logging.info(f"Fundamentals download: {len(ok_ids)} stocks cached, {len(error_rows)} errors.")

    except Exception as e:
        logging.error(f"❌ Error: {e}")
    finally:
        cur.close()
        conn.close()


# ── Price feeds that keep failing ─────────────────────────────────────────────
# A security whose price fetch from one source fails N times in a row (Tools → System → App Settings → Price Feeds,
# `priceFeedPauseAfter`, 3 by default; 0 = never pause) is retried only every FEED_RETRY_HOURS (instead of every
# intraday run), and Market Data → Price Feeds lists it. A fetch of that one security (Download, Retry now, or a split
# re-download) always runs; any successful fetch clears the record.
FEED_PAUSE_AFTER = 3
FEED_RETRY_HOURS = 6


def price_feed_pause_after() -> int:
    """Failed downloads in a row before a feed is paused (App Settings); 0 = never pause."""
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT Pref_Value FROM User_Preferences WHERE Pref_Key = 'app-settings'")
            row = cur.fetchone()
        v = ((row[0] or {}) if row else {}).get("priceFeedPauseAfter")
        return max(0, int(v)) if v is not None and str(v).strip() != '' else FEED_PAUSE_AFTER
    except Exception:
        return FEED_PAUSE_AFTER
    finally:
        conn.close()


# Price_Feed_Status rows whose feed no longer applies: the security is inactive, or that source's symbol was removed.
# No download from that source will ever run again for them, so nothing else would clear them.
PRICE_FEED_STALE_SQL = """
    DELETE FROM Price_Feed_Status p USING Securities s
    WHERE s.Securities_Id = p.Securities_Id
      AND (s.Is_Active IS NOT TRUE
           OR (p.Source = 'yahoo' AND COALESCE(s.Yahoo_Ticker, '') = '')
           OR (p.Source = 'tradingview' AND (COALESCE(s.TV_Symbol, '') = '' OR COALESCE(s.TV_Exchange, '') = '')))
"""


def _price_feed_paused(source: str) -> set:
    """Securities ids whose `source` feed is paused right now (failing, and retried less often)."""
    after = price_feed_pause_after()
    if after <= 0:
        return set()
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout = '10s'")   # never wait behind a migration: skip the pause instead
            cur.execute(PRICE_FEED_STALE_SQL)
            conn.commit()
            cur.execute("SET LOCAL lock_timeout = '10s'")
            cur.execute("""SELECT Securities_Id FROM Price_Feed_Status
                           WHERE Source = %s AND Fail_Count >= %s
                             AND Last_Failed_At > NOW() - make_interval(hours => %s)""",
                        (source, after, FEED_RETRY_HOURS))
            return {int(r[0]) for r in cur.fetchall()}
    except Exception as e:
        logging.warning(f"Price feed status not read ({source}): {e}")
        return set()
    finally:
        conn.close()


def _price_feed_record(source: str, ok_ids, failed: dict) -> None:
    """Record one run: ok_ids clear their record; failed ({sec_id: error}) add one failure each.

    A run of several securities in which most fail (the source is down, or nothing traded) counts no failures: it says
    nothing about a single symbol. A run of one security (Retry now) counts."""
    ok_ids = {int(i) for i in ok_ids}
    if failed and len(failed) + len(ok_ids) >= 5 and len(failed) > len(ok_ids):
        logging.warning(f"{source}: {len(failed)} of {len(failed) + len(ok_ids)} price fetches failed — "
                        f"not counted against the symbols.")
        failed = {}
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SET LOCAL lock_timeout = '10s'")   # never wait behind a migration: drop this run's record instead
            if ok_ids:
                cur.execute("DELETE FROM Price_Feed_Status WHERE Source = %s AND Securities_Id = ANY(%s)",
                            (source, list(ok_ids)))
            for sid, err in failed.items():
                cur.execute("""INSERT INTO Price_Feed_Status (Securities_Id, Source, Fail_Count, Last_Error)
                               VALUES (%s, %s, 1, %s)
                               ON CONFLICT (Securities_Id, Source) DO UPDATE SET
                                   Fail_Count = Price_Feed_Status.Fail_Count + 1,
                                   Last_Failed_At = NOW(), Last_Error = EXCLUDED.Last_Error""",
                            (int(sid), source, (err or '')[:500]))
        conn.commit()
    except Exception as e:
        conn.rollback()
        logging.warning(f"Price feed status not recorded ({source}): {e}")
    finally:
        conn.close()


def _skip_paused(securities: list, source: str, label: str) -> list:
    """Drop the securities whose `source` feed is paused (scheduled runs only)."""
    paused = _price_feed_paused(source)
    kept = [r for r in securities if int(r[0]) not in paused]
    if len(kept) < len(securities):
        logging.info(f"{label}: {len(securities) - len(kept)} securities with a failing feed skipped until their next "
                     f"retry (Market Data → Price Feeds).")
    return kept


def _row_scales(closes: list, scale: float) -> list:
    """The divisor for each close of one series, oldest first. For a security quoted in pence (scale 100) Yahoo sends
    some days, or a whole stretch, in pounds: the series then drops or rises about `scale` times from one day to the
    next. The higher level is the minor unit and is divided, the lower one already is the major unit."""
    if scale <= 1.0 or not closes:
        return [scale] * len(closes)
    level, levels, last = 0, [], None
    for c in closes:
        if last and c > 0:
            step = c / last
            level += 1 if 0.7 <= step / scale <= 1.4 else -1 if 0.7 <= step * scale <= 1.4 else 0
        levels.append(level)
        last = c if c > 0 else last
    top = max(levels)
    return [scale if v == top else 1.0 for v in levels]


def download_historical_prices_from_yahoo(tsperiod=None, target_sec_id=None, replace=False):
    """Download historical security prices from Yahoo Finance.

    replace=True (with target_sec_id): the downloaded history replaces every stored price of that security, in the
    same transaction. Used after a split (see _detect_price_splits).

    Requests are made in parallel (up to MAX_WORKERS concurrent threads) to
    minimise wall-clock time.  All rows are collected in memory first, then
    written to the DB in a single execute_batch + commit so the connection is
    never held open across slow network calls.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5   # conservative — avoids Yahoo rate-limiting

    conn = get_connection()
    cur  = conn.cursor()
    custom_session = get_custom_session()

    # Yahoo's periods are "1mo", "3mo" …; "1m" is a minute interval and returns nothing at all.
    tsperiod = {"1m": "1mo", "3m": "3mo", "6m": "6mo"}.get(tsperiod or "1mo", tsperiod or "1mo")

    def _fetch(sec_id, sec_name, symbol, price_scale):
        """Fetch OHLCV history for one ticker; returns (sec_id, sec_name, symbol, rows, error).

        price_scale normalizes securities Yahoo quotes in a minor currency unit
        (e.g. LSE ordinary shares in GBp/GBX pence, 100 to the pound) back to
        the major unit — see Securities.Price_Scale, set by
        download_securities_info_from_yahoo. Volume is a share count, not a
        price, so it's left unscaled.
        """
        try:
            tk = yf.Ticker(symbol, session=custom_session)
            # auto_adjust=False: the close as it was traded (adjusted for splits only), like TradingView's. The default
            # also takes every later dividend off the old prices, so the two sources disagree more the further back.
            hist = tk.history(period=tsperiod, auto_adjust=False)
            # "1d" is empty for a market that has not traded yet today (Korea at night, a fund before its NAV is out):
            # that is not a failure, so look back a few days before calling it one.
            if (hist is None or hist.empty) and tsperiod == "1d":
                hist = tk.history(period="5d", auto_adjust=False)
            if hist is None or hist.empty:
                return sec_id, sec_name, symbol, [], None
            rows = []
            hist = hist[hist['Close'].notna()] if 'Close' in hist else hist.iloc[0:0]
            scales = _row_scales(hist['Close'].tolist(), float(price_scale) if price_scale else 1.0) if len(hist) else []
            for (date, row), scale in zip(hist.iterrows(), scales):
                rows.append((
                    int(sec_id),
                    date.strftime('%Y-%m-%d'),
                    float(row['Close']) / scale,
                    (float(row['High']) / scale) if 'High' in row and not pd.isna(row['High']) else None,
                    (float(row['Low'])  / scale) if 'Low'  in row and not pd.isna(row['Low'])  else None,
                    float(row['Volume']) if 'Volume' in row and not pd.isna(row['Volume']) else 0,
                ))
            return sec_id, sec_name, symbol, rows, None
        except Exception as exc:
            return sec_id, sec_name, symbol, [], str(exc)

    try:
        base_query = """
            SELECT Securities_Id, Securities_Name, Yahoo_Ticker, COALESCE(Price_Scale, 1)
            FROM   Securities
            WHERE  Yahoo_Ticker IS NOT NULL
              AND  Yahoo_Ticker != ''
              AND  Securities_Name NOT LIKE 'Hellenic T-Bill%'
        """
        if target_sec_id:
            base_query += f" AND Securities_Id = {target_sec_id}"
        else:
            base_query += WANTED_ONLY
        base_query += " ORDER BY Securities_Name ASC"

        cur.execute(base_query)
        securities = cur.fetchall()
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads

        if not securities:
            logging.warning("No matching securities found with a valid Yahoo Ticker.")
            return
        if not target_sec_id:
            securities = _skip_paused(securities, 'yahoo', 'Yahoo prices')

        total = len(securities)
        logging.info(f"Fetching Yahoo prices for {total} securities (up to {MAX_WORKERS} in parallel)…")
        print(f"Fetching Yahoo prices for {total} securities (up to {MAX_WORKERS} in parallel)…")

        # ── Parallel fetch ────────────────────────────────────────────────────
        all_rows = []
        feed_ok, feed_failed = set(), {}
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futures = {pool.submit(_fetch, sid, sname, sym, scale): sname
                       for sid, sname, sym, scale in securities}
            for f in as_completed(futures):
                sec_id, sec_name, symbol, rows, err = f.result()
                if err:
                    feed_failed[sec_id] = str(err)
                    logging.warning(f"Price fetch error for {sec_name} ({symbol}): {err}")
                    print(f"  ⚠️ Error fetching {sec_name} ({symbol}): {err}")
                elif not rows:
                    feed_failed[sec_id] = f"Yahoo returned no prices for {symbol}"
                    logging.warning(f"No data for {sec_name} ({symbol})")
                    print(f"  ⚠️ No data for {sec_name} ({symbol})")
                else:
                    feed_ok.add(sec_id)
                    all_rows.extend(rows)
                    logging.info(f"  ✔ {sec_name}: {len(rows)} rows")
                    print(f"  ✔ {sec_name}: {len(rows)} rows")

        _price_feed_record('yahoo', feed_ok, feed_failed)

        # ── Splits: replace the security's history instead of patching its last days ──
        split_sids: dict = {}
        if replace and target_sec_id and all_rows:
            cur.execute("DELETE FROM Historical_Prices WHERE Securities_Id = %s", (int(target_sec_id),))
        elif all_rows:
            split_sids = _detect_price_splits(cur, all_rows, datetime.today().strftime("%Y-%m-%d"))
            if split_sids:
                _record_price_splits(cur, conn, split_sids, {sid: sname for sid, sname, _, _ in securities}, "Yahoo Finance", record=False)
                all_rows = [r for r in all_rows if int(r[0]) not in split_sids]

        # ── Single batch upsert ───────────────────────────────────────────────
        if all_rows:
            execute_batch(cur, """
                INSERT INTO Historical_Prices (Securities_Id, Date, Close, High, Low, Volume, Source, Downloaded_At)
                VALUES (%s, %s, %s, %s, %s, %s, 'Yahoo Finance', NOW())
                ON CONFLICT (Securities_Id, Date)
                DO UPDATE SET
                    Close         = EXCLUDED.Close,
                    High          = EXCLUDED.High,
                    Low           = EXCLUDED.Low,
                    Volume        = EXCLUDED.Volume,
                    Source        = EXCLUDED.Source,
                    Downloaded_At = EXCLUDED.Downloaded_At
                -- a broker's close stored from Market Data → Price Feeds stays
                -- and so does TradingView's close of a past day, while the security has a TradingView symbol
                WHERE Historical_Prices.Source IS NULL
                   OR (Historical_Prices.Source NOT LIKE 'Broker:%%'
                       AND NOT (Historical_Prices.Source = 'TradingView' AND Historical_Prices.Date < CURRENT_DATE
                                AND EXISTS (SELECT 1 FROM Securities s WHERE s.Securities_Id = Historical_Prices.Securities_Id
                                            AND COALESCE(s.TV_Symbol, '') <> '' AND COALESCE(s.TV_Exchange, '') <> '')))
            """, all_rows, page_size=500)
            conn.commit()

        logging.info(
            f"Yahoo price download complete — {len(all_rows)} rows upserted "
            f"for {total} securities."
        )
        print(
            f"Yahoo price download complete — {len(all_rows)} rows upserted "
            f"for {total} securities."
        )
        for _sid in split_sids:
            download_historical_prices_from_yahoo("max", target_sec_id=_sid, replace=True)

    except Exception as e:
        conn.rollback()
        logging.error(f"❌ Error: {e}")
        logging.error(f"Error: {e}")
    finally:
        cur.close()
        conn.close()

    _refresh_materialized_views_async()


# ======================================================
# MATERIALIZED VIEW REFRESH
# ======================================================

def refresh_materialized_views():
    """Refresh mv_latest_prices and mv_latest_fx after price/FX downloads."""
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT refresh_mv_prices_fx();")
        conn.commit()
        logging.info("Materialized views refreshed.")
    except Exception as e:
        logging.warning(f"MV refresh skipped (views may not exist yet): {e}")
    finally:
        conn.close()


def _refresh_materialized_views_async():
    """Fire-and-forget wrapper — runs refresh_materialized_views() in a
    background daemon thread so the calling download function can return
    immediately without blocking the Streamlit UI."""
    import threading
    threading.Thread(target=refresh_materialized_views, daemon=True).start()


# ======================================================
# DATE RANGE HELPER
# ======================================================

def get_smart_date_range(time_input="1mo"):
    """
    Converts Yahoo Finance / EODHD style period strings to a date range.
        15d  = 15 days
        1w   = 1 week
        1mo  = 1 month   (also accepts legacy '1m')
        3mo  = 3 months  (also accepts legacy '3m')
        1y   = 1 year
    Returns:
        from_date, to_date (YYYY-MM-DD)
    """
 
    to_date_obj = datetime.today()
 
    if not time_input:
        time_input = "1mo"
 
    s = str(time_input).lower().strip()
 
    # Normalise legacy short-month format: '1m' → '1mo', '3m' → '3mo'
    # (but don't touch 'min' or other non-month uses of 'm')
    s = re.sub(r'^(\d+)m$', r'mo', s)
 
    # Accept: 15d, 1w, 1mo, 3mo, 1y
    match = re.match(r"^(\d+)(d|w|mo|y)$", s)
 
    if not match:
        logging.warning(f"Invalid period format {time_input!r}, defaulting to 1mo")
        match = re.match(r"^(\d+)(d|w|mo|y)$", "1mo")
 
    value = int(match.group(1))
    unit = match.group(2)
 
    multiplier = {
        "d":  1,
        "w":  7,
        "mo": 30,
        "y":  365
    }
 
    days = value * multiplier[unit]
 
    from_date_obj = to_date_obj - timedelta(days=days)
 
    return (
        from_date_obj.strftime("%Y-%m-%d"),
        to_date_obj.strftime("%Y-%m-%d")
    )
 

# ======================================================
# TRADINGVIEW DOWNLOAD
# ======================================================

# ── Splits seen in downloaded prices ──────────────────────────────────────────
# TradingView and Yahoo send history adjusted for splits, but a download only rewrites its own last few days, so after
# a split the stored prices before them stay unadjusted: a cliff in the chart, and the >5× guard keeps the adjusted
# prices out. A split shows as stored ÷ downloaded being one constant split ratio (2, 8, 1/10, 3/2 …) on every
# overlapping day before the split and 1 after it. Such a security has its whole history downloaded again (replacing
# the stored prices only once the new ones have arrived), and the split is recorded as a corporate action, with the
# usual dashboard notice, unless one is already on record within a week: applying it to holdings stays a user step.
_SPLIT_RATIOS = sorted({n / m for n in range(1, 51) for m in range(1, 51)
                        if n != m and (n == 1 or m == 1 or max(n, m) <= 10) and max(n, m) / min(n, m) >= 1.2})


def _detect_price_splits(cur, rows: list, today_str: str) -> dict:
    """{sid: (ratio, effective_date)} for each security whose downloaded rows show a split against the stored prices.
    `rows` are (sid, date, close, …); ratio = stored ÷ downloaded (8.0 for an 8-for-1 split, 0.1 for 1-for-10)."""
    by_sid: dict[int, dict[str, float]] = {}
    for r in rows:
        if r[2] is not None and float(r[2]) > 0:
            by_sid.setdefault(int(r[0]), {})[str(r[1])] = float(r[2])
    if not by_sid:
        return {}
    dates = sorted({d for v in by_sid.values() for d in v})
    cur.execute(
        "SELECT Securities_Id, Date::text, Close FROM Historical_Prices "
        "WHERE Securities_Id = ANY(%s) AND Date >= %s AND Date <= %s AND Close > 0",
        (list(by_sid), dates[0], dates[-1]),
    )
    stored: dict[int, dict[str, float]] = {}
    for sid, d, c in cur.fetchall():
        stored.setdefault(int(sid), {})[str(d)] = float(c)
    found = {}
    for sid, inc in by_sid.items():
        st = stored.get(sid, {})
        pairs = [(d, st[d] / inc[d]) for d in sorted(inc) if d in st and d < today_str]
        k = len(pairs)
        while k > 0 and abs(pairs[k - 1][1] - 1) <= 0.02:   # days already stored after the split
            k -= 1
        pre = pairs[:k]
        if len(pre) < 2:
            continue
        ratios = sorted(r for _, r in pre)
        med = ratios[len(ratios) // 2]
        if any(abs(r / med - 1) > 0.02 for r in ratios):
            continue
        snap = min(_SPLIT_RATIOS, key=lambda x: abs(med / x - 1))
        if abs(med / snap - 1) > 0.02:
            continue
        eff = pairs[k][0] if k < len(pairs) else next((d for d in sorted(inc) if d > pre[-1][0]), today_str)
        found[sid] = (snap, eff)
    return found


def _record_price_splits(cur, conn, found: dict, names: dict, source: str, record: bool = True) -> None:
    """Log each detected split and record it as a corporate action (with its dashboard notice) unless one is on record.
    For Yahoo (record=False) the history is only downloaded again: the split records come from Yahoo's own split data."""
    from datetime import date as _date, timedelta as _td
    new_ids = []
    for sid, (ratio, eff) in found.items():
        name = names.get(sid, f"id={sid}")
        label = f"{ratio:g}-for-1 split" if ratio >= 1 else f"1-for-{1 / ratio:g} reverse split"
        logging.warning("%s SPLIT DETECTED — %s: %s around %s; downloading the whole history again", source, name, label, eff)
        print(f"  ✂️ {name}: {label} around {eff} — downloading the whole history again")
        if not record:
            continue
        d = _date.fromisoformat(eff)
        cur.execute(
            "SELECT 1 FROM corporate_actions WHERE securities_id=%s AND action_type IN ('Split','Reverse Split') "
            "AND effective_date BETWEEN %s AND %s",
            (sid, d - _td(days=7), d + _td(days=7)),
        )
        if cur.fetchone():
            continue
        cur.execute("""
            INSERT INTO corporate_actions (securities_id, action_type, effective_date, ratio_new, ratio_old, description)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING corporate_actions_id
        """, (sid, 'Split' if ratio >= 1 else 'Reverse Split', d, ratio, 1.0, f"{label} (detected in {source} prices)"))
        new_ids.append(cur.fetchone()[0])
    conn.commit()
    if new_ids:
        from database.queries import record_new_split_notifications
        record_new_split_notifications(new_ids)


def _period_to_n_bars(tsperiod: str) -> int:
    s = str(tsperiod).lower().strip()
    if s in ("max", "all"):
        return 13000  # ~50 years; capped at 1970+ to avoid Windows timestamp overflow
    s = re.sub(r"^(\d+)m$", r"\1mo", s)
    match = re.match(r"^(\d+)(d|w|mo|y)$", s)
    if not match:
        return 40
    value = int(match.group(1))
    unit = match.group(2)
    multiplier = {"d": 1, "w": 5, "mo": 22, "y": 250}
    return value * multiplier[unit] + 10


class _PersistentTvDatafeed(TvDatafeed):
    """TvDatafeed variant that keeps the WebSocket alive across get_hist() calls.

    The standard TvDatafeed.get_hist() calls __create_connection() on every
    invocation, paying a full TCP/TLS handshake per security.  This subclass
    opens the connection once via _connect() and reuses it, generating a fresh
    chart_session per symbol.

    Issues fixed vs the naive persistent approach:
    - Quote session removed: quote_create_session / quote_add_symbols enable
      streaming tick updates that pile up in the socket buffer after each
      request returns, causing the next call to read stale data and the socket
      to appear "already closed".
    - Socket drain: after series_completed we consume any residual frames
      (du, acks, etc.) with a 150 ms window so the next request starts clean.
    - Chart-session filtering: even after the drain, late-arriving du frames
      from a previous session can slip in at the start of the next recv loop.
      We filter raw_data to lines that belong to this chart_session before
      parsing, eliminating data bleed entirely.
    - Reconnect stagger: when a reconnect is needed mid-batch the shared
      connect_lock (passed in at construction time) is acquired so no two
      threads hammer TradingView simultaneously and trigger HTTP 429.
    """

    import re as _re
    # Matches any chart-session token (cs_xxxxxxxxxxxxxxxx) that is NOT ours.
    # Used to filter stale frames out of raw_data before parsing.
    _CS_RE = _re.compile(r'\bcs_[a-zA-Z0-9]+\b')
    # One WebSocket message can carry several protocol packets (~m~<len>~m~<json>), so a late packet of the previous
    # symbol can share a message with this symbol's: filtering must be per packet, not per message or line.
    _PKT_RE = _re.compile(r'~m~\d+~m~')

    # TradingView frames that signal the end of a series request (success or error).
    # Breaking on error frames avoids waiting for the 5 s socket timeout when
    # TradingView has no data for a symbol but keeps the connection alive.
    _TERMINAL_FRAMES = ("series_completed", "series_error", "symbol_error", "critical_error")

    # How long (seconds) to wait for each ws.recv() call.
    # Kept below the library default (5 s) so "no-data" stalls are shorter.
    _WS_TIMEOUT = 2

    def __init__(self, *args, connect_lock=None, **kwargs):
        """Initialise TvDatafeed with an optional shared connect_lock.

        connect_lock : threading.Lock (or RLock), optional
            When provided, both initial _connect() calls (via _get_tv()) and
            reconnect _connect() calls (via get_hist()) acquire this lock so
            that no more than one thread opens a new WebSocket at a time.
            This prevents HTTP 429 errors when multiple workers try to
            (re)connect simultaneously.
        """
        super().__init__(*args, **kwargs)
        self._connect_lock = connect_lock

    def _connect(self):
        """Open the WebSocket and authenticate.  No quote session — not needed for OHLCV.

        Does NOT acquire _connect_lock — the caller is responsible for holding
        the lock before calling this method (see _get_tv() and _reconnect()).
        """
        self._TvDatafeed__create_connection()
        try:
            self.ws.settimeout(self._WS_TIMEOUT)
        except Exception:
            pass
        self._TvDatafeed__send_message("set_auth_token", [self.token])

    def _reconnect(self):
        """Reconnect, acquiring the shared connect_lock if one was provided.

        Called from get_hist() when a mid-batch WS error is detected.
        Serialises reconnects across all worker threads so TradingView does
        not see a burst of simultaneous new connections (HTTP 429).
        """
        if self._connect_lock is not None:
            with self._connect_lock:
                time.sleep(0.5)   # same stagger as initial connection
                self._connect()
        else:
            self._connect()

    def get_hist(
        self,
        symbol: str,
        exchange: str = "NSE",
        interval: Interval = Interval.in_daily,
        n_bars: int = 10,
        fut_contract: int = None,
        extended_session: bool = False,
    ) -> pd.DataFrame:
        symbol_full = self._TvDatafeed__format_symbol(symbol, exchange, fut_contract)
        interval_val = interval.value
        session_str  = '"regular"' if not extended_session else '"extended"'

        for attempt in range(2):
            try:
                return self._request_hist(symbol_full, interval_val, n_bars, session_str)
            except Exception as exc:
                if attempt == 0:
                    logging.warning(
                        f"TV WS error on {symbol_full} (attempt 1): {exc} — reconnecting…"
                    )
                    try:
                        self._reconnect()   # uses connect_lock + stagger
                    except Exception as re_exc:
                        raise RuntimeError(
                            f"TV reconnect failed for {symbol_full}: {re_exc}"
                        ) from re_exc
                else:
                    raise

    def _request_hist(
        self, symbol_full: str, interval_val: str, n_bars: int, session_str: str
    ) -> pd.DataFrame:
        """Send a history request on the already-open WS and return a DataFrame."""
        chart_session = self._TvDatafeed__generate_chart_session()
        send = self._TvDatafeed__send_message   # alias for brevity

        send("chart_create_session", [chart_session, ""])
        send("resolve_symbol", [
            chart_session, "symbol_1",
            f'={{"symbol":"{symbol_full}","adjustment":"splits",'
            f'"session":{session_str}}}',
        ])
        send("create_series",   [chart_session, "s1", "s1", "symbol_1",
                                  interval_val, n_bars])
        send("switch_timezone", [chart_session, "exchange"])

        raw_data = ""
        ws_broke = False
        while True:
            try:
                result = self.ws.recv()
                raw_data += result + "\n"
            except Exception:
                ws_broke = True
                break

            # Only this session's terminal packet ends the loop: a late series_completed of the previous symbol,
            # bundled into the same message, must not cut this symbol's data short.
            if ('critical_error' in result or any(
                    frame in pkt for pkt in self._PKT_RE.split(result) if chart_session in pkt
                    for frame in self._TERMINAL_FRAMES)):
                # Always delete the chart session and drain residual frames,
                # regardless of whether the terminal frame is success or error.
                # Without this, stale error-session frames (symbol_error, etc.)
                # bleed into the NEXT security's recv loop on the same WS,
                # corrupting its raw_data and causing __create_df failures.
                try:
                    send("chart_delete_session", [chart_session])
                except Exception:
                    pass
                try:
                    self.ws.settimeout(0.15)
                    while True:
                        try:
                            self.ws.recv()
                        except Exception:
                            break
                finally:
                    try:
                        self.ws.settimeout(self._WS_TIMEOUT)
                    except Exception:
                        pass
                break

        # If recv() broke mid-stream (timeout / connection drop) before a
        # terminal frame arrived, the chart session is still open on TV's side.
        # Delete it and drain so the next get_hist() on this WS starts clean.
        if ws_broke:
            try:
                send("chart_delete_session", [chart_session])
            except Exception:
                pass
            try:
                self.ws.settimeout(0.15)
                while True:
                    try:
                        self.ws.recv()
                    except Exception:
                        break
            finally:
                try:
                    self.ws.settimeout(self._WS_TIMEOUT)
                except Exception:
                    pass

        # ── Chart-session filtering ───────────────────────────────────────────
        # Despite chart_delete_session + the drain window, a late "du" (data update) packet of the *previous*
        # symbol can arrive in the same WebSocket message as this symbol's packets. Filtering whole lines kept it
        # (the line also held our token), and the parser takes the first price series it finds, so the security got
        # a single bar: the other symbol's price for today (Orange Juice 23,166.95, Clorox 0.18, the S&P 500 69.05).
        # Keep only this session's packets (and general ones with no cs_ token), and parse this session's
        # timescale_update — the full history answer — when there is one.
        packets = [
            pkt for pkt in self._PKT_RE.split(raw_data)
            if pkt.strip() and (chart_session in pkt or not self._CS_RE.search(pkt))
        ]
        history = [pkt for pkt in packets if chart_session in pkt and '"timescale_update"' in pkt]
        raw_data = '\n'.join(history or packets)

        return self._TvDatafeed__create_df(raw_data, symbol_full)


def _tv_recommend_to_rating(value):
    """Convert TradingView Recommend.All (-1 … +1) to a rating label.

    NOTE: Recommend.All is a TECHNICAL indicator composite (MAs, RSI, MACD…),
    NOT broker analyst consensus.  It is NOT written to Analyst_Rating — kept
    here in case a future 'Technical_Rating' column is added.

    Returns None (→ SQL NULL) when the value is absent, non-numeric, or a
    sentinel string ('none', 'n/a', 'nan') so we never write the literal
    string "none" into the database.
    """
    if value is None:
        return None
    # Guard against sentinel strings
    if isinstance(value, str) and value.strip().lower() in ('none', 'n/a', 'nan', ''):
        return None
    try:
        import math
        v = float(value)
        if math.isnan(v):
            return None
        if v >= 0.5:    return 'strong_buy'
        elif v >= 0.1:  return 'buy'
        elif v > -0.1:  return 'hold'
        elif v > -0.5:  return 'underperform'
        else:           return 'sell'
    except (ValueError, TypeError):
        return None


# ── TradingView screener (scanner.tradingview.com) ────────────────────────────
# The request the tradingview-screener package (MIT, no longer on PyPI or GitHub) sent for
# Query().select(...).set_tickers(...).get_scanner_data(): the same body and filters, so the results are unchanged.
_TV_SCAN_URL = 'https://scanner.tradingview.com/global/scan'
_TV_SCAN_HEADERS = {
    'accept': 'text/plain, */*; q=0.01',
    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'origin': 'https://www.tradingview.com',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
                  'Chrome/98.0.4758.102 Safari/537.36',
}
_TV_SCAN_STOCKS = {
    'operator': 'and',
    'operands': [
        {'operation': {'operator': 'or', 'operands': [
            {'operation': {'operator': 'and', 'operands': [
                {'expression': {'left': 'type', 'operation': 'equal', 'right': 'stock'}},
                {'expression': {'left': 'typespecs', 'operation': 'has', 'right': ['common']}}]}},
            {'operation': {'operator': 'and', 'operands': [
                {'expression': {'left': 'type', 'operation': 'equal', 'right': 'stock'}},
                {'expression': {'left': 'typespecs', 'operation': 'has', 'right': ['preferred']}}]}},
            {'operation': {'operator': 'and', 'operands': [
                {'expression': {'left': 'type', 'operation': 'equal', 'right': 'dr'}}]}},
            {'operation': {'operator': 'and', 'operands': [
                {'expression': {'left': 'type', 'operation': 'equal', 'right': 'fund'}},
                {'expression': {'left': 'typespecs', 'operation': 'has_none_of', 'right': ['etf', 'mutual', 'closedend']}}]}},
        ]}},
        {'expression': {'left': 'typespecs', 'operation': 'has_none_of', 'right': ['pre-ipo']}},
    ],
}


def _tv_scan(tickers: list, columns: list) -> pd.DataFrame:
    """Screener fields for EXCHANGE:SYMBOL tickers (at most 50): a DataFrame with 'ticker' and the columns."""
    body = {
        'markets': [], 'symbols': {'tickers': list(tickers)}, 'options': {'lang': 'en'}, 'columns': list(columns),
        'filter': [{'left': 'is_primary', 'operation': 'equal', 'right': True}], 'filter2': _TV_SCAN_STOCKS,
        'sort': {'sortBy': 'market_cap_basic', 'sortOrder': 'desc'}, 'range': [0, 50], 'ignore_unknown_fields': False,
    }
    r = requests.post(_TV_SCAN_URL, json=body, headers=_TV_SCAN_HEADERS, timeout=20)
    if not r.ok:
        raise RuntimeError(f"TradingView screener HTTP {r.status_code}: {r.text[:300]}")
    rows = r.json().get('data') or []
    return pd.DataFrame(([row['s'], *row['d']] for row in rows), columns=['ticker', *columns])


def download_securities_info_from_tradingview(target_sec_id=None, overwrite=False):
    """Fetch Sector, Industry, Analyst Rating and Target Price from TradingView Screener.

    Acts as a fallback for securities that Yahoo Finance does not cover (e.g. ATHEX
    stocks).  By default only fills NULL columns; pass overwrite=True to refresh all.

    Securities must have TV_Symbol and TV_Exchange populated.
    The Recommend.All field (-1 … +1) is mapped to the same rating strings used by
    the Yahoo Finance downloader (strong_buy / buy / hold / underperform / sell).
    """
    conn = get_connection()
    cur  = conn.cursor()

    try:
        sql = """
            SELECT Securities_Id, Securities_Name, TV_Symbol, TV_Exchange
            FROM   Securities
            WHERE  TV_Symbol   IS NOT NULL AND TV_Symbol   != ''
              AND  TV_Exchange IS NOT NULL AND TV_Exchange != ''
        """
        params = []

        if not overwrite:
            # Analyst_Rating is intentionally excluded: TradingView's screener API
            # only exposes technical ratings (Recommend.All), not broker consensus.
            # Analyst_Rating is populated exclusively by Yahoo Finance.
            sql += " AND (Sector IS NULL OR Industry IS NULL OR Analyst_Target_Price IS NULL)"

        if target_sec_id:
            sql += " AND Securities_Id = %s"
            params.append(int(target_sec_id))
        else:
            sql += WANTED_ONLY

        sql += " ORDER BY Securities_Name"
        cur.execute(sql, params)
        rows = cur.fetchall()
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads

        if not rows:
            print("No securities require TradingView info update.")
            logging.info("No securities require TradingView info update.")
            return

        print(f"Fetching TradingView screener data for {len(rows)} securities...")
        logging.info(f"Fetching TradingView screener data for {len(rows)} securities...")

        # Build lookup: "TV_EXCHANGE:TV_SYMBOL" (upper) → (sec_id, sec_name)
        # Using full ticker ensures we match the exact security, not a same-named
        # symbol on a different exchange (e.g. ATHEX:GD ≠ NYSE:GD).
        sec_map = {
            f"{r[3].upper()}:{r[2].upper()}": (r[0], r[1])
            for r in rows
        }
        full_tickers = list(sec_map.keys())

        BATCH = 50
        updated = 0

        for i in range(0, len(full_tickers), BATCH):
            batch = full_tickers[i : i + BATCH]
            try:
                df = _tv_scan(batch, ['name', 'sector', 'industry', 'price_target_average'])
            except Exception as e:
                print(f"  Screener query error for batch {i//BATCH + 1}: {e}")
                logging.warning(f"TV screener batch error: {e}")
                continue

            for _, row in df.iterrows():
                # 'ticker' column is always returned as EXCHANGE:SYMBOL
                full_ticker = str(row.get('ticker', '')).upper()
                if full_ticker not in sec_map:
                    continue

                sec_id, sec_name = sec_map[full_ticker]
                sector       = row.get('sector')              or None
                industry     = row.get('industry')            or None
                target_price = row.get('price_target_average') or None

                print(f"  {sec_name}: sector={sector}, industry={industry}, "
                      f"target={target_price}")
                logging.info(f"TV screener {sec_name}: sector={sector}, "
                             f"industry={industry}, target={target_price}")

                if overwrite:
                    cur.execute("""
                        UPDATE Securities
                        SET    Sector               = COALESCE(%s, Sector),
                               Industry             = COALESCE(%s, Industry),
                               Analyst_Target_Price = COALESCE(%s, Analyst_Target_Price)
                        WHERE  Securities_Id = %s
                    """, (sector, industry, target_price, sec_id))
                else:
                    # Only fill genuinely empty columns
                    cur.execute("""
                        UPDATE Securities
                        SET    Sector               = COALESCE(Sector, %s),
                               Industry             = COALESCE(Industry, %s),
                               Analyst_Target_Price = COALESCE(Analyst_Target_Price, %s)
                        WHERE  Securities_Id = %s
                    """, (sector, industry, target_price, sec_id))

                updated += 1

            conn.commit()

        print(f"TradingView screener update complete — {updated} securities updated.")
        logging.info(f"TradingView screener update complete — {updated} updated.")

    except Exception as e:
        print(f"Error in download_securities_info_from_tradingview: {e}")
        logging.error(f"TV screener error: {e}")
    finally:
        cur.close()
        conn.close()


# Maps TradingView exchange codes → EODHD exchange suffix
_TV_TO_EODHD_EXCH: dict[str, str] = {
    "NASDAQ":   "US",
    "NYSE":     "US",
    "AMEX":     "US",
    "ATHEX":    "AT",
    "BME":      "MC",
    "XETR":     "XETRA",
    "FWB":      "F",
    "TSX":      "TO",
    "VIE":      "VI",
    "EURONEXT": "PA",
    "LSE":      "LSE",
    "SWB":      "SG",
}


def isin_valid(isin: str) -> bool:
    """An ISIN's shape and check digit (Luhn over the letters as numbers) — catches a typo or a mangled value, not another
    company's valid ISIN."""
    if not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}[0-9]", isin or ""):
        return False
    digits = "".join(str(int(ch, 36)) for ch in isin[:-1])
    total = 0
    for i, d in enumerate(reversed(digits)):
        n = int(d) * (2 if i % 2 == 0 else 1)
        total += n // 10 + n % 10
    return (10 - total % 10) % 10 == int(isin[-1])


_TV_SEARCH = "https://symbol-search.tradingview.com/symbol_search/v3/"
_TV_HEADERS = {"Origin": "https://www.tradingview.com", "Referer": "https://www.tradingview.com/",
               "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36"}


def tradingview_isin(tv_symbol: str, tv_exchange: str) -> str | None:
    """The ISIN TradingView's symbol search gives the listing TV_Exchange:TV_Symbol — the exact symbol on that exchange only."""
    for params in ({"exchange": tv_exchange}, {}):
        r = requests.get(_TV_SEARCH, headers=_TV_HEADERS, timeout=20, params={
            "text": tv_symbol, "hl": 0, "lang": "en", "search_type": "", "domain": "production", **params})
        r.raise_for_status()
        for x in r.json().get("symbols", []):
            if x.get("symbol") == tv_symbol and (x.get("prefix") or x.get("source_id")) == tv_exchange:
                isin = (x.get("isin") or "").strip().upper()
                return isin if isin_valid(isin) else None
    return None


def download_isin_from_tradingview(target_sec_id=None) -> int:
    """Fill a missing ISIN from TradingView for every security with a TV symbol and exchange. The listing is the exact one
    Oikos downloads prices from, so its ISIN is the security's own (an audit of 426 securities found it right in all of them).
    Only fills an empty ISIN. Returns the number written."""
    conn = get_connection()
    cur = conn.cursor()
    try:
        sql = """SELECT Securities_Id, Securities_Name, TV_Symbol, TV_Exchange FROM Securities
                 WHERE COALESCE(TRIM(ISIN), '') = '' AND COALESCE(TRIM(TV_Symbol), '') <> '' AND COALESCE(TRIM(TV_Exchange), '') <> ''"""
        params: list = []
        if target_sec_id:
            sql += " AND Securities_Id = %s"
            params.append(int(target_sec_id))
        else:
            sql += WANTED_ONLY
        cur.execute(sql + " ORDER BY Securities_Name", params)
        rows = cur.fetchall()
        print(f"TradingView: looking up ISIN for {len(rows)} securities…")
        n = 0
        for sec_id, name, sym, exch in rows:
            try:
                isin = tradingview_isin(sym.strip(), exch.strip())
            except Exception as e:
                print(f"  {name} ({exch}:{sym}): lookup failed — {e}")
                continue
            if not isin:
                print(f"  {name} ({exch}:{sym}): no ISIN on TradingView")
                continue
            cur.execute("UPDATE Securities SET ISIN = %s WHERE Securities_Id = %s AND COALESCE(TRIM(ISIN), '') = ''", (isin, sec_id))
            n += cur.rowcount
            print(f"  {name} ({exch}:{sym}): ISIN={isin}")
            time.sleep(0.25)
        conn.commit()
        print(f"TradingView: {n} ISIN(s) written.")
        return n
    finally:
        cur.close()
        conn.close()


def download_isin_from_eodhd(target_sec_id=None):
    """Fetch ISIN from EODHD Fundamentals API for securities missing it.

    Uses the already-configured EODHD API key.  For each security it first
    calls the fundamentals endpoint with filter=General::ISIN; if that returns
    nothing (wrong exchange suffix, unlisted security) it falls back to the
    EODHD search endpoint and matches by ticker symbol on the security's own exchange (the free plan answers only the search).
    Run after download_isin_from_tradingview, which covers every security with a TV symbol.

    Only fills NULL/empty ISIN slots — never overwrites an existing value.
    """
    from config.settings import ENV_CONFIG
    api_key = ENV_CONFIG.get('eodhd_api_key', '')
    if not api_key:
        print("EODHD: no API key configured — aborting ISIN lookup.")
        return

    conn = get_connection()
    cur  = conn.cursor()
    try:
        sql = """
            SELECT Securities_Id, Securities_Name,
                   COALESCE(NULLIF(TV_Symbol,''), NULLIF(Yahoo_Ticker,'')) AS ticker,   -- the TV symbol has no Yahoo suffix
                   TV_Exchange
            FROM   Securities
            WHERE  COALESCE(NULLIF(Yahoo_Ticker,''), NULLIF(TV_Symbol,'')) IS NOT NULL
              AND  (ISIN IS NULL OR ISIN = '')
        """
        params = []
        if target_sec_id:
            sql += " AND Securities_Id = %s"
            params.append(int(target_sec_id))
        else:
            sql += WANTED_ONLY
        sql += " ORDER BY Securities_Name"
        cur.execute(sql, params)
        rows = cur.fetchall()

        if not rows:
            print("EODHD: no securities need ISIN lookup.")
            logging.info("EODHD: no securities need ISIN lookup.")
            return

        print(f"EODHD: looking up ISIN for {len(rows)} securities…")
        logging.info(f"EODHD: ISIN lookup for {len(rows)} securities")

        isin_updates = []

        for sec_id, sec_name, ticker, tv_exchange in rows:
            # The security's own EODHD exchange: from its TV exchange, or US for a Yahoo ticker without an exchange suffix. With
            # neither known there is nothing to check a match against, so it is skipped rather than guessed.
            eodhd_exch = _TV_TO_EODHD_EXCH.get(tv_exchange or '') or (None if tv_exchange or '.' in ticker else 'US')
            isin = None
            if not eodhd_exch:
                print(f"  {sec_name} ({ticker}): skipped — exchange {tv_exchange or '?'} not covered by the EODHD lookup")
                continue
            base = ticker.upper()

            # Primary: fundamentals endpoint with exchange suffix
            try:
                resp = requests.get(
                    f"https://eodhd.com/api/fundamentals/{base}.{eodhd_exch}",
                    params={"api_token": api_key, "filter": "General::ISIN"},
                    timeout=10,
                )
                if resp.status_code == 200:
                    raw = resp.text.strip().strip('"')
                    if isin_valid(raw.upper()):
                        isin = raw.upper()
            except Exception as e:
                logging.debug(f"EODHD fundamentals error for {ticker}: {e}")

            # Fallback: search endpoint (handles wrong exchange suffix / delisted)
            if not isin:
                try:
                    sresp = requests.get(
                        f"https://eodhd.com/api/search/{base}",
                        params={"api_token": api_key, "limit": 10},
                        timeout=10,
                    )
                    if sresp.status_code == 200:
                        for item in sresp.json():
                            # Same code on the security's own exchange only: the first "CVX" in the results can be a Buenos
                            # Aires CEDEAR or a Canadian CDR, and taking any exchange gave stocks another listing's ISIN.
                            if item.get('Code', '').upper() == base and (item.get('Exchange') or '').upper() == eodhd_exch.upper():
                                raw = (item.get('ISIN') or item.get('isin') or '').strip().upper()
                                if isin_valid(raw):
                                    isin = raw
                                    break
                except Exception as e:
                    logging.debug(f"EODHD search error for {ticker}: {e}")

            if isin:
                print(f"  {sec_name} ({ticker}): ISIN={isin}")
                logging.info(f"EODHD {sec_name}: ISIN={isin}")
                isin_updates.append((isin, sec_id))
            else:
                print(f"  {sec_name} ({ticker}): not found")

            time.sleep(0.2)  # ~5 req/s — well within EODHD limits

        if isin_updates:
            cur.executemany(
                "UPDATE Securities SET ISIN=%s WHERE Securities_Id=%s AND (ISIN IS NULL OR ISIN='')",
                isin_updates,
            )
            conn.commit()
            print(f"EODHD: {len(isin_updates)} ISIN(s) written.")
            logging.info(f"EODHD: {len(isin_updates)} ISIN(s) written.")
        else:
            print("EODHD: no ISINs found.")
            logging.info("EODHD: no ISINs found.")

    except Exception as e:
        print(f"Error in download_isin_from_eodhd: {e}")
        logging.error(f"EODHD ISIN error: {e}")
    finally:
        cur.close()
        conn.close()


def download_historical_prices_from_tradingview(tsperiod="1m", target_sec_id=None, replace=False):
    """Download and upsert historical daily prices from TradingView into DB.

    replace=True (with target_sec_id): the downloaded history replaces every stored price of that security, in the
    same transaction, so nothing is lost if the download fails. Used after a split (see _detect_price_splits).

    Securities must have TV_Symbol and TV_Exchange populated.

    Each worker thread owns its own TvDatafeed() WebSocket instance so calls
    run concurrently without sharing mutable state.  All rows are collected in
    memory first, then written to the DB in a single execute_batch + commit.
    """
    import threading
    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_WORKERS = 5   # each worker holds one persistent WS connection

    if not tsperiod:
        tsperiod = "1m"
    tsperiod = str(tsperiod).lower().strip()
    n_bars = _period_to_n_bars(tsperiod)

    logging.info(f"Starting TradingView download: period={tsperiod}, n_bars={n_bars}, "
                 f"target_sec_id={target_sec_id}")
    print(f"Starting TradingView download: period={tsperiod}, n_bars={n_bars}, "
          f"target_sec_id={target_sec_id}")

    # Thread-local _PersistentTvDatafeed instances.
    # Each worker thread opens ONE WebSocket on first use (_connect()) and
    # reuses it for every subsequent get_hist() call, eliminating the
    # per-security TCP/TLS handshake that made the sequential version slow.
    #
    # We also track every instance in _tv_instances so we can close their
    # WebSocket connections explicitly *before* the ThreadPoolExecutor exits.
    # Without this, pool.shutdown(wait=True) triggers thread-local GC cleanup
    # which calls WebSocket.__del__() → WebSocket.close() on each thread — a
    # blocking TCP close-handshake that serialises across all 5 workers and
    # adds several seconds after the last security is logged.
    _tv_local     = threading.local()
    _tv_instances: list = []
    _tv_lock      = threading.Lock()
    _connect_lock = threading.Lock()   # serialise initial WS connections

    def _get_tv():
        if not hasattr(_tv_local, 'tv'):
            # Hold the lock while connecting so all MAX_WORKERS threads don't
            # hammer TradingView simultaneously — that triggers HTTP 429.
            with _connect_lock:
                time.sleep(0.5)        # stagger: give TV time between connections
                # Pass connect_lock so that mid-batch reconnects (in get_hist)
                # also serialise through the same lock and avoid HTTP 429.
                tv = _PersistentTvDatafeed(connect_lock=_connect_lock)
                tv._connect()          # lock is already held — no re-entry needed
                _tv_local.tv = tv
                with _tv_lock:
                    _tv_instances.append(tv)
        return _tv_local.tv

    def _fetch(sec_id, sec_name, tv_symbol, tv_exchange, price_scale):
        """Fetch OHLCV history for one security; returns (sec_id, sec_name, symbol, rows, error).

        price_scale normalizes securities TradingView quotes in a minor currency unit
        (e.g. LSE ordinary shares in GBp/GBX pence, 100 to the pound) back to the major
        unit — see Securities.Price_Scale, set by download_securities_info_from_yahoo.
        Without this, the ratio guard below compares an unscaled incoming close against
        an already-scaled stored close and flags every update as suspicious.
        """
        def _try_fetch(bars: int):
            df = _get_tv().get_hist(
                symbol=tv_symbol,
                exchange=tv_exchange,
                interval=Interval.in_daily,
                n_bars=bars,
            )
            if df is None or df.empty:
                return []
            scale = float(price_scale) if price_scale else 1.0
            rows = []
            for date, row in df.iterrows():
                try:
                    date_str = pd.Timestamp(date).strftime("%Y-%m-%d")
                except (OSError, ValueError, OverflowError):
                    continue  # skip pre-1970 timestamps that overflow on Windows
                rows.append((
                    int(sec_id),
                    date_str,
                    float(row["close"]) / scale,
                    None if pd.isna(row["high"])   else float(row["high"]) / scale,
                    None if pd.isna(row["low"])    else float(row["low"])  / scale,
                    0    if pd.isna(row["volume"]) else int(row["volume"]),
                ))
            return rows

        try:
            return sec_id, sec_name, tv_symbol, _try_fetch(n_bars), None
        except (OSError, ValueError, OverflowError) as exc:
            # Windows: datetime.fromtimestamp() fails on pre-1970 timestamps.
            # Retry with ~30 years of data which safely stays post-1970.
            reduced = min(n_bars, 7800)
            logging.warning(f"Timestamp overflow for {tv_symbol} at {n_bars} bars "
                            f"(likely pre-1970 data) — retrying with {reduced} bars")
            try:
                return sec_id, sec_name, tv_symbol, _try_fetch(reduced), None
            except Exception as exc2:
                import traceback
                return sec_id, sec_name, tv_symbol, [], f"{exc2}\n{traceback.format_exc()}"
        except Exception as exc:
            import traceback
            return sec_id, sec_name, tv_symbol, [], f"{exc}\n{traceback.format_exc()}"

    conn = get_connection()
    cur  = conn.cursor()

    try:
        query = """
            SELECT Securities_Id, Securities_Name, TV_Symbol, TV_Exchange, COALESCE(Price_Scale, 1)
            FROM   Securities
            WHERE  TV_Symbol   IS NOT NULL AND TV_Symbol   != ''
              AND  TV_Exchange IS NOT NULL AND TV_Exchange != ''
        """
        params = []
        if target_sec_id:
            query += " AND Securities_Id = %s"
            params.append(int(target_sec_id))
        else:
            query += WANTED_ONLY
        query += " ORDER BY Securities_Name"

        cur.execute(query, params)
        securities = cur.fetchall()
        conn.commit()   # end the read transaction: it must not hold locks on Securities during the downloads

        if not securities:
            logging.warning("No securities with TV_Symbol/TV_Exchange found.")
            print("No securities with TV_Symbol/TV_Exchange found.")
            return
        if not target_sec_id:
            securities = _skip_paused(securities, 'tradingview', 'TradingView prices')

        total = len(securities)
        logging.info(f"Fetching {n_bars} bars for {total} securities "
                     f"(up to {MAX_WORKERS} in parallel)…")
        print(f"Fetching {n_bars} bars for {total} securities "
              f"(up to {MAX_WORKERS} in parallel)…")

        # ── Parallel fetch ────────────────────────────────────────────────────
        all_rows = []
        feed_ok, feed_failed = set(), {}
        with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
            futures = {
                pool.submit(_fetch, sid, sname, sym, exch, scale): sname
                for sid, sname, sym, exch, scale in securities
            }
            for f in as_completed(futures):
                sec_id, sec_name, tv_symbol, rows, err = f.result()
                if err:
                    feed_failed[sec_id] = err.splitlines()[0]
                    logging.error(f"Failed {tv_symbol}: {err}")
                    print(f"  ⚠️ Failed {tv_symbol}: {err.splitlines()[0]}")
                elif not rows:
                    feed_failed[sec_id] = f"TradingView returned no prices for {tv_symbol}"
                    logging.warning(f"No data for {tv_symbol}")
                    print(f"  ⚠️ No data for {tv_symbol}")
                else:
                    feed_ok.add(sec_id)
                    all_rows.extend(rows)
                    logging.info(f"  ✔ {sec_name} ({tv_symbol}): {len(rows)} rows")
                    print(f"  ✔ {sec_name} ({tv_symbol}): {len(rows)} rows")

            # Close all WebSocket connections explicitly before the executor
            # exits.  If we leave this to thread-local GC (which happens
            # inside pool.shutdown(wait=True)), WebSocket.__del__() blocks on
            # the TCP close-handshake for each of the MAX_WORKERS threads —
            # serially — adding several seconds after the last security logs.
            for _tv_inst in _tv_instances:
                try:
                    if _tv_inst.ws:
                        _tv_inst.ws.close()
                        _tv_inst.ws = None
                except Exception:
                    pass

        _price_feed_record('tradingview', feed_ok, feed_failed)

        # ── Splits: replace the security's history instead of patching its last days ──
        split_sids: dict = {}
        if replace and target_sec_id and all_rows:
            cur.execute("DELETE FROM Historical_Prices WHERE Securities_Id = %s", (int(target_sec_id),))
        elif all_rows:
            split_sids = _detect_price_splits(cur, all_rows, datetime.today().strftime("%Y-%m-%d"))
            if split_sids:
                _record_price_splits(cur, conn, split_sids, {sid: sname for sid, sname, _, _, _ in securities}, "TradingView")
                all_rows = [r for r in all_rows if int(r[0]) not in split_sids]

        # ── Validate before upsert ───────────────────────────────────────────
        # Two guards:
        #
        #  1. Future-date filter — TradingView sometimes returns an incomplete
        #     intraday bar for today when the market is still open. Storing it as
        #     "today's close" would be wrong, and because the scheduler may not
        #     re-run after the market closes the bad price can persist for days.
        #     We skip any row whose date is strictly in the future relative to the
        #     server's wall-clock date.  (Today = allowed; tomorrow+ = skipped.)
        #
        #  2. Ratio check vs existing price — if the incoming close deviates by
        #     more than MAX_OVERWRITE_RATIO in either direction from the already-
        #     stored close for that (security, date) pair, TradingView almost
        #     certainly returned bad data.  We keep the existing price and log
        #     a warning so the anomaly is visible in the scheduler log.

        MAX_OVERWRITE_RATIO = 5.0   # 5× either way = obviously wrong
        today_str           = datetime.today().strftime("%Y-%m-%d")

        # Build per-security lookups for readable log messages and exchange calendars
        sec_name_lkp:   dict[int, str] = {sid: sname for sid, sname, _, _, _ in securities}
        sid_to_exchange: dict[int, str] = {sid: exch  for sid, _, _, exch, _ in securities}

        if all_rows:
            # Fetch existing closes for every (securities_id, date) pair we are
            # about to touch — one query, not N per security.
            uniq_sids  = list({r[0] for r in all_rows})
            uniq_dates = list({r[1] for r in all_rows})
            ph_s = ",".join(["%s"] * len(uniq_sids))
            ph_d = ",".join(["%s"] * len(uniq_dates))
            cur.execute(
                f"SELECT Securities_Id, Date::text, Close "
                f"FROM Historical_Prices "
                f"WHERE Securities_Id IN ({ph_s}) AND Date::text IN ({ph_d})",
                uniq_sids + uniq_dates,
            )
            existing_closes: dict[tuple, float] = {
                (int(r[0]), str(r[1])): float(r[2]) for r in cur.fetchall()
            }

            # Stored closes per security across the dates being fetched — used by Guard 3 to tell
            # "TradingView sent something odd" from "the value we stored earlier was the odd one".
            _stored_by_sid: dict[int, dict[str, float]] = {}
            for (_s, _d), _c in existing_closes.items():
                _stored_by_sid.setdefault(_s, {})[_d] = _c

            # The last stored close before each incoming date (Guard 4): a new date has nothing stored to
            # compare with, so it is checked against the security's latest earlier close (within 60 days).
            _min_dt = min(uniq_dates)
            cur.execute(
                f"SELECT Securities_Id, Date::text, Close FROM Historical_Prices "
                f"WHERE Securities_Id IN ({ph_s}) AND Close > 0 "
                f"AND Date >= %s::date - 60 AND Date <= %s::date ORDER BY Securities_Id, Date",
                uniq_sids + [_min_dt, max(uniq_dates)],
            )
            _prior_by_sid: dict[int, list[tuple[str, float]]] = {}
            for _s, _d, _c in cur.fetchall():
                _prior_by_sid.setdefault(int(_s), []).append((str(_d), float(_c)))

            def _last_close_before(sid: int, dt: str) -> float | None:
                last = None
                for d, c in _prior_by_sid.get(sid, []):
                    if d >= dt:
                        break
                    last = c
                return last

            # TradingView's own bars in this download, per security, to tell a split (TV's earlier bars,
            # split-adjusted, agree with the new level) from a wrong quote (they do not).
            _incoming_by_sid: dict[int, list[tuple[str, float]]] = {}
            for _r in sorted(all_rows, key=lambda r: (int(r[0]), str(r[1]))):
                if float(_r[2]) > 0:
                    _incoming_by_sid.setdefault(int(_r[0]), []).append((str(_r[1]), float(_r[2])))

            def _prev_incoming(sid: int, dt: str) -> float | None:
                last = None
                for d, c in _incoming_by_sid.get(sid, []):
                    if d >= dt:
                        break
                    last = c
                return last

            def _stored_is_outlier(sid: int, dt: str, close: float) -> bool:
                others = sorted(c for d, c in _stored_by_sid.get(sid, {}).items() if d != dt and c > 0)
                if len(others) < 3:
                    return False
                median = others[len(others) // 2]
                return max(close / median, median / close) <= MAX_OVERWRITE_RATIO

            safe_rows:          list = []
            holiday_deletes:    list = []   # (sid, dt) pairs to DELETE from DB
            skipped_future:     int  = 0
            skipped_holiday:    int  = 0
            deleted_holiday:    int  = 0
            skipped_ratio:      int  = 0

            for row in all_rows:
                sid, dt, close = int(row[0]), str(row[1]), float(row[2])
                sec_name = sec_name_lkp.get(sid, f"id={sid}")
                tv_exch  = sid_to_exchange.get(sid, "")

                # Guard 1 — future date
                if dt > today_str:
                    skipped_future += 1
                    logging.debug("TV: future-dated row skipped  sid=%s  date=%s", sid, dt)
                    continue

                # Guard 1.5 — today's date: only store if market is open OR closed
                # Three states for today:
                #   "pre_market" → TradingView returns pre-open garbage (volume≈0,
                #                  wrong price). SKIP.
                #   "open"       → Live intraday price. ALLOW (user wants P&L).
                #   "closed"     → Final authoritative close (+ 15 min buffer). ALLOW.
                #   "holiday"    → Handled by Guard 2 below.
                #   "unknown"    → Exchange not in calendar. SKIP to be safe.
                if dt == today_str:
                    state = _today_price_state(tv_exch)
                    if state in ("pre_market", "unknown"):
                        skipped_future += 1
                        logging.debug(
                            "TV: skipping today's price for %s (%s) — state=%s",
                            sec_name, tv_exch, state,
                        )
                        continue
                    # "open" or "closed" → fall through and store

                # Guard 2 — non-trading day (weekend or exchange holiday)
                if not _is_tv_trading_day(dt, tv_exch):
                    skipped_holiday += 1
                    msg = (
                        f"TradingView NON-TRADING DAY — {sec_name}: "
                        f"date={dt}  exchange={tv_exch}  close={close:.6f}  → SKIPPED"
                    )
                    logging.warning(msg)
                    print(f"  ⚠️ {msg}")
                    # If a (bad) price was already stored for this non-trading day,
                    # schedule it for deletion so it cannot linger indefinitely.
                    if (sid, dt) in existing_closes:
                        holiday_deletes.append((sid, dt))
                        logging.warning(
                            "TV: scheduling stale holiday price for deletion — "
                            "%s %s stored=%.4f", sec_name, dt, existing_closes[(sid, dt)]
                        )
                    continue

                # Guard 3 — ratio vs existing stored price
                existing = existing_closes.get((sid, dt))
                if existing and existing > 0 and close > 0:
                    ratio = max(close / existing, existing / close)
                    if ratio > MAX_OVERWRITE_RATIO and _stored_is_outlier(sid, dt, close):
                        # The stored value is the odd one out (every other stored close of this
                        # security in the window agrees with the incoming one), so keeping it
                        # would pin a bad price forever — correct it instead.
                        logging.warning(
                            "TradingView CORRECTING OUTLIER — %s: date=%s  stored=%.6f → %.6f "
                            "(neighbouring closes agree with the incoming price)", sec_name, dt, existing, close)
                        print(f"  🔧 Corrected outlier: {sec_name} {dt}  {existing:.6f} → {close:.6f}")
                        safe_rows.append(row)
                        continue
                    if ratio > MAX_OVERWRITE_RATIO:
                        skipped_ratio += 1
                        msg = (
                            f"TradingView SUSPICIOUS PRICE — {sec_name}: "
                            f"date={dt}  incoming={close:.6f}  "
                            f"stored={existing:.6f}  ratio={ratio:.1f}×  → SKIPPED"
                        )
                        logging.warning(msg)
                        print(f"  ⚠️ {msg}")
                        continue

                # Guard 4 — a new date far from the last stored close. Guard 3 only sees a date that is
                # already stored, so a wrong quote for a new day (Orange Juice once got 23,166.95 after
                # 1.39) went straight in. A jump is let through only when TradingView's own previous bar in this
                # download is at the same level: then the stored history is what differs (a split, which TV
                # adjusts and Guard 3 keeps out of the stored days), not today's quote.
                if not existing and close > 0:
                    prev = _last_close_before(sid, dt)
                    tv_prev = _prev_incoming(sid, dt)
                    tv_agrees = tv_prev is not None and max(close / tv_prev, tv_prev / close) <= MAX_OVERWRITE_RATIO
                    if prev and max(close / prev, prev / close) > MAX_OVERWRITE_RATIO and tv_agrees:
                        logging.warning(
                            "TradingView LEVEL CHANGE — %s: date=%s  incoming=%.6f  last stored close=%.6f; "
                            "TradingView's earlier bars agree (a split?) → STORED", sec_name, dt, close, prev)
                    elif prev and max(close / prev, prev / close) > MAX_OVERWRITE_RATIO:
                        skipped_ratio += 1
                        msg = (
                            f"TradingView SUSPICIOUS PRICE — {sec_name}: "
                            f"date={dt}  incoming={close:.6f}  "
                            f"last stored close={prev:.6f}  ratio={max(close / prev, prev / close):.1f}×  → SKIPPED"
                        )
                        logging.warning(msg)
                        print(f"  ⚠️ {msg}")
                        continue

                safe_rows.append(row)

            # ── Delete stale holiday prices ───────────────────────────────────
            # Prices that were stored on non-trading days (by old code, before
            # the holiday guard was in place) are removed now so they can never
            # corrupt P&L or position reports.
            if holiday_deletes:
                for del_sid, del_dt in holiday_deletes:
                    cur.execute(
                        "DELETE FROM Historical_Prices "
                        "WHERE Securities_Id = %s AND Date = %s",
                        (del_sid, del_dt),
                    )
                    if cur.rowcount:
                        deleted_holiday += 1
                        print(
                            f"  🗑️  Deleted stale holiday price: "
                            f"{sec_name_lkp.get(del_sid, str(del_sid))} {del_dt}"
                        )

            if skipped_future:
                logging.info("TV: skipped %d future-dated or pre-market row(s).", skipped_future)
                print(f"  ℹ️  Skipped {skipped_future} future-dated or pre-market row(s).")
            if skipped_holiday:
                logging.warning("TV: skipped %d non-trading-day row(s) (%d stale deleted).",
                                skipped_holiday, deleted_holiday)
                print(
                    f"  ⚠️  Skipped {skipped_holiday} non-trading-day price(s) "
                    f"(exchange closed — weekend or holiday)"
                    + (f"; deleted {deleted_holiday} stale holiday price(s) from DB."
                       if deleted_holiday else ".")
                )
            if skipped_ratio:
                logging.warning(
                    "TV: skipped %d suspicious row(s) that would have overwritten "
                    "an existing price by more than %.0f×.",
                    skipped_ratio, MAX_OVERWRITE_RATIO,
                )
                print(
                    f"  ⚠️  Skipped {skipped_ratio} suspicious price(s) "
                    f"(>{MAX_OVERWRITE_RATIO:.0f}× deviation). "
                    "Check the logs or Market Data → Anomalies for details."
                )
            all_rows = safe_rows

        # ── Single batch upsert ───────────────────────────────────────────────
        if all_rows:
            execute_batch(cur, """
                INSERT INTO Historical_Prices
                    (Securities_Id, Date, Close, High, Low, Volume, Source, Downloaded_At)
                VALUES (%s, %s, %s, %s, %s, %s, 'TradingView', NOW())
                ON CONFLICT (Securities_Id, Date)
                DO UPDATE SET
                    Close         = EXCLUDED.Close,
                    High          = EXCLUDED.High,
                    Low           = EXCLUDED.Low,
                    Volume        = EXCLUDED.Volume,
                    Source        = EXCLUDED.Source,
                    Downloaded_At = EXCLUDED.Downloaded_At
                -- a broker's close stored from Market Data → Price Feeds stays
                WHERE Historical_Prices.Source IS NULL OR Historical_Prices.Source NOT LIKE 'Broker:%%'
            """, all_rows, page_size=500)
            conn.commit()

        logging.info(
            f"TradingView price download complete — {len(all_rows)} rows upserted "
            f"for {total} securities."
        )
        print(
            f"TradingView price download complete — {len(all_rows)} rows upserted "
            f"for {total} securities."
        )
        for _sid in split_sids:
            download_historical_prices_from_tradingview("max", target_sec_id=_sid, replace=True)

    except Exception as e:
        conn.rollback()
        logging.error(f"Global error in TradingView download: {e}")
        print(f"Global error: {e}")
        try:
            logging.error(f"❌ Error: {e}")
        except Exception:
            pass

    finally:
        cur.close()
        conn.close()

    _refresh_materialized_views_async()


# The Solidus list comes out once a day: hourly is enough, and a site that is down is not asked every few minutes.
BOND_EVERY_S, BOND_RETRY_S, BOND_FAILED_AFTER_H = 3600, 1800, 24
_bond_next = 0.0                 # when the list may be asked for again (monotonic seconds)
_bond_down_since = None          # first miss since the last good answer


def bond_prices_due() -> bool:
    return time.monotonic() >= _bond_next


def refresh_bond_prices() -> str | None:
    """Bond prices for the market data refresh. The site being down for some hours does no harm, as the last prices stay: that
    returns a note. Raises once there has been no new price for a day."""
    global _bond_next, _bond_down_since
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("""SELECT Securities_Id FROM Securities
                           WHERE Is_Active AND (Ticker ~ '^GR[A-Z0-9]{10}$' OR Yahoo_Ticker ~ '^GR[A-Z0-9]{10}$')""")
            ids = [x[0] for x in cur.fetchall()]
            last = None
            if ids:
                cur.execute("SELECT MAX(Downloaded_At) FROM Historical_Prices WHERE Source = 'Solidus' AND Securities_Id = ANY(%s)", (ids,))
                last = cur.fetchone()[0]
    finally:
        conn.close()
    _bond_next = time.monotonic() + BOND_EVERY_S
    if not ids:
        return None                                          # no Greek bonds: nothing to ask for
    try:
        result = download_bond_prices_from_solidus()
        if result.get("error"):
            raise RuntimeError(result["error"])
        _bond_down_since = None
        return None
    except Exception as exc:
        _bond_next = time.monotonic() + BOND_RETRY_S
        now = datetime.now().astimezone()
        _bond_down_since = _bond_down_since or now
        why = "the Solidus website is not answering" if isinstance(exc, (requests.ConnectionError, requests.Timeout)) else str(exc)
        since = last or _bond_down_since
        kept = f"; the last prices, from {last.astimezone():%d %b %H:%M}, are kept" if last else ""
        note = f"Greek bond prices not updated: {why}{kept}"
        if (now - since).total_seconds() >= BOND_FAILED_AFTER_H * 3600:
            raise RuntimeError(note) from None
        logging.warning(note)
        return note


def download_bond_prices_from_solidus(target_sec_id=None):
    """Download Greek bond mid-prices from the Solidus PDF and match them to
    Securities by ISIN (stored in Ticker/Yahoo_Ticker for these bonds).

    When target_sec_id is given, only that security's row (if its ISIN appears
    in the PDF) is updated — used for the per-security "Downloads" tab button
    — and the return value reports whether it was actually matched, since a
    single-security caller needs that to show a meaningful status message.
    """
    pdf_url = "https://www.solidus.gr/AppFol/appDetails/RadControls/fol1/Bonds/SOLIDUS_BOND_LIST.pdf"

    # A timeout is essential here: without one a server that accepts the connection but never
    # answers blocks this call — and, in the scheduler, every job behind it — indefinitely.
    response = requests.get(pdf_url, timeout=(10, 60))
    if response.status_code != 200:
        raise RuntimeError(f"Solidus answered with an error (HTTP {response.status_code})")

    bond_prices = {}
    pdf_date = None

    with pdfplumber.open(io.BytesIO(response.content)) as pdf:
        # 1. Extract Price Date from the 1st page
        first_page_text = pdf.pages[0].extract_text()
        # Search for patern DD/MM/YYYY (π.χ. 23/4/2026)
        date_match = re.search(r'(\d{1,2}/\d{1,2}/\d{4})', first_page_text)
        if date_match:
            pdf_date = datetime.strptime(date_match.group(1), '%d/%m/%Y').date()
            print(f"PDF Date: {pdf_date}")
        else:
            pdf_date = datetime.now().date()
            print("Date was not found, using today date.")

#    with pdfplumber.open(io.BytesIO(response.content)) as pdf:
        for page in pdf.pages:
            text = page.extract_text()
            if not text:
                continue

            # Regex εξήγηση:
            # (GR[A-Z0-0]{10}) -> Το ISIN (ξεκινά με GR και έχει 10 χαρακτήρες)
            # .*? -> Οτιδήποτε ενδιάμεσα (περιγραφή, ημερομηνίες)
            # (\d+,\d{2,4}) -> Το Bid (νούμερο με κόμμα)
            # \s+ -> Κενό
            # (\d+,\d{2,4}) -> Το Ask (νούμερο με κόμμα)
            pattern = r'(GR[A-Z0-9]{10}).*?(\d+,\d{2,4})\s+(\d+,\d{2,4})'
            
            matches = re.findall(pattern, text)
            
            for match in matches:
                isin = match[0]
                try:
                    # Μετατροπή από "98,50" σε float 98.50
                    bid = float(match[1].replace(',', '.'))
                    ask = float(match[2].replace(',', '.'))
                    
                    mid_price = (bid + ask) / 2
                    bond_prices[isin] = mid_price
                    print(f"Found: {isin} | Bid: {bid} | Ask: {ask} | Mid: {mid_price}")
                except ValueError:
                    continue

    if not bond_prices:
        raise RuntimeError("no prices found in the Solidus bond list")

    # 3. Update the database
    updated_count = 0
    target_matched = False
    try:
        conn = get_connection()
        cur = conn.cursor()

        for isin, mid_price in bond_prices.items():
            cur.execute("""
                SELECT Securities_Id FROM Securities
                WHERE (Yahoo_Ticker = %s OR Ticker = %s) AND Is_Active = TRUE
            """, (isin, isin))

            res = cur.fetchone()
            if res:
                s_id = res[0]
                if target_sec_id is not None and s_id != target_sec_id:
                    continue
                # Use PDF Date instead of datetime.now()
                cur.execute("""
                    INSERT INTO Historical_Prices (Securities_Id, Date, Close, Source, Downloaded_At)
                    VALUES (%s, %s, %s, 'Solidus', NOW())
                    ON CONFLICT (Securities_Id, Date) DO UPDATE SET
                        Close         = EXCLUDED.Close,
                        Source        = EXCLUDED.Source,
                        Downloaded_At = EXCLUDED.Downloaded_At
                """, (s_id, pdf_date, mid_price))
                updated_count += 1
                if s_id == target_sec_id:
                    target_matched = True

        conn.commit()
        print(f"Successful update of {updated_count} bonds for date {pdf_date}.")
        return {"updated_count": updated_count, "target_matched": target_matched}

    except Exception as e:
        print(f"❌ Error: {e}")
        logging.error(f"❌ Error: {e}")
        return {"updated_count": updated_count, "target_matched": target_matched, "error": str(e)}
    finally:
        cur.close()
        conn.close()


def download_shiller_cape():
    """Download Robert Shiller's own U.S. Shiller CAPE (cyclically adjusted P/E)
    monthly dataset and upsert it into Shiller_Cape.

    There's no formal API for this — Shiller's own spreadsheet is the primary
    source every third-party CAPE site (multpl.com, YCharts, etc.) ultimately
    re-publishes. Its download link lives on shillerdata.com behind a
    content-versioned blob URL that changes whenever the file is updated, so
    the page is scraped for the current "ie_data.xls" link each run rather than
    hardcoding it.

    The workbook's "Data" sheet has a decorative multi-row header; the real
    column header row is row 8 (index 7), with "Date" as YYYY.MM (e.g. 2026.09)
    and "CAPE" as the ratio itself. A trailing footnote row with a non-numeric
    Date is dropped. Each YYYY.MM is mapped to the first of that month — the
    dataset itself is monthly, so no finer date is meaningful.
    """
    conn = get_connection()
    try:
        page = requests.get("https://shillerdata.com/", timeout=30, headers={"User-Agent": "Mozilla/5.0"})
        page.raise_for_status()
        # The link is protocol-relative ("//img1.wsimg.com/...") as embedded in the page.
        match = re.search(r'//img1\.wsimg\.com/[^"\']*?ie_data\.xls\?ver=\d+', page.text)
        if not match:
            raise RuntimeError("Could not find the ie_data.xls download link on shillerdata.com")
        xls_url = "https:" + match.group(0)

        resp = requests.get(xls_url, timeout=60, headers={"User-Agent": "Mozilla/5.0"})
        resp.raise_for_status()

        df = pd.read_excel(io.BytesIO(resp.content), sheet_name="Data", header=7)
        df = df[["Date", "CAPE"]].dropna()
        df = df[pd.to_numeric(df["Date"], errors="coerce").notna()]

        rows = []
        for _, r in df.iterrows():
            # Format to 2 decimals first — Python's default float repr drops the
            # trailing zero on months like .10/.20/.30 (e.g. 1881.1 prints as
            # "1881.1", not "1881.10"), which would silently misparse October as
            # January and collide with the real January row on upsert.
            year, month = f"{float(r['Date']):.2f}".split(".")
            cape_date = f"{year}-{int(month):02d}-01"
            rows.append((cape_date, float(r["CAPE"])))

        from database.queries import upsert_shiller_cape_rows
        written = upsert_shiller_cape_rows(rows)
        logging.info(f"Shiller CAPE: upserted {written} monthly rows (latest {rows[-1][0] if rows else 'n/a'}).")
        return {"rows": written}
    except Exception as e:
        logging.error(f"❌ Shiller CAPE download failed: {e}")
        return {"rows": 0, "error": str(e)}
    finally:
        conn.close()


def download_interest_rates(codes=None, backfill_from: str = "2022-01-01"):
    """Download every active, non-manual Rate_Series into Historical_Rates.

    Driven entirely by the series definitions (database/rates.py), so tracking another rate
    is a new Rate_Series row, not new code. By provider:
      ECB    Provider_Key is an ECB Data Portal SDMX key ("EST/B.EU000A2X2A25.WT") — keyless CSV.
      NYFED  Provider_Key is a NY Fed Markets API path ("secured/sofr", "unsecured/effr"),
             Provider_Field the JSON field to store (default percentRate; targetRateTo /
             targetRateFrom give the Fed target range). Series sharing a path are fetched once.
      FRED   Provider_Key is a FRED series id; needs FRED_API_KEY (free at fred.stlouisfed.org).
      BOE    Bank of England statistical database; Provider_Key a series code (IUDBEDR Bank Rate, IUDSOIA SONIA).
      SNB    Swiss National Bank data portal; Provider_Key "cube/series" (snbgwdzid/SARON, snbgwdzid/LZ policy rate).
      BOC    Bank of Canada Valet API; Provider_Key a series code (V39079 target rate, AVG.INTWO CORRA).
      BOJ    Bank of Japan time-series API; Provider_Key "db/code" (FM01/STRDCLUCON call rate, IR01/MADR1Z@D basic loan rate).
      RBA    Reserve Bank of Australia statistical table; Provider_Key "table/series id" (f1-data/FIRMMCRTD cash rate target).
      All of these are free and keyless; a series in any other currency is a FRED or MANUAL series.
      MANUAL values are typed in on Market Data -> Rates; never downloaded.
    Each series fetches only from a few days before its latest stored date (an overlap, so a
    revised print is picked up), or from `backfill_from` the first time. A failure in one source
    never skips the others. `codes` limits the run to those series.
    """
    from datetime import date as _date, timedelta
    from database.rates import get_series_defs, upsert_rates

    defs = get_series_defs(active_only=True)
    defs = defs[defs["provider"] != "MANUAL"]
    if codes:
        wanted = {c.upper() for c in codes}
        defs = defs[defs["code"].isin(wanted)]
    today = _date.today()
    headers = {"User-Agent": "Mozilla/5.0"}
    rows, errors = [], []

    def _start(d) -> str:
        return (d.last_date - timedelta(days=10)).isoformat() if pd.notna(d.last_date) else backfill_from

    def _get(url, params, source):
        """GET with a few retries — the ECB portal intermittently times out or answers 504."""
        for attempt in (1, 2, 3):
            try:
                resp = requests.get(url, params=params, timeout=90, headers=headers)
                resp.raise_for_status()
                return resp
            except (requests.exceptions.Timeout, requests.exceptions.HTTPError) as e:
                status = getattr(getattr(e, "response", None), "status_code", None)
                retryable = isinstance(e, requests.exceptions.Timeout) or (status is not None and status >= 500)
                if attempt == 3 or not retryable:
                    raise
                time.sleep(3 * attempt)

    snb_cache: dict = {}        # one download per SNB cube (it holds every series)
    rba_cache: dict = {}        # one download per RBA table

    def _snb_cube(cube):
        if cube not in snb_cache:
            resp = _get(f"https://data.snb.ch/api/cube/{cube}/data/csv/en", None, "SNB")
            snb_cache[cube] = pd.read_csv(io.StringIO(resp.text), sep=";", skiprows=3, quotechar='"')
        return snb_cache[cube]

    def _rba_table(name):
        if name not in rba_cache:
            # The RBA's site refuses a browser-like User-Agent from a script, and serves a plain one
            resp = requests.get(f"https://www.rba.gov.au/statistics/tables/csv/{name}.csv", timeout=90, headers={"User-Agent": "curl/8.4.0"})
            resp.raise_for_status()
            rba_cache[name] = list(csv.reader(io.StringIO(resp.text)))
        return rba_cache[name]

    # NY Fed: group series by path so a feed shared by several series (EFFR + the Fed target
    # range) is requested once, from the earliest start any of them needs.
    nyfed_cache: dict = {}
    for d in defs.itertuples():
        try:
            if d.provider == "ECB":
                resp = _get(f"https://data-api.ecb.europa.eu/service/data/{d.provider_key}",
                            {"format": "csvdata", "startPeriod": _start(d)}, "ECB")
                df = pd.read_csv(io.StringIO(resp.text))
                for day, val in zip(df["TIME_PERIOD"], df["OBS_VALUE"]):
                    if pd.notna(val):
                        rows.append((int(d.id), day, float(val), "ECB Data Portal"))

            elif d.provider == "NYFED":
                start = _start(d)
                key = d.provider_key
                if key not in nyfed_cache or start < nyfed_cache[key][0]:
                    resp = _get(f"https://markets.newyorkfed.org/api/rates/{key}/search.json",
                                {"startDate": start, "endDate": today.isoformat()}, "NYFED")
                    nyfed_cache[key] = (start, resp.json().get("refRates", []))
                field = d.provider_field or "percentRate"
                for r in nyfed_cache[key][1]:
                    if r.get(field) is not None and r["effectiveDate"] >= start:
                        rows.append((int(d.id), r["effectiveDate"], float(r[field]), "NY Fed"))

            elif d.provider == "BOE":
                start = datetime.strptime(_start(d), "%Y-%m-%d")
                resp = _get("https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp",
                            {"csv.x": "yes", "Datefrom": start.strftime("%d/%b/%Y"), "Dateto": "now", "SeriesCodes": d.provider_key,
                             "CSVF": "TN", "UsingCodes": "Y", "VPD": "Y", "VFD": "N"}, "BOE")
                df = pd.read_csv(io.StringIO(resp.text))
                for day, val in zip(df["DATE"], df[d.provider_key]):
                    if pd.notna(val):
                        rows.append((int(d.id), datetime.strptime(str(day).strip(), "%d %b %Y").date().isoformat(), float(val), "Bank of England"))

            elif d.provider == "SNB":
                cube, series = d.provider_key.split("/", 1)
                df = _snb_cube(cube)
                df = df[(df["D0"] == series) & (df["Date"].astype(str) >= _start(d))]
                for day, val in zip(df["Date"], df["Value"]):
                    if pd.notna(val) and len(str(day)) == 10:         # daily rows only (a cube can mix in monthly ones)
                        rows.append((int(d.id), str(day), float(val), "SNB"))

            elif d.provider == "BOC":
                resp = _get(f"https://www.bankofcanada.ca/valet/observations/{d.provider_key}/json", {"start_date": _start(d)}, "BOC")
                for o in resp.json().get("observations", []):
                    v = (o.get(d.provider_key) or {}).get("v")
                    if v not in (None, ""):
                        rows.append((int(d.id), o["d"], float(v), "Bank of Canada"))

            elif d.provider == "BOJ":
                db, code = d.provider_key.split("/", 1)
                start = _start(d)
                position = None
                while True:                                           # the API pages long series (NEXTPOSITION)
                    params = {"format": "json", "lang": "en", "db": db, "code": code, "startDate": start[:4] + start[5:7]}
                    if position:
                        params["startPosition"] = position
                    j = _get("https://www.stat-search.boj.or.jp/api/v1/getDataCode", params, "BOJ").json()
                    for rs in j.get("RESULTSET", []):
                        vals = rs.get("VALUES") or {}
                        for day, val in zip(vals.get("SURVEY_DATES", []), vals.get("VALUES", [])):
                            if val is not None:
                                iso = f"{str(day)[:4]}-{str(day)[4:6]}-{str(day)[6:8]}"
                                if iso >= start:
                                    rows.append((int(d.id), iso, float(val), "Bank of Japan"))
                    position = j.get("NEXTPOSITION")
                    if not position:
                        break

            elif d.provider == "RBA":
                table, series = d.provider_key.split("/", 1)
                grid = _rba_table(table)
                head = next(r for r in grid if r and r[0].strip() == "Series ID")
                col = head.index(series)
                start = _start(d)
                for r in grid:
                    if len(r) > col and r[col].strip() and re.match(r"\d{2}-[A-Za-z]{3}-\d{4}$", r[0].strip()):
                        iso = datetime.strptime(r[0].strip(), "%d-%b-%Y").date().isoformat()
                        if iso >= start:
                            rows.append((int(d.id), iso, float(r[col]), "RBA"))

            elif d.provider == "FRED":
                api_key = ENV_CONFIG.get("fred_api_key", "")
                if not api_key:
                    raise RuntimeError("FRED_API_KEY is not set (free key: fred.stlouisfed.org/docs/api/api_key.html)")
                resp = _get("https://api.stlouisfed.org/fred/series/observations",
                            {"series_id": d.provider_key, "api_key": api_key, "file_type": "json",
                             "observation_start": _start(d)}, "FRED")
                for o in resp.json().get("observations", []):
                    if o.get("value") not in (None, "", "."):    # FRED marks missing days with "."
                        rows.append((int(d.id), o["date"], float(o["value"]), "FRED"))
        except Exception as e:
            logging.error(f"❌ {d.code} download failed: {e}")
            errors.append(f"{d.code}: {e}")

    written = upsert_rates(rows)
    logging.info(f"Interest rates: upserted {written} rows ({len(errors)} source error(s)).")
    return {"rows": written, "errors": errors}


# Ticker -> country name, for Siblis Research's free-tier CAPE API. Only tickers
# that map to a single actual country are included — the free tier's other
# indices (ACWI, WORLD, EMER, SXXP, the U.S. sector/style indices) are regional
# or thematic, not a country, so they're left for the manual-entry table
# instead. USA is deliberately excluded too: Shiller_Cape above already covers
# it with a far longer, more authoritative history (1871-present vs. this free
# tier's 8 recent snapshots), so importing it here would just be a confusing,
# sparser duplicate of the Dashboard's own U.S. CAPE tile.
_SIBLIS_COUNTRY_TICKERS = {
    "CAC":   "France",
    "CAN":   "Canada",
    "DAX":   "Germany",
    "HSI":   "Hong Kong",
    "IBOV":  "Brazil",
    "KOSPI": "South Korea",
    "N225":  "Japan",
    "NIFTY": "India",
    "SSE":   "China",
    "UKX":   "United Kingdom",
}


def download_country_cape_ratios():
    """Download country-level CAPE ratios from Siblis Research's free-tier API
    (https://siblisresearch.com/global-valuations-database/api/) — no key
    needed, but the free tier only carries a handful of month-end snapshots per
    ticker (not a continuous monthly series like Shiller_Cape), and only for
    the countries in _SIBLIS_COUNTRY_TICKERS. Anything outside that set (e.g.
    Taiwan, Turkey — visible on Siblis's own country-comparison page but not in
    the free API's ticker universe) still needs the manual-entry table.

    Upserts into Country_Cape_Ratios with Source="Siblis Research (free API)",
    distinguishing these rows from hand-entered ones (which default to a plain
    "Siblis Research" source in the UI) without needing a separate column.
    """
    from database.queries import upsert_country_cape_ratio
    written = 0
    errors = []
    for ticker, country in _SIBLIS_COUNTRY_TICKERS.items():
        try:
            resp = requests.get(f"https://siblisresearch.com/api/v1/{ticker}/cape", timeout=20)
            resp.raise_for_status()
            payload = resp.json()
            for point in payload.get("data", []):
                as_of = point["trading_day (EOD)"]
                upsert_country_cape_ratio(country, as_of, float(point["value"]), "Siblis Research (free API)")
                written += 1
        except Exception as e:
            logging.warning(f"Siblis CAPE fetch failed for {ticker} ({country}): {e}")
            errors.append(f"{country}: {e}")
    logging.info(f"Country CAPE (Siblis free tier): upserted {written} snapshots across {len(_SIBLIS_COUNTRY_TICKERS)} countries.")
    return {"rows": written, "errors": errors}

