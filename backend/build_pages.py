"""Build the static site: copy docs/ and add crawlable HTML pages for search engines.

The map in docs/index.html loads every hike from hikes.json with JavaScript, so
search engines see a single, nearly empty page. This script writes one static
page per hike, a page per region and per tag, an index of all hikes, and a
sitemap, so every trail has its own URL with real text on it.

Usage: python backend/build_pages.py [--src docs] [--out _site]
Only the standard library is used, so CI needs no extra installs.
"""
import argparse
import hashlib
import json
import math
import re
import shutil
from collections import defaultdict
from html import escape
from pathlib import Path
from urllib.parse import quote, urlencode

SITE_NAME = "הייקר"
# The line under the name, the same on the map (docs/index.html) and every page.
SITE_TAGLINE = "מסלולי טיול בכל הארץ"
MIN_HIKES_FOR_TAG_PAGE = 3
NEARBY_COUNT = 6
NEARBY_MAX_KM = 25

# The same place listed by another source: names that share their distinctive
# words, close together. Common words (נחל, שביל, יער...) don't count as a match.
SAME_PLACE_MAX_KM = 3
SAME_PLACE_IGNORED_WORDS = set(
    "מסלול מסלולי טיול טיולים רגלי ברכב פרטי נגיש הליכה המלצה קק גן לאומי שמורת שמורה טבע פארק "
    "נחל שביל הר עין יער חניון מערת בית קטע מספר מעגלי משפחות ממושב".split()
)

# Rough north-to-south bands by latitude. Good enough to group trails; not an
# official administrative division.
REGIONS = [
    (32.45, "north", "צפון הארץ", "הגליל, הגולן, הכרמל והעמקים"),
    (31.85, "center", "מרכז הארץ", "השרון, השומרון ומישור החוף"),
    (31.45, "jerusalem", "ירושלים והשפלה", "הרי ירושלים והשפלה"),
    (30.30, "negev", "הנגב", "צפון הנגב, ים המלח, מדבר יהודה והמכתשים"),
    (-90.0, "eilat", "אילת והערבה", "הרי אילת והערבה הדרומית"),
]

# Short names for the source filter, the same as the map's ?source= values.
SOURCE_KEYS = {
    "www.tiuli.com": "tiuli",
    "www.kkl.org.il": "kkl",
    "www.parks.org.il": "parks",
}

SOURCE_NAMES = {
    "www.tiuli.com": "אתר טיולי",
    "www.kkl.org.il": "קק״ל",
    "www.parks.org.il": "רשות הטבע והגנים",
}

DIFFICULTY_ORDER = {"קל": 0, "בינוני": 1, "קשה": 2}

LEAFLET_CSS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css"
ASSET_VERSION = "20261226-r28"

# Shared with docs/index.html and docs/404.html: the theme is set before the
# first paint, from the visitor's saved choice or the system setting.
THEME_SCRIPT = """<meta name="theme-color" content="#e4eef4">
    <script>
        (function () {
            var saved = null;
            try { saved = localStorage.getItem('theme'); } catch (e) {}
            var dark = saved === 'dark';
            document.documentElement.dataset.theme = dark ? 'dark' : 'light';
            document.querySelector('meta[name="theme-color"]').content = dark ? '#0c1922' : '#e4eef4';
        })();
    </script>"""

FONTS = """<link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Hebrew:wght@400;600;700&family=Secular+One&display=swap">"""

THEME_TOGGLE = """<button class="theme-toggle" type="button" data-theme-toggle aria-label="מעבר למצב כהה"><svg class="icon-sun" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="icon-moon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z"/></svg></button>"""

# The trail-blaze map pin from the map app (docs/script.js createDifficultyIcon).
BLAZE_COLORS = {"קל": "#1f8a3b", "בינוני": "#1b5fc1", "קשה": "#d2231c"}
BLAZE_CLASSES = {"קל": "diff-easy", "בינוני": "diff-medium", "קשה": "diff-hard"}
LEAFLET_JS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"


def slugify(text: str) -> str:
    text = re.sub(r"[^\w֐-׿]+", "-", text.strip().lower())
    return text.strip("-_") or "hike"


# The Dead Sea shore and the desert above it sit at Jerusalem's latitude, but
# people plan them with the Negev (Ein Gedi, Masada, Ein Bokek together).
DEAD_SEA = {"min_lat": 31.0, "max_lat": 31.85, "min_lng": 35.3}


def region_for(lat: float, lng: float) -> dict:
    if DEAD_SEA["min_lat"] <= lat < DEAD_SEA["max_lat"] and lng >= DEAD_SEA["min_lng"]:
        lat = min(lat, 31.44)  # the Negev band
    for min_lat, slug, name, blurb in REGIONS:
        if lat >= min_lat:
            return {"slug": slug, "name": name, "blurb": blurb}
    raise ValueError(lat)


def distance_km(a, b) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(h))


def source_domain(hike: dict) -> str:
    return hike["source"].split("//")[1].split("/")[0]


def distinctive_words(name: str) -> set[str]:
    words = set()
    for word in re.findall(r"[א-ת]+", name):
        if len(word) > 3 and word[0] in "בלהומ":  # "במצודת" -> "מצודת", "לכוכב" -> "כוכב"
            word = word[1:]
        if len(word) > 1 and word not in SAME_PLACE_IGNORED_WORDS:
            words.add(word)
    return words


def is_same_place(a: dict, b: dict) -> bool:
    """The shorter name's distinctive words all appear in the longer one, and make up at least half of it."""
    words_a, words_b = distinctive_words(a["name"]), distinctive_words(b["name"])
    if not words_a or not words_b:
        return False
    shorter, longer = sorted((words_a, words_b), key=len)
    return (shorter <= longer and len(shorter) / len(longer) >= 0.5
            and distance_km(a["coords"], b["coords"]) <= SAME_PLACE_MAX_KM)


# The sources spell some tags differently; one page per idea. Keep in sync
# with TAG_ALIASES in docs/script.js.
TAG_ALIASES = {
    "מצפורים": "נוף ותצפית",  # KKL lookout points, not birdwatching
    "מסלולי אופניים": "מתאים לאופניים",
    "מעיין": "מים ומעיינות",
    "משפחתי": "מתאים למשפחות",
    "לילדים": "מתאים למשפחות",
}

# Hikes listed per region on /hikes/ before "all N" links to the region page.
INDEX_PER_REGION = 12
# Tag chips shown on /hikes/ before "more hike types".
INDEX_TOP_TAGS = 8

TRAIL_TILES = "https://israelhiking.osm.org.il/Hebrew/Tiles/{z}/{x}/{y}.png"


def in_place(name: str) -> str:
    """"ב" + place: the "ה" of a definite name folds into it (בנגב, not בהנגב)."""
    return "ב" + (name[1:] if name.startswith("ה") else name)


def tidy_name(name: str) -> str:
    """Display name: no quote marks wrapping the start of a name (they sort it first),
    spaced dashes between words, single spaces. Keep in sync with tidyName() in script.js."""
    name = " ".join(name.split())
    if name[:1] in "\"״'׳" and any(q in name[1:] for q in "\"״"):
        name = re.sub(r'^["״\']|(?<=\S)["״](?=\s|$)', "", name, count=2)
    name = re.sub(r"(\S)\s+[–-](?=\S)", r"\1 – ", name)
    name = re.sub(r"(?<=\S)[–-]\s+(\S)", r" – \1", name)
    return name.strip()


def canonical_tags(tags) -> list[str]:
    return list(dict.fromkeys(TAG_ALIASES.get(t, t) for t in (tags or [])))


def format_km(value: float) -> str:
    return f"{value:.1f}".rstrip("0").rstrip(".")


def blaze(difficulty: str) -> str:
    return f'<span class="blaze {BLAZE_CLASSES.get(difficulty, "diff-unknown")}" aria-hidden="true"></span>'


def difficulty_label(hike: dict) -> str:
    return hike["difficulty"] if hike["difficulty"] in DIFFICULTY_ORDER else "קושי לא ידוע"


def length_label(hike: dict) -> str:
    return f"{format_km(hike['length'])} ק״מ" if hike["length"] else "אורך לא ידוע"


def source_name(hike: dict) -> str:
    domain = source_domain(hike)
    return SOURCE_NAMES.get(domain, domain)


def map_view_for(hikes: list[dict]) -> dict:
    """Centre and zoom that fit these hikes on the map app."""
    lats = [h["coords"][0] for h in hikes]
    lngs = [h["coords"][1] for h in hikes]
    span = max(max(lats) - min(lats), max(lngs) - min(lngs), 0.05)
    zoom = max(7, min(12, int(math.log2(360 / span)) - 1))
    return {"lat": f"{(max(lats) + min(lats)) / 2:.5f}", "lng": f"{(max(lngs) + min(lngs)) / 2:.5f}", "zoom": zoom}


def load_hikes(path: Path) -> list[dict]:
    raw = json.loads(path.read_text(encoding="utf8"))
    hikes, seen_sources = [], set()
    for hike in raw:
        if hike["source"] in seen_sources:
            continue
        seen_sources.add(hike["source"])
        coords = hike.get("coords") or []
        if len(coords) != 2:
            continue
        hike = dict(hike)
        hike["coords"] = (float(coords[0]), float(coords[1]))
        hike["difficulty"] = (hike.get("difficulty") or "").strip()
        hike["tags"] = canonical_tags(hike.get("tags"))
        hike["region"] = region_for(*hike["coords"])
        hikes.append(hike)

    # Slugs come from the name; a name shared by several hikes gets a suffix
    # derived from its source URL, so URLs stay stable when the data reorders.
    by_slug = defaultdict(list)
    for hike in hikes:
        by_slug[slugify(hike["name"])].append(hike)
    used = set()
    for base, group in by_slug.items():
        for hike in group:
            slug = base if len(group) == 1 else f"{base}-{hashlib.sha1(hike['source'].encode()).hexdigest()[:6]}"
            while slug in used:
                slug += "-x"
            used.add(slug)
            hike["slug"] = slug
    # Tidy names for display after the slugs are fixed, so URLs stay the same.
    for hike in hikes:
        hike["name"] = tidy_name(hike["name"])
    return hikes


class Site:
    def __init__(self, base_url: str, out: Path):
        self.base_url = base_url.rstrip("/")
        self.out = out
        self.urls: list[str] = []

    def url(self, *parts: str) -> str:
        """Root-relative, percent-encoded URL for a directory page."""
        return "/" + "".join(quote(p) + "/" for p in parts)

    def write(self, parts: tuple[str, ...], html: str):
        target = self.out.joinpath(*parts, "index.html")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(html, encoding="utf8")
        self.urls.append(self.base_url + self.url(*parts))

    def page(self, *, parts, title, description, body, json_ld=None, head_extra="", crumbs=(), scripts=""):
        canonical = self.base_url + self.url(*parts)
        crumb_html = "".join(
            f'<li><a href="{escape(href)}">{escape(label)}</a></li>' for label, href in crumbs
        )
        ld = f'<script type="application/ld+json">{json.dumps(json_ld, ensure_ascii=False)}</script>' if json_ld else ""
        return f"""<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{escape(title)}</title>
    <meta name="description" content="{escape(description)}">
    <link rel="canonical" href="{escape(canonical)}">
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="{SITE_NAME}">
    <meta property="og:title" content="{escape(title)}">
    <meta property="og:description" content="{escape(description)}">
    <meta property="og:url" content="{escape(canonical)}">
    <meta property="og:image" content="{self.base_url}/favicon.png">
    <link rel="icon" href="/favicon.png">
    <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
    <link rel="manifest" href="/manifest.webmanifest">
    {THEME_SCRIPT}
    {FONTS}
    <link rel="stylesheet" href="/tokens.css?v={ASSET_VERSION}">
    <link rel="stylesheet" href="/pages.css?v={ASSET_VERSION}">
    <script src="/theme.js?v={ASSET_VERSION}" defer></script>
    {head_extra}
    {scripts}
    {ld}
</head>
<body>
    <header class="site-header">
        <a class="brand" href="/"><img src="/favicon.png" alt="" width="40" height="40"><span class="brand-lockup"><span class="brand-name">{SITE_NAME}</span><span class="brand-tag">{SITE_TAGLINE}</span></span></a>
        <nav><a href="/hikes/"{' aria-current="page"' if parts == ("hikes",) else ""}>כל המסלולים</a><a href="/">למפה</a>{THEME_TOGGLE}</nav>
    </header>
    <main>
        {f'<nav aria-label="פירורי לחם"><ol class="crumbs"><li><a href="/">{SITE_NAME}</a></li>{crumb_html}</ol></nav>' if crumbs else ''}
        {body}
    </main>
    <footer class="site-footer">
        <p>המידע על המסלולים נאסף מטיולי, קק״ל ורשות הטבע והגנים. הפרטים המלאים של כל מסלול נמצאים באתר המקור.</p>
        <p>נבנה על ידי טל סיטון · <a href="https://github.com/tal-sitton/Hiker" rel="noopener">קוד מקור</a> · <a href="https://www.paypal.com/donate/?hosted_button_id=QFJWKB7U7Y8VL" rel="noopener">לתרומה</a></p>
    </footer>
</body>
</html>
"""


def describe(hike: dict) -> str:
    """Meta description: the hike's name and what is known about it."""
    return f"{hike['name']}: {lead(hike)}"


def lead(hike: dict) -> str:
    diff = hike["difficulty"] if hike["difficulty"] in DIFFICULTY_ORDER else ""
    kind = f"מסלול {diff}" if diff else "מסלול"
    length = f" באורך {format_km(hike['length'])} ק״מ" if hike["length"] else ""
    text = f"{kind}{length} {in_place(hike['region']['name'])}"
    family = [t for t in ("מתאים למשפחות", "מתאים לכלבים", "הגעה בתחבורה ציבורית", "מעגלי") if t in hike["tags"]]
    if family:
        text += ", " + ", ".join(family)
    text += "."
    missing = [label for label, value in (("האורך", hike["length"]), ("רמת הקושי", diff)) if not value]
    if missing:
        verb = "לא פורסמו" if len(missing) > 1 else "לא פורסם"
        text += f" {' ו'.join(missing)} {verb} באתר המקור."
    return text


def hike_row(site: Site, hike: dict, extra: str = "") -> str:
    """A list row like the map app's: blaze, name, then length, difficulty and source.
    Unknown values are said, not left out, so a gap never looks like a loading glitch."""
    km = (f'<span class="km">{length_label(hike)}</span>' if hike["length"]
          else '<span class="km is-unknown">אורך לא ידוע</span>')
    diff = hike["difficulty"] if hike["difficulty"] in DIFFICULTY_ORDER else "unknown"
    data = (f' data-hike-row data-diff="{diff}" data-km="{hike["length"] or ""}" data-lat="{hike["coords"][0]:.4f}"'
            f' data-search="{escape(hike["name"] + " " + source_name(hike) + " " + hike["region"]["name"])}"'
            f' data-tags="{escape("|".join(hike["tags"]))}"'
            f' data-src="{SOURCE_KEYS.get(source_domain(hike), "other")}"')
    return (
        f'<li{data}>{blaze(hike["difficulty"])}<span class="row-text">'
        f'<a href="{site.url("hikes", hike["slug"])}">{escape(hike["name"])}</a>'
        f'<span class="meta">{km}<span>{escape(difficulty_label(hike))}</span>'
        f'<span>{escape(source_name(hike))}</span></span></span>{extra}</li>'
    )


def hike_list(site: Site, hikes: list[dict]) -> str:
    return f'<ul class="hike-list">{"".join(hike_row(site, h) for h in hikes)}</ul>'


def build_hike_page(site: Site, hike: dict, nearby: list[tuple[float, dict]], tag_pages: set[str],
                    same_place: list[dict]):
    lat, lng = hike["coords"]
    region = hike["region"]
    source = source_name(hike)
    # The slug names the hike exactly; names repeat across the data.
    map_link = "/?" + urlencode({"hike": hike["slug"], "lat": f"{lat:.5f}", "lng": f"{lng:.5f}", "zoom": 14})

    unknown = '<span class="is-unknown">לא ידוע</span>'
    facts = [
        ("רמת קושי", f'{blaze(hike["difficulty"])}{escape(hike["difficulty"]) if hike["difficulty"] in DIFFICULTY_ORDER else unknown}'),
        ("אורך", f'{format_km(hike["length"])} ק״מ' if hike["length"] else unknown),
        ("אזור", f'<a href="{site.url("regions", region["slug"])}">{escape(region["name"])}</a>'),
        ("מקור", escape(source)),
    ]
    facts_html = "".join(f'<div><dt>{k}</dt><dd>{v}</dd></div>' for k, v in facts)

    tags_html = ""
    if hike["tags"]:
        chips = [
            f'<a class="tag" href="{site.url("tags", slugify(t))}">{escape(t)}</a>' if t in tag_pages
            else f'<span class="tag">{escape(t)}</span>'
            for t in hike["tags"]
        ]
        tags_html = f'<h2>מאפייני המסלול</h2><div class="tags">{"".join(chips)}</div>'

    nearby_html = ""
    if nearby:
        items = "".join(
            hike_row(site, other, f'<span class="distance">{"באותו מקום" if dist < 0.1 else "במרחק " + format_km(dist) + " ק״מ"}</span>')
            for dist, other in nearby
        )
        nearby_html = f'<h2>מסלולים קרובים</h2><ul class="hike-list">{items}</ul>'

    same_place_html = ""
    if same_place:
        items = "".join(hike_row(site, other) for other in same_place)
        same_place_html = f'<h2>המסלול באתרים נוספים</h2><ul class="hike-list">{items}</ul>'

    body = f"""
        <article>
            <h1>{escape(hike["name"])}</h1>
            <p class="lead">{escape(lead(hike))}</p>
            <dl class="facts">{facts_html}</dl>
            <p class="facts-note">רמת הקושי והאורך כפי שפורסמו ב{escape(source)}.</p>
            <p class="actions">
                <a class="btn" href="{escape(hike["source"])}" target="_blank" rel="noopener">לפרטים ב{escape(source)}</a>
                <a class="btn btn-secondary" href="{escape(map_link)}">פתיחה במפה</a>
                <button type="button" class="btn btn-secondary" data-share aria-live="polite">שיתוף המסלול</button>
            </p>
            <p class="actions nav-actions">
                <span class="nav-label">ניווט למסלול:</span>
                <a class="btn btn-secondary" href="https://waze.com/ul?ll={lat},{lng}&amp;navigate=yes" target="_blank" rel="noopener" aria-label="ניווט למסלול ב-Waze">Waze</a>
                <a class="btn btn-secondary" href="https://www.google.com/maps/dir/?api=1&amp;destination={lat},{lng}" target="_blank" rel="noopener" aria-label="ניווט למסלול ב-Google Maps">Google Maps</a>
            </p>
            <script>
                // Send the hike to the family group: the phone's share sheet, or copy the link.
                document.addEventListener('click', async function (event) {{
                    var button = event.target.closest('.coord-copy');
                    if (!button) return;
                    try {{ await navigator.clipboard.writeText(button.dataset.coords); button.textContent = 'המיקום הועתק'; setTimeout(function () {{ button.textContent = 'העתקת המיקום'; }}, 2500); }}
                    catch (e) {{ window.prompt('המיקום:', button.dataset.coords); }}
                }});
                document.querySelector('[data-share]').addEventListener('click', async function () {{
                    var data = {{ title: document.querySelector('h1').textContent, url: location.href }};
                    if (navigator.share) {{ try {{ await navigator.share(data); }} catch (e) {{}} return; }}
                    try {{ await navigator.clipboard.writeText(data.url); var self = this; self.textContent = 'הקישור הועתק'; setTimeout(function () {{ self.textContent = 'שיתוף המסלול'; }}, 2500); }}
                    catch (e) {{ window.prompt('הקישור למסלול:', data.url); }}
                }});
            </script>
            <figure class="mini-map-figure">
                <div id="map" class="mini-map" data-lat="{lat}" data-lng="{lng}" data-color="{BLAZE_COLORS.get(hike["difficulty"], "#8d969c")}"></div>
                <figcaption><button type="button" class="coord-copy" aria-live="polite" data-coords="{lat:.5f}, {lng:.5f}">העתקת המיקום</button> <span dir="ltr">{lat:.5f}, {lng:.5f}</span></figcaption>
            </figure>
            {same_place_html}
            {tags_html}
            {nearby_html}
        </article>
        <script src="{LEAFLET_JS}"></script>
        <script>
            (function () {{
                var el = document.getElementById('map');
                var pos = [parseFloat(el.dataset.lat), parseFloat(el.dataset.lng)];
                // On touch screens a swipe over the map scrolls the page instead of panning.
                var map = L.map(el, {{ scrollWheelZoom: false, zoomControl: false, dragging: !L.Browser.mobile }}).setView(pos, 13);
                L.control.zoom({{ zoomInTitle: 'התקרבות', zoomOutTitle: 'התרחקות' }}).addTo(map);
                // The Israel Hiking Map's trail tiles: the marked trails this page is about.
                L.tileLayer('{TRAIL_TILES}', {{
                    maxNativeZoom: 16, maxZoom: 18,
                    attribution: '<a href="https://israelhiking.osm.org.il/" rel="noopener">Israel Hiking Map</a> · © OpenStreetMap'
                }}).addTo(map);
                // The map app's trail-blaze pin: a blaze on a dark signpost plate.
                var pin = '<svg class="blaze-pin" width="34" height="39" viewBox="0 0 26 30" aria-hidden="true">'
                    + '<path d="M4 1.5h18a2.5 2.5 0 0 1 2.5 2.5v15a2.5 2.5 0 0 1-2.5 2.5h-5.5L13 28.5 9.5 21.5H4A2.5 2.5 0 0 1 1.5 19V4A2.5 2.5 0 0 1 4 1.5Z" fill="#163447" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>'
                    + '<rect x="6" y="5.5" width="14" height="12" rx="1" fill="#fff"/>'
                    + '<rect x="6" y="9.5" width="14" height="4" fill="' + el.dataset.color + '"/></svg>';
                L.marker(pos, {{ icon: L.divIcon({{ className: 'blaze-marker', html: pin, iconSize: [34, 39], iconAnchor: [17, 38] }}), keyboard: false }}).addTo(map);
            }})();
        </script>"""

    json_ld = {
        "@context": "https://schema.org",
        "@type": "TouristAttraction",
        "name": hike["name"],
        "description": describe(hike),
        "url": site.base_url + site.url("hikes", hike["slug"]),
        "geo": {"@type": "GeoCoordinates", "latitude": lat, "longitude": lng},
        "isAccessibleForFree": True,
        "sameAs": hike["source"],
        **({"keywords": ", ".join(hike["tags"])} if hike["tags"] else {}),
    }
    title_bits = [hike["name"]]
    if hike["length"]:
        title_bits.append(f"מסלול {format_km(hike['length'])} ק״מ")
    title = " – ".join(title_bits) + f" | {SITE_NAME}"
    description = describe(hike)
    if hike["tags"]:
        description += " " + ", ".join(hike["tags"][:5]) + "."

    site.write(("hikes", hike["slug"]), site.page(
        parts=("hikes", hike["slug"]),
        title=title,
        description=description,
        body=body,
        json_ld=json_ld,
        head_extra=f'<link rel="stylesheet" href="{LEAFLET_CSS}">',
        crumbs=[("כל המסלולים", "/hikes/"), (region["name"], site.url("regions", region["slug"]))],
    ))


SEARCH_ICON = ('<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor"'
               ' stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>')
# The map's presets, same labels, under the same "אורך בק״מ" heading.
LENGTH_CHOICES = [("", "כל אורך"), ("0-3", "עד 3"), ("3-6", "3–6"), ("6-10", "6–10"), ("10-", "10 ומעלה")]


QUICK_TAGS = ["מתאים למשפחות", "מעגלי", "מים ומעיינות", "נגיש", "מתאים לכלבים"]


def sample_rank(hike: dict):
    """Complete facts first, then what families plan around; then by name.
    The order of every list page (and list.js's "מומלצים קודם")."""
    known = (hike["length"] > 0) + (hike["difficulty"] in DIFFICULTY_ORDER)
    handy = sum(t in hike["tags"] for t in ("מתאים למשפחות", "מעגלי", "הגעה בתחבורה ציבורית"))
    return (-known, -handy, hike["name"])


SORT_CHOICES = [("best", "מומלצים קודם"), ("name", "שם"), ("length", "אורך"),
                ("difficulty", "קושי"), ("north", "מצפון לדרום")]


def list_tools(*, scope: str, total: int, map_base: dict, skip_tag: str = "") -> str:
    """Search and filters above a hike list. Without JavaScript the form opens the map's
    search; docs/list.js turns it into a live filter on the page."""
    hidden = "".join(f'<input type="hidden" name="{escape(k)}" value="{escape(str(v))}">' for k, v in map_base.items())
    diffs = "".join(
        f'<label class="chip"><input type="checkbox" name="d" value="{d}">{blaze(d)}<span>{d}</span></label>'
        for d in ("קל", "בינוני", "קשה")
    ) + (f'<label class="chip"><input type="checkbox" name="d" value="unknown">{blaze("")}'
         f'<span>לא ידוע</span></label>')
    tags = "".join(
        f'<label class="chip"><input type="checkbox" name="t" value="{escape(t)}"><span>{escape(t)}</span></label>'
        for t in QUICK_TAGS if t != skip_tag
    )
    sources = "".join(
        f'<label class="chip"><input type="checkbox" name="s" value="{key}"><span>{escape(SOURCE_NAMES[domain])}</span></label>'
        for domain, key in SOURCE_KEYS.items()
    )
    lengths = "".join(
        f'<label class="chip"><input type="radio" name="len" value="{v}"{" checked" if not v else ""}>'
        f'<span>{label}</span></label>'
        for v, label in LENGTH_CHOICES
    )
    return f"""
        <form class="list-tools" role="search" action="/" method="get" data-scope="{scope}" data-total="{total}">
            {hidden}
            <div class="list-search">
                <label class="search-field">{SEARCH_ICON}<input type="search" name="q" placeholder="חיפוש לפי שם או מקום" aria-label="חיפוש מסלול לפי שם או מקום" autocomplete="off" enterkeyhint="search"></label>
                <button type="submit" class="btn btn-secondary list-submit">חיפוש במפה</button>
            </div>
            <fieldset class="list-filters" hidden disabled>
                <legend class="visually-hidden">סינון</legend>
                <details class="more-filters">
                    <summary>סינון: למי ומה, קושי, אורך ומקור <span class="more-count" hidden></span></summary>
                    <div class="filter-row quick-row">
                        <span class="row-label" id="lblWho-{scope}">למי ומה</span>
                        <div class="chip-row" role="group" aria-labelledby="lblWho-{scope}">{tags}</div>
                    </div>
                    <div class="filter-row">
                        <span class="row-label" id="lblDiff-{scope}">רמת קושי</span>
                        <div class="chip-row" role="group" aria-labelledby="lblDiff-{scope}">{diffs}</div>
                    </div>
                    <div class="filter-row">
                        <span class="row-label" id="lblLen-{scope}">אורך בק״מ</span>
                        <div class="chip-row" role="group" aria-labelledby="lblLen-{scope}">{lengths}</div>
                    </div>
                    <label class="check-row" data-unknown-row hidden><input type="checkbox" name="unk" checked>
                        <span>כולל מסלולים שאורכם לא פורסם</span></label>
                    <div class="filter-row">
                        <span class="row-label" id="lblSrc-{scope}">מקור המידע</span>
                        <div class="chip-row" role="group" aria-labelledby="lblSrc-{scope}">{sources}</div>
                    </div>
                </details>
            </fieldset>
            <div class="list-status">
                <p class="list-status-text" aria-live="polite">{total} מסלולים</p>
                <button type="button" class="list-clear" hidden>ניקוי</button>
                <label class="list-sort" hidden>סדר לפי <select name="sort" form="none">{"".join(f'<option value="{v}">{l}</option>' for v, l in SORT_CHOICES)}</select></label>
                <a class="btn btn-secondary list-map" data-map-link data-base="{escape(urlencode(map_base))}" href="/?{escape(urlencode(map_base))}">{"הצגת האזור על המפה" if "lat" in map_base else f"הצגת {total} המסלולים על המפה"}</a>
            </div>
            {'<div class="results-hint" data-page-hint hidden></div>' if scope == "page" else ""}
        </form>"""


LIST_SCRIPT = f'<script src="/list.js?v={ASSET_VERSION}" defer></script>'


def build_list_page(site: Site, parts, title, heading, intro, hikes, crumbs, map_base: dict, skip_tag: str = ""):
    by_region = defaultdict(list)
    for hike in hikes:
        by_region[hike["region"]["slug"]].append(hike)
    sections = []
    for _, slug, name, _ in REGIONS:
        group = sorted(by_region.get(slug, []), key=sample_rank)
        if group and len(by_region) > 1:
            sections.append(f'<section data-region-section><h2>{escape(name)} <small>({len(group)})</small></h2>'
                            f'{hike_list(site, group)}</section>')
        elif group:
            sections.append(f'<section data-region-section>{hike_list(site, group)}</section>')
    body = (
        f'<h1>{escape(heading)}</h1><p class="lead">{escape(intro)}</p>'
        f'{list_tools(scope="page", total=len(hikes), map_base=map_base, skip_tag=skip_tag)}'
        f'<div class="list-sections">{"".join(sections)}</div>'
    )
    json_ld = {
        "@context": "https://schema.org",
        "@type": "ItemList",
        "name": heading,
        "numberOfItems": len(hikes),
        "itemListElement": [
            {"@type": "ListItem", "position": i + 1, "url": site.base_url + site.url("hikes", h["slug"]), "name": h["name"]}
            for i, h in enumerate(hikes)
        ],
    }
    site.write(parts, site.page(parts=parts, title=title, description=intro, body=body, json_ld=json_ld,
                                crumbs=crumbs, scripts=LIST_SCRIPT))


def build(src: Path, out: Path):
    base_url = "https://" + (src / "CNAME").read_text(encoding="utf8").strip()
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(src, out)

    hikes = load_hikes(src / "hikes.json")
    site = Site(base_url, out)
    site.urls.append(base_url + "/")

    tag_counts = defaultdict(list)
    for hike in hikes:
        for tag in hike["tags"]:
            tag_counts[tag].append(hike)
    tag_pages = {t for t, group in tag_counts.items() if len(group) >= MIN_HIKES_FOR_TAG_PAGE}

    for hike in hikes:
        nearby = sorted(
            ((distance_km(hike["coords"], other["coords"]), other) for other in hikes if other is not hike),
            key=lambda pair: pair[0],
        )
        nearby = [(d, o) for d, o in nearby[:NEARBY_COUNT] if d <= NEARBY_MAX_KM]
        same_place = [
            other for other in hikes
            if source_domain(other) != source_domain(hike) and is_same_place(hike, other)
        ]
        build_hike_page(site, hike, nearby, tag_pages, same_place)

    for _, slug, name, blurb in REGIONS:
        group = [h for h in hikes if h["region"]["slug"] == slug]
        if not group:
            continue
        build_list_page(
            site, ("regions", slug),
            title=f"מסלולי טיול {in_place(name)} – {len(group)} מסלולים | {SITE_NAME}",
            heading=f"מסלולי טיול {in_place(name)}",
            intro=f"{len(group)} מסלולי טיול {in_place(name)}: {blurb}. לכל מסלול מופיעים אורך, רמת קושי, מאפיינים ומסלולים קרובים.",
            hikes=group,
            crumbs=[("כל המסלולים", "/hikes/")],
            map_base=map_view_for(group),
        )

    for tag in sorted(tag_pages):
        group = tag_counts[tag]
        build_list_page(
            site, ("tags", slugify(tag)),
            title=f"מסלולי טיול: {tag} – {len(group)} מסלולים | {SITE_NAME}",
            heading=f"מסלולי טיול: {tag}",
            intro=f"{len(group)} מסלולי טיול בישראל שסומנו \"{tag}\", מסודרים לפי אזור מצפון לדרום.",
            hikes=group,
            crumbs=[("כל המסלולים", "/hikes/")],
            map_base={"tags": tag},
            skip_tag=tag,
        )

    tag_link = lambda t: (f'<li><a href="{site.url("tags", slugify(t))}">{escape(t)} '
                          f'<span class="meta">{len(tag_counts[t])}</span></a></li>')
    # The quick tags already filter in place above; the grid lists the other tag pages.
    tags_by_size = sorted((t for t in tag_pages if t not in QUICK_TAGS), key=lambda t: -len(tag_counts[t]))
    top_tags, more_tags = tags_by_size[:INDEX_TOP_TAGS], tags_by_size[INDEX_TOP_TAGS:]
    tags_html = f'<ul class="link-grid">{"".join(tag_link(t) for t in top_tags)}</ul>'
    if more_tags:
        tags_html += (f'<details class="more-tags"><summary>עוד סוגי טיול ({len(more_tags)})</summary>'
                      f'<ul class="link-grid">{"".join(tag_link(t) for t in more_tags)}</ul></details>')

    by_region = defaultdict(list)
    for hike in hikes:
        by_region[hike["region"]["slug"]].append(hike)
    def index_section(slug: str, name: str) -> str:
        group = by_region[slug]
        sample = sorted(sorted(group, key=sample_rank)[:INDEX_PER_REGION], key=lambda h: h["name"])
        url = site.url("regions", slug)
        more = ""
        if len(group) > INDEX_PER_REGION:
            more = (f'<p class="more-link"><a href="{url}">'
                    f'לרשימה המלאה {escape(in_place(name))} ({len(group)})</a></p>')
        return (f'<section class="region-section"><h2><a href="{url}">{escape(name)}</a> <small>({len(group)})</small></h2>'
                f'<p class="section-note">{len(sample)} מתוך {len(group)}: מבחר מסלולים עם פרטים מלאים, בעיקר למשפחות ומעגליים</p>'
                f'{hike_list(site, sample)}{more}</section>')

    sections = "".join(index_section(slug, name) for _, slug, name, _ in REGIONS if by_region.get(slug))
    intro = f"{len(hikes)} מסלולי טיול בכל רחבי ישראל, מהגליל ועד אילת, עם אורך, רמת קושי ומאפיינים לכל מסלול."
    body = f"""
        <h1>כל מסלולי הטיול</h1>
        <p class="lead">{escape(intro)}</p>
        {list_tools(scope="all", total=len(hikes), map_base={})}
        <div id="searchResults" class="search-results" hidden>
            <ul class="hike-list"></ul>
            <p class="results-more" hidden></p>
            <div class="results-hint" hidden></div>
        </div>
        <div id="browse">
            {sections}
            <section class="topic-section"><h2>עמודי נושא</h2>{tags_html}</section>
        </div>"""
    site.write(("hikes",), site.page(
        parts=("hikes",),
        title=f"כל מסלולי הטיול בישראל – {len(hikes)} מסלולים | {SITE_NAME}",
        description=intro,
        body=body,
        scripts=LIST_SCRIPT,
    ))

    # The map app reads hikes.json; give each hike its page slug, so share
    # links and "open on the map" name exactly one hike, and its popup can link
    # to the hike's page.
    slug_by_source = {h["source"]: h["slug"] for h in hikes}
    app_hikes = json.loads((src / "hikes.json").read_text(encoding="utf8"))
    for hike in app_hikes:
        if hike.get("source") in slug_by_source:
            hike["slug"] = slug_by_source[hike["source"]]
        hike["tags"] = canonical_tags(hike.get("tags"))
        raw_name = hike.get("name") or ""
        hike["name"] = tidy_name(raw_name)
        # Older share links name the hike as the source spelled it.
        if hike["name"] != raw_name:
            hike["rawName"] = raw_name
        coords = hike.get("coords") or []
        if len(coords) == 2:
            hike["region"] = region_for(float(coords[0]), float(coords[1]))["name"]
    (out / "hikes.json").write_text(json.dumps(app_hikes, ensure_ascii=False), encoding="utf8")

    sitemap = "".join(f"<url><loc>{escape(u)}</loc></url>" for u in site.urls)
    (out / "sitemap.xml").write_text(
        f'<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{sitemap}</urlset>\n',
        encoding="utf8",
    )
    (out / "robots.txt").write_text(f"User-agent: *\nAllow: /\n\nSitemap: {base_url}/sitemap.xml\n", encoding="utf8")
    # 404.html suggests hike pages for old URLs; slugs are only known here, so list them for it.
    hike_pages = [
        {
            "name": h["name"],
            "length": h["length"],
            "source": SOURCE_NAMES.get(source_domain(h), ""),
            "src": SOURCE_KEYS.get(source_domain(h), "other"),
            "difficulty": h["difficulty"] if h["difficulty"] in DIFFICULTY_ORDER else "",
            "region": h["region"]["name"],
            "tags": h["tags"],
            "lat": round(h["coords"][0], 4),
            "url": site.url("hikes", h["slug"]),
        }
        for h in hikes
    ]
    (out / "hike-pages.json").write_text(json.dumps(hike_pages, ensure_ascii=False), encoding="utf8")
    print(f"Built {len(site.urls)} pages ({len(hikes)} hikes, {len(tag_pages)} tags) into {out}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    root = Path(__file__).resolve().parent.parent
    parser.add_argument("--src", type=Path, default=root / "docs")
    parser.add_argument("--out", type=Path, default=root / "_site")
    args = parser.parse_args()
    build(args.src, args.out)
