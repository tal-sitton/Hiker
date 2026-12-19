// Search and filters for the hike lists built in CI (/hikes/, region and tag pages).
// Without JavaScript the form still works: it opens the map with the search (/?q=).
//
// Region and tag pages already hold every hike of the page, so filtering hides rows.
// /hikes/ shows a sample per region; a search there reads every hike from
// /hike-pages.json (written by backend/build_pages.py) and lists the matches.
(function () {
    const form = document.querySelector('.list-tools');
    if (!form) return;

    const MAX_RESULTS = 60;
    const DIFF_CLASS = { 'קל': 'diff-easy', 'בינוני': 'diff-medium', 'קשה': 'diff-hard' };

    const scope = form.dataset.scope;
    const total = Number(form.dataset.total);
    const input = form.querySelector('input[name="q"]');
    const filters = form.querySelector('.list-filters');
    const status = form.querySelector('.list-status-text');
    const clearButton = form.querySelector('.list-clear');
    const mapLink = form.querySelector('[data-map-link]');
    const unknownRow = form.querySelector('[data-unknown-row]');
    const moreFilters = form.querySelector('.more-filters');
    const sortSelect = form.querySelector('select[name="sort"]');
    sortSelect.closest('.list-sort').hidden = false;
    const moreCount = form.querySelector('.more-count');
    // Wide screens have room for every filter; phones keep difficulty and
    // length folded so the results start near the top.
    // Wide screens hide the summary, so the filters must be open there,
    // also after a phone-width window is widened.
    const wide = window.matchMedia('(min-width: 601px)');
    if (wide.matches) moreFilters.open = true;
    wide.addEventListener('change', () => { if (wide.matches) moreFilters.open = true; });
    const results = document.getElementById('searchResults');
    const browse = document.getElementById('browse');

    filters.hidden = false;
    filters.disabled = false;
    form.classList.add('is-live');

    // Same as the map's search: no niqqud, quotes or dashes; words in any order.
    function searchText(text) {
        return (text || '')
            .normalize('NFKD')
            .replace(/[֑-ׇ]/g, '')
            .replace(/["'״׳`\-–־_.,()]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    function formatKm(km) {
        return `${Number(km.toFixed(km < 1 ? 2 : 1))} ק״מ`;
    }

    function readState() {
        const len = (form.querySelector('input[name="len"]:checked') || {}).value || '';
        const [min, max] = len.split('-');
        return {
            raw: input.value.trim(),
            words: searchText(input.value).split(' ').filter(Boolean),
            diffs: Array.from(form.querySelectorAll('input[name="d"]:checked')).map(box => box.value),
            srcs: Array.from(form.querySelectorAll('input[name="s"]:checked')).map(box => box.value),
            tags: Array.from(form.querySelectorAll('input[name="t"]:checked')).map(box => box.value),
            includeUnknown: form.querySelector('input[name="unk"]').checked,
            len,
            min: min === undefined || min === '' ? null : Number(min),
            max: max === undefined || max === '' ? null : Number(max),
        };
    }

    function isActive(state) {
        return state.words.length > 0 || state.diffs.length > 0 || state.srcs.length > 0 || state.tags.length > 0 || state.len !== '';
    }

    function matches(hike, state) {
        if (state.words.length && !state.words.every(word => hike.text.includes(word))) return false;
        if (state.diffs.length && !state.diffs.includes(hike.diff)) return false;
        if (state.srcs.length && !state.srcs.includes(hike.src)) return false;
        if (state.tags.length && !state.tags.every(tag => hike.tags.includes(tag))) return false;
        if (state.len) {
            if (hike.km === null) return state.includeUnknown;
            if (state.min !== null && hike.km < state.min) return false;
            if (state.max !== null && hike.km > state.max) return false;
        }
        return true;
    }

    // ---------- Where the hikes come from ----------

    const rows = Array.from(document.querySelectorAll('[data-hike-row]')).map(li => ({
        li,
        text: searchText(li.dataset.search),
        diff: li.dataset.diff,
        src: li.dataset.src,
        name: li.querySelector('a').textContent,
        lat: Number(li.dataset.lat),
        order: 0,
        tags: (li.dataset.tags || '').split('|').filter(Boolean),
        km: li.dataset.km ? Number(li.dataset.km) : null,
    }));

    rows.forEach((row, i) => { row.order = i; });

    // The page's own order is "complete facts first" (build_pages.sample_rank).
    const DIFF_ORDER = { 'קל': 1, 'בינוני': 2, 'קשה': 3 };
    function completeness(hike) {
        return (hike.km === null ? 1 : 0) + (DIFF_ORDER[hike.diff] ? 0 : 1);
    }
    const HANDY_TAGS = ['מתאים למשפחות', 'מעגלי', 'הגעה בתחבורה ציבורית'];
    function handiness(hike) {
        return HANDY_TAGS.filter(tag => hike.tags.includes(tag)).length;
    }
    function compareBy(sort) {
        const byName = (a, b) => a.name.localeCompare(b.name, 'he');
        if (sort === 'name') return byName;
        if (sort === 'length') return (a, b) => (a.km ?? Infinity) - (b.km ?? Infinity) || byName(a, b);
        if (sort === 'difficulty') return (a, b) => (DIFF_ORDER[a.diff] || 4) - (DIFF_ORDER[b.diff] || 4) || byName(a, b);
        if (sort === 'north') return (a, b) => b.lat - a.lat;
        return (a, b) => ('order' in a && 'order' in b && a.order !== undefined && b.order !== undefined
            ? a.order - b.order
            : completeness(a) - completeness(b) || handiness(b) - handiness(a) || byName(a, b));
    }
    function sortRows(sort) {
        const compare = compareBy(sort);
        document.querySelectorAll('[data-region-section] .hike-list').forEach(list => {
            const items = rows.filter(row => row.li.parentElement === list).sort(compare);
            items.forEach(row => list.appendChild(row.li));
        });
    }

    let index = null;
    let indexLoading = null;
    function loadIndex() {
        if (!indexLoading) {
            indexLoading = fetch('/hike-pages.json')
                .then(response => {
                    if (!response.ok) throw new Error(`hike-pages.json: ${response.status}`);
                    return response.json();
                })
                .then(hikes => {
                    index = hikes.map(hike => ({
                        ...hike,
                        text: searchText(`${hike.name} ${hike.source} ${hike.region}`),
                        tags: hike.tags || [],
                        diff: hike.difficulty || 'unknown',
                        km: hike.length || null,
                        order: undefined,
                    }));
                })
                .catch(error => {
                    // Let the next search try again instead of failing for good.
                    indexLoading = null;
                    throw error;
                });
        }
        return indexLoading;
    }

    function rowHtml(hike) {
        const km = hike.km === null
            ? '<span class="km is-unknown">אורך לא ידוע</span>'
            : `<span class="km">${formatKm(hike.km)}</span>`;
        const diff = hike.difficulty || 'קושי לא ידוע';
        return `<li><span class="blaze ${DIFF_CLASS[hike.difficulty] || 'diff-unknown'}" aria-hidden="true"></span>`
            + `<span class="row-text"><a href="${escapeHtml(hike.url)}">${escapeHtml(hike.name)}</a>`
            + `<span class="meta">${km}<span>${escapeHtml(diff)}</span>`
            + `<span>${escapeHtml(hike.region || '')}</span><span>${escapeHtml(hike.source || '')}</span></span></span></li>`;
    }

    // ---------- Showing the result ----------

    function mapHref(state) {
        const params = new URLSearchParams(mapLink.dataset.base || '');
        if (state.raw) params.set('q', state.raw);
        if (state.diffs.length) params.set('difficulty', state.diffs.join(','));
        if (state.srcs.length) params.set('source', state.srcs.join(','));
        if (state.tags.length) {
            const pageTags = (params.get('tags') || '').split(',').filter(Boolean);
            params.set('tags', [...pageTags, ...state.tags].join(','));
        }
        if (state.len) {
            if (state.min) params.set('lengthMin', state.min.toFixed(1));
            if (state.max !== null) params.set('lengthMax', state.max.toFixed(1));
            if (!state.includeUnknown) params.set('unknownLength', '0');
        }
        const query = params.toString();
        return query ? `/?${query}` : '/';
    }

    function showCount(count, state) {
        const active = isActive(state);
        if (!active) {
            // /hikes/ lists a sample per region; say so, so 898 isn't a broken promise.
            status.textContent = scope === 'all' && results.hidden
                ? `${total} מסלולים · מבחר מכל אזור למטה`
                : `${total} מסלולים`;
        } else if (count === 0) {
            const filtered = state.diffs.length > 0 || state.srcs.length > 0 || state.tags.length > 0 || state.len !== '';
            status.textContent = state.raw && filtered
                ? `אין מסלולים שמתאימים ל„${state.raw}” עם הסינון הזה`
                : state.raw
                    ? `אין מסלולים שמתאימים ל„${state.raw}”`
                    : 'אין מסלולים שמתאימים לסינון';
        } else {
            status.textContent = count === 1 ? 'מסלול אחד מתאים' : `${count} מסלולים מתאימים`;
        }
        clearButton.hidden = !active;
        mapLink.hidden = count === 0;
        mapLink.href = mapHref(state);
        // A region link opens the map on the region, where every hike nearby
        // shows too: a count there would promise a number the map won't show.
        const regionView = (mapLink.dataset.base || '').includes('lat=');
        mapLink.textContent = regionView ? 'הצגת האזור על המפה'
            : active
            ? (count === 1 ? 'הצגה על המפה' : `הצגת ${count} המסלולים על המפה`)
            : `הצגת ${total} המסלולים על המפה`;
    }

    function updatePageUrl(state) {
        const params = new URLSearchParams();
        if (state.raw) params.set('q', state.raw);
        if (state.diffs.length) params.set('d', state.diffs.join(','));
        if (state.srcs.length) params.set('s', state.srcs.join(','));
        if (state.tags.length) params.set('t', state.tags.join(','));
        if (state.len) params.set('len', state.len);
        if (state.len && !state.includeUnknown) params.set('unk', '0');
        if (sortSelect.value !== 'best') params.set('sort', sortSelect.value);
        const query = params.toString();
        history.replaceState(null, '', query ? `?${query}` : location.pathname);
    }

    let lastRun = 0;
    async function update() {
        const run = ++lastRun;
        const state = readState();
        updatePageUrl(state);
        unknownRow.hidden = !state.len;
        const folded = state.diffs.length + state.srcs.length + state.tags.length + (state.len ? 1 : 0);
        moreCount.hidden = folded === 0;
        moreCount.textContent = folded;

        if (scope === 'page') {
            let count = 0;
            rows.forEach(row => {
                const show = matches(row, state);
                row.li.hidden = !show;
                if (show) count++;
            });
            document.querySelectorAll('[data-region-section]').forEach(section => {
                section.hidden = !section.querySelector('[data-hike-row]:not([hidden])');
            });
            const pageHint = form.querySelector('[data-page-hint]');
            if (pageHint) {
                pageHint.hidden = count > 0;
                pageHint.innerHTML = count > 0 ? '' : pageHelp(state);
            }
            showCount(count, state);
            return;
        }

        // /hikes/: the sample stays until there's something to look for, or
        // an order the sample can't show (it is a few hikes from each region).
        if (!isActive(state) && sortSelect.value === 'best') {
            results.hidden = true;
            browse.hidden = false;
            showCount(total, state);
            return;
        }
        if (!index) {
            status.textContent = 'מחפש…';
            try {
                await loadIndex();
            } catch (error) {
                if (run !== lastRun) return;
                status.textContent = 'החיפוש לא נטען. אפשר לחפש על המפה.';
                mapLink.hidden = false;
                mapLink.href = mapHref(state);
                return;
            }
            if (run !== lastRun) return;
        }
        const found = index.filter(hike => matches(hike, state)).sort(compareBy(sortSelect.value));
        const list = results.querySelector('.hike-list');
        // A few past the cap aren't worth a "more" note: show them all.
        const shown = found.length <= MAX_RESULTS + 20 ? found.length : MAX_RESULTS;
        list.innerHTML = found.slice(0, shown).map(rowHtml).join('');
        list.hidden = found.length === 0;
        const more = results.querySelector('.results-more');
        more.hidden = shown === found.length;
        more.textContent = `מוצגים ${shown} הראשונים מתוך ${found.length}. אפשר לצמצם את החיפוש, או להציג את כולם על המפה.`;
        const hint = results.querySelector('.results-hint');
        hint.innerHTML = found.length === 0 ? emptyHelp(state) : '';
        hint.hidden = found.length === 0 ? false : true;
        results.hidden = false;
        browse.hidden = true;
        showCount(found.length, state);
    }

    // Nothing found: names that look like the query (typos, other spellings),
    // and how many the search finds without the filters.
    function bigrams(word) {
        const grams = new Set();
        for (let i = 0; i < word.length - 1; i++) grams.add(word.slice(i, i + 2));
        return grams;
    }
    function similarity(a, b) {
        const x = bigrams(a), y = bigrams(b);
        if (!x.size || !y.size) return 0;
        let shared = 0;
        x.forEach(gram => { if (y.has(gram)) shared++; });
        return (2 * shared) / (x.size + y.size);
    }
    function emptyHelp(state) {
        let html = '';
        if (state.words.length) {
            const scored = index.map(hike => {
                const words = hike.text.split(' ').filter(w => w.length > 2);
                const score = words.length ? state.words.reduce((sum, q) => sum + Math.max(...words.map(w => similarity(q, w))), 0) / state.words.length : 0;
                return { hike, score };
            }).filter(item => item.score >= 0.55).sort((a, b) => b.score - a.score).slice(0, 5);
            if (scored.length) {
                html += '<p class="results-hint-title">אולי התכוונתם לאחד מאלה?</p>'
                    + `<ul class="hike-list">${scored.map(item => rowHtml(item.hike)).join('')}</ul>`;
            }
            const filtered = state.diffs.length || state.srcs.length || state.tags.length || state.len;
            if (filtered) {
                const loose = index.filter(hike => state.words.every(word => hike.text.includes(word))).length;
                if (loose) html += `<p><button type="button" class="list-clear" data-drop-filters>בלי הסינון: ${loose} תוצאות</button></p>`;
            }
        }
        return html || '<p>נסו מילה אחרת מהשם, שם של מקום קרוב, או להסיר מסנן.</p>';
    }
    // Nothing on this page: drop the filters, or look for the name in every hike.
    function pageHelp(state) {
        let html = '';
        const filtered = state.diffs.length || state.srcs.length || state.tags.length || state.len;
        if (filtered) {
            const loose = rows.filter(row => state.words.every(word => row.text.includes(word))).length;
            if (loose) html += `<button type="button" class="list-clear" data-drop-filters>בלי הסינון: ${loose} תוצאות</button> `;
        }
        if (input.value.trim()) {
            const q = encodeURIComponent(input.value.trim());
            html += `<a class="more-link-inline" href="/hikes/?q=${q}">חיפוש „${escapeHtml(input.value.trim())}” בכל המסלולים</a>`;
        }
        return html ? `<p>${html}</p>` : '<p>נסו להסיר מסנן.</p>';
    }
    document.addEventListener('click', event => {
        if (!event.target.closest('[data-drop-filters]')) return;
        form.querySelectorAll('input[name="d"], input[name="s"], input[name="t"]').forEach(box => { box.checked = false; });
        form.querySelector('input[name="len"][value=""]').checked = true;
        update();
    });

    // ---------- Wiring ----------

    let timer = null;
    input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(update, 120);
    });
    form.addEventListener('change', event => {
        if (event.target === sortSelect) {
            sortRows(sortSelect.value);
            updatePageUrl(readState());
            if (scope === 'all') update();
            return;
        }
        if (event.target !== input) update();
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        clearTimeout(timer);
        await update();
        input.blur();
        // Enter on a phone: the keyboard closes; bring the first result up.
        const first = scope === 'page'
            ? document.querySelector('[data-hike-row]:not([hidden])')
            : results.querySelector('li');
        if (first && first.getBoundingClientRect().top > window.innerHeight * 0.6) {
            form.querySelector('.list-status').scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    });
    clearButton.addEventListener('click', () => {
        input.value = '';
        form.querySelectorAll('input[name="d"], input[name="s"], input[name="t"]').forEach(box => { box.checked = false; });
        form.querySelector('input[name="unk"]').checked = true;
        form.querySelector('input[name="len"][value=""]').checked = true;
        update();
        input.focus();
    });

    // A shared list link keeps its search.
    const params = new URLSearchParams(location.search);
    input.value = params.get('q') || '';
    (params.get('d') || '').split(',').forEach(value => {
        const box = form.querySelector(`input[name="d"][value="${CSS.escape(value)}"]`);
        if (box) box.checked = true;
    });
    (params.get('s') || '').split(',').forEach(value => {
        const box = form.querySelector(`input[name="s"][value="${CSS.escape(value)}"]`);
        if (box) box.checked = true;
    });
    (params.get('t') || '').split(',').forEach(value => {
        const box = form.querySelector(`input[name="t"][value="${CSS.escape(value)}"]`);
        if (box) box.checked = true;
    });
    form.querySelector('input[name="unk"]').checked = params.get('unk') !== '0';
    const lenBox = form.querySelector(`input[name="len"][value="${CSS.escape(params.get('len') || '')}"]`);
    if (lenBox) lenBox.checked = true;
    if (params.get('d') || params.get('len') || params.get('t') || params.get('s')) moreFilters.open = true;
    if (params.get('sort') && sortSelect.querySelector(`option[value="${CSS.escape(params.get('sort'))}"]`)) {
        sortSelect.value = params.get('sort');
        sortRows(sortSelect.value);
    }
    if (isActive(readState()) || (scope === 'all' && sortSelect.value !== 'best')) update();
    else showCount(total, readState());

    // Warm the index while the visitor reads, so the first keystroke is instant.
    if (scope === 'all') {
        input.addEventListener('focus', () => { loadIndex().catch(() => {}); }, { once: true });
    }
})();
