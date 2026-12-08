import { access, copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultDirectory = fileURLToPath(new URL('../../../Swift/AdBlockr/AdBlockr%20Extension/Resources/', import.meta.url));
const rulesets = [
    { id: 'easylist', enabled: true, path: 'easylist-rules.json' },
    { id: 'video_preroll', enabled: true, path: 'video-preroll-rules.json' },
    { id: 'vast_ads', enabled: true, path: 'vast-ad-rules.json' },
];

export async function preparePreviewAdBlocker() {
    const configured = process.env.ADBLOCK_RULES_DIR;
    const source = configured || defaultDirectory;
    try {
        await access(source);
    } catch (error) {
        if (!configured && error.code === 'ENOENT') return null;
        throw new Error('The AdBlockr rules folder is unavailable.', { cause: error });
    }

    const directory = await mkdtemp(join(tmpdir(), 'abi-adblock-'));
    const dispose = () => rm(directory, { recursive: true, force: true });
    try {
        const manifest = {
            manifest_version: 3,
            name: 'AdBlockr Replay Rules',
            version: '1.0',
            permissions: ['declarativeNetRequest'],
            host_permissions: ['http://*/*', 'https://*/*'],
            declarative_net_request: { rule_resources: rulesets },
        };
        const files = [...rulesets.map(rule => rule.path), 'EasyList-NOTICE.txt'];
        await Promise.all([
            ...files.map(file => copyFile(join(source, file), join(directory, file))),
            writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)),
        ]);
        return { directory, dispose };
    } catch (error) {
        await dispose();
        throw new Error('Could not load the AdBlockr rules and EasyList notice.', { cause: error });
    }
}
