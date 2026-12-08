function canExportReplayVideo() {
    return typeof MediaRecorder === 'function' && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

function startReplayVideo(viewport) {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1920 / Math.max(viewport.width, viewport.height));
    canvas.width = Math.max(2, Math.round(viewport.width * scale / 2) * 2);
    canvas.height = Math.max(2, Math.round(viewport.height * scale / 2) * 2);
    const drawing = canvas.getContext('2d');
    const stream = canvas.captureStream(30);
    const mediaProbe = document.createElement('canvas');
    mediaProbe.width = mediaProbe.height = 1;
    const probe = mediaProbe.getContext('2d', { willReadFrequently: true });
    const readable = new WeakMap();
    const chunks = [];
    const formats = ['video/mp4;codecs=avc1.42001f', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm'];
    let recorder;
    try {
        const mimeType = formats.find(type => MediaRecorder.isTypeSupported(type));
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2500000 });
    } catch (error) {
        stream.getTracks().forEach(track => track.stop());
        throw error;
    }

    const completed = new Promise((resolve, reject) => {
        recorder.addEventListener('dataavailable', event => {
            if (event.data.size) chunks.push(event.data);
        });
        recorder.addEventListener('error', event => reject(event.error), { once: true });
        recorder.addEventListener('stop', () => {
            const type = recorder.mimeType.split(';')[0];
            resolve(new Blob(chunks, { type }));
        }, { once: true });
    });
    // Recording can fail before the UI reaches the end of the replay.
    void completed.catch(() => {});
    try {
        recorder.start(1000);
    } catch (error) {
        stream.getTracks().forEach(track => track.stop());
        throw error;
    }

    function canDraw(video) {
        if (!video || video.readyState < 2 || !video.videoWidth) return false;
        if (!readable.has(video)) {
            try {
                probe.drawImage(video, 0, 0, 1, 1);
                probe.getImageData(0, 0, 1, 1);
                readable.set(video, true);
            } catch {
                readable.set(video, false);
                // Reset the probe so an unrelated clip can still be checked.
                mediaProbe.width = 1;
            }
        }
        return readable.get(video);
    }

    function drawVideo(video, width, height, fullscreen) {
        const inset = fullscreen ? 0 : 12;
        const boxWidth = fullscreen ? width : Math.min(width * .36, 360);
        const boxHeight = fullscreen ? height : boxWidth * 9 / 16;
        const left = width - boxWidth - inset;
        const top = height - boxHeight - inset;
        drawing.fillStyle = '#17151d';
        drawing.fillRect(left, top, boxWidth, boxHeight);
        if (!canDraw(video)) return;
        const scale = Math.min(boxWidth / video.videoWidth, boxHeight / video.videoHeight);
        const w = video.videoWidth * scale;
        const h = video.videoHeight * scale;
        drawing.drawImage(video, left + (boxWidth - w) / 2, top + (boxHeight - h) / 2, w, h);
    }

    function circle(position, radius, color, outline, width) {
        drawing.beginPath();
        drawing.arc(position.x, position.y, radius, 0, Math.PI * 2);
        if (color) {
            drawing.fillStyle = color;
            drawing.fill();
        }
        drawing.strokeStyle = outline;
        drawing.lineWidth = width;
        drawing.stroke();
    }

    let drawnAt = -Infinity;
    function draw(scene, force = false) {
        const now = performance.now();
        if (!force && now - drawnAt < 1000 / 30 - 2) return;
        drawnAt = now;
        const { width, height } = scene.viewport;
        const fit = Math.min(canvas.width / width, canvas.height / height);
        drawing.fillStyle = '#211d32';
        drawing.fillRect(0, 0, canvas.width, canvas.height);
        drawing.save();
        drawing.translate((canvas.width - width * fit) / 2, (canvas.height - height * fit) / 2);
        drawing.scale(fit, fit);
        drawing.beginPath();
        drawing.rect(0, 0, width, height);
        drawing.clip();

        drawing.fillStyle = '#faf9fd';
        drawing.fillRect(0, 0, width, height);
        if (scene.image) {
            const scrollY = Math.max(0, Math.min(scene.scroll.y, scene.image.naturalHeight - height));
            drawing.drawImage(scene.image, -scene.scroll.x, -scrollY);
        }

        if (scene.video) drawVideo(scene.video, width, height, scene.fullscreen);
        if (scene.scrollTrack) {
            drawing.fillStyle = '#5946bd';
            drawing.fillRect(width - 8, 8 + scene.scrollTrack.top * (height - 16),
                4, scene.scrollTrack.height * (height - 16));
        }
        if (scene.pointer) circle(scene.pointer, 7, '#5946bd', 'white', 2);
        if (scene.click) {
            drawing.globalAlpha = 1 - scene.click.progress;
            circle(scene.click, 8 + 17 * scene.click.progress, null, '#da3756', 3);
        }
        drawing.restore();
    }

    async function stop() {
        if (recorder.state !== 'inactive') recorder.stop();
        try {
            return await completed;
        } finally {
            stream.getTracks().forEach(track => track.stop());
        }
    }

    return { draw, stop, completed };
}

function downloadReplayVideo(blob, visitId) {
    const url = URL.createObjectURL(blob);
    const filename = 'adblockr-replay-' + (visitId.replace(/[^\w-]/g, '_') || 'visit');
    const link = document.createElement('a');
    link.href = url;
    link.download = filename + (blob.type === 'video/mp4' ? '.mp4' : '.webm');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}
