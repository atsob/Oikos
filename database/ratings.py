"""Keeping the credit ratings of institutions and issuers up to date (Static Data → Institutions / Issuers).

No free source gives Moody's, S&P and Fitch ratings to a program, so they are typed in. This module keeps when each was last checked and where, what the
ratings were before (Credit_Rating_History, which Net Worth → Credit Rating uses for a past date), and raises two alerts: ratings not checked for a while,
and headlines in the News feed about an upgrade, a downgrade or a changed outlook. Where a headline gives the new rating (database/rating_headlines.py) the alert
suggests it, and `use` saves it when the user says so.

History: nothing is stored until a rating changes. Then the old ratings get a row without a date ("from the start") and the new ones a row with the day they
changed, so the newest row always equals the ratings on the institution or issuer itself.
"""
import re
from datetime import date, datetime, timedelta

import database.connection as db

KINDS = {"institution": ("Institutions", "Institutions_Id"), "issuer": ("Issuers", "Issuers_Id")}
NEWS_DAYS = 30


def _day(value, what: str):
    if value in (None, ""):
        return None
    try:
        d = date.fromisoformat(str(value)[:10])
    except ValueError:
        raise ValueError(f"{what} must be a date")
    if d > date.today():
        raise ValueError(f"{what} cannot be in the future")
    return d


def before_save(cur, kind: str, item_id, new: tuple, data: dict) -> dict:
    """Called in the transaction that saves an institution or issuer, before its row is written. Records the history when a rating changes and returns
    the values for Ratings_Checked and Ratings_Source. `new` is (moodys, sp, fitch)."""
    table, pk = KINDS[kind]
    old, checked, source = (None, None, None), None, None
    if item_id:
        cur.execute(f"SELECT Moodys, S_P, Fitch, Ratings_Checked, Ratings_Source FROM {table} WHERE {pk} = %s FOR UPDATE", (item_id,))
        row = cur.fetchone()
        if row:
            old, checked, source = tuple(row[:3]), row[3], row[4]
    was = checked
    if "ratings_checked" in data:
        checked = _day(data.get("ratings_checked"), "Ratings last checked")
    if "ratings_source" in data:
        source = (str(data.get("ratings_source") or "").strip() or None)
        if source and not re.match(r"https?://\S+$", source):
            raise ValueError("The ratings source must be a web address starting with http:// or https://")
    new = tuple(v or None for v in new)
    if new != old:
        if any(new) and checked == was:
            checked = date.today()          # a rating just typed in was just checked
        if item_id:
            _record(cur, pk, item_id, old, new, _day(data.get("ratings_since"), "The day the ratings changed") or date.today())
    return {"Ratings_Checked": checked, "Ratings_Source": source}


def _record(cur, pk: str, item_id, old: tuple, new: tuple, since: date, source: str | None = None):
    cur.execute(f"SELECT COUNT(*), MAX(Valid_From) FROM Credit_Rating_History WHERE {pk} = %s", (item_id,))
    count, last = cur.fetchone()
    insert = f"INSERT INTO Credit_Rating_History ({pk}, Moodys, S_P, Fitch, Valid_From, Source) VALUES (%s, %s, %s, %s, %s, %s)"
    if not count:
        if not any(old):
            return                          # rated for the first time in Oikos: there is no earlier rating to keep
        cur.execute(insert, (item_id, *old, None, None))
    elif last and since < last:
        raise ValueError(f"The ratings already changed on {last.strftime('%d/%m/%Y')}: the new change cannot be earlier")
    cur.execute(f"DELETE FROM Credit_Rating_History WHERE {pk} = %s AND Valid_From = %s", (item_id, since))
    cur.execute(insert, (item_id, *new, since, source))


def use(kind: str, item_id: int, agency: str, old: str | None, new: str, since: str, url: str | None) -> None:
    """Save a rating suggested by a headline, with its day and address. `Ratings_Checked` stays: one agency's news is not a check of all three."""
    from database.rating_headlines import AGENCIES
    if kind not in KINDS or agency not in AGENCIES:
        raise ValueError("Unknown choice")
    table, pk = KINDS[kind]
    column = {"moodys": "Moodys", "sp": "S_P", "fitch": "Fitch"}[agency]
    url = url if re.match(r"https?://\S+$", url or "") else None
    day = _day(since, "The day the rating changed") or date.today()
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT 1 FROM Credit_Ratings_LT WHERE {column} = %s", (new,))
        if not cur.fetchone():
            raise ValueError("Unknown rating")
        cur.execute(f"SELECT Moodys, S_P, Fitch, Ratings_Source FROM {table} WHERE {pk} = %s FOR UPDATE", (item_id,))
        row = cur.fetchone()
        if not row:
            raise LookupError("It does not exist any more. Refresh the page.")
        was, place = tuple(row[:3]), list(AGENCIES).index(agency)
        if was[place] != (old or None):
            raise ValueError("The rating was changed in the meantime. Refresh the page.")
        now = was[:place] + (new,) + was[place + 1:]
        cur.execute(f"SELECT MAX(Valid_From) FROM Credit_Rating_History WHERE {pk} = %s", (item_id,))
        last = cur.fetchone()[0]
        _record(cur, pk, item_id, was, now, max(day, last) if last else day, url)
        source = row[3] or (url if url and len(url) <= 500 else None)
        cur.execute(f"UPDATE {table} SET {column} = %s, Ratings_Source = %s WHERE {pk} = %s", (new, source, item_id))


def history(kind: str, item_id: int) -> list[dict]:
    pk = KINDS[kind][1]
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute(f"""SELECT Rating_History_Id, Moodys, S_P, Fitch, Valid_From::text, Source FROM Credit_Rating_History
                        WHERE {pk} = %s ORDER BY Valid_From DESC NULLS LAST""", (item_id,))
        return [dict(zip(("id", "moodys", "sp", "fitch", "valid_from", "source"), r)) for r in cur.fetchall()]


def delete_history(row_id: int):
    """Remove an earlier rating typed in by mistake. The newest row stays: it is the rating the institution or issuer has now."""
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""SELECT EXISTS (SELECT 1 FROM Credit_Rating_History n WHERE n.Institutions_Id IS NOT DISTINCT FROM h.Institutions_Id
                              AND n.Issuers_Id IS NOT DISTINCT FROM h.Issuers_Id AND COALESCE(n.Valid_From, '-infinity'::date) > COALESCE(h.Valid_From, '-infinity'::date))
                       FROM Credit_Rating_History h WHERE h.Rating_History_Id = %s""", (row_id,))
        row = cur.fetchone()
        if not row:
            raise LookupError("No such entry")
        if not row[0]:
            raise ValueError("This is the current rating: change it above instead")
        cur.execute("DELETE FROM Credit_Rating_History WHERE Rating_History_Id = %s", (row_id,))


def on_date(conn, as_of: str) -> dict:
    """{('institution'|'issuer', id): (moodys, sp, fitch)} for those whose ratings have a history: what they were on that day, or the earliest known."""
    day = date.fromisoformat(as_of)
    out: dict = {}
    with conn.cursor() as cur:
        cur.execute("SELECT Institutions_Id, Issuers_Id, Moodys, S_P, Fitch, Valid_From FROM Credit_Rating_History ORDER BY Valid_From NULLS FIRST")
        for inst, iss, m, s, f, since in cur.fetchall():
            key = ("institution", inst) if inst is not None else ("issuer", iss)
            if key not in out or since is None or since <= day:
                out[key] = (m, s, f)
    return out


# ── alerts ───────────────────────────────────────────────────────────────────────────────────────

_VERB = (r"(?:up-?grad|down-?grad|outlook|credit rating|(?:cuts?|lowers?|raises?|lifts?|hikes?|affirms?|confirms?|assigns?|withdraws?)\b.{0,60}\brating"
         r"|investment[ -]grade|junk|αναβ[αά]θμ|υποβ[αά]θμ|προοπτικ|αξιολ[οό]γησ)")
# the agency and what it did, near each other. "S&P 500" and "S&P Global vs. …" are about the index and the share, so S&P needs the verb right next to it.
_RATING_NEWS = re.compile(rf"(?:moody['’]?s|fitch|standard (?:&|and) poor['’]?s|dbrs)\b.*{_VERB}|{_VERB}.*\b(?:moody['’]?s|fitch|standard (?:&|and) poor['’]?s|dbrs)"
                          rf"|\bs&p(?:\s+global)?(?:\s+ratings)?\s+(?:[\w'’-]+\s+){{0,2}}{_VERB}|{_VERB}.{{0,60}}\b(?:by|from|at)\s+s&p(?!\s*500)(?:\s+global)?\b", re.I)
_DOWN = re.compile(r"down-?grad|υποβ[αά]θμ|\bcuts?\b|\blowers?\b|negative|αρνητικ|junk", re.I)
_UP = re.compile(r"up-?grad|αναβ[αά]θμ|\braises?\b|\blifts?\b|\bhikes?\b|positive|θετικ", re.I)
# words that do not tell one company from another
_COMMON = set("""the and bank banks holding holdings group company corp corporation inc plc ltd limited sa ag nv se finance financial capital services international global
    national hellenic greek athens class ordinary shares trust fund etf ucits public power general first united american european digital technology technologies systems industries
    industry energy real estate water supply insurance invest investment investments securities markets motor data media network networks interactive brokers thessaloniki""".split())


def telling_word(name: str) -> str | None:
    words = [w for w in re.findall(r"[^\W\d_]+", name.lower()) if len(w) > 2]
    return next((w for w in words if w not in _COMMON), words[0] if words else None)


def about(title: str, name: str, ticker: str | None = None) -> bool:
    """Whether a headline names this company: a telling word of its name, all the words when none is telling, or its ticker."""
    words = [w for w in re.findall(r"[^\W\d_]+", name.lower()) if len(w) > 2]
    telling = [w for w in words if w not in _COMMON]
    has = lambda w: re.search(rf"\b{re.escape(w)}\b", title, re.I)  # noqa: E731
    if ticker:
        base = re.split(r"[.\-]", ticker)[0]
        if len(base) > 2 and re.search(rf"\b{re.escape(base)}\b", title):
            return True
    return bool(has(telling[0])) if telling else len(words) > 1 and all(has(w) for w in words[:2])


def _subjects(cur) -> list[dict]:
    """The banks and brokers you use, the shares you hold, and the states whose bonds you hold: each with the News source to look in (None = every source)."""
    cur.execute("""SELECT i.Institutions_Id, i.Institutions_Name, i.Ratings_Checked, COALESCE(i.Moodys, i.S_P, i.Fitch) IS NOT NULL FROM Institutions i
                   WHERE EXISTS (SELECT 1 FROM Accounts a WHERE a.Institutions_Id = i.Institutions_Id AND a.Is_Active)""")
    banks = cur.fetchall()
    # two firms of one group ("Alpha Bank", "Alpha Finance"): the headline is about the one that is rated
    first = lambda n: next((w for w in re.findall(r"[^\W\d_]+", n.lower()) if len(w) > 2 and w not in _COMMON), n)  # noqa: E731
    rated = {first(n) for _, n, _, r in banks if r}
    banks = [b for b in banks if b[3] or first(b[1]) not in rated]
    out = [{"id": f"institution:{i}", "source": ("Institution", i), "name": n, "ticker": None, "checked": c, "kept": ("institution", i),
            "target": {"link": f"/static-data?tab=Institutions&edit={i}"}} for i, n, c, _ in banks]
    cur.execute("""SELECT s.Securities_Id, s.Securities_Name, s.Ticker, s.Securities_Type::text, s.ISIN, s.Sector,
                          iss.Issuers_Id, iss.Issuers_Name, iss.Country, iss.Is_Government, iss.Ratings_Checked
                   FROM Securities s LEFT JOIN Issuers iss ON iss.Issuers_Id = s.Issuer_Id
                   WHERE s.Securities_Type IN ('Stock','Bond') AND EXISTS (SELECT 1 FROM Holdings h WHERE h.Securities_Id = s.Securities_Id AND h.Quantity > 0)
                   ORDER BY s.Securities_Id""")
    from api.routers.country_exposure import _is_government
    from database.countries import COUNTRIES, isin_country
    seen = set()
    for sid, name, ticker, kind, isin, sector, iss, iss_name, country, gov, checked in cur.fetchall():
        if kind == "Bond" and _is_government(sector, iss_name, name, gov):
            country = COUNTRIES.get(country or isin_country(isin) or "")
            if country and country not in seen:
                seen.add(country)
                out.append({"id": f"state:{country}", "source": None, "name": country, "ticker": None, "checked": checked, "kept": ("issuer", iss) if iss else None,
                            "target": {"link": f"/static-data?tab=Issuers&edit={iss}"} if iss else {"securities_id": sid}})
            continue
        # two listings of one company would give the alert twice
        who = f"issuer:{iss}" if iss else f"security:{name.split('(')[0].strip().lower()}"
        if who not in seen:
            seen.add(who)
            out.append({"id": f"security:{sid}", "source": ("Security", sid), "name": iss_name or name, "ticker": ticker, "checked": checked,
                        "kept": ("issuer", iss) if iss else None, "target": {"securities_id": sid}})
    return out


def _state_named(title: str, country: str) -> bool:
    """The state itself is what is rated: "Fitch upgrades Greece to A-", not "Fitch upgrades Jumbo, sees growth in Greece"."""
    return bool(re.search(rf"(?:up-?grad\w*|down-?grad\w*|outlook (?:on|for)|affirms?|raises?|cuts?|lowers?|lifts?|rat(?:es|ing) (?:on|of|for))\s+(?:its\s+)?{re.escape(country)}\b(?!['’]s\s+(?!credit|sovereign|rating|outlook|debt))"
                          rf"|\b{re.escape(country)}['’]s\s+(?:\w+\s+){{0,2}}(?:credit|sovereign|rating|outlook)|\b{re.escape(country)}\s+(?:up-?graded|down-?graded)", title, re.I))


def _kept(cur) -> tuple[dict, dict]:
    """The ratings of every institution and issuer, and the place of each rating in its agency's scale (1 = best)."""
    now = {}
    for kind, (table, pk) in KINDS.items():
        cur.execute(f"SELECT {pk}, Moodys, S_P, Fitch FROM {table}")
        now.update({(kind, i): {"moodys": m, "sp": s, "fitch": f} for i, m, s, f in cur.fetchall()})
    cur.execute("SELECT Credit_Ratings_LT_Id, Moodys, S_P, Fitch FROM Credit_Ratings_LT")
    rows = cur.fetchall()
    return now, {a: {r[n]: r[0] for r in rows} for n, a in enumerate(("moodys", "sp", "fitch"), 1)}


def get_news_alerts() -> list[dict]:
    """One alert for each rating event in the headlines of the last month. Headlines about the same agency within a week of each other are one event. Entering the
    rating, or marking it checked, on or after the day of the last headline clears it."""
    from database.rating_headlines import agencies, suggestion
    today = date.today()
    with db.get_db() as conn, conn.cursor() as cur:
        cur.execute("""SELECT Source_Type, Source_Id, Title, Published_At::date, Url FROM News_Items
                       WHERE Published_At >= %s AND Published_At < NOW() + INTERVAL '1 day' AND Title ~* 'moody|fitch|s&p|standard (&|and) poor|dbrs'
                       ORDER BY Published_At""", (today - timedelta(days=2 * NEWS_DAYS),))
        news = [r for r in cur.fetchall() if _RATING_NEWS.search(r[2])]
        subjects = _subjects(cur) if news else []
        now, scale = _kept(cur) if news else ({}, {})
    out = []
    for s in subjects:
        if s["source"]:
            # a bank is often named in the news of another one ("Fitch upgrades Eurobank and Alpha Bank")
            mine = [(t, d, u) for kind, i, t, d, u in news if (s["source"][0] == "Institution" or (kind, i) == s["source"]) and about(t, s["name"], s["ticker"])]
        else:
            mine = [(t, d, u) for _, _, t, d, u in news if _state_named(t, s["name"])]
        events: list[tuple[str, list]] = []
        for t, d, u in mine:
            who = "+".join(agencies(t))
            same = next((e for w, e in reversed(events) if w == who and (d - e[-1][1]).days <= 7), None)
            if same:
                same.append((t, d, u))
            else:
                events.append((who, [(t, d, u)]))
        for who, e in events:
            title, last, _ = e[-1]
            if (today - last).days > NEWS_DAYS or (s["checked"] and s["checked"] >= last):
                continue
            down, up = any(_DOWN.search(t) for t, _, _ in e), any(_UP.search(t) for t, _, _ in e)
            more = len({t.lower() for t, _, _ in e}) - 1
            a = {"level": "warning" if down and not up else "info", "type": "rating_news", "key": f"rating_news:{s['id']}:{who}:{e[0][1].isoformat()}", **s["target"],
                 "message": f"🏅 **Rating news** — {s['name']}: “{title.replace('*', '').strip()}” ({last.strftime('%d %b %Y')}{f', and {more} more' if more > 0 else ''})."}
            found = s["kept"] and s["kept"] in now and suggestion(e, s["name"], s["ticker"], now[s["kept"]], scale)
            if found:
                a["rating"] = {"kind": s["kept"][0], "id": s["kept"][1], "name": s["name"], **found}
            out.append(a)
    return out


def get_check_alerts() -> list[dict]:
    """One reminder for the banks and one for the issuers whose ratings were not checked for `ratingCheckDays` days (Tools → System → App Settings, 90 by default,
    0 = off). Only those that count: an active account, or a holding. One that was never rated nor checked is left alone."""
    from database.queries import _get_app_setting_lead_days
    days = _get_app_setting_lead_days("ratingCheckDays", 90)
    if days <= 0:
        return []
    due = datetime.now().date() - timedelta(days=days)
    out = []
    with db.get_db() as conn, conn.cursor() as cur:
        for kind, tab, used in (("institution", "Institutions", "SELECT 1 FROM Accounts a WHERE a.Institutions_Id = x.Institutions_Id AND a.Is_Active"),
                                ("issuer", "Issuers", "SELECT 1 FROM Securities s JOIN Holdings h ON h.Securities_Id = s.Securities_Id WHERE s.Issuer_Id = x.Issuers_Id AND h.Quantity > 0")):
            table, pk = KINDS[kind]
            cur.execute(f"""SELECT x.{pk}, x.{table}_Name, x.Ratings_Checked FROM {table} x
                            WHERE (x.Ratings_Checked <= %s OR (x.Ratings_Checked IS NULL AND COALESCE(x.Moodys, x.S_P, x.Fitch) IS NOT NULL)) AND EXISTS ({used})
                            ORDER BY x.{table}_Name""", (due,))
            rows = cur.fetchall()
            if not rows:
                continue
            names = ", ".join(r[1] for r in rows[:5]) + (f" and {len(rows) - 5} more" if len(rows) > 5 else "")
            # the key holds who and since when, so a dismissed reminder returns when another one becomes due
            out.append({"level": "info", "type": "rating_check", "key": f"rating_check:{kind}:" + ",".join(f"{r[0]}@{r[2] or ''}" for r in sorted(rows)),
                        "link": f"/static-data?tab={tab}" + (f"&edit={rows[0][0]}" if len(rows) == 1 else ""),
                        "message": f"🏅 **Check credit ratings** — not checked in the last {days} days: {names}."})
    return out
