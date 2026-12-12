// Initialize map
let map;
let markers = [];
let markerClusterGroup;
let allHikes = [];
let filteredHikes = [];
let maxLength = 100;
let currentTileLayer;
let osmTileLayer;
let hikingTileLayer;
let mapStyleMode = 'auto';
const HIKING_MAP_ZOOM_THRESHOLD = 12;
const DEFAULT_MAP_VIEW = { lat: 31.25, lng: 35.2, zoom: 7 };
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
    const lat = parseFloat(urlParams.get('lat')) || DEFAULT_MAP_VIEW.lat;
    const lng = parseFloat(urlParams.get('lng')) || DEFAULT_MAP_VIEW.lng;
    const zoom = parseInt(urlParams.get('zoom')) || DEFAULT_MAP_VIEW.zoom;
    mapStyleMode = getMapStyleMode(urlParams.get('mapStyle'));
    showMapStyleSelection(mapStyleMode);

    map = L.map('map').setView([lat, lng], zoom);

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

    hikingTileLayer = L.maplibreGL({
        // style: 'https://raw.githubusercontent.com/IsraelHikingMap/VectorMap/refs/heads/master/Styles/IHM.json',
        style: './IHM.json', // ⚠️ The remote style is broken (has value #00C00050 that doesn't work) so using local copy
        attribution: '© Israel Hiking Map'
    });

    // Keep the fast OSM layer visible while the detailed hiking style warms up.
    osmTileLayer.addTo(map);
    hikingTileLayer.addTo(map);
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

        const newUrl = `${window.location.pathname}?${params.toString()}`;
        window.history.replaceState({}, '', newUrl);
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

    osmTileLayer.setOpacity(layer === osmTileLayer ? 1 : 0);
    hikingTileLayer.getContainer().style.opacity = layer === hikingTileLayer ? '1' : '0';
    currentTileLayer = layer;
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
    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState({}, '', newUrl);
}

// Load hikes from JSON
async function loadHikes() {
    try {
        const response = await fetch('hikes.json');
        if (!response.ok) {
            throw new Error('Failed to load hikes.json');
        }
        allHikes = await response.json();
        // Names repeat in the data, so each hike gets a per-load id for
        // selecting it in the list and on the map.
        allHikes.forEach((hike, index) => { hike.id = index; });
        filteredHikes = [...allHikes];

        // Calculate max length
        maxLength = Math.max(...allHikes.map(hike => hike.length || 0));
        maxLength = Math.ceil(maxLength / 5) * 5; // Round up to nearest 5

        // Set max values for range sliders
        document.getElementById('lengthMin').max = maxLength;
        document.getElementById('lengthMax').max = maxLength;
        document.getElementById('lengthMax').value = maxLength;

        // Update length display
        document.getElementById('lengthDisplay').textContent = `0 - ${maxLength}`;

        // Initialize mobile tabs on load
        const filtersTab = document.getElementById('filtersTab');
        if (filtersTab) {
            filtersTab.classList.add('active');
        }

        populateTagFilters();
        restoreFiltersFromUrl();

        displayHikes();
        updateRangeSliderTrack(false);

        // Only call updateMap if it hasn't been called yet during restore
        if (!mapAlreadyUpdated) {
            // Ensure map is ready before updating markers
            setTimeout(() => {
                updateMap();
            }, 100);
        }
    } catch (error) {
        console.error('Error loading hikes:', error);
        document.getElementById('hikesList').innerHTML = `
            <li class="list-message">
                לא הצלחנו לטעון את המסלולים
                <small>נסו לרענן את הדף בעוד רגע</small>
            </li>
        `;
    }
}

// Setup event listeners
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
    document.getElementById('resetFilters').addEventListener('click', resetFilters);
    document.getElementById('minimizeBtn').addEventListener('click', toggleSidebar);
    document.getElementById('expandBtn').addEventListener('click', toggleSidebar);
    setupMapStyleMenu();
    document.getElementById('mapPanelToggle').addEventListener('click', () => {
        setMapPanelOpen(!document.getElementById('mapPanel').classList.contains('is-open'));
    });
    map.on('click', () => setMapPanelOpen(false));
    setupThemeToggle();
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

// Theme: follows the system until the user picks one, then remembers it.
// The initial value is set by an inline script in <head> to avoid a flash.
function setupThemeToggle() {
    const root = document.documentElement;
    const button = document.getElementById('themeToggle');
    // Kept in memory as well as storage, so a pick still sticks when
    // storage is blocked (e.g. some private modes).
    let userTheme = null;
    try { userTheme = localStorage.getItem('theme'); } catch (e) { /* storage blocked */ }
    const updateLabel = () => {
        const label = root.dataset.theme === 'dark' ? 'מעבר למצב בהיר' : 'מעבר למצב כהה';
        button.setAttribute('aria-label', label);
        button.title = label;
    };

    button.addEventListener('click', () => {
        const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
        root.dataset.theme = next;
        userTheme = next;
        try { localStorage.setItem('theme', next); } catch (e) { /* private mode */ }
        updateLabel();
    });

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
        if (!userTheme) {
            root.dataset.theme = event.matches ? 'dark' : 'light';
            updateLabel();
        }
    });

    updateLabel();
}

function handleLengthInputKeydown(event) {
    if (event.key === 'Enter') {
        event.target.blur();
    }
}

function syncLengthInput(which) {
    const slider = document.getElementById(which === 'min' ? 'lengthMin' : 'lengthMax');
    const input = document.getElementById(which === 'min' ? 'lengthMinInput' : 'lengthMaxInput');
    input.value = slider.value;
    updateRangeSliderTrack(which === 'min');
}

function syncRangeFromInput(which) {
    const slider = document.getElementById(which === 'min' ? 'lengthMin' : 'lengthMax');
    const input = document.getElementById(which === 'min' ? 'lengthMinInput' : 'lengthMaxInput');
    const value = Math.max(0, Math.min(maxLength, parseFloat(input.value) || 0));
    slider.value = value;
    input.value = value;
    updateRangeSliderTrack(which === 'min');
    applyFilters();
}

// Update range slider track visual
function updateRangeSliderTrack(changedMin) {
    const minSlider = document.getElementById('lengthMin');
    const maxSlider = document.getElementById('lengthMax');

    let lengthMin = parseFloat(minSlider.value);
    let lengthMax = parseFloat(maxSlider.value);

    if (changedMin && lengthMin > lengthMax) {
        minSlider.value = lengthMax;
        lengthMin = lengthMax;
    }
    if (!changedMin && lengthMax < lengthMin) {
        maxSlider.value = lengthMin;
        lengthMax = lengthMin;
    }

    document.getElementById('lengthMinInput').value = lengthMin;
    document.getElementById('lengthMaxInput').value = lengthMax;
    const minPercent = (lengthMin / maxSlider.max) * 100;
    const maxPercent = (lengthMax / maxSlider.max) * 100;

    const track = document.querySelector('.range-slider-track');
    track.style.background = `linear-gradient(to left, var(--stone-line) ${minPercent}%, var(--ink) ${minPercent}%, var(--ink) ${maxPercent}%, var(--stone-line) ${maxPercent}%)`;
}

// Toggle sidebar minimize/expand
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const expandBtn = document.getElementById('expandBtn');
    const footer = document.getElementById('footer');
    const mapAnchor = map
        ? map.containerPointToLatLng([map.getSize().x / 2, 0])
        : null;

    const handleSidebarTransitionEnd = event => {
        const layoutProperties = ['height', 'max-height', 'width', 'margin-left'];
        if (
            event.target !== sidebar ||
            !map ||
            !layoutProperties.includes(event.propertyName)
        ) {
            return;
        }

        sidebar.removeEventListener('transitionend', handleSidebarTransitionEnd);
        map.invalidateSize({ pan: false, animate: false });
        if (mapAnchor) {
            const size = map.getSize();
            const anchorPoint = map.project(mapAnchor, map.getZoom());
            const targetCenter = map.unproject(
                [anchorPoint.x, anchorPoint.y + size.y / 2],
                map.getZoom()
            );
            map.setView(targetCenter, map.getZoom(), { animate: false });
        }
    };
    sidebar.addEventListener('transitionend', handleSidebarTransitionEnd);

    sidebar.classList.toggle('minimized');
    const isMinimized = sidebar.classList.contains('minimized');
    footer.classList.toggle('is-collapsed', isMinimized);

    if (isMinimized) {
        setTimeout(() => {
            expandBtn.style.display = sidebar.classList.contains('minimized') ? 'block' : 'none';
        }, 300);
    } else {
        expandBtn.style.display = 'none';
    }

    // Update URL with sidebar state
    const params = new URLSearchParams(window.location.search);
    if (isMinimized) {
        params.set('minimized', 'true');
    } else {
        params.delete('minimized');
    }
    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState({}, '', newUrl);

}

// Switch between Filters and Hikes tabs on mobile
function switchTab(tabName) {
    const filtersTab = document.getElementById('filtersTab');
    const hikesTab = document.getElementById('hikesTab');
    const tabBtns = document.querySelectorAll('.tab-btn');

    if (tabName === 'filters') {
        filtersTab.classList.add('active');
        hikesTab.classList.remove('active');
    } else {
        hikesTab.classList.add('active');
        filtersTab.classList.remove('active');
    }

    // Update active button
    tabBtns.forEach(btn => btn.classList.remove('active'));
    event.target.classList.add('active');
}

// Toggle section collapse/expand
function toggleSection(sectionId) {
    const section = document.getElementById(sectionId);
    const header = section.previousElementSibling;

    section.classList.toggle('collapsed');
    header.classList.toggle('collapsed');
}

// Populate tag filter checkboxes
function populateTagFilters() {
    const tagCounts = new Map();
    allHikes.forEach(hike => {
        if (hike.tags && Array.isArray(hike.tags)) {
            new Set(hike.tags).forEach(tag => {
                tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
            });
        }
    });

    const tags = Array.from(tagCounts.entries())
        .filter(([, count]) => count >= 10)
        .map(([tag]) => tag)
        .sort((a, b) => a.localeCompare(b, 'he'));

    const tagFilter = document.getElementById('tagFilter');
    const categories = {
        'סוג המסלול': [],
        'למי מתאים': [],
        'מה בדרך': [],
        'נגישות ותנאים': []
    };

    tags.forEach(tag => categories[getTagCategory(tag)].push(tag));
    tagFilter.innerHTML = Object.entries(categories)
        .filter(([, categoryTags]) => categoryTags.length > 0)
        .map(([category, categoryTags]) => `
            <div class="tag-group">
                <h4>${category}</h4>
                <div class="tag-group-options">
                    ${categoryTags.map(tag => `
                        <label class="tag-checkbox" data-tag="${tag}">
                            <input type="checkbox" value="${tag}" onchange="applyFilters()">
                            <span>${tag}</span>
                        </label>
                    `).join('')}
                </div>
            </div>
        `).join('');
}

function getTagCategory(tag) {
    if (['מעגלי', 'טיול עירוני', 'טיול שטח', 'מקטע משביל ישראל'].includes(tag)) return 'סוג המסלול';
    if (['מתאים למשפחות', 'מתאים לכלבים', 'מתאים לאופניים', 'למיטיבי לכת', 'רומנטי'].includes(tag)) return 'למי מתאים';
    if (['מים ומעיינות', 'נוף ותצפית', 'פריחה', 'טבע', 'היסטוריה ואומנות', 'פיקניק'].includes(tag)) return 'מה בדרך';
    return 'נגישות ותנאים';
}

// Rebuilding the list and markers costs far more than filtering, so slider
// drags are throttled and identical results skip the rebuild entirely.
const FILTER_THROTTLE_MS = 120;
let pendingFilterTimer = null;
let lastFilterRunAt = 0;
let lastListKey = null;
let lastMapKey = null;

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

// Apply filters. During a slider drag the (expensive) list rebuild waits for
// the release; the map and counts still follow the drag.
function applyFilters(duringDrag = false) {
    const lengthMin = parseFloat(document.getElementById('lengthMin').value);
    const lengthMax = parseFloat(document.getElementById('lengthMax').value);

    syncLengthInput('min');
    syncLengthInput('max');

    // Update length display
    document.getElementById('lengthDisplay').textContent = `${lengthMin.toFixed(1)} - ${lengthMax.toFixed(1)}`;

    // Get selected tags
    const selectedTags = Array.from(document.querySelectorAll('#tagFilter input:checked'))
        .map(input => input.value);

    // Get tag logic (AND or OR)
    const tagLogic = document.querySelector('input[name="tagLogic"]:checked').value;

    // Filter hikes
    filteredHikes = allHikes.filter(hike => {
        const lengthInRange = hike.length >= lengthMin && hike.length <= lengthMax;

        let tagsMatch = true;
        if (selectedTags.length > 0) {
            if (tagLogic === 'AND') {
                // All selected tags must be present
                tagsMatch = hike.tags && selectedTags.every(tag => hike.tags.includes(tag));
            } else {
                // At least one selected tag must be present
                tagsMatch = hike.tags && selectedTags.some(tag => hike.tags.includes(tag));
            }
        }

        return lengthInRange && tagsMatch;
    });

    // Update URL params with filter state
    updateUrlFilters(lengthMin, lengthMax, selectedTags, tagLogic);

    const sortBy = document.getElementById('sortBy')?.value || 'name';
    const renderKey = sortBy + '|' + filteredHikes.map(hike => hike.id).join(',');
    document.getElementById('hikeCount').textContent = filteredHikes.length;
    if (!duringDrag && renderKey !== lastListKey) {
        lastListKey = renderKey;
        displayHikes();
    }
    if (renderKey !== lastMapKey) {
        lastMapKey = renderKey;
        mapAlreadyUpdated = false;
        updateMap();
    }
    updateFilterSummary(lengthMin, lengthMax, selectedTags);
    updateMapStatus();
}

function updateFilterSummary(lengthMin, lengthMax, selectedTags) {
    const activeFilters = (lengthMin > 0 ? 1 : 0) + (lengthMax < maxLength ? 1 : 0) + selectedTags.length;
    document.getElementById('resetFilters').hidden = activeFilters === 0;
    // One line only: the range and the chosen tags are already visible in the
    // inputs and chips below, and a second line would make the sidebar jump.
    const summary = document.getElementById('filterSummary');
    summary.innerHTML = activeFilters === 0
        ? `<span>מוצגים כל <strong>${allHikes.length}</strong> המסלולים</span>`
        : `<span><strong>${filteredHikes.length}</strong> מסלולים מתאימים</span>`;
}

// Reset filters
function resetFilters() {
    document.getElementById('lengthMin').value = 0;
    document.getElementById('lengthMax').value = maxLength;
    document.querySelectorAll('#tagFilter input').forEach(input => input.checked = false);
    document.querySelector('input[name="tagLogic"][value="AND"]').checked = true;

    filteredHikes = [...allHikes];
    lastListKey = null;
    lastMapKey = null;

    // Update URL params to reflect reset
    updateUrlFilters(0, maxLength, [], 'AND');

    displayHikes();
    updateMap();

    updateRangeSliderTrack(false);
    document.getElementById('lengthDisplay').textContent = `0.0 - ${maxLength.toFixed(1)}`;
    updateFilterSummary(0, maxLength, []);
    updateMapStatus();
}

// Sort hikes based on selected sort option
function hasValidCoords(hike) {
    if (!Array.isArray(hike.coords) || hike.coords.length < 2) {
        return false;
    }

    const latitude = Number(hike.coords[0]);
    const longitude = Number(hike.coords[1]);
    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
        && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function sortHikes(hikes) {
    const sortBy = document.getElementById('sortBy')?.value || 'name';
    const sorted = [...hikes];

    if (sortBy === 'name') {
        sorted.sort((a, b) => a.name.localeCompare(b.name, 'he'));
    } else if (sortBy === 'length') {
        sorted.sort((a, b) => a.length - b.length);
    } else if (sortBy === 'difficulty') {
        const difficultyOrder = {'קל': 1, 'בינוני': 2, 'קשה': 3, 'לא ידוע': 4};
        sorted.sort((a, b) => (difficultyOrder[a.difficulty] || 999) - (difficultyOrder[b.difficulty] || 999));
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

// Display hikes in list
function displayHikes() {
    const hikesList = document.getElementById('hikesList');
    const previousScrollTop = hikesList.scrollTop;
    document.getElementById('hikeCount').textContent = filteredHikes.length;

    if (filteredHikes.length === 0) {
        hikesList.innerHTML = '<li class="list-message">אין מסלולים שמתאימים לסינון הזה<small>נסו להרחיב את טווח האורך או להוריד תגית</small></li>';
        return;
    }

    const sortedHikes = sortHikes(filteredHikes);
    hikesList.innerHTML = sortedHikes.map(hike => `
        <li class="hike-row" onclick="selectHike(${hike.id})" data-hike-id="${hike.id}">
            <span class="blaze ${getDifficultyClass(hike.difficulty)}" aria-hidden="true"></span>
            <div>
                <div class="hike-item-title">${hike.name}</div>
                <div class="hike-item-info">
                    <span class="km">${hike.length} ק״מ</span>
                    <span>${hike.difficulty || 'קושי לא ידוע'}</span>
                    ${hike.tags && hike.tags.length ? `<span>${hike.tags.slice(0, 2).join(', ')}</span>` : ''}
                </div>
            </div>
        </li>
    `).join('');
    hikesList.scrollTop = previousScrollTop;
}

function getDifficultyClass(difficulty) {
    if (difficulty === 'קל') return 'diff-easy';
    if (difficulty === 'בינוני') return 'diff-medium';
    if (difficulty === 'קשה') return 'diff-hard';
    return 'diff-unknown';
}

// Trail-blaze colours; keep in sync with the --trail-* tokens in styles.css
function getMarkerColor(difficulty) {
    if (difficulty === 'קשה') return {fill: '#d2231c'};
    if (difficulty === 'בינוני') return {fill: '#1b5fc1'};
    if (difficulty === 'קל') return {fill: '#1f8a3b'};
    return {fill: '#8d969c'};
}

// Update URL with filter state
function updateUrlFilters(lengthMin, lengthMax, selectedTags, tagLogic) {
    const params = new URLSearchParams(window.location.search);

    if (lengthMin !== 0) {
        params.set('lengthMin', lengthMin.toFixed(1));
    } else {
        params.delete('lengthMin');
    }

    if (lengthMax !== maxLength) {
        params.set('lengthMax', lengthMax.toFixed(1));
    } else {
        params.delete('lengthMax');
    }

    if (tagLogic !== 'AND') {
        params.set('tagLogic', tagLogic);
    } else {
        params.delete('tagLogic');
    }

    if (selectedTags.length > 0) {
        params.set('tags', selectedTags.join(','));
    } else {
        params.delete('tags');
    }

    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState({}, '', newUrl);
}

// Store hike to open after markers are ready
let hikeToOpenPopup = null;
let mapAlreadyUpdated = false;

// Restore filters from URL params
function restoreFiltersFromUrl() {
    const urlParams = new URLSearchParams(window.location.search);

    const lengthMin = parseFloat(urlParams.get('lengthMin'));
    const lengthMax = parseFloat(urlParams.get('lengthMax'));
    const tagsStr = urlParams.get('tags');
    const tagLogic = urlParams.get('tagLogic') || 'AND';
    const minimized = urlParams.get('minimized') === 'true';
    const hikeParam = urlParams.get('hike');

    if (!isNaN(lengthMin)) {
        document.getElementById('lengthMin').value = lengthMin;
    }
    if (!isNaN(lengthMax)) {
        document.getElementById('lengthMax').value = lengthMax;
    }

    document.querySelector(`input[name="tagLogic"][value="${tagLogic}"]`).checked = true;

    if (tagsStr) {
        const tags = tagsStr.split(',');
        tags.forEach(tag => {
            const checkbox = document.querySelector(`#tagFilter input[value="${tag}"]`);
            if (checkbox) {
                checkbox.checked = true;
            }
        });
    }

    if (minimized) {
        toggleSidebar();
    }

    // Store hike to open popup after markers are created
    if (hikeParam) {
        hikeToOpenPopup = hikeParam;
    }

    applyFilters();
}

// Update map markers
function updateMap() {
    if (markerClusterGroup) {
        map.removeLayer(markerClusterGroup);
    }
    markerClusterGroup = L.markerClusterGroup({
        showCoverageOnHover: false,
        spiderfyOnMaxZoom: true,
        disableClusteringAtZoom: 12,
        maxClusterRadius: 55,
        chunkedLoading: true
    });
    markers = [];

    // Add new markers
    filteredHikes.forEach(hike => {
        if (hasValidCoords(hike)) {
            const colors = getMarkerColor(hike.difficulty);
            const marker = L.marker([Number(hike.coords[0]), Number(hike.coords[1])], {
                icon: createDifficultyIcon(colors, false),
                title: hike.name
            });

            const sourceHost = hike.source ? hike.source.split('//')[1]?.split('/')[0].replace(/^www\./, '') : '';
            marker.bindPopup(`
                <div class="popup-title">${hike.name}</div>
                <div class="popup-facts">
                    <span class="blaze ${getDifficultyClass(hike.difficulty)}" aria-hidden="true"></span>
                    <span class="km">${hike.length} ק״מ</span>
                    <span>${hike.difficulty || 'קושי לא ידוע'}</span>
                </div>
                ${hike.tags && hike.tags.length ? `<p class="popup-tags">${hike.tags.join(', ')}</p>` : ''}
                ${hike.source ? `<a class="popup-source" href="${hike.source}" target="_blank" rel="noopener">פרטי המסלול ב-${sourceHost}</a>` : ''}
            `);

            marker.hikeData = hike;
            marker.on('click', function () {
                selectHike(hike.id, false, marker);
            });

            // Update URL when popup opens
            marker.on('popupopen', function () {
                const params = new URLSearchParams(window.location.search);
                params.set('hike', hike.name);
                const newUrl = `${window.location.pathname}?${params.toString()}`;
                window.history.replaceState({}, '', newUrl);
            });

            // Update URL when popup closes
            marker.on('popupclose', function () {
                const params = new URLSearchParams(window.location.search);
                params.delete('hike');
                const newUrl = `${window.location.pathname}?${params.toString()}`;
                window.history.replaceState({}, '', newUrl);
            });

            markers.push(marker);
            markerClusterGroup.addLayer(marker);
        }

    });
    map.addLayer(markerClusterGroup);

    // Open popup for hike if one was specified in URL
    if (hikeToOpenPopup) {
        const marker = markers.find(m => m.hikeData.name === hikeToOpenPopup);
        if (marker) {
            marker.openPopup();
            hikeToOpenPopup = null;
        }
    }

    mapAlreadyUpdated = true;

    updateMapStatus();
}

// Select hike from list
function selectHike(hikeId, moveMap = true, selectedMarker = null) {
    const hike = selectedMarker?.hikeData || filteredHikes.find(h => h.id === hikeId);
    if (hike) {
        markers.forEach(marker => {
            const markerColors = getMarkerColor(marker.hikeData.difficulty);
            marker.setIcon(createDifficultyIcon(markerColors, false));
        });

        // Highlight in list
        document.querySelectorAll('.hikes-list li').forEach(li => li.classList.remove('active'));
        document.querySelector(`.hike-row[data-hike-id="${hike.id}"]`)?.classList.add('active');

        // Center map on hike with smooth animation
        if (moveMap && hasValidCoords(hike)) {
            map.flyTo([Number(hike.coords[0]), Number(hike.coords[1])], 12, {
                duration: 1
            });
        }

        // Find and open the marker popup
        const marker = selectedMarker || markers.find(m => m.hikeData.id === hike.id);
        if (marker) {
            const markerColors = getMarkerColor(marker.hikeData.difficulty);
            marker.setIcon(createDifficultyIcon(markerColors, true));
            if (moveMap && hasValidCoords(hike)) {
                // Until the fly ends the marker may still be inside a cluster,
                // where Leaflet can't show its popup.
                map.once('moveend', () => marker.openPopup());
            } else {
                marker.openPopup();
            }
        }
    }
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

function updateMapStatus() {
    const status = document.getElementById('mapStatus');
    if (filteredHikes.length === 0) {
        status.textContent = 'אין מסלולים שמתאימים לסינון';
        status.classList.add('is-empty');
        return;
    }

    status.textContent = `${filteredHikes.length} מסלולים על המפה`;
    status.classList.remove('is-empty');
}
