"""The new credit rating a headline gives: "Fitch upgrades PPC to BB+, outlook stable" → Fitch, BB+. Only a suggestion, for the Rating news alert (database/ratings.py):
nothing is saved until the user chooses Use. When a headline can be read in two ways, it gives nothing.
"""
import re

AGENCIES = {"moodys": "Moody's", "sp": "S&P", "fitch": "Fitch"}
_NAMES = (("moodys", re.compile(r"\bmoody['’]?s\b", re.I)), ("sp", re.compile(r"\bs&p\b(?!\s*500)|\bstandard (?:&|and) poor", re.I)),
          ("fitch", re.compile(r"(?<!sustainable )\bfitch\b", re.I)), ("dbrs", re.compile(r"\bdbrs\b", re.I)))
_SCALE = {"moodys": r"Aaa|Aa[123]|A[123]|Baa[123]|Ba[123]|B[123]|Caa[123]|Ca|C", "sp": r"AAA|AA|A|BBB|BB|B|CCC|CC|D", "fitch": r"AAA|AA|A|BBB|BB|B|CCC|CC|RD|D"}
_TOKEN = {a: re.compile(rf"(?<![\w&+.\-])(?P<r>{s})" + ("" if a == "moodys" else r"(?P<s>\+|[-–−](?![\w])|[ -](?:plus|minus)\b)?") + r"(?![\w+&])(?![-–][A-Za-z]?\d)") for a, s in _SCALE.items()}
# what is rated is not the company itself: a bond, its deposits, a short-term rating …
_OTHER = re.compile(r"\bdeposits?\b|\b(?:senior|subordinated|covered|green|hybrid)\b|\bnotes?\b|\bbonds?\b|\bat1\b|\btier\b|short[- ]term|commercial paper|national scale|viability|insured|\bloans?\b|\bfunds?\b|sustainable fitch|\besg\b"
                    r"|καταθ[έε]σ|ομ[όο]λογ", re.I)
# not decided yet, when it stands before the rating
_MAYBE = re.compile(r"\b(?:could|might|would|should|expects?|expected|likely|ahead of|awaits?|hopes?|eyes?|eyeing|seeks?|sees|forecasts?|if|when|why)\b|\bmay\s+(?:be\b|up|down|rais|cut|lower|lift)|ενδ[έε]χεται|αναμ[έε]νεται|μπορε[ίι]", re.I)
_LOOSE = re.compile(r"(?:\b(?:to|at|of)|\b(?:σε|στο|στη|στην))\s+(?:an?\s+)?['“‘\"]?$", re.I)           # a single letter must be announced: "to A", not "Class A"
_AFTER = re.compile(r"\s*(?:$|['”’\"]?\s*(?:[,;:.(|]|[-–—]\s|(?:with|and|from|on|stable|positive|negative|outlook|rating|citing|after|as|με|από|και)\b))", re.I)
_DOWN = re.compile(r"down-?grad|υποβ[αά]θμ|\bcuts?\b|\blowers?\b", re.I)
_UP = re.compile(r"up-?grad|αναβ[αά]θμ|\braises?\b|\blifts?\b|\bhikes?\b", re.I)
_GREEK = re.compile(r"(?<!\w)[ΑΒABC]{1,3}(?=[+\-–−]?(?!\w))")


def agencies(title: str) -> list[str]:
    return [a for a, r in _NAMES if r.search(title)]


def _name_at(title: str, name: str, ticker: str | None) -> tuple[int, int] | None:
    from database.ratings import telling_word
    words = [telling_word(name)] + ([re.split(r"[.\-]", ticker)[0]] if ticker else [])
    found = [m.span() for w in words if w for m in [re.search(rf"\b{re.escape(w)}\b", title, re.I)] if m]
    return min(found) if found else None


def read(title: str, name: str, ticker: str | None = None) -> tuple[str, str] | None:
    """(agency, rating) for the company `name`, as written in Credit_Ratings_LT; None when the headline does not say it clearly."""
    who = agencies(title)
    if len(who) != 1 or who[0] not in AGENCIES or _OTHER.search(title):
        return None
    agency = who[0]
    title = _GREEK.sub(lambda m: m[0].replace("Α", "A").replace("Β", "B"), title)               # BBB typed with Greek letters
    at = _name_at(title, name, ticker)
    found = {}
    for m in _TOKEN[agency].finditer(title):
        before, rating, sign = title[:m.start()], m["r"], (m.groupdict().get("s") or "").strip()
        sign = "" if not sign else "+" if sign == "+" or "plus" in sign else "-"
        if len(rating) == 1 and not sign and not (_LOOSE.search(before) and _AFTER.match(title[m.end():])):
            continue
        if re.search(r"(?:\b(?:from|below|above|under|than|από|υπό)|κάτω από)\s+['“‘\"]?$", before, re.I):       # the old rating, or a comparison
            continue
        if _MAYBE.search(before):
            return None
        if at and at[0] > m.start() and not re.match(r"['”’\"]?\s+(?:(?:first|long-term|issuer|default|corporate|family|credit|ratings?)\s+)*(?:to|for|on|of|σε|στην?|στον?)\s+(?:the\s+)?$", title[m.end():at[0]], re.I):
            return None                                              # "… A2 rating and is live on Coinbase" is about something else
        if rating in ("AAA", "CC", "D", "RD"):
            sign = ""
        found[rating + sign] = m
    if len(found) != 1:
        return None
    rating = next(iter(found))
    return agency, "RD/D" if agency == "fitch" and rating in ("RD", "D") else rating


def suggestion(headlines: list[tuple], name: str, ticker: str | None, now: dict, scale: dict) -> dict | None:
    """From the headlines (title, day, address) of one event, the newest that gives a rating other than the one in Oikos.
    `now` = {agency: rating}, `scale` = {agency: {rating: place, 1 = best}}."""
    for title, _, url in reversed(headlines):
        got = read(title, name, ticker)
        if not got or got[1] not in scale[got[0]]:
            continue
        agency, new = got
        old = now.get(agency)
        if new == old:
            return None
        if old in scale[agency]:
            better = scale[agency][new] < scale[agency][old]
            up, down = bool(_UP.search(title)), bool(_DOWN.search(title))
            if up != down and up != better:                          # upgraded to something worse than Oikos has: another kind of rating
                return None
        since = min(d for t, d, _ in headlines if read(t, name, ticker) == got)
        return {"agency": agency, "label": AGENCIES[agency], "old": old, "new": new, "steps": abs(scale[agency][new] - scale[agency][old]) if old in scale[agency] else 0, "since": since.isoformat(), "url": url if re.match(r"https?://\S+$", url or "") else None}
    return None
