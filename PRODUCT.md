# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Casual and family hikers in Israel, Hebrew speakers, choosing a hike for an upcoming day out, often on a phone. They want something in the right area, of a manageable length, that fits who is coming (kids, dogs, accessibility needs, public transport).

## Product Purpose
Hiker (הייקר) gathers the hiking trails published by Israel Nature and Parks Authority (parks.org.il), Tiuli (tiuli.com) and KKL (kkl.org.il) and puts them on one map, so a hiker can find a suitable trail without searching three sites. Success: a visitor finds a hike that fits and follows through to its details on the source site.

## Positioning
- All three sources on one map, no jumping between sites.
- Fast filtering by length and tags, with results shown on the map.
- Map-first browsing: hikes are found by where they are, on a real trail map (Israel Hiking Map at close zoom).

## Operating Context
- Main experience: the map app at `/` (docs/index.html), with a filter and hike list sidebar on desktop and tabs plus a collapsible map panel on phones.
- Static, crawlable pages generated in CI by backend/build_pages.py: one page per hike (`/hikes/<slug>/`), per region (`/regions/<slug>/`), per tag (`/tags/<slug>/`), an index of all hikes (`/hikes/`), a sitemap and a 404 page that suggests hikes for old URLs. These pages exist only in the CI build, not in docs/.
- Hikes are shared by link: `/?hike=<name>&lat=&lng=&zoom=` opens the map on a hike with its popup.

## Capabilities and Constraints
- Must stay a static site with no backend, hosted on GitHub Pages (custom domain hiker.sitton.dev). Trail data comes from the Python scrapers in backend/ as hikes.json.
- Hebrew only, right-to-left. No English version is planned.
- Full trail details stay on the source sites. Hiker shows the essentials (name, location, length, difficulty, tags) and links out to the source rather than copying its content.
- Data gaps to design for: about 14% of hikes have no length, about 6% no difficulty, about 20% no tags. The same place can appear once per source.
- Terminology: difficulty levels קל / בינוני / קשה, plus לא ידוע when unknown. Lengths in ק״מ.
- Free, with no sign-up. A donation link (PayPal) is in the footer. Cloudflare Web Analytics is loaded.

## Brand Commitments
- Name: הייקר (Hiker). Tagline in use: "מסלולי טיול בכל הארץ". Logo: docs/favicon.png.
- The current trail-blaze look (difficulty markers styled as Israeli trail markings) is the incumbent identity, but the owner did not mark it as binding.

## Evidence on Hand
- Real data: 898 hikes in docs/hikes.json, with 25 tags across five regions.
- No testimonials, usage numbers or press. Don't invent any.

## Product Principles
1. Finding a fitting hike comes first: every screen should help narrow down to "this one, this weekend".
2. One map, every source: present the three sources as one collection while staying clear about where each hike's details live.
3. Send people to the source for details; Hiker is the place to find and compare.
4. Works on a phone in the field as well as on a desktop at home.
5. Stay simple to host: anything new has to work as static files.
