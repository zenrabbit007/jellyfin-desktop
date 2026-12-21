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
const DEFAULT_LIBRARY_PAGE_SIZE = 100;
// The navigator moves in 100-item steps whatever the grid holds, so a library
// that is loaded whole is still walkable page by page.
const LIBRARY_NAV_STEP = 100;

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
    // The web client reads exactly this key, so the navigator has to read the
    // same one or its pages stop lining up with the client's.
    const userId = window.ApiClient?.getCurrentUserId?.();
    const key = userId ? `${userId}-libraryPageSize` : 'libraryPageSize';
    const pageSize = parseInt(window.localStorage.getItem(key), 10);
    if (Number.isInteger(pageSize) && pageSize > 0) {
        return pageSize;
    }

    if (visibleRange.endIndex < visibleRange.total) {
        return visibleRange.endIndex - visibleRange.startIndex;
    }

    return DEFAULT_LIBRARY_PAGE_SIZE;
}

function getPagePickerState(trigger, visibleIndex = null) {
    if (!document.querySelector('.libraryPage')) {
        return null;
    }

    const visibleRange = getVisiblePageRange();
    if (!visibleRange) {
        return null;
    }

    const smoothScrolling = isSmoothScrollingEnabled();
    const pageSize = smoothScrolling ? LIBRARY_NAV_STEP : getLibraryPageSize(visibleRange);
    const totalPages = Math.ceil(visibleRange.total / pageSize);
    if (totalPages < 2) {
        return null;
    }

    if (!smoothScrolling) {
        return {
            trigger,
            libraryId: getCurrentLibraryId(),
            pageSize,
            total: visibleRange.total,
            totalPages,
            currentPage: Math.floor(visibleRange.startIndex / pageSize) + 1,
            label: visibleRange.label
        };
    }

    // Where the reader is, not which page the client last asked for. A page
    // boundary rarely falls on a row boundary, so right after a jump the row
    // under the middle of the window can belong to the page before the one that
    // was asked for; the jump itself is what the label has to name.
    const jumped = navAnchor && Date.now() < navAnchor.until ? navAnchor.index : null;
    const anchorIndex = jumped ?? visibleIndex ?? getVisibleLibraryIndex() ?? visibleRange.startIndex;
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

    if (!isSmoothScrollingEnabled()) {
        const currentStart = getVisiblePageRange()?.startIndex;
        window.scrollTo(0, 0);
        if (currentStart === targetStartIndex) {
            return;
        }
        if (!(await setLibraryPage(state, targetStartIndex)) &&
            !(await stepLibraryPage(state, targetStartIndex))) {
            console.warn('Input Plugin: Could not change the library page.', {
                targetStartIndex,
                visibleRange: getVisiblePageRange()?.label || null
            });
        }
        return;
    }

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
    if (libraryFeed) {
        // The feed stands for the whole list; client paging would move the
        // reader to a band the feed does not represent.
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
    refreshLibraryEntryState();
    restoreLibraryNow();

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
    window.addEventListener('hashchange', flushLibraryViewSnapshot, true);
    document.addEventListener('viewhide', flushLibraryViewSnapshot, true);
    window.addEventListener('pagehide', flushLibraryViewSnapshot, true);
    window.addEventListener('scroll', handleWindowScroll, { passive: true });
    window.addEventListener('resize', scheduleViewportCheck);

    pagePickerTriggerObserver = new MutationObserver(schedulePagePickerTriggerUpdate);
    pagePickerTriggerObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
    });
    // The client renders a library page hidden and then shows it by changing the
    // class, which the observer above does not see.
    libraryPageObserver = new MutationObserver(() => {
        refreshLibraryEntryState();
        restoreLibraryNow();
        scheduleViewportCheck();
    });
    ensurePagePickerTrigger();
}

function returnToMusicVideosLibrary(event, playbackManager) {
    if (!pendingMusicVideoReturn?.libraryRoute || window.location.hash.split('?')[0] !== '#/video') {
        return;
    }
    // Opening a video and going straight back should behave like the official
    // client: let its own back navigation restore the library as it was.
    if (!pendingMusicVideoReturn.changedVideo) {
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

    if (!pendingReturn.changedVideo) {
        // Same video came back: leave the library view as the client restored it.
        pendingMusicVideoReturn = null;
        return;
    }

    window.dispatchEvent(new StorageEvent('local-storage', {
        key: `musicvideos - ${pendingReturn.libraryId}`
    }));
    advanceMusicVideosLibraryPageOnReturn(pendingReturn);
}

function findActiveLibraryCard(itemId) {
    const page = getActiveLibraryPage();
    const container = page ? findCardsContainer(page) : null;
    if (!container || !itemId) {
        return null;
    }
    return container.querySelector(
        `.card[data-id="${CSS.escape(itemId)}"], .listItem[data-id="${CSS.escape(itemId)}"]`
    );
}

function focusActiveLibraryCard(itemId, scroll = true) {
    const card = findActiveLibraryCard(itemId);
    if (!card) {
        return false;
    }
    if (!card.hasAttribute('tabindex')) {
        card.setAttribute('tabindex', '-1');
    }
    card.focus({ preventScroll: true });
    if (scroll) {
        card.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
    return true;
}

// The library view takes the focus for itself when it opens, and it can render
// the grid again after the route changed, so the card is focused once more
// after that.
function keepPlayingItemFocused(itemId, attempts = 3) {
    if (!itemId || attempts <= 0) {
        return;
    }
    window.setTimeout(() => {
        if (document.activeElement !== findActiveLibraryCard(itemId)) {
            focusActiveLibraryCard(itemId, false);
        }
        keepPlayingItemFocused(itemId, attempts - 1);
    }, 400);
}

// The grid holds only the bands around where the reader was reading, so the
// playing item is usually not on it. The feed can show the band that holds it.
async function revealPlayingItem(pendingReturn) {
    if (focusActiveLibraryCard(pendingReturn.itemId)) {
        return true;
    }
    if (!Number.isInteger(pendingReturn.itemIndex)) {
        return false;
    }
    if (!scrollToLibraryIndex(pendingReturn.itemIndex) &&
        !(await feedJumpTo(pendingReturn.itemIndex))) {
        return false;
    }
    return focusActiveLibraryCard(pendingReturn.itemId);
}

// Coming back to a library should keep showing the item that is playing, not
// the position the reader left, so that is where the library opens next time.
function pinLibraryPosition(index) {
    if (!Number.isInteger(index)) {
        return;
    }
    const libraryId = getCurrentLibraryId();
    const offset = libraryViewOffset(index);
    libraryPosition = { id: libraryId, restored: true, target: null, offset, jumping: false };
    lastLibraryViewSnapshot = { id: libraryId, index, offset };
    lastSavedPositionIndex = index;
    lastSavedPositionAt = Date.now();
    writeLibraryViewPosition(libraryId, index, offset);
    revealLibraryGrid();
}

function advanceMusicVideosLibraryPageOnReturn(pendingReturn) {
    if (pendingReturn !== pendingMusicVideoReturn || pendingReturn.pageCheckScheduled) {
        return;
    }
    if (!pendingReturn.changedVideo) {
        pendingMusicVideoReturn = null;
        return;
    }

    pendingReturn.pageCheckScheduled = true;
    window.setTimeout(async () => {
        pendingReturn.pageCheckScheduled = false;
        const currentRoute = window.location.hash;
        const routeParams = new URLSearchParams(currentRoute.split('?')[1] || '');
        if (!/(?:^|#\/)musicvideos(?:[?#]|$)/.test(currentRoute) ||
            routeParams.get('topParentId') !== pendingReturn.libraryId) {
            return;
        }

        const visibleRange = getVisiblePageRange();
        let revealed = false;
        try {
            revealed = await revealPlayingItem(pendingReturn);
        } catch (error) {
            console.error('Input Plugin: Could not reveal the playing Music Video:', error);
        }
        if (revealed) {
            pinLibraryPosition(pendingReturn.itemIndex);
            keepPlayingItemFocused(pendingReturn.itemId);
            pendingMusicVideoReturn = null;
            return;
        }

        if (pendingReturn.pageChecks >= 40) {
            console.error('Input Plugin: Could not advance to the Music Videos page containing the queued video.', {
                expectedStartIndex: pendingReturn.startIndex,
                visibleRange: visibleRange?.label || null
            });
            pendingMusicVideoReturn = null;
            revealLibraryGrid();
            scheduleViewportCheck();
            return;
        }

        // Only a library the client still pages itself needs its own buttons;
        // the feed reaches any item by loading its band.
        if (!libraryFeed && visibleRange && !pendingReturn.pageChangeRequested) {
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
            if (!pendingAdvance.feedDriven) {
                // Only a library the client pages itself needs moving here. With
                // the feed this would leave a short page the feed cannot grow
                // from, so the reader could not scroll back up.
                librarySettings.StartIndex = pendingAdvance.baseIndex;
                window.localStorage.setItem(settingsKey, JSON.stringify(librarySettings));
                window.dispatchEvent(new CustomEvent('local-storage', {
                    detail: { key: settingsKey }
                }));
            }
            pendingMusicVideoReturn = {
                libraryId: pendingAdvance.libraryId,
                libraryRoute: pendingAdvance.libraryRoute,
                itemId: pendingAdvance.itemId,
                itemIndex: pendingAdvance.itemIndex,
                startIndex: librarySettings.StartIndex,
                pageChecks: 0,
                pageCheckScheduled: false,
                pageChangeRequested: false,
                changedVideo: true
            };
        } catch (error) {
            console.error('Input Plugin: Could not restore the next Music Videos page:', error);
        }
    }

    const nextItemIndex = pendingAdvance.itemIndex + 1;
    const pageOffset = nextItemIndex - pendingAdvance.baseIndex;
    const queueMusicVideo = (nextId, baseIndex, pageItemIds) => {
        if (!nextId) {
            return;
        }

        const nextAdvance = {
            ...pendingAdvance,
            itemId: nextId,
            itemIndex: nextItemIndex,
            baseIndex,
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

    const inPage = pageOffset >= 0 && pageOffset < pendingAdvance.pageItemIds.length;
    const queuedId = inPage ? pendingAdvance.pageItemIds[pageOffset] : null;
    if (queuedId) {
        queueMusicVideo(
            queuedId,
            pendingAdvance.baseIndex,
            pendingAdvance.pageItemIds
        ).catch(error => {
            console.error('Input Plugin: Failed to queue the following Music Video:', error);
        });
        return;
    }

    const nextPageStartIndex = pendingAdvance.baseIndex + pendingAdvance.pageItemIds.length;
    // The item after the current one can also be inside a part of the list that
    // is not mounted; then the lookup starts at the item just before it.
    const lookupStartIndex = inPage
        ? pendingAdvance.baseIndex + pageOffset - 1
        : nextPageStartIndex - 1;
    const pageAnchorId = inPage
        ? pendingAdvance.pageItemIds[pageOffset - 1]
        : pendingAdvance.pageItemIds[pendingAdvance.pageItemIds.length - 1];
    if (!pageAnchorId) {
        pendingMusicVideoPageAdvance = null;
        return;
    }
    Promise.resolve()
        .then(() => playbackManager.getItemsForPlayback(
            pendingAdvance.serverId,
            getMusicVideosPlaybackQuery(
                pendingAdvance.libraryId,
                pendingAdvance.librarySettings,
                lookupStartIndex,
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
                    lookupStartIndex,
                    responseStartIndex: result?.StartIndex ?? null,
                    firstResultId: resultItems[0]?.Id || null
                });
            }
            const actualNextPageStartIndex = anchorIndex < 0
                ? nextPageStartIndex
                : (result?.StartIndex ?? lookupStartIndex) + anchorIndex + 1;
            return queueMusicVideo(pageItemIds[0], actualNextPageStartIndex, pageItemIds);
        })
        .catch(error => {
            console.error('Input Plugin: Failed to queue the following Music Video:', error);
        });
}

function playVideosFromLibrary(event, playbackManager) {
    if (event.target?.closest?.('.libraryPage .card')) {
        captureLibraryViewPosition();
    }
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

    const nextVideoCard = siblingCards[cardIndex + 1];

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
    // The feed can leave the grid holding a band that does not start at the
    // client's page, so the clicked card's own index is the reliable one.
    const clickedIndex = Number(card.dataset.jmpIndex);
    const firstCardIndex = Number(siblingCards[0]?.dataset.jmpIndex);
    const baseIndex = Number.isInteger(firstCardIndex) ? firstCardIndex : pageStartIndex;
    const musicVideoCurrentIndex = Number.isInteger(clickedIndex)
        ? clickedIndex
        : baseIndex + cardIndex;

    // Cards after the clicked one keep index order, but a spacer can sit between
    // the client's page and the appended bands, so a DOM position is not an item
    // index. Index the mounted cards by the index each one actually holds.
    const mountedIds = new Map();
    let lastMountedIndex = musicVideoCurrentIndex;
    if (Number.isInteger(clickedIndex)) {
        for (const sibling of siblingCards) {
            const index = Number(sibling.dataset.jmpIndex);
            if (!Number.isInteger(index)) {
                continue;
            }
            mountedIds.set(index, sibling.getAttribute('data-id'));
            lastMountedIndex = Math.max(lastMountedIndex, index);
        }
    }
    const progressionBaseIndex = Number.isInteger(clickedIndex) ? musicVideoCurrentIndex : baseIndex;
    const musicVideosPageSize = Number.isInteger(clickedIndex)
        ? Math.max(1, lastMountedIndex - musicVideoCurrentIndex + 1)
        : siblingCards.length;
    const musicVideoPageItemIds = Number.isInteger(clickedIndex)
        ? Array.from(
            { length: musicVideosPageSize },
            (_, offset) => mountedIds.get(musicVideoCurrentIndex + offset) || null
        )
        : Array.from(siblingCards, sibling => sibling.getAttribute('data-id'));

    const nextCardIndex = Number(nextVideoCard?.dataset.jmpIndex);
    if (nextVideoCard && Number.isInteger(nextCardIndex) &&
        nextCardIndex !== musicVideoCurrentIndex + 1) {
        // The next card in the DOM is across a spacer, not the next item.
        nextVideoId = undefined;
    }
    if (isMusicVideosPage && nextVideoId) {
        musicVideoNextIndex = musicVideoCurrentIndex + 1;
    }

    if (!nextVideoId && isMusicVideosPage && libraryId && Number.isInteger(clickedIndex) &&
        typeof playbackManager.getItemsForPlayback === 'function' &&
        musicVideoPageItemIds[1] === null &&
        musicVideoCurrentIndex + 1 < (visiblePageRange?.total ?? 0)) {
        // The following item is inside the part of the list the feed has not
        // mounted; ask for it by index rather than guessing from the DOM.
        const missingIndex = musicVideoCurrentIndex + 1;
        musicVideoNextIndex = missingIndex;
        nextVideoPromise = Promise.resolve()
            .then(() => playbackManager.getItemsForPlayback(
                card.getAttribute('data-serverid'),
                getMusicVideosPlaybackQuery(libraryId, librarySettings, missingIndex, 1)
            ))
            .then(result => {
                const nextId = (result?.Items || [])[0]?.Id;
                if (nextId) {
                    musicVideoNextPageIds = [nextId];
                }
                return nextId;
            });
    } else if (!nextVideoId) {
        const pagingText = itemsContainer.parentNode?.querySelector('.paging')?.textContent || '';
        const pageRange = pagingText.match(/([\d,.\u00a0\u202f]+)\s*[-–]\s*([\d,.\u00a0\u202f]+)/);
        const legacyPageEnd = pageRange ? Number(pageRange[2].replace(/[^\d]/g, '')) : 0;
        const pageEnd = isMusicVideosPage
            ? (Number.isInteger(clickedIndex)
                // One past the last mounted card, whatever the feed's window is.
                ? progressionBaseIndex + musicVideosPageSize
                : visiblePageRange?.endIndex ?? pageStartIndex + siblingCards.length)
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
                    pageEnd - 1,
                    musicVideosPageSize + 1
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
            itemIndex: musicVideoCurrentIndex,
            startIndex: pageStartIndex,
            pageChecks: 0,
            pageCheckScheduled: false,
            pageChangeRequested: false,
            changedVideo: false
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
                    feedDriven: Boolean(libraryFeed),
                    baseIndex: musicVideoNextPageIds ? musicVideoNextIndex : progressionBaseIndex,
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
// re-render plus a scroll jump — and so is asking for a whole large library at
// once: the first paint has to build a card for every item.
//
// So a library is opened as a small first band, and the bands after it are
// fetched and appended as copies of the client's own cards. Appending is cheap
// and never touches React's tree, so scrolling does not re-render anything.
// Whatever is far from the viewport is replaced by a spacer of the same height,
// which keeps the document as tall as the whole library while only a few hundred
// cards exist at a time.
const INFINITE_SCROLL_LOG = true;
// The band the client renders by itself, and the step its own paging uses if it
// ever has to page.
const LIBRARY_PAGE_LIMIT = 120;
const FEED_BAND_SIZE = 120;
// Fetch the next band when the reader is this close to the edge of what is
// mounted, so it is there before they reach it.
const FEED_LOAD_AHEAD = 90;
// Load one more band while the reader is idle, so a fast scroll meets cards
// instead of the spacer.
const FEED_PREFETCH_AHEAD = FEED_BAND_SIZE;
// A failed band request waits this long before it is tried again; the reader
// can sit in the same gap on every tick, and that must not become a request
// storm.
const FEED_RETRY_MS = 1500;
const FEED_MAX_CARDS = 600;
const FEED_TRIM_TO = 420;
const PAGE_SIZE_BACKUP_PREFIX = 'jmp-original-page-size:';
const START_INDEX_BACKUP_PREFIX = 'jmp-original-start-index:';
const BACKUP_SUFFIX = ':value';
const LEGACY_PAGE_SIZE_CLEANED_KEY = 'jmp-smooth-legacy-page-size-cleaned';

function isSmoothScrollingEnabled() {
    // Client Settings > Smooth Library Scrolling. Missing settings (older
    // configs) keep the feed on.
    return window.jmpInfo?.settings?.main?.smoothScrolling !== false;
}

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

function saveOriginalLocalValue(prefix, key, value) {
    const backupKey = prefix + key + BACKUP_SUFFIX;
    if (localStorage.getItem(backupKey) === null) {
        localStorage.setItem(backupKey, value ?? '');
    }
}

// The page size is a per-user value the client keeps in local storage, and each
// library remembers the page it was left on — with the feed starting at the
// first band, a remembered start index would open the list in the middle, so it
// is put back to the first page. This runs before the client boots.
function prepareLibraryView() {
    if (!isSmoothScrollingEnabled()) {
        return;
    }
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
            const current = localStorage.getItem(key);
            if (Number(current) === LIBRARY_PAGE_LIMIT) {
                continue;
            }
            saveOriginalLocalValue(PAGE_SIZE_BACKUP_PREFIX, key, current);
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
                    !('StartIndex' in settings) || Number(settings.StartIndex) === 0) {
                    continue;
                }
                saveOriginalLocalValue(START_INDEX_BACKUP_PREFIX, key, String(settings.StartIndex));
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

// Puts back the client's own page size and remembered page when smooth
// scrolling is turned off, so the app returns to the library view the web
// client had before the feed took it over.
function restoreLibraryView() {
    try {
        const changedKeys = [];
        const restoredKeys = new Set();
        const restoreBackups = (prefix, apply) => {
            const backups = [];
            for (let index = 0; index < localStorage.length; index++) {
                const key = localStorage.key(index);
                if (key?.startsWith(prefix) && key.endsWith(BACKUP_SUFFIX)) {
                    backups.push(key);
                }
            }
            for (const backupKey of backups) {
                const key = backupKey.slice(prefix.length, -BACKUP_SUFFIX.length);
                const original = localStorage.getItem(backupKey);
                if (apply(key, original)) {
                    restoredKeys.add(key);
                    changedKeys.push(key);
                }
                localStorage.removeItem(backupKey);
            }
        };

        restoreBackups(PAGE_SIZE_BACKUP_PREFIX, (key, original) => {
            if (original === null || original === '') {
                if (localStorage.getItem(key) === null) {
                    return false;
                }
                localStorage.removeItem(key);
                return true;
            }
            if (localStorage.getItem(key) === original) {
                return false;
            }
            localStorage.setItem(key, original);
            return true;
        });

        restoreBackups(START_INDEX_BACKUP_PREFIX, (key, original) => {
            const raw = localStorage.getItem(key);
            if (!raw?.startsWith('{')) {
                return false;
            }
            try {
                const settings = JSON.parse(raw);
                const startIndex = Number(original);
                if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
                    !Number.isFinite(startIndex) || startIndex < 0 ||
                    Number(settings.StartIndex) === startIndex) {
                    return false;
                }
                settings.StartIndex = startIndex;
                localStorage.setItem(key, JSON.stringify(settings));
                return true;
            } catch {
                return false;
            }
        });

        // Smooth scrolling builds before this setting saved no original page
        // size. Drop the 120-item override they left behind so the client's
        // own page size applies again.
        if (localStorage.getItem(LEGACY_PAGE_SIZE_CLEANED_KEY) === null) {
            const sizeKeys = [];
            for (let index = 0; index < localStorage.length; index++) {
                const key = localStorage.key(index);
                if (key === 'libraryPageSize' || key?.endsWith('-libraryPageSize')) {
                    sizeKeys.push(key);
                }
            }
            for (const key of sizeKeys) {
                if (restoredKeys.has(key) || Number(localStorage.getItem(key)) !== LIBRARY_PAGE_LIMIT) {
                    continue;
                }
                localStorage.removeItem(key);
                changedKeys.push(key);
            }
            localStorage.setItem(LEGACY_PAGE_SIZE_CLEANED_KEY, '1');
        }

        for (const key of changedKeys) {
            window.dispatchEvent(new StorageEvent('local-storage', { key }));
        }
    } catch {
        // Restoring the client's view is best effort.
    }
}

// The Items request the client makes describes the library's sort and filters.
// Later bands are asked for with those same parameters, so appended items stay
// in the same order and under the same filters, whatever the library is.
const libraryItemsParams = new Map();
let lastLibraryItemsParams = null;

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

    lastLibraryItemsParams = params;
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

if (isSmoothScrollingEnabled()) {
    prepareLibraryView();
} else {
    restoreLibraryView();
}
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

// The range of items the active grid holds. What is on the grid decides it: the
// client keeps the toolbar chip of the library that was open before, so reading
// the chip first would describe the wrong library.
function getActivePageRange(page) {
    const feed = libraryFeed;
    if (feed?.page === page && feed.topSpacer?.isConnected && feed.bottomSpacer?.isConnected) {
        // The feed stands for the whole library, whatever the client's chip says.
        return { startIndex: 0, endIndex: feed.total, total: feed.total, label: null };
    }

    const shown = getContainerCards(findCardsContainer(page)).length;
    const chipLabel = document.querySelector('.MuiToolbar-root.padded-left .MuiChip-label')
        ?.textContent?.trim();
    const parsed = parsePageRangeLabel(chipLabel || page.querySelector('.paging')?.textContent?.trim());

    if (shown && (!parsed || parsed.total <= shown)) {
        // Everything the library holds is on the grid.
        return {
            startIndex: parsed?.startIndex ?? 0,
            endIndex: shown,
            total: shown,
            label: parsed?.label ?? chipLabel
        };
    }
    return parsed;
}

// The list the reader scrolls: the client's own first band, then bands appended
// as the reader moves, with spacers standing in for what is not mounted. Null
// while a library is small enough for the client to hold all of it.
let libraryFeed = null;

const FEED_SPACER_CLASS = 'jmp-feed-spacer';
// The page a jump asked for, for as long as the label needs to catch up.
let navAnchor = null;
const FEED_SPACER_STYLE = 'width:100%;flex:0 0 100%;pointer-events:none;';

function feedRows(feed, count) {
    return Math.ceil(count / Math.max(1, feed.columns));
}

function feedHeight(feed, count) {
    return feedRows(feed, Math.max(0, count)) * feed.rowHeight;
}

function feedCloneCards(feed) {
    return getContainerCards(feed.grid).filter(card => card.dataset.jmpFeed === 'true');
}

function feedCardAt(feed, index) {
    return feed.grid.querySelector(`.card[data-jmp-index="${index}"]`);
}

// Row height and column count of the client's grid, measured from the cards it
// rendered. Cards are uniform, so one row is enough.
function feedMeasure(feed) {
    const cards = getContainerCards(feed.grid);
    if (!cards.length) {
        return;
    }
    const first = cards[0].getBoundingClientRect();
    if (!first.height) {
        return;
    }

    let columns = 0;
    for (const card of cards) {
        if (Math.abs(card.getBoundingClientRect().top - first.top) < 2) {
            columns++;
        } else {
            break;
        }
    }

    let pitch = Math.round(first.height);
    for (const card of cards) {
        const top = card.getBoundingClientRect().top;
        if (top - first.top > first.height / 2) {
            pitch = Math.round(top - first.top);
            break;
        }
    }

    feed.columns = Math.max(1, columns);
    feed.rowHeight = Math.max(1, pitch);
}

function feedSetSpacers(feed) {
    // Pure arithmetic: the row and column count only change with the window
    // width, and measuring here would lay out the grid on every insert and trim.
    feed.topSpacer.style.height =
        `${Math.max(0, Math.round(feedHeight(feed, feed.windowStart - feed.anchorEnd)))}px`;
    feed.bottomSpacer.style.height =
        `${Math.max(0, Math.round(feedHeight(feed, feed.total - feed.windowEnd)))}px`;
}

function createFeedSpacer() {
    const spacer = document.createElement('div');
    spacer.className = FEED_SPACER_CLASS;
    spacer.setAttribute('aria-hidden', 'true');
    spacer.style.cssText = FEED_SPACER_STYLE;
    spacer.style.height = '0px';
    return spacer;
}

function createLibraryFeed(page, grid, cards, range) {
    // Cards the feed has indexed keep that index; it is more reliable than the
    // toolbar chip, which can still belong to the library opened before.
    const firstIndex = Number(cards[0]?.dataset.jmpIndex);
    const base = Math.max(0, Number.isInteger(firstIndex) ? firstIndex : range.startIndex);
    cards.forEach((card, index) => {
        card.dataset.jmpIndex = String(base + index);
    });

    const feed = {
        page,
        grid,
        libraryId: getCurrentLibraryId(),
        base,
        firstId: cards[0].dataset.id,
        total: Math.max(range.total, base + cards.length),
        anchorEnd: base + cards.length,
        // The client's cards stay where they are — React owns them — so the
        // spacers and the copies go after them.
        windowStart: base + cards.length,
        windowEnd: base + cards.length,
        topSpacer: createFeedSpacer(),
        bottomSpacer: createFeedSpacer(),
        template: cards[0].cloneNode(true),
        columns: 1,
        rowHeight: 1,
        measuredWidth: grid.clientWidth,
        growing: false,
        showing: null,
        showPromise: null,
        pendingLoad: null,
        prefetchHandle: 0,
        retryAt: 0
    };

    grid.appendChild(feed.topSpacer);
    grid.appendChild(feed.bottomSpacer);
    feedMeasure(feed);
    feedSetSpacers(feed);
    logInfiniteScroll('feed', {
        total: feed.total,
        base,
        anchorEnd: feed.anchorEnd,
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
    // The client re-renders the grid when the sort or a filter changes. It keeps
    // the same page element, so the band the feed was built on has to be
    // checked, not just the element.
    const firstCard = feed.grid.querySelector('.card');
    return firstCard?.dataset.jmpIndex === String(feed.base) &&
        firstCard.dataset.id === feed.firstId;
}

function feedCancelPrefetch(feed) {
    if (!feed?.prefetchHandle) {
        return;
    }
    window.cancelIdleCallback?.(feed.prefetchHandle);
    window.clearTimeout(feed.prefetchHandle);
    feed.prefetchHandle = 0;
}

function feedDispose() {
    const feed = libraryFeed;
    if (feed) {
        feedCancelPrefetch(feed);
        libraryFeed = null;
    }
    // The client keeps previously opened library pages in the document, hidden.
    // They can still hold copies and spacers from a feed that is no longer the
    // active one, so clean every library grid, not only the last feed.
    const grids = new Set();
    if (feed?.grid?.isConnected) {
        grids.add(feed.grid);
    }
    for (const grid of document.querySelectorAll('.libraryPage .itemsContainer')) {
        grids.add(grid);
    }
    for (const grid of grids) {
        for (const stale of grid.querySelectorAll(`.${FEED_SPACER_CLASS}`)) {
            stale.remove();
        }
        for (const card of getContainerCards(grid)) {
            if (card.dataset.jmpFeed === 'true') {
                card.remove();
            }
        }
        for (const card of getContainerCards(grid)) {
            delete card.dataset.jmpIndex;
        }
    }
}

function feedEnsure(readerIndex = null) {
    if (!isSmoothScrollingEnabled()) {
        return null;
    }
    const page = getActiveLibraryPage();
    if (!page) {
        // A non-library route does not own the library DOM. Keep the feed for a
        // hidden library page so coming back does not rebuild it at the top.
        feedCancelPrefetch(libraryFeed);
        return null;
    }
    if (libraryFeed && feedIsCurrent(libraryFeed, page)) {
        return libraryFeed;
    }

    const grid = page ? findCardsContainer(page) : null;
    feedCancelPrefetch(libraryFeed);
    libraryFeed = null;
    if (!grid) {
        return null;
    }
    for (const stale of grid.querySelectorAll(`.${FEED_SPACER_CLASS}`)) {
        stale.remove();
    }
    for (const card of getContainerCards(grid)) {
        // A previous feed's copies, left behind by a grid the client rebuilt.
        // They go before the items are counted, or they look like the client's
        // own page and the feed decides the whole library is already on the grid.
        if (card.dataset.jmpFeed === 'true') {
            card.remove();
        }
    }

    const range = getActivePageRange(page);
    const cards = getContainerCards(grid);
    if (!range?.total || !cards.length || range.startIndex > 0 ||
        range.total <= range.startIndex + cards.length) {
        // Everything the library holds is on the grid already, or the client
        // is on a later page, which the feed cannot stand in for.
        return null;
    }

    libraryFeed = createLibraryFeed(page, grid, cards, range);
    if (readerIndex !== null && readerIndex >= libraryFeed.anchorEnd) {
        // The grid was rebuilt under the reader (a re-render, a sort change), so
        // put the band they are in back instead of leaving a spacer there.
        feedShowBand(libraryFeed, readerIndex).catch(() => { });
    }
    return libraryFeed;
}

function feedRequestParams(feed, startIndex, limit) {
    const libraryId = getCurrentLibraryId();
    // `lastLibraryItemsParams` may belong to another library; using it would ask
    // for another parent and put that library's items in this grid.
    const stored = libraryItemsParams.get(libraryId) ||
        (lastLibraryItemsParams?.ParentId === libraryId ? lastLibraryItemsParams : null);
    const params = {};
    for (const [key, value] of Object.entries(stored || {})) {
        // The client's own request decides sort, filters and fields; only the
        // window moves.
        params[key] = Array.isArray(value) ? value.join(',') : value;
    }
    delete params.StartIndex;
    delete params.Limit;
    delete params.EnableTotalRecordCount;

    params.ParentId = libraryId;
    if (!params.SortBy) {
        params.SortBy = 'SortName';
    }
    if (!params.SortOrder) {
        params.SortOrder = 'Ascending';
    }
    if (!params.Fields) {
        params.Fields = 'PrimaryImageAspectRatio,BasicSyncInfo,MediaSourceCount,Overview';
    }
    params.StartIndex = startIndex;
    params.Limit = limit;
    return params;
}

// Bands fetched this session, so returning to a library can mount the band
// around the remembered position before the browser paints.
const feedItemCache = new Map();
const FEED_ITEM_CACHE_LIMIT = 1600;

function feedCacheKey(feed) {
    const params = feedRequestParams(feed, 0, 0);
    const parts = [];
    for (const key of Object.keys(params).sort()) {
        if (key === 'StartIndex' || key === 'Limit' || key === 'EnableTotalRecordCount') {
            continue;
        }
        parts.push([key, params[key]]);
    }
    return `${feed.libraryId || getCurrentLibraryId() || ''}|${JSON.stringify(parts)}`;
}

function cacheFeedItems(cacheKey, startIndex, items) {
    if (!cacheKey || !Array.isArray(items) || !items.length) {
        return;
    }
    let cache = feedItemCache.get(cacheKey);
    if (!cache) {
        cache = new Map();
        feedItemCache.set(cacheKey, cache);
    }
    items.forEach((item, offset) => {
        const index = startIndex + offset;
        cache.delete(index);
        cache.set(index, item);
    });
    while (cache.size > FEED_ITEM_CACHE_LIMIT) {
        cache.delete(cache.keys().next().value);
    }
}

function cachedFeedItems(cacheKey, startIndex, limit) {
    if (!cacheKey || limit <= 0) {
        return null;
    }
    const cache = feedItemCache.get(cacheKey);
    if (!cache) {
        return null;
    }
    const items = [];
    for (let index = startIndex; index < startIndex + limit; index++) {
        const item = cache.get(index);
        if (!item) {
            return null;
        }
        items.push(item);
    }
    return items;
}

function feedFetchItems(feed, startIndex, limit) {
    const userId = window.ApiClient?.getCurrentUserId?.();
    if (!userId || limit <= 0) {
        return Promise.resolve(null);
    }

    const cacheKey = feedCacheKey(feed);
    // Null means the request failed, which is not the same as the library
    // ending here: callers must not shorten the list for a failed band.
    return window.ApiClient.getItems(userId, feedRequestParams(feed, startIndex, limit))
        .then(result => {
            const items = Array.isArray(result?.Items) ? result.Items : [];
            cacheFeedItems(cacheKey, startIndex, items);
            return items;
        })
        .catch(error => {
            logInfiniteScroll('band-failed', { startIndex, limit, error: String(error) });
            return null;
        });
}

// A copy of one of the client's cards, pointed at another item. The client's own
// cards stay untouched, so React never sees a tree it does not own.
function feedMakeCard(feed, item, index) {
    const card = feed.template.cloneNode(true);
    const serverId = card.dataset.serverid || '';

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

    const detailsUrl = `#/details?id=${item.Id}${serverId ? `&serverId=${serverId}` : ''}`;

    // The card markup belongs to the web client and changes between versions, so
    // a missing node must degrade to a clickable card, not a broken one.
    try {
        let link = card.querySelector('.cardOverlayContainer a') || card.querySelector('a');
        if (!link) {
            link = document.createElement('a');
            link.className = 'jmp-feed-link';
            link.style.cssText = 'position:absolute;inset:0;z-index:1;';
            (card.querySelector('.cardScalable') || card).appendChild(link);
        }
        link.setAttribute('href', detailsUrl);
        if (item.Name) {
            link.setAttribute('aria-label', item.Name);
        }

        // The title and the year are separate rows in the client's card, and
        // each one holds a link of its own.
        const title = card.querySelector('.cardText-first');
        const titleLink = title?.querySelector('a');
        if (title && item.Name) {
            if (titleLink) {
                titleLink.textContent = item.Name;
                titleLink.setAttribute('title', item.Name);
                titleLink.setAttribute('href', detailsUrl);
                titleLink.setAttribute('data-id', item.Id);
                if (serverId) {
                    titleLink.setAttribute('data-serverid', serverId);
                }
            } else {
                title.textContent = item.Name;
            }
        }
        const year = card.querySelector('.cardText-secondary');
        if (year) {
            year.textContent = item.ProductionYear ? String(item.ProductionYear) : '';
            year.style.display = item.ProductionYear ? '' : 'none';
        }

        feedSetPoster(card, item, feed);
    } catch (error) {
        logInfiniteScroll('card-failed', { index, error: String(error) });
    }
    return card;
}

// The poster is a layer inside the image container, painted over the placeholder
// glyph the client draws for a card that has no image yet. Setting a background
// on the container instead would put the poster behind that glyph.
function feedSetPoster(card, item, feed) {
    const container = card.querySelector('.cardImageContainer.coveredImage') ||
        card.querySelector('.cardImageContainer');
    if (!container) {
        return;
    }
    container.querySelector('.jmp-feed-poster')?.remove();
    // The copy carries the template item's artwork: drop it, or an item without
    // a poster shows the first item's, and the right one flashes over it.
    for (const inherited of container.querySelectorAll('img')) {
        inherited.remove();
    }
    container.removeAttribute('data-src');
    container.style.backgroundImage = '';
    container.classList.remove('lazy', 'lazy-hidden');

    const tag = item.ImageTags?.Primary || item.PrimaryImageTag;
    if (!tag) {
        // Nothing to show: leave the client's placeholder glyph in place.
        return;
    }

    const height = Math.max(64, Math.round(feed.rowHeight));
    const width = Math.max(64, Math.round(height * 0.66));
    let url;
    try {
        url = window.ApiClient.getUrl(`Items/${item.Id}/Images/Primary`, {
            tag,
            fillHeight: height,
            fillWidth: width,
            quality: 96
        });
    } catch {
        // A missing poster is not worth failing the whole band for.
        return;
    }

    const holder = document.createElement('div');
    holder.className = 'jmp-feed-poster';
    holder.style.cssText = 'position:absolute;inset:0;z-index:0;';
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:1;transition:0.1s;';
    holder.appendChild(img);
    container.appendChild(holder);
}

function feedInsertCards(feed, items, startIndex, where = 'end') {
    const fragment = document.createDocumentFragment();
    items.forEach((item, offset) => {
        fragment.appendChild(feedMakeCard(feed, item, startIndex + offset));
    });

    if (where === 'start') {
        feed.grid.insertBefore(fragment, feed.topSpacer.nextSibling);
    } else {
        feed.grid.insertBefore(fragment, feed.bottomSpacer);
    }
}

// Every window change runs through one queue, in order: a jump that arrives
// while a band is loading waits its turn, and each operation reads the window
// inside the queue, so it never acts on a window that has already moved.
function feedRun(feed, work) {
    const run = (feed.pendingLoad || Promise.resolve()).catch(() => { }).then(() => {
        if (libraryFeed !== feed || !feed.topSpacer.isConnected) {
            return false;
        }
        return work();
    });
    feed.pendingLoad = run.catch(() => { });
    return run;
}

function feedCanLoad(feed) {
    return Date.now() >= (feed.retryAt || 0);
}

function feedFailed(feed) {
    // The reader can sit in the same gap on every tick, so a failure pauses band
    // loads instead of turning into a request per tick. One timer tries again,
    // for the case where the reader has stopped scrolling in the gap.
    feed.retryAt = Date.now() + FEED_RETRY_MS;
    window.setTimeout(() => {
        if (libraryFeed === feed) {
            scheduleViewportCheck();
        }
    }, FEED_RETRY_MS + 50);
}

// Appends the next band, or the band before the window, to the mounted cards.
function feedGrow(feed, forward) {
    if (feed.growing) {
        return Promise.resolve(false);
    }
    feed.growing = true;
    return feedRun(feed, async () => {
        let start;
        let limit;
        if (forward) {
            if (feed.windowEnd >= feed.total) {
                return false;
            }
            start = feed.windowEnd;
            limit = Math.min(FEED_BAND_SIZE, feed.total - start);
        } else {
            if (feed.windowStart <= feed.anchorEnd) {
                return false;
            }
            start = Math.max(feed.anchorEnd, feed.windowStart - FEED_BAND_SIZE);
            limit = feed.windowStart - start;
        }

        const items = await feedFetchItems(feed, start, limit);
        if (libraryFeed !== feed) {
            return false;
        }
        if (items === null) {
            feedFailed(feed);
            return false;
        }
        if (forward && items.length < limit) {
            // The library holds less than the chip claimed; nothing may be
            // promised below what actually exists.
            feed.total = Math.min(feed.total, start + items.length);
        }
        if (!items.length) {
            feedSetSpacers(feed);
            return false;
        }

        feedInsertCards(feed, items, start, forward ? 'end' : 'start');
        if (forward) {
            feed.windowEnd = start + items.length;
        } else {
            feed.windowStart = start;
        }
        feed.retryAt = 0;
        feedSetSpacers(feed);
        logInfiniteScroll('band', {
            start,
            count: items.length,
            windowStart: feed.windowStart,
            windowEnd: feed.windowEnd
        });
        return true;
    }).finally(() => {
        feed.growing = false;
    });
}

// Puts the band holding the given index on the grid and drops the copies that
// were there, which is how the navigator reaches a page that is not loaded.
function feedShowBand(feed, index) {
    const aligned = feed.anchorEnd + Math.floor((index - feed.anchorEnd) / feed.columns) * feed.columns;
    const start = Math.max(feed.anchorEnd, Math.min(feed.total - 1, aligned));
    if (feed.showing === start) {
        // Already on its way: await that load instead of failing the jump and
        // letting the caller fall back to client paging.
        return feed.showPromise || Promise.resolve(false);
    }
    feed.showing = start;

    const run = feedRun(feed, async () => {
        const limit = Math.min(FEED_BAND_SIZE, feed.total - start);
        const cached = cachedFeedItems(feedCacheKey(feed), start, limit);
        const items = cached || await feedFetchItems(feed, start, limit);
        if (libraryFeed !== feed) {
            return false;
        }
        if (items === null) {
            feedFailed(feed);
            return false;
        }
        if (!items.length) {
            return false;
        }
        for (const card of feedCloneCards(feed)) {
            card.remove();
        }
        feed.windowStart = start;
        feed.windowEnd = start;
        feedInsertCards(feed, items, start);
        feed.windowEnd = start + items.length;
        feed.retryAt = 0;
        feedSetSpacers(feed);
        logInfiniteScroll('jump', { start, count: items.length });
        return true;
    }).finally(() => {
        if (feed.showing === start) {
            feed.showing = null;
            feed.showPromise = null;
        }
    });
    feed.showPromise = run;
    return run;
}

// Drops copies that are well above the viewport and puts a spacer of the same
// height in their place, so the document does not grow without bound.
function feedTrim(feed) {
    const mounted = feed.windowEnd - feed.windowStart;
    if (mounted <= FEED_MAX_CARDS) {
        return;
    }

    const drop = Math.floor((mounted - FEED_TRIM_TO) / feed.columns) * feed.columns;
    if (drop <= 0) {
        return;
    }

    const clones = feedCloneCards(feed).slice(0, drop);
    if (clones.length < drop) {
        return;
    }
    // Never pull out anything the reader can still see.
    if (clones[clones.length - 1].getBoundingClientRect().bottom > 0) {
        return;
    }

    for (const card of clones) {
        card.remove();
    }
    feed.windowStart += drop;
    feedSetSpacers(feed);
    logInfiniteScroll('trim', { dropped: drop, windowStart: feed.windowStart });
}

function feedScrollToCard(feed, index, viewOffset = 0) {
    const card = feedCardAt(feed, index);
    if (!card) {
        return false;
    }

    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    const top = card.getBoundingClientRect().top + window.scrollY - Math.max(0, headerBottom) - viewOffset;
    window.scrollTo(0, Math.max(0, top));
    navAnchor = { index, until: Date.now() + 800 };
    scheduleViewportCheck();
    return true;
}

async function feedJumpTo(index, scroll = true, viewOffset = 0) {
    const feed = feedEnsure(index);
    if (!feed) {
        return false;
    }
    if (feedCardAt(feed, index)) {
        return scroll ? feedScrollToCard(feed, index, viewOffset) : true;
    }
    if (!(await feedShowBand(feed, index))) {
        return false;
    }
    return scroll ? feedScrollToCard(feed, index, viewOffset) : true;
}

function feedUpdate(index = null) {
    const feed = feedEnsure(index);
    if (!feed) {
        return;
    }

    if (feed.grid.clientWidth !== feed.measuredWidth) {
        // The window changed width, so the rows and columns did too.
        feed.measuredWidth = feed.grid.clientWidth;
        feedMeasure(feed);
        feedSetSpacers(feed);
    }

    if (index === null) {
        index = getVisibleLibraryIndex();
    }
    if (index === null) {
        return;
    }

    // Two bands are mounted: the client's own, from `base` to `anchorEnd`, and
    // the copies, from `windowStart` to `windowEnd`. Everything between them is
    // a spacer, so a position in there is not "near the window", it is unmounted.
    const inClientBand = index >= feed.base && index < feed.anchorEnd;
    const inCopies = index >= feed.windowStart && index < feed.windowEnd;
    if (!inClientBand && !inCopies) {
        // The reader is in a part of the list that is not mounted, which happens
        // when they scroll faster than the bands load, into a trimmed region, or
        // after a jump. Show the band that holds them: growing toward it would
        // pull in every band in between, one per tick.
        if (feedCanLoad(feed)) {
            feedShowBand(feed, index).catch(() => { });
        }
        return;
    }

    if (inClientBand) {
        if (feed.windowStart <= feed.anchorEnd &&
            feed.total - feed.windowEnd > 0 && index >= feed.windowEnd - FEED_LOAD_AHEAD) {
            feedGrow(feed, true).catch(() => { });
        }
    } else if (feed.total - feed.windowEnd > 0 && index >= feed.windowEnd - FEED_LOAD_AHEAD) {
        feedGrow(feed, true).catch(() => { });
    } else if (feed.windowStart > feed.anchorEnd && index <= feed.windowStart + FEED_LOAD_AHEAD) {
        feedGrow(feed, false).catch(() => { });
    }

    feedTrim(feed);
    feedSchedulePrefetch(feed, index);
}

// Loads the next band while the reader is idle, so a fast scroll meets cards
// rather than the spacer. It stops after one band of headroom.
function feedSchedulePrefetch(feed, index) {
    if (feed.prefetchHandle || feed.growing || !feedCanLoad(feed)) {
        return;
    }
    if (feed.total - feed.windowEnd <= 0 || index < feed.anchorEnd) {
        return;
    }
    if (index < feed.windowEnd - FEED_PREFETCH_AHEAD) {
        return;
    }

    const run = () => {
        feed.prefetchHandle = 0;
        if (libraryFeed !== feed) {
            return;
        }
        feedGrow(feed, true).catch(() => { });
    };
    feed.prefetchHandle = window.requestIdleCallback
        ? window.requestIdleCallback(run, { timeout: 1000 })
        : window.setTimeout(run, 250);
}

// Which item the reader is looking at. One hit test just under the header, with
// the grid's geometry as a fallback, because this runs while they scroll.
function getVisibleLibraryIndex() {
    const page = getActiveLibraryPage();
    const container = page ? findCardsContainer(page) : null;
    const cards = getContainerCards(container);
    const first = cards[0];
    if (!container || !first) {
        return null;
    }

    const asIndex = value => {
        const parsed = Number(value);
        return Number.isInteger(parsed) ? parsed : null;
    };
    const feed = libraryFeed?.grid === container && libraryFeed.topSpacer?.isConnected
        ? libraryFeed
        : null;
    const baseIndex = asIndex(first.dataset.jmpIndex) ??
        asIndex(getActivePageRange(page)?.startIndex) ?? 0;

    try {
        const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
        const stack = document.elementsFromPoint(
            Math.round(window.innerWidth / 2),
            Math.round(headerBottom + 40)
        ) || [];
        for (const element of stack) {
            const card = element.closest?.('.card');
            if (!card) {
                continue;
            }
            const index = asIndex(card.dataset.jmpIndex);
            if (index !== null) {
                return index;
            }
            const hit = cards.indexOf(card);
            if (hit >= 0) {
                return baseIndex + hit;
            }
        }

        const rect = first.getBoundingClientRect();
        if (!rect.height) {
            return null;
        }
        const columns = feed?.columns || Math.max(1, Math.round(container.clientWidth / rect.width));
        const pitch = feed?.rowHeight || rect.height;
        const row = Math.floor(Math.max(0, headerBottom - rect.top) / pitch);
        const index = baseIndex + row * columns;
        const last = feed ? feed.total - 1 : baseIndex + cards.length - 1;
        return Math.min(last, index);
    } catch {
        return null;
    }
}

// Moves to a position the grid already holds: a plain scroll, so it costs
// nothing and leaves the list alone.
function scrollToLibraryIndex(index, scroll = true, viewOffset = 0) {
    const page = getActiveLibraryPage();
    const container = page ? findCardsContainer(page) : null;
    const cards = getContainerCards(container);
    if (!page || !cards.length) {
        return false;
    }

    if (libraryFeed?.grid === container && libraryFeed.topSpacer?.isConnected) {
        return scroll ? feedScrollToCard(libraryFeed, index, viewOffset) : Boolean(feedCardAt(libraryFeed, index));
    }

    const range = getActivePageRange(page);
    if (!range) {
        return false;
    }
    const offset = index - range.startIndex;
    if (offset < 0 || offset >= cards.length) {
        return false;
    }
    if (!scroll) {
        return true;
    }

    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    const top = cards[offset].getBoundingClientRect().top + window.scrollY - Math.max(0, headerBottom) - viewOffset;
    window.scrollTo(0, Math.max(0, top));
    scheduleViewportCheck();
    return true;
}

// The label names the page the reader is looking at, so it has to follow the
// scroll and not only the client's own page changes.
function updatePageNavLabel(visibleIndex = null) {
    if (!pageNav) {
        return;
    }
    const state = getPagePickerState(null, visibleIndex);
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
let lastLabelUpdateAt = 0;

function handleWindowScroll() {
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
    if (!isSmoothScrollingEnabled()) {
        return;
    }
    refreshLibraryEntryState();
    restoreLibraryNow();
    // The hit test and the card scan are the expensive part, so the index is
    // taken once and shared by everything that needs it in this tick.
    const index = getVisibleLibraryIndex();
    feedUpdate(index);
    followLibraryPosition(index);
    if (Date.now() - lastLabelUpdateAt >= 150) {
        lastLabelUpdateAt = Date.now();
        updatePageNavLabel(index);
    }
}

// Where the reader was in each library, so coming back to one puts them back
// where they left it.
const LIBRARY_POSITION_PREFIX = 'jmp-library-position:';
const LIBRARY_SCROLL_OFFSET_PREFIX = 'jmp-library-scroll-offset:';
const RESTORE_REVEAL_TIMEOUT_MS = 4000;
let libraryPosition = { id: null, restored: true, target: null, offset: 0, jumping: false };
let lastSavedPositionAt = 0;
let lastSavedPositionIndex = -1;
let lastLibraryViewSnapshot = null;
let activeLibraryPageRef = null;
let restoreHiddenGrid = null;
let restoreHideTimer = 0;
let libraryRestoreInProgress = false;

function readLibraryPosition(libraryId) {
    if (!libraryId) {
        return null;
    }
    const raw = window.localStorage.getItem(LIBRARY_POSITION_PREFIX + libraryId);
    if (raw === null) {
        return null;
    }
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

function readLibraryScrollOffset(libraryId) {
    if (!libraryId) {
        return 0;
    }
    const value = Number(window.localStorage.getItem(LIBRARY_SCROLL_OFFSET_PREFIX + libraryId));
    return Number.isFinite(value) ? value : 0;
}

function writeLibraryViewPosition(libraryId, index, offset) {
    if (!libraryId || !Number.isInteger(index)) {
        return;
    }
    try {
        window.localStorage.setItem(LIBRARY_POSITION_PREFIX + libraryId, String(index));
        window.localStorage.setItem(LIBRARY_SCROLL_OFFSET_PREFIX + libraryId, String(offset || 0));
    } catch {
        // Remembering the position is a convenience; never let it matter.
    }
}

function findLibraryCardByIndex(index) {
    const page = getActiveLibraryPage();
    const container = page ? findCardsContainer(page) : null;
    if (!container) {
        return null;
    }
    const indexed = container.querySelector(`.card[data-jmp-index="${index}"]`);
    if (indexed) {
        return indexed;
    }
    const range = getActivePageRange(page);
    if (!range) {
        return null;
    }
    return getContainerCards(container)[index - range.startIndex] || null;
}

function libraryViewOffset(index) {
    const card = findLibraryCardByIndex(index);
    if (!card) {
        return 0;
    }
    const headerBottom = findLibraryToolbar()?.getBoundingClientRect().bottom ?? 0;
    return Math.round(card.getBoundingClientRect().top - Math.max(0, headerBottom));
}

function captureLibraryViewPosition() {
    if (!isSmoothScrollingEnabled() || !getActiveLibraryPage()) {
        return;
    }
    const libraryId = getCurrentLibraryId();
    if (!libraryId) {
        return;
    }
    const index = getVisibleLibraryIndex();
    if (index === null) {
        return;
    }
    const offset = libraryViewOffset(index);
    lastLibraryViewSnapshot = { id: libraryId, index, offset };
    lastSavedPositionIndex = index;
    lastSavedPositionAt = Date.now();
    writeLibraryViewPosition(libraryId, index, offset);
}

function flushLibraryViewSnapshot() {
    const snapshot = lastLibraryViewSnapshot;
    if (snapshot) {
        writeLibraryViewPosition(snapshot.id, snapshot.index, snapshot.offset);
    }
}

function hideLibraryGridForRestore(page) {
    const grid = page ? findCardsContainer(page) : null;
    if (!grid) {
        return;
    }
    if (restoreHiddenGrid?.grid === grid) {
        return;
    }
    revealLibraryGrid();
    restoreHiddenGrid = { grid, visibility: grid.style.visibility };
    grid.style.visibility = 'hidden';
    restoreHideTimer = window.setTimeout(() => {
        revealLibraryGrid();
        scheduleViewportCheck();
    }, RESTORE_REVEAL_TIMEOUT_MS);
}

function revealLibraryGrid() {
    window.clearTimeout(restoreHideTimer);
    restoreHideTimer = 0;
    if (!restoreHiddenGrid) {
        return;
    }
    restoreHiddenGrid.grid.style.visibility = restoreHiddenGrid.visibility;
    restoreHiddenGrid = null;
}

// Called when the active library page appears, disappears, or is replaced.
// Entering a library page starts a fresh restore; leaving flushes the last view.
function refreshLibraryEntryState() {
    if (!isSmoothScrollingEnabled()) {
        activeLibraryPageRef = null;
        revealLibraryGrid();
        return false;
    }
    const page = getActiveLibraryPage();
    const libraryId = page ? getCurrentLibraryId() : null;
    if (!page || !libraryId) {
        if (activeLibraryPageRef) {
            flushLibraryViewSnapshot();
        }
        activeLibraryPageRef = null;
        revealLibraryGrid();
        return false;
    }
    if (activeLibraryPageRef === page && libraryPosition.id === libraryId) {
        return false;
    }
    activeLibraryPageRef = page;
    const pending = pendingMusicVideoReturn?.libraryId === libraryId ? pendingMusicVideoReturn : null;
    if (pending?.changedVideo) {
        libraryPosition = {
            id: libraryId,
            restored: false,
            target: null,
            offset: 0,
            since: Date.now(),
            jumping: false
        };
        lastSavedPositionIndex = -1;
        hideLibraryGridForRestore(page);
        return true;
    }
    if (pending) {
        pendingMusicVideoReturn = null;
    }
    const saved = readLibraryPosition(libraryId);
    libraryPosition = {
        id: libraryId,
        restored: saved === null,
        target: saved,
        offset: readLibraryScrollOffset(libraryId),
        since: Date.now(),
        jumping: false
    };
    lastSavedPositionIndex = -1;
    if (saved !== null) {
        hideLibraryGridForRestore(page);
    }
    return saved !== null;
}

function restoreLibraryNow() {
    if (!isSmoothScrollingEnabled() || libraryRestoreInProgress) {
        return;
    }
    const page = getActiveLibraryPage();
    const libraryId = page ? getCurrentLibraryId() : null;
    if (!page || !libraryId) {
        return;
    }
    if (pendingMusicVideoReturn?.libraryId === libraryId && pendingMusicVideoReturn.changedVideo) {
        return;
    }
    if (!(libraryPosition.id === libraryId && !libraryPosition.restored &&
        libraryPosition.target !== null)) {
        revealLibraryGrid();
        return;
    }
    if (libraryPosition.jumping) {
        return;
    }
    const grid = findCardsContainer(page);
    if (!getContainerCards(grid).length) {
        return;
    }
    hideLibraryGridForRestore(page);
    libraryRestoreInProgress = true;
    try {
        const index = getVisibleLibraryIndex();
        feedUpdate(index);
        followLibraryPosition(index);
    } finally {
        libraryRestoreInProgress = false;
    }
    if (libraryPosition.id === libraryId && libraryPosition.restored) {
        revealLibraryGrid();
    }
}

function followLibraryPosition(index = null) {
    if (!isSmoothScrollingEnabled() || !getActiveLibraryPage()) {
        return;
    }
    const libraryId = getCurrentLibraryId();
    if (!libraryId) {
        return;
    }
    if (pendingMusicVideoReturn?.libraryId === libraryId &&
        pendingMusicVideoReturn.changedVideo) {
        return;
    }
    let justRestored = false;
    if (libraryId !== libraryPosition.id) {
        // A different library: put the reader back where they were in it.
        libraryPosition = {
            id: libraryId,
            restored: false,
            target: readLibraryPosition(libraryId),
            offset: readLibraryScrollOffset(libraryId),
            since: Date.now(),
            jumping: false
        };
        lastSavedPositionIndex = -1;
    }

    if (!libraryPosition.restored) {
        if (libraryPosition.target === null) {
            libraryPosition.restored = true;
            revealLibraryGrid();
        } else {
            const page = getActiveLibraryPage();
            const range = page ? getActivePageRange(page) : null;
            const shown = getContainerCards(page ? findCardsContainer(page) : null).length;
            if (!range || !shown) {
                return;
            }
            const feed = libraryFeed?.page === page && libraryFeed.topSpacer?.isConnected
                ? libraryFeed
                : null;
            const knownTotal = feed ? feed.total : range.total;
            if (!feed && libraryPosition.target >= knownTotal && knownTotal <= shown &&
                Date.now() - (libraryPosition.since || 0) < 2500) {
                // The client has only rendered its first page so far; its
                // total is not known yet, so clamping here would jump to the
                // wrong item.
                return;
            }
            const target = Math.min(libraryPosition.target, Math.max(0, knownTotal - 1));
            const viewOffset = libraryPosition.offset || 0;
            if (scrollToLibraryIndex(target, true, viewOffset)) {
                libraryPosition.restored = true;
                justRestored = true;
                revealLibraryGrid();
            } else if (!libraryPosition.jumping) {
                // The position is in a band that is not on the grid.
                libraryPosition.jumping = true;
                feedJumpTo(target, true, viewOffset)
                    .catch(() => false)
                    .then(reached => {
                        if (reached) {
                            libraryPosition.restored = true;
                            revealLibraryGrid();
                        }
                    })
                    .finally(() => {
                        libraryPosition.jumping = false;
                    });
            }
        }
    }

    // `index` was measured before the restore scroll, so it must not be saved.
    if (justRestored || !libraryPosition.restored) {
        return;
    }
    if (index === null) {
        index = getVisibleLibraryIndex();
    }
    if (index === null) {
        return;
    }
    const offset = libraryViewOffset(index);
    lastLibraryViewSnapshot = { id: libraryPosition.id, index, offset };
    if (Date.now() - lastSavedPositionAt < 500 || index === lastSavedPositionIndex) {
        return;
    }
    lastSavedPositionAt = Date.now();
    lastSavedPositionIndex = index;
    writeLibraryViewPosition(libraryPosition.id, index, offset);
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

        // Turning smooth scrolling off should return the grid to the client's
        // own paging right away, not only on the next start.
        window.jmpInfo?.settingsUpdate?.push((section) => {
            if (section !== 'main') {
                return;
            }
            if (!isSmoothScrollingEnabled()) {
                feedDispose();
                restoreLibraryView();
                ensurePagePickerTrigger();
            } else {
                scheduleViewportCheck();
            }
        });

        this.videoBackHandler = event => returnToMusicVideosLibrary(event, playbackManager);
        this.musicVideoReturnHandler = () => {
            if (pendingMusicVideoReturn?.changedVideo) {
                const route = window.location.hash;
                const routeParams = new URLSearchParams(route.split('?')[1] || '');
                if (/(?:^|#\/)musicvideos(?:[?#]|$)/.test(route) &&
                    routeParams.get('topParentId') === pendingMusicVideoReturn.libraryId) {
                    pendingMusicVideoReturn.returning = true;
                }
            }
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
})();
