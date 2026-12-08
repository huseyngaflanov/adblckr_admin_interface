import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const directory = process.env.REPLAY_STATE_DIR || join(homedir(), '.adblockr-replay');

function stateFile(userId, origin) {
    const key = createHash('sha256').update(JSON.stringify([userId, origin])).digest('hex');
    return join(directory, key + '.json');
}

export async function readPreviewState(userId, origin) {
    try {
        return JSON.parse(await readFile(stateFile(userId, origin), 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }
}

export async function savePreviewState(userId, url, state) {
    const allowedCookies = state.cookies.filter(cookie => {
        const domain = cookie.domain.replace(/^\./, '').toLowerCase();
        return url.hostname === domain || url.hostname.endsWith('.' + domain);
    });
    const origins = state.origins.filter(entry => entry.origin === url.origin);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const destination = stateFile(userId, url.origin);
    const temporary = destination + '.' + randomUUID();
    try {
        await writeFile(temporary, JSON.stringify({ cookies: allowedCookies, origins }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, destination);
    } finally {
        await rm(temporary, { force: true });
    }
}
