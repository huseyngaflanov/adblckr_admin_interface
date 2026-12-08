import { DocumentReference, Timestamp } from 'firebase-admin/firestore';
import { decodeChunk, parseChunkNumber } from './decoder.js';
import { visitSnapshots } from './snapshots.js';

export function exportJson(value) {
    return JSON.stringify(value, function (key, serialized) {
        const original = this[key];
        if (original instanceof Timestamp) {
            const second = new Date(original.seconds * 1000).toISOString();
            const fraction = String(original.nanoseconds).padStart(9, '0');
            return second.replace(/\.\d{3}Z$/, '.' + fraction + 'Z');
        }
        if (Buffer.isBuffer(original)) {
            return { encoding: 'base64', data: original.toString('base64') };
        }
        if (original instanceof DocumentReference) return { documentPath: original.path };
        if (typeof original === 'number' && !Number.isFinite(original)) {
            return { type: 'number', value: String(original) };
        }
        return serialized;
    });
}

export async function exportVisit(visit) {
    const [snapshot, snapshots] = await Promise.all([
        visit.ref.collection('chunks').get(),
        visitSnapshots(visit),
    ]);
    const chunks = snapshot.docs
        .sort((a, b) => parseChunkNumber(a.id) - parseChunkNumber(b.id))
        .map(chunk => {
            const data = chunk.data();
            return { id: chunk.id, data, activity: decodeChunk(chunk.id, data) };
        });
    return { id: visit.id, data: visit.data(), chunks, snapshots };
}

export async function* exportUser(user) {
    const header = exportJson({ version: 1, user: { id: user.id, data: user.data() } });
    yield header.slice(0, -1) + ',"visits":[\n';
    let separator = '';
    for await (const visit of user.ref.collection('visits').stream()) {
        yield separator + exportJson(await exportVisit(visit));
        separator = ',\n';
    }
    yield '\n]}\n';
}
