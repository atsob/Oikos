"""Reads a bill, receipt, order or tax statement (a PDF with text in it, or a saved e-mail) to fill in a new transaction or inventory items.

The words come out of the file itself. The local AI says which of them are the shop, the total, the dates and the items; every amount and date it names must
be in the file, or it is left out. When it cannot be reached, the total and the date are found by the words next to them. Nothing is saved here: the user
sees the form filled in and saves it, and is told when the register already has a payment of that amount."""
import email
import email.policy
import html
import io
import json
import logging
import re
from datetime import date, timedelta

from ai.import_suggest import fold

log = logging.getLogger(__name__)

MAX_PAGES, MAX_CHARS = 12, 3600            # what fits in the local model's window together with its answer; Greek takes about twice the room of English


class CannotRead(ValueError):
    pass


def text_of(name: str, data: bytes) -> str:
    if data[:5] == b"%PDF-":
        import pdfplumber
        try:
            with pdfplumber.open(io.BytesIO(data)) as pdf:
                text = "\n".join((p.extract_text() or "") for p in pdf.pages[:MAX_PAGES])
        except Exception as e:
            log.info("Read a document: the PDF could not be opened (%s).", type(e).__name__)
            raise CannotRead("This PDF could not be opened. It may be damaged or have a password.")
        if len(re.sub(r"\W", "", text)) < 20:
            raise CannotRead("This PDF is a scan: a picture without text, which Oikos cannot read. You can still attach it.")
        return text
    if str(name).lower().endswith(".eml"):
        mail = email.message_from_bytes(data, policy=email.policy.default)
        part = mail.get_body(preferencelist=("plain", "html"))
        body = part.get_content() if part else ""
        if part and part.get_content_type() == "text/html":
            body = re.sub(r"(?is)<(style|script|head).*?</\1>", " ", body)
            body = html.unescape(re.sub(r"<[^>]+>", " ", re.sub(r"(?i)<(br|/p|/tr|/div|/li|/h\d)[^>]*>", "\n", body)))
        text = f"From: {mail.get('from', '')}\nSubject: {mail.get('subject', '')}\nDate: {mail.get('date', '')}\n{body}"
        if len(text) > 60:
            return text
    raise CannotRead("Oikos can read a PDF or a saved e-mail (.eml). A photo can be attached, but not read.")


# ── Amounts and dates as they are written ─────────────────────────────────────

_AMOUNT = re.compile(r"(?<![\d.,/-])(\d{1,3}(?:[.,\u00a0\u202f]\d{3})+[.,]\d{2}|\d+[.,]\d{2})(?![\d/]|[.,]\d)")     # "4 324.069,35": the 4 is another column
_WHOLE = re.compile(r"(?:€|EUR|USD|GBP|\$|£)[^\S\n]?(\d{1,3}(?:[.,]\d{3})+|\d{1,6})(?![\d.,]*\d)|(?<![\d.,])(\d{1,3}(?:[.,]\d{3})+|\d{1,6})[^\S\n]?(?:€|EUR\b|ΕΥΡΩ\b)(?![^\S\n]?\d)", re.I)
_MONEY = re.compile(r"€|\$|£|\b(?:EUR|USD|GBP|EURO|ΕΥΡΩ)\b", re.I)
_MONTHS = {fold(m)[:3]: i + 1 for names in ("January February March April May June July August September October November December",
                                            "Ιανουαρίου Φεβρουαρίου Μαρτίου Απριλίου Μαΐου Ιουνίου Ιουλίου Αυγούστου Σεπτεμβρίου Οκτωβρίου Νοεμβρίου Δεκεμβρίου") for i, m in enumerate(names.split())}
_DATE = re.compile(r"(?<!\d)(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})|(\d{1,2})(?:st|nd|rd|th|ης|η)?\s+([^\W\d_]{3,12})\.?,?\s+(\d{4})|([^\W\d_]{3,12})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))(?!\d)")


def number(s) -> float | None:
    s = re.sub(r"[^\d.,-]", "", str(s))
    if not re.search(r"\d", s):
        return None
    if re.search(r"[.,]\d{1,2}$", s):
        k = max(s.rfind("."), s.rfind(","))
        s = re.sub(r"[.,]", "", s[:k]) + "." + s[k + 1:]
    else:
        s = re.sub(r"[.,]", "", s)
    try:
        return float(s)
    except ValueError:
        return None


def amounts(text: str) -> list[float]:
    return [v for m in _AMOUNT.finditer(text) if (v := number(m[1]))] + [v for m in _WHOLE.finditer(text) if (v := number(m[1] or m[2]))]


def dates(text: str) -> list[date]:
    out = []
    for m in _DATE.finditer(text):
        g = m.groups()
        try:
            if g[0]:
                d = date(int(g[0]), int(g[1]), int(g[2]))
            elif g[3]:
                y = int(g[5])
                d = date(y + 2000 if y < 100 else y, int(g[4]), int(g[3]))
            else:
                word, day, y = (g[7], g[6], g[8]) if g[6] else (g[9], g[10], g[11])
                d = date(int(y), _MONTHS[fold(word)[:3]], int(day))
        except (ValueError, KeyError):
            continue
        if 1990 <= d.year <= date.today().year + 2:
            out.append(d)
    return out


_TOTAL = [fold(w) for w in ("πληρωτέο", "ποσό πληρωμής", "συνολικό ποσό", "γενικό σύνολο", "τελικό σύνολο", "grand total", "order total", "total due", "amount due", "total paid", "amount paid", "to pay", "σύνολο", "total")]
_WEAK = _TOTAL[-2:]                         # also the sum of a column: the AI's total goes before it
_PART = [fold(w) for w in ("μέχρι", "δόση", "δόσεις", "δόσεων", "instalment", "installment")]     # "ΠΛΗΡΩΤΕΟ ΜΕΧΡΙ 29.01": one of several instalments
_NOT_TOTAL = [fold(w) for w in ("subtotal", "sub-total", "υποσύνολο", "μερικό σύνολο", "φπα", "vat", "discount", "έκπτωση")]


def _first(text: str) -> float | None:
    m = min((x for x in (_AMOUNT.search(text), _WHOLE.search(text)) if x), key=lambda x: x.start(), default=None)
    return number(m[0]) if m else None


def total_by_words(text: str) -> tuple[float | None, bool]:
    """(the amount beside, or just below, the strongest word for a total, whether that word is a sure one)."""
    lines = [line for line in text.split("\n") if line.strip()]
    folded = [fold(line) for line in lines]
    for word in _TOTAL:
        for k, line in enumerate(folded):
            if word in line and not any(w in line for w in _NOT_TOTAL if w not in word) and not any(w in line.split(word)[1][:12] for w in _PART):
                # the first amount after the word: "in total €944.32, in 12 instalments of €78.69"
                found = _first(lines[k][line.index(word):]) or _first(lines[k]) or (_first(lines[k + 1]) if k + 1 < len(lines) else None)
                if found:
                    return found, word not in _WEAK
    return None, False


_NOT_ITEM = _NOT_TOTAL + [fold(w) for w in ("μετρητά", "ρέστα", "κάρτα", "σύνολο", "μεταφορικά", "total", "cash", "change due", "shipping", "delivery")]


def instalments(text: str) -> dict | None:
    """Three or more amounts with a date each, that together are another amount of the document: {total, count, amount, first}. It proves the total,
    whatever the words and tables around it."""
    parts = []
    for line in text.split("\n"):
        found, m = _AMOUNT.findall(line), _DATE.search(line)
        if found and m and (day := dates(m[0])):
            after = _AMOUNT.findall(line[m.end():])
            parts.append((number(after[0] if after else found[-1]), day[0]))
    # the amount most of them have (the last one differs by the cents left over)
    middle = sorted(v for v, _ in parts)[len(parts) // 2] if len(parts) >= 3 else 0
    parts = [(v, d) for v, d in parts if middle and abs(v - middle) <= 0.05 * middle]
    total = round(sum(v for v, _ in parts), 2)
    if len(parts) < 3 or len({d for _, d in parts}) < len(parts) or not any(abs(a - total) < 0.005 for a in amounts(text)):
        return None
    return {"total": total, "count": len(parts), "amount": parts[0][0], "first": min(d for _, d in parts).isoformat()}


# ── The AI ────────────────────────────────────────────────────────────────────

_ASK = """Below is the text of a bill, receipt, order or tax statement. Read it and answer with JSON only:
{{"kind": "bill|receipt|order|tax|other", "shop": "the company or authority that is paid", "date": "issue or order date", "due": "last day to pay, or null", "total": "the full amount to pay", "currency": "EUR",
"number": "invoice or order number, or null", "about": "what it is for, in at most 6 English words", "items": [{{"name": "product", "quantity": 1, "price": "price of the line"}}]}}

Copy names, dates and amounts exactly as they are written. Use null for what is not there. "items" are only products or services bought, never totals, VAT, shipping or discounts, at most 12; give [] for a tax or utility bill.

TEXT:
{text}

JSON:"""


def shorten(text: str) -> str:
    """The start of a long text, then its lines with an amount or a date."""
    text = re.sub(r"[ \t]+", " ", re.sub(r"\n\s*\n+", "\n", text)).strip()
    if len(text) <= MAX_CHARS:
        return text
    head, out = text[:MAX_CHARS // 2], []
    room = MAX_CHARS - len(head)
    for line in text[len(head):].split("\n"):
        if (amounts(line) or dates(line)) and len(line) < 200 and room > len(line):
            out.append(line)
            room -= len(line) + 1
    return head + "\n" + "\n".join(out)


def ask_ai(text: str) -> dict:
    from ai.llm import init_llm
    try:
        got = init_llm(num_predict=700, timeout=240).invoke(_ASK.format(text=shorten(text)))
        found = re.search(r"\{.*\}", str(getattr(got, "content", got)), re.S)
        out = json.loads(found[0]) if found else {}
        return out if isinstance(out, dict) else {}
    except Exception as e:
        log.info("Read a document: no usable answer from the AI (%s).", type(e).__name__)
        return {}


def checked(said: dict, text: str) -> dict:
    """What the AI said, without anything that is not in the text."""
    there, days, folded = amounts(text), dates(text), re.sub(r"\W+", " ", fold(text))
    money = lambda v: (n if (n := number(v)) and any(abs(n - a) < 0.005 for a in there) else None) if v is not None else None
    day = lambda v: next((d for d in dates(str(v or "")) if d in days), None)

    def words(v, share: float) -> str | None:
        v = re.sub(r"\s+", " ", str(v or "")).strip()
        parts = [w for w in re.sub(r"\W+", " ", fold(v)).split() if len(w) > 1]
        return v[:200] if parts and sum(w in folded for w in parts) >= share * len(parts) else None

    kind = said.get("kind") if said.get("kind") in ("bill", "receipt", "order", "tax") else "other"
    items = []
    for i in said.get("items") if isinstance(said.get("items"), list) and kind not in ("bill", "tax") else []:
        if isinstance(i, dict) and (name := words(i.get("name"), 0.7)) and not any(w in fold(name) for w in _NOT_ITEM):
            q = number(i.get("quantity"))
            items.append({"name": name, "quantity": int(q) if q and 1 <= q <= 99 else 1, "price": money(i.get("price"))})
    ccy = str(said.get("currency") or "").upper()
    by_words, sure = total_by_words(text)
    total = money(said.get("total"))
    if by_words is None or (total and not sure):
        by_words, total = total, by_words
    plan = instalments(text)
    if plan:
        by_words, total = plan["total"], None
    elif not _MONEY.search(text) and total_by_words(text)[0] is None:       # a statement of what one owns: its numbers are square metres
        by_words, total, there = None, None, []
    issued, due = day(said.get("date")), day(said.get("due"))
    if not issued:
        issued = next((d for d in days if d <= date.today()), None)
    return {"kind": kind, "shop": words(said.get("shop"), 0.7),
            "date": issued.isoformat() if issued else None, "due": due.isoformat() if due and due != issued else None,
            "total": by_words or total, "other_total": total if by_words and total and abs(total - by_words) > 0.005 else None,
            "instalments": plan, "amounts": sorted({a for a in there if a >= 1}, reverse=True)[:40],
            "currency": ccy if re.fullmatch(r"[A-Z]{3}", ccy) and (ccy in text.upper() or {"EUR": "€", "USD": "$", "GBP": "£"}.get(ccy, "\0") in text) else "EUR",
            "number": words(said.get("number"), 1), "about": re.sub(r"\s+", " ", str(said.get("about") or "")).strip()[:80] or None, "items": items[:12]}


def _payee(cur, shop: str) -> dict | None:
    from ai.import_suggest import load_history, plain
    history = load_history(cur)
    text = plain(shop)
    name = history._named(text)
    if not name:                                            # "ACME ELECTRONICS S.A." is "Acme"
        first = text.split()[0] if text else ""
        if len(first) >= 4:
            named = {p for n, p in history.names.items() if n.split()[0] == first}
            name = named.pop() if len(named) == 1 else None
    if not name:
        return None
    cur.execute("SELECT Payees_Id FROM Payees WHERE Payees_Name = %s", (name,))
    row = cur.fetchone()
    return {"id": row[0], "name": name, "category_id": history.usual_category(name, False)} if row else None


def _already(cur, total: float, issued: str | None) -> list[dict]:
    """Payments of that amount around the document's date: probably this very one."""
    day = date.fromisoformat(issued) if issued else date.today()
    cur.execute("""SELECT t.Transactions_Id AS id, t.Date::text AS date, t.Accounts_Id AS accounts_id, a.Accounts_Name AS account, COALESCE(p.Payees_Name, t.Description) AS payee, t.Description AS description,
                          t.Total_Amount::float8 AS amount, (SELECT COUNT(*) FROM Attachments f WHERE f.Transactions_Id = t.Transactions_Id) AS files
                   FROM Transactions t JOIN Accounts a ON a.Accounts_Id = t.Accounts_Id LEFT JOIN Payees p ON p.Payees_Id = t.Payees_Id
                   WHERE ABS(t.Total_Amount + %s) < 0.005 AND t.Date BETWEEN %s AND %s ORDER BY ABS(t.Date - %s::date), t.Transactions_Id LIMIT 5""",
                (total, day - timedelta(days=7), day + timedelta(days=60), day))
    return [dict(zip([c[0] for c in cur.description], r)) for r in cur.fetchall()]


def read(name: str, data: bytes) -> dict:
    from database.connection import get_db
    text = text_of(name, data)
    said = ask_ai(text)
    out = checked(said, text)
    with get_db() as conn, conn.cursor() as cur:
        out["payee"] = _payee(cur, out["shop"]) if out["shop"] else None
        out["already"] = [t for v in (out["total"], out["other_total"]) if v for t in _already(cur, v, out["date"])]
    return {**out, "ai": bool(said)}
