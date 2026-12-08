const providerScripts = new Map();

function loadProvider(name, url, isReady) {
    if (isReady()) return Promise.resolve();
    if (providerScripts.has(name)) return providerScripts.get(name);

    const script = document.createElement('script');
    script.src = url;
    script.async = true;

    const loading = new Promise((resolve, reject) => {
        const check = window.setInterval(() => {
            if (isReady()) finish();
        }, 50);
        const timeout = window.setTimeout(() => finish(new Error('Player API timed out')), 12000);

        function finish(error) {
            window.clearInterval(check);
            window.clearTimeout(timeout);
            if (error) reject(error);
            else resolve();
        }

        script.onerror = () => finish(new Error('Player API failed to load'));
        document.head.append(script);
    }).catch(error => {
        providerScripts.delete(name);
        script.remove();
        throw error;
    });

    providerScripts.set(name, loading);
    return loading;
}

function deadline(promise) {
    return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Player timed out')), 12000);
        promise.then(resolve, reject).finally(() => window.clearTimeout(timer));
    });
}

async function prepareMedia(video, start, signal) {
    if (!start && video.readyState >= 1) return;
    if (!start && video.error) throw video.error;
    const cleanup = new AbortController();
    try {
        await deadline(new Promise((resolve, reject) => {
            const options = { once: true, signal: cleanup.signal };
            video.addEventListener('loadedmetadata', resolve, options);
            video.addEventListener('error', reject, options);
            signal?.addEventListener('abort', () => reject(signal.reason), options);
            video.preload = 'metadata';
            start?.();
        }));
    } finally {
        cleanup.abort();
    }
}

async function hlsController(video, report, start) {
    const manifest = video.dataset.manifest;
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
        try {
            await prepareMedia(video, () => {
                video.src = manifest;
                if (start !== null) video.currentTime = start;
            });
            return nativeController(video, report);
        } catch {
            video.removeAttribute('src');
            video.load();
        }
    }

    await loadProvider('hls', '/assets/hls.min.js', () => typeof window.Hls === 'function');
    const Hls = window.Hls;
    if (!Hls.isSupported()) throw new Error('HLS is unavailable in this browser');

    const hls = new Hls({ startPosition: start ?? -1 });
    const failure = new AbortController();
    const message = 'This stream couldn’t be loaded. Its URL may have expired or the host may restrict playback.';
    hls.on(Hls.Events.ERROR, (_event, error) => {
        if (!error.fatal) return;
        failure.abort(new Error('HLS playback failed'));
        const status = error.response?.code;
        const isSegment = error.details === Hls.ErrorDetails.FRAG_LOAD_ERROR;
        if (status === 404 || status === 410) {
            report(isSegment
                ? 'The video host no longer serves a segment listed in this stream.'
                : 'The video host no longer serves this stream URL.');
        } else if (status === 412 || status === 403 || status === 401) {
            report('The video host rejected this stream. An authorized playback link is required.');
        } else if (error.type === Hls.ErrorTypes.NETWORK_ERROR && !status) {
            report('The video host may block playback from this site, or the stream may be unreachable.');
        } else {
            report(message);
        }
    });
    try {
        await prepareMedia(video, () => {
            hls.loadSource(manifest);
            hls.attachMedia(video);
        }, failure.signal);
        return { ...nativeController(video, report), destroy: () => hls.destroy() };
    } catch (error) {
        hls.destroy();
        throw error;
    }
}

function nativeController(video, report) {
    let end = null;
    let frame = null;

    function stopAtEnd() {
        if (end === null || video.seeking || video.currentTime < end) return;
        const boundary = end;
        end = null;
        video.pause();
        video.currentTime = boundary;
    }

    function watchFrame() {
        frame = null;
        stopAtEnd();
        if (!video.paused && end !== null) {
            frame = video.requestVideoFrameCallback?.(watchFrame) ?? null;
        }
    }

    video.addEventListener('playing', () => {
        if (end !== null && frame === null) watchFrame();
    });
    video.addEventListener('pause', () => {
        if (frame !== null) video.cancelVideoFrameCallback(frame);
        frame = null;
    });
    video.addEventListener('timeupdate', stopAtEnd);
    video.addEventListener('seeked', stopAtEnd);
    video.addEventListener('error', () => report('Video unavailable. The source couldn’t be loaded.'));

    function canSeekTo(start) {
        if (start >= video.duration) return false;
        if (video.duration !== Infinity || !video.seekable.length) return true;
        for (let index = 0; index < video.seekable.length; index++) {
            if (start >= video.seekable.start(index) && start < video.seekable.end(index)) return true;
        }
        return false;
    }

    return {
        async play(clip, isCurrent) {
            end = null;
            video.pause();
            await prepareMedia(video);
            if (!isCurrent()) return;
            if (clip.start !== null) {
                if (!canSeekTo(clip.start)) throw new RangeError('Timestamp outside the video');
                video.currentTime = clip.start;
                end = Math.min(clip.end, video.duration);
            }
            await video.play();
        },
    };
}

const clipsByCard = new Map();

for (const card of document.querySelectorAll('.clip-video[data-provider]:not([data-provider=""])')) {
    const frame = card.querySelector('.clip-player');
    const status = card.querySelector('[role="status"]');
    let controller;
    let selected;

    function report(message) {
        status.textContent = message;
        status.hidden = !message;
    }

    function getController(start) {
        if (controller) return controller;
        controller = card.dataset.provider === 'hls'
            ? hlsController(frame, report, start)
            : Promise.resolve(nativeController(frame, report));
        controller.catch(() => { controller = null; });
        return controller;
    }

    if (card.dataset.provider === 'native') getController();

    clipsByCard.set(card.id, async button => {
        selected?.button.setAttribute('aria-pressed', 'false');
        const clip = {
            button,
            start: button.dataset.start === undefined ? null : Number(button.dataset.start),
            end: button.dataset.end === undefined ? null : Number(button.dataset.end),
        };
        selected = clip;
        button.setAttribute('aria-pressed', 'true');
        report('');

        const isCurrent = () => selected === clip;
        try {
            const player = await getController(clip.start);
            if (isCurrent()) await player.play(clip, isCurrent);
        } catch (error) {
            if (!isCurrent()) return;
            button.setAttribute('aria-pressed', 'false');
            if (error.name === 'NotAllowedError') {
                report('Press play in the player to start the selected clip.');
            } else if (error instanceof RangeError) {
                report('The selected time is outside the available video.');
            } else if (!status.textContent) {
                report('Video unavailable at this timecode.');
            }
        }
    });

    for (const button of card.querySelectorAll('button.clip-time')) {
        button.addEventListener('click', () => clipsByCard.get(card.id)(button));
    }
}

for (const button of document.querySelectorAll('button[data-clip-target]')) {
    button.addEventListener('click', () => {
        const target = button.dataset.clipTarget;
        const card = revealVideo(target);
        card.scrollIntoView({ block: 'nearest' });
        card.focus({ preventScroll: true });
        clipsByCard.get(target)(button);
    });
}
