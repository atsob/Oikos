"""Interactive Brokers Flex Web Service connector.

One-time IB setup (do this once in Account Management)
-------------------------------------------------------
1. Log in to https://www.interactivebrokers.com → Client Portal →
   Reports → Flex Queries.
2. Click "+" → create an "Activity Flex Query".
3. Under **Sections**, enable at minimum:
     • Trades            (buySell, assetCategory, symbol, description,
                          currency, fxRateToBase, quantity, tradePrice,
                          netCash, tradeDate, ibOrderID, isin)
     • Cash Transactions (type, currency, fxRateToBase, amount,
                          description, symbol, dateTime, isin)
4. Date Format: yyyyMMdd   Time Format: HHmmss   Date/Time separator: ;
5. Save — note the numeric **Query ID**.
6. In the same Reports section → "Flex Web Service" → create / copy your
   **Token** (a long alphanumeric string).
7. Paste both into the app import form.
"""

from __future__ import annotations

import re
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime
from typing import Optional

import requests

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

_SEND_URL = (
    "https://gdcdyn.interactivebrokers.com"
    "/Universal/servlet/FlexStatementService.SendRequest"
)
_GET_URL = (
    "https://gdcdyn.interactivebrokers.com"
    "/Universal/servlet/FlexStatementService.GetStatement"
)
_API_VERSION = "3"
_IB_PREFIX   = "IB|"

_ASSET_TO_SECTYPE: dict[str, str] = {
    "STK":    "Stock",
    "ETF":    "ETF",
    "BOND":   "Bond",
    "OPT":    "Option",
    "WAR":    "Option",
    "IOPT":   "Option",
    "FUT":    "Futures",
    "CASH":   "FX Spot",
    "FX":     "FX Spot",
    "FXSPOT": "FX Spot",
    "CFD":    "CFD",
    "FUND":   "ETF",
    "CRYPTO": "Crypto",
}

# assetCategory values IB uses for the currency-conversion trades it books to fund
# purchases of foreign-currency securities (e.g. selling EUR.GBP to raise GBP for a
# UK stock buy) — these aren't real security positions, just FX housekeeping.
_FX_SPOT_CATEGORIES: set[str] = {"CASH", "FX", "FXSPOT"}


def is_fx_spot_record(rec: dict) -> bool:
    """True for investment records that are IB's own currency-conversion trades."""
    return str(rec.get("asset_category") or "").upper() in _FX_SPOT_CATEGORIES

# CashTransaction.type → Investments.Action. Matched case-insensitively (via
# .lower() at the call site) — IB's Flex API is inconsistent about
# capitalization of this field across reports/accounts (e.g. "Payment in Lieu
# of Dividends" vs "Payment In Lieu Of Dividends"), and an exact-case dict
# lookup used to silently drop the whole record whenever the casing didn't
# match, with no error and no trace in the preview.
_CASH_INV_MAP: dict[str, str] = {
    "dividends":                    "Dividend",
    "payment in lieu of dividends": "Dividend",
    "broker interest received":     "IntInc",
    "broker interest paid":         "MiscExp",
    "withholding tax":              "MiscExp",   # only when it can't be merged into a dividend — see _parse_cash_transactions
}

# Dividend-shaped cash-transaction types eligible to have a same-event
# Withholding Tax entry merged into them (see _parse_cash_transactions).
_DIVIDEND_CASH_TYPES: set[str] = {"dividends", "payment in lieu of dividends"}
_WITHHOLDING_TAX_TYPE = "withholding tax"

# IB also books ADR pass-through / custody fees tied to a specific dividend
# as a "Other Fees" (sometimes "Fees Paid") CashTransaction whose description
# echoes the dividend's own text, e.g. dividend "BTI(ISIN) CASH DIVIDEND USD
# 0.829981 PER SHARE (Ordinary Dividend)" paired with fee "BTI(ISIN) CASH
# DIVIDEND USD 0.829981 PER SHARE - FEE" — same symbol/isin/dateTime as the
# dividend. These are eligible for the same same-event merge as Withholding
# Tax (see _parse_cash_transactions); the "cash dividend" text is the only
# reliable signal distinguishing them from an unrelated fee that happens to
# land on the same day/symbol as a dividend.
_DIVIDEND_FEE_TYPE_KEYS: set[str] = {"other fees", "fees paid"}


def _is_dividend_linked_fee(p: dict) -> bool:
    return p["tx_type_key"] in _DIVIDEND_FEE_TYPE_KEYS and "cash dividend" in (p["name"] or "").lower()

# Cash-transaction types that are account-level cash flow, not tied to any real,
# individually-held security — e.g. interest on idle cash, or Stock Yield
# Enhancement Program (SYEP) fee income for lending out shares. IB's own
# "symbol"/"description" fields for these are often non-empty but unstable
# (e.g. "...INTEREST FOR JUN-2026", changing every month) or just the
# settlement currency — neither is a usable, stable security identity. These
# are always booked against one placeholder security per settlement currency
# instead of matching/creating a security from the raw description, so the
# same kind of monthly interest never spawns a new one-off "security" each
# time it recurs. Kept separate per currency — matching this app's existing
# convention of one Securities row per currency variant for the same
# underlying thing (e.g. "Thomson Reuters Corp (USD)" / "(GBP)" / "(CAD)") —
# so a USD interest payment doesn't get mislabeled under a security whose
# currency is actually EUR or GBP.
_ACCOUNT_LEVEL_CASH_TYPES: set[str] = {"broker interest received", "broker interest paid"}


def _ib_cash_symbol(currency: str) -> str:
    return f"IB-CASH-{currency or 'EUR'}"


def _ib_cash_name(currency: str) -> str:
    return f"Interactive Brokers Cash Interest ({currency or 'EUR'})"

# CashTransaction.type → plain Transactions
_CASH_TX_TYPES: set[str] = {
    "Deposits/Withdrawals",
    "Fees Paid",
    "Other Fees",
    "Commission Adjustments",
}


# ---------------------------------------------------------------------------
# Date helpers
# ---------------------------------------------------------------------------

def _parse_ib_date(s: str) -> Optional[date]:
    """Accept '20240115', '20240115;094500', '2024-01-15', etc."""
    if not s:
        return None
    s = str(s).strip().split(";")[0].split(" ")[0]
    for fmt in ("%Y%m%d", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    return None


# ---------------------------------------------------------------------------
# Flex Web Service — network layer
# ---------------------------------------------------------------------------

# IB error messages that are transient — safe to retry automatically.
# Note: IB's Activity Statement Flex Queries only refresh once per day at
# close of business (per IB's own docs, "there is no benefit to generating
# and retrieving these reports more than once per day") — a same-day retry
# after an already-successful fetch reliably surfaces one of these same
# messages (1001/1009), not a real transient server hiccup, so retrying
# won't help there. The fetch endpoint caches each day's successful XML to
# avoid ever hitting this in normal use; this list is for genuine transient
# failures on the *first* fetch of a day.
_IB_TRANSIENT_ERRORS = (
    "Statement could not be generated at this time",   # codes 1001, 1009
    "Statement generation in progress",                # code 1019 — still queued
    "Statement could not be retrieved",                # code 1021
    "Please try again",
)

# IB error messages that indicate a permanent configuration problem
_IB_PERM_ERROR_HINTS: dict[str, str] = {
    "Token has expired":          "Your Flex Token has expired — create a new one in IB → Reports → Flex Web Service.",
    "Token exceeded maximum":     "Your Flex Token has exceeded its request limit — create a new token.",
    "IB Key could not be found":  "Token not recognised by IB.  Double-check the token value and try again.",
    "Account details could not":  "IB could not retrieve account details.  Check that the Query ID belongs to this account.",
    "Access Denied":              "Access denied — in IB portal edit the Flex Query → tick 'Allow Web Service Access' at the bottom → Save.",
    "Too many failed attempts":   "IB has paused this token after several failed requests. It lifts by itself: wait an hour or so, then fetch "
                                  "once — each new try while paused can extend it. If the token has an IP restriction (IB → Reports → "
                                  "Flex Web Service), check it allows this server's internet address; or generate a new token.",
}


def _request_statement(token: str, query_id: str,
                       max_attempts: int = 8, delay: float = 10.0,
                       progress_cb=None) -> str:
    """Step 1: ask IB to queue the report.  Returns the reference code.

    IB occasionally returns error 1019 ("Statement could not be generated
    at this time") even for valid queries — this is a transient server-side
    condition.  We retry up to *max_attempts* times with *delay* seconds
    between each attempt before giving up.
    """
    last_err: str = ""
    for attempt in range(max_attempts):
        if attempt > 0:
            if progress_cb:
                progress_cb(
                    f"IB server busy, retrying ({attempt}/{max_attempts - 1})… "
                    f"({last_err[:80]})"
                )
            time.sleep(delay)

        resp = requests.get(
            _SEND_URL,
            params={"t": token, "q": query_id, "v": _API_VERSION},
            timeout=30,
        )
        resp.raise_for_status()
        root   = ET.fromstring(resp.text)
        status = (root.findtext("Status") or "").strip()

        if status == "Success":
            ref = (root.findtext("ReferenceCode") or "").strip()
            if not ref:
                raise ValueError("IB Flex: no ReferenceCode in response.")
            return ref

        msg = (root.findtext("ErrorMessage") or resp.text or "Unknown error").strip()

        # Check for permanent errors — no point retrying these
        for pattern, hint in _IB_PERM_ERROR_HINTS.items():
            if pattern.lower() in msg.lower():
                raise ValueError(f"IB Flex error: {msg}\n\n💡 {hint}")

        # Transient error — will retry on next loop iteration
        is_transient = any(t.lower() in msg.lower() for t in _IB_TRANSIENT_ERRORS)
        if is_transient and attempt < max_attempts - 1:
            last_err = msg
            continue

        # Non-transient, or last attempt — give up
        raise ValueError(f"IB Flex request failed: {msg}")

    raise ValueError(
        f"IB Flex request failed after {max_attempts} attempts: {last_err}\n\n"
        "💡 If you already fetched this statement successfully earlier today, this is "
        "expected — IB only regenerates Activity Statements once per day, so a repeat "
        "request has nothing new to generate. Try again tomorrow, or reuse the XML you "
        "already fetched via 'Paste XML' mode.\n\n"
        "If this is your first attempt today: in IB portal → Reports → Flex Queries → "
        "Edit your query → scroll to the bottom → tick 'Allow Web Service Access' → Save. "
        "If that's already set, IB's server may just be temporarily busy — wait 30–60 "
        "seconds and try again."
    )


def _fetch_statement(token: str, ref_code: str,
                     max_attempts: int = 15, delay: float = 5.0) -> str:
    """Step 2: poll until the report is ready.  Returns raw XML."""
    for attempt in range(max_attempts):
        resp = requests.get(
            _GET_URL,
            params={"q": ref_code, "t": token, "v": _API_VERSION},
            timeout=60,
        )
        resp.raise_for_status()
        text = resp.text.strip()

        # IB returns a short error XML while still generating
        if "Statement generation in progress" in text:
            if attempt < max_attempts - 1:
                time.sleep(delay)
                continue
            raise TimeoutError("IB Flex statement generation timed out.")

        # Check for error in response
        try:
            root = ET.fromstring(text)
            err  = root.findtext("ErrorMessage")
            if err:
                raise ValueError(f"IB Flex error: {err}")
        except ET.ParseError:
            pass   # not an error XML — it's the real report

        return text

    raise TimeoutError("IB Flex: maximum polling attempts reached.")


def fetch_flex_xml(token: str, query_id: str, progress_cb=None) -> str:
    """Fetch a Flex statement from IB.  Returns raw XML string.

    Automatically retries the SendRequest step up to 5 times if IB returns
    the transient error 1019 ("Statement could not be generated at this time").
    """
    if progress_cb:
        progress_cb("Requesting statement from Interactive Brokers…")
    try:
        ref_code = _request_statement(token, query_id, progress_cb=progress_cb)
        if progress_cb:
            progress_cb(f"Queued (ref {ref_code}). Waiting for IB to generate report…")
        xml_text = _fetch_statement(token, ref_code)
    except requests.RequestException as e:
        # the request URL in the message carries the Flex token
        from data.redact import redact_secrets
        raise ValueError(redact_secrets(e).replace(token, '***') if token else redact_secrets(e)) from None
    if progress_cb:
        progress_cb("Statement received ✓")
    return xml_text


# ---------------------------------------------------------------------------
# XML parsing helpers
# ---------------------------------------------------------------------------

def _s(el: ET.Element, attr: str) -> str:
    return (el.get(attr) or "").strip()


def _f(el: ET.Element, attr: str, default: float = 0.0) -> float:
    try:
        return float(el.get(attr) or default)
    except (ValueError, TypeError):
        return default


# ---------------------------------------------------------------------------
# Trades parser
# ---------------------------------------------------------------------------

def _parse_trades(statement: ET.Element) -> tuple[list, int]:
    """Return (records, raw_element_count).

    Uses findall('.//Trade') so that trades nested inside <Order> wrappers
    (a common IB Flex variant) are captured as well as top-level children.

    Handles all known buySell attribute variants across IB API versions:
      Modern : "BUY", "SELL", "BUY (Ca.)", "SELL (Ca.)"
      Legacy : "BOT" (bought), "SLD" (sold), "B", "S"
    """
    records = []
    trades_el = statement.find("Trades")
    if trades_el is None:
        return records, 0

    # .//Trade finds both direct children and any depth (e.g. under <Order>)
    all_trade_els = trades_el.findall(".//Trade")

    for t in all_trade_els:
        asset_cat  = _s(t, "assetCategory")
        buy_sell   = _s(t, "buySell").upper()
        symbol     = _s(t, "symbol")
        name       = _s(t, "description")
        currency   = _s(t, "currency")
        fx_rate    = _f(t, "fxRateToBase", 1.0)
        quantity   = abs(_f(t, "quantity"))
        price      = abs(_f(t, "tradePrice"))
        net_cash   = _f(t, "netCash")               # signed, in trade ccy
        commission = abs(_f(t, "ibCommission"))
        trade_date = _parse_ib_date(_s(t, "tradeDate") or _s(t, "dateTime"))
        # Per-fill identifier, not per-order: ibOrderID is shared by every partial
        # fill of the same order, so using it as the dedup key collapses distinct
        # fills into one and silently drops all but the first at import time.
        # tradeID/ibExecID are assigned per execution and stay unique per fill.
        order_id   = _s(t, "tradeID") or _s(t, "ibExecID") or _s(t, "ibOrderID")
        isin       = _s(t, "isin")
        exchange   = _s(t, "listingExchange") or _s(t, "exchange")

        if not trade_date or quantity == 0:
            continue

        # Normalise all known buySell variants to Buy / Sell
        if buy_sell in ("BUY", "BOT", "B") or buy_sell.startswith("BUY"):
            action = "Buy"
        elif buy_sell in ("SELL", "SLD", "S") or buy_sell.startswith("SELL"):
            action = "Sell"
        else:
            # Unknown action (e.g. exercise, assignment) — skip
            continue

        # Back-calculate commission from netCash when ibCommission is not reported.
        # Both fields are in trade currency, so:
        #   Buy : abs(netCash) = qty × price + commission  →  comm = abs(netCash) − qty×price
        #   Sell: abs(netCash) = qty × price − commission  →  comm = qty×price − abs(netCash)
        # In both cases comm = abs(abs(netCash) − qty × price).
        # Only apply when ibCommission was truly absent/zero AND the arithmetic gives a
        # meaningful non-zero result (> 0.0001) to avoid storing rounding noise.
        if commission == 0 and quantity > 0 and price > 0:
            _back_comm = abs(abs(net_cash) - quantity * price)
            if _back_comm > 0.0001:
                commission = round(_back_comm, 4)

        total_eur = abs(net_cash) * fx_rate

        records.append({
            "record_type":    "investment",
            "source":         "IB",
            "desc":           f"{_IB_PREFIX}TRADE|{order_id}",
            "symbol":         symbol,
            "name":           name or symbol,
            "isin":           isin,
            "currency":       currency,
            "fx_rate":        fx_rate,
            "asset_category": asset_cat,
            "date":           trade_date,
            "action":         action,
            "quantity":       round(quantity, 6),
            "price":          round(price, 6),
            "commission":     round(commission, 4),
            # IB keeps cash in fractions of a cent: a trade in the base currency books its netCash exactly
            "total_eur":      round(total_eur, 8) if fx_rate == 1 else round(total_eur, 2),
            "exchange":       exchange,
            "_order":         _s(t, "ibOrderID"),
        })

    # An order for a fractional quantity (4.2436 shares) comes as two fills of the same order — the whole shares and the fraction — and IB books
    # the order's single commission in the netCash of the fractional fill, so back-calculating it from netCash puts it there. It belongs to the
    # whole-share execution, which is how IB's own statement and a hand-entered trade show it. Move it when one fill of an order carries a
    # commission and the largest fill, a whole number of shares, carries none; the order's total cost does not change.
    by_order: dict[tuple, list[dict]] = {}
    for rec in records:
        if rec["_order"]:
            by_order.setdefault((rec["_order"], rec["symbol"], rec["date"], rec["action"]), []).append(rec)
    for fills in by_order.values():
        if len(fills) < 2:
            continue
        big = max(fills, key=lambda r: r["quantity"])
        paying = [r for r in fills if r["commission"] and r is not big]
        if big["commission"] or len(paying) != 1 or float(big["quantity"]) != int(big["quantity"]):
            continue
        small = paying[0]
        comm = small["commission"]
        nd = 8 if small["fx_rate"] == 1 else 2
        move_eur = round(comm * small["fx_rate"], nd)
        small["commission"], big["commission"] = 0.0, comm
        small["total_eur"] = round(small["total_eur"] - move_eur, nd)
        big["total_eur"] = round(big["total_eur"] + move_eur, nd)
    for rec in records:
        rec.pop("_order", None)

    # Some Flex Query configurations report neither tradeID nor ibExecID, so
    # multiple partial fills of the same order can still end up sharing an
    # identical desc key (order_id alone) despite the preference above. When
    # that happens within a single parse, only the first occurrence keeps the
    # bare key — matching whatever a prior import of that order's first fill
    # already stored — and every later fill of the same order gets a "#2",
    # "#3", ... suffix so it survives the exact-desc dedup check as a distinct
    # record instead of being silently treated as a re-import of the first.
    _seen_desc_counts: dict[str, int] = {}
    for rec in records:
        base_desc = rec["desc"]
        _seen_desc_counts[base_desc] = _seen_desc_counts.get(base_desc, 0) + 1
        n = _seen_desc_counts[base_desc]
        if n > 1:
            rec["desc"] = f"{base_desc}#{n}"

    return records, len(all_trade_els)


# ---------------------------------------------------------------------------
# Cash-transaction parser
# ---------------------------------------------------------------------------

def _parse_cash_transactions(statement: ET.Element) -> tuple[list, list, int]:
    """Return (inv_records, tx_records, raw_element_count).

    A Withholding Tax entry, or an "Other Fees"/"Fees Paid" entry that is
    itself dividend-linked (see _is_dividend_linked_fee — e.g. an ADR
    pass-through fee), is merged into its matching Dividend / Payment in
    Lieu of Dividends entry (same symbol, isin, and dateTime — IB always
    posts a dividend and its tax/fee under that identical triple) into a
    single Investments row with Tax_Amount populated, rather than a
    disconnected row with no link to the dividend it actually belongs to.
    Matching happens in a dedicated pass before any record is emitted, so it
    doesn't matter whether IB lists the tax/fee line before or after the
    dividend line in the XML. A Withholding Tax entry with no matching
    dividend in this statement (e.g. tax on something else) still imports on
    its own as a MiscExp row; a non-dividend-linked fee still imports as its
    own plain Cash Transaction.
    """
    inv_records: list[dict] = []
    tx_records:  list[dict] = []

    cash_el = statement.find("CashTransactions")
    if cash_el is None:
        return inv_records, tx_records, 0

    all_cash_els = cash_el.findall(".//CashTransaction")   # catches nested variants

    parsed: list[dict] = []
    for ct in all_cash_els:
        tx_type = _s(ct, "type")
        tx_date = _parse_ib_date(_s(ct, "dateTime"))
        amount  = _f(ct, "amount")
        if not tx_date or amount == 0:
            continue
        parsed.append({
            "tx_type":     tx_type,
            "tx_type_key": tx_type.lower(),
            "currency":    _s(ct, "currency"),
            "fx_rate":     _f(ct, "fxRateToBase", 1.0),
            "amount":      amount,
            "symbol":      _s(ct, "symbol") or _s(ct, "conid"),
            "name":        _s(ct, "description"),
            "isin":        _s(ct, "isin"),
            "date":        tx_date,
        })

    # Resolve all dividend/tax merges up front (see docstring for why this
    # can't be interleaved with emission below).
    tax_by_key: dict[tuple, list[int]] = {}
    for i, p in enumerate(parsed):
        if p["tx_type_key"] == _WITHHOLDING_TAX_TYPE or _is_dividend_linked_fee(p):
            tax_by_key.setdefault((p["symbol"], p["isin"], p["date"]), []).append(i)

    tax_amount_for_dividend: dict[int, float] = {}   # dividend index -> merged tax (EUR/acc-cur)
    consumed_tax_idx: set[int] = set()
    for i, p in enumerate(parsed):
        if p["tx_type_key"] not in _DIVIDEND_CASH_TYPES:
            continue
        candidates = [j for j in tax_by_key.get((p["symbol"], p["isin"], p["date"]), [])
                      if j not in consumed_tax_idx]
        if candidates:
            tax_amount_for_dividend[i] = round(
                sum(parsed[j]["amount"] * parsed[j]["fx_rate"] for j in candidates), 2
            )
            consumed_tax_idx.update(candidates)

    # The key is date | type | symbol | amount, so two entries that agree on all four — the daily "XETRA-GOLD MAINTENANCE FEE FOR 2026-10-23 / -24 / -25",
    # all booked on 2026-10-26 for -0.02, with no symbol — would share one key, and the importer takes a key it has already seen for a
    # re-import: only the first was imported. As with the trade fills above, the first of a kind keeps the bare key (what an earlier import of it
    # stored) and each further one gets "#2", "#3", ...
    _seen_keys: dict[str, int] = {}

    for i, p in enumerate(parsed):
        tx_type, tx_type_key = p["tx_type"], p["tx_type_key"]
        currency, fx_rate, amount = p["currency"], p["fx_rate"], p["amount"]
        symbol, name, isin, tx_date = p["symbol"], p["name"], p["isin"], p["date"]

        if i in consumed_tax_idx:
            continue   # merged into its dividend above — don't emit separately

        amount_eur = amount * fx_rate
        key = f"{_IB_PREFIX}CASH|{tx_date}|{tx_type}|{symbol}|{amount}"
        _seen_keys[key] = _seen_keys.get(key, 0) + 1
        if _seen_keys[key] > 1:
            key = f"{key}#{_seen_keys[key]}"

        if tx_type_key in _CASH_INV_MAP:
            action = _CASH_INV_MAP[tx_type_key]
            # Withholding tax that names no security is tax on credit interest ("WITHHOLDING @ 20% ON CREDIT INT FOR NOV-2026"):
            # it belongs with that interest, not with a security made up from its monthly-changing text.
            is_account_level = tx_type_key in _ACCOUNT_LEVEL_CASH_TYPES or (
                tx_type_key == _WITHHOLDING_TAX_TYPE and not isin and (not symbol or symbol == currency))
            inv_records.append({
                "record_type":    "investment",
                "source":         "IB",
                "desc":           key,
                "symbol":         _ib_cash_symbol(currency) if is_account_level else (symbol or "IB-CASH"),
                "name":           _ib_cash_name(currency) if is_account_level else name,
                "isin":           "" if is_account_level else isin,
                "currency":       currency,
                "fx_rate":        fx_rate,
                "asset_category": "STK",
                "date":           tx_date,
                "action":         action,
                "quantity":       1.0,
                "price":          round(abs(amount_eur), 4),
                "commission":     0.0,
                "total_eur":      round(abs(amount_eur), 2),
                "tax_amount_eur": tax_amount_for_dividend.get(i),
                "exchange":       "",
            })

        elif tx_type_key == "deposits/withdrawals":
            tx_records.append({
                "record_type": "transaction",
                "source":      "IB",
                "desc":        key,
                "date":        tx_date,
                "amount":      round(amount_eur, 2),
                "description": f"IB {'Deposit' if amount > 0 else 'Withdrawal'}: {name or tx_type}",
                "currency":    currency,
            })

        elif tx_type_key in ("fees paid", "other fees", "commission adjustments"):
            rec = {
                "record_type": "transaction",
                "source":      "IB",
                "desc":        key,
                "date":        tx_date,
                "amount":      round(amount_eur, 2),
                "description": f"IB Fee: {name or tx_type}",
                "currency":    currency,
            }
            rec["_fee"] = {"symbol": symbol, "isin": isin, "name": name, "currency": currency, "fx_rate": fx_rate, "amount_eur": amount_eur,
                           "is_adjustment": tx_type_key == "commission adjustments"}
            tx_records.append(rec)

    return inv_records, tx_records, len(all_cash_els)


# ---------------------------------------------------------------------------
# Top-level parse entry point
# ---------------------------------------------------------------------------

# A fee that names a security — e.g. "XETRA-GOLD MAINTENANCE FEE FOR 2026-10-22 FOR OCT 2026", an ETC's daily custody charge — is an expense of that security,
# not an anonymous cash movement: it is booked as a MiscExp (MiscInc for a rebate) Investments row linked to the security, so it counts in that security's
# P&L; the investment account's linked cash account gets its cash side automatically, like any other investment row. A fee that names nothing known stays
# a plain Cash Transaction. IB leaves symbol and ISIN empty on these lines, so the security is found from the text before the fee wording.
# A "Commission Adjustments" line ("COMMISS COMPUTED AFTER TRADE REPORTED (EGLN)": IB corrects a trade's commission once its final cost is known)
# is treated the same. It does carry the symbol, and is found by ISIN, by the trades of that symbol in the same statement, or by ticker.
_FEE_WORDS = re.compile(r"\s+(MAINTENANCE|MANAGEMENT|CUSTODY|CUSTODIAN|SAFEKEEPING|ADMINISTRATION|SERVICE|FEES?|CHARGES?)\b.*$", re.I)


def _norm_name(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def _fee_subject(description: str) -> str:
    return _norm_name(_FEE_WORDS.sub("", description or ""))


def _load_security_index() -> list[dict]:
    from database.connection import get_connection as _get_conn
    conn = _get_conn()
    try:
        cur = conn.cursor()
        cur.execute("""
            SELECT s.Securities_Id, s.Securities_Name, s.Ticker, s.ISIN,
                   EXISTS (SELECT 1 FROM Holdings h WHERE h.Securities_Id = s.Securities_Id AND h.Quantity > 0),
                   EXISTS (SELECT 1 FROM Investments i WHERE i.Securities_Id = s.Securities_Id)
            FROM Securities s WHERE s.Is_Active""")
        return [{"id": r[0], "name": r[1], "ticker": r[2], "isin": r[3] or "", "held": bool(r[4]), "traded": bool(r[5])} for r in cur.fetchall()]
    finally:
        conn.close()


def _match_fee_security(fee: dict, secs: list[dict], mappings: dict | None = None, trade_isins: dict | None = None) -> dict | None:
    """The one security a fee line is about, or None when there is not exactly one.
    mappings: the user's saved {ISIN: securities_id}; trade_isins: {IB symbol: ISIN} of the trades in the same statement."""
    adjustment = fee.get("is_adjustment")
    isin = fee.get("isin") or ((trade_isins or {}).get(fee.get("symbol")) if adjustment else "")
    if isin:
        mapped = (mappings or {}).get(isin) if adjustment else None
        by_isin = [s for s in secs if (s["id"] == mapped if mapped else s["isin"] == isin)]
        if len(by_isin) == 1:
            return by_isin[0]
    if adjustment:                                  # its text names no security, only the symbol does
        if isin or not fee.get("symbol"):
            return None                             # a known ISIN that is not in Oikos: a ticker could be another company's
        by_ticker = [s for s in secs if (s["ticker"] or "").upper() == fee["symbol"].upper() and s["traded"]]
        return by_ticker[0] if len(by_ticker) == 1 else None
    subject = _fee_subject(fee.get("name") or "")
    if len(subject) < 5:
        return None
    cands = [s for s in secs if _norm_name(s["name"]).startswith(subject)]
    if len(cands) > 1:
        cands = [s for s in cands if s["held"]] or [s for s in cands if s["traded"]] or cands
    return cands[0] if len(cands) == 1 else None


def _route_security_fees(inv_records: list, tx_records: list) -> tuple[list, list]:
    """Move the fee lines that name a security from the cash records to the investment records (see above). Without a database (or on any
    lookup problem) every fee stays a cash record, as before."""
    if not any(r.get("_fee") for r in tx_records):
        return inv_records, tx_records
    try:
        secs = _load_security_index()
        from database.queries import get_security_mappings
        mappings = get_security_mappings("Interactive Brokers")
    except Exception:
        return inv_records, tx_records
    trade_isins = {r["symbol"]: r["isin"] for r in inv_records if r.get("symbol") and r.get("isin") and r.get("action") in ("Buy", "Sell")}
    keep, moved = [], []
    for r in tx_records:
        fee = r.get("_fee")
        sec = _match_fee_security(fee, secs, mappings, trade_isins) if fee else None
        if not sec:
            keep.append(r)
            continue
        amt = abs(fee["amount_eur"])
        moved.append({
            "record_type": "investment", "source": "IB", "desc": r["desc"],
            "symbol": sec["ticker"] or "", "name": sec["name"], "isin": sec["isin"],
            "currency": fee["currency"], "fx_rate": fee["fx_rate"], "asset_category": "STK",
            "date": r["date"], "action": "MiscExp" if fee["amount_eur"] < 0 else "MiscInc",
            "quantity": None, "price": None, "commission": 0.0, "total_eur": round(amt, 2),      # an expense, not a trade: only the total means anything
            "tax_amount_eur": None, "exchange": "",
            "legacy_cash_desc": r["desc"],       # earlier imports booked this line as a Cash Transaction with the same key — see check_existing_records
        })
    return inv_records + moved, keep


def _add_transaction_taxes(stmt, trade_records: list) -> None:
    """Add IB's transaction taxes (Spanish daily trade charge, UK stamp duty, French FTT…) to the trades they were
    charged on. IB books them as their own cash entries and the Trade's netCash leaves them out, so a trade imported
    without them left the cash account short of IB's by the tax. The <TransactionTax> rows name no order, only the
    symbol and day, so a day's tax goes to the first order of that symbol that day (its first fill)."""
    taxes: dict = {}
    for el in stmt.iter("TransactionTax"):
        day = _parse_ib_date(_s(el, "date").split(";")[0])
        amt = _f(el, "taxAmount", 0.0) * (_f(el, "fxRateToBase", 1.0) or 1.0)
        if day and amt:
            key = (_s(el, "symbol"), day)
            taxes[key] = taxes.get(key, 0.0) + amt
    if not taxes:
        return
    for r in trade_records:
        key = (r.get("symbol"), r.get("date"))
        if key not in taxes or r.get("action") not in ("Buy", "Sell") or "#" in str(r.get("desc", "")):
            continue
        tax = abs(taxes.pop(key))
        total = float(r.get("total_eur") or 0) + (tax if r["action"] == "Buy" else -tax)
        r["total_eur"] = round(total, 8) if float(r.get("fx_rate") or 1) == 1 else round(total, 2)
        r["transaction_tax_eur"] = round(tax, 8)


def parse_cash_balances(stmt: ET.Element) -> dict:
    """IB's own cash balance in the statement's base currency on its last day ({iso date: amount}), from the Cash Report
    section when the Flex query has it. The cash of that currency only: other currencies' cash is not in it."""
    out: dict = {}
    base = _s(stmt, "currency") or "EUR"
    to = _parse_ib_date(_s(stmt, "toDate"))
    for c in stmt.iter("CashReportCurrency"):
        if _s(c, "currency") != base or not _s(c, "endingCash"):
            continue
        day = _parse_ib_date(_s(c, "toDate")) or to
        if day:
            out[day.isoformat()] = round(_f(c, "endingCash"), 8)
    return out


def parse_flex_xml(xml_text: str) -> tuple[list, list, dict]:
    """Parse IB Flex XML into (inv_records, tx_records, meta).

    meta keys:
        account_id, from_date, to_date, base_currency
        diag_sections     — list of top-level section names in the XML
        diag_trade_els    — raw <Trade> element count (before filtering)
        diag_cash_els     — raw <CashTransaction> element count (before filtering)
    """
    root = ET.fromstring(xml_text)
    stmts = root.find("FlexStatements")
    if stmts is None:
        raise ValueError("No <FlexStatements> element found in the Flex XML.")

    all_inv: list[dict] = []
    all_tx:  list[dict] = []
    meta:    dict       = {}

    for stmt in stmts.findall("FlexStatement"):
        # Collect names of all direct-child sections for diagnostics
        section_names = [child.tag for child in stmt]

        trade_records, trade_el_count = _parse_trades(stmt)
        _add_transaction_taxes(stmt, trade_records)
        inv_cash, tx_cash, cash_el_count = _parse_cash_transactions(stmt)

        all_inv.extend(trade_records)
        all_inv.extend(inv_cash)
        all_tx.extend(tx_cash)

        meta = {
            "account_id":      _s(stmt, "accountId"),
            "from_date":       _parse_ib_date(_s(stmt, "fromDate")),
            "to_date":         _parse_ib_date(_s(stmt, "toDate")),
            "base_currency":   _s(stmt, "currency") or "EUR",
            # Diagnostics — shown in UI when no importable records are found
            "diag_sections":   section_names,
            "diag_trade_els":  trade_el_count,
            "diag_cash_els":   cash_el_count,
            # IB's cash balance for the reconcile panel's cash check (empty without a Cash Report in the query)
            "cash_balances":   parse_cash_balances(stmt),
        }

    all_inv, all_tx = _route_security_fees(all_inv, all_tx)
    return all_inv, all_tx, meta


def parse_open_positions(xml_text: str) -> list[dict]:
    """IB's closing (mark) price of each position in the Flex "Open Positions" section, one per security and day.
    Empty when the Flex query has no Open Positions section. Options, bonds (priced in % of face), FX and cash are left out."""
    root = ET.fromstring(xml_text)
    out: dict = {}
    for el in root.iter("OpenPosition"):
        if _s(el, "levelOfDetail").upper() == "LOT":
            continue
        if _s(el, "assetCategory").upper() not in ("STK", "FUND", "ETF", ""):
            continue
        price = _f(el, "markPrice", 0.0)
        day = _parse_ib_date(_s(el, "reportDate"))
        if price <= 0 or not day:
            continue
        rec = {"symbol": _s(el, "symbol"), "isin": _s(el, "isin"), "name": _s(el, "description"),
               "exchange": _s(el, "listingExchange"), "currency": _s(el, "currency"), "price": price, "date": day}
        out[(rec["isin"] or rec["symbol"], day)] = rec
    return list(out.values())


def save_reference_prices(xml_text: str) -> int:
    """Store IB's closing prices from the Flex XML in Broker_Prices, matched to securities by the saved
    Interactive Brokers mapping, then ISIN. Returns how many were stored; unmatched positions are skipped."""
    recs = parse_open_positions(xml_text)
    if not recs:
        return 0
    from database.connection import get_connection as _get_conn
    from database.queries import get_security_mappings as _get_map
    mappings = _get_map("Interactive Brokers")
    conn = _get_conn()
    saved = 0
    try:
        cur = conn.cursor()
        for r in recs:
            sec_id = mappings.get(r["isin"]) or mappings.get(r["name"])
            if not sec_id and r["isin"]:
                cur.execute("SELECT Securities_Id FROM Securities WHERE ISIN = %s ORDER BY Is_Active DESC LIMIT 1", (r["isin"],))
                row = cur.fetchone()
                sec_id = row[0] if row else None
            if not sec_id:
                continue
            cur.execute("""
                INSERT INTO Broker_Prices (Securities_Id, Source, Price_Date, Price, Currency, Exchange, Symbol)
                VALUES (%s, 'ib', %s, %s, %s, %s, %s)
                ON CONFLICT (Securities_Id, Source, Price_Date) DO UPDATE
                SET Price = EXCLUDED.Price, Currency = EXCLUDED.Currency, Exchange = EXCLUDED.Exchange,
                    Symbol = EXCLUDED.Symbol, Saved_At = NOW()""",
                (int(sec_id), r["date"], r["price"], r["currency"] or None, r["exchange"] or None, r["symbol"] or None))
            saved += 1
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return saved


# ---------------------------------------------------------------------------
# Preview helpers (return DataFrames for the UI review table)
# ---------------------------------------------------------------------------

def investments_preview_df(records: list) -> "pd.DataFrame":       # noqa: F821
    import pandas as pd
    if not records:
        return pd.DataFrame()
    df = pd.DataFrame(records)
    cols = ["date", "action", "symbol", "name", "quantity",
            "price", "total_eur", "currency", "commission",
            "asset_category", "desc"]
    return df[[c for c in cols if c in df.columns]].copy()


def transactions_preview_df(records: list) -> "pd.DataFrame":      # noqa: F821
    import pandas as pd
    if not records:
        return pd.DataFrame()
    df = pd.DataFrame(records)
    return df[["date", "description", "amount", "currency"]].copy()


# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------

def _sec_type(asset_category: str) -> str:
    return _ASSET_TO_SECTYPE.get(asset_category.upper(), "Stock")


def _get_or_create_security(cur, symbol: str, name: str,
                             currency: str, asset_category: str,
                             isin: str = "",
                             _cached_mappings: dict | None = None) -> tuple[int, str]:
    """Return (securities_id, match_type).

    Match priority:
      0. Saved mapping in import_security_mappings (user-defined override,
         keyed by ISIN when present, otherwise by security name)
      1. ISIN  — most reliable; IB always includes it for equities/ETFs
      2. Exact name match
      3. Create new security

    Pass *_cached_mappings* (from ``get_security_mappings("Interactive Brokers")``)
    to avoid a DB round-trip per record when importing many records in a loop.
    """
    # 0. Saved mapping
    if _cached_mappings is None:
        from database.queries import get_security_mappings as _get_map
        _cached_mappings = _get_map("Interactive Brokers")
    _map_key = isin if isin else name
    if _map_key and _map_key in _cached_mappings:
        sec_id = _cached_mappings[_map_key]
        cur.execute(
            "SELECT Securities_Name FROM Securities WHERE Securities_Id = %s",
            (sec_id,),
        )
        row = cur.fetchone()
        return sec_id, f"mapped:{row[0] if row else _map_key}"

    # 1. ISIN match
    if isin:
        cur.execute(
            "SELECT Securities_Id, Securities_Name FROM Securities "
            "WHERE ISIN = %s LIMIT 1",
            (isin,),
        )
        row = cur.fetchone()
        if row:
            return row[0], f"isin:{row[1]}"

    # 2. Exact name match
    cur.execute(
        "SELECT Securities_Id FROM Securities WHERE Securities_Name = %s LIMIT 1",
        (name,),
    )
    row = cur.fetchone()
    if row:
        return row[0], "name"

    # 3. Create
    sec_type = _sec_type(asset_category)
    ticker   = symbol or name[:30]
    cur.execute(
        """INSERT INTO Securities
               (Ticker, Securities_Name, Securities_Type, Currencies_Id, ISIN)
           VALUES (%s, %s, %s,
                  (SELECT Currencies_Id FROM Currencies
                   WHERE Currencies_ShortName = %s LIMIT 1),
                  %s)
           RETURNING Securities_Id""",
        (ticker, name, sec_type, currency or "EUR", isin or None),
    )
    return cur.fetchone()[0], "new"


def _inv_exists(cur, acc_id: int, desc: str) -> bool:
    cur.execute(
        "SELECT 1 FROM Investments WHERE Accounts_Id = %s AND Description = %s LIMIT 1",
        (acc_id, desc),
    )
    return cur.fetchone() is not None


def _tx_exists(cur, acc_id: int, desc: str) -> bool:
    cur.execute(
        "SELECT 1 FROM Transactions WHERE Accounts_Id = %s AND Description = %s LIMIT 1",
        (acc_id, desc),
    )
    return cur.fetchone() is not None


# ---------------------------------------------------------------------------
# Pre-import reconciliation helpers (read-only — used by the UI preview)
# ---------------------------------------------------------------------------

def check_existing_records(
    inv_records: list, tx_records: list, account_id: int,
    cash_account_id: int | None = None,
) -> tuple[set, set]:
    """Return (existing_inv_descs, existing_tx_descs) — description keys that
    already exist in the DB.

    Investment dedup is intentionally checked across ALL accounts because IB
    order IDs / cash-tx keys are globally unique — the same record can't be
    imported twice regardless of which account is selected in the UI.

    Transaction dedup is scoped to the target cash account.
    """
    from database.connection import get_connection as _get_conn
    conn = _get_conn()
    cur  = conn.cursor()
    try:
        existing_inv: set[str] = set()
        existing_tx:  set[str] = set()

        inv_descs = [r["desc"] for r in inv_records]
        if inv_descs:
            placeholders = ",".join(["%s"] * len(inv_descs))
            # No Accounts_Id filter — IB order IDs are globally unique
            cur.execute(
                f"SELECT Description FROM Investments WHERE Description IN ({placeholders})",
                inv_descs,
            )
            existing_inv = {row[0] for row in cur.fetchall()}

        tx_check_id = cash_account_id if cash_account_id else account_id
        tx_descs = [r["desc"] for r in tx_records]
        if tx_descs:
            placeholders = ",".join(["%s"] * len(tx_descs))
            cur.execute(
                f"SELECT Description FROM Transactions "
                f"WHERE Accounts_Id = %s AND Description IN ({placeholders})",
                [tx_check_id] + tx_descs,
            )
            existing_tx = {row[0] for row in cur.fetchall()}

        # A fee now booked as an investment expense that an earlier import booked as a Cash Transaction (same key) is already in — importing it
        # again would count it twice (and its linked cash side too).
        legacy = [r["desc"] for r in inv_records if r.get("legacy_cash_desc")]
        if legacy:
            placeholders = ",".join(["%s"] * len(legacy))
            cur.execute(f"SELECT Description FROM Transactions WHERE Accounts_Id = %s AND Description IN ({placeholders})", [tx_check_id] + legacy)
            existing_inv |= {row[0] for row in cur.fetchall()}

        return existing_inv, existing_tx
    finally:
        cur.close()
        conn.close()


def check_fuzzy_duplicates(
    inv_records: list, tx_records: list, account_id: int,
    cash_account_id: int | None = None,
) -> tuple[set, set]:
    """Secondary duplicate detection using date + action + quantity/amount.

    Catches records that already exist with a *different* description key —
    e.g. manually entered or imported from a bank statement with description
    "Transfer Money" instead of the IB dedup key format.

    Returns (fuzzy_inv_descs, fuzzy_tx_descs) — desc keys of records whose
    content appears to already be in the DB.
    """
    from database.connection import get_connection as _get_conn
    conn = _get_conn()
    cur  = conn.cursor()
    fuzzy_inv: set[str] = set()
    fuzzy_tx:  set[str] = set()
    try:
        for rec in inv_records:
            cur.execute(
                """SELECT 1 FROM Investments
                   WHERE Date            = %s
                     AND Action::text    ILIKE %s
                     AND ABS(Quantity - %s) < 0.001
                   LIMIT 1""",
                (rec["date"], rec["action"], rec["quantity"]),
            )
            if cur.fetchone():
                fuzzy_inv.add(rec["desc"])

        tx_check_id = cash_account_id if cash_account_id else account_id
        for rec in tx_records:
            cur.execute(
                """SELECT 1 FROM Transactions
                   WHERE Accounts_Id          = %s
                     AND Date                 = %s
                     AND ABS(Total_Amount - %s) < 0.01
                   LIMIT 1""",
                (tx_check_id, rec["date"], rec["amount"]),
            )
            if cur.fetchone():
                fuzzy_tx.add(rec["desc"])

        return fuzzy_inv, fuzzy_tx
    finally:
        cur.close()
        conn.close()


def preview_security_matches(inv_records: list) -> dict[str, tuple[int | None, str]]:
    """Return {isin_or_name → (securities_id | None, match_type)} for each
    unique security in *inv_records*.

    match_type: 'mapped:<name>' | 'isin:<name>' | 'name' | 'new'
    Used by the UI to show which securities will be reused vs created.
    """
    from database.connection import get_connection as _get_conn
    from database.queries import get_security_mappings as _get_map
    conn = _get_conn()
    cur  = conn.cursor()
    result: dict[str, tuple[int | None, str]] = {}

    # Load user-defined mappings once
    saved_mappings = _get_map("Interactive Brokers")   # {isin_or_name → sec_id}

    try:
        seen: set[str] = set()
        for rec in inv_records:
            isin   = rec.get("isin", "") or ""
            name   = rec.get("name", "") or ""
            key    = isin if isin else name
            if key in seen:
                continue
            seen.add(key)

            # 0. Saved mapping
            if key in saved_mappings:
                sec_id = saved_mappings[key]
                cur.execute(
                    "SELECT Securities_Name FROM Securities WHERE Securities_Id = %s",
                    (sec_id,),
                )
                row = cur.fetchone()
                result[key] = (sec_id, f"mapped:{row[0] if row else key}")
                continue

            # 1. Try ISIN
            if isin:
                cur.execute(
                    "SELECT Securities_Id, Securities_Name FROM Securities "
                    "WHERE ISIN = %s LIMIT 1", (isin,),
                )
                row = cur.fetchone()
                if row:
                    result[key] = (row[0], f"isin:{row[1]}")
                    continue

            # 2. Try name
            if name:
                cur.execute(
                    "SELECT Securities_Id FROM Securities "
                    "WHERE Securities_Name = %s LIMIT 1", (name,),
                )
                row = cur.fetchone()
                if row:
                    result[key] = (row[0], "name")
                    continue

            result[key] = (None, "new")
    finally:
        cur.close()
        conn.close()
    return result


def _quantity_held_as_of(cur, account_id: int, securities_id: int, as_of_date) -> float:
    """Net signed quantity held in (account_id, securities_id) as of as_of_date
    (inclusive). Used to give a Dividend row its real per-share basis instead
    of a placeholder quantity of 1 — sees this same transaction's own
    already-executed (not yet committed) INSERTs too, which is why this must
    be called after Trades have been inserted (see run_import: trade_records
    always precede cash-derived records in inv_records, so by the time a
    Dividend row is processed, every trade dated on/before it — from this
    import or a previous one — is already visible to this query)."""
    cur.execute("""
        SELECT COALESCE(SUM(
            CASE WHEN Action IN ('Buy', 'Reinvest', 'ShrIn') THEN Quantity
                 WHEN Action IN ('Sell', 'ShrOut') THEN -Quantity
                 ELSE 0 END
        ), 0)
        FROM Investments
        WHERE Accounts_Id = %s AND Securities_Id = %s AND Date <= %s
    """, (account_id, securities_id, as_of_date))
    return float(cur.fetchone()[0] or 0)


def run_import(
    inv_records: list,
    tx_records:  list,
    account_id:  int,
    cash_account_id: int | None = None,
    replace_mode: bool = False,
    progress_cb=None,
) -> dict:
    """Insert parsed IB records into the database."""
    from database.connection import get_connection
    from database.crud import update_holdings, update_accounts_balances, update_investment_balances

    conn = get_connection()
    cur  = conn.cursor()
    counts = {
        "investments": 0, "investments_skip": 0,
        "transactions": 0, "transactions_skip": 0,
    }

    try:
        tx_dest_id = cash_account_id if cash_account_id else account_id
        if replace_mode:
            cur.execute("DELETE FROM Investments WHERE Accounts_Id = %s AND Description LIKE %s",
                        (account_id, f"{_IB_PREFIX}%"))
            # Always clean the margin account (handles prior imports without a cash account)
            cur.execute("DELETE FROM Transactions WHERE Accounts_Id = %s AND Description LIKE %s",
                        (account_id, f"IB %"))
            # Also clean the cash account when configured separately
            if cash_account_id and cash_account_id != account_id:
                cur.execute("DELETE FROM Transactions WHERE Accounts_Id = %s AND Description LIKE %s",
                            (cash_account_id, f"IB %"))

        total = len(inv_records) + len(tx_records)
        done  = 0

        # Load user-defined security mappings once to avoid a DB call per record
        from database.queries import get_security_mappings as _get_sec_map
        _ib_mappings = _get_sec_map("Interactive Brokers")

        for rec in inv_records:
            sec_id, _match = _get_or_create_security(
                cur, rec["symbol"], rec["name"],
                rec.get("currency", "EUR"), rec.get("asset_category", "STK"),
                isin=rec.get("isin", ""),
                _cached_mappings=_ib_mappings,
            )
            if not replace_mode and (_inv_exists(cur, account_id, rec["desc"])
                                     or (rec.get("legacy_cash_desc") and _tx_exists(cur, tx_dest_id, rec["legacy_cash_desc"]))):
                counts["investments_skip"] += 1
            else:
                # IB supplies fxRateToBase (sec_cur → acc_cur) directly in the record.
                _ib_fx       = float(rec.get("fx_rate") or 1.0)
                _ib_sec_amt  = (round(rec["total_eur"] / _ib_fx, 18)
                                if _ib_fx else rec["total_eur"])

                _quantity, _price = rec["quantity"], rec["price"]
                if rec["action"] == "Dividend":
                    # The cash-transaction parser has no notion of how many
                    # shares were actually held — replace its quantity=1
                    # placeholder with the real position size as of the
                    # dividend date, and re-derive a true per-share amount
                    # accordingly. Total_Amount_AccCur (below) is what
                    # actually drives every downstream P&L/cash-flow
                    # calculation for this row — see api/routers/reports.py,
                    # which only falls back to Quantity * Price_Per_Share when
                    # Total_Amount_AccCur is NULL/zero — so this is purely
                    # cosmetic/informational and can't skew any report.
                    _held = _quantity_held_as_of(cur, account_id, sec_id, rec["date"])
                    if _held > 0:
                        _quantity = _held
                        _price = round(rec["total_eur"] / _held, 6)

                cur.execute(
                    """INSERT INTO Investments
                           (Accounts_Id, Securities_Id, Date, Action, Quantity,
                            Price_Per_Share, Commission,
                            Total_Amount_AccCur, Total_Amount_SecCur, FX_Rate,
                            Description, Tax_Amount)
                       VALUES (%s, %s, %s, %s::investments_action, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (account_id, sec_id, rec["date"], rec["action"],
                     _quantity, _price,
                     rec.get("commission") or None,
                     rec["total_eur"], _ib_sec_amt, _ib_fx,
                     rec["desc"], rec.get("tax_amount_eur")),
                )
                counts["investments"] += 1
            done += 1
            if progress_cb and done % 25 == 0:
                progress_cb(done / total)

        for rec in tx_records:
            if not replace_mode and _tx_exists(cur, tx_dest_id, rec["desc"]):
                counts["transactions_skip"] += 1
            else:
                cur.execute(
                    """INSERT INTO Transactions
                           (Accounts_Id, Date, Total_Amount, Description, Cleared)
                       VALUES (%s, %s, %s, %s, TRUE)""",
                    (tx_dest_id, rec["date"], rec["amount"], rec["desc"]),
                )
                counts["transactions"] += 1
            done += 1
            if progress_cb and done % 25 == 0:
                progress_cb(done / total)

        conn.commit()
        update_holdings()
        update_accounts_balances()
        update_investment_balances()

    except Exception:
        conn.rollback()
        raise
    finally:
        cur.close()

    # Auto-create linked cash transactions when the investment account has a
    # configured linked cash account (look up from DB to be authoritative).
    from database.crud import create_linked_cash_transactions_for_unlinked, get_linked_account_id
    _ib_linked = get_linked_account_id(account_id)
    if _ib_linked:
        create_linked_cash_transactions_for_unlinked(account_id, _ib_linked)
        update_accounts_balances(_ib_linked)
        update_investment_balances()

    return counts
