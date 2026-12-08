import { gunzipSync } from 'node:zlib';

export function parseChunkNumber(chunkId) {
    const match = String(chunkId).match(/(\d+)$/);
    return match ? Number.parseInt(match[1], 10) : 0;
}

export function toDate(value) {
    if (!value) return null;
    if (typeof value.toDate === 'function') return value.toDate();
    if (value instanceof Date) return value;
    if (typeof value === 'number') return new Date(value);
    const parsed = Date.parse(String(value));
    return Number.isNaN(parsed) ? null : new Date(parsed);
}

export function formatTimestamp(value) {
    const date = toDate(value);
    if (!date) return '—';
    return date.toISOString().replace('T', ' ').replace('Z', ' UTC');
}

export function formatSeconds(sec) {
    if (typeof sec !== 'number' || Number.isNaN(sec)) return '0.0s';
    const mins = Math.floor(sec / 60);
    const rem = (sec % 60).toFixed(1);
    return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
}

function describeEvent(type, payload) {
    switch (type) {
        case 'viewport': {
            const [w, h, dpr, sx, sy, dw, dh] = payload;
            return `Viewport ${w}×${h} @${dpr}x · scroll (${sx}, ${sy}) · doc ${dw}×${dh}`;
        }
        case 'pointer':
        case 'click': {
            const [x, y, pointerType] = payload;
            return `${type === 'click' ? 'Click' : 'Pointer'} at (${x}, ${y})${pointerType ? ` [${pointerType}]` : ''}`;
        }
        case 'scroll': {
            const [sx, sy] = payload;
            return `Window scroll to (${sx}, ${sy})`;
        }
        case 'scrollElement': {
            const [path, left, top] = payload;
            return `Element [${Array.isArray(path) ? path.join(',') : path}] scroll (${left}, ${top})`;
        }
        case 'route': {
            return `SPA route change → ${payload[0]}`;
        }
        case 'visibility': {
            return `Page visibility → ${payload[0]}`;
        }
        case 'video': {
            const [videoId, path, vw, vh] = payload;
            return `Video "${videoId}" registered (${vw}×${vh}) at [${Array.isArray(path) ? path.join(',') : path}]`;
        }
        case 'videoState': {
            const [videoId, state, pos, rate] = payload;
            return `Video "${videoId}" ${state} at ${formatSeconds(pos)} (${rate}x)`;
        }
        case 'videoSource':
            return `Video "${payload[0]}" source selected`;
        case 'videoRange': {
            const [videoId, start, end] = payload;
            return `Video "${videoId}" played ${formatSeconds(start)} → ${formatSeconds(end)}`;
        }
        case 'videoSeek': {
            const [videoId, from, to, delta] = payload;
            const dir = delta >= 0 ? `+${delta.toFixed(1)}s` : `${delta.toFixed(1)}s`;
            return `Video "${videoId}" seek ${formatSeconds(from)} → ${formatSeconds(to)} (${dir})`;
        }
        case 'videoFullscreen': {
            const [videoId, isFs, pos] = payload;
            const posText = pos !== null && pos !== undefined ? ` at ${formatSeconds(pos)}` : '';
            return `Video "${videoId}" ${isFs ? 'entered' : 'exited'} fullscreen${posText}`;
        }
        default:
            return JSON.stringify(payload);
    }
}

export function decodeChunk(chunkId, data) {
    const chunkNumber = parseChunkNumber(chunkId);
    const startTime = Number(data.startTime || 0);
    const encoding = data.encoding || 'json-v1';

    try {
        let rawJson;
        if (encoding === 'gzip-json-v1') {
            const buffer = Buffer.isBuffer(data.events)
                ? data.events
                : Buffer.from(data.events);
            rawJson = gunzipSync(buffer).toString('utf8');
        } else if (encoding === 'json-v1') {
            rawJson = typeof data.events === 'string'
                ? data.events
                : Buffer.from(data.events).toString('utf8');
        } else {
            throw new Error(`Unsupported encoding: ${encoding}`);
        }

        const rows = JSON.parse(rawJson);
        const events = Array.isArray(rows)
            ? rows.map((row, index) => {
                const [offsetMs = 0, type = 'unknown', ...payload] = row;
                const timestampMs = startTime + Number(offsetMs);
                return {
                    index,
                    offsetMs: Number(offsetMs),
                    timestampMs,
                    timestampIso: new Date(timestampMs).toISOString(),
                    type,
                    payload,
                    summary: describeEvent(type, payload),
                };
            })
            : [];

        return {
            id: chunkId,
            chunkNumber,
            startTime,
            startTimeIso: startTime ? new Date(startTime).toISOString() : '—',
            privateBrowsing: data.privateBrowsing ?? null,
            encoding,
            events,
            error: null,
        };
    } catch (err) {
        return {
            id: chunkId,
            chunkNumber,
            startTime,
            startTimeIso: startTime ? new Date(startTime).toISOString() : '—',
            privateBrowsing: data.privateBrowsing ?? null,
            encoding,
            events: [],
            error: err.message,
        };
    }
}
