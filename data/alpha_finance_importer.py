"""Alpha Finance (ATHEX): the order confirmation PDF (Συγκεντρωτική Επιβεβαίωση Εκτέλεσης Εντολών).

One confirmation per side (Αγορά / Πώληση) and day, usually a page each. It lists the trades at their own value and, once for all of them, the charges: exchange, clearing and
transfer, commission, and the sales tax. Each charge is split over the trades of its own confirmation in proportion to their value, to the cent, with the cents left by the
rounding given to the largest remainders, so the parts add up to the confirmation. A trade's four parts together are its commission in Oikos: the total is what was really paid
(a buy) or received (a sale). Nothing is taken from a PDF whose own totals do not add up.

The PDF names a security only by the broker's short name, with no ISIN or ticker: see resolve_securities().
"""
from __future__ import annotations

import io
import re
import unicodedata
from datetime import datetime
from decimal import Decimal, ROUND_FLOOR
from difflib import SequenceMatcher

SOURCE = "Alpha Finance"
PREFIX = "AFIN|"
_CENT = Decimal("0.01")

# the PDF mixes Greek and Latin letters that look the same (XΑ-XΑK): both are brought to the Latin one before anything is compared
_LOOKALIKE = str.maketrans("ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ", "ABEZHIKMNOPTYX")


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFD", s or "")
    return "".join(c for c in s if not unicodedata.combining(c)).upper().translate(_LOOKALIKE)


_NUM = r"-?\d{1,3}(?:\.\d{3})*(?:,\d+)?|-?\d+(?:,\d+)?"
_TRADE = re.compile(rf"^(?P<name>.+?)\s+(?P<qty>{_NUM})\s+(?P<kind>[^\W\d_]{{3}})\s+(?:(?P<otype>[^\W\d_]{{2}})\s+)?(?P<price>{_NUM})\s+(?P<cur>[A-Z]{{3}})\s+(?P<value>{_NUM})\s+(?P<time>\d\d:\d\d:\d\d)$")
_CHARGES = {"exchange": _fold("Έξοδα Χρηματιστηρίου"), "clearing": _fold("Έξοδα Εκκαθαρίσεως"), "commission": _fold("Προμήθεια"), "tax": _fold("Φόρος")}
_GROSS, _FINAL = _fold("Σύνολο Αξίας Συναλλαγών"), _fold("Τελική Αξία")
_TITLE, _DATE, _NATURE = _fold("ΕΠΙΒΕΒΑΙΩΣΗ ΕΚΤΕΛΕΣΗΣ ΕΝΤΟΛΩΝ"), _fold("Ημερομηνία Συναλλαγών"), _fold("Φύση Εντολής")
_BUY, _SELL = _fold("ΑΓΟΡΑ"), _fold("ΠΩΛΗΣΗ")


def _dec(s: str) -> Decimal:
    return Decimal(s.replace(".", "").replace(",", "."))


def split_charge(total: Decimal, values: list[Decimal]) -> list[Decimal]:
    """`total` over `values` in proportion, in whole cents that add up to it exactly."""
    whole = sum(values)
    if not whole:
        raise ValueError("The trades have no value to split the charges by.")
    exact = [total * v / whole for v in values]
    out = [e.quantize(_CENT, rounding=ROUND_FLOOR) for e in exact]
    left = int((total - sum(out)) / _CENT)
    for i in sorted(range(len(values)), key=lambda i: (exact[i] - out[i], values[i]), reverse=True)[:left]:
        out[i] += _CENT
    return out


def _finish(c: dict) -> dict:
    """Check a confirmation against its own totals and split its charges."""
    where = f"Confirmation {c['no']}"
    missing = [n for n, k in (("trade date", "date"), ("side (Αγορά / Πώληση)", "action"), ("total value", "gross"), ("final value", "final")) if c.get(k) is None]
    missing += [f"{k} charge" for k in _CHARGES if k not in c["charges"]]
    if not c["trades"]:
        missing.append("trades")
    if missing:
        raise ValueError(f"{where}: could not read {', '.join(missing)}. Nothing was taken from this file.")
    values = [t["value"] for t in c["trades"]]
    if sum(values) != c["gross"]:
        raise ValueError(f"{where}: the trades read add up to {sum(values)}, the confirmation says {c['gross']}. Nothing was taken from this file.")
    charges = sum(c["charges"].values())
    if (c["gross"] + charges if c["action"] == "Buy" else c["gross"] - charges) != c["final"]:
        raise ValueError(f"{where}: total value and charges do not give the final value {c['final']}. Nothing was taken from this file.")
    for t in c["trades"]:
        if t["currency"] != "EUR":
            raise ValueError(f"{where}: {t['name']} is in {t['currency']}; only trades in EUR can be imported.")
        if abs(t["quantity"] * t["price"] - t["value"]) > t["quantity"] * Decimal("0.0001") + _CENT:
            raise ValueError(f"{where}: {t['name']}: quantity × price is not its value (a bond?). Enter it by hand.")
    for name, total in c["charges"].items():
        for t, part in zip(c["trades"], split_charge(total, values)):
            t.setdefault("charges", {})[name] = part
    return c


def parse_text(pages: list[str]) -> list[dict]:
    """The confirmations in the text of the PDF's pages. One that runs over several pages is put together by its number."""
    docs: dict[str, dict] = {}
    cur = None
    for page in pages:
        for line in (page or "").split("\n"):
            line, f = line.strip(), _fold(line.strip())
            if _TITLE in f:
                m = re.search(r"/\s*(\d+)\s*$", line)
                if not m:
                    raise ValueError("Could not read the confirmation's number.")
                cur = docs.setdefault(m.group(1), {"no": m.group(1), "trades": [], "charges": {}, "date": None, "action": None, "gross": None, "final": None})
                continue
            if cur is None:
                continue
            if _DATE in f and (m := re.search(r"(\d\d/\d\d/\d{4})", line)):
                cur["date"] = datetime.strptime(m.group(1), "%d/%m/%Y").date()
            if _NATURE in f:
                side = f.split(_NATURE, 1)[1]
                cur["action"] = "Sell" if _SELL in side else "Buy" if _BUY in side else None
            if m := _TRADE.match(line):
                cur["trades"].append({"name": m["name"].strip(), "quantity": _dec(m["qty"]), "price": _dec(m["price"]), "currency": m["cur"], "value": _dec(m["value"]), "time": m["time"]})
                continue
            if m := re.search(rf"\s({_NUM})$", line):
                amount = _dec(m.group(1))
                if _GROSS in f:
                    cur["gross"] = amount
                elif _FINAL in f:
                    cur["final"] = amount
                else:
                    for k, label in _CHARGES.items():
                        if f.lstrip("'΄’ ").startswith(label):
                            cur["charges"][k] = amount
    if not docs:
        raise ValueError("This is not an Alpha Finance order confirmation (Συγκεντρωτική Επιβεβαίωση Εκτέλεσης Εντολών).")
    return [_finish(d) for d in docs.values()]


def parse_pdf(file_bytes: bytes) -> list[dict]:
    import pdfplumber
    with pdfplumber.open(io.BytesIO(file_bytes)) as pdf:
        return parse_text([p.extract_text() or "" for p in pdf.pages])


def build_records(docs: list[dict]) -> list[dict]:
    """One investment record per trade, in the shape the preview and the broker review use. total_eur is after charges."""
    out = []
    for d in docs:
        for n, t in enumerate(d["trades"], 1):
            fee = sum(t["charges"].values())
            net = t["value"] + fee if d["action"] == "Buy" else t["value"] - fee
            out.append({
                "desc": f"{PREFIX}{d['no']}|{n}|{t['name']}", "confirmation": d["no"], "date": d["date"].isoformat(), "time": t["time"], "action": d["action"],
                "name": t["name"], "symbol": t["name"], "quantity": float(t["quantity"]), "price": float(t["price"]), "value": float(t["value"]),
                "charges": {k: float(v) for k, v in t["charges"].items()}, "commission": float(fee), "total_eur": float(net), "currency": "EUR", "fx_rate": 1,
            })
    return out


# ── which security a name is ─────────────────────────────────────────────────────────────────────

_NOISE = {"KO", "KA", "PO", "SA", "AE", "AG", "PLC", "NV", "THE", "AND", "OF", "SIMMETOCHON", "SYMMETOCHON", "HOLDINGS", "OMILOS", "GROUP"}
_GREEK = [("ΝΤ", "D"), ("ΜΠ", "B"), ("ΓΚ", "G"), ("ΟΥ", "OU"), ("ΤΣ", "TS"), ("ΕΥ", "EF"), ("ΑΥ", "AF"), ("Θ", "TH"), ("Χ", "CH"), ("Ψ", "PS"), ("Ξ", "X"), ("Φ", "F"), ("Γ", "G"), ("Δ", "D"), ("Λ", "L"),
          ("Π", "P"), ("Σ", "S"), ("Ω", "O"), ("Β", "V"), ("Η", "I"), ("Ρ", "R"), ("Υ", "Y")]


def _tokens(name: str) -> list[set[str]]:
    """The words of a name, each with the ways it may be written in Latin letters (ΙΝΤΕΑΛ: IDEAL or INTEAL)."""
    s = unicodedata.normalize("NFD", name or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).upper()
    out = []
    for w in re.findall(r"[^\W_]+", s):
        forms = set()
        for pairs in (_GREEK, _GREEK[1:]):
            x = w
            if re.search(r"[Α-Ω]", w) and re.search(r"[ΓΔΘΛΞΠΣΦΨΩ]|^[Α-Ω]+$", w):
                for a, b in pairs:
                    x = x.replace(a, b)
            forms.add(x.translate(_LOOKALIKE).replace("PH", "F").replace("CK", "K").replace("C", "K"))
        if not forms & {n.replace("C", "K") for n in _NOISE} and len(min(forms, key=len)) >= 2:
            out.append(forms)
    return out


def _alike(name: str, candidate: str) -> float:
    """How well every word of the broker's name is found in a security's name (0 to 1); the first word must be."""
    mine, theirs = _tokens(name), _tokens(candidate)
    if not mine or not theirs:
        return 0.0
    best = [max(SequenceMatcher(None, a, b).ratio() for t in theirs for a in w for b in t) for w in mine]
    return 0.0 if best[0] < 0.85 else sum(best) / len(best)


def resolve_securities(records: list[dict], account_id: int) -> None:
    """Give each record its security (securities_id, isin) and how it was found (match):
      saved   chosen before in the importer, or the same name in an earlier confirmation
      trade   a trade already in Oikos on that day: same action, quantity and price
      name    the one security in this account, or listed in Athens, whose name is like it: to be checked by the user
    Nothing is created: a name that is not found is chosen in the preview."""
    from database.connection import get_connection
    from database.queries import get_security_mappings
    saved = get_security_mappings(SOURCE)
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT Description, Securities_Id FROM Investments WHERE Accounts_Id = %s AND Description LIKE %s ORDER BY Investments_Id", (account_id, PREFIX + "%"))
        for desc, sec in cur.fetchall():
            if sec and desc.count("|") >= 3:
                saved.setdefault(desc.split("|", 3)[3], sec)
        cur.execute("""SELECT s.Securities_Id, s.Securities_Name, COALESCE(s.ISIN, '') FROM Securities s
                       WHERE s.Ticker LIKE '%%.AT' OR s.Securities_Id IN (SELECT Securities_Id FROM Investments WHERE Accounts_Id = %s)""", (account_id,))
        local = cur.fetchall()
        for r in records:
            sec, how = saved.get(r["name"]), "saved"
            if not sec:
                cur.execute("""SELECT DISTINCT Securities_Id FROM Investments WHERE Accounts_Id = %s AND Date = %s AND Action::text = %s AND Quantity = %s
                                 AND ABS(Price_Per_Share - %s) <= 0.005 AND Securities_Id IS NOT NULL""", (account_id, r["date"], r["action"], r["quantity"], r["price"]))
                hit = cur.fetchall()
                sec, how = (hit[0][0], "trade") if len(hit) == 1 else (None, None)
            if not sec:
                scored = sorted(((_alike(r["name"], n), i) for i, n, _ in local), reverse=True)[:2]
                if scored and scored[0][0] >= 0.85 and (len(scored) == 1 or scored[0][0] - scored[1][0] >= 0.05):
                    sec, how = scored[0][1], "name"
            r["securities_id"], r["match"] = sec, how
            if sec:
                cur.execute("SELECT Securities_Name, Ticker, COALESCE(ISIN, '') FROM Securities WHERE Securities_Id = %s", (sec,))
                row = cur.fetchone()
                if row is None:                       # a saved choice whose security was deleted since
                    r["securities_id"], r["match"] = None, None
                else:
                    r["security_name"], r["symbol"], r["isin"] = row[0], row[1] or r["name"], row[2]
    finally:
        conn.close()


def existing(records: list[dict], account_id: int) -> dict[str, bool]:
    """{desc: whether its cash side is reconciled} for the records already in Oikos."""
    from database.connection import get_connection
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute("""SELECT i.Description, COALESCE(t.Reconciled, FALSE) FROM Investments i LEFT JOIN Transactions t ON t.Transactions_Id = i.Transactions_Id
                       WHERE i.Accounts_Id = %s AND i.Description = ANY(%s)""", (account_id, [r["desc"] for r in records]))
        return dict(cur.fetchall())
    finally:
        conn.close()


def run_import(records: list[dict], account_id: int, securities: dict[str, int]) -> dict:
    """Add the records not in Oikos yet, each on the security chosen for its name, with its cash side on the linked cash account."""
    from database.connection import get_connection
    from database.crud import create_linked_cash_transactions_for_unlinked, get_linked_account_id, update_accounts_balances, update_holdings, update_investment_balances
    from database.queries import save_security_mappings
    known = existing(records, account_id)
    todo = [r for r in records if r["desc"] not in known]
    unmapped = sorted({r["name"] for r in todo if not securities.get(r["name"])})
    if unmapped:
        raise ValueError(f"Choose the security for: {', '.join(unmapped)}.")
    conn = get_connection()
    try:
        cur = conn.cursor()
        for r in todo:
            cash = -r["total_eur"] if r["action"] == "Buy" else r["total_eur"]
            cur.execute("""INSERT INTO Investments (Accounts_Id, Securities_Id, Date, Action, Quantity, Price_Per_Share, Commission, Total_Amount_AccCur, Total_Amount_SecCur, FX_Rate,
                                                    Description, Booked_Cash_AccCur)
                           VALUES (%s, %s, %s, %s::investments_action, %s, %s, %s, %s, %s, 1, %s, %s)""",
                        (account_id, securities[r["name"]], r["date"], r["action"], r["quantity"], r["price"], r["commission"], r["total_eur"], r["total_eur"], r["desc"], cash))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    save_security_mappings(SOURCE, {r["name"]: securities[r["name"]] for r in todo})
    if todo:
        update_holdings()
        linked = get_linked_account_id(account_id)
        if linked:
            create_linked_cash_transactions_for_unlinked(account_id, linked)
            update_accounts_balances(linked)
        update_investment_balances()
    return {"investments": len(todo), "investments_skip": len(records) - len(todo)}
