/**
 * A film behind a link: the same byte ranges the host's disk would give, read
 * over HTTP Range requests by the host's own browser.
 *
 * The host relays. Guests never see the address and never fetch from it; they
 * ask the host for segments exactly as they do for a local file, so a link
 * that only the host can reach still plays for the whole room, and there is
 * one way media reaches a guest whatever it was cut from.
 *
 * There is no backend to hide behind, which decides what a link has to be:
 *
 *  - The server must allow cross-origin reads (CORS). A page cannot read a
 *    response the server did not share with it, and with no proxy there is no
 *    way around a server that will not.
 *  - The server must honour Range. The origin reads a film in pieces, on
 *    demand, for hours; a server that only sends the whole file would have the
 *    host download all of it for every piece.
 *
 * Neither failure is silent. Every way a link can fail leaves here as a
 * `Fault` naming the cause, both when the film is first put on and when the
 * link stops answering in the middle of it.
 */

import { FaultError, type Fault } from '$lib/protocol/control';
import type { ByteSource } from './bytes';

/** A link the page is able to try, and what to call the film behind it. */
export type Link = {
	readonly url: string;
	/** The last piece of the path, which is the nearest thing a link has to a filename. */
	readonly name: string;
};

export type RemoteSource = {
	readonly bytes: ByteSource;
	/**
	 * `cb` fires with a fault when a read has failed for good (retries spent),
	 * and with null once the link is answering again. One listener: the room
	 * that put this film on.
	 *
	 * The null does not wait for somebody to ask for a segment. A player that
	 * was refused its segments stops asking, so a link left to be rediscovered
	 * by the next read would stay dead for as long as everyone had given up on
	 * it. While it is failing, the link is asked for one byte on a timer, and
	 * that is what notices it mend.
	 */
	onHealth(cb: (fault: Fault | null) => void): void;
	/** Abort whatever is in flight. Reads after this reject. */
	close(): void;
};

/** `fetch`, as much of it as this module uses, so a test can stand in for the network. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type RemoteOptions = {
	fetch?: Fetch;
	/** Waits between attempts at one read. Its length is the number of retries. */
	retryDelaysMs?: readonly number[];
	/** How long a request may go without headers or without another chunk. */
	stallMs?: number;
	/** The first wait before asking a link that has failed whether it is back. */
	recheckMs?: number;
};

/**
 * Two retries, the second after long enough for a connection to be re-made.
 * A read that fails three times in under two seconds is not a blip, and the
 * guest waiting on it has its own deadline to meet.
 */
const RETRY_DELAYS_MS: readonly number[] = [300, 1200];

/**
 * A stalled request must end: reads run one at a time behind the origin's
 * mutex, so one that never settles would stop every segment behind it.
 */
const STALL_MS = 15_000;

/**
 * How soon a link that has failed is asked whether it is back, and the longest
 * it is left between askings. It doubles from the first to the second: a blip
 * is over in seconds, and a link that has expired is never coming back and
 * should not be knocked on every five seconds for the rest of the evening.
 */
const RECHECK_MS = 5_000;
const RECHECK_MAX_MS = 30_000;

/** The CORS-or-nothing check is a courtesy, and must not hold the answer up for long. */
const DIAGNOSE_MS = 8_000;

const DOWNLOAD_REMEDY = 'Download the video and pick the file instead.';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Extensions that name a playlist rather than a file: answerable without a request. */
const PLAYLIST_EXT = /\.(m3u8?|mpd)$/i;

const linkFault = (detail: string, remedy?: string): FaultError =>
	new FaultError(remedy ? { code: 'link', detail, remedy } : { code: 'link', detail });

function linkName(url: URL): string {
	const last = url.pathname.split('/').filter(Boolean).pop();
	if (!last) return url.hostname;
	try {
		return decodeURIComponent(last);
	} catch {
		return last;
	}
}

/**
 * Turns what the host pasted into a link worth trying, or says why it is not
 * one. Everything here is answered without a request: a refusal the picker can
 * make on its own, before the room is told anything.
 *
 * `pageProtocol` is the page's own (`location.protocol`), because whether an
 * http link can be read depends on what is asking.
 */
export function parseLink(text: string, pageProtocol: string): Link {
	const raw = text.trim();
	if (!raw) throw linkFault('Paste the address of a video file first.');

	// "example.com/film.mp4" is a link to the person who typed it.
	const spelled = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
	let url: URL;
	try {
		url = new URL(spelled);
	} catch {
		throw linkFault('That is not a link. It should look like https://example.com/film.mp4');
	}

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw linkFault(
			`Only http and https links can be read, and this one is ${url.protocol.slice(0, -1)}.`
		);
	}
	if (url.username || url.password) {
		throw linkFault(
			'This link carries a username or password, which a web page is not allowed to send.',
			DOWNLOAD_REMEDY
		);
	}
	if (pageProtocol === 'https:' && url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) {
		throw linkFault(
			'This link is plain http, and a browser will not let a secure page read an insecure address.',
			`Try the same address with https://. Failing that: ${DOWNLOAD_REMEDY.toLowerCase()}`
		);
	}
	if (PLAYLIST_EXT.test(url.pathname)) {
		throw new FaultError({
			code: 'container',
			detail:
				'This link is a streaming playlist (HLS or DASH), not a video file. Only a link straight to an MP4 can be played so far.',
			remedy: DOWNLOAD_REMEDY
		});
	}

	// A fragment is never sent, so it is not part of what is being asked for.
	url.hash = '';
	return { url: url.href, name: linkName(url) };
}

/** Why one attempt failed, and whether trying again could change the answer. */
class ReadFailure extends Error {
	readonly fault: Fault;
	readonly retry: boolean;
	/** The request itself threw: no response at all, which is also what a CORS refusal looks like. */
	readonly noResponse: boolean;
	constructor(fault: Fault, retry: boolean, noResponse = false) {
		super(fault.detail);
		this.name = 'ReadFailure';
		this.fault = fault;
		this.retry = retry;
		this.noResponse = noResponse;
	}
}

const unreachable = (host: string): Fault => ({
	code: 'unreachable',
	detail: `Nothing answered at ${host}. The address may be wrong, the server may be down, or this machine may be offline.`,
	remedy: 'Check that the link opens in a new tab, then try again.'
});

const stalled = (host: string): Fault => ({
	code: 'unreachable',
	detail: `The server at ${host} stopped answering part-way through.`
});

const blockedByCors = (host: string): Fault => ({
	code: 'cors',
	detail: `The server at ${host} does not let other websites read its files, so this page cannot fetch the video from it.`,
	remedy: DOWNLOAD_REMEDY
});

const wholeFileOnly = (host: string): Fault => ({
	code: 'ranges',
	detail: `The server at ${host} only sends this file whole, and a stream has to be cut from it in pieces as it plays.`,
	remedy: DOWNLOAD_REMEDY
});

const sizeUnknown = (host: string): Fault => ({
	code: 'ranges',
	detail: `The server at ${host} does not say how large this file is, so it cannot be read in pieces.`,
	remedy: DOWNLOAD_REMEDY
});

const webPage: Fault = {
	code: 'link',
	detail: 'This link opens a web page, not a video file.',
	remedy: 'It has to be the address of the video file itself, which usually ends in .mp4.'
};

/** An error status, said as what it means for the person holding the link. */
function statusFailure(status: number, host: string): ReadFailure {
	const fresh = 'Get a fresh link, or download the video and pick the file instead.';
	if (status === 401 || status === 403) {
		return new ReadFailure(
			{
				code: 'http',
				detail: `The server at ${host} refused this link (HTTP ${status}). It has probably expired, or it needs a login this page does not have.`,
				remedy: fresh
			},
			false
		);
	}
	if (status === 404 || status === 410) {
		return new ReadFailure(
			{
				code: 'http',
				detail: `There is no file at this link (HTTP ${status}). It may have been moved or removed.`,
				remedy: fresh
			},
			false
		);
	}
	if (status === 416) {
		return new ReadFailure(
			{
				code: 'http',
				detail: `The file at this link is not the size it was (HTTP 416), so it has been replaced since it was put on.`,
				remedy: 'Put the link on again.'
			},
			false
		);
	}
	const transient = status >= 500 || status === 429 || status === 408;
	return new ReadFailure(
		{
			code: 'http',
			detail:
				status === 429
					? `The server at ${host} is turning requests away for now (HTTP 429).`
					: `The server at ${host} failed to answer for this link (HTTP ${status}).`
		},
		transient
	);
}

/**
 * The file's whole size, off the answer to `bytes=0-`.
 *
 * Content-Range states it outright but is not a header a cross-origin page may
 * read unless the server exposes it, and most do not. Content-Length always
 * is, and for a range that runs from zero to the end it is the same number.
 */
function totalSize(res: Response): number | null {
	const total = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1];
	const length = total ?? res.headers.get('content-length')?.trim();
	if (!length || !/^\d+$/.test(length)) return null;
	const n = Number(length);
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Opens `link` for reading, or rejects with a `FaultError` saying why it
 * cannot be: not reachable, not shared with other sites, not a file, or not
 * served in ranges. One request, whose body is abandoned: what it has to
 * answer is whether this server can do what the origin will ask of it.
 */
export async function openRemote(link: Link, opts: RemoteOptions = {}): Promise<RemoteSource> {
	const fetchFn: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
	const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
	const stallMs = opts.stallMs ?? STALL_MS;
	const host = new URL(link.url).host;

	const live = new Set<AbortController>();
	let closed = false;
	let health: Fault | null = null;
	let onHealth: ((fault: Fault | null) => void) | null = null;

	let recheck: ReturnType<typeof setTimeout> | undefined;
	/** Which run of rechecks is current, so one a newer report superseded does nothing. */
	let recheckRun = 0;

	const report = (fault: Fault | null) => {
		if (closed || (fault === null && health === null)) return;
		// Every segment asked of a dead link fails the same way. That is one
		// piece of news, not one per segment.
		if (fault && health && fault.code === health.code && fault.detail === health.detail) return;
		health = fault;
		clearTimeout(recheck);
		const run = ++recheckRun;
		if (fault) scheduleRecheck(run, opts.recheckMs ?? RECHECK_MS);
		onHealth?.(fault);
	};

	/**
	 * One request for one range. `use` gets the response and a `touch` to call
	 * as the body arrives; going `stallMs` without either aborts the request.
	 * Every way this can fail leaves as a `ReadFailure`, except a close.
	 */
	const attempt = async <T>(
		range: string,
		use: (res: Response, touch: () => void) => Promise<T>
	): Promise<T> => {
		if (closed) throw new Error('remote: closed');
		const ctl = new AbortController();
		live.add(ctl);
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const touch = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				ctl.abort();
			}, stallMs);
		};
		touch();
		let answered = false;
		try {
			const res = await fetchFn(link.url, { headers: { Range: range }, signal: ctl.signal });
			answered = true;
			touch();
			return await use(res, touch);
		} catch (err) {
			if (closed) throw new Error('remote: closed');
			if (err instanceof ReadFailure) throw err;
			if (timedOut) throw new ReadFailure(stalled(host), true);
			throw new ReadFailure(unreachable(host), true, !answered);
		} finally {
			clearTimeout(timer);
			live.delete(ctl);
			// Ends a body nobody is going to read. A no-op once it has been read.
			ctl.abort();
		}
	};

	/**
	 * A failed request says nothing about why: a server that is down and a
	 * server that will not share look identical to a page, by design. A
	 * `no-cors` request is the one way to tell them apart, because it is
	 * allowed to succeed without the server's permission (and to learn nothing
	 * but that). If it gets an answer, the server is there and the refusal was
	 * CORS.
	 */
	const diagnose = async (): Promise<Fault> => {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), DIAGNOSE_MS);
		try {
			await fetchFn(link.url, { mode: 'no-cors', signal: ctl.signal });
			return blockedByCors(host);
		} catch {
			return unreachable(host);
		} finally {
			clearTimeout(timer);
			ctl.abort();
		}
	};

	function scheduleRecheck(run: number, delay: number) {
		recheck = setTimeout(async () => {
			try {
				await attempt('bytes=0-0', async (res) => {
					if (res.status !== 206) throw statusFailure(res.status, host);
				});
			} catch {
				if (!closed && run === recheckRun) {
					scheduleRecheck(run, Math.min(delay * 2, RECHECK_MAX_MS));
				}
				return;
			}
			if (run === recheckRun) report(null);
		}, delay);
	}

	let size: number;
	try {
		size = await attempt('bytes=0-', async (res) => {
			if (res.status >= 400) throw statusFailure(res.status, host);
			if ((res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html')) {
				throw new ReadFailure(webPage, false);
			}
			// 200 is the whole file: the server read the Range header and ignored it.
			if (res.status !== 206) throw new ReadFailure(wholeFileOnly(host), false);
			const total = totalSize(res);
			if (total === null) throw new ReadFailure(sizeUnknown(host), false);
			return total;
		});
	} catch (err) {
		if (!(err instanceof ReadFailure)) throw err;
		throw new FaultError(err.noResponse ? await diagnose() : err.fault);
	}

	const body = async (res: Response, expected: number, touch: () => void): Promise<ArrayBuffer> => {
		const short = (got: number) =>
			new ReadFailure(
				{
					code: 'http',
					detail: `The server at ${host} sent ${got} of the ${expected} bytes it was asked for.`
				},
				true
			);
		const reader = res.body?.getReader();
		if (!reader) {
			const buf = await res.arrayBuffer();
			if (buf.byteLength !== expected) throw short(buf.byteLength);
			return buf;
		}
		const out = new Uint8Array(expected);
		let got = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			touch();
			if (got + value.byteLength > expected) throw short(got + value.byteLength);
			out.set(value, got);
			got += value.byteLength;
		}
		if (got !== expected) throw short(got);
		return out.buffer;
	};

	const read = async (start: number, rawEnd: number): Promise<ArrayBuffer> => {
		const end = Math.min(rawEnd, size);
		if (end <= start) return new ArrayBuffer(0);

		let failure: ReadFailure;
		for (let tries = 0; ; tries++) {
			try {
				const buf = await attempt(`bytes=${start}-${end - 1}`, async (res, touch) => {
					if (res.status >= 400) throw statusFailure(res.status, host);
					if (res.status !== 206) throw new ReadFailure(wholeFileOnly(host), false);
					return body(res, end - start, touch);
				});
				report(null);
				return buf;
			} catch (err) {
				if (!(err instanceof ReadFailure)) throw err;
				failure = err;
				if (!err.retry || tries >= delays.length) break;
				await pause(delays[tries]);
			}
		}
		report(failure.fault);
		throw new FaultError(failure.fault);
	};

	return {
		bytes: { name: link.name, size, read },
		onHealth: (cb) => {
			onHealth = cb;
		},
		close: () => {
			closed = true;
			onHealth = null;
			clearTimeout(recheck);
			for (const ctl of live) ctl.abort();
			live.clear();
		}
	};
}
