import express from 'express';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { db } from './lib/firebase.js';
import { FieldValue } from 'firebase-admin/firestore';
import { exportJson, exportUser, exportVisit } from './lib/export.js';
import { formatTimecode, joinVideoTimeline, webUrl } from './lib/video.js';
import {
    decodeChunk,
    formatSeconds,
    formatTimestamp,
    parseChunkNumber,
} from './lib/decoder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hlsScript = createRequire(import.meta.url).resolve('hls.js/dist/hls.min.js');
const app = express();
const PORT = process.env.PORT || 6969;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use('/assets', express.static(path.join(__dirname, 'public')));
app.get('/assets/hls.min.js', (_req, res) => res.sendFile(hlsScript));
app.get('/assets/hls.min.js.map', (_req, res) => res.sendFile(hlsScript + '.map'));
app.use(express.urlencoded({ extended: false, limit: '8kb' }));

app.locals.formatTimestamp = formatTimestamp;
app.locals.formatSeconds = formatSeconds;
app.locals.formatTimecode = formatTimecode;

const NAME_LIMIT = 100;

function jsonDownload(res, filename) {
    res.attachment(filename + '.json').type('application/json');
    res.set('Cache-Control', 'no-store');
}

function historyUrl(userId, filters = {}) {
    const query = new URLSearchParams({ user: userId });
    for (const key of ['q', 'mode', 'activity']) {
        if (typeof filters[key] === 'string' && filters[key]) query.set(key, filters[key]);
    }
    return '/?' + query;
}

function getBrowsingMode(privateBrowsing) {
    if (privateBrowsing === true) return 'private';
    if (privateBrowsing === false) return 'regular';
    return 'unknown';
}

function summarizeVideos(videoSummaries) {
    if (!Array.isArray(videoSummaries) || videoSummaries.length === 0) {
        return { count: 0, totalSeconds: 0 };
    }
    let totalSeconds = 0;
    for (const video of videoSummaries) {
        for (const range of Array.isArray(video?.watchedRanges) ? video.watchedRanges : []) {
            const start = Number(range?.start ?? 0);
            const end = Number(range?.end ?? 0);
            if (Number.isFinite(start) && Number.isFinite(end) && end > start) totalSeconds += end - start;
        }
    }
    return { count: videoSummaries.length, totalSeconds };
}

// Page 1: Extension Installs (users) & Visits Browser
app.get('/', async (req, res, next) => {
    try {
        const usersSnap = await db
            .collection('users')
            .orderBy('createdAt', 'desc')
            .limit(100)
            .get();

        const users = usersSnap.docs.map((doc) => ({
            id: doc.id,
            name: typeof doc.data().name === 'string' ? doc.data().name.trim() : '',
            createdAt: doc.data().createdAt || null,
        }));

        const requestedUser = typeof req.query.user === 'string' ? req.query.user : '';
        const selectedUserId = requestedUser && !requestedUser.includes('/') ? requestedUser : users[0]?.id || null;
        let selectedUser = users.find(user => user.id === selectedUserId);
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const search = q.trim().toLowerCase();
        const modeFilter = String(req.query.mode || 'all');
        const activityFilter = String(req.query.activity || 'all');

        let visits = [];
        if (selectedUserId) {
            const visitsSnap = await db
                .collection('users')
                .doc(selectedUserId)
                .collection('visits')
                .orderBy('visitedAt', 'desc')
                .limit(200)
                .get();

            visits = visitsSnap.docs
                .map((doc) => {
                    const data = doc.data();
                    const mode = getBrowsingMode(data.privateBrowsing);
                    const videoStats = summarizeVideos(data.videoSummaries);
                    return {
                        id: doc.id,
                        url: data.url || '',
                        title: data.title || '',
                        icon: webUrl(data.icon)?.href || '',
                        visitedAt: data.visitedAt || null,
                        mode,
                        viewport: data.viewport || null,
                        replayLastChunk: data.replayLastChunk || null,
                        videoStats,
                    };
                })
                .filter((v) => {
                    if (modeFilter !== 'all' && v.mode !== modeFilter) return false;
                    if (activityFilter === 'chunks' && !v.replayLastChunk) return false;
                    if (activityFilter === 'videos' && v.videoStats.count === 0) return false;
                    if (
                        search &&
                        !v.url.toLowerCase().includes(search) &&
                        !v.title.toLowerCase().includes(search)
                    ) {
                        return false;
                    }
                    return true;
                });

            if (!selectedUser) {
                const snapshot = await db.collection('users').doc(selectedUserId).get();
                const data = snapshot.data() || {};
                selectedUser = {
                    id: selectedUserId,
                    name: typeof data.name === 'string' ? data.name.trim() : '',
                    createdAt: data.createdAt || null,
                    exists: snapshot.exists,
                };
                users.push(selectedUser);
            }
        }

        res.render('index', {
            users,
            selectedUserId,
            selectedUser,
            visits,
            filters: { q, mode: modeFilter, activity: activityFilter },
            nameLimit: NAME_LIMIT,
            nameStatus: req.query.nameStatus,
        });
    } catch (err) {
        next(err);
    }
});

app.post('/users/:userId/name', async (req, res, next) => {
    const { userId } = req.params;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : null;

    if (req.get('Sec-Fetch-Site') === 'cross-site') return res.sendStatus(403);
    if (userId.includes('/')) return res.status(400).send('Invalid device ID.');
    const redirect = historyUrl(userId, req.body);
    if (name === null || name.length > NAME_LIMIT || /[\u0000-\u001f\u007f]/u.test(name)) {
        return res.redirect(303, redirect + '&nameStatus=invalid');
    }
    try {
        await db.collection('users').doc(userId).update({ name: name || FieldValue.delete() });
        res.redirect(303, redirect + '&nameStatus=saved');
    } catch (err) {
        if (err.code === 5) return res.redirect(303, redirect + '&nameStatus=missing');
        console.error(err);
        res.redirect(303, redirect + '&nameStatus=failed');
    }
});

// Page 2: Single Visit Detail, Video Summaries & Decoded Activity Chunks
app.get('/users/:userId/visits/:visitId', async (req, res, next) => {
    try {
        const { userId, visitId } = req.params;
        const visitRef = db
            .collection('users')
            .doc(userId)
            .collection('visits')
            .doc(visitId);

        const [visitSnap, chunksSnap, userSnap] = await Promise.all([
            visitRef.get(),
            visitRef.collection('chunks').get(),
            db.collection('users').doc(userId).get(),
        ]);

        if (!visitSnap.exists) {
            return res.status(404).send('Visit document not found.');
        }

        const data = visitSnap.data();
        const chunks = chunksSnap.docs
            .sort((a, b) => parseChunkNumber(a.id) - parseChunkNumber(b.id))
            .map(doc => {
                const chunk = doc.data();
                return { ...decodeChunk(doc.id, chunk), videoTimecodes: chunk.videoTimecodes };
            });

        const totalEvents = chunks.reduce((sum, c) => sum + c.events.length, 0);
        const eventTypes = [...new Set(chunks.flatMap((c) => c.events.map((e) => e.type)))];
        const summaries = Array.isArray(data.videoSummaries) ? data.videoSummaries.filter(Boolean) : [];
        const { videos, timeline } = joinVideoTimeline(summaries, chunks, data.url);
        const name = userSnap.data()?.name;

        res.render('visit', {
            userId,
            userName: (typeof name === 'string' && name.trim()) || userId,
            backUrl: historyUrl(userId, req.query),
            visit: {
                id: visitSnap.id,
                url: data.url || '',
                title: data.title || '',
                safeUrl: webUrl(data.url)?.href || '',
                icon: webUrl(data.icon)?.href || '',
                visitedAt: data.visitedAt || null,
                mode: getBrowsingMode(data.privateBrowsing),
                viewport: data.viewport || null,
                userAgent: data.userAgent || '',
                replayLastChunk: data.replayLastChunk || null,
                videos,
            },
            chunks: timeline,
            totalEvents,
            eventTypes,
        });
    } catch (err) {
        next(err);
    }
});

// Optional JSON endpoint for raw decoded chunks
app.get('/api/users/:userId/visits/:visitId/chunks', async (req, res, next) => {
    try {
        const { userId, visitId } = req.params;
        const chunksSnap = await db
            .collection('users')
            .doc(userId)
            .collection('visits')
            .doc(visitId)
            .collection('chunks')
            .get();

        const chunks = chunksSnap.docs
            .sort((a, b) => parseChunkNumber(a.id) - parseChunkNumber(b.id))
            .map((doc) => decodeChunk(doc.id, doc.data()));

        res.json({ userId, visitId, chunks });
    } catch (err) {
        next(err);
    }
});

app.get('/users/:userId/download', async (req, res) => {
    const { userId } = req.params;
    if (userId.includes('/')) return res.status(400).send('Invalid device ID.');
    const user = await db.collection('users').doc(userId).get();
    if (!user.exists) return res.status(404).send('Device not found.');

    jsonDownload(res, 'adblockr-user-' + user.id);
    if (req.method === 'HEAD') return res.end();
    await pipeline(Readable.from(exportUser(user)), res);
});

app.get('/users/:userId/visits/:visitId/download', async (req, res) => {
    const { userId, visitId } = req.params;
    if (userId.includes('/') || visitId.includes('/')) return res.status(400).send('Invalid device or visit ID.');
    const visit = await db.collection('users').doc(userId).collection('visits').doc(visitId).get();
    if (!visit.exists) return res.status(404).send('Visit not found.');
    if (req.method === 'HEAD') {
        jsonDownload(res, 'adblockr-visit-' + visit.id);
        return res.end();
    }

    const content = exportJson({ version: 1, userId, visit: await exportVisit(visit) });
    jsonDownload(res, 'adblockr-visit-' + visit.id);
    res.send(content + '\n');
});

app.use((err, _req, res, next) => {
    console.error(err);
    if (res.headersSent || res.destroyed) return next(err);
    res.status(err.status || 500).type('text').send(
        'The request could not be completed. Check the server logs and the Firestore credentials.',
    );
});

app.listen(PORT, (err) => {
    if (err) {
        console.error(`Could not start the server on port ${PORT}: ${err.message}`);
        process.exitCode = 1;
        return;
    }
    console.log(`AdBlockr Firestore Viewer running at http://localhost:${PORT}`);
});
