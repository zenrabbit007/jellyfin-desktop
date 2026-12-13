(function() {
const remap = {
    "play_pause": "playpause",
    "seek_forward": "fastforward",
    "seek_backward": "rewind",
    "host:fullscreen": "togglefullscreen",
    "cycle_audio": "changeaudiotrack",
    "cycle_subtitles": "changesubtitletrack",
    "increase_volume": "volumeup",
    "decrease_volume": "volumedown",
    "step_backward": "previouschapter",
    "step_forward": "nextchapter",
    "enter": "select",
}

let pendingMusicVideoPageAdvance = null;
let pendingMusicVideoReturn = null;

function getMusicVideosPlaybackQuery(libraryId, librarySettings, startIndex, limit = 1) {
    const filters = librarySettings.Filters || {};

    return {
        parentId: libraryId,
        recursive: true,
        includeItemTypes: ['MusicVideo'],
        sortBy: Array.isArray(librarySettings.SortBy) && librarySettings.SortBy.length
            ? librarySettings.SortBy
            : ['SortName'],
        sortOrder: [librarySettings.SortOrder || 'Ascending'],
        startIndex,
        limit,
        nameLessThan: librarySettings.Alphabet === '#' ? 'A' : undefined,
        nameStartsWith: librarySettings.Alphabet && librarySettings.Alphabet !== '#'
            ? librarySettings.Alphabet
            : undefined,
        filters: filters.Status,
        genres: filters.Genres,
        officialRatings: filters.OfficialRatings,
        tags: filters.Tags,
        years: filters.Years,
        studioIds: filters.StudioIds,
        audioLanguages: filters.AudioLanguages,
        subtitleLanguages: filters.SubtitleLanguages,
        videoTypes: filters.VideoTypes,
        seriesStatus: filters.SeriesStatus,
        hasSubtitles: filters.Features?.includes('HasSubtitles') ? true : undefined,
        hasTrailer: filters.Features?.includes('HasTrailer') ? true : undefined,
        hasSpecialFeature: filters.Features?.includes('HasSpecialFeature') ? true : undefined,
        hasThemeSong: filters.Features?.includes('HasThemeSong') ? true : undefined,
        hasThemeVideo: filters.Features?.includes('HasThemeVideo') ? true : undefined,
        isHd: filters.VideoBasicFilter?.includes('IsHD')
            ? true
            : filters.VideoBasicFilter?.includes('IsSD') ? false : undefined,
        is4K: filters.VideoBasicFilter?.includes('Is4K') ? true : undefined,
        is3D: filters.VideoBasicFilter?.includes('Is3D') ? true : undefined
    };
}

function getItemIdsAfterAnchor(items, anchorId) {
    if (!Array.isArray(items)) {
        return [];
    }

    const anchorIndex = items.findIndex(item => item.Id === anchorId);
    if (anchorIndex < 0) {
        return [];
    }

    return items.slice(anchorIndex + 1).map(item => item.Id).filter(Boolean);
}

function getVisiblePageRange() {
    const page = getActiveLibraryPage();
    return page ? getActivePageRange(page) : null;
}

const PAGE_PICKER_TRIGGER_ATTR = 'data-jmp-page-picker-trigger';
const PAGE_PICKER_OVERLAY_CLASS = 'jmp-page-picker';
const PAGE_PICKER_STYLE_ID = 'jmp-page-picker-style';
const PAGE_NAV_CLASS = 'jmp-page-nav';
const PAGE_NAV_HOST_CLASS = 'jmp-page-nav-host';
const PAGE_NAV_BODY_CLASS = 'jmp-has-page-nav';
const PAGINATION_HIDDEN_ATTR = 'data-jmp-pagination-hidden';
const FEED_RESTORING_BODY_CLASS = 'jmp-feed-restoring';
const DEFAULT_LIBRARY_PAGE_SIZE = 100;
// The navigator moves in 100-item steps whatever the grid holds, so a library
// that is loaded whole is still walkable page by page.
const LIBRARY_NAV_STEP = 100;

// How many cards the grid lays out side by side, or 0 when it cannot be told.
function getLibraryColumnCount() {
    const page = getActiveLibraryPage();
    if (!page) {
        return 0;
    }
    if (libraryFeed?.page === page && libraryFeed.columns > 1) {
        return libraryFeed.columns;
    }
    const cards = getContainerCards(findCardsContainer(page))
        .filter(card => card.dataset.jmpFeed !== 'true');
    if (cards.length < 2) {
        return 0;
    }
    const top = cards[0].getBoundingClientRect().top;
    let columns = 0;
    for (const card of cards) {
        if (Math.abs(card.getBoundingClientRect().top - top) >= 2) {
            break;
        }
        columns++;
    }
    return columns;
}

// A page has to start on a row: the list scrolls to the row holding the page's
// first item, and the row is named after its first item, so a step that lands
// mid-row makes a jump come back one page short and the arrows stop moving.
// Whole rows keep the step and the label saying the same thing.
function getLibraryNavStep() {
    const columns = getLibraryColumnCount();
    if (columns < 2) {
        return LIBRARY_NAV_STEP;
    }
    return Math.max(1, Math.round(LIBRARY_NAV_STEP / columns)) * columns;
}

let pagePickerOverlay = null;
let pagePickerState = null;
let pagePickerTriggerObserver = null;
let libraryPageObserver = null;
let pagePickerTriggerScheduled = false;
let pageNav = null;

function getCurrentLibraryId() {
    const query = window.location.hash.split('?')[1] || window.location.search.slice(1);
    const routeParams = new URLSearchParams(query);
    return routeParams.get('topParentId') || routeParams.get('parentId');
}

function getLibraryPageSize(visibleRange) {
    const userId = window.ApiClient?.getCurrentUserId?.();
    const keys = userId ? [`${userId}-libraryPageSize`] : [];
    for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key?.endsWith('-libraryPageSize')) {
            keys.push(key);
        }
    }

    for (const key of keys) {
        const pageSize = parseInt(window.localStorage.getItem(key), 10);
        if (Number.isInteger(pageSize) && pageSize > 0) {
            return pageSize;
        }
    }

    if (visibleRange.endIndex < visibleRange.total) {
        return visibleRange.endIndex - visibleRange.startIndex;
    }

    return DEFAULT_LIBRARY_PAGE_SIZE;
}

function getPagePickerState(trigger) {
    if (!document.querySelector('.libraryPage')) {
        return null;
    }

    const visibleRange = getVisiblePageRange();
    if (!visibleRange) {
        return null;
    }

    const pageSize = getLibraryNavStep();
    const totalPages = Math.ceil(visibleRange.total / pageSize);
    if (totalPages < 2) {
        return null;
    }

    // Where the reader is, not which page the client last asked for. The step is
    // whole rows, so the page under the reader and the page a jump asked for are
    // the same; the jump anchor only covers the moment before the scroll lands.
    const jumped = navAnchor && Date.now() < navAnchor.until ? navAnchor.index : null;
    const anchorIndex = jumped ?? getVisibleLibraryIndex() ?? visibleRange.startIndex;
    const currentPage = Math.min(totalPages, Math.floor(anchorIndex / pageSize) + 1);

    return {
        trigger,
        libraryId: getCurrentLibraryId(),
        pageSize,
        total: visibleRange.total,
        totalPages,
        currentPage,
        label: `${getPageRangeLabel(currentPage, { pageSize, total: visibleRange.total })} of ${visibleRange.total}`
    };
}

function getPageRangeLabel(pageNumber, state) {
    const firstItem = (pageNumber - 1) * state.pageSize + 1;
    const lastItem = Math.min(pageNumber * state.pageSize, state.total);
    return `${firstItem}\u2013${lastItem}`;
}

function injectPagePickerStyle() {
    if (document.getElementById(PAGE_PICKER_STYLE_ID)) {
        return;
    }

    const style = document.createElement('style');
    style.id = PAGE_PICKER_STYLE_ID;
    style.textContent = `
        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}] {
            height: 2rem;
            padding: 0 12px 0 15px;
            border: 0;
            border-radius: 8px;
            background-color: rgba(255, 255, 255, 0.1);
            color: rgba(255, 255, 255, 0.95);
            font-size: 0.9rem;
            font-variant-numeric: tabular-nums;
            cursor: pointer;
            transition: background-color 120ms ease-out;
        }

        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}] > .MuiChip-label {
            padding: 0;
            font-size: inherit;
            line-height: 1;
        }

        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}]::after {
            content: '';
            flex: none;
            width: 0.5em;
            height: 0.5em;
            margin-left: 10px;
            border-right: 2px solid currentColor;
            border-bottom: 2px solid currentColor;
            transform: translateY(-0.16em) rotate(45deg);
            opacity: 0.85;
        }

        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}]:hover {
            background-color: rgba(255, 255, 255, 0.16);
        }

        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}]:active {
            background-color: rgba(255, 255, 255, 0.22);
        }

        .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}]:focus-visible {
            outline: 2px solid #00a4dc;
            outline-offset: 2px;
        }

        body.${PAGE_NAV_BODY_CLASS} .MuiChip-root[${PAGE_PICKER_TRIGGER_ATTR}],
        [${PAGINATION_HIDDEN_ATTR}] {
            display: none !important;
        }

        .${PAGE_NAV_HOST_CLASS} {
            position: relative;
        }

        .${PAGE_NAV_CLASS} {
            position: absolute;
            top: 50%;
            left: 50%;
            z-index: 2;
            display: flex;
            align-items: center;
            gap: 2px;
            padding: 3px 4px;
            border-radius: 999px;
            background: rgba(255, 255, 255, 0.08);
            transform: translate(-50%, -50%);
        }

        @media (max-width: 68em) {
            .${PAGE_NAV_CLASS} {
                position: static;
                margin-left: 0.5em;
                transform: none;
            }
        }

        .jmp-page-nav-arrow {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 1.75rem;
            height: 1.75rem;
            padding: 0;
            border: 0;
            border-radius: 50%;
            background: transparent;
            color: rgba(255, 255, 255, 0.92);
            cursor: pointer;
            transition: background-color 120ms ease-out, opacity 120ms ease-out;
        }

        .jmp-page-nav-arrow::before {
            content: '';
            width: 0.5rem;
            height: 0.5rem;
            border-right: 2px solid currentColor;
            border-bottom: 2px solid currentColor;
        }

        .jmp-page-nav-arrow[data-direction='previous']::before {
            transform: translateX(0.08rem) rotate(135deg);
        }

        .jmp-page-nav-arrow[data-direction='next']::before {
            transform: translateX(-0.08rem) rotate(-45deg);
        }

        .jmp-page-nav-arrow:enabled:hover {
            background: rgba(255, 255, 255, 0.14);
        }

        .jmp-page-nav-arrow:enabled:active {
            background: rgba(255, 255, 255, 0.2);
        }

        .jmp-page-nav-arrow:disabled {
            opacity: 0.32;
            cursor: default;
        }

        .jmp-page-nav-trigger {
            display: flex;
            align-items: center;
            height: 1.75rem;
            padding: 0 10px;
            border: 0;
            border-radius: 999px;
            background: transparent;
            color: rgba(255, 255, 255, 0.95);
            font: inherit;
            font-size: 0.9rem;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
            cursor: pointer;
            transition: background-color 120ms ease-out;
        }

        .jmp-page-nav-trigger::after {
            content: '';
            flex: none;
            width: 0.45em;
            height: 0.45em;
            margin-left: 10px;
            border-right: 2px solid currentColor;
            border-bottom: 2px solid currentColor;
            opacity: 0.85;
            transform: translateY(-0.18em) rotate(45deg);
        }

        .jmp-page-nav-trigger:hover {
            background: rgba(255, 255, 255, 0.12);
        }

        .jmp-page-nav-trigger:active {
            background: rgba(255, 255, 255, 0.18);
        }

        .jmp-page-nav-trigger:focus-visible,
        .jmp-page-nav-arrow:focus-visible {
            outline: 2px solid #00a4dc;
            outline-offset: 2px;
        }

        .${PAGE_PICKER_OVERLAY_CLASS} {
            position: fixed;
            inset: 0;
            z-index: 20000;
            display: flex;
            align-items: center;
            justify-content: center;
            background: rgba(0, 0, 0, 0.72);
        }

        .jmp-page-picker-panel {
            display: flex;
            flex-direction: column;
            width: min(720px, 90vw);
            max-height: 80vh;
            border-radius: 12px;
            background: #1f1f1f;
            color: #fff;
            box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
            overflow: hidden;
        }

        .jmp-page-picker-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 16px 20px 8px;
            font-size: 1.2rem;
        }

        .jmp-page-picker-close {
            padding: 0 6px;
            border: 0;
            border-radius: 4px;
            background: transparent;
            color: inherit;
            font-size: 28px;
            line-height: 1;
            cursor: pointer;
        }

        .jmp-page-picker-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
            gap: 8px;
            padding: 8px 20px 20px;
            overflow-y: auto;
        }

        .jmp-page-picker-page {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 2px;
            padding: 8px 10px;
            border: 1px solid rgba(255, 255, 255, 0.16);
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.04);
            color: inherit;
            font: inherit;
            font-size: 1rem;
            text-align: left;
            cursor: pointer;
        }

        .jmp-page-picker-page:hover {
            background: rgba(255, 255, 255, 0.12);
        }

        .jmp-page-picker-page[aria-current='page'] {
            border-color: #00a4dc;
            background: rgba(0, 164, 220, 0.18);
        }

        .jmp-page-picker-page small {
            font-size: 0.75rem;
            opacity: 0.65;
        }

        .jmp-page-picker-close:focus-visible,
        .jmp-page-picker-page:focus-visible {
            outline: 2px solid #00a4dc;
            outline-offset: 2px;
        }

        .libraryPage.jmp-feed-restoring .itemsContainer {
            visibility: hidden;
        }

        /* Until the remembered band is on screen the navigator only knows the
           first band, so it is hidden with the grid instead of naming page 1. */
        body.${FEED_RESTORING_BODY_CLASS} .${PAGE_NAV_CLASS},
        body.${FEED_RESTORING_BODY_CLASS} .MuiToolbar-root.padded-left .MuiChip-root,
        body.${FEED_RESTORING_BODY_CLASS} .MuiToolbar-root.padded-left .MuiButtonGroup-root {
            visibility: hidden;
        }
    `;
    const head = document.head || document.documentElement;
    head.appendChild(style);
}

function buildPagePicker(state) {
    const overlay = document.createElement('div');
    overlay.className = PAGE_PICKER_OVERLAY_CLASS;

    const panel = document.createElement('div');
    panel.className = 'jmp-page-picker-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'jmp-page-picker-title');

    const header = document.createElement('div');
    header.className = 'jmp-page-picker-header';

    const title = document.createElement('span');
    title.id = 'jmp-page-picker-title';
    title.textContent = 'Select page';

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'jmp-page-picker-close';
    closeButton.setAttribute('aria-label', 'Close');
    closeButton.textContent = '\u00d7';
    closeButton.addEventListener('click', closePagePicker);

    header.append(title, closeButton);

    const grid = document.createElement('div');
    grid.className = 'jmp-page-picker-grid';

    for (let pageNumber = 1; pageNumber <= state.totalPages; pageNumber++) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'jmp-page-picker-page';
        button.dataset.page = String(pageNumber);
        button.setAttribute('aria-label',
            `Page ${pageNumber}, items ${getPageRangeLabel(pageNumber, state)}`);
        if (pageNumber === state.currentPage) {
            button.setAttribute('aria-current', 'page');
        }

        const number = document.createElement('span');
        number.textContent = String(pageNumber);
        const range = document.createElement('small');
        range.textContent = getPageRangeLabel(pageNumber, state);
        button.append(number, range);
        button.addEventListener('click', () => selectPage(pageNumber));
        grid.appendChild(button);
    }

    panel.append(header, grid);
    overlay.appendChild(panel);
    overlay.addEventListener('click', event => {
        if (event.target === overlay) {
            closePagePicker();
        }
    });

    return { overlay, grid };
}

function openPagePicker(trigger) {
    removePagePicker();

    const state = getPagePickerState(trigger);
    if (!state) {
        return;
    }

    const { overlay, grid } = buildPagePicker(state);
    document.body.appendChild(overlay);
    pagePickerOverlay = overlay;
    pagePickerState = state;

    const currentPage = grid.querySelector('[aria-current="page"]') || grid.firstElementChild;
    currentPage?.focus();
    currentPage?.scrollIntoView?.({ block: 'nearest' });
}

function removePagePicker() {
    pagePickerOverlay?.remove();
    pagePickerOverlay = null;
    pagePickerState = null;
}

function closePagePicker() {
    const trigger = pagePickerState?.trigger;
    removePagePicker();
    if (trigger?.isConnected) {
        trigger.focus();
    }
}

function getPagePickerColumnCount(grid) {
    const columns = window.getComputedStyle(grid).gridTemplateColumns;
    return columns ? columns.split(' ').filter(Boolean).length : 1;
}

function handlePagePickerKeyDown(event) {
    if (!pagePickerOverlay) {
        return;
    }

    if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePagePicker();
        return;
    }

    if (event.key === 'Tab') {
        const buttons = Array.from(pagePickerOverlay.querySelectorAll('button'));
        if (!buttons.length) {
            return;
        }

        const currentIndex = buttons.indexOf(document.activeElement);
        const nextIndex = event.shiftKey
            ? (currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1)
            : (currentIndex < 0 || currentIndex === buttons.length - 1 ? 0 : currentIndex + 1);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        buttons[nextIndex].focus();
        return;
    }

    const grid = pagePickerOverlay.querySelector('.jmp-page-picker-grid');
    const pageButtons = Array.from(grid?.querySelectorAll('.jmp-page-picker-page') || []);
    const currentIndex = pageButtons.indexOf(document.activeElement);
    if (currentIndex < 0) {
        return;
    }

    const columns = getPagePickerColumnCount(grid);
    let nextIndex;
    if (event.key === 'ArrowLeft') {
        nextIndex = currentIndex - 1;
    } else if (event.key === 'ArrowRight') {
        nextIndex = currentIndex + 1;
    } else if (event.key === 'ArrowUp') {
        nextIndex = currentIndex - columns;
    } else if (event.key === 'ArrowDown') {
        nextIndex = currentIndex + columns;
    } else if (event.key === 'Home') {
        nextIndex = 0;
    } else if (event.key === 'End') {
        nextIndex = pageButtons.length - 1;
    } else {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const nextButton = pageButtons[Math.max(0, Math.min(pageButtons.length - 1, nextIndex))];
    nextButton.focus();
    nextButton.scrollIntoView?.({ block: 'nearest' });
}

function getLibrarySettingsCandidates(startIndex, libraryId) {
    const suffix = libraryId ? ` - ${libraryId}` : null;
    const candidates = [];
    for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key || (suffix && !key.endsWith(suffix))) {
            continue;
        }

        try {
            const settings = JSON.parse(window.localStorage.getItem(key));
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                continue;
            }
            if (Number(settings.StartIndex) === startIndex) {
                candidates.push({ key, settings });
            }
        } catch {
            // Ignore localStorage entries that are not library view settings.
        }
    }
    return candidates;
}

function setLibraryStartIndex(key, settings, startIndex) {
    window.localStorage.setItem(key, JSON.stringify({
        ...settings,
        StartIndex: startIndex
    }));
    window.dispatchEvent(new StorageEvent('local-storage', { key }));
}

function getVisiblePageLabel() {
    return document.querySelector('.MuiToolbar-root.padded-left .MuiChip-label')
        ?.textContent?.trim() || null;
}

function waitForLibraryPageStart(expectedStartIndex, timeout = 10000) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const check = () => {
            const range = getVisiblePageRange();
            if (range?.startIndex === expectedStartIndex) {
                resolve(true);
                return;
            }
            if (Date.now() - startedAt >= timeout) {
                resolve(false);
                return;
            }
            window.setTimeout(check, 100);
        };
        check();
    });
}

function waitForLibraryPageStateChange(previousLabel, timeout = 500) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const check = () => {
            const label = getVisiblePageLabel();
            if (label !== null && label !== previousLabel) {
                resolve(true);
                return;
            }
            if (Date.now() - startedAt >= timeout) {
                resolve(false);
                return;
            }
            window.setTimeout(check, 50);
        };
        check();
    });
}

async function setLibraryPage(state, targetStartIndex) {
    const currentRange = getVisiblePageRange();
    if (!currentRange) {
        return false;
    }

    const candidates = getLibrarySettingsCandidates(currentRange.startIndex, state.libraryId);
    for (const candidate of candidates) {
        const previousValue = window.localStorage.getItem(candidate.key);
        setLibraryStartIndex(candidate.key, candidate.settings, targetStartIndex);
        if (await waitForLibraryPageStateChange(currentRange.label)) {
            await waitForLibraryPageStart(targetStartIndex);
            return true;
        }

        if (previousValue === null) {
            window.localStorage.removeItem(candidate.key);
        } else {
            window.localStorage.setItem(candidate.key, previousValue);
        }
        window.dispatchEvent(new StorageEvent('local-storage', { key: candidate.key }));
    }

    return false;
}

function findLibraryPaginationGroup() {
    const groups = Array.from(
        document.querySelectorAll('.MuiToolbar-root.padded-left .MuiButtonGroup-root')
    );
    return groups.find(group => group.querySelector('svg[data-testid="NavigateNextIcon"]')) ||
        groups[groups.length - 1] ||
        null;
}

function clickLibraryPagination(direction) {
    const group = findLibraryPaginationGroup();

    let button;
    if (group) {
        const buttons = Array.from(group.querySelectorAll('button'));
        button = direction === 'next' ? buttons[buttons.length - 1] : buttons[0];
    } else {
        button = document.querySelector(direction === 'next' ? '.paging .btnNextPage' : '.paging .btnPrevPage');
    }

    if (!button || button.disabled) {
        return false;
    }
    button.click();
    return true;
}

function snapshotLibrarySettings() {
    const snapshot = new Map();
    for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key) {
            continue;
        }
        try {
            const settings = JSON.parse(window.localStorage.getItem(key));
            if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
                snapshot.set(key, Number(settings.StartIndex));
            }
        } catch {
            // Ignore localStorage entries that are not library view settings.
        }
    }
    return snapshot;
}

function findUpdatedLibrarySettings(snapshot, startIndex) {
    for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key || snapshot.get(key) === startIndex) {
            continue;
        }
        try {
            const settings = JSON.parse(window.localStorage.getItem(key));
            if (settings && typeof settings === 'object' && !Array.isArray(settings) &&
                Number(settings.StartIndex) === startIndex) {
                return { key, settings };
            }
        } catch {
            // Ignore localStorage entries that are not library view settings.
        }
    }
    return null;
}

function waitForLibrarySettingsUpdate(snapshot, expectedStartIndex, timeout = 3000) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        const check = () => {
            const updated = findUpdatedLibrarySettings(snapshot, expectedStartIndex);
            if (updated) {
                resolve(updated);
                return;
            }
            if (Date.now() - startedAt >= timeout) {
                resolve(null);
                return;
            }
            window.setTimeout(check, 100);
        };
        check();
    });
}

async function stepLibraryPage(state, targetStartIndex) {
    const range = getVisiblePageRange();
    if (!range) {
        return false;
    }

    const goingForward = range.startIndex < targetStartIndex;
    const step = state.pageSize;
    const expectedStepStartIndex = goingForward
        ? range.startIndex + step
        : Math.max(0, range.startIndex - step);

    const snapshot = snapshotLibrarySettings();
    if (!clickLibraryPagination(goingForward ? 'next' : 'previous')) {
        return false;
    }

    // Moving one page makes the web client persist the active view's settings key.
    const updated = await waitForLibrarySettingsUpdate(snapshot, expectedStepStartIndex);
    if (!updated) {
        return false;
    }

    if (expectedStepStartIndex !== targetStartIndex) {
        setLibraryStartIndex(updated.key, updated.settings, targetStartIndex);
        await waitForLibraryPageStart(targetStartIndex);
    }

    return true;
}

async function goToLibraryPage(state, pageNumber) {
    const targetStartIndex = Math.min(
        Math.max(0, (pageNumber - 1) * state.pageSize),
        Math.max(0, state.total - 1)
    );

    // A position the grid already holds is reached by scrolling, which is
    // instant and leaves the list alone. A position it does not hold is loaded
    // as one band; only a library the client is showing whole falls back to the
    // client's own paging.
    if (scrollToLibraryIndex(targetStartIndex)) {
        return;
    }

    if (await feedJumpTo(targetStartIndex)) {
        return;
    }

    window.scrollTo(0, 0);

    if (!(await setLibraryPage(state, targetStartIndex)) &&
        !(await stepLibraryPage(state, targetStartIndex))) {
        console.warn('Input Plugin: Could not change the library page.', {
            targetStartIndex,
            visibleRange: getVisiblePageRange()?.label || null
        });
    }
}

function selectPage(pageNumber) {
    const state = pagePickerState;
    if (!state) {
        return;
    }

    closePagePicker();
    goToLibraryPage(state, pageNumber).catch(error => {
        console.error('Input Plugin: Failed to change the library page:', error);
    });
}

function clearPagePickerTrigger(chip) {
    if (!chip.hasAttribute(PAGE_PICKER_TRIGGER_ATTR)) {
        return;
    }
    chip.removeAttribute(PAGE_PICKER_TRIGGER_ATTR);
    chip.removeAttribute('role');
    chip.removeAttribute('tabindex');
    chip.removeAttribute('title');
    chip.removeAttribute('aria-haspopup');
}

function findLibraryToolbar() {
    // The app bar has its own `padded-left` toolbar, so anchor on the pagination
    // controls and range chip that only exist in the library header row.
    const anchor = findLibraryPaginationGroup() ||
        document.querySelector('.MuiToolbar-root.padded-left .MuiChip-root');
    return anchor?.closest('.MuiToolbar-root') || null;
}

function createPageNav(host) {
    const root = document.createElement('div');
    root.className = PAGE_NAV_CLASS;

    const makeNavButton = (direction, title) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'jmp-page-nav-arrow';
        button.dataset.direction = direction;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.addEventListener('click', () => selectSiblingPage(direction === 'next' ? 1 : -1));
        return button;
    };

    const previous = makeNavButton('previous', 'Previous page');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'jmp-page-nav-trigger';
    trigger.setAttribute(PAGE_PICKER_TRIGGER_ATTR, 'true');
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.title = 'Select page';

    const label = document.createElement('span');
    label.className = 'jmp-page-nav-label';
    trigger.appendChild(label);

    const next = makeNavButton('next', 'Next page');

    root.append(previous, trigger, next);
    host.classList.add(PAGE_NAV_HOST_CLASS);

    // Place the nav next to the header row's own controls so the static
    // narrow-window fallback still lands between the title and the actions.
    let rowItem = host.querySelector('.MuiChip-root');
    while (rowItem && rowItem.parentElement !== host) {
        rowItem = rowItem.parentElement;
    }
    if (rowItem) {
        rowItem.after(root);
    } else {
        host.appendChild(root);
    }

    return { root, host, label, previous, next };
}

function selectSiblingPage(offset) {
    const state = getPagePickerState(null);
    if (!state) {
        return;
    }

    const targetPage = state.currentPage + offset;
    if (targetPage < 1 || targetPage > state.totalPages) {
        return;
    }

    goToLibraryPage(state, targetPage).catch(error => {
        console.error('Input Plugin: Failed to change the library page:', error);
    });
}

function removePageNav() {
    pageNav?.root.remove();
    pageNav?.host?.classList.remove(PAGE_NAV_HOST_CLASS);
    pageNav = null;
    document.body.classList.remove(PAGE_NAV_BODY_CLASS);
    findLibraryPaginationGroup()?.removeAttribute(PAGINATION_HIDDEN_ATTR);
}

function updatePageNav() {
    const state = getPagePickerState(null);
    const host = state ? findLibraryToolbar() : null;
    if (!host) {
        removePageNav();
        return;
    }

    if (!pageNav || pageNav.host !== host) {
        removePageNav();
        pageNav = createPageNav(host);
    }

    const { label, previous, next } = pageNav;
    if (label.textContent !== state.label) {
        label.textContent = state.label;
        logInfiniteScroll('nav', {
            page: state.currentPage,
            pages: state.totalPages,
            step: state.pageSize
        });
    }
    previous.disabled = state.currentPage <= 1;
    next.disabled = state.currentPage >= state.totalPages;
    document.body.classList.add(PAGE_NAV_BODY_CLASS);
    findLibraryPaginationGroup()?.setAttribute(PAGINATION_HIDDEN_ATTR, 'true');
}

function ensurePagePickerTrigger() {
    for (const page of document.querySelectorAll('.libraryPage')) {
        if (page.dataset.jmpWatched === 'true') {
            continue;
        }
        page.dataset.jmpWatched = 'true';
        libraryPageObserver?.observe(page, { attributes: true, attributeFilter: ['class'] });
    }

    // Runs in the mutation callback, before the new page is painted, so the grid
    // of a library with a remembered position never flashes its first band.
    syncFeedReveal();

    const chip = document.querySelector('.MuiToolbar-root.padded-left .MuiChip-root');
    const visibleRange = document.querySelector('.libraryPage') ? getVisiblePageRange() : null;

    if (!visibleRange) {
        if (chip) {
            clearPagePickerTrigger(chip);
        }
    } else if (chip && !chip.hasAttribute(PAGE_PICKER_TRIGGER_ATTR)) {
        chip.setAttribute(PAGE_PICKER_TRIGGER_ATTR, 'true');
        chip.setAttribute('role', 'button');
        chip.setAttribute('tabindex', '0');
        chip.setAttribute('title', 'Select page');
        chip.setAttribute('aria-haspopup', 'dialog');
    }

    updatePageNav();
    scheduleViewportCheck();
}

function schedulePagePickerTriggerUpdate() {
    if (pagePickerTriggerScheduled) {
        return;
    }
    pagePickerTriggerScheduled = true;
    queueMicrotask(() => {
        pagePickerTriggerScheduled = false;
        ensurePagePickerTrigger();
    });
}

function handlePagePickerTriggerClick(event) {
    const trigger = event.target?.closest?.(`[${PAGE_PICKER_TRIGGER_ATTR}]`);
    if (!trigger) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    openPagePicker(trigger);
}

function handlePagePickerTriggerKeyDown(event) {
    const trigger = event.target?.closest?.(`[${PAGE_PICKER_TRIGGER_ATTR}]`);
    if (!trigger || (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar')) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    openPagePicker(trigger);
}

function initPagePicker() {
    if (!document.body) {
        window.addEventListener('DOMContentLoaded', initPagePicker, { once: true });
        return;
    }

    injectPagePickerStyle();
    document.addEventListener('click', handlePagePickerTriggerClick, true);
    document.addEventListener('keydown', handlePagePickerTriggerKeyDown, true);
    window.addEventListener('keydown', handlePagePickerKeyDown, true);
    window.addEventListener('hashchange', removePagePicker);
    document.addEventListener('viewshow', removePagePicker, true);
    window.addEventListener('hashchange', schedulePagePickerTriggerUpdate);
    document.addEventListener('viewshow', schedulePagePickerTriggerUpdate, true);
    window.addEventListener('scroll', handleWindowScroll, { passive: true });
    window.addEventListener('resize', scheduleViewportCheck);
    // Scrolling, mutations and timers cover the interactive cases; this catches
    // the rest (a page swapped while the window was idle, a missed event).
    window.setInterval(scheduleViewportCheck, 1500);

    pagePickerTriggerObserver = new MutationObserver(schedulePagePickerTriggerUpdate);
    pagePickerTriggerObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['data-id']
    });
    // The client renders a library page hidden and then shows it by changing the
    // class, which the observer above does not see; without this the feed would
    // wait for the reader to scroll before it noticed the grid.
    libraryPageObserver = new MutationObserver(scheduleViewportCheck);
    ensurePagePickerTrigger();
}

function returnToMusicVideosLibrary(event, playbackManager) {
    if (!pendingMusicVideoReturn?.libraryRoute || window.location.hash.split('?')[0] !== '#/video') {
        return;
    }

    const backButton = event.target?.closest?.('.videoOsd-appBar button');
    const toolbar = backButton?.closest('.videoOsd-appBar');
    if (!backButton || toolbar?.querySelector('button') !== backButton) {
        return;
    }

    const playerState = playbackManager.getPlayerState();
    if (pendingMusicVideoPageAdvance?.itemId === playerState?.NowPlayingItem?.Id) {
        advanceMusicVideosPageOnPlayback(playbackManager, playerState);
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    window.location.hash = pendingMusicVideoReturn.libraryRoute;
}

function refreshMusicVideosLibraryOnReturn() {
    const pendingReturn = pendingMusicVideoReturn;
    if (!pendingReturn) {
        return;
    }

    const route = window.location.hash;
    const routeParams = new URLSearchParams(route.split('?')[1] || '');
    if (!/(?:^|#\/)musicvideos(?:[?#]|$)/.test(route) ||
        routeParams.get('topParentId') !== pendingReturn.libraryId) {
        return;
    }

    window.dispatchEvent(new StorageEvent('local-storage', {
        key: `musicvideos - ${pendingReturn.libraryId}`
    }));
    advanceMusicVideosLibraryPageOnReturn(pendingReturn);
}

function advanceMusicVideosLibraryPageOnReturn(pendingReturn) {
    if (pendingReturn !== pendingMusicVideoReturn || pendingReturn.pageCheckScheduled) {
        return;
    }

    pendingReturn.pageCheckScheduled = true;
    window.setTimeout(() => {
        pendingReturn.pageCheckScheduled = false;
        const currentRoute = window.location.hash;
        const routeParams = new URLSearchParams(currentRoute.split('?')[1] || '');
        if (!/(?:^|#\/)musicvideos(?:[?#]|$)/.test(currentRoute) ||
            routeParams.get('topParentId') !== pendingReturn.libraryId) {
            return;
        }

        const visibleRange = getVisiblePageRange();
        if (visibleRange?.startIndex === pendingReturn.startIndex) {
            const activeCard = Array.from(document.querySelectorAll('.card[data-id], .listItem[data-id]'))
                .find(card => card.getAttribute('data-id') === pendingReturn.itemId);
            if (activeCard) {
                if (!activeCard.hasAttribute('tabindex')) {
                    activeCard.setAttribute('tabindex', '-1');
                }
                activeCard.focus();
                activeCard.scrollIntoView({ block: 'center', inline: 'nearest' });
            }
            pendingMusicVideoReturn = null;
            return;
        }

        if (pendingReturn.pageChecks >= 40) {
            console.error('Input Plugin: Could not advance to the Music Videos page containing the queued video.', {
                expectedStartIndex: pendingReturn.startIndex,
                visibleRange: visibleRange?.label || null
            });
            pendingMusicVideoReturn = null;
            return;
        }

        if (visibleRange && !pendingReturn.pageChangeRequested) {
            const isPreviousPage = visibleRange.startIndex > pendingReturn.startIndex;
            const expectedLabel = isPreviousPage ? 'Previous' : 'Next';
            const paginationButton = Array.from(document.querySelectorAll('button'))
                .find(button => (
                    [button.title, button.getAttribute('aria-label')]
                        .some(label => label?.trim().toLowerCase() === expectedLabel.toLowerCase())
                ));

            if (paginationButton && !paginationButton.disabled) {
                pendingReturn.pageChangeRequested = true;
                paginationButton.click();
            }
        }

        pendingReturn.pageChecks++;
        window.setTimeout(() => advanceMusicVideosLibraryPageOnReturn(pendingReturn), 250);
    }, 250);
}

function advanceMusicVideosPageOnPlayback(playbackManager, playerState) {
    const pendingAdvance = pendingMusicVideoPageAdvance;
    if (!pendingAdvance) {
        return;
    }

    const nowPlayingItem = (playerState || playbackManager.getPlayerState())?.NowPlayingItem;
    if (nowPlayingItem?.Id !== pendingAdvance.itemId) {
        return;
    }

    pendingMusicVideoPageAdvance = null;

    const currentRoute = window.location.hash.split('?')[0];
    if (currentRoute === '#/video' && pendingAdvance.pageSize > 0) {
        const settingsKey = `musicvideos - ${pendingAdvance.libraryId}`;
        const librarySettings = {
            ShowTitle: true,
            ShowYear: true,
            ViewMode: 'grid',
            ImageType: 'Primary',
            CardLayout: false,
            SortBy: ['SortName'],
            SortOrder: 'Ascending',
            StartIndex: 0
        };
        try {
            const savedSettings = window.localStorage.getItem(settingsKey);
            if (savedSettings) {
                const parsedSettings = JSON.parse(savedSettings);
                if (!parsedSettings || typeof parsedSettings !== 'object' || Array.isArray(parsedSettings)) {
                    throw new Error('Stored library settings are not an object.');
                }
                Object.assign(librarySettings, parsedSettings);
            }
            librarySettings.StartIndex = pendingAdvance.pageStartIndex;
            window.localStorage.setItem(settingsKey, JSON.stringify(librarySettings));
            window.dispatchEvent(new CustomEvent('local-storage', {
                detail: { key: settingsKey }
            }));
            pendingMusicVideoReturn = {
                libraryId: pendingAdvance.libraryId,
                libraryRoute: pendingAdvance.libraryRoute,
                itemId: pendingAdvance.itemId,
                startIndex: librarySettings.StartIndex,
                pageChecks: 0,
                pageCheckScheduled: false,
                pageChangeRequested: false
            };
        } catch (error) {
            console.error('Input Plugin: Could not restore the next Music Videos page:', error);
        }
    }

    const nextItemIndex = pendingAdvance.itemIndex + 1;
    const pageOffset = nextItemIndex - pendingAdvance.pageStartIndex;
    const queueMusicVideo = (nextId, pageStartIndex, pageItemIds) => {
        if (!nextId) {
            return;
        }

        const nextAdvance = {
            ...pendingAdvance,
            itemId: nextId,
            itemIndex: nextItemIndex,
            pageStartIndex,
            pageItemIds
        };
        pendingMusicVideoPageAdvance = nextAdvance;
        return playbackManager.queueNext({
            ids: [nextId],
            serverId: pendingAdvance.serverId
        }).catch(error => {
            if (pendingMusicVideoPageAdvance === nextAdvance) {
                pendingMusicVideoPageAdvance = null;
            }
            throw error;
        });
    };

    if (pageOffset >= 0 && pageOffset < pendingAdvance.pageItemIds.length) {
        queueMusicVideo(
            pendingAdvance.pageItemIds[pageOffset],
            pendingAdvance.pageStartIndex,
            pendingAdvance.pageItemIds
        ).catch(error => {
            console.error('Input Plugin: Failed to queue the following Music Video:', error);
        });
        return;
    }

    const nextPageStartIndex = pendingAdvance.pageStartIndex + pendingAdvance.pageItemIds.length;
    const pageAnchorId = pendingAdvance.pageItemIds[pendingAdvance.pageItemIds.length - 1];
    Promise.resolve()
        .then(() => playbackManager.getItemsForPlayback(
            pendingAdvance.serverId,
            getMusicVideosPlaybackQuery(
                pendingAdvance.libraryId,
                pendingAdvance.librarySettings,
                nextPageStartIndex - 1,
                pendingAdvance.pageSize + 1
            )
        ))
        .then(result => {
            const resultItems = result?.Items || [];
            const anchorIndex = resultItems.findIndex(item => item.Id === pageAnchorId);
            const pageItemIds = getItemIdsAfterAnchor(resultItems, pageAnchorId);
            if (!pageItemIds.length && resultItems.length) {
                console.error('Input Plugin: Could not find the previous page anchor in the next-page lookup; refusing to guess the next video.', {
                    pageAnchorId,
                    lookupStartIndex: nextPageStartIndex - 1,
                    responseStartIndex: result?.StartIndex ?? null,
                    firstResultId: resultItems[0]?.Id || null
                });
            }
            const actualNextPageStartIndex = anchorIndex < 0
                ? nextPageStartIndex
                : (result?.StartIndex ?? nextPageStartIndex - 1) + anchorIndex + 1;
            return queueMusicVideo(pageItemIds[0], actualNextPageStartIndex, pageItemIds);
        })
        .catch(error => {
            console.error('Input Plugin: Failed to queue the following Music Video:', error);
        });
}

function playVideosFromLibrary(event, playbackManager) {
    const actionElement = event.target?.closest?.('[data-action]');
    const action = actionElement?.getAttribute('data-action');

    if (action !== 'play' && action !== 'resume') {
        return;
    }

    pendingMusicVideoPageAdvance = null;

    // Let the default single-video playback handle the click when queueing is disabled.
    if (window.jmpInfo?.settings?.main?.playAllVideosFromLibrary === false) {
        return;
    }

    const card = actionElement.closest('[data-id][data-serverid][data-mediatype="Video"]');
    const itemsContainer = card?.closest('.itemsContainer');

    if (!card || !itemsContainer) {
        return;
    }

    const siblingCards = itemsContainer.querySelectorAll('[data-id][data-serverid][data-mediatype="Video"]');
    const cardIndex = Array.prototype.indexOf.call(siblingCards, card);

    if (cardIndex < 0) {
        return;
    }

    // The list on screen is a window on the library: the cards before it have
    // been replaced by a spacer, so a position in the document says nothing
    // about which item it is. The feed numbers its cards with the item index.
    const feedIndex = Number(card.dataset.jmpIndex);
    const knownIndex = Number.isInteger(feedIndex) ? feedIndex : null;
    const nextVideoCard = knownIndex === null
        ? siblingCards[cardIndex + 1]
        : itemsContainer.querySelector(`[data-jmp-index="${knownIndex + 1}"]`);

    let nextVideoId = nextVideoCard?.getAttribute('data-id');
    let nextVideoPromise;
    let musicVideoNextIndex;
    let musicVideoNextPageIds;

    const routeQuery = window.location.hash.split('?')[1] || window.location.search.slice(1);
    const routeParams = new URLSearchParams(routeQuery);
    const libraryId = routeParams.get('topParentId') || routeParams.get('parentId') ||
        itemsContainer.getAttribute('data-parentid');
    const modernLibraryPage = itemsContainer.closest('.libraryPage');
    const isMusicVideosPage = card.getAttribute('data-context') === 'musicvideos' ||
        modernLibraryPage?.id === 'musicvideos' ||
        (/(?:^|\/)musicvideos(?:[?#]|$)/.test(
            `${window.location.pathname}${window.location.hash}`
        ) && routeParams.get('tab') === '2');
    const savedSettings = isMusicVideosPage
        ? window.localStorage.getItem(`musicvideos - ${libraryId}`)
        : null;
    let librarySettings = {};
    if (savedSettings) {
        try {
            const parsedSettings = JSON.parse(savedSettings);
            if (parsedSettings && typeof parsedSettings === 'object' && !Array.isArray(parsedSettings)) {
                librarySettings = parsedSettings;
            } else {
                throw new Error('Stored library settings are not an object.');
            }
        } catch (error) {
            console.error('Input Plugin: Could not read Music Videos library view settings:', error);
        }
    }

    const visiblePageRange = isMusicVideosPage
        ? getVisiblePageRange()
        : null;
    const pageStartIndex = visiblePageRange?.startIndex ?? (Number(librarySettings.StartIndex) || 0);
    const musicVideosPageSize = knownIndex === null ? siblingCards.length : 1;
    const musicVideoPageItemIds = Array.from(
        siblingCards,
        sibling => sibling.getAttribute('data-id')
    );
    const musicVideoCurrentIndex = knownIndex ?? (pageStartIndex + cardIndex);
    if (isMusicVideosPage && nextVideoId) {
        musicVideoNextIndex = musicVideoCurrentIndex + 1;
    }

    if (!nextVideoId) {
        const pagingText = itemsContainer.parentNode?.querySelector('.paging')?.textContent || '';
        const pageRange = pagingText.match(/([\d,.\u00a0\u202f]+)\s*[-–]\s*([\d,.\u00a0\u202f]+)/);
        const legacyPageEnd = pageRange ? Number(pageRange[2].replace(/[^\d]/g, '')) : 0;
        const pageEnd = isMusicVideosPage
            ? (knownIndex === null
                ? visiblePageRange?.endIndex ?? pageStartIndex + siblingCards.length
                : knownIndex + 1)
            : legacyPageEnd;
        const hasNextPage = isMusicVideosPage
            ? visiblePageRange?.total !== undefined
                ? pageEnd < visiblePageRange.total
                : pageEnd > 0
            : !!itemsContainer.parentNode?.querySelector('.paging .btnNextPage:not([disabled])');

        if (hasNextPage && pageEnd > 0 && libraryId &&
            typeof playbackManager.getItemsForPlayback === 'function') {
            const query = isMusicVideosPage
                ? getMusicVideosPlaybackQuery(
                    libraryId,
                    librarySettings,
                    knownIndex === null ? pageEnd - 1 : pageEnd,
                    knownIndex === null ? musicVideosPageSize + 1 : 1
                )
                : {
                    parentId: libraryId,
                    recursive: true,
                    mediaTypes: ['Video'],
                    sortBy: ['SortName', 'ProductionYear'],
                    sortOrder: ['Ascending'],
                    startIndex: pageEnd,
                    limit: 1
                };

            nextVideoPromise = Promise.resolve()
                .then(() => playbackManager.getItemsForPlayback(card.getAttribute('data-serverid'), query))
                .then(result => {
                    const resultItems = result?.Items || [];
                    if (!isMusicVideosPage) {
                        return resultItems[0]?.Id;
                    }

                    if (knownIndex !== null) {
                        // The list knows which item this is, so its successor is
                        // the next item of the library, mounted or not.
                        const successor = resultItems[0];
                        if (!successor?.Id) {
                            return undefined;
                        }
                        musicVideoNextIndex = knownIndex + 1;
                        musicVideoNextPageIds = [successor.Id];
                        return successor.Id;
                    }

                    const anchorId = musicVideoPageItemIds[musicVideoPageItemIds.length - 1];
                    const anchorIndex = resultItems.findIndex(item => item.Id === anchorId);
                    const nextPageItemIds = getItemIdsAfterAnchor(resultItems, anchorId);
                    const nextId = nextPageItemIds[0];
                    if (!nextId) {
                        console.error('Input Plugin: Could not find the last visible video in the next-page lookup; refusing to guess the successor.', {
                            anchorId,
                            lookupStartIndex: pageEnd - 1,
                            responseStartIndex: result?.StartIndex ?? null
                        });
                        return undefined;
                    }

                    musicVideoNextIndex = (result?.StartIndex ?? pageEnd - 1) + anchorIndex + 1;
                    musicVideoNextPageIds = nextPageItemIds;
                    return nextId;
                });
        }
    }

    if (!nextVideoId && !nextVideoPromise) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const serverId = card.getAttribute('data-serverid');
    const itemId = card.getAttribute('data-id');
    const startPositionTicks = action === 'resume' ? Number(card.getAttribute('data-positionticks')) : 0;

    if (isMusicVideosPage && libraryId && musicVideosPageSize > 0) {
        pendingMusicVideoReturn = {
            libraryId,
            libraryRoute: window.location.hash,
            itemId,
            startIndex: pageStartIndex,
            pageChecks: 0,
            pageCheckScheduled: false,
            pageChangeRequested: false
        };
    }

    Promise.resolve(nextVideoId || nextVideoPromise)
        .catch(error => {
            console.error('Input Plugin: Failed to find the next library video:', error);
            return null;
        })
        .then(nextId => {
            if (!nextId) {
                pendingMusicVideoPageAdvance = null;
            } else if (isMusicVideosPage && libraryId && Number.isInteger(musicVideoNextIndex)) {
                pendingMusicVideoPageAdvance = {
                    itemId: nextId,
                    libraryId,
                    itemIndex: musicVideoNextIndex,
                    pageSize: musicVideosPageSize,
                    pageStartIndex: musicVideoNextPageIds ? musicVideoNextIndex : pageStartIndex,
                    pageItemIds: musicVideoNextPageIds || musicVideoPageItemIds,
                    librarySettings,
                    serverId,
                    libraryRoute: window.location.hash
                };
            }

            return playbackManager.play({
                ids: nextId ? [itemId, nextId] : [itemId],
                serverId,
                startIndex: 0,
                startPositionTicks: Number.isFinite(startPositionTicks) ? startPositionTicks : 0
            });
        })
        .catch(error => {
            pendingMusicVideoPageAdvance = null;
            console.error('Input Plugin: Failed to start the selected video:', error);
        });
}

// A library page shows one page of items and replaces the whole grid when the
// reader moves to another page. That replacement is expensive — a full
// re-render plus a scroll jump — and so is asking for a large library at once:
// the first paint has to build a card for every item.
//
// So the feed keeps the band the client rendered and appends the neighbouring
// bands to it, a band at a time, as the reader approaches an edge of what is
// mounted. Spacers stand in for everything that is not mounted, so the document
// is as tall as the whole library while only a few hundred cards exist. The
// client always stays pointed at its own first band — the top of the page is
// React's, and nothing trims it — so a reader who returns to a library is
// scrolled down to where they left it after that first band renders.
const INFINITE_SCROLL_LOG = true;
// The band the client renders by itself, and the size of every band the feed
// asks for.
const LIBRARY_PAGE_LIMIT = 120;
const FEED_BAND_SIZE = 120;
// Fetch the next band when the reader is this close to an edge of what is
// mounted, so it is there before they reach it.
const FEED_LOAD_AHEAD = 90;
const FEED_MAX_CARDS = 600;
const FEED_TRIM_TO = 420;
const LIBRARY_POSITION_PREFIX = 'jmp-library-position:';

function logInfiniteScroll(message, data) {
    if (!INFINITE_SCROLL_LOG) {
        return;
    }
    try {
        console.info(`[jmp-infinite] ${message}`, JSON.stringify(data));
    } catch {
        // Never let diagnostics break the list.
    }
}

function readLibraryPosition(libraryId) {
    if (!libraryId) {
        return null;
    }
    const value = Number(window.localStorage.getItem(LIBRARY_POSITION_PREFIX + libraryId));
    return Number.isFinite(value) && value > 0 ? value : null;
}

// The page size is a per-user value the client keeps in local storage, and each
// library remembers the page it was left on. The client would open there on its
// own, but the feed needs the band that holds the reader's remembered position,
// so that its first render is where they left off. This runs before the client
// boots.
function prepareLibraryView() {
    try {
        const credentials = JSON.parse(localStorage.getItem('jellyfin_credentials') || 'null');
        const servers = Array.isArray(credentials?.Servers) ? credentials.Servers : [];
        const sizeKeys = ['libraryPageSize'];
        for (const server of servers) {
            if (server?.UserId) {
                sizeKeys.push(`${server.UserId}-libraryPageSize`);
            }
        }
        for (const key of sizeKeys) {
            if (Number(localStorage.getItem(key)) === LIBRARY_PAGE_LIMIT) {
                continue;
            }
            localStorage.setItem(key, String(LIBRARY_PAGE_LIMIT));
            logInfiniteScroll('page-size', { key });
        }

        for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            const raw = key ? localStorage.getItem(key) : null;
            if (!raw?.startsWith('{')) {
                continue;
            }
            try {
                const settings = JSON.parse(raw);
                if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
                    !('StartIndex' in settings)) {
                    continue;
                }
                // The client's own remembered page is not used: the list is
                // anchored on the band it renders, which is the first one.
                if (Number(settings.StartIndex) === 0) {
                    continue;
                }
                settings.StartIndex = 0;
                localStorage.setItem(key, JSON.stringify(settings));
            } catch {
                // Not a settings entry.
            }
        }
    } catch {
        // An unreadable cache only means the client's own defaults.
    }
}

// The request the client makes for a library describes its sort and filters, and
// later bands have to match it or the appended items would be ordered
// differently. The client's own request is the best source; when the client
// answers from its persisted cache there is no request to read, so the stored
// library settings — the same values it builds that request from — are used.
const libraryItemsParams = new Map();

function rememberLibraryItemsRequest(url) {
    const text = typeof url === 'string' ? url : url?.url;
    const at = typeof text === 'string' ? text.indexOf('/Items?') : -1;
    if (at < 0) {
        return;
    }

    const params = {};
    for (const [key, value] of new URLSearchParams(text.slice(at + '/Items?'.length))) {
        const name = key.charAt(0).toUpperCase() + key.slice(1);
        if (name === 'UserId') {
            continue;
        }
        if (params[name] === undefined) {
            params[name] = value;
        } else if (Array.isArray(params[name])) {
            params[name].push(value);
        } else {
            params[name] = [params[name], value];
        }
    }
    if (!params.ParentId) {
        return;
    }
    libraryItemsParams.set(params.ParentId, params);
    if (libraryItemsParams.size > 40) {
        libraryItemsParams.delete(libraryItemsParams.keys().next().value);
    }
}

function watchLibraryItemsRequests() {
    const open = window.XMLHttpRequest?.prototype?.open;
    if (typeof open !== 'function' || open.__jmpWatched) {
        return;
    }
    window.XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        try {
            rememberLibraryItemsRequest(url);
        } catch {
            // Recording the request is best effort.
        }
        return open.call(this, method, url, ...rest);
    };
    window.XMLHttpRequest.prototype.open.__jmpWatched = true;
}

prepareLibraryView();
watchLibraryItemsRequests();

function getActiveLibraryPage() {
    // The client keeps the page that was navigated away from in the document,
    // hidden, with its cards still in it.
    for (const page of document.querySelectorAll('.libraryPage')) {
        if (!page.classList.contains('hide')) {
            return page;
        }
    }
    return null;
}

function findCardsContainer(page) {
    let best = null;
    let bestCount = 0;
    for (const candidate of page.querySelectorAll('.itemsContainer')) {
        const count = candidate.querySelectorAll(':scope > .card').length;
        if (count > bestCount) {
            best = candidate;
            bestCount = count;
        }
    }
    return best;
}

function getContainerCards(container) {
    if (!container) {
        return [];
    }
    return Array.from(container.children).filter(child => child.classList?.contains('card'));
}

function parsePageRangeLabel(label) {
    const values = label?.match(/[\d][\d,.\u00a0\u202f]*/g)
        ?.map(value => Number(value.replace(/[^\d]/g, '')));
    if (!values?.length) {
        return null;
    }
    if (values.length === 1) {
        // A single number is the whole library in one page: it starts at the
        // first item.
        return { startIndex: 0, endIndex: values[0], total: values[0], label };
    }

    for (let index = 0; index + 2 < values.length; index++) {
        const start = values[index];
        const end = values[index + 1];
        const total = values[index + 2];
        if (start >= 1 && end >= start && total >= end) {
            return { startIndex: start - 1, endIndex: end, total, label };
        }
    }
    return null;
}

// What the client's own grid holds. The chip is read last: the client keeps the
// toolbar chip of the library that was open before, so the grid decides the
// range and the chip only fills in the total.
function getClientBand(page) {
    const grid = findCardsContainer(page);
    const cards = getContainerCards(grid).filter(card => card.dataset.jmpFeed !== 'true');
    const chipLabel = document.querySelector('.MuiToolbar-root.padded-left .MuiChip-label')
        ?.textContent?.trim();
    const parsed = parsePageRangeLabel(chipLabel || page.querySelector('.paging')?.textContent?.trim());

    if (!cards.length) {
        return null;
    }
    if (!parsed) {
        return { grid, cards, startIndex: 0, total: cards.length };
    }
    if (parsed.total <= cards.length) {
        return { grid, cards, startIndex: 0, total: cards.length };
    }
    return { grid, cards, startIndex: parsed.startIndex, total: parsed.total };
}

// The range of items the list holds: the feed keeps the whole library, whatever
// the client's grid underneath it is showing.
function getActivePageRange(page) {
    if (libraryFeed?.page === page && libraryFeed.grid.isConnected) {
        return { startIndex: 0, endIndex: libraryFeed.total, total: libraryFeed.total, label: null };
    }
    const band = getClientBand(page);
    if (!band) {
        return null;
    }
    return {
        startIndex: band.startIndex,
        endIndex: band.startIndex + band.cards.length,
        total: band.total,
        label: null
    };
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

const FEED_SPACER_CLASS = 'jmp-feed-spacer';
const FEED_SPACER_STYLE = 'width:100%;flex:0 0 100%;height:0;pointer-events:none;';
// The page a jump asked for, for as long as the label needs to catch up.
let navAnchor = null;
let libraryFeed = null;

function feedSpacer() {
    const spacer = document.createElement('div');
    spacer.className = FEED_SPACER_CLASS;
    spacer.setAttribute('aria-hidden', 'true');
    spacer.style.cssText = FEED_SPACER_STYLE;
    return spacer;
}

// The spacer between two item counts, in rows. The client's band does not end on
// a whole row (a band of 120 in nine columns leaves a row part filled), and the
// spacer forces a line break, so the rows are counted from the band's own last
// row rather than from its length.
function feedSpacerRows(feed, fromIndex, toIndex) {
    const columns = Math.max(1, feed.columns);
    return Math.max(0, Math.ceil(toIndex / columns) - Math.ceil(fromIndex / columns));
}

function feedCards(feed) {
    return Array.from(feed.grid.children)
        .filter(child => child.classList?.contains('card') && child.dataset.jmpFeed === 'true');
}

function feedCardAt(feed, index) {
    return feed.grid.querySelector(`.card[data-jmp-feed="true"][data-jmp-index="${index}"]`);
}

// Columns and row pitch, measured from cards that are laid out. Cards are
// uniform, so the first row and the start of the second are enough.
function feedMeasure(feed, cards) {
    const sample = cards || getContainerCards(feed.grid);
    if (sample.length < 2) {
        return;
    }
    const first = sample[0].getBoundingClientRect();
    if (!first.height) {
        return;
    }

    let columns = 0;
    for (const card of sample) {
        if (Math.abs(card.getBoundingClientRect().top - first.top) < 2) {
            columns++;
        } else {
            break;
        }
    }

    let pitch = Math.round(first.height);
    for (const card of sample) {
        const top = card.getBoundingClientRect().top;
        if (top - first.top > first.height / 2) {
            pitch = Math.round(top - first.top);
            break;
        }
    }

    feed.columns = Math.max(1, columns);
    feed.rowHeight = Math.max(1, pitch);
    feed.measuredWidth = feed.grid.clientWidth;
}

// The document position of the client's first card. Everything after it is
// offset by whole rows, so this plus the row arithmetic is the whole geometry.
function feedContentTop(feed) {
    return feed.grid.getBoundingClientRect().top + window.scrollY;
}

function feedClientRows(feed) {
    return Math.ceil(feed.anchorEnd / Math.max(1, feed.columns));
}

// Where the copies begin in the document: after the client's band and after the
// spacer that stands in for the trimmed-away bands above them.
function feedClonesTop(feed) {
    return feedContentTop(feed) + feedClientRows(feed) * feed.rowHeight +
        (feed.topSpacerRows || 0) * feed.rowHeight;
}

// Where the copies really begin and how tall their rows are. They are cloned
// from the client's card but not laid out by it, so their row pitch can be a
// pixel or two off the client's band — and over a few hundred rows that is a
// whole row, which is enough to make the list name the wrong page.
function feedCloneGeometry(feed) {
    const first = feedCardAt(feed, feed.windowStart);
    if (!first) {
        return null;
    }
    const top = first.getBoundingClientRect().top + window.scrollY;
    let pitch = feed.rowHeight;
    const nextRow = feed.columns > 0 ? feedCardAt(feed, feed.windowStart + feed.columns) : null;
    if (nextRow) {
        const measured = Math.round(nextRow.getBoundingClientRect().top - first.getBoundingClientRect().top);
        if (measured > 1) {
            pitch = measured;
        }
    }
    return { top, pitch };
}

function feedSetSpacers(feed) {
    feed.topSpacerRows = feedSpacerRows(feed, feed.anchorEnd, feed.windowStart);
    const rowsBelow = feedSpacerRows(feed, feed.windowEnd, feed.total);
    feed.topSpacer.style.height = `${feed.topSpacerRows * feed.rowHeight}px`;
    feed.bottomSpacer.style.height = `${rowsBelow * feed.rowHeight}px`;
}

function feedPrimeCard(card, feed, item, index) {
    card.dataset.jmpIndex = String(index);
    card.dataset.jmpFeed = 'true';
    card.dataset.id = item.Id;
    if (item.Type) {
        card.dataset.type = item.Type;
    }
    if (item.MediaType) {
        card.dataset.mediatype = item.MediaType;
    }
    card.dataset.isfolder = item.IsFolder ? 'true' : 'false';
    card.dataset.prefix = item.Prefix || '';

    const link = card.querySelector('.cardOverlayContainer a') || card.querySelector('a');
    if (link) {
        const serverId = card.dataset.serverid || feed.serverId || '';
        link.setAttribute('href', `#/details?id=${item.Id}${serverId ? `&serverId=${serverId}` : ''}`);
        if (item.Name) {
            link.setAttribute('aria-label', item.Name);
        }
    }

    const text = card.querySelector('.cardText');
    if (text && item.Name) {
        text.textContent = item.Name;
    }
    return card;
}

function feedSetPoster(card, item, fillHeight) {
    const tag = item.ImageTags?.Primary || item.PrimaryImageTag;
    const image = card.querySelector('.cardImageContainer.coveredImage > div > span') ||
        card.querySelector('.cardImageContainer.coveredImage');
    if (!item.Id || !image) {
        return;
    }
    try {
        const params = { quality: 96, fillHeight: Math.max(64, Math.round(fillHeight)) };
        if (tag) {
            params.tag = tag;
        }
        const url = window.ApiClient.getUrl(`Items/${item.Id}/Images/Primary`, params);
        image.style.backgroundImage = `url("${url}")`;
        image.style.backgroundSize = 'cover';
        image.style.backgroundPosition = 'center';
        image.style.opacity = '1';
    } catch {
        // A missing poster is not worth failing the whole band for.
    }
}

// The copies always sit between the two spacers, after the client's band, which
// is the part of the grid React owns and this list leaves alone.
function feedInsert(feed, items, startIndex, where = 'end') {
    const fragment = document.createDocumentFragment();
    items.forEach((item, offset) => {
        const card = feedPrimeCard(feed.template.cloneNode(true), feed, item, startIndex + offset);
        feedSetPoster(card, item, feed.rowHeight);
        fragment.appendChild(card);
    });
    if (where === 'start') {
        feed.grid.insertBefore(fragment, feed.topSpacer.nextSibling);
    } else {
        feed.grid.insertBefore(fragment, feed.bottomSpacer);
    }
}

function feedClearCards(feed) {
    for (const card of feedCards(feed)) {
        card.remove();
    }
}

function feedQueue(feed, work) {
    const queued = (feed.pendingLoad || Promise.resolve()).catch(() => { }).then(work);
    feed.pendingLoad = queued.catch(() => { });
    return queued;
}

function feedRequestParams(feed, startIndex, limit) {
    const captured = libraryItemsParams.get(feed.libraryId);
    const params = {};

    if (captured) {
        for (const [key, value] of Object.entries(captured)) {
            params[key] = Array.isArray(value) ? value.join(',') : value;
        }
    } else {
        const settings = feed.settings || {};
        params.ParentId = feed.libraryId;
        params.Recursive = 'false';
        params.Fields = 'PrimaryImageAspectRatio,BasicSyncInfo,MediaSourceCount,Overview';
        params.ImageTypeLimit = 1;
        params.EnableImageTypes = 'Primary,Backdrop,Thumb';
        params.SortBy = Array.isArray(settings.SortBy) && settings.SortBy.length
            ? settings.SortBy.join(',')
            : 'SortName';
        params.SortOrder = settings.SortOrder || 'Ascending';
        for (const [key, value] of Object.entries(settings.Filters || {})) {
            if (value === undefined || value === null) {
                continue;
            }
            if (Array.isArray(value) && !value.length) {
                continue;
            }
            params[key] = Array.isArray(value) ? value.join(',') : value;
        }
    }

    delete params.StartIndex;
    delete params.Limit;
    delete params.EnableTotalRecordCount;
    if (!params.ParentId) {
        params.ParentId = feed.libraryId;
    }
    params.StartIndex = startIndex;
    params.Limit = limit;
    return params;
}

const FEED_REQUEST_TIMEOUT_MS = 8000;

function feedFetch(feed, startIndex, limit) {
    const userId = window.ApiClient?.getCurrentUserId?.();
    if (!userId || limit <= 0) {
        return Promise.resolve({ items: [], total: null });
    }

    const request = window.ApiClient.getItems(userId, feedRequestParams(feed, startIndex, limit))
        .then(result => ({
            items: Array.isArray(result?.Items) ? result.Items : [],
            total: Number.isFinite(result?.TotalRecordCount) ? result.TotalRecordCount : null
        }))
        .catch(error => {
            logInfiniteScroll('band-failed', { startIndex, limit, error: String(error) });
            return { items: [], total: null };
        });

    // Bands are queued one behind the other, so a request that never settles
    // would stop the list from ever loading again. Losing one band is the
    // smaller loss.
    const timeout = new Promise(resolve => {
        window.setTimeout(() => resolve({ items: [], total: null }), FEED_REQUEST_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]);
}

function feedApplyTotal(feed, total) {
    if (total === null || total === feed.total) {
        return;
    }
    feed.total = total;
    feedSetSpacers(feed);
}

async function feedGrowForward(feed) {
    if (feed.growing || feed.windowEnd >= feed.total) {
        return false;
    }
    const epoch = feed.epoch;
    feed.growing = true;
    try {
        return await feedQueue(feed, async () => {
            if (libraryFeed !== feed || feed.epoch !== epoch) {
                return false;
            }
            const start = feed.windowEnd;
            const limit = Math.min(FEED_BAND_SIZE, feed.total - start);
            const { items, total } = await feedFetch(feed, start, limit);
            if (libraryFeed !== feed || feed.epoch !== epoch) {
                return false;
            }
            if (!items.length) {
                if (total !== null) {
                    feedApplyTotal(feed, total);
                }
                return false;
            }
            feedInsert(feed, items, start);
            feed.windowEnd = start + items.length;
            feedApplyTotal(feed, total);
            feedSetSpacers(feed);
            logInfiniteScroll('band', { start, count: items.length, windowEnd: feed.windowEnd });
            return true;
        });
    } finally {
        feed.growing = false;
    }
}

// Growing upwards prepends whole rows and takes their height out of the top
// spacer in the same task, so what the reader is looking at does not move.
async function feedGrowBackward(feed) {
    if (feed.growing || feed.windowStart <= feed.anchorEnd) {
        return false;
    }
    const epoch = feed.epoch;
    feed.growing = true;
    try {
        return await feedQueue(feed, async () => {
            if (libraryFeed !== feed || feed.epoch !== epoch) {
                return false;
            }
            const rows = Math.min(
                Math.ceil(FEED_BAND_SIZE / feed.columns),
                feedSpacerRows(feed, feed.anchorEnd, feed.windowStart)
            );
            if (rows < 1) {
                return false;
            }
            const count = rows * feed.columns;
            const start = feed.windowStart - count;
            const { items } = await feedFetch(feed, start, count);
            if (libraryFeed !== feed || feed.epoch !== epoch || !items.length) {
                return false;
            }
            feedInsert(feed, items, start, 'start');
            feed.windowStart = start;
            feedSetSpacers(feed);
            logInfiniteScroll('band-back', { start, count: items.length, windowStart: feed.windowStart });
            return true;
        });
    } finally {
        feed.growing = false;
    }
}

// Puts the band holding the given index on the grid and drops the copies that
// were there, which is how the navigator reaches a page that is not mounted.
function feedShowBand(feed, index) {
    const row = Math.floor(Math.max(0, index) / Math.max(1, feed.columns));
    const aligned = Math.max(0, Math.min(feed.total - 1, row * feed.columns));
    const limit = Math.min(FEED_BAND_SIZE, feed.total - aligned);

    // A position inside the band the client rendered needs no copies at all.
    if (aligned < feed.anchorEnd) {
        feedClearCards(feed);
        feed.windowStart = feed.anchorEnd;
        feed.windowEnd = feed.anchorEnd;
        feed.epoch++;
        feedSetSpacers(feed);
        return Promise.resolve(true);
    }

    if (feed.showing === aligned) {
        return Promise.resolve(false);
    }
    feed.showing = aligned;
    feed.jumpingUntil = Date.now() + 400;

    return feedQueue(feed, async () => {
        const { items, total } = await feedFetch(feed, aligned, limit);
        if (libraryFeed !== feed || !items.length) {
            return false;
        }
        feedClearCards(feed);
        feed.windowStart = aligned;
        feed.windowEnd = aligned;
        feed.epoch++;
        feedInsert(feed, items, aligned);
        feed.windowEnd = aligned + items.length;
        feedApplyTotal(feed, total);
        feedSetSpacers(feed);
        logInfiniteScroll('band-show', { start: aligned, count: items.length });
        return true;
    }).finally(() => {
        if (feed.showing === aligned) {
            feed.showing = null;
        }
    });
}

// Drops rows the reader has passed, from whichever end has more of them, once
// too much is mounted. Their height moves into the spacer, so nothing moves.
// The client's band is never dropped: React owns those cards.
function feedTrim(feed) {
    const mounted = feed.windowEnd - feed.windowStart;
    if (mounted <= FEED_MAX_CARDS) {
        return;
    }
    const excessRows = Math.floor((mounted - FEED_TRIM_TO) / Math.max(1, feed.columns));
    if (excessRows <= 0) {
        return;
    }

    const mountedRows = Math.ceil(mounted / Math.max(1, feed.columns));
    const clonesTop = feedClonesTop(feed);
    const rowsAbove = Math.max(0, Math.floor((window.scrollY - clonesTop) / feed.rowHeight));
    const rowsVisible = Math.ceil(window.innerHeight / feed.rowHeight) + 1;
    const rowsBelow = Math.max(0, mountedRows - rowsAbove - rowsVisible);

    if (rowsAbove >= rowsBelow) {
        const drop = Math.min(excessRows, rowsAbove) * feed.columns;
        if (drop <= 0) {
            return;
        }
        for (const card of feedCards(feed).slice(0, drop)) {
            card.remove();
        }
        feed.windowStart += drop;
        feedSetSpacers(feed);
        logInfiniteScroll('trim', { side: 'top', drop, windowStart: feed.windowStart });
        return;
    }

    const drop = Math.min(excessRows, rowsBelow) * feed.columns;
    if (drop <= 0) {
        return;
    }
    for (const card of feedCards(feed).slice(-drop)) {
        card.remove();
    }
    feed.windowEnd -= drop;
    feedSetSpacers(feed);
    logInfiniteScroll('trim', { side: 'bottom', drop, windowEnd: feed.windowEnd });
}

function feedScrollToIndex(feed, index) {
    const card = feedCardAt(feed, index) ||
        getContainerCards(feed.grid)[index];
    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    let top;
    if (card) {
        top = card.getBoundingClientRect().top + window.scrollY;
    } else if (index < feed.anchorEnd) {
        top = feedContentTop(feed) + Math.floor(index / feed.columns) * feed.rowHeight;
    } else {
        top = feedClonesTop(feed) + Math.floor((index - feed.windowStart) / feed.columns) * feed.rowHeight;
    }
    window.scrollTo(0, Math.max(0, top - Math.max(0, headerBottom)));
    // The list is about to be somewhere else; loading bands around where it
    // used to be would be wasted, and would fight the scroll.
    feed.jumpingUntil = Date.now() + 400;
    navAnchor = { index, until: Date.now() + 800 };
    scheduleViewportCheck();
    return true;
}

async function feedJumpTo(index) {
    const feed = libraryFeed;
    if (!feed || !feed.grid.isConnected) {
        return false;
    }
    // Only a position that is really on the grid can be scrolled to. Anything
    // else is fetched first, so a jump never lands on empty space.
    if (feedCardAt(feed, index) || index < feed.anchorEnd) {
        return feedScrollToIndex(feed, index);
    }
    if (!(await feedShowBand(feed, index))) {
        return false;
    }
    return feedScrollToIndex(feed, index);
}

function feedUpdate() {
    const feed = libraryFeed;
    if (!feed || !feed.grid.isConnected) {
        return;
    }
    if (feed.grid.clientWidth !== feed.measuredWidth) {
        feedMeasure(feed);
        feedSetSpacers(feed);
    }

    const index = getVisibleLibraryIndex();
    if (index === null) {
        return;
    }

    if (Date.now() < feed.jumpingUntil) {
        // A jump is in flight: the window it left is not where the reader is
        // going, so nothing is grown from it.
        feedTrim(feed);
        return;
    }

    if (index < feed.windowStart) {
        feedGrowBackward(feed).catch(() => { });
    } else if (index >= feed.windowEnd) {
        // Just past the end: extend. Far past it: show the band that holds them.
        if (index < feed.windowEnd + FEED_BAND_SIZE) {
            feedGrowForward(feed).catch(() => { });
        } else {
            feedShowBand(feed, index).catch(() => { });
        }
    } else if (feed.total - feed.windowEnd > 0 && index >= feed.windowEnd - FEED_LOAD_AHEAD) {
        feedGrowForward(feed).catch(() => { });
    } else if (feed.windowStart > feed.anchorEnd && index <= feed.windowStart + FEED_LOAD_AHEAD) {
        feedGrowBackward(feed).catch(() => { });
    }

    feedTrim(feed);
}

// Which item the reader is looking at: the card under the header when there is
// one, and otherwise the row the spacers put the viewport in.
function getVisibleLibraryIndex() {
    const page = getActiveLibraryPage();
    if (!page) {
        return null;
    }

    const feed = libraryFeed?.page === page && libraryFeed.grid.isConnected ? libraryFeed : null;
    if (feed) {
        if (feed.rowHeight <= 1) {
            return null;
        }
        // The card under the header is exact; the arithmetic below is only for
        // the spacers, where there is no card to read and a row is a guess.
        const probed = feedProbeCardIndex();
        if (probed !== null) {
            return Math.min(feed.total - 1, Math.max(0, probed));
        }
        const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
        const y = window.scrollY + Math.max(0, headerBottom) + 40;
        const clientTop = feedContentTop(feed);
        const clientBottom = clientTop + feedClientRows(feed) * feed.rowHeight;
        if (y < clientBottom) {
            const row = Math.floor((y - clientTop) / feed.rowHeight);
            return Math.min(feed.anchorEnd - 1, Math.max(0, row * feed.columns));
        }
        const clones = feedCloneGeometry(feed);
        const clonesTop = clones ? clones.top : clientBottom + (feed.topSpacerRows || 0) * feed.rowHeight;
        const clonePitch = clones ? clones.pitch : feed.rowHeight;
        if (y < clonesTop) {
            // Inside the spacer: the reader is between the client's band and the
            // first copy, so the first copy is the nearest item.
            return Math.min(feed.total - 1, feed.windowStart);
        }
        const row = Math.floor((y - clonesTop) / clonePitch);
        const index = feed.windowStart + row * feed.columns;
        return Math.min(feed.total - 1, Math.max(feed.windowStart, index));
    }

    // A library the client holds whole: its grid is the list.
    const container = findCardsContainer(page);
    const cards = getContainerCards(container);
    const first = cards[0];
    if (!container || !first) {
        return null;
    }
    try {
        const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
        const stack = document.elementsFromPoint(
            Math.round(window.innerWidth / 2),
            Math.round(headerBottom + 40)
        ) || [];
        for (const element of stack) {
            const card = element.closest?.('.card');
            const hit = card ? cards.indexOf(card) : -1;
            if (hit >= 0) {
                return hit;
            }
        }
        const rect = first.getBoundingClientRect();
        if (!rect.height) {
            return null;
        }
        const columns = Math.max(1, Math.round(container.clientWidth / rect.width));
        const row = Math.floor(Math.max(0, headerBottom - rect.top) / rect.height);
        return Math.min(cards.length - 1, row * columns);
    } catch {
        return null;
    }
}

// The card under the header, if the reader is looking at one. Unlike the
// geometric index this is only true for cards that are really on screen, which
// is what restoring a position has to be checked against.
function feedProbeCardIndex() {
    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    const x = Math.round(window.innerWidth / 2);
    for (const offset of [40, 120, 200, 300]) {
        const stack = document.elementsFromPoint(x, Math.round(headerBottom + offset)) || [];
        for (const element of stack) {
            const card = element.closest?.('.card');
            const index = Number(card?.dataset.jmpIndex);
            if (Number.isInteger(index)) {
                return index;
            }
        }
    }
    return null;
}

// Moves to a position the list already holds: a plain scroll, so it costs
// nothing and leaves the list alone.
function scrollToLibraryIndex(index) {
    const page = getActiveLibraryPage();
    if (!page) {
        return false;
    }
    if (libraryFeed?.page === page && libraryFeed.grid.isConnected) {
        if (libraryFeed && (feedCardAt(libraryFeed, index) || index < libraryFeed.anchorEnd)) {
            return feedScrollToIndex(libraryFeed, index);
        }
        return false;
    }

    const container = findCardsContainer(page);
    const cards = getContainerCards(container);
    const range = getActivePageRange(page);
    if (!range || !cards.length) {
        return false;
    }
    const offset = index - range.startIndex;
    if (offset < 0 || offset >= cards.length) {
        return false;
    }
    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    const top = cards[offset].getBoundingClientRect().top + window.scrollY - Math.max(0, headerBottom);
    window.scrollTo(0, Math.max(0, top));
    scheduleViewportCheck();
    return true;
}

function readLibrarySettings(libraryId) {
    for (const prefix of ['musicvideos', 'folders']) {
        const raw = window.localStorage.getItem(`${prefix} - ${libraryId}`);
        if (!raw) {
            continue;
        }
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

// Starts a list on a library the client cannot hold whole: its own band becomes
// the fixed top of the list, and the bands after it are copies.
function createLibraryFeed(page) {
    const band = getClientBand(page);
    if (!band || !band.cards.length || band.total <= band.cards.length) {
        return null;
    }

    const libraryId = getCurrentLibraryId();
    const settings = readLibrarySettings(libraryId) || {};
    if (settings.ViewMode && settings.ViewMode !== 'grid') {
        // The list layout is the client's own business.
        return null;
    }
    if (getComputedStyle(band.grid).flexWrap !== 'wrap') {
        // The client applies the grid's layout classes after the container
        // exists; a container that is not a wrapping grid yet is not ready.
        return null;
    }

    band.cards.forEach((card, offset) => {
        card.dataset.jmpIndex = String(offset);
    });

    const feed = {
        page,
        libraryId,
        settings,
        grid: band.grid,
        clientGrid: band.grid,
        template: band.cards[0].cloneNode(true),
        templateId: band.cards[0].dataset.id,
        serverId: band.cards[0].dataset.serverid || '',
        total: band.total,
        anchorEnd: band.cards.length,
        windowStart: band.cards.length,
        windowEnd: band.cards.length,
        topSpacer: feedSpacer(),
        bottomSpacer: feedSpacer(),
        columns: 1,
        rowHeight: 1,
        measuredWidth: 0,
        topSpacerRows: 0,
        epoch: 0,
        jumpingUntil: 0,
        growing: false,
        showing: null,
        pendingLoad: null
    };
    feedMeasure(feed, band.cards);

    band.grid.append(feed.topSpacer, feed.bottomSpacer);
    feedSetSpacers(feed);

    logInfiniteScroll('feed', {
        total: feed.total,
        anchor: feed.anchorEnd,
        columns: feed.columns,
        rowHeight: feed.rowHeight
    });
    return feed;
}

function feedIsCurrent(feed, page) {
    if (!feed || feed.page !== page || !feed.grid.isConnected ||
        !feed.topSpacer.isConnected || !feed.bottomSpacer.isConnected) {
        return false;
    }
    // The client re-renders its grid when the sort or a filter changes; when the
    // band underneath no longer matches, the list is rebuilt from the new one.
    return getContainerCards(feed.grid)[0]?.dataset.id === feed.templateId;
}

function feedTeardown() {
    if (!libraryFeed) {
        return;
    }
    const feed = libraryFeed;
    libraryFeed = null;
    for (const card of feedCards(feed)) {
        card.remove();
    }
    feed.topSpacer.remove();
    feed.bottomSpacer.remove();
}

// A previous list may have left spacers or copies behind in a grid the client
// rebuilt; those would sit in the document as stray items.
function feedSweep() {
    const keep = libraryFeed?.grid;
    for (const page of document.querySelectorAll('.libraryPage')) {
        for (const grid of page.querySelectorAll('.itemsContainer')) {
            if (grid === keep) {
                continue;
            }
            for (const stale of grid.querySelectorAll(`.${FEED_SPACER_CLASS}, .card[data-jmp-feed="true"]`)) {
                stale.remove();
            }
        }
    }
}

function feedEnsure() {
    const page = getActiveLibraryPage();
    if (!page) {
        feedTeardown();
        feedSweep();
        return null;
    }
    if (libraryFeed && feedIsCurrent(libraryFeed, page)) {
        return libraryFeed;
    }
    if (libraryFeed) {
        logInfiniteScroll('rebuild', {
            firstId: getContainerCards(libraryFeed.grid)[0]?.dataset.id || null
        });
        feedTeardown();
    }

    libraryFeed = createLibraryFeed(page);
    feedSweep();
    return libraryFeed;
}

// The label names the page the reader is looking at, so it has to follow the
// scroll and not only the client's own page changes.
function updatePageNavLabel() {
    if (!pageNav) {
        return;
    }
    const state = getPagePickerState(null);
    if (!state) {
        return;
    }
    if (pageNav.label.textContent !== state.label) {
        pageNav.label.textContent = state.label;
    }
    pageNav.previous.disabled = state.currentPage <= 1;
    pageNav.next.disabled = state.currentPage >= state.totalPages;
}

let viewportCheckFrame = 0;
let lastScrollAt = 0;
let lastLabelUpdateAt = 0;

function handleWindowScroll() {
    lastScrollAt = Date.now();
    scheduleViewportCheck();
}

function scheduleViewportCheck() {
    if (viewportCheckFrame) {
        return;
    }
    // A timer instead of requestAnimationFrame: the web view stops painting
    // frames while the window is in the background.
    viewportCheckFrame = window.setTimeout(handleViewportCheck, 50);
}

function handleViewportCheck() {
    viewportCheckFrame = 0;
    feedEnsure();
    feedUpdate();
    followLibraryPosition();
    const restoring = syncFeedReveal();
    if (!restoring && Date.now() - lastLabelUpdateAt >= 150) {
        lastLabelUpdateAt = Date.now();
        updatePageNavLabel();
    }
}

// Where the reader was in each library, so coming back to one puts them back
// where they left it.
// `attempts` and `deadline` bound the restore: the client resets the scroll when
// it finishes mounting a page, so the scroll has to be re-asserted until the
// card under the header really is the remembered one. `settleUntil` then keeps
// that late reset from being written back over the remembered position.
let libraryPosition = {
    id: null,
    restored: true,
    target: null,
    jumping: false,
    attempts: 0,
    deadline: 0,
    settleUntil: 0,
    savingDisabled: false
};
let lastSavedPositionAt = 0;
let lastSavedPositionIndex = -1;

function followLibraryPosition() {
    const libraryId = getCurrentLibraryId();
    if (libraryId !== libraryPosition.id) {
        // A different library: put the reader back where they were in it.
        libraryPosition = {
            id: libraryId,
            restored: false,
            target: readLibraryPosition(libraryId),
            jumping: false,
            attempts: 0,
            deadline: Date.now() + 2500,
            settleUntil: 0,
            savingDisabled: false
        };
        lastSavedPositionIndex = -1;
    }

    if (!libraryPosition.restored) {
        restoreLibraryPosition();
    }

    if (!libraryPosition.restored || libraryPosition.savingDisabled ||
        Date.now() < libraryPosition.settleUntil || Date.now() - lastSavedPositionAt < 500) {
        return;
    }
    const index = getVisibleLibraryIndex();
    if (index === null || index === lastSavedPositionIndex) {
        return;
    }
    lastSavedPositionAt = Date.now();
    lastSavedPositionIndex = index;
    try {
        window.localStorage.setItem(LIBRARY_POSITION_PREFIX + libraryPosition.id, String(index));
    } catch {
        // Remembering the position is a convenience; never let it matter.
    }
}

function restoreLibraryPosition() {
    const { target } = libraryPosition;
    if (target === null) {
        libraryPosition.restored = true;
        libraryPosition.settleUntil = Date.now() + 400;
        return;
    }

    const page = getActiveLibraryPage();
    const range = page ? getActivePageRange(page) : null;
    if (!range) {
        return;
    }
    const wanted = Math.min(target, Math.max(0, range.total - 1));

    // The remembered item counts as reached once it is the row the header sits
    // on, which is the same position the navigator would call current.
    const here = feedProbeCardIndex();
    const tolerance = Math.max(1, libraryFeed?.columns || 8);
    if (here !== null && Math.abs(here - wanted) <= tolerance) {
        libraryPosition.restored = true;
        libraryPosition.settleUntil = Date.now() + 800;
        return;
    }

    if (libraryPosition.attempts++ >= 10 || Date.now() > libraryPosition.deadline) {
        // Give up after a couple of seconds and keep whatever is on screen,
        // but do not write it back: the remembered position is still the better
        // one, and the next visit can try again.
        libraryPosition.restored = true;
        libraryPosition.savingDisabled = true;
        return;
    }

    if (scrollToLibraryIndex(wanted)) {
        return;
    }
    if (!libraryPosition.jumping && libraryFeed) {
        libraryPosition.jumping = true;
        feedJumpTo(wanted)
            .catch(() => false)
            .finally(() => {
                libraryPosition.jumping = false;
            });
    }
}

class inputPlugin {
    constructor({ inputManager, playbackManager }) {
        this.name = 'Input Plugin';
        this.type = 'input';
        this.id = 'inputPlugin';

        this.durationCheckInterval = null;
        this.positionUpdateInterval = null;
        this.attachedPlayer = null;

        initPagePicker();

        this.videoBackHandler = event => returnToMusicVideosLibrary(event, playbackManager);
        this.musicVideoReturnHandler = () => {
            window.setTimeout(refreshMusicVideosLibraryOnReturn, 100);
        };
        window.addEventListener('hashchange', this.musicVideoReturnHandler);
        document.addEventListener('viewshow', this.musicVideoReturnHandler, true);
        document.addEventListener('click', this.videoBackHandler, true);
        this.videoPlayClickHandler = event => playVideosFromLibrary(event, playbackManager);
        document.addEventListener('click', this.videoPlayClickHandler, true);

        (async () => {
            const api = await window.apiPromise;

            api.input.hostInput.connect((actions) => {
                actions.forEach(action => {
                    if (action === 'shuffle') {
                        playbackManager.setQueueShuffleMode('Shuffle');
                    } else if (action === 'sorted') {
                        playbackManager.setQueueShuffleMode('Sorted');
                    } else if (action === 'previous') {
                        const currentPlayer = playbackManager._currentPlayer;
                        if (currentPlayer && playbackManager.isPlayingAudio(currentPlayer)) {
                            const currentTime = playbackManager.currentTime(currentPlayer);
                            const currentIndex = playbackManager.getCurrentPlaylistIndex(currentPlayer);

                            if (currentTime >= 5 * 1000 || currentIndex <= 0) {
                                playbackManager.seekPercent(0, currentPlayer);
                            } else {
                                playbackManager.previousTrack(currentPlayer);
                            }
                        } else if (currentPlayer) {
                            playbackManager.previousTrack(currentPlayer);
                        }
                    } else {
                        if (remap.hasOwnProperty(action)) {
                            action = remap[action];
                        }
                        inputManager.handleCommand(action, {});
                    }
                });
            });

            const updateQueueState = function() {
                try {
                    if (!api || !api.player) {
                        return;
                    }

                    const player = playbackManager._currentPlayer;
                    const state = playbackManager.getPlayerState(player);
                    const playlistPromise = Array.isArray(state?.NowPlayingQueue)
                        ? Promise.resolve(state.NowPlayingQueue)
                        : Array.isArray(player?.playlist)
                            ? Promise.resolve(player.playlist)
                            : playbackManager.getPlaylist(player);

                    Promise.resolve(playlistPromise)
                        .then(playlist => {
                            if (!Array.isArray(playlist)) {
                                throw new Error('Playback manager returned an invalid playlist.');
                            }
                            const currentPlaylistItemId = state?.PlaylistItemId ||
                                (typeof playbackManager.getCurrentPlaylistItemId === 'function'
                                    ? playbackManager.getCurrentPlaylistItemId(player)
                                    : null);
                            let currentIndex = currentPlaylistItemId == null
                                ? -1
                                : playlist.findIndex(item => (
                                    item.PlaylistItemId === currentPlaylistItemId ||
                                    item.Id === currentPlaylistItemId
                                ));
                            if (currentIndex < 0 && typeof player?.getCurrentPlaylistIndex === 'function') {
                                currentIndex = player.getCurrentPlaylistIndex();
                            } else if (currentIndex < 0 &&
                                typeof playbackManager._playQueueManager?.getCurrentPlaylistIndex === 'function') {
                                currentIndex = playbackManager._playQueueManager.getCurrentPlaylistIndex();
                            }
                            if (!Number.isInteger(currentIndex) || currentIndex < 0) {
                                return;
                            }
                            const canNext = currentIndex < playlist.length - 1;

                            const isMusic = state?.NowPlayingItem?.MediaType === 'Audio';
                            const canPrevious = isMusic ? true : currentIndex > 0;

                            api.player.notifyQueueChange(canNext, canPrevious);
                        })
                        .catch(error => {
                            console.error('PlayerMedia: Error in updateQueueState:', error);
                        });
                } catch (e) {
                    console.error('PlayerMedia: Error in updateQueueState:', e);
                }
            };

            let globalListenersAttached = false;
            let lastReportedPosition = 0;

            if (!globalListenersAttached) {
                let lastFullscreenState = window.jmpInfo.settings.main.fullscreen;
                window.jmpInfo.settingsUpdate.push(function(section) {
                    if (section === 'main') {
                        const currentFullscreenState = window.jmpInfo.settings.main.fullscreen;
                        if (currentFullscreenState !== lastFullscreenState) {
                            lastFullscreenState = currentFullscreenState;
                            const currentPlayer = playbackManager._currentPlayer;
                            if (currentPlayer) {
                                window.Events.trigger(currentPlayer, 'fullscreenchange');
                            }
                        }
                    }
                });

                if (window.api && window.api.player) {
                    window.api.player.playbackRateChanged.connect(function(rate) {
                        const currentPlayer = playbackManager._currentPlayer;

                        if (currentPlayer && currentPlayer._playRate !== undefined) {
                            currentPlayer._playRate = rate;
                        }

                        if (window.Events && currentPlayer) {
                            window.Events.trigger(currentPlayer, 'ratechange');
                        }
                    });
                } else {
                    console.log('SystemMedia: Cannot attach playbackRateChanged listener - api:', !!window.api, 'player:', !!window.api?.player);
                }

                if (window.api && window.api.input) {
                    window.api.input.volumeChanged.connect(function(volume) {
                        const currentPlayer = playbackManager._currentPlayer;
                        if (currentPlayer && typeof currentPlayer.setVolume === 'function') {
                            currentPlayer.setVolume(volume);
                        }
                    });

                    window.api.input.rateChanged.connect(function(rate) {
                        const currentPlayer = playbackManager._currentPlayer;
                        if (currentPlayer && typeof currentPlayer.setPlaybackRate === 'function') {
                            currentPlayer.setPlaybackRate(rate);
                        }
                    });

                    // WORKAROUND: MPRIS spec has no "Buffering" playback state
                    // During seek buffering, we set Rate to 0.0 to stop MPRIS clients from
                    // auto-incrementing position. Once buffering completes, we restore Rate to 1.0.

                    window.api.input.positionSeek.connect(function(positionMs) {
                        const currentPlayer = playbackManager._currentPlayer;
                        if (currentPlayer) {
                            const duration = playbackManager.duration();
                            if (duration) {
                                const percent = (positionMs * 10000) / duration * 100;
                                playbackManager.seekPercent(percent, currentPlayer);
                            }
                        }

                        api.player.notifyPosition(Math.floor(positionMs));
                        lastReportedPosition = positionMs;

                        api.player.notifyRateChange(0.0);
                    });
                }

                window.Events.on(playbackManager, 'playlistitemremove', updateQueueState);
                window.Events.on(playbackManager, 'playlistitemadd', updateQueueState);
                window.Events.on(playbackManager, 'playlistitemchange', () => {
                    advanceMusicVideosPageOnPlayback(playbackManager);
                    updateQueueState();
                });

                window.Events.on(playbackManager, 'playbackstop', function(e, playbackStopInfo) {
                    updateQueueState();

                    const isNavigating = !!(playbackStopInfo && playbackStopInfo.nextMediaType);
                    api.player.notifyPlaybackStop(isNavigating);
                });

                globalListenersAttached = true;
            }

            window.Events.on(playbackManager, 'playbackstart', (e, player, state) => {
                if (!player) return;

                state = state || playbackManager.getPlayerState(player);
                advanceMusicVideosPageOnPlayback(playbackManager, state);
                if (state && state.NowPlayingItem) {
                    api.player.notifyMetadata(state.NowPlayingItem);

                    const initialPos = playbackManager.currentTime();
                    if (initialPos !== undefined && initialPos !== null) {
                        api.player.notifyPosition(Math.floor(initialPos));
                        lastReportedPosition = initialPos;
                    }

                    if (player && typeof player.getVolume === 'function') {
                        const volume = player.getVolume();
                        api.player.notifyVolumeChange(volume / 100.0);
                    }
                }

                let lastDuration = 0;
                const checkDuration = function() {
                    const duration = playbackManager.duration();
                    if (duration && duration !== lastDuration) {
                        lastDuration = duration;
                        const durationMs = Math.floor(duration / 10000);
                        api.player.notifyDurationChange(durationMs);
                    }
                };

                if (player !== this.attachedPlayer) {
                    if (this.attachedPlayer) {
                        window.Events.off(this.attachedPlayer, 'shufflequeuemodechange');
                        window.Events.off(this.attachedPlayer, 'repeatmodechange');
                        window.Events.off(this.attachedPlayer, 'playing');
                        window.Events.off(this.attachedPlayer, 'pause');
                        window.Events.off(this.attachedPlayer, 'playbackstop');
                        window.Events.off(this.attachedPlayer, 'volumechange');
                        window.Events.off(this.attachedPlayer, 'ratechange');
                        window.Events.off(this.attachedPlayer, 'timeupdate');
                        window.Events.off(this.attachedPlayer, 'playlistitemadd');
                        window.Events.off(this.attachedPlayer, 'playlistitemremove');
                        window.Events.off(this.attachedPlayer, 'statechange');
                    }

                    this.attachedPlayer = player;

                    window.Events.on(player, 'shufflequeuemodechange', () => {
                    const mode = playbackManager.getQueueShuffleMode();
                    const enabled = (mode === 'Shuffle');
                    api.player.notifyShuffleChange(enabled);
                });

                window.Events.on(player, 'repeatmodechange', () => {
                    const mode = playbackManager.getRepeatMode();
                    api.player.notifyRepeatChange(mode);
                });

                window.Events.on(player, 'playing', () => {
                    window.NativeShell.setPlaybackActive(true);
                    api.player.notifyPlaybackState('Playing');

                    updateQueueState();

                    api.player.notifyRateChange(1.0);

                    if (this.durationCheckInterval) {
                        clearInterval(this.durationCheckInterval);
                    }
                    checkDuration();
                    this.durationCheckInterval = setInterval(checkDuration, 1000);

                    const initialPos = playbackManager.currentTime();
                    if (initialPos !== undefined && initialPos !== null) {
                        api.player.notifyPosition(Math.floor(initialPos));
                    }

                    if (this.positionUpdateInterval) {
                        clearInterval(this.positionUpdateInterval);
                    }
                    this.positionUpdateInterval = setInterval(() => {
                        const positionMs = playbackManager.currentTime();
                        if (positionMs !== undefined && positionMs !== null) {
                            const positionDiff = Math.abs(positionMs - lastReportedPosition);
                            if (lastReportedPosition > 0 && positionDiff > 2000) {
                                api.player.notifyRateChange(0.0);
                                api.player.notifySeek(Math.floor(positionMs));
                            } else {
                                api.player.notifyPosition(Math.floor(positionMs));
                            }
                            lastReportedPosition = positionMs;
                        }
                    }, 500);
                });

                window.Events.on(player, 'playlistitemadd', updateQueueState);
                window.Events.on(player, 'playlistitemremove', updateQueueState);
                window.Events.on(player, 'statechange', updateQueueState);

                window.Events.on(player, 'pause', () => {
                    window.NativeShell.setPlaybackActive(false);
                    api.player.notifyPlaybackState('Paused');
                    api.player.notifyRateChange(0.0);

                    if (this.durationCheckInterval) {
                        clearInterval(this.durationCheckInterval);
                        this.durationCheckInterval = null;
                    }

                    const currentPos = playbackManager.currentTime();
                    if (currentPos !== undefined && currentPos !== null) {
                        lastReportedPosition = currentPos;
                    }
                });

                window.Events.on(player, 'playbackstop', () => {
                    window.NativeShell.setPlaybackActive(false);
                    if (this.durationCheckInterval) {
                        clearInterval(this.durationCheckInterval);
                        this.durationCheckInterval = null;
                    }

                    if (this.positionUpdateInterval) {
                        clearInterval(this.positionUpdateInterval);
                        this.positionUpdateInterval = null;
                    }

                    lastDuration = 0;
                    lastReportedPosition = 0;
                });

                    window.Events.on(player, 'volumechange', () => {
                        if (player && typeof player.getVolume === 'function') {
                            const volume = player.getVolume();
                            api.player.notifyVolumeChange(volume / 100.0);
                        }
                    });

                    window.Events.on(player, 'ratechange', () => {
                        if (player && typeof player.getPlaybackRate === 'function') {
                            const rate = player.getPlaybackRate();
                            api.player.notifyRateChange(rate);
                        }
                    });

                    window.Events.on(player, 'timeupdate', () => {
                        const positionMs = playbackManager.currentTime();
                        if (positionMs !== undefined && positionMs !== null) {
                            const positionDiff = Math.abs(positionMs - lastReportedPosition);
                            if (lastReportedPosition > 0 && positionDiff > 2000) {
                                // Player-initiated seek - set rate to 0 during buffering
                                api.player.notifyRateChange(0.0);
                                api.player.notifySeek(Math.floor(positionMs));
                            } else if (positionDiff > 100) {
                                api.player.notifyPosition(Math.floor(positionMs));
                            }
                            lastReportedPosition = positionMs;
                        }
                    });
                }
            });

            api.system.hello("jmpInputPlugin");
        })();
    }

    destroy() {
        document.removeEventListener('click', this.videoPlayClickHandler, true);
        document.removeEventListener('click', this.videoBackHandler, true);
        window.removeEventListener('hashchange', this.musicVideoReturnHandler);
        document.removeEventListener('viewshow', this.musicVideoReturnHandler, true);

        if (this.durationCheckInterval) {
            clearInterval(this.durationCheckInterval);
            this.durationCheckInterval = null;
        }

        if (this.positionUpdateInterval) {
            clearInterval(this.positionUpdateInterval);
            this.positionUpdateInterval = null;
        }

        if (this.attachedPlayer) {
            window.Events.off(this.attachedPlayer, 'shufflequeuemodechange');
            window.Events.off(this.attachedPlayer, 'repeatmodechange');
            window.Events.off(this.attachedPlayer, 'playing');
            window.Events.off(this.attachedPlayer, 'pause');
            window.Events.off(this.attachedPlayer, 'playbackstop');
            window.Events.off(this.attachedPlayer, 'volumechange');
            window.Events.off(this.attachedPlayer, 'timeupdate');
            window.Events.off(this.attachedPlayer, 'playlistitemadd');
            window.Events.off(this.attachedPlayer, 'playlistitemremove');
            window.Events.off(this.attachedPlayer, 'statechange');
            this.attachedPlayer = null;
        }

        if (window.playbackManager) {
            window.Events.off(window.playbackManager, 'playlistitemremove');
            window.Events.off(window.playbackManager, 'playlistitemadd');
            window.Events.off(window.playbackManager, 'playlistitemchange');
            window.Events.off(window.playbackManager, 'playbackstop');
        }

        console.log('SystemMedia: inputPlugin destroyed and cleaned up');
    }
}

window._inputPlugin = inputPlugin;
// The client always renders the first band, so a remembered position can only be
// restored after that band exists. Hiding the grid until then keeps the reader
// from seeing the top of the library first and then being moved away from it.
const FEED_REVEAL_TIMEOUT_MS = 4000;
let feedReveal = { page: null, libraryId: null, hideUntil: 0 };

function syncFeedReveal() {
    const page = getActiveLibraryPage();
    if (!page) {
        for (const other of document.querySelectorAll('.libraryPage')) {
            other.classList.remove('jmp-feed-restoring');
        }
        document.body.classList.remove(FEED_RESTORING_BODY_CLASS);
        feedReveal = { page: null, libraryId: null, hideUntil: 0 };
        return false;
    }

    // The client reuses a library's page element when the reader comes back to
    // it, so entering the library is what restarts the grace period.
    const libraryId = getCurrentLibraryId();
    if (feedReveal.page !== page || feedReveal.libraryId !== libraryId) {
        feedReveal = { page, libraryId, hideUntil: Date.now() + FEED_REVEAL_TIMEOUT_MS };
    }
    for (const other of document.querySelectorAll('.libraryPage')) {
        if (other !== page) {
            other.classList.remove('jmp-feed-restoring');
        }
    }

    // Read straight from storage rather than from the restore state, so the grid
    // can be hidden in the same task that first shows it.
    const saved = readLibraryPosition(libraryId);
    const restored = libraryPosition.id === libraryId && libraryPosition.restored;
    const waiting = saved !== null && !restored && Date.now() < feedReveal.hideUntil;
    page.classList.toggle('jmp-feed-restoring', waiting);
    if (waiting) {
        document.body.classList.add(FEED_RESTORING_BODY_CLASS);
    } else if (document.body.classList.contains(FEED_RESTORING_BODY_CLASS)) {
        // Name the page from the band that is now on screen before the
        // navigator appears, or it would come back with the first band's label.
        updatePageNavLabel();
        document.body.classList.remove(FEED_RESTORING_BODY_CLASS);
    }
    return waiting;
}
})();
