/*
 * Theme, shared by the map app, the pages built in CI and the 404 page.
 * Each page's <head> sets data-theme before the first paint; this script
 * keeps it right afterwards: every [data-theme-toggle] button switches it,
 * and it is re-read when the browser restores a page from its back/forward
 * cache and when another tab changes it. Light is the default; dark is
 * only used once the visitor picks it.
 */
(function () {
    var root = document.documentElement;
    // A pick that couldn't be stored (private mode, full storage) is kept in
    // memory and wins over whatever storage still holds.
    var picked = null;
    // Colours the phone's status bar (installed app) and Chrome's toolbar.
    // Same values as --stone in tokens.css, and as each page's inline script.
    var barColor = document.querySelector('meta[name="theme-color"]');

    function saved() {
        try { return localStorage.getItem('theme'); } catch (e) { return null; }
    }

    function apply() {
        var choice = picked || saved();
        root.dataset.theme = choice === 'dark' ? 'dark' : 'light';
        if (barColor) barColor.content = root.dataset.theme === 'dark' ? '#0c1922' : '#e4eef4';
        var label = root.dataset.theme === 'dark' ? 'מעבר למצב בהיר' : 'מעבר למצב כהה';
        document.querySelectorAll('[data-theme-toggle]').forEach(function (button) {
            button.setAttribute('aria-label', label);
            button.title = label;
        });
    }

    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-theme-toggle]');
        if (!button) return;
        var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
        try {
            localStorage.setItem('theme', next);
            picked = null;
        } catch (e) {
            picked = next;
        }
        apply();
    });

    window.addEventListener('pageshow', apply);
    window.addEventListener('storage', function (event) {
        if (event.key === 'theme' || event.key === null) {
            picked = null;
            apply();
        }
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', apply);
    } else {
        apply();
    }
})();
