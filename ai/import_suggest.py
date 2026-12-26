"""
Payee and category suggestions for the new rows of Import & Reconcile that no payee rule fills in.

1. The bank text itself: what the same text was given before (dates, instalments and reference numbers aside), then a similar text,
   then a payee whose name is in it. Learnt from past transactions and from each Apply (Import_Statement_History), which also knows
   the bank's text of transactions typed in by hand and matched later.
2. The AI (ask_ai), only when the user asks: it picks one of the user's own payees and categories by number, so it cannot make one
   up, or says none fits.
Nothing is saved with a transaction here: the page shows the suggestion and the user takes it or not.
"""

import json
import logging
import math
import re
import unicodedata
from collections import Counter, defaultdict

log = logging.getLogger(__name__)

HISTORY_YEARS = 6
SIMILAR_MIN = 0.7           # share of the text's weighted words found in a past text

# Greek banks write Latin names partly with the Greek letters that look the same ("ΤSΟΜΡΑΝΙDΙS"): one letter for both
_LOOKALIKES = str.maketrans("ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ", "ABEZHIKMNOPTYX")


def fold(text: str) -> str:
    t = unicodedata.normalize("NFKD", str(text or "")).upper()
    return "".join(c for c in t if not unicodedata.combining(c)).translate(_LOOKALIKES)


def plain(text: str) -> str:
    """The text without what changes from one payment to the next: "SHOP_ATHENS 0123 (3/6) 12/05/2026" -> "SHOP ATHENS"."""
    return " ".join(w for w in re.split(r"[^\w]+|_+", fold(text)) if w and not any(c.isdigit() for c in w))


def _refs(text: str) -> set[str]:
    """Long numbers: a phone or contract number says who it is, a payment's own reference is never seen twice."""
    return set(re.findall(r"\d{8,}", str(text or "")))


class History:
    """What earlier bank texts were given. rows: (description, payee, category_id, date, money in?), oldest first."""

    def __init__(self, rows=()):
        self.by_text: dict[str, list] = defaultdict(list)
        self.by_ref: dict[str, list] = defaultdict(list)
        self.by_payee: dict[str, Counter] = defaultdict(Counter)
        self.by_word: dict[str, set] = defaultdict(set)
        self.names: dict[str, str] = {}                 # a payee's name as plain words -> the payee
        self.default: dict[str, int] = {}               # the category set on the payee in Static Data
        for r in rows:
            self.add(*r)

    def add(self, description, payee, category_id, day, income: bool):
        if not payee:
            return
        if category_id:
            self.by_payee[payee][(category_id, income)] += 1
        self.add_payee(payee)
        entry = (payee, category_id, str(day), income)
        for ref in _refs(description):
            self.by_ref[ref].append(entry)
        text = plain(description)
        if text:
            self.by_text[text].append(entry)
            for w in set(text.split()):
                self.by_word[w].add(text)

    def add_payee(self, payee: str, default_category=None):
        name = plain(payee)
        if len(name) >= 4:
            self.names[name] = payee
        if default_category:
            self.default[payee] = default_category

    def usual_category(self, payee: str, income: bool):
        """The payee's own default category, else its most used one for money in or out when at least half of them have it."""
        if payee in self.default and not income:
            return self.default[payee]
        counts = Counter({c: n for (c, i), n in self.by_payee.get(payee, {}).items() if i == income})
        if not counts:
            return None
        cat, n = counts.most_common(1)[0]
        return cat if n * 2 >= sum(counts.values()) else None

    def _verdict(self, entries: list, income: bool) -> dict | None:
        past = [p for p in entries if p[3] == income][-12:]
        if not past:
            return None
        payee, n = Counter(p[0] for p in past).most_common(1)[0]
        if n * 3 < len(past) * 2:                       # the same text for several payees: no clear answer
            return None
        cats = Counter(p[1] for p in past if p[0] == payee and p[1])
        return {"payee_name": payee, "category_id": cats.most_common(1)[0][0] if cats else self.usual_category(payee, income),
                "last": max(p[2] for p in past if p[0] == payee)}

    def closest(self, description: str, top: int = 8) -> list[tuple[float, str]]:
        """Past texts that share words with it, best first. A rare word weighs more than a common one, and the first word,
        where a card payment has the shop's name, twice as much."""
        words = plain(description).split()
        if not words:
            return []
        total = len(self.by_text) + 1
        weight = {w: math.log(1 + total / (1 + len(self.by_word.get(w, ())))) * min(len(w), 4) / 4 for w in words}
        weight[words[0]] *= 2
        full, score = sum(weight.values()), defaultdict(float)
        for w in weight:
            for t in self.by_word.get(w, ()):
                score[t] += weight[w]
        return sorted(((s / full, t) for t, s in score.items()), key=lambda x: (-x[0], len(x[1])))[:top]

    def _named(self, text: str) -> str | None:
        """The payee whose whole name is in the text, or the only one whose name has all of the text's words, in any order
        ("SMITH JOHN" -> "Mr. John A. Smith")."""
        inside = [n for n in self.names if f" {n} " in f" {text} "]
        if inside:
            return self.names[max(inside, key=len)]
        words = {w for w in text.split() if len(w) > 1}
        if len(words) < 2:
            return None
        people = {payee for n, payee in self.names.items() if words <= set(n.split())}
        return people.pop() if len(people) == 1 else None

    def suggest(self, description: str, income: bool) -> dict | None:
        """{payee_name, category_id, how: same | similar | name, last, like} or None."""
        for ref in _refs(description):
            if v := self._verdict(self.by_ref.get(ref, []), income):
                return {**v, "how": "same"}
        text = plain(description)
        if not text or (_refs(description) and " " not in text):     # "IRIS 69…": the word alone says nothing
            return None
        if v := self._verdict(self.by_text.get(text, []), income):
            return {**v, "how": "same"}
        if payee := self._named(text):
            return {"payee_name": payee, "category_id": self.usual_category(payee, income), "how": "name"}
        votes, found = defaultdict(float), {}
        for s, t in self.closest(description):
            if s >= SIMILAR_MIN and t != text and (v := self._verdict(self.by_text[t], income)):
                votes[v["payee_name"]] += s
                found.setdefault(v["payee_name"], {**v, "like": t})
        if votes:
            payee, s = max(votes.items(), key=lambda x: x[1])
            if s >= 0.7 * sum(votes.values()):
                return {**found[payee], "how": "similar"}
        return None


def load_history(cur, before=None) -> History:
    """From past transactions, and from what each Apply taught (see learn). *before*: only up to that day (for tests)."""
    cur.execute("""
        SELECT t.Description, p.Payees_Name, (SELECT s.Categories_Id FROM Splits s WHERE s.Transactions_Id = t.Transactions_Id
                                              AND s.Categories_Id IS NOT NULL ORDER BY ABS(s.Amount) DESC, s.Splits_Id LIMIT 1),
               t.Date::text, t.Total_Amount > 0
        FROM Transactions t JOIN Payees p ON p.Payees_Id = t.Payees_Id
        WHERE t.Transfers_Id IS NULL AND NOT COALESCE(t.Is_Draft, FALSE) AND t.Total_Amount <> 0
          AND t.Date >= CURRENT_DATE - make_interval(years => %s) AND t.Date < COALESCE(%s::date, 'infinity'::date)
          AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
        ORDER BY t.Date, t.Transactions_Id""", (HISTORY_YEARS, before))
    history = History(cur.fetchall())
    cur.execute("SELECT Payees_Name, Categories_Id_Default FROM Payees")
    for payee, category in cur.fetchall():
        history.add_payee(payee, category)
    cur.execute("""SELECT h.Description_Key, p.Payees_Name, h.Categories_Id, h.Last_Seen::date::text, h.Amount_Sign > 0, h.Seen_Count
                   FROM Import_Statement_History h JOIN Payees p ON p.Payees_Id = h.Payees_Id
                   WHERE h.Last_Seen < COALESCE(%s::date, 'infinity'::date) ORDER BY h.Last_Seen""", (before,))
    for *row, seen in cur.fetchall():
        for _ in range(min(seen or 1, 3)):
            history.add(*row)
    return history


# A matched transaction that says what its bank text was: not a transfer or an investment's cash side
_TAUGHT = """SELECT p.Payees_Name, (SELECT s.Categories_Id FROM Splits s WHERE s.Transactions_Id = t.Transactions_Id
                                      AND s.Categories_Id IS NOT NULL ORDER BY ABS(s.Amount) DESC, s.Splits_Id LIMIT 1), t.Payees_Id, t.Transactions_Id
             FROM Transactions t JOIN Payees p ON p.Payees_Id = t.Payees_Id
             WHERE t.Transactions_Id = ANY(%s) AND t.Transfers_Id IS NULL
               AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)"""


def suggest_rows(cur, rows: list[dict], matched: list[dict]) -> dict[int, dict]:
    """{row idx: suggestion} for new rows ({idx, description, amount, payee_name}). *matched*: the list's other rows
    ({description, amount, date, tx_id}), which already say what their bank texts are. A row that has a payee gets only a category."""
    history = load_history(cur)
    cur.execute(_TAUGHT, ([int(m["tx_id"]) for m in matched if m.get("tx_id")],))
    known = {tx: (payee, cat) for payee, cat, _, tx in cur.fetchall()}
    for m in sorted(matched, key=lambda m: str(m.get("date"))):
        if m.get("tx_id") in known:
            history.add(m.get("description"), *known[m["tx_id"]], m.get("date"), float(m["amount"]) > 0)
    out = {}
    for r in rows:
        income = float(r["amount"]) > 0
        if r.get("payee_name"):
            cat = history.usual_category(r["payee_name"], income)
            found = {"payee_name": r["payee_name"], "category_id": cat, "how": "payee"} if cat else None
        else:
            found = history.suggest(r.get("description"), income)
        if found:
            out[int(r["idx"])] = {**found, "rule": rule_pattern(r.get("description"))}
    return out


def rule_pattern(description) -> str | None:
    """A "contains" pattern for a payee rule: the start of the bank's text up to the first number."""
    text = re.split(r"\s*[(#*]?\s*\S*\d", str(description or "").strip())[0].strip(" -–—_/.,:*(")
    return text if len(text) >= 4 else None


def learn(cur, account_id: int, rows: list[dict]) -> None:
    """After an Apply: remember what the bank texts were given. rows: {description, amount, action, payee_id, category_id} of an
    imported row, or {description, amount, action, tx_id} of a matched one."""
    cur.execute(_TAUGHT, ([int(r["tx_id"]) for r in rows if r.get("tx_id")],))
    known = {tx: (payee_id, cat) for _, cat, payee_id, tx in cur.fetchall()}
    for r in rows:
        payee, cat = known.get(r["tx_id"], (None, None)) if r.get("tx_id") else (r.get("payee_id"), r.get("category_id"))
        key = " ".join([plain(r.get("description")), *sorted(_refs(r.get("description")))]).strip()
        if not payee or not key:
            continue
        cur.execute("""INSERT INTO Import_Statement_History (Accounts_Id, Description_Key, Amount_Sign, Last_Action, Payees_Id, Categories_Id)
                       VALUES (%s, %s, %s, %s, %s, %s)
                       ON CONFLICT (Accounts_Id, Description_Key, Amount_Sign) DO UPDATE SET
                           Last_Action = EXCLUDED.Last_Action, Categories_Id = EXCLUDED.Categories_Id, Last_Seen = NOW(),
                           Seen_Count = CASE WHEN Import_Statement_History.Payees_Id = EXCLUDED.Payees_Id
                                             THEN Import_Statement_History.Seen_Count + 1 ELSE 1 END,
                           Payees_Id = EXCLUDED.Payees_Id""",
                    (account_id, key[:500], 1 if float(r["amount"]) > 0 else -1, r["action"], payee, cat))


# ── The AI ────────────────────────────────────────────────────────────────────

AI_PAYEES, AI_CATEGORIES = 90, 80

# The lists come first and the payment last: the model then reads the lists once for all rows (12 s a row became 2.5)
_ASK = """You sort the card and bank payments of a household. These are its categories and its payees.

CATEGORIES:
{categories}

PAYEES:
{payees}

For the text of one payment, say:
- business: what kind of business it is, in a few English words. Shop names are often Greek words written in Latin letters and cut short: FARMAKEIO is a pharmacy, ARTOPOIIA a bakery, KOMMOTIRIO a hairdresser, PRATIRIO a petrol station, STATHMOS a car park. "unknown" when no word of it says so and you do not know the brand. A person's name alone is "unknown".
- category: the category for that kind of business, copied exactly from CATEGORIES, or "none".
- payee: the payee that is that very business, or a general one for its kind, copied exactly from PAYEES, or "none".

Examples:
{example}Text: "PAPADOPOULOS GEORGIOS" -> {{"business": "unknown", "category": "none", "payee": "none"}}
Text: "XKR 88 SA" -> {{"business": "unknown", "category": "none", "payee": "none"}}

Answer with JSON only: {{"business": "...", "category": "...", "payee": "..."}}
Text: "{text}" ->"""


def ai_lists(cur, income: bool) -> tuple[list[str], list[tuple[int, str]]]:
    """(payees, categories (id, full name)) most used in the last three years for money in or out."""
    side = "t.Total_Amount > 0" if income else "t.Total_Amount < 0"
    cur.execute(f"""SELECT p.Payees_Name FROM Transactions t JOIN Payees p ON p.Payees_Id = t.Payees_Id
                    WHERE t.Date >= CURRENT_DATE - 1095 AND {side} AND t.Transfers_Id IS NULL
                      AND NOT EXISTS (SELECT 1 FROM Investments i WHERE i.Transactions_Id = t.Transactions_Id)
                    GROUP BY 1 ORDER BY COUNT(*) DESC, 1 LIMIT %s""", (AI_PAYEES,))
    payees = [r[0] for r in cur.fetchall()]
    cur.execute(f"""WITH RECURSIVE ch AS (
                        SELECT Categories_Id, Categories_Name::text AS path FROM Categories WHERE Categories_Id_Parent IS NULL
                        UNION ALL
                        SELECT c.Categories_Id, ch.path || ' : ' || c.Categories_Name FROM Categories c JOIN ch ON c.Categories_Id_Parent = ch.Categories_Id)
                    SELECT ch.Categories_Id, ch.path FROM Splits s JOIN Transactions t ON t.Transactions_Id = s.Transactions_Id
                    JOIN ch ON ch.Categories_Id = s.Categories_Id
                    WHERE t.Date >= CURRENT_DATE - 1095 AND {side} AND t.Transfers_Id IS NULL
                    GROUP BY 1, 2 ORDER BY COUNT(*) DESC, 2 LIMIT %s""", (AI_CATEGORIES,))
    return payees, cur.fetchall()


def ask_ai(llm, history: History, description: str, income: bool, payees: list[str], categories: list[tuple[int, str]]) -> dict | None:
    """The AI's pick for one row, {payee_name, category_id, how: "ai", business}, or None when it finds none."""
    if not any(len(w) >= 3 for w in plain(description).split()):
        return None
    # A right answer in the user's own words; with only "unknown" examples the model says unknown to nearly everything
    food = next((c for _, c in categories if re.search(r"dining|restaurant|super ?market|grocer|bakery|food", c, re.I)), None)
    example = f'Text: "ARTOPOIIA I GEITONIA" -> {{"business": "bakery", "category": "{food}", "payee": "none"}}\n' if food else ""
    response = llm.invoke(_ASK.format(example=example, categories="\n".join(c for _, c in categories), payees="\n".join(payees),
                                      text=str(description).replace('"', "'")[:200]))
    text = response.content if hasattr(response, "content") else str(response)
    found = re.search(r"\{[^{}]*\}", str(text), re.S)
    try:
        answer = json.loads(found.group(0)) if found else {}
    except ValueError:
        log.info("Import suggestions: the AI's answer was not usable.")
        return None
    business = str(answer.get("business") or "").strip()[:60]
    if not business or "unknown" in business.lower():
        return None
    # A small model likes to name a payee of the same trade (a furniture shop becomes another furniture shop): one counts only
    # when it is in the bank's text, or is the kind of business itself ("Restaurant")
    said = {p.lower(): p for p in payees}.get(str(answer.get("payee") or "").strip().lower())
    name = {w for w in plain(said).split() if len(w) >= 4} if said else set()
    payee = (said if name & set(plain(description).split()) else None) or history._named(plain(business)) \
        or (said if name & set(plain(business).split()) else None)
    category = (history.usual_category(payee, income) if payee else None) or \
        {c.lower(): i for i, c in categories}.get(str(answer.get("category") or "").strip().lower())
    if not payee and not category:
        return None
    return {"payee_name": payee, "category_id": category, "how": "ai", "business": business, "rule": rule_pattern(description)}


def suggest_ai(description: str, amount: float) -> dict | None:
    from ai.llm import init_llm
    from database.connection import get_db
    with get_db() as conn:                      # closed before the AI is asked: it can take a while
        cur = conn.cursor()
        history, (payees, categories) = load_history(cur), ai_lists(cur, amount > 0)
    return ask_ai(init_llm(num_predict=120, timeout=300), history, description, amount > 0, payees, categories)
