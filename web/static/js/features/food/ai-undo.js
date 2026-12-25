// ====================================
// FOOD AI UNDO — shared undo helper
// ====================================
//
// Undo handler shared by the food-photo and food-description AI flows. Issues
// a parallel DELETE for every just-logged item, refreshes the food list +
// Today, then swaps the summary toast for a "Removed N items" success
// state. On partial failure the toast flips to its retry-able error state, and
// Retry only re-attempts the items that haven't already been deleted —
// otherwise the store's "no rows" 500 for already-deleted ids would lock the
// user in permanent error after a single successful round.

async function undoFoodAIItems(items, summary, originalCount) {
    if (!Array.isArray(items) || items.length === 0) return;
    const total = (typeof originalCount === 'number') ? originalCount : items.length;

    const results = await Promise.all(items.map(async (it) => {
        if (!it || !it.id) return { item: it, ok: false };
        // There is no /api/food/log/:id on the wire — apiCall routes
        // through the shim (installApiShim's food.remove).
        try {
            // throwUnsure: the text beside Retry is the one message; a second delete changes nothing.
            const res = await apiCall(`/api/food/log/${it.id}`, 'DELETE', null, { throwUnsure: true, deleting: true });
            return { item: it, ok: !!res };
        } catch (e) {
            return { item: it, ok: false, unsure: e && e.saveUnsure ? e.message : '' };
        }
    }));

    const allOk = results.every(r => r.ok);
    // An uncertain delete may have gone through: the list must show it.
    if (results.some(r => r.ok || r.unsure)) {
        try {
            await window.DataStore.invalidateTags(['food', 'gamification']);
            if (typeof todayFoodKey === 'function' && window.DataStore.clearCached) {
                await window.DataStore.clearCached(todayFoodKey(new Date()));
            }
        } catch (e) {
            console.error('Food AI undo cache invalidation failed:', e);
        }
        if (typeof loadFoodLogs === 'function') loadFoodLogs();
        if (typeof loadToday === 'function') loadToday();
    }

    if (!allOk) {
        const remaining = results.filter(r => !r.ok).map(r => r.item);
        if (summary && typeof summary.showError === 'function') {
            summary.showError(
                results.map(r => r.unsure).find(Boolean) || 'Could not undo all items. Tap retry to try again.',
                () => undoFoodAIItems(remaining, summary, total),
            );
        }
        return;
    }

    if (summary && typeof summary.showRemoved === 'function') {
        summary.showRemoved(total);
    }
}
