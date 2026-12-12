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
    (31.45, "jerusalem", "ירושלים והשפלה", "הרי ירושלים, השפלה ומדבר יהודה"),
    (30.30, "negev", "הנגב", "צפון הנגב, ים המלח והמכתשים"),
    (-90.0, "eilat", "אילת והערבה", "הרי אילת והערבה הדרומית"),
]

SOURCE_NAMES = {
    "www.tiuli.com": "טיולי",
    "www.kkl.org.il": "קק״ל",
    "www.parks.org.il": "רשות הטבע והגנים",
}

DIFFICULTY_ORDER = {"קל": 0, "בינוני": 1, "קשה": 2}

LEAFLET_CSS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css"
LEAFLET_JS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"


def slugify(text: str) -> str:
    text = re.sub(r"[^\w֐-׿]+", "-", text.strip().lower())
    return text.strip("-_") or "hike"


def region_for(lat: float) -> dict:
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


def format_km(value: float) -> str:
    return f"{value:.1f}".rstrip("0").rstrip(".")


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
        hike["region"] = region_for(hike["coords"][0])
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

    def page(self, *, parts, title, description, body, json_ld=None, head_extra="", crumbs=()):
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
    <link rel="stylesheet" href="/pages.css">
    {head_extra}
    {ld}
</head>
<body>
    <header class="site-header">
        <a class="brand" href="/"><img src="/favicon.png" alt="" width="32" height="32">{SITE_NAME}</a>
        <nav><a href="/hikes/">כל המסלולים</a><a href="/">למפה</a></nav>
    </header>
    <main>
        <nav aria-label="פירורי לחם"><ol class="crumbs"><li><a href="/">{SITE_NAME}</a></li>{crumb_html}</ol></nav>
        {body}
    </main>
    <footer class="site-footer">
        נבנה על ידי טל סיטון · <a href="https://github.com/tal-sitton/Hiker" rel="noopener">קוד מקור</a>
        · המידע על המסלולים נאסף מטיולי, קק״ל ורשות הטבע והגנים
    </footer>
</body>
</html>
"""


def describe(hike: dict) -> str:
    diff = hike["difficulty"] if hike["difficulty"] in DIFFICULTY_ORDER else ""
    kind = f"מסלול {diff}" if diff else "מסלול"
    length = f" באורך {format_km(hike['length'])} ק״מ" if hike["length"] else ""
    return f"{hike['name']}: {kind}{length} ב{hike['region']['name']}."


def hike_list(site: Site, hikes: list[dict]) -> str:
    items = []
    for hike in hikes:
        meta = []
        if hike["length"]:
            meta.append(f"{format_km(hike['length'])} ק״מ")
        if hike["difficulty"] in DIFFICULTY_ORDER:
            meta.append(hike["difficulty"])
        items.append(
            f'<li><a href="{site.url("hikes", hike["slug"])}">{escape(hike["name"])}</a>'
            f'<span class="meta">{escape(" · ".join(meta))}</span></li>'
        )
    return f'<ul class="hike-list">{"".join(items)}</ul>'


def build_hike_page(site: Site, hike: dict, nearby: list[tuple[float, dict]], tag_pages: set[str],
                    same_place: list[dict]):
    lat, lng = hike["coords"]
    region = hike["region"]
    domain = source_domain(hike)
    source_name = SOURCE_NAMES.get(domain, domain)
    map_link = "/?" + urlencode({"hike": hike["name"], "lat": f"{lat:.5f}", "lng": f"{lng:.5f}", "zoom": 14})

    facts = [("אזור", f'<a href="{site.url("regions", region["slug"])}">{escape(region["name"])}</a>')]
    if hike["length"]:
        facts.append(("אורך", f"{format_km(hike['length'])} ק״מ"))
    facts.append(("רמת קושי", escape(hike["difficulty"] or "לא ידוע")))
    facts.append(("נקודת ציון", f"{lat:.5f}, {lng:.5f}"))
    facts_html = "".join(f"<dt>{k}</dt><dd>{v}</dd>" for k, v in facts)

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
            f'<li><a href="{site.url("hikes", other["slug"])}">{escape(other["name"])}</a>'
            f'<span class="meta">{format_km(dist)} ק״מ מכאן'
            f'{" · " + format_km(other["length"]) + " ק״מ אורך" if other["length"] else ""}</span></li>'
            for dist, other in nearby
        )
        nearby_html = f'<h2>מסלולים קרובים</h2><ul class="hike-list">{items}</ul>'

    same_place_html = ""
    if same_place:
        items = "".join(
            f'<li><a href="{site.url("hikes", other["slug"])}">{escape(other["name"])}</a>'
            f'<span class="meta">{escape(SOURCE_NAMES.get(source_domain(other), source_domain(other)))}</span></li>'
            for other in same_place
        )
        same_place_html = f'<h2>המסלול באתרים נוספים</h2><ul class="hike-list">{items}</ul>'

    body = f"""
        <article>
            <h1>{escape(hike["name"])}</h1>
            <p class="lead">{escape(describe(hike))}</p>
            <dl class="facts">{facts_html}</dl>
            <div id="map" class="mini-map" data-lat="{lat}" data-lng="{lng}"></div>
            <p class="actions">
                <a class="btn" href="{escape(map_link)}">פתיחה במפת הטיולים</a>
                <a class="btn btn-secondary" href="{escape(hike["source"])}" rel="noopener">פרטים מלאים ב{escape(source_name)}</a>
                <a class="btn btn-secondary" href="https://www.google.com/maps/dir/?api=1&amp;destination={lat},{lng}" rel="noopener">ניווט לנקודת ההתחלה</a>
            </p>
            {same_place_html}
            {tags_html}
            {nearby_html}
        </article>
        <script src="{LEAFLET_JS}"></script>
        <script>
            (function () {{
                var el = document.getElementById('map');
                var pos = [parseFloat(el.dataset.lat), parseFloat(el.dataset.lng)];
                var map = L.map(el, {{ scrollWheelZoom: false }}).setView(pos, 13);
                L.tileLayer('https://{{s}}.tile.openstreetmap.org/{{z}}/{{x}}/{{y}}.png', {{
                    maxZoom: 19, attribution: '© OpenStreetMap'
                }}).addTo(map);
                L.marker(pos).addTo(map);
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


def build_list_page(site: Site, parts, title, heading, intro, hikes, crumbs):
    by_region = defaultdict(list)
    for hike in hikes:
        by_region[hike["region"]["slug"]].append(hike)
    sections = []
    for _, slug, name, _ in REGIONS:
        group = sorted(by_region.get(slug, []), key=lambda h: h["name"])
        if group and len(by_region) > 1:
            sections.append(f'<h2>{escape(name)} <small>({len(group)})</small></h2>{hike_list(site, group)}')
        elif group:
            sections.append(hike_list(site, group))
    body = f'<h1>{escape(heading)}</h1><p class="lead">{escape(intro)}</p>{"".join(sections)}'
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
    site.write(parts, site.page(parts=parts, title=title, description=intro, body=body, json_ld=json_ld, crumbs=crumbs))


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
            title=f"מסלולי טיול ב{name} – {len(group)} מסלולים | {SITE_NAME}",
            heading=f"מסלולי טיול ב{name}",
            intro=f"{len(group)} מסלולי טיול ב{name}: {blurb}. לכל מסלול מופיעים אורך, רמת קושי, מאפיינים ומסלולים קרובים.",
            hikes=group,
            crumbs=[("כל המסלולים", "/hikes/")],
        )

    for tag in sorted(tag_pages):
        group = tag_counts[tag]
        build_list_page(
            site, ("tags", slugify(tag)),
            title=f"מסלולי טיול: {tag} – {len(group)} מסלולים | {SITE_NAME}",
            heading=f"מסלולי טיול: {tag}",
            intro=f"{len(group)} מסלולי טיול בישראל בתגית \"{tag}\", מסודרים לפי אזור מצפון לדרום.",
            hikes=group,
            crumbs=[("כל המסלולים", "/hikes/")],
        )

    region_links = "".join(
        f'<li><a href="{site.url("regions", slug)}">{escape(name)}</a></li>'
        for _, slug, name, _ in REGIONS if any(h["region"]["slug"] == slug for h in hikes)
    )
    tag_links = "".join(
        f'<li><a href="{site.url("tags", slugify(t))}">{escape(t)}</a> <span class="meta">({len(tag_counts[t])})</span></li>'
        for t in sorted(tag_pages, key=lambda t: -len(tag_counts[t]))
    )
    by_region = defaultdict(list)
    for hike in hikes:
        by_region[hike["region"]["slug"]].append(hike)
    sections = "".join(
        f'<h2>{escape(name)} <small>({len(by_region[slug])})</small></h2>'
        f'{hike_list(site, sorted(by_region[slug], key=lambda h: h["name"]))}'
        for _, slug, name, _ in REGIONS if by_region.get(slug)
    )
    intro = f"{len(hikes)} מסלולי טיול בכל רחבי ישראל, מהגליל ועד אילת, עם אורך, רמת קושי ומאפיינים לכל מסלול."
    body = f"""
        <h1>כל מסלולי הטיול</h1>
        <p class="lead">{escape(intro)} אפשר גם <a href="/">לחפש ולסנן על המפה</a>.</p>
        <h2>לפי אזור</h2><ul class="link-grid">{region_links}</ul>
        <h2>לפי סוג טיול</h2><ul class="link-grid">{tag_links}</ul>
        {sections}"""
    site.write(("hikes",), site.page(
        parts=("hikes",),
        title=f"כל מסלולי הטיול בישראל – {len(hikes)} מסלולים | {SITE_NAME}",
        description=intro,
        body=body,
    ))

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
