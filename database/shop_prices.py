"""The price on a shop's product page, for the links saved in Reports → Home Inventory.

Only the shops in SHOPS are read by Oikos: one is added after its terms of use and its robots file were read and neither forbids it. A link to any other shop is
opened by you, and you type the price you see. Pages are read one at a time, slowly, when the monthly task runs or you press the button, never more.
"""
from __future__ import annotations

import json
import re
import time
from urllib.parse import urljoin, urlsplit
from urllib.robotparser import RobotFileParser

import requests

# host -> (name, what a product's address starts with). Plaisio: terms and robots file read on 2026-12-26.
SHOPS = {"www.plaisio.gr": ("Plaisio", "/product/")}
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; price-check)", "Accept": "text/html"}
PAUSE = 2.0
MAX_BYTES = 4_000_000
_LD = re.compile(r'<script[^>]*type="?application/ld\+json"?[^>]*>(.*?)</script>', re.S | re.I)


class PriceError(Exception):
    """The price could not be read; the text is shown to the user."""


def clean_link(v) -> str | None:
    """A web address as typed, or None. Anything but http(s) is refused: the link is opened from the page."""
    s = str(v or "").strip()
    if not s:
        return None
    if "://" not in s and re.match(r"[\w-]+(\.[\w-]+)+(/|$)", s):
        s = "https://" + s
    try:
        u = urlsplit(s)
        ok = u.scheme in ("http", "https") and bool(u.hostname) and not u.username and len(s) <= 1000 and not re.search(r"\s", s)
    except ValueError:
        ok = False
    if not ok:
        raise ValueError("The link must be a web address, starting with https://")
    return s


def shop_of(link: str | None) -> str | None:
    """The shop's name when Oikos can read the price behind this link itself, else None."""
    try:
        u = urlsplit(link or "")
        shop = SHOPS.get((u.hostname or "").lower())
        return shop[0] if shop and u.port in (None, 443) and u.path.startswith(shop[1]) else None
    except ValueError:
        return None


def _products(node):
    if isinstance(node, list):
        for x in node:
            yield from _products(x)
    elif isinstance(node, dict):
        kind = node.get("@type")
        if kind == "Product" or (isinstance(kind, list) and "Product" in kind):
            yield node
        yield from _products(node.get("@graph") or [])


def parse(html: str) -> tuple[float, str]:
    """(price, currency) of the page's product, from the data it publishes for search engines."""
    for block in _LD.findall(html):
        try:
            data = json.loads(block)
        except ValueError:
            continue
        for p in _products(data):
            offers = p.get("offers") or []
            for o in offers if isinstance(offers, list) else [offers]:
                if not isinstance(o, dict):
                    continue
                try:
                    price = float(o.get("price") or o.get("lowPrice"))
                except (TypeError, ValueError):
                    continue
                if 0 < price < 1e7:
                    return round(price, 2), str(o.get("priceCurrency") or "EUR").upper()[:3]
    raise PriceError("No price on the page: the product may no longer be sold.")


class Reader:
    """Reads several links in one go, asking each shop's robots file once and pausing between pages."""

    def __init__(self):
        self._robots: dict[str, RobotFileParser] = {}
        self._last = 0.0

    def _get(self, url: str) -> requests.Response:
        wait = PAUSE - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        try:
            return requests.get(url, headers=HEADERS, timeout=(10, 25), allow_redirects=False, stream=True)
        except requests.RequestException:
            raise PriceError("The shop did not answer.")
        finally:
            self._last = time.monotonic()

    @staticmethod
    def _text(r: requests.Response) -> str:
        body = b""
        try:
            for chunk in r.iter_content(65536):
                body += chunk
                if len(body) > MAX_BYTES:
                    raise PriceError("The page is too large to read.")
        except requests.RequestException:
            raise PriceError("The shop did not answer.")
        finally:
            r.close()
        return body.decode("utf-8", errors="replace")

    def _allowed(self, host: str, url: str) -> bool:
        if host not in self._robots:
            r = self._get(f"https://{host}/robots.txt")
            text = self._text(r)
            if r.status_code != 200 and r.status_code != 404:
                raise PriceError(f"The shop refused the request ({r.status_code}).")
            rules = RobotFileParser()
            rules.parse(text.splitlines() if r.status_code == 200 else [])
            self._robots[host] = rules
        return self._robots[host].can_fetch(HEADERS["User-Agent"], url)

    def price(self, link: str) -> tuple[float, str]:
        url = link
        for _ in range(4):
            if not shop_of(url):                      # also after a redirect: never leave the shop
                raise PriceError("The link no longer leads to a product of this shop.")
            u = urlsplit(url)
            host = (u.hostname or "").lower()
            url = f"https://{host}{u.path}"
            if not self._allowed(host, url):
                raise PriceError("The shop does not allow its pages to be read by a program.")
            r = self._get(url)
            if r.status_code in (301, 302, 303, 307, 308):
                url = urljoin(url, r.headers.get("Location", ""))
                r.close()
                continue
            if r.status_code != 200:
                r.close()
                raise PriceError("The page no longer exists." if r.status_code in (404, 410) else f"The shop refused the request ({r.status_code}).")
            return parse(self._text(r))
        raise PriceError("The link no longer leads to a product of this shop.")
