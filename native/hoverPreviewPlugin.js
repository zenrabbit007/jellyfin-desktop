(function() {
// Shows a silent, looping highlight reel on a video card once the pointer has
// rested on it. The reel is cut by the native client from the item's own stream
// -- ten 1.5s ranges spread over the whole video -- so nothing has to be
// generated on the server ahead of time. The finished WebM is kept as a blob
// URL, which makes going back to a card of this session instant.
const DWELL_MS = 700;
// Crossing the small gap between two cards must not tear the preview down and
// rebuild it: the leave is only real once the pointer has stopped moving out.
const LEAVE_GRACE_MS = 120;
// The worker answers every request it receives; a lost answer must not leave a
// card stuck on the loading bar.
const REQUEST_TIMEOUT_MS = 90000;
// Reels are a few hundred KB; a handful of them is enough to make the grid feel
// instant without holding the session's worth of video in memory.
const CACHE_LIMIT = 8;
const CARD_SELECTOR = '.card[data-id]';
// Cards for series, seasons and folders have no video file of their own.
const VIDEO_TYPES = new Set(['Movie', 'Episode', 'Video', 'MusicVideo', 'Trailer']);

const STYLE_ID = 'jmp-hover-preview-style';
const OVERLAY_CLASS = 'jmp-hover-preview';
const VISIBLE_CLASS = 'jmp-visible';
const LOADING_CLASS = 'jmp-hover-preview-loading';
const STYLE = `
    .${OVERLAY_CLASS} {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #000;
        opacity: 0;
        transition: opacity 180ms ease-out;
        pointer-events: none;
        z-index: 2;
    }

    .${OVERLAY_CLASS}.${VISIBLE_CLASS} {
        opacity: 1;
    }

    .${OVERLAY_CLASS} video {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .${OVERLAY_CLASS}.${LOADING_CLASS}::after {
        content: '';
        position: absolute;
        left: 0;
        bottom: 0;
        width: 40%;
        height: 3px;
        background: rgba(255, 255, 255, 0.85);
        animation: jmp-hover-preview-progress 1.1s ease-in-out infinite;
    }

    @keyframes jmp-hover-preview-progress {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(250%); }
    }
`;

function isEnabled() {
    // Client Settings > Video > Card Hover Previews. Missing settings (older
    // configs) keep the feature on.
    return window.jmpInfo?.settings?.video?.hover_preview !== false;
}

function debugEnabled() {
    return window.jmpInfo?.settings?.video?.['debug.hover_preview'] === true;
}

function injectStyle() {
    if (document.getElementById(STYLE_ID)) {
        return;
    }

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE;
    (document.head ?? document.documentElement).appendChild(style);
}

function base64ToBytes(data) {
    const binary = window.atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

class hoverPreviewPlugin {
    constructor({ playbackManager }) {
        this.name = 'Hover Preview';
        this.type = 'hoverpreview';
        this.id = 'hoverPreviewPlugin';

        this.playbackManager = playbackManager;
        this.api = null;
        // itemKey -> object URL of the reel that was built for it.
        this.cache = new Map();
        this.failed = new Set();

        this.hoverCard = null;
        this.previewCard = null;
        this.pointerX = 0;
        this.pointerY = 0;
        this.overlay = null;
        this.overlayCard = null;
        this.video = null;
        this.shownKey = null;
        this.pendingKey = null;

        this.dwellTimer = undefined;
        this.leaveTimer = undefined;
        this.requestTimer = undefined;
        this.playbackTimer = undefined;

        this.onPointerOver = this.onPointerOver.bind(this);
        this.onPointerOut = this.onPointerOut.bind(this);
        this.onInterrupt = this.onInterrupt.bind(this);

        void this.init();
    }

    debug(message) {
        if (debugEnabled()) {
            console.info(message);
        }
    }

    async init() {
        try {
            this.api = await window.apiPromise;
        } catch (error) {
            console.error('Hover Preview: could not access native API', error);
            return;
        }

        if (!this.api?.previewReel) {
            return;
        }

        this.api.previewReel.reelReady.connect((cacheKey, data, clipCount) => {
            this.onReelReady(cacheKey, data, clipCount);
        });
        this.api.previewReel.reelFailed.connect((cacheKey, reason) => {
            this.onReelFailed(cacheKey, reason);
        });

        injectStyle();

        document.addEventListener('pointerover', this.onPointerOver, true);
        document.addEventListener('pointerout', this.onPointerOut, true);
        document.addEventListener('pointerdown', this.onInterrupt, true);
        document.addEventListener('wheel', this.onInterrupt, { capture: true, passive: true });
        document.addEventListener('scroll', this.onInterrupt, { capture: true, passive: true });
        document.addEventListener('viewshow', this.onInterrupt, true);
        document.addEventListener('viewhide', this.onInterrupt, true);
        window.addEventListener('blur', this.onInterrupt);
        document.addEventListener('visibilitychange', this.onInterrupt);

        // Turning the setting off should stop the preview right away, not only
        // on the next pointer move.
        window.jmpInfo?.settingsUpdate?.push((section) => {
            if (section === 'video' && !isEnabled()) {
                this.stopAll();
            }
        });
    }

    onPointerOver(event) {
        this.trackPointer(event);

        const card = this.findCard(event.target);
        if (!card) {
            // The pointer is over the page itself; pointerout has this case.
            return;
        }

        this.setHoverCard(card);
    }

    onPointerOut(event) {
        this.trackPointer(event);

        if (!this.hoverCard) {
            return;
        }

        // Moving between children of the same card is not leaving it.
        const next = event.relatedTarget instanceof Element
            ? event.relatedTarget.closest(CARD_SELECTOR)
            : null;
        if (next === this.hoverCard) {
            return;
        }

        // The web client re-renders and animates a card while it is hovered,
        // which reports a pointerout with no relatedTarget even though the
        // pointer never moved. Dropping the card here would restart the dwell
        // over and over, so the real position is checked before leaving.
        this.cancelLeave();
        this.leaveTimer = window.setTimeout(() => {
            this.leaveTimer = undefined;
            this.recheckHover();
        }, LEAVE_GRACE_MS);
    }

    // Where is the pointer really? elementFromPoint tells the truth even after
    // the element that used to be under it was replaced.
    recheckHover() {
        const card = this.findCard(document.elementFromPoint(this.pointerX, this.pointerY));
        if (card === this.hoverCard) {
            return;
        }

        this.setHoverCard(card);
    }

    trackPointer(event) {
        if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
            this.pointerX = event.clientX;
            this.pointerY = event.clientY;
        }
    }

    onInterrupt() {
        this.hoverCard = null;
        this.cancelDwell();
        this.cancelLeave();
        this.hidePreview();
    }

    findCard(target) {
        if (!(target instanceof Element)) {
            return null;
        }
        return target.closest(CARD_SELECTOR);
    }

    setHoverCard(card) {
        if (card === this.hoverCard) {
            return;
        }

        this.hoverCard = card;
        this.cancelDwell();
        this.cancelLeave();

        if (!card) {
            // The pointer may be on its way to another card, or on a non-card
            // element next to this one.
            this.leaveTimer = window.setTimeout(() => {
                this.leaveTimer = undefined;
                this.hidePreview();
            }, LEAVE_GRACE_MS);
            return;
        }

        if (this.previewCard && this.previewCard !== card) {
            this.hidePreview();
        }

        this.dwellTimer = window.setTimeout(() => {
            this.dwellTimer = undefined;
            void this.startPreview(card);
        }, DWELL_MS);
    }

    cardItem(card) {
        const id = card.getAttribute('data-id');
        if (!id) {
            return null;
        }

        const mediaType = card.getAttribute('data-mediatype');
        const type = card.getAttribute('data-type');
        if (mediaType !== 'Video' && !(mediaType === null && VIDEO_TYPES.has(type))) {
            return null;
        }

        const serverId = card.getAttribute('data-serverid');
        return {
            id,
            key: serverId ? serverId + ':' + id : id
        };
    }

    streamUrl(itemId) {
        const api = window.ApiClient;
        if (!api?.getUrl) {
            return null;
        }

        // The token has to travel with the URL: the reel is fetched by mpv, not
        // by the web client, so the session headers of the page do not apply.
        const params = { static: true };
        const token = typeof api.accessToken === 'function' ? api.accessToken() : api.accessToken;
        if (token) {
            params.api_key = token;
        }

        return api.getUrl('Videos/' + itemId + '/stream', params);
    }

    isPlaying() {
        try {
            return this.playbackManager?.isPlaying?.() === true;
        } catch (error) {
            return false;
        }
    }

    async startPreview(card) {
        if (card !== this.hoverCard || !isEnabled() || this.isPlaying()) {
            return;
        }

        const item = this.cardItem(card);
        if (!item) {
            return;
        }

        const cached = this.cache.get(item.key);
        if (cached) {
            this.showPreview(card, cached);
            return;
        }

        if (this.failed.has(item.key)) {
            return;
        }

        const url = this.streamUrl(item.id);
        if (!url) {
            return;
        }

        this.debug('Hover Preview: requesting a reel for ' + item.key);
        this.clearRequestTimer();
        this.pendingKey = item.key;
        this.showLoading(card);
        this.watchPlayback();

        this.requestTimer = window.setTimeout(() => {
            this.requestTimer = undefined;
            this.pendingKey = null;
            this.hidePreview();
        }, REQUEST_TIMEOUT_MS);

        this.api.previewReel.requestReel(item.key, url);
    }

    onReelReady(cacheKey, data, clipCount) {
        if (cacheKey !== this.pendingKey) {
            return;
        }

        this.pendingKey = null;
        this.clearRequestTimer();

        let url;
        try {
            const blob = new Blob([base64ToBytes(data)], { type: 'video/webm' });
            url = URL.createObjectURL(blob);
        } catch (error) {
            console.error('Hover Preview: could not decode the reel', error);
            this.failed.add(cacheKey);
            this.hidePreview();
            return;
        }

        this.store(cacheKey, url);
        this.debug('Hover Preview: reel for ' + cacheKey + ' with ' + clipCount + ' clips');

        // The pointer may have moved on while the reel was being built.
        const hovered = this.hoverCard ? this.cardItem(this.hoverCard) : null;
        if (hovered && hovered.key === cacheKey && !this.isPlaying()) {
            this.showPreview(this.hoverCard, url);
        } else if (this.previewCard) {
            this.hidePreview();
        }
    }

    onReelFailed(cacheKey, reason) {
        if (cacheKey !== this.pendingKey) {
            return;
        }

        this.pendingKey = null;
        this.clearRequestTimer();
        this.failed.add(cacheKey);
        console.warn('Hover Preview: could not build a reel for ' + cacheKey + ': ' + reason);
        this.hidePreview();
    }

    store(cacheKey, url) {
        this.cache.set(cacheKey, url);

        while (this.cache.size > CACHE_LIMIT) {
            const oldest = this.cache.keys().next().value;
            const evictedUrl = this.cache.get(oldest);
            this.cache.delete(oldest);

            // The reel that is on screen is still playing from its URL.
            if (oldest !== this.shownKey) {
                URL.revokeObjectURL(evictedUrl);
            }
        }
    }

    ensureOverlay(card) {
        if (this.overlay && this.overlayCard === card && this.overlay.isConnected) {
            return this.overlay;
        }

        this.removeOverlay();

        const image = card.querySelector('.cardImageContainer');
        const container = card.querySelector('.cardScalable') || image || card;

        // Without a positioned ancestor the absolute overlay would escape the
        // card and cover the page.
        if (window.getComputedStyle(container).position === 'static') {
            container.style.position = 'relative';
        }

        const overlay = document.createElement('div');
        overlay.className = OVERLAY_CLASS;

        // Match the rounded corners of the theme's card image.
        const radius = image ? window.getComputedStyle(image).borderRadius : '';
        if (radius && radius !== '0px') {
            overlay.style.borderRadius = radius;
        }

        container.appendChild(overlay);
        this.overlay = overlay;
        this.overlayCard = card;
        return overlay;
    }

    showLoading(card) {
        this.removeVideo();
        this.previewCard = card;
        this.shownKey = null;
        this.ensureOverlay(card).classList.add(LOADING_CLASS);
    }

    showPreview(card, url) {
        const overlay = this.ensureOverlay(card);
        overlay.classList.remove(LOADING_CLASS);

        let video = overlay.querySelector('video');
        if (!video) {
            video = document.createElement('video');
            video.muted = true;
            video.loop = true;
            video.playsInline = true;
            video.autoplay = true;
            video.setAttribute('muted', '');
            video.setAttribute('playsinline', '');
            video.preload = 'auto';
            overlay.appendChild(video);
        }

        if (video.src !== url) {
            video.src = url;
        }

        this.video = video;
        this.previewCard = card;
        this.shownKey = this.cardItem(card)?.key ?? null;
        this.watchPlayback();

        const reveal = () => overlay.classList.add(VISIBLE_CLASS);
        if (video.readyState >= 2) {
            reveal();
        } else {
            video.addEventListener('canplay', reveal, { once: true });
        }

        const play = video.play();
        if (play && typeof play.catch === 'function') {
            play.catch(() => {
                // Autoplay can still be refused (for example while the window is
                // in the background); the reel then stays on its first frame.
            });
        }
    }

    hidePreview() {
        this.removeVideo();
        this.removeOverlay();
        this.previewCard = null;
        this.shownKey = null;

        if (this.pendingKey !== null) {
            this.pendingKey = null;
            this.clearRequestTimer();
            this.api?.previewReel?.cancel?.();
        }

        this.stopWatchingPlayback();
    }

    removeVideo() {
        if (this.video) {
            this.video.pause();
            this.video.removeAttribute('src');
            this.video.load();
            this.video = null;
        }
    }

    removeOverlay() {
        if (this.overlay) {
            this.overlay.remove();
            this.overlay = null;
            this.overlayCard = null;
        }
    }

    // A reel must never play over the video the user actually started.
    watchPlayback() {
        if (this.playbackTimer !== undefined || !this.playbackManager) {
            return;
        }

        this.playbackTimer = window.setInterval(() => {
            if (this.isPlaying()) {
                this.debug('Hover Preview: playback started, stopping the preview');
                this.stopAll();
            }
        }, 1000);
    }

    stopWatchingPlayback() {
        if (this.playbackTimer !== undefined) {
            window.clearInterval(this.playbackTimer);
            this.playbackTimer = undefined;
        }
    }

    stopAll() {
        this.hoverCard = null;
        this.cancelDwell();
        this.cancelLeave();
        this.hidePreview();
    }

    cancelDwell() {
        if (this.dwellTimer !== undefined) {
            window.clearTimeout(this.dwellTimer);
            this.dwellTimer = undefined;
        }
    }

    cancelLeave() {
        if (this.leaveTimer !== undefined) {
            window.clearTimeout(this.leaveTimer);
            this.leaveTimer = undefined;
        }
    }

    clearRequestTimer() {
        if (this.requestTimer !== undefined) {
            window.clearTimeout(this.requestTimer);
            this.requestTimer = undefined;
        }
    }
}

window._hoverPreviewPlugin = hoverPreviewPlugin;
})();
