"""
Checks the amounts in an AI summary against the figures the AI was given.

A language model can write a number that is in none of its data, and at temperature 0 it writes the same one again on
every run. So the yearly, monthly and weekly summaries go through checked_text(): every amount, percentage and year in the text must
be in the DATA block. If one is not, the model is told which and writes the text again; what is still wrong after that is
taken out, sentence by sentence. The check looks at numbers, not at reasoning — a right amount in a wrong sentence passes.
"""

import logging
import re
import time

log = logging.getLogger(__name__)

_NUMBER = re.compile(r"(?P<sign>(?<![\w.,%])[-−+])?(?P<eur>€\s?)?(?P<sign2>(?<=€)[-−+])?(?P<n>\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?P<pct>\s?%)?")
MAX_TRIES = 3
RETRY_WITHIN_SECONDS = 20 * 60      # a slow machine needs many minutes a try: no new one is started after this


class AmountsWrong(RuntimeError):
    """Most of the text did not match the figures: keep the summary there was."""


def _numbers(text: str) -> list[dict]:
    out = []
    for m in _NUMBER.finditer(text):
        sign = m["sign"] or m["sign2"] or ""
        out.append({"text": m.group(0).strip(), "value": float(m["n"].replace(",", "")), "decimals": len(m["n"].partition(".")[2]),
                    "kind": "%" if m["pct"] else "€" if m["eur"] else "", "sign": {"": 0, "+": 1}.get(sign, -1), "plain": m["n"].isdigit()})
    return out


def wrong_amounts(text: str, data: str) -> list[str]:
    """The numbers of *text* that are not in *data*, as written. One may be rounded (€1,235 for €1,234.56), but not have the
    opposite sign, nor be a percentage of what is an amount in the data."""
    known = _numbers(data)
    years = {int(k["value"]) for k in known if not k["kind"] and k["plain"] and 1900 <= k["value"] <= 2100}
    wrong = []
    for t in _numbers(text):
        if not t["kind"] and t["plain"]:
            if t["value"] <= 31:                                                     # a day of the month, "2 things to watch"
                continue
            if years & {int(t["value"]) - 1, int(t["value"]), int(t["value"]) + 1}:    # "looking ahead to 2027"
                continue
        near = 0.5 * 10 ** -t["decimals"] + 1e-6
        same = [k for k in known if abs(k["value"] - t["value"]) <= near and (k["kind"] == t["kind"] or not (k["kind"] and t["kind"]))]
        if not same or (t["sign"] and all(k["sign"] == -t["sign"] for k in same)):
            wrong.append(t["text"])
    return wrong


def _sentences(line: str, data: str) -> list[str]:
    """The line's sentences. A full stop inside a name of the data ("Mr. Smith", "S.A. Bonds") does not end one."""
    parts, start = [], 0
    for m in re.finditer(r"(?<=[.!?])\s+(?=[\"“'(]?[A-Z€])", line):
        before, after = line[start:m.start()].split()[-1:], line[m.end():].split()[:1]
        if before and after and f"{before[0]} {after[0].rstrip('.,;')}" in data:
            continue
        parts.append(line[start:m.start()])
        start = m.end()
    return parts + [line[start:]]


def without_wrong_sentences(text: str, data: str) -> tuple[str, list[str]]:
    """(the text without the sentences that hold a wrong amount, those sentences)."""
    lines, dropped = [], []
    for line in text.split("\n"):
        kept = []
        for s in _sentences(line, data):
            (dropped if wrong_amounts(s, data) else kept).append(s)
        if kept or not line.strip():
            lines.append(" ".join(kept))
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip(), dropped


def checked_text(write, prompt: str, data: str) -> str:
    """write(prompt) → text, until every amount is in *data*; after the last try the wrong sentences are left out.
    Raises AmountsWrong when more than half of the text would go: then no summary is better than that one."""
    began, best, ask = time.monotonic(), None, prompt
    for n in range(1, MAX_TRIES + 1):
        text = write(ask)
        if not text:
            break
        wrong = wrong_amounts(text, data)
        if not wrong:
            return text
        if best is None or len(wrong) < len(best[1]):
            best = (text, wrong)
        log.info("AI summary, try %d: %d amount(s) not in the figures.", n, len(wrong))
        if time.monotonic() - began > RETRY_WITHIN_SECONDS:
            break
        sentences = without_wrong_sentences(text, data)[1]
        ask = (f"{prompt}\n\nAn earlier version was rejected. These sentences hold numbers that are NOT in the data:\n"
               + "\n".join(f"- {s}" for s in sentences) + f"\nWrong: {', '.join(dict.fromkeys(wrong))}\n"
               "Write the whole text again, without those numbers and without any comparison the data does not give. "
               "Do not mention this correction.")
    if best is None:
        return ""
    text, dropped = without_wrong_sentences(best[0], data)
    if len(text) < len(best[0]) / 2:
        raise AmountsWrong("The AI's text did not match the figures, so it was not saved. Try again later.")
    log.warning("AI summary: %d sentence(s) left out, their amounts are not in the figures.", len(dropped))
    return text
