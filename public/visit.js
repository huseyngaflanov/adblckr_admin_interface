const typeFilter = document.querySelector('#type-filter');
const hidePointer = document.querySelector('#hide-pointer');

function filterEvents() {
    let visibleCount = 0;
    for (const chunk of document.querySelectorAll('.chunk')) {
        const rows = chunk.querySelectorAll('.event-row');
        let chunkHasMatches = false;
        for (const row of rows) {
            const matchesType = typeFilter.value === 'all' || row.dataset.type === typeFilter.value;
            row.hidden = !matchesType || (hidePointer.checked && row.dataset.type === 'pointer');
            if (!row.hidden) {
                visibleCount++;
                chunkHasMatches = true;
            }
        }
        chunk.hidden = rows.length > 0 && !chunkHasMatches;
    }
    document.querySelector('#no-events').hidden = visibleCount > 0 ||
        (typeFilter.value === 'all' && !hidePointer.checked);
}

typeFilter?.addEventListener('change', filterEvents);
hidePointer?.addEventListener('change', filterEvents);

function revealVideo(target) {
    const card = document.getElementById(target);
    const details = card?.closest('.secondary-videos');
    if (details) details.open = true;
    return card;
}

for (const link of document.querySelectorAll('[data-video-link]')) {
    link.addEventListener('click', () => revealVideo(link.hash.slice(1)));
}
