import { gunzipSync } from 'node:zlib';
import { toDate } from './decoder.js';

export async function visitSnapshots(visit) {
    const { recordViewportSnapshots, privateBrowsing } = visit.data();
    if (recordViewportSnapshots !== true || typeof privateBrowsing !== 'boolean') return [];
    const snapshot = await visit.ref.collection('snapshots').get();
    return snapshot.docs
        .map(doc => ({ id: doc.id, data: doc.data() }))
        .filter(entry => entry.data.privateBrowsing === privateBrowsing)
        .sort((a, b) => (toDate(a.data.capturedAt)?.getTime() || 0) -
            (toDate(b.data.capturedAt)?.getTime() || 0) || a.id.localeCompare(b.id));
}

export function decodeSnapshot({ id, data }) {
    const capturedAt = toDate(data.capturedAt)?.getTime();
    const { width, height, scrollX, scrollY } = data.viewport || {};
    if (!Number.isFinite(capturedAt) || !Number.isInteger(width) || !Number.isInteger(height) ||
        width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 12000000) return null;
    try {
        let html;
        if (data.encoding === 'gzip-html-v1' && (Buffer.isBuffer(data.html) || data.html instanceof Uint8Array)) {
            html = gunzipSync(data.html, { maxOutputLength: 2 * 1024 * 1024 }).toString('utf8');
        } else if (data.encoding === 'html-v1' && typeof data.html === 'string') {
            html = data.html;
        }
        if (!html) return null;
        return { id, capturedAt, pageUrl: data.pageUrl || '', viewport: { width, height, scrollX, scrollY }, html };
    } catch {
        return null;
    }
}
