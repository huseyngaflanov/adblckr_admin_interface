import { toDate } from './decoder.js';

export function webUrl(value, base) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value, base);
        return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
            ? url
            : null;
    } catch {
        return null;
    }
}

const videoEvents = new Set(['video', 'videoSource', 'videoState', 'videoRange', 'videoSeek', 'videoFullscreen']);
const playbackBreaks = new Set(['pause', 'ended', 'emptied']);

function playbackSource(sourceUrl) {
    const url = webUrl(sourceUrl);
    if (!url) return null;
    const type = /\.m3u8$/i.test(url.pathname) ? 'hls' : 'native';
    return { type, url: sourceUrl };
}

function watchedRange(startValue, endValue) {
    const start = seconds(startValue);
    const end = seconds(endValue);
    return start !== null && end !== null && end > start ? { start, end } : null;
}

function recordingTime(timestamp) {
    const date = typeof timestamp === 'number' ? new Date(timestamp) : toDate(timestamp);
    return date?.getTime();
}

function readTimecode({ type, videoId, fromSeconds, toSeconds, timestamp }) {
    if (typeof videoId !== 'string' || !videoId) return null;
    const recordedAt = recordingTime(timestamp);
    if (!Number.isFinite(recordedAt)) return null;
    if (type === 'videoRange') {
        const range = watchedRange(fromSeconds, toSeconds);
        return range && { ...range, videoId, type, recordedAt };
    }
    if (type === 'videoSeek') {
        const start = seconds(fromSeconds);
        const end = seconds(toSeconds);
        if (start !== null && end !== null) return { start, end, videoId, type, recordedAt };
    }
    return null;
}

export function joinVideoTimeline(summaries, chunks, visitUrl) {
    const videos = [];
    const byId = new Map();

    function findVideo(videoId) {
        if (videoId && byId.has(videoId)) return byId.get(videoId);
        const number = videos.length + 1;
        const video = { videoId, anchor: 'clip-video-' + number, title: 'Video ' + number, source: null, ranges: [], timecodes: [] };
        videos.push(video);
        if (videoId) byId.set(videoId, video);
        return video;
    }

    for (const summary of summaries) {
        const video = findVideo(typeof summary.videoId === 'string' ? summary.videoId : '');
        if (typeof summary.title === 'string' && summary.title.trim()) video.title = summary.title;
        video.pageUrl = summary.pageUrl || video.pageUrl;
        video.source = playbackSource(summary.sourceUrl) || video.source;
        for (const range of Array.isArray(summary.watchedRanges) ? summary.watchedRanges : []) {
            const normalized = watchedRange(range?.start, range?.end);
            if (normalized) video.ranges.push(normalized);
        }
    }

    const timeline = chunks.map(chunk => {
        const savedTimecodes = Array.isArray(chunk.videoTimecodes)
            ? chunk.videoTimecodes.filter(Boolean).map(readTimecode).filter(Boolean)
            : [];
        const decodedTimecodes = [];
        const breaks = [];
        const events = chunk.events.map(event => {
            const [videoId, start, end] = event.payload;
            if (!videoEvents.has(event.type) || typeof videoId !== 'string' || !videoId) return event;

            const video = findVideo(videoId);
            const range = event.type === 'videoRange' ? watchedRange(start, end) : null;
            const timestamp = event.timestampMs ?? event.timestampIso;
            if (event.type === 'videoState' && playbackBreaks.has(start)) {
                const recordedAt = recordingTime(timestamp);
                if (Number.isFinite(recordedAt)) breaks.push({ videoId, type: 'playbackBreak', recordedAt });
            }
            if (!savedTimecodes.length && (event.type === 'videoRange' || event.type === 'videoSeek')) {
                const timecode = readTimecode({
                    type: event.type,
                    videoId,
                    fromSeconds: start,
                    toSeconds: end,
                    timestamp,
                });
                if (timecode) decodedTimecodes.push(timecode);
            }
            return { ...event, video, range };
        });
        for (const timecode of savedTimecodes.length ? savedTimecodes : decodedTimecodes) {
            findVideo(timecode.videoId).timecodes.push(timecode);
        }
        for (const boundary of breaks) findVideo(boundary.videoId).timecodes.push(boundary);
        return { ...chunk, events };
    });

    for (const video of videos) {
        video.timecodes = combinePlaybackSamples(video.timecodes);
        const timedRanges = video.timecodes.filter(timecode => timecode.type === 'videoRange');
        for (const [index, range] of timedRanges.entries()) {
            range.rewatched = timedRanges.some((earlier, earlierIndex) =>
                earlierIndex < index && earlier.start < range.end && earlier.end > range.start);
        }
        video.ranges = mergeRanges(video.ranges.length ? video.ranges : timedRanges);
        if (!timedRanges.length) {
            for (const range of video.ranges) video.timecodes.push({ ...range, type: 'videoRange', recordedAt: null });
        }
    }
    identifyMainPlayers(videos, visitUrl);
    return { videos, timeline };
}

function combinePlaybackSamples(timecodes) {
    const intervals = [];
    let active;
    // The recorder writes the last played sample before its pause or ended event.
    timecodes.sort((a, b) => a.recordedAt - b.recordedAt ||
        Number(a.type === 'playbackBreak') - Number(b.type === 'playbackBreak'));
    for (const timecode of timecodes) {
        if (timecode.type !== 'videoRange') {
            active = null;
            if (timecode.type === 'videoSeek') intervals.push(timecode);
            continue;
        }
        if (active && Math.abs(timecode.start - active.end) <= 0.001 && timecode.end > active.end) {
            active.end = timecode.end;
        } else {
            active = { ...timecode };
            intervals.push(active);
        }
    }
    return intervals;
}

function identifyMainPlayers(videos, visitUrl) {
    const watchPages = new Map();
    for (const video of videos) {
        const page = webUrl(video.pageUrl) || webUrl(visitUrl);
        if (!page || !/(^|\.)xhamster\.com$/i.test(page.hostname) || !page.pathname.startsWith('/videos/')) continue;
        const key = page.pathname.replace(/\/$/, '');
        if (!watchPages.has(key)) watchPages.set(key, []);
        watchPages.get(key).push(video);
    }

    for (const recordings of watchPages.values()) {
        // AdBlockr appends a sequence number to the DOM ID of the video element.
        const playerVideos = recordings.filter(video => /^xplayer__video_\d+$/.test(video.videoId));
        const main = playerVideos.filter(video => {
            const host = webUrl(video.source?.url)?.hostname;
            return host && /(^|\.)xhcdn\.com$/i.test(host);
        });
        if (!main.length && playerVideos.length === 1) main.push(playerVideos[0]);
        if (!main.length) continue;

        for (const video of recordings) {
            video.secondary = !main.includes(video);
            if (!video.secondary && /^Video \d+$/.test(video.title)) video.title = 'Main video';
        }
    }
}

function mergeRanges(ranges) {
    const merged = [];
    for (const range of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
        const previous = merged.at(-1);
        if (previous && previous.end >= range.start) {
            previous.end = Math.max(previous.end, range.end);
        } else {
            merged.push({ start: range.start, end: range.end });
        }
    }
    return merged;
}

function seconds(value) {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

export function formatTimecode(seconds) {
    const milliseconds = Math.round(seconds * 1000);
    const total = Math.floor(milliseconds / 1000);
    const fraction = String(milliseconds % 1000).padStart(3, '0').replace(/0+$/, '');
    const minutes = Math.floor(total / 60);
    const remainder = String(total % 60).padStart(2, '0');
    return minutes + ':' + remainder + (fraction ? '.' + fraction : '');
}
