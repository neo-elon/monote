// Device-local layout preference; independent of manuscript storage and sync.
(function () {
    var grid = document.querySelector('.overview-grid');
    var handle = document.getElementById('overview-resizer');
    if (!grid || !handle) return;
    var key = 'monote-overview-ratio', ratio = 0.5, timer, active = false, pending = null, lastTap = 0;
    var wide = window.matchMedia('(min-width: 901px)');
    try { var saved = Number(localStorage.getItem(key)); if (saved >= 0.3 && saved <= 0.7) ratio = saved; } catch (_) {}
    function render() {
        grid.style.setProperty('--overview-left', ratio + 'fr');
        grid.style.setProperty('--overview-right', (1 - ratio) + 'fr');
        handle.setAttribute('aria-valuenow', Math.round(ratio * 100));
    }
    function persist() { try { localStorage.setItem(key, String(ratio)); } catch (_) {} }
    function reset() { ratio = 0.5; render(); persist(); }
    function start() {
        if (!pending || !wide.matches) return;
        active = true;
        handle.setPointerCapture(pending.id);
        grid.classList.add('resizing');
    }
    function end(event) {
        clearTimeout(timer);
        if (active) {
            persist();
            if (pending && handle.hasPointerCapture(pending.id)) handle.releasePointerCapture(pending.id);
        } else if (pending && event && event.type === 'pointerup') {
            var now = Date.now();
            if (now - lastTap < 320) { reset(); lastTap = 0; } else lastTap = now;
        }
        active = false; pending = null; grid.classList.remove('resizing');
    }
    handle.addEventListener('pointerdown', function (e) {
        if (!wide.matches || !e.isPrimary || e.button !== 0) return;
        pending = { id: e.pointerId, x: e.clientX, y: e.clientY };
        if (e.pointerType === 'mouse') { e.preventDefault(); start(); }
        else timer = setTimeout(start, 400);
    });
    window.addEventListener('pointermove', function (e) {
        if (!pending || e.pointerId !== pending.id) return;
        if (!active) {
            if (Math.abs(e.clientX - pending.x) > 8 || Math.abs(e.clientY - pending.y) > 8) { clearTimeout(timer); pending = null; }
            return;
        }
        e.preventDefault();
        var rect = grid.getBoundingClientRect(), available = rect.width - 32;
        var limit = Math.min(0.5, Math.max(0.3, 280 / available));
        ratio = Math.max(limit, Math.min(1 - limit, (e.clientX - rect.left - 16) / available));
        render();
    }, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', function () { end(); });
    handle.addEventListener('lostpointercapture', function () { if (active) end(); });
    window.addEventListener('blur', function () { end(); });
    window.addEventListener('resize', function () { if (!wide.matches) end(); });
    handle.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    handle.addEventListener('dblclick', reset);
    handle.addEventListener('keydown', function (e) {
        if (e.key === 'Home') reset();
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            ratio = Math.max(0.3, Math.min(0.7, ratio + (e.key === 'ArrowRight' ? 0.02 : -0.02)));
            render(); persist();
        } else return;
        e.preventDefault();
    });
    render();
}());
