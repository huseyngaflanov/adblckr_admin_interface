(() => {
    const replay = document.querySelector('#session-replay');
    const select = name => replay.querySelector('[data-replay-' + name + ']');
    const ui = Object.fromEntries([
        'play', 'restart', 'preview', 'time', 'size', 'status', 'space', 'fit', 'stage', 'page',
        'media', 'cursor', 'click', 'readout', 'event', 'scroll', 'video', 'track', 'thumb',
        'setup', 'save', 'cancel', 'setup-status',
        'export', 'cancel-export', 'export-status',
    ].map(name => [name, select(name)]));

    const initialUrl = replay.dataset.url;
    const hasSnapshotConsent = replay.dataset.snapshots === 'true';
    const recordedTouch = replay.dataset.touch === 'true';
    const initialPixelRatio = Number(replay.dataset.pixelRatio) || undefined;
    const sources = new Map();
    for (const card of document.querySelectorAll('.clip-video[data-video-id]')) {
        const player = card.querySelector('video');
        const url = player?.dataset.manifest || player?.getAttribute('src');
        if (url) sources.set(card.dataset.videoId, { url, hls: Boolean(player.dataset.manifest) });
    }

    let activity;
    let recording;
    let snapshots;
    let useSnapshots = false;
    let activeSnapshot;
    let viewport;
    let pixelRatio = initialPixelRatio;
    let documentHeight;
    let pageUrl;
    let frame;
    let preparing;
    let pageImage;
    let plan;
    let previews;
    let sceneKey;
    let media;
    let fullscreenVideo;
    let clickAnimation;
    let running = false;
    let loading = false;
    let generation = 0;
    let animation;
    let index = 0;
    let elapsed = 0;
    let startedAt = 0;
    let setupTarget;
    let setupBusy = false;
    let exportJob;
    let windowScroll = { x: 0, y: 0 };
    let pointer;
    let clickPoint;

    function recordedViewport(width, height) {
        const w = Number(width);
        const h = Number(height);
        return Number.isSafeInteger(w) && w > 0 && w <= 16384 &&
            Number.isSafeInteger(h) && h > 0 && h <= 16384 ? { width: w, height: h } : null;
    }

    function fitViewport() {
        if (!viewport || ui.space.hidden) return;
        const { width, height } = viewport;
        const scale = Math.min(1, ui.space.clientWidth / width);
        ui.fit.style.width = width * scale + 'px';
        ui.fit.style.height = height * scale + 'px';
        ui.stage.style.width = width + 'px';
        ui.stage.style.height = height + 'px';
        ui.stage.style.transform = 'scale(' + scale + ')';
    }

    function setViewport(size) {
        if (!size) return;
        viewport = size;
        ui.size.textContent = size.width + ' × ' + size.height + ' px';
        fitViewport();
    }

    new ResizeObserver(fitViewport).observe(ui.space);

    function setTime(ms) {
        const seconds = Math.floor(ms / 1000);
        const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
        if (ui.time.textContent !== time) ui.time.textContent = time;
    }

    function controls() {
        const setupOpen = Boolean(setupTarget);
        ui.play.disabled = loading || setupBusy || setupOpen || Boolean(exportJob);
        ui.play.textContent = loading ? 'Loading…' : running ? 'Pause' : index && index === recording?.length ? 'Replay again' : 'Play replay';
        ui.restart.disabled = !recording || loading || setupBusy || setupOpen || Boolean(exportJob);
        ui.setup.disabled = loading || setupBusy || Boolean(exportJob);
        ui.setup.hidden = setupOpen || useSnapshots || !initialUrl || validPage(initialUrl)?.origin === location.origin;
        ui.save.hidden = ui.cancel.hidden = !setupOpen;
        ui.save.disabled = ui.cancel.disabled = setupBusy;
        ui.export.disabled = loading || setupBusy || setupOpen || Boolean(exportJob) || !canExportReplayVideo();
        ui['cancel-export'].hidden = !exportJob;
        ui.preview.disabled = (!initialUrl && !hasSnapshotConsent) || Boolean(exportJob);
    }

    async function getRecording() {
        const response = await fetch(replay.dataset.chunks);
        if (!response.ok) throw new Error('Activity request failed');
        const { chunks } = await response.json();
        return chunks.flatMap(chunk => chunk.events);
    }

    function replayTimeline(events, saved) {
        const first = Math.min(events[0]?.timestampMs ?? Infinity, saved[0]?.capturedAt ?? Infinity);
        let time = 0;
        const timeline = events.map(event => {
            time = Math.max(time, event.timestampMs - first);
            return { ...event, time };
        });
        return timeline.concat(saved.map(snapshot => ({
            type: 'snapshot', time: snapshot.capturedAt - first, snapshot,
        }))).sort((a, b) => a.time - b.time);
    }

    function validPage(value, base = pageUrl || initialUrl) {
        if (typeof value !== 'string' || !value.trim()) return null;
        try {
            const url = new URL(value, base || undefined);
            return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
        } catch {
            return null;
        }
    }

    function setupStatus(message) {
        ui['setup-status'].textContent = message;
        ui['setup-status'].hidden = !message;
    }

    async function updatePreviewSession(action) {
        const target = setupTarget || validPage(pageUrl || initialUrl);
        if (!target || setupBusy) return;
        const size = viewport || recordedViewport(replay.dataset.width, replay.dataset.height) || { width: 960, height: 540 };
        if (action === 'open' && running) pause();
        setupBusy = true;
        if (action === 'open') setupStatus('Opening the preview window…');
        controls();
        let replayAfterSaving = false;
        try {
            const response = await fetch(replay.dataset.preview + '/session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, url: target.href, ...size, pixelRatio, touch: recordedTouch }),
            });
            const details = await response.json().catch(() => null);
            if (!response.ok) {
                if (details?.open === false) setupTarget = null;
                throw new Error(details?.error || 'The preview session could not be updated.');
            }
            setupTarget = details.open ? target : null;
            replayAfterSaving = action === 'save';
            setupStatus(details.open ? 'Handle the site’s prompt in the preview window, then save here.' : '');
        } catch (error) {
            setupStatus(error.message);
        } finally {
            setupBusy = false;
            controls();
        }

        if (replayAfterSaving) {
            ui.preview.checked = true;
            clearPreviews();
            void start();
        }
    }

    function previewPlan(startSize, startRatio) {
        const scenes = new Map();
        const changes = new Map();
        const origin = validPage(initialUrl, initialUrl)?.origin;
        let url = initialUrl;
        let size = startSize;
        let ratio = startRatio;
        function remember() {
            const target = validPage(url, initialUrl);
            if (!target || target.origin !== origin) return null;
            const local = target.origin === location.origin;
            if (!local && (target.port || size.width > 4096 || size.height > 4096 ||
                size.width * size.height > 12000000)) return null;
            const key = local ? target.href : JSON.stringify([target.href, size.width, size.height, ratio]);
            if (!scenes.has(key)) scenes.set(key, { key, url: target.href, local, ...size, pixelRatio: ratio });
            return key;
        }

        const first = remember();
        let previous = first;
        for (const event of recording) {
            if (event.type === 'route') {
                url = validPage(event.payload[0], url)?.href || url;
            } else if (event.type === 'viewport') {
                const [width, height, recordedRatio] = event.payload;
                size = recordedViewport(width, height) || size;
                if (typeof recordedRatio === 'number' && recordedRatio > 0) ratio = recordedRatio;
            } else {
                continue;
            }
            const next = remember();
            if (next !== previous) changes.set(event, next);
            previous = next;
        }
        return { first, scenes, changes };
    }

    function clearPreviews() {
        preparing?.abort();
        previews = null;
        frame = null;
        pageImage = null;
        ui.page.replaceChildren();
        ui.stage.classList.remove('has-preview');
    }

    function loadLocalPreview(scene, signal) {
        if (signal.aborted) return Promise.resolve(null);
        const element = document.createElement('iframe');
        element.title = 'Page preview';
        element.tabIndex = -1;
        element.referrerPolicy = 'no-referrer';
        element.setAttribute('allow', "autoplay 'none'");
        element.setAttribute('sandbox', 'allow-same-origin');
        element.inert = true;
        element.className = 'replay-preloading';
        element.style.width = scene.width + 'px';
        element.style.height = scene.height + 'px';
        element.src = scene.url;
        return new Promise(resolve => {
            const events = new AbortController();
            const options = { once: true, signal: events.signal };
            const timer = setTimeout(() => finish(false), 12000);
            function finish(ready) {
                clearTimeout(timer);
                events.abort();
                if (!ready) element.remove();
                else element.hidden = true;
                element.classList.remove('replay-preloading');
                element.style.removeProperty('width');
                element.style.removeProperty('height');
                resolve(ready ? { frame: element } : null);
            }
            signal.addEventListener('abort', () => finish(false), options);
            element.addEventListener('load', () => finish(Boolean(element.contentDocument)), options);
            ui.page.append(element);
        });
    }

    async function loadRemotePreviews(scenes, store, progress, signal) {
        if (!scenes.length) return;
        const response = await fetch(replay.dataset.preview + '/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                scenes: scenes.map(({ url, width, height, pixelRatio }) => ({ url, width, height, pixelRatio })),
                touch: recordedTouch,
            }),
            signal,
        });
        await readPreviewRows(response, async ({ index, image }) => {
            if (image && scenes[index]) {
                const element = await decodePreviewImage(image);
                if (element) store.set(scenes[index].key, { image: element });
            }
            progress();
        });
    }

    async function decodePreviewImage(image) {
        const element = new Image();
        element.alt = '';
        element.src = 'data:image/jpeg;base64,' + image;
        return element.decode().then(() => element, () => null);
    }

    async function readPreviewRows(response, accept) {
        if (!response.ok) {
            const detail = await response.json().catch(() => null);
            throw new Error(detail?.error || 'Page previews unavailable.');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                pending += decoder.decode(value, { stream: true });
                let end;
                while ((end = pending.indexOf('\n')) !== -1) {
                    const row = JSON.parse(pending.slice(0, end));
                    pending = pending.slice(end + 1);
                    await accept(row);
                }
            }
        } finally {
            await reader.cancel().catch(() => {});
        }
    }

    async function prepareSnapshots() {
        if (snapshots || !hasSnapshotConsent || !ui.preview.checked) return;
        const controller = new AbortController();
        preparing = controller;
        const saved = [];
        ui.status.textContent = 'Preparing saved page snapshots…';
        try {
            const response = await fetch(replay.dataset.preview + '/snapshots', { method: 'POST', signal: controller.signal });
            await readPreviewRows(response, async ({ image, ...snapshot }) => {
                if (!image || controller.signal.aborted) return;
                const element = await decodePreviewImage(image);
                if (!element) return;
                saved.push({ ...snapshot, image: element });
                ui.status.textContent = 'Preparing saved page snapshots (' + saved.length + ')…';
            });
            if (!controller.signal.aborted) snapshots = saved;
        } catch {
            if (!controller.signal.aborted && saved.length) snapshots = saved;
        } finally {
            if (preparing === controller) preparing = null;
        }
    }

    async function preparePreviews() {
        if (!ui.preview.checked || !plan.scenes.size) {
            ui.status.textContent = 'Replaying recorded activity.';
            return;
        }
        if (previews) {
            ui.status.textContent = previews.size ? 'Page previews ready.' : 'Page previews unavailable. Replaying recorded activity.';
            return;
        }

        const controller = new AbortController();
        preparing = controller;
        const store = new Map();
        const scenes = [...plan.scenes.values()];
        const remote = scenes.filter(scene => !scene.local);
        const local = scenes.filter(scene => scene.local);
        const total = scenes.length;
        let completed = 0;
        let failure;
        function progress() {
            completed++;
            if (!controller.signal.aborted) ui.status.textContent = 'Preparing page previews (' + completed + '/' + total + ')…';
        }
        ui.status.textContent = 'Preparing ' + total + ' page preview' + (total === 1 ? '' : 's') + '…';
        try {
            await Promise.all([
                loadRemotePreviews(remote, store, progress, controller.signal).catch(error => { failure = error; }),
                ...local.map(async scene => {
                    const prepared = await loadLocalPreview(scene, controller.signal);
                    if (prepared) store.set(scene.key, prepared);
                    progress();
                }),
            ]);
            if (controller.signal.aborted) {
                for (const prepared of store.values()) prepared.frame?.remove();
                return;
            }
            previews = store;
            ui.status.textContent = store.size === total
                ? 'Page previews ready.'
                : store.size
                    ? 'Prepared ' + store.size + ' of ' + total + ' page previews.'
                    : (failure?.message || 'Page previews unavailable.') + ' Replaying recorded activity.';
        } finally {
            if (preparing === controller) preparing = null;
        }
    }

    function showScene(key) {
        sceneKey = key;
        if (frame) frame.hidden = true;
        pageImage?.remove();
        const preview = ui.preview.checked ? previews?.get(key) : null;
        frame = preview?.frame || null;
        pageImage = preview?.image || null;
        if (frame) frame.hidden = false;
        if (pageImage) {
            pageImage.style.transform = '';
            ui.page.append(pageImage);
        }
        ui.stage.classList.toggle('has-preview', Boolean(preview));
    }

    function showSnapshot(snapshot) {
        activeSnapshot = snapshot;
        if (frame) frame.hidden = true;
        frame = null;
        pageImage?.remove();
        pageImage = ui.preview.checked ? snapshot?.image : null;
        if (pageImage) ui.page.append(pageImage);
        ui.stage.classList.toggle('has-preview', Boolean(pageImage));
    }

    ui.preview.addEventListener('change', () => {
        if (!ui.preview.checked) preparing?.abort();
        if (useSnapshots) showSnapshot(activeSnapshot);
        else showScene(sceneKey);
        if (!ui.preview.checked) ui.status.textContent = 'Page preview off. Recorded activity is still available.';
        else if (useSnapshots) ui.status.textContent = 'Replaying saved page snapshots.';
        else if (!previews) ui.status.textContent = 'Restart to prepare page previews.';
    });

    function scrollWindow(x, y) {
        windowScroll = { x, y };
        ui.scroll.textContent = 'Window scroll ' + x + ', ' + y;
        if (frame?.contentDocument) frame.contentWindow.scrollTo({ left: x, top: y, behavior: 'instant' });
        if (pageImage && !useSnapshots) {
            const offset = Math.max(0, Math.min(y, pageImage.naturalHeight - viewport.height));
            pageImage.style.transform = 'translate(' + -x + 'px,' + -offset + 'px)';
        }
        ui.track.hidden = !viewport || !(documentHeight > viewport.height);
        if (ui.track.hidden) return;
        const offset = Math.max(0, Math.min(y, documentHeight - viewport.height));
        ui.thumb.style.top = (offset / documentHeight) * 100 + '%';
        ui.thumb.style.height = (viewport.height / documentHeight) * 100 + '%';
    }

    function scrollElement(path, x, y) {
        if (!Array.isArray(path)) return;
        let element = frame?.contentDocument?.documentElement;
        for (const part of path) element = element?.children[part];
        element?.scrollTo({ left: x, top: y, behavior: 'instant' });
    }

    function showPointer(x, y, click) {
        pointer = { x, y };
        ui.cursor.style.left = x + 'px';
        ui.cursor.style.top = y + 'px';
        ui.cursor.hidden = false;
        if (!click) return;
        clickPoint = pointer;
        clickAnimation?.cancel();
        ui.click.style.left = x + 'px';
        ui.click.style.top = y + 'px';
        clickAnimation = ui.click.animate([
            { transform: 'scale(.6)', opacity: 1 },
            { transform: 'scale(1.8)', opacity: 0 },
        ], { duration: 420, easing: 'ease-out' });
    }

    function clearMedia() {
        if (media) {
            const slot = media;
            media = null;
            slot.video.pause();
            slot.controller?.destroy?.();
            slot.video.removeAttribute('src');
            slot.video.load();
        }
        ui.media.replaceChildren();
        ui.media.hidden = true;
        ui.media.classList.remove('is-fullscreen');
    }

    function syncMedia(slot) {
        if (media !== slot || slot.video.readyState < 1) return;
        const { video, position } = slot;
        if (Number.isFinite(position) && position >= 0 && position <= video.duration &&
            (slot.seek || Math.abs(video.currentTime - position) > .75)) {
            video.currentTime = position;
        }
        slot.seek = false;
        if (slot.playing && running && !loading) {
            if (!video.paused) return;
            video.play().catch(() => {
                if (media === slot && slot.playing && running) ui.video.textContent = 'Recorded video cannot play here.';
            });
        } else {
            video.pause();
        }
    }

    function showMedia(videoId, position, playing, rate, seek) {
        const source = sources.get(videoId);
        if (!source) return;
        if (media?.id !== videoId) {
            clearMedia();
            const video = document.createElement('video');
            if (exportJob) video.crossOrigin = 'anonymous';
            video.muted = true;
            video.playsInline = true;
            video.preload = 'metadata';
            const slot = { id: videoId, video, position, playing, seek: true };
            media = slot;
            ui.media.replaceChildren(video);
            ui.media.hidden = false;
            ui.media.classList.toggle('is-fullscreen', fullscreenVideo === videoId);
            video.addEventListener('loadedmetadata', () => syncMedia(slot), { once: true });
            video.addEventListener('error', () => {
                if (media === slot) ui.video.textContent = 'Recorded video source unavailable.';
            });
            if (source.hls) {
                video.dataset.manifest = source.url;
                const sourceUnavailable = () => {
                    if (media === slot) ui.video.textContent = 'Recorded video source unavailable.';
                };
                hlsController(video, sourceUnavailable, Number.isFinite(position) ? position : null).then(controller => {
                    if (media === slot) slot.controller = controller;
                    else controller.destroy?.();
                }).catch(sourceUnavailable);
            } else {
                video.src = source.url;
            }
        }

        media.position = position;
        media.playing = playing;
        media.seek ||= seek;
        if (Number.isFinite(rate) && rate > 0 && rate <= 16) media.video.playbackRate = rate;
        syncMedia(media);
    }

    function apply(event) {
        if (event.type === 'snapshot') {
            const { viewport: captured } = event.snapshot;
            setViewport(recordedViewport(captured.width, captured.height));
            showSnapshot(event.snapshot);
            if (Number.isFinite(captured.scrollX) && Number.isFinite(captured.scrollY)) {
                scrollWindow(captured.scrollX, captured.scrollY);
            }
            return;
        }
        const [a, b, c, d, e, , height] = event.payload;
        if (event.type !== 'pointer') ui.event.textContent = event.summary;
        switch (event.type) {
            case 'viewport':
                setViewport(recordedViewport(a, b));
                if (typeof c === 'number' && c > 0) pixelRatio = c;
                documentHeight = height;
                if (Number.isFinite(d) && Number.isFinite(e)) scrollWindow(d, e);
                break;
            case 'pointer':
            case 'click':
                showPointer(a, b, event.type === 'click');
                break;
            case 'scroll':
                scrollWindow(a, b);
                break;
            case 'scrollElement':
                scrollElement(a, b, c);
                break;
            case 'visibility':
                if (a === 'hidden') {
                    ui.cursor.hidden = true;
                    if (media) {
                        media.playing = false;
                        media.video.pause();
                    }
                }
                break;
            case 'videoState':
                ui.video.textContent = '';
                if (b === 'playing') showMedia(a, c, true, d, true);
                else if (media?.id === a && ['pause', 'waiting', 'seeking', 'seeked', 'ended', 'emptied'].includes(b)) {
                    showMedia(a, c, false, d, true);
                }
                break;
            case 'videoRange':
                showMedia(a, c, true);
                break;
            case 'videoSeek':
                showMedia(a, c, media?.id === a && media.playing, undefined, true);
                break;
            case 'videoFullscreen':
                fullscreenVideo = b ? a : null;
                ui.media.classList.toggle('is-fullscreen', fullscreenVideo === media?.id);
                break;
        }
    }

    function pause() {
        running = false;
        cancelAnimationFrame(animation);
        media?.video.pause();
        controls();
    }

    function exportStatus(message) {
        ui['export-status'].textContent = message;
        ui['export-status'].hidden = !message;
    }

    function drawExport(force) {
        if (!exportJob?.video) return;
        const progress = Number(clickAnimation?.currentTime) / 420;
        const click = clickPoint && progress >= 0 && progress < 1 ? { ...clickPoint, progress } : null;
        exportJob.video.draw({
            viewport,
            image: pageImage,
            scroll: useSnapshots ? { x: 0, y: 0 } : windowScroll,
            pointer: ui.cursor.hidden ? null : pointer,
            click,
            video: media?.video,
            fullscreen: fullscreenVideo === media?.id,
            scrollTrack: ui.track.hidden ? null : {
                top: parseFloat(ui.thumb.style.top) / 100,
                height: parseFloat(ui.thumb.style.height) / 100,
            },
        }, force);
    }

    async function finishExport(job, cancelled) {
        if (!job || job.finishing) return;
        job.finishing = true;
        try {
            if (!cancelled) {
                // Keep the last frame in the file even for very short recordings.
                await new Promise(resolve => setTimeout(resolve, 200));
                drawExport(true);
            }
            const file = await job.video?.stop();
            if (cancelled || job.cancelled) {
                exportStatus('Video export canceled.');
            } else if (file?.size) {
                downloadReplayVideo(file, replay.dataset.visitId);
                exportStatus('Replay video downloaded.');
            } else {
                exportStatus('The browser couldn’t create the replay video.');
            }
        } catch {
            exportStatus('The browser couldn’t create the replay video.');
        } finally {
            if (exportJob === job) exportJob = null;
            controls();
        }
    }

    function animate(now) {
        if (!running) return;
        elapsed = now - startedAt;
        while (index < recording.length && recording[index].time <= elapsed) {
            const event = recording[index++];
            if (event.type === 'route') {
                const target = validPage(event.payload[0]);
                if (target && target.href !== pageUrl) {
                    pageUrl = target.href;
                    clearMedia();
                    if (useSnapshots && activeSnapshot && validPage(activeSnapshot.pageUrl)?.href !== target.href) showSnapshot(null);
                    windowScroll = { x: 0, y: 0 };
                    documentHeight = undefined;
                    ui.track.hidden = true;
                }
            }
            if (plan?.changes.has(event)) showScene(plan.changes.get(event));
            apply(event);
        }
        const total = recording.at(-1).time;
        setTime(Math.min(elapsed, total));
        drawExport(index === recording.length);
        if (index === recording.length) {
            pause();
            ui.event.textContent = 'Replay complete.';
            if (exportJob) void finishExport(exportJob, false);
        } else {
            animation = requestAnimationFrame(animate);
        }
    }

    function resume() {
        if (media) syncMedia(media);
        startedAt = performance.now() - elapsed;
        animation = requestAnimationFrame(animate);
    }

    async function start() {
        const token = ++generation;
        cancelAnimationFrame(animation);
        running = true;
        loading = true;
        controls();
        try {
            activity ||= await getRecording();
            if (token !== generation) return;
            await prepareSnapshots();
            if (token !== generation) return;
            useSnapshots = ui.preview.checked && Boolean(snapshots?.length);
            recording = replayTimeline(activity, useSnapshots ? snapshots : []);
            if (!recording.length) {
                loading = false;
                pause();
                ui.status.textContent = 'No recorded activity or page snapshots are available.';
                if (exportJob) void finishExport(exportJob, true);
                return;
            }
            index = 0;
            elapsed = 0;
            fullscreenVideo = null;
            clearMedia();
            clickAnimation?.cancel();
            pointer = null;
            clickPoint = null;
            windowScroll = { x: 0, y: 0 };
            ui.cursor.hidden = true;
            ui.event.textContent = '';
            ui.scroll.textContent = '';
            ui.video.textContent = '';
            documentHeight = undefined;
            ui.track.hidden = true;
            ui.space.hidden = true;
            ui.readout.hidden = true;
            setTime(0);
            const firstViewport = recording.find(event => event.type === 'viewport')?.payload || [];
            pixelRatio = initialPixelRatio || firstViewport[2];
            const size = recordedViewport(replay.dataset.width, replay.dataset.height) ||
                recordedViewport(firstViewport[0], firstViewport[1]) ||
                (useSnapshots && snapshots[0].viewport);
            const startSize = size || { width: 960, height: 540 };
            setViewport(startSize);
            if (!size) ui.size.textContent = 'Viewport size unavailable';
            pageUrl = initialUrl;
            plan = useSnapshots ? null : previewPlan(startSize, pixelRatio);
            if (useSnapshots) ui.status.textContent = 'Replaying saved page snapshots.';
            else await preparePreviews();
            if (token !== generation) return;
            ui.space.hidden = false;
            ui.readout.hidden = false;
            fitViewport();
            if (useSnapshots) showSnapshot(null);
            else showScene(plan.first);
            loading = false;
            if (exportJob) {
                exportJob.video = startReplayVideo(startSize);
                const job = exportJob;
                void job.video.completed.catch(() => {
                    if (job === exportJob && !job.finishing) {
                        pause();
                        void finishExport(job, false);
                    }
                });
                exportStatus('Recording the video at replay speed…');
                drawExport(true);
            }
            controls();
            resume();
        } catch {
            if (token !== generation) return;
            loading = false;
            pause();
            if (exportJob) void finishExport(exportJob, false);
            else ui.status.textContent = 'The recorded activity couldn’t be loaded.';
        }
    }

    ui.play.addEventListener('click', () => {
        if (running) {
            pause();
        } else if (!recording?.length || index === recording.length) {
            void start();
        } else {
            running = true;
            controls();
            resume();
        }
    });
    ui.restart.addEventListener('click', () => void start());
    ui.export.addEventListener('click', () => {
        exportJob = {};
        exportStatus('Preparing replay video…');
        void start();
    });
    ui['cancel-export'].addEventListener('click', () => {
        const job = exportJob;
        if (!job) return;
        job.cancelled = true;
        generation++;
        preparing?.abort();
        loading = false;
        pause();
        void finishExport(job, true);
    });
    ui.setup.addEventListener('click', () => void updatePreviewSession('open'));
    ui.save.addEventListener('click', () => void updatePreviewSession('save'));
    ui.cancel.addEventListener('click', () => void updatePreviewSession('cancel'));
    controls();
})();
