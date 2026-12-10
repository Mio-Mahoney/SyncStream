import {
	expect,
	type Browser,
	type BrowserContext,
	type Page,
	type TestInfo
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { appPath } from './base';
import type { StrategyName } from '../../src/lib/rendezvous/transport';
import {
	CODE_ALPHABET,
	CODE_LENGTH,
	SECRET_LENGTH,
	roomFromLink,
	roomHash,
	type RoomRef
} from '../../src/lib/rendezvous/codes';

/** A room nobody has opened: a fresh code and a fresh key, both in the room alphabet. */
export function freshRoom(): RoomRef {
	const draw = (n: number) =>
		Array.from({ length: n }, () => CODE_ALPHABET[Math.floor(Math.random() * 32)]).join('');
	return { code: draw(CODE_LENGTH), secret: draw(SECRET_LENGTH) };
}

export const guestPath = (room: RoomRef, opts?: StrategyOptions, query = 'debug=1') =>
	appPath(`/room/${room.code}?${query}&${strategyParam(opts)}${roomHash(room.secret)}`);

export const hostPath = (room: RoomRef, opts?: StrategyOptions, query = 'debug=1') =>
	appPath(`/room/${room.code}?create=1&${query}&${strategyParam(opts)}${roomHash(room.secret)}`);

const here = dirname(fileURLToPath(import.meta.url));
export const fixture = (name: string) => join(here, '..', 'fixtures', name);

/**
 * Which rendezvous strategy a helper-opened room signals over. 'local' by
 * default: the localhost relay (local-relay.ts) carries the same trystero
 * signaling without depending on public relays. rendezvous.spec.ts passes
 * 'nostr' to walk the public ladder.
 */
export type StrategyOptions = { strategy?: StrategyName };

const strategyParam = (opts?: StrategyOptions) => `s=${opts?.strategy ?? 'local'}`;

export type Snapshot = {
	role: 'host' | 'guest' | null;
	room: string | null;
	strategy: string | null;
	iceState: string;
	candidateType: string;
	throughputBps: number;
	bufferedAhead: number;
	rtt: number;
	clockOffset: number;
	drift: number;
	rung: number | null;
	soundtrack: number | null;
	bandwidthEstimate: number;
	availableRungs: number[];
	segmentQueue: number;
	playing: boolean;
	mediaTime: number;
	tier: string | null;
	waitingOn: string[];
	peers: {
		peerId: string;
		name: string;
		role: string;
		bufferedAhead: number;
		atEnd: boolean;
		rung: number | null;
		candidateType: string;
		cannotPlay: boolean;
	}[];
	ttff: number | null;
	stalls: number;
	timings: Record<string, number>;
	fetchTrace: string[];
	mesh: {
		cacheBytes: number;
		cacheKeys: number;
		fromPeers: number;
		fromHost: number;
		uploaded: number;
		uploadedTo: Record<string, number>;
		fallbacks: number;
		prefetched: number;
	} | null;
};

/** Reads the app's `window.__syncstream` instrumentation, the oracle the suite asserts against. */
export const snapshot = (page: Page): Promise<Snapshot> =>
	page.evaluate(() => window.__syncstream!.snapshot() as unknown as Snapshot);

/** Polls `fn` until `pred` holds or the deadline passes. Used in place of sleeps. */
export async function until<T>(
	fn: () => Promise<T>,
	pred: (v: T) => boolean,
	opts: { timeout?: number; interval?: number; what?: string } = {}
): Promise<T> {
	const timeout = opts.timeout ?? 30_000;
	const interval = opts.interval ?? 100;
	const deadline = Date.now() + timeout;
	let last: T | undefined;
	let lastErr: unknown;
	for (;;) {
		// `fn` may throw and polling continues: a snapshot taken after goto() but
		// before the app mounts hits an undefined `window.__syncstream`. A throw
		// that never stops still fails at the deadline, with its own message.
		try {
			last = await fn();
			lastErr = undefined;
			if (pred(last)) return last;
		} catch (err) {
			lastErr = err;
		}
		if (Date.now() > deadline) {
			const detail = lastErr
				? `last error=${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
				: `last=${JSON.stringify(last)?.slice(0, 400)}`;
			throw new Error(
				`timed out after ${timeout}ms waiting for ${opts.what ?? 'condition'}; ${detail}`
			);
		}
		await new Promise((r) => setTimeout(r, interval));
	}
}

/** Throttles through the app's own instrumentation. Bits per second, null to lift. */
export const throttle = (page: Page, bitsPerSec: number | null) =>
	page.evaluate((bps) => window.__syncstream!.throttle(bps), bitsPerSec);

export const videoTime = (page: Page) =>
	page.evaluate(() => {
		const v = document.querySelector('video') as HTMLVideoElement | null;
		return v ? v.currentTime : -1;
	});

/**
 * Seeks through the room's own control and returns the milliseconds until the
 * seek has landed: the element no longer seeking, with a decodable frame at the
 * target. `currentTime` reaching the target only measures the assignment.
 *
 * `seeker` works the control and `on` is where the landing is measured
 * (default: the seeker). Only the host may scrub.
 */
export async function landedSeek(
	seeker: Page,
	target: number,
	{ on = seeker, timeout = 30_000 }: { on?: Page; timeout?: number } = {}
): Promise<number> {
	const started = Date.now();
	await seeker.getByTestId('seek').fill(String(target));
	await seeker.getByTestId('seek').dispatchEvent('change');
	await until(
		() =>
			on.evaluate(() => {
				const v = document.querySelector('video') as HTMLVideoElement;
				return { time: v.currentTime, seeking: v.seeking, readyState: v.readyState };
			}),
		(v) => !v.seeking && v.readyState >= 2 && Math.abs(v.time - target) < 2,
		{ what: `a landed seek to ${target}s`, timeout }
	);
	return Date.now() - started;
}

/**
 * Resident set size, in MB, of each renderer process of the test browser, read
 * from `ps`: the JS heap misses ArrayBuffer backing stores and workers, where
 * the media bytes live. The pids come from the browser over CDP, so another
 * Chromium on the machine is not counted. Host and guest in separate contexts
 * get separate renderers, so the largest one is the heavier side.
 */
export async function rendererRssMb(browser: Browser): Promise<number[]> {
	const cdp = await browser.newBrowserCDPSession();
	try {
		const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as {
			processInfo: { type: string; id: number }[];
		};
		const pids = processInfo.filter((p) => p.type === 'renderer').map((p) => p.id);
		if (pids.length === 0) return [];
		const out = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' });
		return out
			.split('\n')
			.map((l) => Number(l.trim()))
			.filter((kb) => Number.isFinite(kb) && kb > 0)
			.map((kb) => kb / 1024);
	} finally {
		await cdp.detach().catch(() => {});
	}
}

/** Samples renderer RSS on an interval and keeps the peak, until stopped. */
export function peakRss(browser: Browser, intervalMs = 500) {
	let peak = 0;
	let stopped = false;
	// The two largest renderers at the moment of the peak, so each side is read.
	let top: number[] = [];
	const sample = async () => {
		const sizes = (await rendererRssMb(browser).catch(() => [] as number[])).sort((a, b) => b - a);
		if (sizes.length && sizes[0] > peak) {
			peak = sizes[0];
			top = sizes.slice(0, 2);
		}
	};
	const loop = (async () => {
		while (!stopped) {
			await sample();
			await new Promise((r) => setTimeout(r, intervalMs));
		}
	})();
	return {
		async stop(): Promise<{ peak: number; top: number[] }> {
			stopped = true;
			await loop;
			await sample();
			return { peak, top };
		}
	};
}

/** End-of-film state of the page's video. File and MSE durations can differ slightly. */
export const videoEndState = (page: Page) =>
	page.evaluate(() => {
		const video = document.querySelector('video')!;
		return {
			ended: video.ended,
			paused: video.paused,
			currentTime: video.currentTime,
			duration: video.duration,
			bufferedEnd: video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0
		};
	});

/**
 * Waits for both viewers to finish with the barrier clear. With `uninterrupted`
 * any hold along the way fails. The host's natural end can pause a guest just
 * shy of its own MSE duration, so a guest paused within 250ms of it counts as
 * finished.
 */
export async function expectFilmEnd(
	page: Page,
	guest: Page,
	testInfo: TestInfo,
	uninterrupted: boolean
) {
	const last = await until(
		async () => {
			const [host, hostVideo, guestVideo] = await Promise.all([
				snapshot(page),
				videoEndState(page),
				videoEndState(guest)
			]);
			return {
				playing: host.playing,
				waitingOn: host.waitingOn,
				hostVideo,
				guestVideo,
				guestFinished:
					guestVideo.ended ||
					(guestVideo.paused && guestVideo.currentTime >= guestVideo.duration - 0.25)
			};
		},
		(s) =>
			(uninterrupted && s.waitingOn.length > 0) ||
			(s.hostVideo.ended && s.guestFinished && s.waitingOn.length === 0),
		{ what: 'both viewers to finish without a stuck readiness barrier', timeout: 75_000 }
	);
	await testInfo.attach('end-state', {
		body: JSON.stringify(last, null, 2),
		contentType: 'application/json'
	});
	expect(last.waitingOn, `the film must finish without waiting: ${JSON.stringify(last)}`).toEqual(
		[]
	);
	expect(last.hostVideo.ended).toBe(true);
	expect(last.guestFinished).toBe(true);
	await expect(guest.getByTestId('waiting')).toBeHidden();
}

/**
 * Opens a room as host and stops at the picker, with no file chosen. Returns
 * the code and key read off the invite link the panel shows.
 */
export async function openRoom(page: Page, opts?: StrategyOptions) {
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	// The landing page forwards a valid `?s=` onto the room URL it mints.
	await page.goto(appPath(`/?debug=1&${strategyParam(opts)}`));
	await page.getByText('Create room').click();

	// The code renders straight from the URL, before rendezvous confirms, and a
	// collision may still replace it. The file picker only exists once the room
	// is announced, so wait on that before reading the code.
	await expect(page.getByTestId('file-input')).toBeAttached({ timeout: 45_000 });
	const code = (await page.getByTestId('room-code').textContent())!.trim();
	const link = await page.getByTestId('invite-link').inputValue();
	const room = roomFromLink(link);
	if (!room) throw new Error(`the invite panel shows a link with no room in it: ${link}`);
	if (room.code !== code) throw new Error(`invite link names ${room.code}, header says ${code}`);
	return { code, secret: room.secret, link, errors };
}

/** Opens a room as host and picks a fixture. */
export async function openHost(page: Page, file: string, opts?: StrategyOptions) {
	const opened = await openRoom(page, opts);
	await page.getByTestId('file-input').setInputFiles(fixture(file));
	return opened;
}

/**
 * Drags a file onto the page and drops it. Playwright has no drag-from-desktop
 * API, so the DataTransfer is built in the page and handed to real events,
 * which exercises the picker's window-level listeners.
 */
export async function dropFile(page: Page, file: { name: string; type: string; body?: string }) {
	const dt = await page.evaluateHandle((f) => {
		const dt = new DataTransfer();
		dt.items.add(new File([f.body ?? 'not a video'], f.name, { type: f.type }));
		return dt;
	}, file);
	await page.dispatchEvent('body', 'dragenter', { dataTransfer: dt });
	await page.dispatchEvent('body', 'dragover', { dataTransfer: dt });
	await page.dispatchEvent('body', 'drop', { dataTransfer: dt });
}

/**
 * `into` is a page the caller already made, for a test that has to prepare it
 * (an init script, say) before the app loads in it.
 */
export async function openGuest(
	ctx: BrowserContext,
	room: RoomRef,
	opts?: StrategyOptions,
	into?: Page
) {
	const page = into ?? (await ctx.newPage());
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto(guestPath(room, opts));
	return { page, errors };
}

/** Sets your name through the room's own name tag and waits for it to show. */
export async function nameYourself(page: Page, testid: string, name: string) {
	await expect(
		page.getByTestId(`${testid}-edit`),
		'the room must let you say who you are'
	).toBeVisible({ timeout: 45_000 });
	await page.getByTestId(`${testid}-edit`).click();
	await page.getByTestId(`${testid}-field`).fill(name);
	await page.getByTestId(`${testid}-save`).click();
	await expect(page.getByTestId(`${testid}-name`)).toHaveText(name);
}

/** The invite link as the copy button puts it on the clipboard. It is built from `paths.base`. */
export const inviteLink = (page: Page): Promise<string> =>
	page.evaluate(async () => {
		const btn = document.querySelector<HTMLButtonElement>('[data-testid="copy-link"]');
		if (!btn) throw new Error('no copy-link button; the room never opened');
		btn.click();
		return navigator.clipboard.readText();
	});

/**
 * The loudest frequency coming out of the page's <video>, in Hz. The oracle
 * for "this is the soundtrack being heard", which the player's own idea of
 * its active track is not: it is what the element actually plays.
 */
export const heardHz = (page: Page): Promise<number> =>
	page.evaluate(async () => {
		const video = document.querySelector('video') as HTMLVideoElement & {
			captureStream(): MediaStream;
		};
		const ctx = new AudioContext();
		try {
			const analyser = ctx.createAnalyser();
			analyser.fftSize = 8192;
			ctx.createMediaStreamSource(video.captureStream()).connect(analyser);
			await new Promise((r) => setTimeout(r, 500));
			const bins = new Float32Array(analyser.frequencyBinCount);
			analyser.getFloatFrequencyData(bins);
			let loudest = 1;
			for (let i = 1; i < bins.length; i++) if (bins[i] > bins[loudest]) loudest = i;
			return (loudest * ctx.sampleRate) / analyser.fftSize;
		} finally {
			await ctx.close();
		}
	});
