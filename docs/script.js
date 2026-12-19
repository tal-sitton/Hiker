// Initialize map
let map;
let markers = [];
let markerClusterGroup;
let allHikes = [];
let filteredHikes = [];
let maxLength = 100;
// The length filter in km. The slider is a view of it on a stretched scale
// (see buildLengthStops), so an exact value typed in the fields is kept.
let lengthRange = { min: 0, max: 100 };
let lengthStops = [];
let currentTileLayer;
let osmTileLayer;
let hikingTileLayer;
let mapStyleMode = 'auto';
const HIKING_MAP_ZOOM_THRESHOLD = 12;
const DEFAULT_MAP_VIEW = { lat: 31.25, lng: 35.2, zoom: 7 };
// Where the hikes are: Metula to Eilat, the coast to the Jordan.
const ISRAEL_BOUNDS = [[29.45, 34.25], [33.35, 35.9]];
const MAP_STYLE_MODES = new Set(['auto', 'israel', 'osm']);

// Initialize the app
document.addEventListener('DOMContentLoaded', function () {
    initMap();
    loadHikes();
    setupEventListeners();
});

// Initialize Leaflet map
function initMap() {
    const urlParams = new URLSearchParams(window.location.search);
    const lat = parseFloat(urlParams.get('lat'));
    const lng = parseFloat(urlParams.get('lng'));
    const zoom = parseInt(urlParams.get('zoom'));
    mapStyleMode = getMapStyleMode(urlParams.get('mapStyle'));
    showMapStyleSelection(mapStyleMode);

    map = L.map('map', { zoomControl: false });
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        map.setView([lat, lng], Number.isFinite(zoom) ? zoom : DEFAULT_MAP_VIEW.zoom);
    } else {
        // First visit: frame the country, not the region around it.
        // On phones the peeking sheet covers the bottom; frame above it.
        const peek = window.matchMedia('(max-width: 768px)').matches ? 96 : 12;
        map.fitBounds(ISRAEL_BOUNDS, { paddingTopLeft: [12, 12], paddingBottomRight: [12, peek] });
    }
    L.control.zoom({ zoomInTitle: 'התקרבות', zoomOutTitle: 'התרחקות' }).addTo(map);

    // Add scale control
    L.control.scale({ imperial: false }).addTo(map);

    osmTileLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap'
    });

    if (window.maplibregl && maplibregl.setRTLTextPlugin) {
        maplibregl.setRTLTextPlugin(
            'https://unpkg.com/@mapbox/mapbox-gl-rtl-text@0.2.3/mapbox-gl-rtl-text.min.js',
            null,
            true // Lazy load the plugin only when text is in arabic/hebrew
        );
    }

    // Keep the fast OSM layer visible while the detailed hiking style warms up.
    osmTileLayer.addTo(map);

    // The detailed trail map draws with WebGL. Where that's unavailable
    // (old phones, some battery savers, blocked GPUs) use the Israel Hiking
    // Map's ready-made image tiles instead, so the app still works.
    try {
        if (!window.L.maplibreGL || (window.maplibregl?.supported && !maplibregl.supported())) {
            throw new Error('WebGL map not supported');
        }
        hikingTileLayer = L.maplibreGL({
            // style: 'https://raw.githubusercontent.com/IsraelHikingMap/VectorMap/refs/heads/master/Styles/IHM.json',
            style: './IHM.json', // ⚠️ The remote style is broken (has value #00C00050 that doesn't work) so using local copy
            attribution: '© Israel Hiking Map'
        });
        hikingTileLayer.addTo(map);
    } catch (error) {
        console.warn('Trail map falls back to image tiles:', error);
        try { if (hikingTileLayer && map.hasLayer(hikingTileLayer)) map.removeLayer(hikingTileLayer); } catch (e) { /* half-added */ }
        hikingTileLayer = L.tileLayer('https://israelhiking.osm.org.il/Hebrew/Tiles/{z}/{x}/{y}.png', {
            maxNativeZoom: 16,
            maxZoom: 19,
            className: 'ihm-raster',
            attribution: '© Israel Hiking Map'
        }).addTo(map);
    }
    applyMapStyle();

    // Keep automatic mode tied to the current zoom level.
    map.on('zoomend', function () {
        if (mapStyleMode === 'auto') {
            applyMapStyle();
        }
    });

    // Update URL when map moves
    map.on('moveend', function () {
        const center = map.getCenter();
        const currentZoom = map.getZoom();

        const params = new URLSearchParams(window.location.search);
        params.set('lat', center.lat.toFixed(5));
        params.set('lng', center.lng.toFixed(5));
        params.set('zoom', currentZoom);

        writeUrlParams(params);
        onMapMoved();
    });
}

function getMapStyleMode(value) {
    return MAP_STYLE_MODES.has(value) ? value : 'auto';
}

function applyMapStyle() {
    const layer = mapStyleMode === 'israel'
        ? hikingTileLayer
        : mapStyleMode === 'osm'
            ? osmTileLayer
            : map.getZoom() >= HIKING_MAP_ZOOM_THRESHOLD
                ? hikingTileLayer
                : osmTileLayer;

    if (currentTileLayer === layer) {
        return;
    }

    setLayerVisible(osmTileLayer, layer === osmTileLayer);
    setLayerVisible(hikingTileLayer, layer === hikingTileLayer);
    currentTileLayer = layer;
}

function setLayerVisible(layer, visible) {
    if (typeof layer.setOpacity === 'function') {
        layer.setOpacity(visible ? 1 : 0);
    } else {
        layer.getContainer().style.opacity = visible ? '1' : '0';
    }
}

function updateMapStyle(value) {
    mapStyleMode = getMapStyleMode(value);
    applyMapStyle();

    const params = new URLSearchParams(window.location.search);
    if (mapStyleMode === 'auto') {
        params.delete('mapStyle');
    } else {
        params.set('mapStyle', mapStyleMode);
    }
    writeUrlParams(params);
}

// ---------- Data ----------

const SOURCE_NAMES = {
    'tiuli.com': 'אתר טיולי',
    'kkl.org.il': 'קק״ל',
    'parks.org.il': 'רשות הטבע והגנים',
};
// The filter's short names for the sites (and the ?source= URL values).
const SOURCE_KEYS = {
    'tiuli.com': 'tiuli',
    'kkl.org.il': 'kkl',
    'parks.org.il': 'parks',
};
const DIFFICULTIES = ['קל', 'בינוני', 'קשה'];
const DIFFICULTY_LABEL_UNKNOWN = 'קושי לא ידוע';
const MIN_HIKES_FOR_TAG_CHIP = 10;

// Missing data stays missing: a length of 0 means the source didn't publish
// one, and "לא ידוע" or an empty difficulty both mean unknown.
// The sources spell some tags differently; one chip per idea. Keep in sync
// with TAG_ALIASES in backend/build_pages.py.
const TAG_ALIASES = {
    'מצפורים': 'נוף ותצפית', // KKL lookout points, not birdwatching
    'מסלולי אופניים': 'מתאים לאופניים',
    'מעיין': 'מים ומעיינות',
    'משפחתי': 'מתאים למשפחות',
    'לילדים': 'מתאים למשפחות',
};

function canonicalTag(tag) {
    return TAG_ALIASES[tag] || tag;
}

// Search text: no niqqud, quotes (גרשיים) or dashes, so "עין גדי", "עין-גדי"
// and "ע״ג" spellings compare by their letters.
function searchText(text) {
    return (text || '')
        .normalize('NFKD')
        .replace(/[\u0591-\u05C7]/g, '')
        .replace(/["'״׳`\-–־_.,()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

// Display name: no quote marks wrapping the start (they sort it first), spaced
// dashes between words, single spaces. Keep in sync with tidy_name() in build_pages.py.
function tidyName(name) {
    let tidy = (name || '').replace(/\s+/g, ' ').trim();
    if (/^["״'׳]/.test(tidy) && /["״]/.test(tidy.slice(1))) {
        tidy = tidy.replace(/^["״']/, '').replace(/(\S)["״](?=\s|$)/, '$1');
    }
    return tidy
        .replace(/(\S)\s+[–-](?=\S)/g, '$1 – ')
        .replace(/(\S)[–-]\s+(\S)/g, '$1 – $2')
        .trim();
}

function normalizeHike(hike, index) {
    hike.id = index;
    // The build tidies names and keeps the original for older share links.
    hike.rawName = hike.rawName || hike.name;
    hike.name = tidyName(hike.name);
    hike.km = hike.length > 0 ? hike.length : null;
    hike.diff = DIFFICULTIES.includes((hike.difficulty || '').trim()) ? hike.difficulty.trim() : null;
    const host = hike.source ? (hike.source.split('//')[1] || '').split('/')[0].replace(/^www\./, '') : '';
    hike.sourceName = SOURCE_NAMES[host] || host;
    hike.sourceKey = SOURCE_KEYS[host] || 'other';
    hike.tags = Array.isArray(hike.tags) ? [...new Set(hike.tags.map(canonicalTag))] : [];
    hike.searchText = searchText(`${hike.name} ${hike.sourceName} ${hike.region || ''}`);
    return hike;
}

function formatKm(km) {
    return `${Number(km.toFixed(km < 1 ? 2 : 1))} ק״מ`;
}

function lengthHtml(hike) {
    return hike.km === null
        ? '<span class="km is-unknown">אורך לא ידוע</span>'
        : `<span class="km">${formatKm(hike.km)}</span>`;
}

function difficultyLabel(hike) {
    return hike.diff || DIFFICULTY_LABEL_UNKNOWN;
}

function getDifficultyClass(difficulty) {
    if (difficulty === 'קל') return 'diff-easy';
    if (difficulty === 'בינוני') return 'diff-medium';
    if (difficulty === 'קשה') return 'diff-hard';
    return 'diff-unknown';
}

// Trail-blaze colours; keep in sync with the --trail-* tokens in tokens.css
function getMarkerColor(difficulty) {
    if (difficulty === 'קשה') return {fill: '#d2231c'};
    if (difficulty === 'בינוני') return {fill: '#1b5fc1'};
    if (difficulty === 'קל') return {fill: '#1f8a3b'};
    return {fill: '#8d969c'};
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

// A hike's own page exists only in the CI build, which adds the slug.
function hikePageUrl(hike) {
    return hike.slug ? `/hikes/${encodeURIComponent(hike.slug)}/` : null;
}

// Share links name a hike by its page slug, which is unique and stable.
// Older links (and local runs without the build) use the name; names repeat,
// so the hike closest to the link's map position wins.
function hikeParamFor(hike) {
    return hike.slug || hike.name;
}

function findHikeFromParam(param, lat, lng) {
    const bySlug = allHikes.filter(h => h.slug && h.slug === param);
    const candidates = bySlug.length ? bySlug : allHikes.filter(h => h.name === param || h.rawName === param);
    if (candidates.length <= 1 || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return candidates[0] || null;
    }
    const dist = h => hasValidCoords(h)
        ? (Number(h.coords[0]) - lat) ** 2 + (Number(h.coords[1]) - lng) ** 2
        : Infinity;
    return candidates.reduce((best, h) => (dist(h) < dist(best) ? h : best));
}

function hasValidCoords(hike) {
    if (!Array.isArray(hike.coords) || hike.coords.length < 2) {
        return false;
    }
    const latitude = Number(hike.coords[0]);
    const longitude = Number(hike.coords[1]);
    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
        && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

// Load hikes from JSON
async function loadHikes() {
    try {
        const response = await fetch('hikes.json');
        if (!response.ok) {
            throw new Error('Failed to load hikes.json');
        }
        allHikes = (await response.json()).map(normalizeHike);
        filteredHikes = [...allHikes];
        unknownLengthCount = allHikes.filter(h => h.km === null).length;
        document.getElementById('unknownLengthCount').textContent = unknownLengthCount;

        maxLength = Math.max(...allHikes.map(hike => hike.km || 0));
        maxLength = Math.ceil(maxLength / 5) * 5; // Round up to nearest 5
        buildLengthStops();
        ['lengthMin', 'lengthMax'].forEach(id => { document.getElementById(id).max = lengthStops.length - 1; });
        lengthRange = { min: 0, max: maxLength };

        populateTagFilters();
        restoreFiltersFromUrl();
        // A link with a search (?q=) shows it: the search lives on the list tab.
        if (document.getElementById('hikeSearch').value.trim()) switchTab('hikes', { openSheet: false });
        updateRangeSliderTrack(false);
        clustersReady.then(openHikeFromUrl);
    } catch (error) {
        console.error('Error loading hikes:', error);
        document.getElementById('hikesList').innerHTML = `
            <li class="list-message">
                לא הצלחנו לטעון את המסלולים
                <small>נסו לרענן את הדף בעוד רגע</small>
                <button type="button" class="btn-reset" onclick="location.reload()">רענון</button>
            </li>
        `;
        document.getElementById('filterSummary').innerHTML = '<span>המסלולים לא נטענו</span>';
        setMapStatus('המסלולים לא נטענו', true);
    }
}

// ---------- Controls ----------

function setupEventListeners() {
    // While dragging, move the thumb/track/inputs immediately but filter at a
    // throttled rate; filter once more, right away, when the drag ends.
    ['min', 'max'].forEach(which => {
        const slider = document.getElementById(which === 'min' ? 'lengthMin' : 'lengthMax');
        slider.addEventListener('input', () => {
            syncLengthInput(which);
            scheduleFilters();
        });
        slider.addEventListener('change', applyFiltersNow);
    });
    document.getElementById('lengthMinInput').addEventListener('change', () => syncRangeFromInput('min'));
    document.getElementById('lengthMaxInput').addEventListener('change', () => syncRangeFromInput('max'));
    document.getElementById('lengthMinInput').addEventListener('keydown', handleLengthInputKeydown);
    document.getElementById('lengthMaxInput').addEventListener('keydown', handleLengthInputKeydown);
    document.getElementById('lengthPresets').addEventListener('click', event => {
        const preset = event.target.closest('[data-min]');
        if (preset) applyLengthPreset(preset);
    });
    document.getElementById('includeUnknownLength').addEventListener('change', () => applyFilters());
    document.getElementById('difficultyFilter').addEventListener('change', () => applyFilters());
    document.getElementById('sourceFilter').addEventListener('change', () => applyFilters());
    document.getElementById('tagFilter').addEventListener('change', () => applyFilters());
    document.getElementById('locateBtn').addEventListener('click', locateMe);
    document.getElementById('hikesList').addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const rows = [...document.querySelectorAll('.hike-row-btn')];
        const index = rows.indexOf(document.activeElement);
        if (index === -1) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0
            : event.key === 'End' ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
        rows[index].tabIndex = -1;
        rows[next].tabIndex = 0;
        rows[next].focus();
    });
    // Escape closes an open hike and returns to its row in the list.
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !document.querySelector('.leaflet-popup')) return;
        map.closePopup();
        document.querySelector(`.hike-row-btn[data-hike-id="${selectedHikeId}"]`)?.focus();
    });
    // Leaflet's popup close button: Hebrew name.
    map.on('popupopen', event => {
        event.popup.getElement()?.querySelector('.leaflet-popup-close-button')?.setAttribute('aria-label', 'סגירת החלון');
    });
    document.getElementById('map').addEventListener('click', event => {
        const button = event.target.closest('.popup-share');
        if (!button) return;
        const hike = allHikes.find(h => h.id === Number(button.dataset.hikeId));
        if (hike) shareHike(hike);
    });

    // Search narrows as you type; the list waits a beat so typing stays smooth.
    const search = document.getElementById('hikeSearch');
    let searchTimer = null;
    search.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => applyFilters(), 120);
    });
    search.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            clearTimeout(searchTimer);
            applyFilters();
            search.blur();
        }
    });
    document.querySelectorAll('input[name="tagLogic"]').forEach(input => input.addEventListener('change', () => applyFilters()));
    document.getElementById('tagsToggle').addEventListener('click', () => {
        const toggle = document.getElementById('tagsToggle');
        setSectionOpen(toggle, toggle.getAttribute('aria-expanded') !== 'true');
    });
    document.getElementById('sortBy').addEventListener('change', () => applyFilters());
    document.getElementById('inViewOnly').addEventListener('change', () => {
        updateUrlParam('area', document.getElementById('inViewOnly').checked ? 'map' : null);
        refreshList();
    });
    document.getElementById('resetFilters').addEventListener('click', resetFilters);
    document.getElementById('hikesList').addEventListener('click', event => {
        const row = event.target.closest('[data-hike-id]');
        if (row) { lastActivatedRowId = Number(row.dataset.hikeId); selectHike(lastActivatedRowId); }
    });
    document.getElementById('minimizeBtn').addEventListener('click', toggleSidebar);
    document.getElementById('expandBtn').addEventListener('click', toggleSidebar);
    document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    // Tablist keyboard pattern: arrows move between the two tabs.
    document.querySelector('.mobile-tabs').addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const current = document.querySelector('.tab-btn[aria-selected="true"]').dataset.tab;
        // Filters is the first tab, the list the last.
        const next = event.key === 'Home' ? 'filters'
            : event.key === 'End' ? 'hikes'
            : current === 'hikes' ? 'filters' : 'hikes';
        switchTab(next);
        document.querySelector(`.tab-btn[data-tab="${next}"]`).focus();
    });
    setupSheet();
    setupMapStyleMenu();
    document.getElementById('mapPanelToggle').addEventListener('click', () => {
        setMapPanelOpen(!document.getElementById('mapPanel').classList.contains('is-open'));
    });
    map.on('click', () => setMapPanelOpen(false));
    map.on('popupopen', () => setMapPanelOpen(false));
}

function setSectionOpen(toggle, open) {
    toggle.setAttribute('aria-expanded', String(open));
    document.getElementById(toggle.getAttribute('aria-controls')).hidden = !open;
}

function handleLengthInputKeydown(event) {
    if (event.key === 'Enter') {
        event.target.blur();
    }
}

// Most hikes are under 10 km, so a straight 0–90 scale left the useful part a
// sliver no thumb could aim at. Half-km steps to 15 km take most of the track;
// longer distances share a short tail.
function buildLengthStops() {
    const stops = [];
    for (let km = 0; km <= 15; km += 0.5) stops.push(km);
    [17.5, 20, 25, 30, 40, 50, 60, 75].forEach(km => { if (km < maxLength) stops.push(km); });
    if (stops[stops.length - 1] < maxLength) stops.push(maxLength);
    lengthStops = stops;
}

function stopIndex(km) {
    let best = 0;
    lengthStops.forEach((stop, i) => {
        if (Math.abs(stop - km) < Math.abs(lengthStops[best] - km)) best = i;
    });
    return best;
}

function syncLengthInput(which) {
    const slider = document.getElementById(which === 'min' ? 'lengthMin' : 'lengthMax');
    const km = lengthStops[Number(slider.value)] ?? 0;
    lengthRange[which] = km;
    if (which === 'min' && lengthRange.max < km) lengthRange.max = km;
    if (which === 'max' && lengthRange.min > km) lengthRange.min = km;
    updateRangeSliderTrack(which === 'min');
}

function syncRangeFromInput(which) {
    const slider = document.getElementById(which === 'min' ? 'lengthMin' : 'lengthMax');
    const input = document.getElementById(which === 'min' ? 'lengthMinInput' : 'lengthMaxInput');
    const value = Math.max(0, Math.min(maxLength, parseFloat(input.value) || 0));
    lengthRange[which] = value;
    if (which === 'min' && lengthRange.max < value) lengthRange.max = value;
    if (which === 'max' && lengthRange.min > value) lengthRange.min = value;
    updateRangeSliderTrack(which === 'min');
    applyFilters();
}

function applyLengthPreset(preset) {
    const min = parseFloat(preset.dataset.min) || 0;
    const max = preset.dataset.max === '' ? maxLength : parseFloat(preset.dataset.max);
    const alreadyOn = preset.getAttribute('aria-pressed') === 'true';
    lengthRange = alreadyOn ? { min: 0, max: maxLength } : { min, max };
    updateRangeSliderTrack(false);
    applyFilters();
}

function updateLengthPresets(lengthMin, lengthMax) {
    document.querySelectorAll('#lengthPresets [data-min]').forEach(preset => {
        const min = parseFloat(preset.dataset.min) || 0;
        const max = preset.dataset.max === '' ? maxLength : parseFloat(preset.dataset.max);
        preset.setAttribute('aria-pressed', String(lengthMin === min && lengthMax === max));
    });
    // A range no preset names is shown where it can be seen and changed.
    const custom = !(lengthMin === 0 && lengthMax === maxLength)
        && !document.querySelector('#lengthPresets [aria-pressed="true"]');
    if (custom) document.getElementById('customRange').open = true;
}

// "Did you mean": hikes whose name words are closest to the query (shared letter pairs).
function nearNames(query, limit = 4) {
    const pairs = word => {
        const grams = new Set();
        for (let i = 0; i < word.length - 1; i++) grams.add(word.slice(i, i + 2));
        return grams;
    };
    const similarity = (a, b) => {
        const x = pairs(a), y = pairs(b);
        if (!x.size || !y.size) return 0;
        let shared = 0;
        x.forEach(gram => { if (y.has(gram)) shared++; });
        return (2 * shared) / (x.size + y.size);
    };
    const words = searchText(query).split(' ').filter(Boolean);
    if (!words.length) return [];
    return allHikes.map(hike => {
        const own = hike.searchText.split(' ').filter(w => w.length > 2);
        const score = own.length ? words.reduce((sum, q) => sum + Math.max(...own.map(w => similarity(q, w))), 0) / words.length : 0;
        return { hike, score };
    }).filter(item => item.score >= 0.55).sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.hike);
}

// Update range slider track visual
function updateRangeSliderTrack(changedMin) {
    const minSlider = document.getElementById('lengthMin');
    const maxSlider = document.getElementById('lengthMax');

    const { min: lengthMin, max: lengthMax } = lengthRange;
    const last = Math.max(1, lengthStops.length - 1);
    const minPos = stopIndex(lengthMin);
    const maxPos = Math.max(minPos, stopIndex(lengthMax));
    // The thumb being dragged stays on top, so two close thumbs can part either way.
    minSlider.style.zIndex = changedMin ? 6 : 5;
    maxSlider.style.zIndex = changedMin ? 5 : 6;
    minSlider.value = minPos;
    maxSlider.value = maxPos;

    document.getElementById('lengthMinInput').value = lengthMin;
    document.getElementById('lengthMaxInput').value = lengthMax;
    minSlider.setAttribute('aria-valuetext', `${lengthMin} ק״מ`);
    maxSlider.setAttribute('aria-valuetext', lengthMax >= maxLength ? 'ללא הגבלה' : `${lengthMax} ק״מ`);
    const label = document.getElementById('lengthRangeLabel');
    if (label) {
        // Ranges read right to left like the slider and the fields: the
        // minimum on the right ("3–6 ק״מ" shows 3 rightmost).
        label.textContent = lengthMin === 0 && lengthMax >= maxLength ? 'כל אורך'
            : lengthMax >= maxLength ? `${lengthMin} ק״מ ומעלה`
            : lengthMin === 0 ? `עד ${lengthMax} ק״מ`
            : `${lengthMin}–${lengthMax} ק״מ`;
    }
    const minPercent = (minPos / last) * 100;
    const maxPercent = (maxPos / last) * 100;
    renderLengthTicks();

    const track = document.querySelector('.range-slider-track');
    track.style.background = `linear-gradient(to left, var(--stone-line) ${minPercent}%, var(--ink) ${minPercent}%, var(--ink) ${maxPercent}%, var(--stone-line) ${maxPercent}%)`;
}

// Marks under the track, so the stretched scale reads as one.
function renderLengthTicks() {
    const ticks = document.getElementById('lengthTicks');
    if (!ticks || ticks.dataset.stops === String(lengthStops.length)) return;
    ticks.dataset.stops = String(lengthStops.length);
    const last = Math.max(1, lengthStops.length - 1);
    ticks.innerHTML = [0, 5, 10, 15, 30, maxLength]
        .filter((km, i, all) => km <= maxLength && all.indexOf(km) === i)
        .map(km => `<span style="inset-inline-start:${(stopIndex(km) / last) * 100}%"><span dir="ltr">${km === maxLength ? `${km}+` : km}</span></span>`)
        .join('');
}

// Populate tag filter checkboxes
function populateTagFilters() {
    const tagCounts = new Map();
    allHikes.forEach(hike => {
        new Set(hike.tags).forEach(tag => {
            tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        });
    });

    // Rarer tags still get a chip when a link asks for them (the tag pages
    // built in CI link here with ?tags=).
    const requested = (new URLSearchParams(window.location.search).get('tags') || '').split(',').filter(Boolean).map(canonicalTag);
    const tags = Array.from(tagCounts.entries())
        .filter(([tag, count]) => count >= MIN_HIKES_FOR_TAG_CHIP || requested.includes(tag))
        .map(([tag]) => tag)
        .sort((a, b) => a.localeCompare(b, 'he'));

    const tagFilter = document.getElementById('tagFilter');
    const categories = {
        'למי מתאים': [],
        'סוג המסלול': [],
        'מה בדרך': [],
        'נגישות ותנאים': []
    };

    tags.forEach(tag => categories[getTagCategory(tag)].push(tag));
    tagFilter.innerHTML = Object.entries(categories)
        .filter(([, categoryTags]) => categoryTags.length > 0)
        .map(([category, categoryTags]) => `
            <div class="tag-group">
                <h3>${category}</h3>
                <div class="tag-group-options">
                    ${categoryTags.map(tag => `
                        <label class="chip" data-tag="${escapeHtml(tag)}"${QUICK_TAGS.includes(tag) ? ' data-quick' : ''}>
                            <input type="checkbox" value="${escapeHtml(tag)}">
                            <span>${escapeHtml(tag)}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `).join('');
    renderQuickTags();
}

// The tags people plan around get a chip at the top of the filters; the rest
// wait under "מאפיינים".
const QUICK_TAGS = ['מתאים למשפחות', 'מעגלי', 'מים ומעיינות', 'נגיש', 'מתאים לכלבים'];

function renderQuickTags() {
    const available = QUICK_TAGS.filter(tag => document.querySelector(`#tagFilter input[value="${tag}"]`));
    const box = document.getElementById('quickTags');
    box.innerHTML = available.map(tag => `
        <label class="chip"><input type="checkbox" data-quick-tag="${escapeHtml(tag)}"><span>${escapeHtml(tag)}</span></label>
    `).join('');
    document.getElementById('quickTagsGroup').hidden = available.length === 0;
    box.addEventListener('change', event => {
        const tag = event.target.dataset.quickTag;
        const box = document.querySelector(`#tagFilter input[value="${tag}"]`);
        if (!box) return;
        box.checked = event.target.checked;
        applyFilters();
    });
}

function getTagCategory(tag) {
    if (['מעגלי', 'טיול עירוני', 'טיול שטח', 'מקטע משביל ישראל', 'מסלולי הליכה', 'מסלולי אופניים', 'סיור ערב'].includes(tag)) return 'סוג המסלול';
    if (['מתאים למשפחות', 'מתאים לכלבים', 'מתאים לאופניים', 'למיטיבי לכת', 'רומנטי'].includes(tag)) return 'למי מתאים';
    if (['מים ומעיינות', 'נוף ותצפית', 'פריחה', 'טבע', 'היסטוריה ואומנות', 'פיקניק', 'ארכיאולוגיה', 'מצפורים', 'צפרות'].includes(tag)) return 'מה בדרך';
    return 'נגישות ותנאים';
}

// ---------- Filtering ----------

// Rebuilding the list and markers costs far more than filtering, so slider
// drags are throttled and identical results skip the rebuild entirely.
const FILTER_THROTTLE_MS = 120;
let pendingFilterTimer = null;
let lastFilterRunAt = 0;
let lastListKey = null;
let lastMapKey = null;
let unknownLengthCount = 0;
let listHikes = [];

function scheduleFilters() {
    if (pendingFilterTimer) return;
    const wait = Math.max(0, FILTER_THROTTLE_MS - (performance.now() - lastFilterRunAt));
    pendingFilterTimer = setTimeout(() => runFilters(true), wait);
}

function applyFiltersNow() {
    runFilters(false);
}

function runFilters(duringDrag) {
    clearTimeout(pendingFilterTimer);
    pendingFilterTimer = null;
    lastFilterRunAt = performance.now();
    applyFilters(duringDrag);
}

function readFilters() {
    const lengthMin = lengthRange.min;
    const lengthMax = lengthRange.max;
    return {
        lengthMin,
        lengthMax,
        lengthActive: lengthMin > 0 || lengthMax < maxLength,
        includeUnknown: document.getElementById('includeUnknownLength').checked,
        difficulties: Array.from(document.querySelectorAll('#difficultyFilter input:checked')).map(input => input.value),
        sources: Array.from(document.querySelectorAll('#sourceFilter input:checked')).map(input => input.value),
        tags: Array.from(document.querySelectorAll('#tagFilter input:checked')).map(input => input.value),
        tagLogic: document.querySelector('input[name="tagLogic"]:checked').value,
        query: searchText(document.getElementById('hikeSearch').value),
    };
}

function hikeMatches(hike, f) {
    if (f.query && !f.query.split(' ').every(word => hike.searchText.includes(word))) {
        return false;
    }
    if (f.lengthActive) {
        const inRange = hike.km === null
            ? f.includeUnknown
            : hike.km >= f.lengthMin && hike.km <= f.lengthMax;
        if (!inRange) return false;
    }
    if (f.difficulties.length && !f.difficulties.includes(hike.diff || 'unknown')) {
        return false;
    }
    if (f.sources.length && !f.sources.includes(hike.sourceKey)) {
        return false;
    }
    if (f.tags.length) {
        const has = tag => hike.tags.includes(tag);
        if (f.tagLogic === 'AND' ? !f.tags.every(has) : !f.tags.some(has)) return false;
    }
    return true;
}

// Apply filters. During a slider drag the (expensive) list rebuild waits for
// the release; the map and counts still follow the drag.
function applyFilters(duringDrag = false) {
    // The range lives in lengthRange; the slider only shows it (and may round it).
    updateRangeSliderTrack(false);
    const f = readFilters();

    filteredHikes = allHikes.filter(hike => hikeMatches(hike, f));
    updateUrlFilters(f);

    // Not mid-drag: a row appearing next to the slider makes the browser drop
    // the thumb (it loses pointer capture). It shows when the thumb is let go.
    if (!duringDrag) document.getElementById('unknownLengthRow').hidden = !f.lengthActive;
    updateLengthPresets(f.lengthMin, f.lengthMax);
    updateTagsState(f.tags);

    const mapKey = filteredHikes.map(hike => hike.id).join(',');
    if (mapKey !== lastMapKey) {
        lastMapKey = mapKey;
        updateMap();
    }
    if (!duringDrag) {
        refreshList();
    } else {
        updateCounts();
    }
    updateFilterSummary(f);
    updateMapStatus();
}

function updateTagsState(selectedTags) {
    document.querySelectorAll('[data-quick-tag]').forEach(box => {
        box.checked = selectedTags.includes(box.dataset.quickTag);
    });
    const state = document.getElementById('tagsState');
    state.textContent = selectedTags.length
        ? selectedTags.join(', ')
        : 'נוף, פריחה, היסטוריה, פיקניק…';
    state.classList.toggle('has-selection', selectedTags.length > 0);
}

function countActiveFilters(f) {
    // The search lives in the hikes tab and clears itself; the badge counts filters.
    return (f.lengthActive ? 1 : 0) + f.difficulties.length + f.sources.length + f.tags.length;
}

function updateFilterSummary(f) {
    const activeFilters = countActiveFilters(f);
    document.getElementById('resetFilters').hidden = activeFilters === 0;
    const badge = document.getElementById('filterBadge');
    badge.hidden = activeFilters === 0;
    badge.textContent = activeFilters;
    updateCounts();
}

// Reset filters
function resetFilters() {
    lengthRange = { min: 0, max: maxLength };
    document.getElementById('includeUnknownLength').checked = true;
    document.querySelectorAll('#tagFilter input, #difficultyFilter input, #sourceFilter input').forEach(input => { input.checked = false; });
    document.querySelector('input[name="tagLogic"][value="AND"]').checked = true;
    updateRangeSliderTrack(false);
    applyFilters();
}

function sortHikes(hikes) {
    const sortBy = document.getElementById('sortBy')?.value || 'name';
    const sorted = [...hikes];
    const byName = (a, b) => a.name.localeCompare(b.name, 'he');

    if (sortBy === 'near' && map) {
        // Closest to what the map is looking at first: the list follows the map.
        // Hikes with their length or difficulty missing step back by about a
        // third of the view per missing fact, so the first rows are ones a
        // family can actually plan with.
        const centre = map.getCenter();
        const scale = Math.cos(centre.lat * Math.PI / 180);
        const bounds = map.getBounds();
        const span = Math.hypot(bounds.getNorth() - bounds.getSouth(), (bounds.getEast() - bounds.getWest()) * scale);
        const distance = hike => {
            if (!hasValidCoords(hike)) return Infinity;
            const d = Math.hypot(Number(hike.coords[0]) - centre.lat, (Number(hike.coords[1]) - centre.lng) * scale);
            const missing = (hike.km === null ? 1 : 0) + (hike.diff ? 0 : 1);
            // "Recommended" also leans to what families plan around: family
            // tagged and circular hikes step forward, long treks step back.
            const handy = (hike.tags.includes('מתאים למשפחות') ? 1 : 0) + (hike.tags.includes('מעגלי') ? 0.5 : 0);
            const long = hike.km !== null && hike.km > 12 ? 1 : 0;
            return d + (missing + long - handy) * span / 3;
        };
        const cache = new Map(sorted.map(hike => [hike.id, distance(hike)]));
        sorted.sort((a, b) => cache.get(a.id) - cache.get(b.id) || byName(a, b));
    } else if (sortBy === 'name') {
        sorted.sort(byName);
    } else if (sortBy === 'length') {
        // Unknown lengths go last, not first as if they were 0 km.
        sorted.sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity) || byName(a, b));
    } else if (sortBy === 'difficulty') {
        const order = {'קל': 1, 'בינוני': 2, 'קשה': 3};
        sorted.sort((a, b) => (order[a.diff] || 4) - (order[b.diff] || 4) || byName(a, b));
    } else if (sortBy === 'north-south') {
        sorted.sort((a, b) => {
            const latA = hasValidCoords(a) ? Number(a.coords[0]) : null;
            const latB = hasValidCoords(b) ? Number(b.coords[0]) : null;

            if (latA === null && latB === null) return 0;
            if (latA === null) return 1;
            if (latB === null) return -1;
            return latB - latA;
        });
    }

    return sorted;
}

// ---------- List ----------

// The list shows the filtered hikes that are inside the map view (unless the
// visitor turns that off), so zooming to an area narrows the list to it.
function isInViewOnly() {
    return document.getElementById('inViewOnly').checked;
}

function refreshList() {
    if (isInViewOnly()) {
        const bounds = map.getBounds();
        listHikes = filteredHikes.filter(hike => hasValidCoords(hike)
            && bounds.contains([Number(hike.coords[0]), Number(hike.coords[1])]));
    } else {
        listHikes = filteredHikes;
    }
    const sortBy = document.getElementById('sortBy').value;
    const centre = sortBy === 'near' && map ? map.getCenter() : null;
    const key = sortBy + (centre ? `@${centre.lat.toFixed(2)},${centre.lng.toFixed(2)}` : '')
        + '|' + listHikes.map(hike => hike.id).join(',')
        // An empty list's message names the query and why nothing shows (the
        // filters, or only the map area): a change in either is a new list.
        + (listHikes.length ? '' : `|${document.getElementById('hikeSearch').value}|${filteredHikes.length}|${isInViewOnly()}|${countActiveFilters(readFilters())}`);
    updateCounts();
    if (key !== lastListKey) {
        lastListKey = key;
        displayHikes();
    }
}

// One way of saying how many hikes there are, used by the summary, the list
// head and the phone tab: "898 מסלולים", "130 מתאימים", and when the list is
// limited to the map area, "130 מתאימים · 26 באזור המפה".
function countPhrase() {
    const filtersOn = countActiveFilters(readFilters()) > 0;
    let phrase = `${filteredHikes.length} ${filtersOn ? 'מתאימים' : 'מסלולים'}`;
    if (isInViewOnly() && listHikes.length !== filteredHikes.length) {
        phrase += ` · ${listHikes.length} באזור המפה`;
    }
    return phrase;
}

function updateCounts() {
    const phrase = countPhrase();
    document.getElementById('hikeCount').textContent = phrase;
    // The list heading already says how many; the filters panel only speaks
    // up when filters are narrowing it.
    const narrowed = filteredHikes.length < allHikes.length;
    document.getElementById('filterSummary').innerHTML = narrowed
        ? `<span>${phrase}</span>`
        : '<span class="filter-hint">כל המסלולים מוצגים</span>';
    // The phone tab names what the list shows.
    document.getElementById('tabHikeCount').textContent = listHikes.length;
}

function displayHikes() {
    const hikesList = document.getElementById('hikesList');

    if (listHikes.length === 0) {
        const filtersOn = filteredHikes.length === 0;
        const f = readFilters();
        const query = document.getElementById('hikeSearch').value.trim();
        const searchOnly = filtersOn && query && countActiveFilters(f) === 0;
        hikesList.innerHTML = searchOnly
            ? `<li class="list-message">אין מסלול בשם „${escapeHtml(query)}”
                    ${(() => {
                        const near = nearNames(query);
                        return near.length
                            ? `<small>אולי התכוונתם לאחד מאלה?</small><span class="suggest-list">${near.map(hike =>
                                `<button type="button" class="suggest" data-suggest-id="${hike.id}">${escapeHtml(hike.name)}</button>`).join('')}</span>`
                            : '<small>נסו שם קצר יותר, או שם של מקום קרוב</small>';
                    })()}
                    <button type="button" class="btn-reset" data-action="clear-search">ניקוי החיפוש</button></li>`
            : filtersOn && query
            ? `<li class="list-message">אין מסלולים בשם „${escapeHtml(query)}” שמתאימים לסינון
                    <small>נסו לנקות את החיפוש או את הסינון</small>
                    <button type="button" class="btn-reset" data-action="clear-search">ניקוי החיפוש</button></li>`
            : filtersOn
            ? `<li class="list-message">אין מסלולים שמתאימים לסינון הזה
                    <small>נסו להרחיב את טווח האורך או להוריד מאפיין</small>
                    <button type="button" class="btn-reset" data-action="reset">ניקוי הסינון</button></li>`
            : `<li class="list-message">אין מסלולים באזור הזה של המפה
                    <small>הזיזו או הרחיקו את המפה, או הציגו את כל ${filteredHikes.length} המסלולים</small>
                    <button type="button" class="btn-reset" data-action="all-areas">הצגת כל המסלולים</button></li>`;
        hikesList.querySelector('[data-action="reset"]')?.addEventListener('click', resetFilters);
        hikesList.querySelectorAll('[data-suggest-id]').forEach(button => button.addEventListener('click', () => {
            const id = Number(button.dataset.suggestId);
            const name = allHikes.find(hike => hike.id === id)?.name || '';
            const search = document.getElementById('hikeSearch');
            search.value = name;
            applyFilters();
            lastActivatedRowId = id;
            selectHike(id);
        }));
        hikesList.querySelector('[data-action="clear-search"]')?.addEventListener('click', () => {
            const search = document.getElementById('hikeSearch');
            search.value = '';
            applyFilters();
            search.focus();
        });
        hikesList.querySelector('[data-action="all-areas"]')?.addEventListener('click', () => {
            document.getElementById('inViewOnly').checked = false;
            updateUrlParam('area', null);
            refreshList();
        });
        return;
    }

    // A re-sort (the map flew) shouldn't drop the keyboard: refocus the same row.
    const focusedId = document.activeElement?.classList.contains('hike-row-btn')
        ? Number(document.activeElement.dataset.hikeId) : null;
    // One tab stop for the whole list; arrow keys move between rows.
    const sortedHikes = sortHikes(listHikes);
    const focusId = sortedHikes.some(h => h.id === selectedHikeId) ? selectedHikeId : sortedHikes[0].id;
    hikesList.innerHTML = sortedHikes.map(hike => `
        <li class="hike-row${hike.id === selectedHikeId ? ' active' : ''}">
            <button type="button" class="hike-row-btn" data-hike-id="${hike.id}" tabindex="${hike.id === focusId ? 0 : -1}">
                <span class="blaze ${getDifficultyClass(hike.diff)}" aria-hidden="true"></span>
                <span class="hike-row-text">
                    <span class="hike-item-title">${escapeHtml(hike.name)}</span>
                    <span class="hike-item-info">
                        ${lengthHtml(hike)}
                        <span>${difficultyLabel(hike)}</span>
                        ${hike.sourceName ? `<span>${escapeHtml(hike.sourceName)}</span>` : ''}
                    </span>
                </span>
            </button>
        </li>
    `).join('');
    const refocusId = focusedId ?? (document.activeElement === document.body ? lastActivatedRowId : null);
    if (refocusId !== null) {
        hikesList.querySelector(`.hike-row-btn[data-hike-id="${refocusId}"]`)?.focus({ preventScroll: true });
    }
}

// The row last opened from the list, to return the keyboard to after a re-sort.
let lastActivatedRowId = null;

// ---------- URL state ----------

// URL writes go through one place: written only when the URL changes, and a
// rejected write (browsers cap replaceState calls) never stops the map
// and list from updating.
function writeUrlParams(params) {
    const query = params.toString();
    if (query === window.location.search.replace(/^\?/, '')) return;
    try {
        window.history.replaceState({}, '', `${window.location.pathname}?${query}`);
    } catch (error) { /* the next change writes it again */ }
}

function setParam(params, name, value) {
    if (value === null || value === undefined || value === '') {
        params.delete(name);
    } else {
        params.set(name, value);
    }
}

function updateUrlParam(name, value) {
    const params = new URLSearchParams(window.location.search);
    setParam(params, name, value);
    writeUrlParams(params);
}

function updateUrlFilters(f) {
    const params = new URLSearchParams(window.location.search);
    // Exact bounds: a rounded one would match other hikes after a reload.
    setParam(params, 'lengthMin', f.lengthMin !== 0 ? String(f.lengthMin) : null);
    setParam(params, 'lengthMax', f.lengthMax !== maxLength ? String(f.lengthMax) : null);
    setParam(params, 'unknownLength', f.includeUnknown ? null : '0');
    setParam(params, 'difficulty', f.difficulties.join(','));
    setParam(params, 'source', f.sources.join(','));
    setParam(params, 'tagLogic', f.tagLogic !== 'AND' ? f.tagLogic : null);
    setParam(params, 'tags', f.tags.join(','));
    setParam(params, 'q', document.getElementById('hikeSearch').value.trim() || null);
    writeUrlParams(params);
}

let hikeToOpen = null;
let selectedHikeId = null;

function restoreFiltersFromUrl() {
    const urlParams = new URLSearchParams(window.location.search);

    const lengthMin = parseFloat(urlParams.get('lengthMin'));
    const lengthMax = parseFloat(urlParams.get('lengthMax'));
    if (!isNaN(lengthMin)) lengthRange.min = Math.max(0, Math.min(maxLength, lengthMin));
    if (!isNaN(lengthMax)) lengthRange.max = Math.max(lengthRange.min, Math.min(maxLength, lengthMax));
    document.getElementById('includeUnknownLength').checked = urlParams.get('unknownLength') !== '0';
    document.getElementById('inViewOnly').checked = urlParams.get('area') === 'map';

    const tagLogic = urlParams.get('tagLogic') === 'OR' ? 'OR' : 'AND';
    document.querySelector(`input[name="tagLogic"][value="${tagLogic}"]`).checked = true;

    document.getElementById('hikeSearch').value = urlParams.get('q') || '';

    const checkValues = (selector, csv) => (csv || '').split(',').filter(Boolean).map(canonicalTag).forEach(value => {
        const box = Array.from(document.querySelectorAll(selector)).find(input => input.value === value);
        if (box) box.checked = true;
    });
    checkValues('#difficultyFilter input', urlParams.get('difficulty'));
    checkValues('#sourceFilter input', urlParams.get('source'));
    checkValues('#tagFilter input', urlParams.get('tags'));

    if (urlParams.get('minimized') === 'true' && !isPhone()) {
        toggleSidebar();
    }

    hikeToOpen = urlParams.get('hike');
    applyFilters();
}

// A shared link opens its hike, selected in the list as well as on the map.
function openHikeFromUrl() {
    if (!hikeToOpen) return;
    const params = new URLSearchParams(window.location.search);
    const hike = findHikeFromParam(hikeToOpen, parseFloat(params.get('lat')), parseFloat(params.get('lng')));
    hikeToOpen = null;
    if (!hike) {
        updateUrlParam('hike', null);
        showNotice('המסלול מהקישור לא נמצא. ייתכן ששינה את שמו או שהוסר מהאתר.');
        return;
    }
    if (!markers.some(m => m.hikeData.id === hike.id)) {
        // It exists, but the link's own search or filters hide it: keep the
        // link and offer to show it.
        showNotice('המסלול מהקישור מוסתר בגלל החיפוש או הסינון.', {
            label: 'הצגת המסלול',
            run: () => {
                document.getElementById('hikeSearch').value = '';
                resetFilters();
                clustersReady.then(() => selectHike(hike.id, true));
            },
        });
        return;
    }
    // The map is already where the link put it; don't fly.
    selectHike(hike.id, false);
    document.querySelector(`.hike-row-btn[data-hike-id="${hike.id}"]`)?.scrollIntoView({block: 'center'});
}

// Flights respect "reduce motion": jump instead.
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
function flyOrJump(target, zoom) {
    if (reducedMotion.matches) map.setView(target, zoom, { animate: false });
    else map.flyTo(target, zoom, { duration: 1 });
}

// "Near me": fly to where the visitor is, at a zoom that shows the hikes around.
let youAreHere = null;
function locateMe() {
    const button = document.getElementById('locateBtn');
    if (!navigator.geolocation) {
        showNotice('הדפדפן הזה לא משתף מיקום. אפשר להזיז את המפה לאזור שלכם.');
        return;
    }
    button.classList.add('is-busy');
    button.setAttribute('aria-busy', 'true');
    navigator.geolocation.getCurrentPosition(position => {
        button.classList.remove('is-busy');
        button.removeAttribute('aria-busy');
        const here = [position.coords.latitude, position.coords.longitude];
        if (youAreHere) youAreHere.setLatLng(here);
        else {
            youAreHere = L.circleMarker(here, {
                radius: 8, weight: 3, color: '#fff', fillColor: '#2f7fd8', fillOpacity: 1, interactive: false,
            }).addTo(map);
        }
        if (isPhone() && getSheet() === 'open') {
            afterSheetSettles = () => flyOrJump(here, 12);
            setSheet('peek');
        } else {
            flyOrJump(here, 12);
        }
    }, error => {
        button.classList.remove('is-busy');
        button.removeAttribute('aria-busy');
        showNotice(error.code === error.PERMISSION_DENIED
            ? 'אין הרשאה למיקום. אפשר לאשר אותה בהגדרות הדפדפן, או להזיז את המפה לאזור שלכם.'
            : 'לא הצלחנו למצוא את המיקום שלכם. נסו שוב בעוד רגע.');
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
}

// A short message over the map, with an optional action ({label, run}).
function showNotice(text, action = null) {
    const notice = document.getElementById('mapNotice');
    notice.querySelector('span').textContent = text;
    notice.querySelector('.map-notice-action')?.remove();
    if (action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'map-notice-action';
        button.textContent = action.label;
        button.addEventListener('click', () => {
            notice.hidden = true;
            action.run();
        });
        notice.querySelector('span').after(button);
    }
    notice.hidden = false;
    notice.querySelector('button[aria-label]').onclick = () => { notice.hidden = true; };
}

// ---------- Map markers ----------

function popupHtml(hike) {
    const pageUrl = hikePageUrl(hike);
    return `
        <div class="popup-title">${escapeHtml(hike.name)}</div>
        <div class="popup-facts">
            <span class="blaze ${getDifficultyClass(hike.diff)}" aria-hidden="true"></span>
            ${lengthHtml(hike)}
            <span>${difficultyLabel(hike)}</span>
        </div>
        ${hike.tags.length ? `<p class="popup-tags">${escapeHtml(hike.tags.join(', '))}</p>` : ''}
        <div class="popup-actions">
            ${hike.source ? `<a class="popup-source" href="${escapeHtml(hike.source)}" target="_blank" rel="noopener">לפרטים ב${escapeHtml(hike.sourceName)}</a>` : ''}
            <div class="popup-secondary">
                ${pageUrl ? `<a class="popup-more" href="${pageUrl}">עמוד המסלול</a>` : ''}
                ${hasValidCoords(hike) ? `<a class="popup-more" href="${wazeUrl(hike)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M20.5 3.5 3.5 10.5l7 3 3 7 7-17Z"/></svg>ניווט</a>` : ''}
                <button type="button" class="popup-more popup-share" data-hike-id="${hike.id}"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7.5 7.5 4.5-4.5 4.5 4.5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>שיתוף</button>
            </div>
        </div>
    `;
}

function wazeUrl(hike) {
    return `https://waze.com/ul?ll=${Number(hike.coords[0])},${Number(hike.coords[1])}&navigate=yes`;
}

// Send a hike to the family group: the phone's share sheet, or copy the link.
async function shareHike(hike) {
    const pageUrl = hikePageUrl(hike);
    const url = new URL(pageUrl || window.location.href, window.location.origin).href;
    if (navigator.share) {
        try {
            await navigator.share({ title: hike.name, url });
            return;
        } catch (error) {
            // Closing the share sheet is a choice; any other failure falls
            // through to copying the link.
            if (error && error.name === 'AbortError') return;
        }
    }
    try {
        await navigator.clipboard.writeText(url);
        showNotice('הקישור למסלול הועתק. אפשר להדביק אותו בהודעה.');
    } catch (error) {
        window.prompt('הקישור למסלול:', url);
    }
}

// Chunked loading clusters the markers over several frames; a marker can't
// be shown or opened until its cluster exists. Resolves once the current
// group has placed every marker.
let clustersReady = Promise.resolve();

function updateMap() {
    if (markerClusterGroup) {
        map.removeLayer(markerClusterGroup);
    }
    let markClustered;
    clustersReady = new Promise(resolve => { markClustered = resolve; });
    markerClusterGroup = L.markerClusterGroup({
        showCoverageOnHover: false,
        spiderfyOnMaxZoom: true,
        disableClusteringAtZoom: 12,
        maxClusterRadius: 55,
        chunkedLoading: true,
        chunkProgress: (processed, total) => { if (processed >= total) markClustered(); },
        // The circle grows with the digits, so "356" never runs into its ring;
        // and a screen reader hears "356 מסלולים באזור", not a bare number.
        iconCreateFunction: cluster => {
            const count = cluster.getChildCount();
            const tier = count < 10 ? 'small' : count < 100 ? 'medium' : 'large';
            const size = count < 10 ? 40 : count < 100 ? 44 : 50;
            return L.divIcon({
                html: `<div><span aria-hidden="true">${count}</span><span class="cluster-label">${count} מסלולים באזור</span></div>`,
                className: `marker-cluster marker-cluster-${tier}`,
                iconSize: L.point(size, size)
            });
        }
    });
    markers = [];

    filteredHikes.forEach(hike => {
        if (!hasValidCoords(hike)) return;
        const marker = L.marker([Number(hike.coords[0]), Number(hike.coords[1])], {
            icon: createDifficultyIcon(getMarkerColor(hike.diff), hike.id === selectedHikeId),
            title: `${hike.name} · ${difficultyLabel(hike)}`,
            alt: hike.name
        });

        // Phones: popups pan clear of the button stack in the top corner.
        marker.bindPopup(() => popupHtml(hike), isPhone()
            ? {autoPanPaddingTopLeft: [12, 168], autoPanPaddingBottomRight: [12, 12]}
            : {autoPanPadding: [60, 60]});
        marker.hikeData = hike;
        marker.on('click', () => selectHike(hike.id, false, marker));
        marker.on('popupopen', () => updateUrlParam('hike', hikeParamFor(hike)));
        marker.on('popupclose', () => updateUrlParam('hike', null));

        markers.push(marker);
        markerClusterGroup.addLayer(marker);
    });
    map.addLayer(markerClusterGroup);
    if (!markers.length) markClustered();
    updateMapStatus();
}

// The popup of a hike's marker in the current group, once clustering is done.
// Looked up then, not before: a filter change mid-flight rebuilds the markers.
function openHikePopup(hikeId) {
    clustersReady.then(() => {
        const marker = markers.find(m => m.hikeData.id === hikeId);
        if (marker && markerClusterGroup.hasLayer(marker)) {
            markerClusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
        }
    });
}

// Select a hike from the list or a marker
function selectHike(hikeId, moveMap = true, selectedMarker = null) {
    const hike = selectedMarker?.hikeData || filteredHikes.find(h => h.id === hikeId);
    if (!hike) return;

    const previous = markers.find(m => m.hikeData.id === selectedHikeId);
    if (previous) previous.setIcon(createDifficultyIcon(getMarkerColor(previous.hikeData.diff), false));
    selectedHikeId = hike.id;

    document.querySelectorAll('.hikes-list li.active').forEach(li => li.classList.remove('active'));
    document.querySelector(`.hike-row-btn[data-hike-id="${hike.id}"]`)?.closest('li').classList.add('active');

    const marker = selectedMarker || markers.find(m => m.hikeData.id === hike.id);
    if (marker) marker.setIcon(createDifficultyIcon(getMarkerColor(hike.diff), true));

    const go = () => {
        if (moveMap && hasValidCoords(hike)) {
            // Until the fly ends the marker may still be inside a cluster,
            // where Leaflet can't show its popup. Listen first: a reduced-motion
            // jump ends (and fires moveend) before flyOrJump returns.
            if (marker) map.once('moveend', () => openHikePopup(hike.id));
            flyOrJump([Number(hike.coords[0]), Number(hike.coords[1])], Math.max(map.getZoom(), 12));
        } else if (marker) {
            openHikePopup(hike.id);
        }
    };

    // On a phone the open sheet covers most of the map the hike opens on:
    // close it first, and fly once the map has its new size.
    if (isPhone() && getSheet() === 'open') {
        afterSheetSettles = go;
        setSheet('peek');
    } else {
        go();
    }
}

function setMapStatus(text, isEmpty, isSearch = false) {
    const status = document.getElementById('mapStatus');
    const label = document.createElement('span');
    label.className = 'map-status-text';
    label.textContent = text;
    status.replaceChildren(label);
    status.classList.toggle('is-empty', isEmpty);
    status.classList.toggle('is-search', isSearch);
}

function addClearSearchButton(label) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = label;
    clear.addEventListener('click', () => {
        document.getElementById('hikeSearch').value = '';
        applyFilters();
    });
    document.getElementById('mapStatus').appendChild(clear);
}

function updateMapStatus() {
    const query = document.getElementById('hikeSearch').value.trim();
    if (filteredHikes.length === 0) {
        setMapStatus(query ? `אין מסלולים בשם „${query}”${countActiveFilters(readFilters()) ? ' שמתאימים לסינון' : ''}` : 'אין מסלולים שמתאימים לסינון', true, Boolean(query));
        if (query) addClearSearchButton('ניקוי החיפוש');
    } else if (query) {
        // A search narrows the map too. Say so on the map itself: on a phone
        // the search box is hidden once the sheet is down.
        const count = filteredHikes.length === 1 ? 'מסלול אחד' : `${filteredHikes.length} מסלולים`;
        setMapStatus(`חיפוש „${query}”: ${count}`, false, true);
        addClearSearchButton('ניקוי');
    } else {
        const filtersOn = countActiveFilters(readFilters()) > 0;
        setMapStatus(`${filteredHikes.length} ${filtersOn ? 'מתאימים' : 'מסלולים'} על המפה`, false);
    }
}

// Called on every map move: keep the list to the map's area.
let listRefreshTimer = null;
function onMapMoved() {
    if (!allHikes.length) return;
    if (!isInViewOnly() && document.getElementById('sortBy').value !== 'near') return;
    clearTimeout(listRefreshTimer);
    listRefreshTimer = setTimeout(refreshList, 80);
}

// ---------- Layout: desktop sidebar, phone sheet ----------

const phoneQuery = window.matchMedia('(max-width: 768px)');
function isPhone() {
    return phoneQuery.matches;
}

// When the map's size changes (sidebar or sheet), keep the same place in its
// middle, so what the visitor was looking at stays in view.
// Something to do once the sheet or sidebar has finished resizing the map,
// instead of putting the old centre back (selecting a hike flies there).
let afterSheetSettles = null;

// One resize is followed at a time: a second (the sheet closing while it
// still opens) takes over the first, keeping the centre from before both, so
// a stale finish can't put the old centre back over a flight.
let pendingResize = null;

function keepMapCentreThroughResize(element) {
    if (!map) return;
    const centre = pendingResize ? pendingResize.centre : map.getCenter();
    if (pendingResize) pendingResize.cancel();
    let done = false;
    const finish = () => {
        if (done) return;
        done = true;
        pendingResize = null;
        element.removeEventListener('transitionend', onEnd);
        clearTimeout(timer);
        map.invalidateSize({ pan: false, animate: false });
        const next = afterSheetSettles;
        afterSheetSettles = null;
        if (next) next();
        else map.setView(centre, map.getZoom(), { animate: false });
    };
    const onEnd = event => {
        if (event.target === element && ['height', 'max-height', 'width', 'margin-left'].includes(event.propertyName)) finish();
    };
    element.addEventListener('transitionend', onEnd);
    const timer = setTimeout(finish, 450); // no transition (same size, reduced motion)
    pendingResize = {
        centre,
        cancel: () => {
            done = true;
            element.removeEventListener('transitionend', onEnd);
            clearTimeout(timer);
        },
    };
}

// Desktop: hide or show the sidebar.
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const expandBtn = document.getElementById('expandBtn');
    const footer = document.getElementById('footer');
    keepMapCentreThroughResize(sidebar);

    sidebar.classList.toggle('minimized');
    const isMinimized = sidebar.classList.contains('minimized');
    footer.classList.toggle('is-collapsed', isMinimized);
    document.getElementById('minimizeBtn').setAttribute('aria-expanded', String(!isMinimized));

    if (isMinimized) {
        setTimeout(() => {
            expandBtn.style.display = sidebar.classList.contains('minimized') ? 'block' : 'none';
            if (sidebar.classList.contains('minimized')) expandBtn.focus();
        }, 300);
    } else {
        expandBtn.style.display = 'none';
    }
    updateUrlParam('minimized', isMinimized ? 'true' : null);
}

// Phone: the sidebar is a bottom sheet under a full-height map. Closed
// ("peek") it is a slim strip: the hike count and the filter tab. Open, it
// takes three quarters of the screen, so some map always stays in view.
// Drag or flick anywhere on its head, pull down from the top of the list,
// or tap the handle or a tab.
const SHEET_STATES = ['peek', 'open'];
const FLICK_SPEED = 0.4; // px per ms
const SHEET_SWITCH_DISTANCE = 80; // px of drag that changes state

function getSheet() {
    return document.getElementById('sidebar').dataset.sheet;
}

function setSheet(state) {
    const sidebar = document.getElementById('sidebar');
    if (!SHEET_STATES.includes(state)) return;
    if (sidebar.dataset.sheet !== state && isPhone()) {
        keepMapCentreThroughResize(sidebar);
    }
    sidebar.style.removeProperty('height');
    sidebar.dataset.sheet = state;
    const handle = document.getElementById('sheetHandle');
    handle.setAttribute('aria-label', state === 'open' ? 'סגירת הרשימה' : 'פתיחת הרשימה');
    handle.setAttribute('aria-expanded', String(state === 'open'));
    // Nothing in a closed sheet should take keyboard focus.
    document.getElementById('sidebarScroll').inert = isPhone() && state === 'peek';
}

// The heights come from the CSS (--sheet-open, --sheet-peek), so the drag
// snaps to exactly where the stylesheet puts the sheet, also while Safari's
// address bar changes the viewport height.
function sheetHeightFor(state) {
    const probe = document.getElementById('sheetProbe');
    probe.style.height = `var(--sheet-${state})`;
    return probe.getBoundingClientRect().height;
}

function setupSheet() {
    const sidebar = document.getElementById('sidebar');
    const head = document.getElementById('sheetHead');
    const scroller = document.getElementById('sidebarScroll');
    let drag = null;
    let dragEndedAt = -Infinity;

    const startDrag = y => {
        drag = {
            startY: y,
            startHeight: sidebar.getBoundingClientRect().height,
            startState: getSheet(),
            moved: false,
            samples: [{y, t: performance.now()}],
        };
    };
    // Returns true once the gesture is a drag (past a small dead zone).
    const moveDrag = y => {
        const dy = drag.startY - y;
        if (!drag.moved && Math.abs(dy) < 8) return false;
        drag.moved = true;
        sidebar.classList.add('is-dragging');
        const height = Math.min(sheetHeightFor('open') + 24, Math.max(sheetHeightFor('peek'), drag.startHeight + dy));
        sidebar.style.height = `${height}px`;
        const now = performance.now();
        drag.samples.push({y, t: now});
        while (drag.samples.length > 2 && now - drag.samples[0].t > 100) drag.samples.shift();
        return true;
    };
    const endDrag = () => {
        if (!drag) return;
        const {moved, samples, startHeight, startState} = drag;
        drag = null;
        sidebar.classList.remove('is-dragging');
        if (!moved) return;
        dragEndedAt = performance.now();
        // A flick goes the way it was flicked. Otherwise ~80px of travel is
        // enough to change state; less springs back to where it started.
        const first = samples[0];
        const last = samples[samples.length - 1];
        const speed = (first.y - last.y) / Math.max(1, last.t - first.t); // + is upwards
        const travel = sidebar.getBoundingClientRect().height - startHeight;
        let next = startState;
        if (Math.abs(speed) >= FLICK_SPEED) {
            next = speed > 0 ? 'open' : 'peek';
        } else if (travel > SHEET_SWITCH_DISTANCE) {
            next = 'open';
        } else if (travel < -SHEET_SWITCH_DISTANCE) {
            next = 'peek';
        }
        sidebar.dataset.sheet = '';
        setSheet(next);
    };

    // Touch: plain touch events. (Pointer events get captured to the button
    // under the finger, and moving that capture mid-gesture ends the drag on
    // real phones.) The browser does nothing with touches on the head
    // (touch-action: none), so the first move after the dead zone is ours.
    head.addEventListener('touchstart', event => {
        if (!isPhone() || event.touches.length !== 1) { endDrag(); return; }
        startDrag(event.touches[0].clientY);
    }, {passive: true});
    head.addEventListener('touchmove', event => {
        if (!drag) return;
        if (moveDrag(event.touches[0].clientY)) event.preventDefault();
    }, {passive: false});
    head.addEventListener('touchend', endDrag);
    head.addEventListener('touchcancel', endDrag);

    // Mouse (a narrow desktop window). Capture only once it's a drag, so the
    // drag keeps going outside the head; capturing on press would send a
    // plain click to the head instead of the tab under the pointer.
    head.addEventListener('pointerdown', event => {
        if (event.pointerType !== 'mouse' || !isPhone() || event.button !== 0) return;
        startDrag(event.clientY);
        drag.pointerId = event.pointerId;
    });
    head.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const wasMoving = drag.moved;
        if (moveDrag(event.clientY) && !wasMoving) head.setPointerCapture(event.pointerId);
    });
    ['pointerup', 'pointercancel'].forEach(type => head.addEventListener(type, event => {
        if (drag && event.pointerId === drag.pointerId) endDrag();
    }));
    head.addEventListener('lostpointercapture', event => {
        if (event.target === head && drag && event.pointerId === drag.pointerId) endDrag();
    });
    window.addEventListener('blur', endDrag);

    // The click that ends a drag isn't a tap. (A cancelled touch sends no
    // click at all, so this is a time window rather than a flag.)
    head.addEventListener('click', event => {
        if (performance.now() - dragEndedAt < 400) {
            event.stopPropagation();
            event.preventDefault();
        }
    }, true);

    document.getElementById('sheetHandle').addEventListener('click', () => {
        setSheet(getSheet() === 'open' ? 'peek' : 'open');
    });

    // Pulling down when the list is already at its top closes the sheet.
    // The list keeps native scrolling for everything else.
    let pull = null;
    scroller.addEventListener('touchstart', event => {
        if (!isPhone() || getSheet() !== 'open' || event.touches.length !== 1) return;
        pull = {y: event.touches[0].clientY, atTop: scroller.scrollTop <= 0};
    }, {passive: true});
    scroller.addEventListener('touchmove', event => {
        if (!pull || !pull.atTop) return;
        const y = event.touches[0].clientY;
        if (!drag) {
            if (y - pull.y < 8) { if (y < pull.y) pull = null; return; }
            startDrag(pull.y);
        }
        event.preventDefault();
        moveDrag(y);
    }, {passive: false});
    const endPull = () => { if (pull) { pull = null; endDrag(); } };
    scroller.addEventListener('touchend', endPull);
    scroller.addEventListener('touchcancel', endPull);

    phoneQuery.addEventListener('change', () => {
        sidebar.style.removeProperty('height');
        setSheet(getSheet() || 'peek');
        map.invalidateSize();
    });
    setSheet(getSheet() || 'peek');
}

// Switch between the filter and hike tabs on phones
function switchTab(tabName, { openSheet = true } = {}) {
    const showFilters = tabName === 'filters';
    document.getElementById('filtersTab').classList.toggle('active', showFilters);
    document.getElementById('hikesTab').classList.toggle('active', !showFilters);
    document.querySelectorAll('.tab-btn').forEach(btn => {
        const active = btn.dataset.tab === tabName;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-btn').forEach(btn => { btn.tabIndex = btn.dataset.tab === tabName ? 0 : -1; });
    document.getElementById('sidebarScroll').scrollTop = 0;
    if (openSheet && isPhone() && getSheet() === 'peek') setSheet('open');
}

// Map-style picker: a themed listbox in place of the browser's native
// option list, which can't be styled (and is a system sheet on Android).
function setupMapStyleMenu() {
    const root = document.getElementById('mapStyle');
    const button = document.getElementById('mapStyleButton');
    const menu = document.getElementById('mapStyleMenu');
    const options = [...menu.querySelectorAll('[role="option"]')];

    const open = () => {
        menu.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        root.classList.add('is-open');
        (options.find(o => o.getAttribute('aria-selected') === 'true') || options[0]).focus();
    };
    const close = (returnFocus) => {
        if (menu.hidden) return;
        menu.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        root.classList.remove('is-open');
        if (returnFocus) button.focus();
    };
    const choose = (option) => {
        showMapStyleSelection(option.dataset.value);
        updateMapStyle(option.dataset.value);
        close(true);
    };

    button.addEventListener('click', () => (menu.hidden ? open() : close(true)));
    button.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            open();
        }
    });
    menu.addEventListener('click', event => {
        const option = event.target.closest('[role="option"]');
        if (option) choose(option);
    });
    menu.addEventListener('keydown', event => {
        const index = options.indexOf(document.activeElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            options[(index + step + options.length) % options.length].focus();
        } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            options[event.key === 'Home' ? 0 : options.length - 1].focus();
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (index >= 0) choose(options[index]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            close(true);
        } else if (event.key === 'Tab') {
            close(false);
        }
    });
    document.addEventListener('pointerdown', event => {
        if (!root.contains(event.target)) close(false);
    });
}

function showMapStyleSelection(mode) {
    const menu = document.getElementById('mapStyleMenu');
    menu.querySelectorAll('[role="option"]').forEach(option => {
        const selected = option.dataset.value === mode;
        option.setAttribute('aria-selected', String(selected));
        if (selected) {
            document.getElementById('mapStyleCurrent').textContent =
                option.querySelector('.map-style-name').textContent;
        }
    });
}

// On phones the map-style menu and legend sit behind one layers button.
function setMapPanelOpen(open) {
    document.getElementById('mapPanel').classList.toggle('is-open', open);
    document.getElementById('mapPanelToggle').setAttribute('aria-expanded', String(open));
}

function createDifficultyIcon(colors, selected) {
    // A trail blaze (white / colour / white) on a dark signpost plate.
    // The plate keeps it visible over the hiking map's own coloured trails.
    const width = selected ? 34 : 26;
    const height = selected ? 39 : 30;
    const plate = selected ? '#0b1e2b' : '#163447';
    return L.divIcon({
        className: 'difficulty-marker-wrapper',
        html: `
            <svg class="blaze-pin${selected ? ' is-selected' : ''}" width="${width}" height="${height}" viewBox="0 0 26 30" aria-hidden="true">
                <path d="M4 1.5h18a2.5 2.5 0 0 1 2.5 2.5v15a2.5 2.5 0 0 1-2.5 2.5h-5.5L13 28.5 9.5 21.5H4A2.5 2.5 0 0 1 1.5 19V4A2.5 2.5 0 0 1 4 1.5Z"
                      fill="${plate}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
                <rect x="6" y="5.5" width="14" height="12" rx="1" fill="#fff"/>
                <rect x="6" y="9.5" width="14" height="4" fill="${colors.fill}"/>
            </svg>
        `,
        iconSize: [width, height],
        iconAnchor: [width / 2, height - 1],
        popupAnchor: [0, -height + 4]
    });
}

