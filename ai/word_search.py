"""Cash Register → search in your own words: "restaurants in Pefki last summer over €50" becomes filters, and the filters find the transactions.

Dates, amounts, accounts and the direction are read by rules; every other word is looked for in the payee, description, memo and category. The AI is asked
one thing only: which of the user's categories a word stands for ("restaurants" -> Leisure : Dining Out) when none has it in its name. It never sees a
transaction, and without it the search still works. The filters go back to the screen, which shows them and sends them again without the ones the user took off."""
import calendar
import json
import logging
import re
from datetime import date, timedelta

from ai.import_suggest import fold

log = logging.getLogger(__name__)

# ── When ──────────────────────────────────────────────────────────────────────

_MONTHS = {n[:k].lower(): i for i, n in enumerate(calendar.month_name) if n for k in (3, len(n))} | {"sept": 9}
_SEASONS = {"spring": 3, "summer": 6, "autumn": 9, "fall": 9, "winter": 12}
_M, _S = "|".join(sorted(_MONTHS, key=len, reverse=True)), "|".join(_SEASONS)
_YEAR = r"(?:19|20)\d\d"
_UNIT = (rf"(?:\d{{4}}-\d{{1,2}}-\d{{1,2}}|\d{{1,2}}[/.]\d{{1,2}}[/.]{_YEAR}|(?:\d{{1,2}}(?:st|nd|rd|th)? )?(?:last |this |early |late )?(?:{_M})\b\.?(?: \d{{1,2}}(?:st|nd|rd|th)?,)?(?: (?:of )?{_YEAR})?"
         rf"|(?:last |this |past )?(?:the )?(?:{_S})\b(?: (?:of )?{_YEAR})?|q[1-4](?: {_YEAR})?|(?:last|past|previous) \d{{1,3}} (?:day|week|month|year)s?|(?:last|past|previous|this) (?:week|month|quarter|year)"
         rf"|today|yesterday|{_YEAR}s?)")
_PERIOD = re.compile(rf"(?:\b(?P<how>since|after|before|until|till|up to|from|between|during|in|on|for)\s+(?:the\s+)?)?\b(?P<a>{_UNIT})(?![\d.,]*\d|\w)(?:\s*(?:-|–|to|and|until|till)\s*(?:the\s+)?(?P<b>{_UNIT})(?!\w))?")


def _month_end(y: int, m: int) -> date:
    return date(y, m, calendar.monthrange(y, m)[1])


def _span(y: int, m: int, months: int) -> tuple[date, date]:
    e = y * 12 + m - 1 + months - 1
    return date(y, m, 1), _month_end(e // 12, e % 12 + 1)


def _unit(t: str, today: date) -> tuple[date, date] | None:
    t = t.replace(" of ", " ").replace("the ", "").strip()
    try:
        if m := re.fullmatch(r"(\d{4})-(\d+)-(\d+)", t):
            return (d := date(*map(int, m.groups()))), d
        if m := re.fullmatch(r"(\d+)[/.](\d+)[/.](\d{4})", t):
            return (d := date(int(m[3]), int(m[2]), int(m[1]))), d
        if m := re.fullmatch(r"(\d{4})(s?)", t):
            y = int(m[1])
            return date(y, 1, 1), date(y + (9 if m[2] else 0), 12, 31)
        if t in ("today", "yesterday"):
            return (d := today - timedelta(days=t == "yesterday")), d
        if m := re.fullmatch(r"(?:last|past|previous) (\d+) (day|week|month|year)s?", t):
            n = int(m[1])
            if m[2] in ("day", "week"):
                return today - timedelta(days=n * (7 if m[2] == "week" else 1)), today
            k = today.year * 12 + today.month - 1 - n * (12 if m[2] == "year" else 1)
            return date(k // 12, k % 12 + 1, min(today.day, calendar.monthrange(k // 12, k % 12 + 1)[1])), today
        if m := re.fullmatch(r"(last|past|previous|this) (week|month|quarter|year)", t):
            back = m[1] != "this"
            if m[2] == "week":
                start = today - timedelta(days=today.weekday() + 7 * back)
                return start, start + timedelta(days=6)
            n = {"month": 1, "quarter": 3, "year": 12}[m[2]]
            k = (today.year * 12 + today.month - 1) // n * n - n * back
            return _span(k // 12, k % 12 + 1, n)
        if m := re.fullmatch(r"q([1-4])(?: (\d{4}))?", t):
            y = int(m[2] or today.year)
            y -= not m[2] and date(y, 3 * int(m[1]) - 2, 1) > today
            return _span(y, 3 * int(m[1]) - 2, 3)
        y = int(m[0]) if (m := re.search(_YEAR + "$", t)) else None
        word = next((w for w in re.findall(r"[a-z]+", t) if w in _MONTHS or w in _SEASONS), None)
        if not word:
            return None
        first, n = (_MONTHS[word], 1) if word in _MONTHS else (_SEASONS[word], 3)
        if y is None:                                      # the latest one that has begun; "last" one that is over
            y = today.year
            while (_span(y, first, n)[1] >= today) if "last" in t else (date(y, first, 1) > today):
                y -= 1
        if m := re.match(r"(\d{1,2})(?:st|nd|rd|th)? |[a-z.]+ (\d{1,2})(?:st|nd|rd|th)?,", t):
            return (d := date(y, first, int(m[1] or m[2]))), d
        return _span(y, first, n)
    except ValueError:                                     # 31 February
        return None


def _when(text: str, today: date) -> tuple[date | None, date | None, str]:
    """(from, to, the text without the words that said it)."""
    for m in _PERIOD.finditer(text):
        how, a, b = m["how"], _unit(m["a"], today), _unit(m["b"], today) if m["b"] else None
        if not a:
            continue
        if b:
            start, end = min(a[0], b[0]), max(a[1], b[1])
        elif how in ("since", "from"):
            start, end = a[0], None
        elif how == "after":
            start, end = a[1] + timedelta(days=1), None
        elif how == "before":
            start, end = None, a[0] - timedelta(days=1)
        elif how in ("until", "till", "up to"):
            start, end = None, a[1]
        else:
            start, end = a
        return start, end, text[:m.start()] + " | " + text[m.end():]
    return None, None, text


# ── How much ──────────────────────────────────────────────────────────────────

_CUR = r"(?:(?:€|euros?|eur)(?![a-z]))"
_NUM = r"\d[\d.,]*k?\b"
_MORE, _LESS = r"(?:over|above|more than|at least|bigger than|larger than|greater than|higher than|minimum|from|>=?)", r"(?:under|below|less than|at most|up to|smaller than|lower than|cheaper than|maximum|<=?)"


def _money(s: str) -> float:
    k = 1000 if s.endswith("k") else 1
    s = s.rstrip("k").rstrip(".,")
    if re.fullmatch(r"\d{1,3}([.,]\d{3})+", s):             # 1.500 and 1,500
        s = re.sub(r"[.,]", "", s)
    elif "." in s and "," in s:
        s = s.replace(".", "").replace(",", ".") if s.rfind(",") > s.rfind(".") else s.replace(",", "")
    return float(s.replace(",", ".")) * k


def _how_much(text: str) -> tuple[float | None, float | None, str]:
    n = rf"{_CUR}?\s*({_NUM})\s*{_CUR}?(?!\s*(?:day|week|month|year)s?\b)"
    must = rf"(?:{_CUR}\s*{_NUM}|{_NUM}\s*{_CUR})"           # with its currency, so that it is not a year or a house number
    for pattern, take in (
        (rf"\b(?:between|from)\s+(?=.*{_CUR}){n}\s*(?:and|to|-)\s*{n}", lambda m: (_money(m[1]), _money(m[2]))),
        (rf"(?={_NUM}\s*-\s*{_NUM}\s*{_CUR}|{_CUR}){n}\s*(?:-|–|to)\s*{n}", lambda m: (_money(m[1]), _money(m[2]))),
        (rf"(?<![\w]){_MORE}\s*(?!{_YEAR}\b(?!\s*{_CUR}).*from){n}", lambda m: (_money(m[1]), None)),
        (rf"(?<![\w]){_LESS}\s*{n}", lambda m: (None, _money(m[1]))),
        (rf"\b(?:about|around|roughly|approximately|circa)\s+{n}", lambda m: (round(_money(m[1]) * 0.9, 2), round(_money(m[1]) * 1.1, 2))),
        (rf"(?:\b(?:of|for|at|exactly)\s+)?(?={must}){n}", lambda m: (_money(m[1]), _money(m[1]))),
    ):
        for m in re.finditer(pattern, text):
            if re.match(r"from|up to", m[0]) and not re.search(_CUR, m[0]):      # "from 2020" is a date
                continue
            low, high = take(m)
            if low is not None and high is not None and low > high:
                low, high = high, low
            return low, high, text[:m.start()] + " | " + text[m.end():]
    return None, None, text


# ── What ──────────────────────────────────────────────────────────────────────

_STOP = set("""a an the my our me i we us you all any every each some of in at on to for from by with and or is are was were be been did do does have has had that which who what when where how
 much many show find list give get search see look want need please transaction transactions payment payments paid pay spent spend spending expense expenses purchase purchases bought buy buying cost costs
 money amount amounts entries entry record records did it its this last than then during between bigger biggest largest there about time times ever euro euros eur category categories payee shop shops store stores""".split())
_IN = r"\b(?:income|received|incoming|money in|refunds?|deposits?)\b"
_OUT = r"\b(?:paid|spent|spend|spending|expenses?|bought|purchases?|money out)\b"
_ACCENTS = ("άέήίόύώϊϋΐΰς", "αεηιουωιυιυσ")


def _plain(s: str) -> str:
    return str(s or "").lower().translate(str.maketrans(*_ACCENTS))


def _forms(phrase: str) -> list[str]:
    """A word as it may be written: restaurants -> restaurant, groceries -> grocer."""
    p = _plain(phrase).strip()
    out = [p]
    if re.search(r"[a-z]{4,}s$", p) and not p.endswith("ss"):
        out.append(re.sub(r"(?<=sh|ch)es$|(?<=ss)es$|(?<=x)es$|ies$|s$", lambda m: "y" if m[0] == "ies" else "", p))
    return list(dict.fromkeys(out))


def pattern(forms: list[str]) -> str:
    """The regular expression (PostgreSQL's) that finds one of them at the start of a word; a short one only as a whole word."""
    return "|".join(rf"\m{re.escape(f)}" + (r"\M" if len(f) <= 3 else "") for f in forms)


def _has(forms: list[str], text: str) -> bool:
    return any(re.search(rf"(?<!\w){re.escape(f)}" + (r"(?!\w)" if len(f) <= 3 else ""), text) for f in forms)


_ASK = """A household searches its payments with words. These are its spending and income categories:

{categories}

For each word say which one category means that kind of spending, copied exactly from the list. Answer "name" for a place, a person, a company, a brand or a shop (Athens, Maria, Ikea, Spotify),
and "none" when no category is about it.

Answer with JSON only, for example: {{"restaurants": "{example}", "Athens": "name", "Maria": "name", "Spotify": "name", "blue": "none"}}

Words: {words}"""


def _ask(words: list[str], categories: list[tuple[int, str]]) -> dict[str, list[int]]:
    from ai.llm import init_llm
    names = {c.lower(): i for i, c in categories}
    example = next((c for _, c in categories if re.search(r"dining|restaurant|food", c, re.I)), categories[0][1])
    try:
        got = init_llm(num_predict=200, timeout=90).invoke(_ASK.format(categories="\n".join(c for _, c in categories), example=example, words=json.dumps(words, ensure_ascii=False)))
        found = re.search(r"\{.*\}", str(getattr(got, "content", got)), re.S)
        answer = json.loads(found[0]) if found else {}
    except Exception as e:                                  # not running, too slow, no JSON: the words are still searched for as text
        log.info("Search in your own words: no usable answer from the AI (%s).", type(e).__name__)
        return {}
    said = {w: answer.get(w) for w in words} if isinstance(answer, dict) else {}
    return {w: [names[c.strip().lower()]] for w, c in said.items() if isinstance(c, str) and c.strip().lower() in names}


def understand(text: str, today: date | None = None, ask=_ask) -> dict:
    """The filters a sentence stands for: {from, to, min, max, direction, transfers, accounts, terms: [{word, categories}]}."""
    from database.connection import get_db
    today = today or date.today()
    rest = " " + re.sub(r"\s+", " ", re.sub(r"[?!\"“”;]", " ", _plain(text)[:300])) + " "
    low, high, rest = _how_much(rest)
    start, end, rest = _when(rest, today)
    direction = "in" if re.search(_IN, rest) else "out" if re.search(_OUT, rest) else None
    transfers = bool(re.search(r"\btransfers?\b", rest))
    rest = re.sub(rf"{_IN}|{_OUT}|\btransfers?\b", " | ", rest)
    with get_db() as conn, conn.cursor() as cur:
        cur.execute("SELECT Accounts_Id, Accounts_Name FROM Accounts")
        accounts, named = [], cur.fetchall()
        for i, name in sorted(named, key=lambda a: -len(a[1])):
            if len(name) >= 4 and (m := re.search(rf"(?<!\w)(?:from |on |in |my )?{re.escape(_plain(name))}(?!\w)", rest)):
                accounts.append({"id": i, "name": name})
                rest = rest.replace(m[0], " | ", 1)
        if not accounts and (m := re.search(r"\b(?:from|on|using|via) (?:my |the )?([^\W\d]{3,})(?: (?:card|account))?\b", rest)):
            accounts = [{"id": i, "name": n} for i, n in named if _has([m[1]], _plain(n))]
            rest = rest.replace(m[0], " | ", 1) if accounts else rest
        cur.execute("""WITH RECURSIVE ch AS (SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
                           UNION ALL SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)
                       SELECT ch.Categories_Id, ch.path, (SELECT COUNT(*) FROM Splits s WHERE s.Categories_Id = ch.Categories_Id) FROM ch ORDER BY 3 DESC, 2""")
        categories = cur.fetchall()
        # words that stand together are one phrase ("super market") while something has them together, else each is one
        phrases = []
        for part in re.split(r"[|,]", rest):
            run: list[str] = []
            for w in re.findall(r"[\w'&.*-]+", part) + ["the"]:
                w = w.strip("'.-*")
                if w in _STOP or not w:
                    if run:
                        phrases.append(run)
                    run = []
                else:
                    run.append(w)

        def known(words: list[str]) -> bool:
            f = _forms(" ".join(words))
            if any(_has(f, _plain(c)) for _, c, _ in categories):
                return True
            cur.execute(f"""SELECT EXISTS (SELECT 1 FROM Payees p WHERE {PLAIN.format('p.Payees_Name')} ~ %(p)s) OR EXISTS (SELECT 1 FROM Transactions t WHERE {PLAIN.format('t.Description')} ~ %(p)s)
                            OR EXISTS (SELECT 1 FROM Splits s WHERE {PLAIN.format('s.Memo')} ~ %(p)s)""", {"p": pattern(f)})
            return cur.fetchone()[0]

        words: list[str] = []
        for run in phrases:
            while run:
                n = next((k for k in range(len(run), 1, -1) if known(run[:k])), 1)
                words.append(" ".join(run[:n]))
                run = run[n:]
    words = list(dict.fromkeys(words))[:8]
    terms = [{"word": w, "categories": [{"id": i, "name": c} for i, c, _ in categories if _has(_forms(w), _plain(c))]} for w in words]
    # not asked when a category in regular use has the word in its name. "petrol" is in "Refunds : Petrol", used twice, while the fuel is in "Automobile : Gasoline"
    used = {i: n for i, _, n in categories}
    ask_for = [t for t in terms if sum(used[c["id"]] for c in t["categories"]) < 20 and not re.fullmatch(r"[\W\d]+", t["word"])]
    if ask_for and ask:
        names, had = {i: c for i, c, _ in categories}, {c["id"] for t in ask_for for c in t["categories"]}
        got = ask([t["word"] for t in ask_for], [(i, c) for i, c, n in categories if n and i not in had][:110])
        for t in ask_for:
            t["categories"] += [{"id": i, "name": names[i], "ai": True} for i in got.get(t["word"], [])]
    return {"from": start and start.isoformat(), "to": end and end.isoformat(), "min": low, "max": high, "direction": direction, "transfers": transfers,
            "accounts": accounts, "terms": terms}


# A column's text as _plain() has it
PLAIN = "translate(lower(COALESCE({}, '')), '" + _ACCENTS[0] + "', '" + _ACCENTS[1] + "')"


def where(f: dict) -> tuple[str, dict]:
    """The filters as SQL over Transactions t, Payees p."""
    cond, p = ["TRUE"], {}
    for key, sql in (("from", "t.date >= %(w_from)s::date"), ("to", "t.date <= %(w_to)s::date"), ("min", "ABS(t.total_amount) >= %(w_min)s - 0.005"), ("max", "ABS(t.total_amount) <= %(w_max)s + 0.005")):
        if f.get(key) is not None:
            cond.append(sql)
            p[f"w_{key}"] = date.fromisoformat(str(f[key])) if key in ("from", "to") else float(f[key])
    if f.get("direction") in ("in", "out"):
        cond.append("t.total_amount > 0" if f["direction"] == "in" else "t.total_amount < 0")
    if f.get("transfers"):
        cond.append("(t.transfers_id IS NOT NULL OR t.accounts_id_target IS NOT NULL)")
    if f.get("accounts"):
        cond.append("t.accounts_id = ANY(%(w_acc)s)")
        p["w_acc"] = [int(a["id"]) for a in f["accounts"]]
    for n, term in enumerate((f.get("terms") or [])[:8]):
        p[f"w_t{n}"], p[f"w_c{n}"] = pattern(_forms(str(term["word"])[:80])), [int(c["id"]) for c in term.get("categories") or []]
        cond.append(f"""({PLAIN.format('p.payees_name')} ~ %(w_t{n})s OR {PLAIN.format('t.description')} ~ %(w_t{n})s
                         OR t.transactions_id IN (SELECT ws.transactions_id FROM Splits ws WHERE ws.categories_id = ANY(%(w_c{n})s::int[]) OR {PLAIN.format('ws.memo')} ~ %(w_t{n})s))""")
    return " AND ".join(cond), p
