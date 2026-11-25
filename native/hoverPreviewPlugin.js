(function() {
// Shows a silent, looping highlight reel on a video card once the pointer has
// rested on it. The reel is cut by the native client from the item's own stream
// -- a handful of short ranges spread over the whole video -- so nothing has to
// be generated on the server ahead of time. The reel arrives while it is being
// cut and is fed to the video element through MediaSource, so the opening clips
// play long before the last one exists. A finished reel is kept as a blob URL,
// which makes going back to a card of this session instant.
// The reel takes a moment to cut, so the wait for the pointer to settle is
// kept short: it only has to be long enough to be past a sweep over a card.
const DWELL_MS = 300;
// Sub-pixel jitter does not mean the pointer is moving.
const MOVING_PX = 6;
// Crossing the small gap between two cards must not tear the preview down and
// rebuild it: the leave is only real once the pointer has stopped moving out.
const LEAVE_GRACE_MS = 120;
// The worker answers every request it receives; a lost answer must not leave a
// card stuck on the loading bar.
const REQUEST_TIMEOUT_MS = 90000;
// A reel that is already being cut when the pointer leaves is worth finishing:
// it lands in the cache, so the next hover of that card is instant instead of
// cutting everything again from a cold start. A reel that needs longer than this
// is given up on, so a slow item cannot keep the worker busy for good.
const KEEP_CUTTING_MS = 4000;
// A card that failed once is not tried again for this long. One bad reel must
// not cost the card its preview for the rest of the session.
const RETRY_FAILED_MS = 60000;
// The reel is appended to the video element piece by piece, and the pieces are
// the ones the reel has to be played back as.
const STREAM_MIME = 'video/webm; codecs="vp9"';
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
const POSTER_CLASS = 'jmp-hover-poster';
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

    .${OVERLAY_CLASS} video,
    .${OVERLAY_CLASS} img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
    }

    .${OVERLAY_CLASS} img {
        position: absolute;
        top: 0;
        left: 0;
        transition: opacity 220ms ease-out;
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

// The last events of the preview, kept in the page so a report of "it did not
// work" can be traced after the fact without restarting the app.
const LOG_LIMIT = 60;
function remember(message) {
    const log = window.__jmpHoverPreviewLog;
    if (Array.isArray(log)) {
        log.push(Math.round(window.performance?.now?.() ?? 0) + ' ' + message);
        if (log.length > LOG_LIMIT) {
            log.splice(0, log.length - LOG_LIMIT);
        }
    }
}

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
        // itemKey -> object URL of the complete reel that was built for it.
        this.cache = new Map();
        // The reel in flight: the pieces received so far, so they can be kept as
        // one blob once the last one is in.
        this.pendingChunks = [];
        // itemId -> promise of {durationMs, chapters}; the card already knows
        // the item, so the reel does not have to read it off the stream.
        this.infoCache = new Map();
        // itemKey -> when its last attempt failed.
        this.failed = new Map();

        this.hoverCard = null;
        this.previewCard = null;
        this.pointerX = 0;
        this.pointerY = 0;
        this.overlay = null;
        this.overlayCard = null;
        this.video = null;
        // The <video> element and the MediaSource feeding it, while a reel is
        // arriving.
        this.streamPlayer = null;
        this.shownKey = null;
        this.pendingKey = null;
        this.cancelTimer = undefined;

        this.dwellTimer = undefined;
        this.leaveTimer = undefined;
        this.lastMoveX = 0;
        this.lastMoveY = 0;
        this.requestTimer = undefined;
        this.playbackTimer = undefined;

        this.onPointerOver = this.onPointerOver.bind(this);
        this.onPointerOut = this.onPointerOut.bind(this);
        this.onPointerMove = this.onPointerMove.bind(this);
        this.onInterrupt = this.onInterrupt.bind(this);

        void this.init();
    }

    debug(message) {
        remember(message.replace('Hover Preview: ', ''));
        if (debugEnabled()) {
            console.info(message);
        }
    }

    // Recorded whether or not the debug setting is on: the ring buffer above is
    // the only record of what happened before the pointer moved on.
    note(message) {
        remember(message);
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

        this.api.previewReel.reelChunk.connect((cacheKey, data, last) => {
            this.onReelChunk(cacheKey, data, last);
        });
        this.api.previewReel.reelPoster.connect((cacheKey, data) => {
            this.onReelPoster(cacheKey, data);
        });
        this.api.previewReel.reelFailed.connect((cacheKey, reason) => {
            this.onReelFailed(cacheKey, reason);
        });

        if (!Array.isArray(window.__jmpHoverPreviewLog)) {
            window.__jmpHoverPreviewLog = [];
        }

        injectStyle();

        document.addEventListener('pointerover', this.onPointerOver, true);
        document.addEventListener('pointerout', this.onPointerOut, true);
        document.addEventListener('pointermove', this.onPointerMove, true);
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

        // Not findCard(event.target): the web client draws a card's play button
        // and other hover chrome in its own layer, on top of the card but not
        // inside it, and entering the card there would look like entering the
        // page.
        const card = this.cardAt(this.pointerX, this.pointerY);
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

    // Where is the pointer really? Hit testing tells the truth even after the
    // element that used to be under it was replaced.
    recheckHover() {
        const card = this.cardAt(this.pointerX, this.pointerY);
        if (card === this.hoverCard) {
            return;
        }

        this.setHoverCard(card);
    }

    // The card under a point, which is not always the topmost element there: the
    // play button, the action buttons and their tooltips are drawn over a card
    // from a layer of their own, so the card is further down the stack.
    cardAt(x, y) {
        const stack = typeof document.elementsFromPoint === 'function'
            ? document.elementsFromPoint(x, y)
            : [document.elementFromPoint(x, y)];

        for (const element of stack) {
            const card = this.findCard(element);
            if (card) {
                return card;
            }
        }

        // A layer large enough to cover the card leaves nothing of it in the
        // stack. The pointer is still over the card it was over, so that one is
        // kept until it moves out of its box.
        if (this.hoverCard) {
            const box = this.hoverCard.getBoundingClientRect();
            if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
                return this.hoverCard;
            }
        }

        return null;
    }

    trackPointer(event) {
        if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
            this.pointerX = event.clientX;
            this.pointerY = event.clientY;
        }
    }

    onPointerMove(event) {
        this.trackPointer(event);

        // Still moving over the card: the dwell starts once the pointer rests.
        if (this.dwellTimer === undefined) {
            return;
        }

        if (Math.abs(event.clientX - this.lastMoveX) < MOVING_PX
            && Math.abs(event.clientY - this.lastMoveY) < MOVING_PX) {
            return;
        }

        this.lastMoveX = event.clientX;
        this.lastMoveY = event.clientY;
        this.armDwell();
    }

    onInterrupt(event) {
        this.hoverCard = null;
        this.cancelDwell();
        this.cancelLeave();
        this.hidePreview();

        // Laying the page out again -- a lazily loaded image, a re-render, a
        // scroll -- reports one of these while the pointer never left the card.
        // Waiting for a physical move would mean the preview only comes back on
        // the next hover, so the pointer is asked again once things settle.
        const type = event?.type;
        if (type !== 'scroll' && type !== 'wheel' && type !== 'viewshow') {
            return;
        }

        this.leaveTimer = window.setTimeout(() => {
            this.leaveTimer = undefined;
            this.setHoverCard(this.cardAt(this.pointerX, this.pointerY));
        }, LEAVE_GRACE_MS);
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
            const sameItem = this.cardItem(this.previewCard)?.key === this.cardItem(card)?.key;
            if (sameItem) {
                // The web client replaced the element the preview hangs on: the
                // reel being cut, or the video already playing, moves over
                // instead of being dropped and asked for again.
                this.adoptCard(card);
            } else {
                this.hidePreview();
            }
        }

        this.lastMoveX = this.pointerX;
        this.lastMoveY = this.pointerY;
        this.armDwell();
    }

    armDwell() {
        this.cancelDwell();

        const card = this.hoverCard;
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

        if (this.pendingKey === item.key || this.shownKey === item.key) {
            // Its reel is already being cut or already on screen. Only the
            // element it hangs on can be behind, if the card was re-rendered.
            if (this.video && this.previewCard && this.previewCard !== card) {
                this.adoptCard(card);
            }

            // The cut was given up on when the pointer left; this hover wants it
            // after all, so it must not be cancelled a moment later.
            if (this.pendingKey === item.key) {
                this.clearCancelTimer();
            }

            return;
        }

        const cached = this.cache.get(item.key);
        if (cached) {
            this.note('cached replay ' + item.key);
            void this.playCached(card, item.key, cached);
            return;
        }

        if (this.recentlyFailed(item.key)) {
            return;
        }

        const url = this.streamUrl(item.id);
        if (!url) {
            return;
        }

        // The loading bar goes up before the item is read, so a slow answer from
        // the server does not look like a preview that never started.
        this.showLoading(card);

        const metadata = await this.itemMetadata(item.id);

        // Reading the item takes a round trip, and a card that is re-rendered
        // while it is in flight is a different element of the same item. What
        // matters is that the pointer is still over that item.
        if (!this.hoveredCard(item.key)) {
            return;
        }

        this.requestReel(item.key, url, metadata);
    }

    // The card the pointer is over, provided it still stands for itemKey. The
    // hover state can be a moment behind -- a re-rendered card, the gap while a
    // floating layer is being replaced -- so the pointer itself is asked when the
    // element the plugin knows about does not answer.
    hoveredCard(itemKey) {
        if (this.hoverCard && this.cardItem(this.hoverCard)?.key === itemKey) {
            return this.hoverCard;
        }

        const under = this.cardAt(this.pointerX, this.pointerY);
        if (under && this.cardItem(under)?.key === itemKey) {
            // Adopt it without arming the dwell again: the reel is already on its
            // way for this item.
            this.cancelDwell();
            this.cancelLeave();
            this.hoverCard = under;
            return under;
        }

        return null;
    }

    requestReel(cacheKey, url, info) {
        if (cacheKey === this.pendingKey) {
            return;
        }

        this.clearCancelTimer();

        const durationMs = info ? info.durationMs : 0;
        const chapters = info ? info.chapters : [];
        const height = info ? info.height || 0 : 0;
        const bitrate = info ? info.bitrate || 0 : 0;

        this.note('request ' + cacheKey);
        this.debug('Hover Preview: requesting the reel for ' + cacheKey);

        this.clearRequestTimer();
        this.pendingKey = cacheKey;
        this.pendingChunks = [];

        this.requestStartedAt = window.performance?.now?.() ?? 0;
        this.requestTimer = window.setTimeout(() => {
            this.requestTimer = undefined;
            this.pendingKey = null;
            this.pendingChunks = [];
            this.markFailed(cacheKey);
            this.note('timed out ' + cacheKey);
            console.warn('Hover Preview: the reel for ' + cacheKey + ' never finished');
            this.hidePreview();
        }, REQUEST_TIMEOUT_MS);

        this.watchPlayback();
        this.api.previewReel.requestReel(cacheKey, url, durationMs, chapters, 0, height, bitrate);
        this.api.previewReel.requestPoster?.(cacheKey, url, durationMs, chapters, height, bitrate);
    }

    // The item the card stands for, already fetched by the web client for the
    // grid. Chapters make the reel land on the content of a scene instead of
    // on the fade-in at its edge.
    itemMetadata(itemId) {
        if (this.infoCache.has(itemId)) {
            return this.infoCache.get(itemId);
        }

        const promise = this.fetchItemMetadata(itemId);
        this.infoCache.set(itemId, promise);

        if (this.infoCache.size > 64) {
            this.infoCache.delete(this.infoCache.keys().next().value);
        }

        return promise;
    }

    async fetchItemMetadata(itemId) {
        const api = window.ApiClient;
        const userId = api?.getCurrentUserId?.();
        if (!api?.getUrl || !userId) {
            return null;
        }

        const token = typeof api.accessToken === 'function' ? api.accessToken() : api.accessToken;
        const headers = token ? { 'X-Emby-Token': token } : {};

        try {
            const response = await fetch(api.getUrl('Users/' + userId + '/Items/' + itemId,
                { Fields: 'Chapters,MediaSources' }), { headers, credentials: 'same-origin' });
            if (!response?.ok) {
                return null;
            }

            const item = await response.json();
            const ticks = item?.RunTimeTicks || 0;
            if (!ticks) {
                return null;
            }

            const chapters = Array.isArray(item.Chapters)
                ? item.Chapters.map((chapter) => Math.round((chapter?.StartPositionTicks || 0) / 10000))
                : [];

            // The reel samples expensive sources fewer times, so it needs to
            // know what the stream costs before the first seek.
            const source = Array.isArray(item.MediaSources) ? item.MediaSources[0] : null;
            const streams = Array.isArray(source?.MediaStreams) ? source.MediaStreams : [];
            const video = streams.find((stream) => stream?.Type === 'Video');

            return {
                durationMs: Math.round(ticks / 10000),
                chapters,
                height: video?.Height || source?.Height || 0,
                bitrate: video?.BitRate || source?.Bitrate || 0
            };
        } catch (error) {
            return null;
        }
    }

    onReelChunk(cacheKey, data, last) {
        if (cacheKey !== this.pendingKey) {
            return;
        }

        let bytes;
        try {
            bytes = base64ToBytes(data);
        } catch (error) {
            console.error('Hover Preview: could not decode a piece of the reel', error);
            this.onReelFailed(cacheKey, 'unreadable piece');
            return;
        }

        if (bytes.length > 0) {
            this.pendingChunks.push(bytes);
        }

        // A reel that is complete is kept even when the pointer has moved on:
        // the next hover of this card can then be shown at once.
        const reel = last ? this.takeReel(cacheKey) : null;

        // The pointer may have left while this piece was being cut, or the card
        // under it may have been re-rendered. Only a card that stands for
        // another item -- or playing video -- means the reel is not wanted.
        const card = this.isPlaying() ? null : this.hoveredCard(cacheKey);
        if (!card) {
            return;
        }

        const player = this.streamPlayer || this.startStreaming(card, cacheKey);
        if (bytes.length > 0) {
            this.appendChunk(player, bytes);
        }

        if (last) {
            this.finishReel(player, reel);
        }
    }

    // One frame of the item, drawn while the reel is being cut. It is the same
    // moment the reel opens with, so the reel takes over from it without a jump.
    onReelPoster(cacheKey, data) {
        if (cacheKey !== this.pendingKey || this.video) {
            return;
        }

        const card = this.hoverCard;
        if (!card || this.cardItem(card)?.key !== cacheKey) {
            return;
        }

        const overlay = this.ensureOverlay(card);
        overlay.classList.remove(LOADING_CLASS);
        overlay.classList.add(VISIBLE_CLASS);

        let poster = overlay.querySelector('img.' + POSTER_CLASS);
        if (!poster) {
            poster = document.createElement('img');
            poster.className = POSTER_CLASS;
            poster.alt = '';
            overlay.appendChild(poster);
        }

        poster.src = 'data:image/jpeg;base64,' + data;

        this.debug('Hover Preview: picture for ' + cacheKey + ' after '
            + Math.round((window.performance?.now?.() ?? 0) - this.requestStartedAt) + ' ms');
    }

    // The reel has its first frames: take the picture away under them.
    hidePoster(overlay) {
        const poster = overlay?.querySelector('img.' + POSTER_CLASS);
        if (!poster) {
            return;
        }

        poster.style.opacity = '0';
        window.setTimeout(() => poster.remove(), 260);
    }

    // Starts playing what has arrived so far. The reel is cut and handed over
    // element by element, so the opening clips are on screen while the rest of
    // it is still being encoded behind them.
    startStreaming(card, cacheKey) {
        // A second hover can start before the first preview was torn down; the
        // element it played stays in the overlay otherwise.
        if (this.streamPlayer) {
            this.removeVideo();
        }

        const overlay = card ? this.ensureOverlay(card) : null;
        if (overlay) {
            overlay.classList.remove(LOADING_CLASS);
        }

        const video = document.createElement('video');
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.autoplay = true;
        video.setAttribute('muted', '');
        video.setAttribute('playsinline', '');
        video.preload = 'auto';
        video.style.position = 'relative';
        overlay?.appendChild(video);

        const player = {
            video,
            card,
            cacheKey,
            mediaSource: null,
            sourceBuffer: null,
            objectUrl: null,
            queue: [],
            sending: false,
            ending: false,
            started: false
        };

        this.video = video;
        this.previewCard = card;
        this.shownKey = cacheKey;
        this.streamPlayer = player;
        this.watchPlayback();
        this.keepLooping(video);

        // Whatever the buffer reports, a reel that can play must be seen: a
        // cached reel is appended in one go and there is no second chance to
        // reveal it.
        video.addEventListener('error', () => {
            // Recorded here as well: the element can fail before any append
            // notices, and its code names the kind of failure.
            const media = video.error;
            this.note('video error ' + cacheKey + ' ' + (media ? media.code + ': ' + media.message : 'unknown'));
        });

        video.addEventListener('canplay', () => {
            if (this.streamPlayer === player) {
                this.overlay?.classList.add(VISIBLE_CLASS);
                this.hidePoster(this.overlay);
            }
        });

        if (!this.canStream()) {
            // Without MediaSource the reel is played as one blob once it is
            // complete; there is nothing to append it to until then.
            return player;
        }

        const mediaSource = new window.MediaSource();
        player.mediaSource = mediaSource;
        player.objectUrl = URL.createObjectURL(mediaSource);
        video.src = player.objectUrl;

        mediaSource.addEventListener('sourceopen', () => {
            if (this.streamPlayer !== player || !player.mediaSource) {
                return;
            }

            try {
                player.sourceBuffer = mediaSource.addSourceBuffer(STREAM_MIME);
            } catch (error) {
                console.error('Hover Preview: the browser refused the reel format', error);
                return;
            }

            player.sourceBuffer.addEventListener('updateend', () => this.onChunkAppended(player));
            this.appendNextChunk(player);
        }, { once: true });

        return player;
    }

    canStream() {
        try {
            return typeof window.MediaSource !== 'undefined'
                && window.MediaSource.isTypeSupported(STREAM_MIME);
        } catch (error) {
            return false;
        }
    }

    appendChunk(player, bytes) {
        // Without a MediaSource the reel is played as one blob once the last
        // piece is in, so the pieces are collected rather than queued twice.
        if (!player.mediaSource) {
            return;
        }

        // The MediaSource may not be open yet; the queue survives until it is.
        player.queue.push(bytes);
        this.appendNextChunk(player);
    }

    appendNextChunk(player) {
        const buffer = player.sourceBuffer;
        if (!buffer || player.sending || buffer.updating || this.streamPlayer !== player) {
            return;
        }

        const next = player.queue.shift();
        if (next) {
            // A stream that has been closed cannot take data any more; the pieces
            // are dropped and the reel is played as a file instead.
            if (player.mediaSource?.readyState !== 'open') {
                this.note('stream closed while appending ' + player.cacheKey);
                player.broken = true;
                player.queue = [];
                player.ending = false;
                return;
            }

            player.sending = true;
            player.lastBytes = next;
            try {
                buffer.appendBuffer(next);
                player.appended = (player.appended || 0) + next.length;
            } catch (error) {
                player.sending = false;
                this.onAppendFailed(player, error);
            }
            return;
        }

        if (!player.ending || player.mediaSource?.readyState !== 'open') {
            return;
        }

        // Nothing left to append: give the reel the length it ended up with, so
        // the browser knows where it loops.
        player.ending = false;
        try {
            const buffered = buffer.buffered;
            if (buffered.length > 0) {
                player.mediaSource.duration = buffered.end(buffered.length - 1);
            }
            player.mediaSource.endOfStream();
        } catch (error) {
            // Already closed; the reel still plays what it has.
        }
    }

    // The browser refused a piece. That is no reason to take the preview down:
    // what is already buffered keeps playing, and the reel is still worth
    // finishing so a later hover has the whole thing.
    onAppendFailed(player, error) {
        const ranges = [];
        try {
            const buffered = player.sourceBuffer?.buffered;
            for (let index = 0; buffered && index < buffered.length; index++) {
                ranges.push([Math.round(buffered.start(index) * 100) / 100,
                    Math.round(buffered.end(index) * 100) / 100]);
            }
        } catch (caught) {
            ranges.push('unreadable');
        }

        const name = error?.name || 'Error';
        const message = error?.message || String(error);
        const head = player.lastBytes
            ? Array.from(player.lastBytes.slice(0, 4)).map((b) => b.toString(16).padStart(2, '0')).join(' ')
            : '';
        // The element's own error is the reason appendBuffer refuses; without it
        // the exception only says "the element has an error".
        const media = player.video?.error;
        const elementError = media ? ('media error ' + media.code + ': ' + media.message) : 'no media error';

        this.note('append failed ' + player.cacheKey + ' ' + name + ': ' + message + ' (' + elementError + ')');
        console.warn('Hover Preview: could not append a piece of the reel (' + name + ': ' + message
            + '; ' + elementError + ') after ' + (player.appended || 0) + ' bytes, buffered '
            + JSON.stringify(ranges) + ', state ' + player.mediaSource?.readyState + ', piece '
            + (player.lastBytes?.length || 0) + 'B starting ' + head + ', started ' + player.started);

        player.broken = true;
        player.queue = [];
        player.ending = false;

        // Nothing playable yet: wait for the last piece and play the reel as one
        // file instead.
        if (!player.started && player.mediaSource) {
            try {
                if (player.mediaSource.readyState === 'open') {
                    player.mediaSource.endOfStream();
                }
            } catch (caught) {
                // Already closed.
            }
        }
    }

    onChunkAppended(player) {
        player.sending = false;

        if (!player.started && player.sourceBuffer?.buffered.length > 0) {
            player.started = true;

            const elapsed = Math.round((window.performance?.now?.() ?? 0) - this.requestStartedAt);
            this.debug('Hover Preview: first clips of ' + player.cacheKey + ' playing after '
                + elapsed + ' ms');

            const reveal = () => {
                if (this.streamPlayer === player) {
                    this.overlay?.classList.add(VISIBLE_CLASS);
                    this.hidePoster(this.overlay);
                }
            };

            if (player.video.readyState >= 2) {
                reveal();
            } else {
                player.video.addEventListener('canplay', reveal, { once: true });
            }

            const play = player.video.play();
            if (play && typeof play.catch === 'function') {
                play.catch(() => {
                    // Autoplay can still be refused (for example while the
                    // window is in the background); the reel then stays on its
                    // first frame.
                });
            }
        }

        this.appendNextChunk(player);
    }

    // A reel cut for an earlier hover of this card. It is played the same way as
    // a fresh one -- through a MediaSource -- so its length is known and it
    // loops on the same point instead of on whatever a browser guessed.
    async playCached(card, cacheKey, reel) {
        this.requestStartedAt = window.performance?.now?.() ?? 0;
        const player = this.startStreaming(card, cacheKey);

        if (!player.mediaSource) {
            this.finishReel(player, reel);
            return;
        }

        try {
            const bytes = new Uint8Array(await reel.arrayBuffer());
            if (this.streamPlayer !== player) {
                return;
            }

            this.appendChunk(player, bytes);
            this.finishReel(player, reel);
        } catch (error) {
            console.error('Hover Preview: could not replay the reel', error);
        }
    }

    // Turns the pieces received so far into one file, which is what a later
    // hover of this card plays without asking for anything.
    takeReel(cacheKey) {
        this.pendingKey = null;
        this.clearRequestTimer();

        const elapsed = Math.round((window.performance?.now?.() ?? 0) - this.requestStartedAt);
        this.debug('Hover Preview: whole reel for ' + cacheKey + ' after ' + elapsed + ' ms');

        let reel = null;
        try {
            reel = new Blob(this.pendingChunks, { type: 'video/webm' });
        } catch (error) {
            console.error('Hover Preview: could not keep the reel', error);
        }

        this.pendingChunks = [];

        if (reel) {
            this.store(cacheKey, reel);
        }

        return reel;
    }

    // The last piece is in: nothing is left to append, so the stream is closed
    // and the reel keeps looping.
    finishReel(player, reel) {
        // A reel that is playing keeps playing; its remaining pieces were
        // dropped, and the file is kept for the next hover.
        if (player.broken && player.started) {
            return;
        }

        // Not sourceBuffer: the MediaSource may not have opened yet when a short
        // reel is already complete, and the pieces still have to go through it.
        if (!player.mediaSource || player.broken) {
            // No MediaSource: this is the first moment the reel can be played.
            if (reel && this.streamPlayer === player) {
                player.objectUrl = URL.createObjectURL(reel);
                player.video.src = player.objectUrl;

                // Nothing in a reel declares its length, so the only loop point
                // a browser playing it as a file has is its last frame.
                player.video.dataset.jmpComplete = '1';

                const play = player.video.play();
                if (play && typeof play.catch === 'function') {
                    play.catch(() => {});
                }
            }
            return;
        }

        // The end of stream is declared once the last piece has been appended.
        player.ending = true;
        this.appendNextChunk(player);
    }

    onReelFailed(cacheKey, reason) {
        if (cacheKey !== this.pendingKey && cacheKey !== this.streamPlayer?.cacheKey) {
            return;
        }

        this.pendingKey = null;
        this.pendingChunks = [];
        this.clearRequestTimer();
        this.markFailed(cacheKey);
        this.note('failed ' + cacheKey + ': ' + reason);
        console.warn('Hover Preview: could not build a reel for ' + cacheKey + ' after '
            + Math.round((window.performance?.now?.() ?? 0) - this.requestStartedAt) + ' ms: ' + reason);
        this.hidePreview();
    }

    // A reel has no declared length, so a browser playing it as a file does not
    // know where it ends and stops on its last frame instead of looping. The end
    // of what it has buffered is that loop point. A reel still arriving through
    // a MediaSource must not be touched: running out of buffer there means the
    // encoder has not caught up, and jumping back to the start would make it
    // repeat its opening seconds.
    keepLooping(video) {
        if (video.dataset.jmpLooping) {
            return;
        }
        video.dataset.jmpLooping = '1';

        const restart = () => {
            if (!video.isConnected || video.readyState < 2) {
                return;
            }
            if (video.dataset.jmpComplete !== '1') {
                return;
            }
            if (Number.isFinite(video.duration) && video.duration > 0) {
                // The browser knows the length and loops on its own.
                return;
            }

            const buffered = video.buffered;
            if (!buffered.length) {
                return;
            }

            const end = buffered.end(buffered.length - 1);
            if (end > 0 && video.currentTime >= end - 0.12) {
                video.currentTime = 0;
            }
        };

        video.addEventListener('timeupdate', restart);
        video.addEventListener('ended', () => {
            video.currentTime = 0;
            const play = video.play();
            if (play && typeof play.catch === 'function') {
                play.catch(() => {});
            }
        });
    }

    markFailed(cacheKey) {
        this.failed.set(cacheKey, window.performance?.now?.() ?? Date.now());
    }

    recentlyFailed(cacheKey) {
        const at = this.failed.get(cacheKey);
        if (at === undefined) {
            return false;
        }

        const age = (window.performance?.now?.() ?? Date.now()) - at;
        if (age < RETRY_FAILED_MS) {
            return true;
        }

        // Long enough ago to be worth another try.
        this.failed.delete(cacheKey);
        return false;
    }

    store(cacheKey, reel) {
        this.cache.set(cacheKey, reel);

        // Evicting is free: a reel that is playing has already been handed to
        // the video element.
        while (this.cache.size > CACHE_LIMIT) {
            this.cache.delete(this.cache.keys().next().value);
        }
    }

    // Moves the running preview onto a card element that replaced the one it was
    // attached to.
    adoptCard(card) {
        const video = this.video;
        const player = this.streamPlayer;
        const loading = this.overlay?.classList.contains(LOADING_CLASS) === true;
        const poster = this.overlay?.querySelector('img.' + POSTER_CLASS) || null;

        // Forgetting the old overlay keeps it out of the way of the new one; the
        // video moves over on its own, the empty shell is dropped below.
        const previous = this.overlay;
        this.overlay = null;
        this.overlayCard = null;

        const overlay = this.ensureOverlay(card);
        overlay.classList.toggle(LOADING_CLASS, loading && !video);
        overlay.classList.toggle(VISIBLE_CLASS, !loading || !!video);

        if (video) {
            overlay.appendChild(video);
        } else if (poster) {
            overlay.appendChild(poster);
        }

        if (previous && previous !== overlay) {
            previous.remove();
        }

        this.previewCard = card;
        if (player) {
            player.card = card;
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

    hidePreview() {
        if (this.shownKey) {
            this.note('hide ' + this.shownKey);
        }

        this.removeVideo();
        this.removeOverlay();
        this.previewCard = null;
        this.shownKey = null;

        if (this.pendingKey !== null) {
            this.clearRequestTimer();
            this.stopCuttingSoon();
        }

        this.stopWatchingPlayback();
    }

    removeVideo() {
        const player = this.streamPlayer;
        this.streamPlayer = null;

        if (player) {
            player.queue = [];
            player.ending = false;

            try {
                if (player.mediaSource?.readyState === 'open') {
                    player.mediaSource.endOfStream();
                }
            } catch (error) {
                // Already closed; nothing to end.
            }

            player.sourceBuffer = null;
            player.mediaSource = null;

            if (player.objectUrl) {
                URL.revokeObjectURL(player.objectUrl);
                player.objectUrl = null;
            }
        }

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

    // Lets the cut finish in the background. Its pieces keep arriving through
    // onReelChunk, which keeps the reel once the last one is in.
    stopCuttingSoon() {
        if (this.cancelTimer !== undefined) {
            return;
        }

        const key = this.pendingKey;
        this.cancelTimer = window.setTimeout(() => {
            this.cancelTimer = undefined;

            // Another card's cut took over in the meantime: this timer has
            // nothing to do with it.
            if (this.pendingKey !== key) {
                return;
            }

            // Something wants the reel again -- the pointer came back to the
            // card, or the reel made it onto the screen anyway.
            if (this.shownKey === key || this.hoveredCard(key)) {
                return;
            }

            this.pendingKey = null;
            this.pendingChunks = [];
            this.api?.previewReel?.cancel?.();
        }, KEEP_CUTTING_MS);
    }

    clearCancelTimer() {
        if (this.cancelTimer !== undefined) {
            window.clearTimeout(this.cancelTimer);
            this.cancelTimer = undefined;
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
