import { lookup } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { chromium, devices } from 'playwright';
import ipaddr from 'ipaddr.js';
import { webUrl } from './video.js';
import { preparePreviewAdBlocker } from './preview-adblock.js';

function publicProxy() {
    const resolved = new Map();
    const sockets = new Set();

    function resolve(hostname) {
        const host = hostname.replace(/^\[|\]$/g, '');
        if (!resolved.has(host)) {
            resolved.set(host, lookup(host, { all: true }).then(addresses => {
                const publicAddress = addresses.find(({ address }) => ipaddr.process(address).range() === 'unicast');
                if (!publicAddress) throw new Error('No public address');
                return publicAddress.address;
            }));
        }
        return resolved.get(host);
    }

    const proxy = createServer(async (incoming, outgoing) => {
        try {
            const url = webUrl(incoming.url);
            if (!url || url.protocol !== 'http:' || url.port || !['GET', 'HEAD'].includes(incoming.method)) {
                outgoing.writeHead(403).end();
                return;
            }
            const address = await resolve(url.hostname);
            if (outgoing.destroyed) return;
            const upstream = request({
                hostname: address,
                method: incoming.method,
                path: url.pathname + url.search,
                headers: { ...incoming.headers, host: url.host, connection: 'close' },
                timeout: 12000,
            }, response => {
                outgoing.writeHead(response.statusCode, response.headers);
                response.pipe(outgoing);
            });
            outgoing.on('close', () => upstream.destroy());
            upstream.on('error', () => outgoing.destroy());
            upstream.on('timeout', () => upstream.destroy());
            upstream.end();
        } catch {
            if (!outgoing.destroyed) outgoing.writeHead(502).end();
        }
    });

    proxy.on('connection', socket => {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
    });
    proxy.on('connect', async (incoming, client, head) => {
        try {
            const url = webUrl('https://' + incoming.url);
            if (!url || !incoming.url.endsWith(':443') || url.port || url.pathname !== '/' || url.search || url.hash) {
                client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
                return;
            }
            const address = await resolve(url.hostname);
            if (client.destroyed) return;
            const upstream = connect({ host: address, port: 443, timeout: 15000 });
            client.on('close', () => upstream.destroy());
            upstream.on('error', () => client.destroy());
            upstream.on('close', () => client.destroy());
            upstream.on('timeout', () => upstream.destroy());
            upstream.on('connect', () => {
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head.length) upstream.write(head);
                client.pipe(upstream).pipe(client);
            });
        } catch {
            client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
    });

    return {
        async start() {
            await new Promise((resolve, reject) => {
                proxy.once('error', reject);
                proxy.listen(0, '127.0.0.1', resolve);
            });
            return 'http://127.0.0.1:' + proxy.address().port;
        },
        close() {
            proxy.close();
            for (const socket of sockets) socket.destroy();
        },
    };
}

const previewResources = new Set(['document', 'stylesheet', 'script', 'image', 'font', 'xhr', 'fetch']);
const phoneProfile = devices['iPhone 15 Pro Max'];

export function previewDevice(userAgent, pixelRatio, recordedTouch, recordedViewport) {
    const agent = typeof userAgent === 'string' && userAgent.trim() && !/[\r\n]/.test(userAgent)
        ? userAgent
        : undefined;
    const touch = recordedTouch === true;
    const namedMobile = /\b(?:Android|iPhone|iPad|iPod|Mobile|Windows Phone|BlackBerry|IEMobile)\b/i.test(agent || '');
    const { width, height } = recordedViewport || {};
    const shortEdge = Math.min(width, height);
    const longEdge = Math.max(width, height);
    const phoneSized = shortEdge >= 280 && shortEdge <= 480 && longEdge >= 600;
    const usePhoneProfile = phoneSized && !namedMobile;
    // iPadOS can use a desktop Mac user agent while still reporting touch input.
    const isMobile = namedMobile || usePhoneProfile || (touch && /\bMacintosh\b/i.test(agent || ''));
    const deviceScaleFactor = typeof pixelRatio === 'number' && pixelRatio >= 0.25 && pixelRatio <= 8
        ? pixelRatio
        : usePhoneProfile ? phoneProfile.deviceScaleFactor : undefined;
    return { userAgent: usePhoneProfile ? phoneProfile.userAgent : agent, isMobile, hasTouch: isMobile || touch, deviceScaleFactor };
}

export async function openPreviewBrowser(url, viewport, { interactive = false, storageState, signal, device, snapshot = false } = {}) {
    const service = publicProxy();
    let browser;
    let context;
    let blocker;
    let released;
    let closing;
    function release() {
        if (!released) {
            signal?.removeEventListener('abort', abort);
            service.close();
            released = blocker?.dispose() || Promise.resolve();
        }
        return released;
    }
    function close() {
        closing ||= (async () => {
            try {
                if (browser) await browser.close();
                else await context?.close();
            } finally {
                await release();
            }
        })();
        return closing;
    }
    const abort = () => { void close().catch(() => {}); };
    try {
        signal?.throwIfAborted();
        blocker = await preparePreviewAdBlocker();
        const launch = {
            headless: !interactive,
            executablePath: (interactive ? process.env.REPLAY_INTERACTIVE_CHROMIUM_PATH : process.env.REPLAY_CHROMIUM_PATH) || undefined,
            chromiumSandbox: true,
            proxy: { server: await service.start(), bypass: '<-loopback>' },
            args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
            timeout: 8000,
        };
        const settings = {
            ...device,
            viewport,
            javaScriptEnabled: !snapshot,
            serviceWorkers: 'block',
            acceptDownloads: false,
        };
        if (blocker) {
            // Chromium loads declarative extension rules only in a persistent context.
            // The empty profile path gives each preview its own temporary profile.
            launch.args.push('--disable-extensions-except=' + blocker.directory, '--load-extension=' + blocker.directory);
            context = await chromium.launchPersistentContext('', { ...launch, ...settings, channel: 'chromium' });
            if (storageState) await context.setStorageState(storageState);
        } else {
            browser = await chromium.launch(launch);
            context = await browser.newContext({ ...settings, storageState });
        }
        context.once('close', () => { void release().catch(console.error); });
        signal?.throwIfAborted();
        signal?.addEventListener('abort', abort, { once: true });
        let requests = 0;
        await context.route('**/*', route => {
            const request = route.request();
            const target = webUrl(request.url());
            const resource = request.resourceType();
            if (!target || target.port || !previewResources.has(resource)) return route.abort();
            if (snapshot && resource !== 'image') return route.abort();
            if (!interactive && (!['GET', 'HEAD'].includes(request.method()) || ++requests > 300)) return route.abort();
            return route.continue();
        });
        await context.routeWebSocket('**/*', socket => socket.close());
        const page = context.pages()[0] || await context.newPage();
        function resetRequests() { requests = 0; }
        async function navigate(target) {
            resetRequests();
            const result = await page.goto(target.href, { waitUntil: interactive ? 'domcontentloaded' : 'load', timeout: 12000 });
            // A visible window lets the operator respond to site prompts.
            if (!interactive && !result?.ok()) throw new Error('Page could not be loaded');
        }
        if (url) await navigate(url);
        return { page, context, close, navigate, resetRequests };
    } catch (error) {
        signal?.removeEventListener('abort', abort);
        await close();
        throw error;
    }
}

function snapshotFrame(html) {
    const policy = "default-src 'none'; img-src http: https:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
    const document = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + html;
    const srcdoc = document.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return '<!doctype html><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;overflow:hidden}iframe{display:block}</style>' +
        '<iframe sandbox="" referrerpolicy="no-referrer" srcdoc="' + srcdoc + '"></iframe>';
}

export async function* captureSnapshots(snapshots, signal) {
    if (!snapshots.length) return;
    const initial = snapshots[0].viewport;
    const session = await openPreviewBrowser(null, { width: initial.width, height: initial.height }, { signal, snapshot: true });
    const { page } = session;
    try {
        for (const { html, ...metadata } of snapshots) {
            signal?.throwIfAborted();
            const { width, height } = metadata.viewport;
            try {
                session.resetRequests();
                await page.setViewportSize({ width, height });
                const documentUrl = 'data:text/html;base64,' + Buffer.from(snapshotFrame(html)).toString('base64');
                await page.goto(documentUrl, { waitUntil: 'domcontentloaded', timeout: 5000 });
                await page.waitForLoadState('load', { timeout: 2500 }).catch(error => {
                    if (error.name !== 'TimeoutError') throw error;
                });
                const image = await page.screenshot({ type: 'jpeg', quality: 78, scale: 'css', timeout: 5000 });
                yield { ...metadata, image: image.toString('base64') };
            } catch (error) {
                signal?.throwIfAborted();
                if (page.isClosed()) throw error;
            }
        }
    } finally {
        await session.close();
    }
}

async function screenshot(page, viewport) {
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    const height = Math.max(viewport.height, Math.min(pageHeight, 12000, Math.floor(12000000 / viewport.width)));
    return page.screenshot({
        fullPage: true,
        clip: { x: 0, y: 0, width: viewport.width, height },
        type: 'jpeg',
        quality: 78,
        scale: 'css',
        animations: 'disabled',
        timeout: 5000,
    });
}

export async function capturePage(url, viewport, signal, storageState, device) {
    const session = await openPreviewBrowser(url, viewport, { signal, storageState, device });
    try {
        return await screenshot(session.page, viewport);
    } finally {
        await session.close();
    }
}

export async function* capturePages(scenes, signal, storageState, device) {
    const session = await openPreviewBrowser(null, scenes[0].viewport, { signal, storageState, device });
    const { page, context } = session;
    let previousUrl;
    let metrics;
    try {
        for (const [index, { target, viewport, pixelRatio }] of scenes.entries()) {
            signal?.throwIfAborted();
            let image;
            try {
                const previous = page.viewportSize();
                if (previous.width !== viewport.width || previous.height !== viewport.height) {
                    await page.setViewportSize(viewport);
                }
                const deviceScaleFactor = pixelRatio || device.deviceScaleFactor || 1;
                if (deviceScaleFactor !== (device.deviceScaleFactor || 1) || metrics) {
                    metrics ||= await context.newCDPSession(page);
                    await metrics.send('Emulation.setDeviceMetricsOverride', {
                        ...viewport, deviceScaleFactor, mobile: device.isMobile,
                    });
                }
                if (previousUrl !== target.href) {
                    previousUrl = undefined;
                    await session.navigate(target);
                    previousUrl = target.href;
                }
                image = await screenshot(page, viewport);
            } catch (error) {
                signal?.throwIfAborted();
                if (page.isClosed()) throw error;
            }
            yield { index, image: image?.toString('base64') || null };
        }
    } finally {
        await session.close();
    }
}
