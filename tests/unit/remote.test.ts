import { describe, expect, test } from 'bun:test';
import { cacheIndexReads, type ByteSource } from '$lib/media/bytes';
import {
	openRemote,
	parseLink,
	type Fetch,
	type Link,
	type RemoteFile,
	type RemoteOptions,
	type RemotePlaylist
} from '$lib/media/remote';
import { FaultError, type Fault } from '$lib/protocol/control';

const LINK: Link = { url: 'https://films.example/a/film.mp4', name: 'film.mp4' };

/** `n` bytes that say where they are, so a wrong range is a wrong value. */
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) & 0xff);

type Call = { range: string | null; mode: string | undefined };

/**
 * A server holding one file, as the `Fetch` the reader is given. `answer` may
 * replace the response for a call (by its 0-based number), which is how each
 * test says what kind of server it is talking to.
 */
function server(
	file: Uint8Array,
	answer: (call: Call, n: number) => Response | Error | null = () => null
) {
	const calls: Call[] = [];
	const fetch: Fetch = async (_url, init) => {
		const call: Call = {
			range: new Headers(init?.headers).get('range'),
			mode: init?.mode
		};
		calls.push(call);
		const special = answer(call, calls.length - 1);
		if (special instanceof Error) throw special;
		if (special) return special;
		const m = /^bytes=(\d+)-(\d*)$/.exec(call.range ?? '');
		if (!m) return new Response(file.slice(), { status: 200 });
		const start = Number(m[1]);
		const end = m[2] === '' ? file.byteLength : Math.min(Number(m[2]) + 1, file.byteLength);
		// No Content-Range: a cross-origin page cannot read it unless the server
		// exposes it, and the reader has to manage on Content-Length alone.
		return new Response(file.slice(start, end), {
			status: 206,
			headers: { 'content-length': String(end - start) }
		});
	};
	return { fetch, calls };
}

/** Opens a link the test knows to be a single file. */
const openFile = async (link: Link, opts: RemoteOptions): Promise<RemoteFile> => {
	const remote = await openRemote(link, opts);
	if (remote.kind !== 'file') throw new Error('expected the link to open as a file');
	return remote;
};

const faultFrom = async (p: Promise<unknown>): Promise<Fault> => {
	try {
		await p;
	} catch (err) {
		if (err instanceof FaultError) return err.fault;
		throw err;
	}
	throw new Error('expected a FaultError, and nothing was thrown');
};

const faultIn = (run: () => unknown): Fault => {
	try {
		run();
	} catch (err) {
		if (err instanceof FaultError) return err.fault;
		throw err;
	}
	throw new Error('expected a FaultError, and nothing was thrown');
};

const NO_WAIT = { retryDelaysMs: [0, 0] };

describe('parseLink', () => {
	test('names the film after the last piece of the path, decoded', () => {
		expect(parseLink(' https://x.example/a/My%20Film.mp4?token=1#t=30 ', 'https:')).toEqual({
			url: 'https://x.example/a/My%20Film.mp4?token=1',
			name: 'My Film.mp4'
		});
		expect(parseLink('https://x.example/', 'https:').name).toBe('x.example');
	});

	test('takes an address typed without its scheme', () => {
		expect(parseLink('x.example/film.mp4', 'https:').url).toBe('https://x.example/film.mp4');
	});

	test('refuses what a page cannot read, each by its cause', () => {
		expect(faultIn(() => parseLink('  ', 'https:')).code).toBe('link');
		expect(faultIn(() => parseLink('ftp://x.example/film.mp4', 'https:')).detail).toContain('ftp');
		expect(faultIn(() => parseLink('https://me:pw@x.example/f.mp4', 'https:')).code).toBe('link');
		expect(faultIn(() => parseLink('http://x.example/f.mp4', 'https:')).detail).toContain(
			'plain http'
		);
	});

	test('plain http is fine from a plain http page, and from anywhere to this machine', () => {
		expect(parseLink('http://x.example/f.mp4', 'http:').url).toBe('http://x.example/f.mp4');
		expect(parseLink('http://localhost:9000/f.mp4', 'https:').url).toBe(
			'http://localhost:9000/f.mp4'
		);
	});

	test('a DASH manifest is refused before anything is fetched', () => {
		const fault = faultIn(() => parseLink('https://x.example/dash/film.mpd', 'https:'));
		expect(fault.code).toBe('container');
		expect(fault.detail).toContain('DASH');
	});

	test('a playlist is named after the film, not after what playlists are called', () => {
		const name = (url: string) => parseLink(url, 'https:').name;
		expect(name('https://x.example/films/Arrival/master.m3u8')).toBe('Arrival');
		expect(name('https://x.example/hls/7753ed62-83a4/1/master.m3u8')).toBe('7753ed62-83a4');
		expect(name('https://x.example/My%20Film.m3u8')).toBe('My Film');
		// Nothing in the path says what it is, so the server is all there is to go on.
		expect(name('https://x.example/hls/1/playlist.m3u8')).toBe('x.example');
	});
});

describe('openRemote', () => {
	test('learns the size from one request and reads exact ranges', async () => {
		const file = pattern(5000);
		const { fetch, calls } = server(file);
		const remote = await openFile(LINK, { fetch });

		expect(remote.bytes.size).toBe(5000);
		expect(remote.bytes.name).toBe('film.mp4');
		expect(calls).toEqual([{ range: 'bytes=0-', mode: undefined }]);

		const got = new Uint8Array(await remote.bytes.read(100, 356));
		expect(got).toEqual(file.slice(100, 356));
		expect(calls[1].range).toBe('bytes=100-355');
	});

	test('clamps a read to the end, and reads nothing past it', async () => {
		const file = pattern(1000);
		const { fetch, calls } = server(file);
		const remote = await openFile(LINK, { fetch });

		expect(new Uint8Array(await remote.bytes.read(900, 5000))).toEqual(file.slice(900));
		expect((await remote.bytes.read(1000, 2000)).byteLength).toBe(0);
		expect(calls.length).toBe(2);
	});

	test('a server that ignores Range is refused for that', async () => {
		const { fetch } = server(pattern(100), () => new Response(pattern(100), { status: 200 }));
		const fault = await faultFrom(openRemote(LINK, { fetch }));
		expect(fault.code).toBe('ranges');
		expect(fault.detail).toContain('films.example');
	});

	test('a web page is called a web page', async () => {
		const { fetch } = server(
			pattern(100),
			() => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })
		);
		expect((await faultFrom(openRemote(LINK, { fetch }))).code).toBe('link');
	});

	test('an error status is reported as what it means, without a retry', async () => {
		const { fetch, calls } = server(pattern(100), () => new Response('', { status: 404 }));
		const fault = await faultFrom(openRemote(LINK, { fetch }));
		expect(fault.code).toBe('http');
		expect(fault.detail).toContain('404');
		expect(calls.length).toBe(1);
	});

	test('a failed request that a no-cors request survives is CORS', async () => {
		const { fetch, calls } = server(pattern(100), (call) =>
			call.mode === 'no-cors' ? new Response(null) : new TypeError('Failed to fetch')
		);
		const fault = await faultFrom(openRemote(LINK, { fetch }));
		expect(fault.code).toBe('cors');
		expect(calls.map((c) => c.mode)).toEqual([undefined, 'no-cors']);
	});

	test('a failed request that nothing survives is an unreachable server', async () => {
		const { fetch } = server(pattern(100), () => new TypeError('Failed to fetch'));
		expect((await faultFrom(openRemote(LINK, { fetch }))).code).toBe('unreachable');
	});
});

describe('reading a remote', () => {
	test('a blip is retried and nobody is told', async () => {
		const file = pattern(2000);
		const { fetch, calls } = server(file, (_c, n) =>
			n === 1 ? new Response('', { status: 503 }) : null
		);
		const remote = await openFile(LINK, { fetch, ...NO_WAIT });
		const health: (Fault | null)[] = [];
		remote.onHealth((f) => health.push(f));

		expect(new Uint8Array(await remote.bytes.read(0, 500))).toEqual(file.slice(0, 500));
		expect(calls.length).toBe(3);
		expect(health).toEqual([]);
	});

	test('a link that dies is reported once it has, and again when it mends', async () => {
		const file = pattern(2000);
		let dead = false;
		const { fetch, calls } = server(file, () => (dead ? new Response('', { status: 403 }) : null));
		const remote = await openFile(LINK, { fetch, ...NO_WAIT });
		const health: (Fault | null)[] = [];
		remote.onHealth((f) => health.push(f));

		dead = true;
		const fault = await faultFrom(remote.bytes.read(0, 500));
		expect(fault.code).toBe('http');
		expect(fault.detail).toContain('403');
		// 403 is an answer, not a blip: asking again would get the same one.
		expect(calls.length).toBe(2);
		expect(health).toEqual([fault]);

		// Every segment asked of a dead link fails the same way: one piece of news.
		await faultFrom(remote.bytes.read(500, 600));
		expect(health).toEqual([fault]);

		dead = false;
		await remote.bytes.read(0, 500);
		await remote.bytes.read(500, 600);
		expect(health).toEqual([fault, null]);
		remote.close();
	});

	test('a dead link is asked again on its own, so mending needs nobody to still be reading', async () => {
		let dead = false;
		const { fetch, calls } = server(pattern(2000), () =>
			dead ? new Response('', { status: 503 }) : null
		);
		const remote = await openFile(LINK, { fetch, retryDelaysMs: [], recheckMs: 5 });
		const mended = new Promise<void>((resolve) =>
			remote.onHealth((f) => {
				if (f === null) resolve();
			})
		);

		dead = true;
		await faultFrom(remote.bytes.read(0, 500));
		// Still dead for the first recheck or two, so the wait has to be re-armed.
		await new Promise((r) => setTimeout(r, 20));
		dead = false;
		await mended;
		expect(calls.at(-1)?.range).toBe('bytes=0-0');

		// Healthy again: the rechecks stop.
		const settled = calls.length;
		await new Promise((r) => setTimeout(r, 40));
		expect(calls.length).toBe(settled);
		remote.close();
	});

	test('a short body is not handed on as the range that was asked for', async () => {
		const file = pattern(2000);
		const { fetch, calls } = server(file, (_c, n) =>
			n > 0 ? new Response(file.slice(0, 10), { status: 206 }) : null
		);
		const remote = await openFile(LINK, { fetch, ...NO_WAIT });
		const fault = await faultFrom(remote.bytes.read(0, 500));
		expect(fault.detail).toContain('10 of the 500');
		expect(calls.length).toBe(4);
		remote.close();
	});

	test('a server that turns whole-file mid-film is not read whole', async () => {
		const file = pattern(2000);
		const { fetch } = server(file, (_c, n) => (n > 0 ? new Response(file, { status: 200 }) : null));
		const remote = await openFile(LINK, { fetch, ...NO_WAIT });
		expect((await faultFrom(remote.bytes.read(0, 500))).code).toBe('ranges');
		remote.close();
	});

	test('a request that never answers ends, as a server that stopped answering', async () => {
		const hang: Fetch = (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () =>
					reject(new DOMException('aborted', 'AbortError'))
				);
			});
		const { fetch } = server(pattern(2000));
		let opened = false;
		const remote = await openFile(LINK, {
			fetch: (url, init) => {
				if (opened) return hang(url, init);
				opened = true;
				return fetch(url, init);
			},
			retryDelaysMs: [],
			stallMs: 20
		});
		const fault = await faultFrom(remote.bytes.read(0, 500));
		expect(fault.code).toBe('unreachable');
		expect(fault.detail).toContain('stopped answering');
		remote.close();
	});

	test('closing ends a read in flight without calling it a dead link', async () => {
		const { fetch } = server(pattern(2000));
		let opened = false;
		const remote = await openFile(LINK, {
			fetch: (url, init) => {
				if (!opened) {
					opened = true;
					return fetch(url, init);
				}
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () =>
						reject(new DOMException('aborted', 'AbortError'))
					);
				});
			}
		});
		const health: (Fault | null)[] = [];
		remote.onHealth((f) => health.push(f));

		const reading = remote.bytes.read(0, 500);
		remote.close();
		await expect(reading).rejects.toThrow('closed');
		expect(health).toEqual([]);
	});
});

describe('cacheIndexReads', () => {
	const MB = 1024 * 1024;

	/** A source that records every range it was asked for. */
	function recorded(size: number) {
		const data = pattern(size);
		const reads: [number, number][] = [];
		let failing = false;
		const source: ByteSource = {
			name: 'film.mp4',
			size,
			read: async (start, end) => {
				reads.push([start, end]);
				if (failing) throw new Error('gone');
				return data.slice(start, end).buffer;
			}
		};
		return { source, data, reads, fail: (on: boolean) => (failing = on) };
	}

	test('the second pass over the index reads nothing', async () => {
		const { source, data, reads } = recorded(3 * MB + 500);
		const { bytes } = cacheIndexReads(source);

		// The probe: a sniff, the megabyte around it, then a jump to the tail.
		expect(new Uint8Array(await bytes.read(0, 16))).toEqual(data.slice(0, 16));
		await bytes.read(0, MB);
		const tail = new Uint8Array(await bytes.read(2 * MB + 100, 3 * MB + 500));
		expect(tail).toEqual(data.slice(2 * MB + 100));
		const firstPass = reads.length;

		// The origin, asking for the same ground at slightly different edges.
		expect(new Uint8Array(await bytes.read(8, MB))).toEqual(data.slice(8, MB));
		await bytes.read(2 * MB + 4096, 3 * MB + 500);
		expect(reads.length).toBe(firstPass);
	});

	test('a read across cached and uncached blocks fetches only the gap, as one read', async () => {
		const { source, data, reads } = recorded(4 * MB);
		const { bytes } = cacheIndexReads(source);
		await bytes.read(0, 10);
		await bytes.read(3 * MB, 3 * MB + 10);
		reads.length = 0;

		expect(new Uint8Array(await bytes.read(100, 4 * MB - 100))).toEqual(
			data.slice(100, 4 * MB - 100)
		);
		expect(reads).toEqual([[MB, 3 * MB]]);
	});

	test('past the cap it still answers correctly, by reading again', async () => {
		const { source, data, reads } = recorded(4 * MB);
		const { bytes } = cacheIndexReads(source, 2 * MB);

		expect(new Uint8Array(await bytes.read(0, 4 * MB))).toEqual(data);
		reads.length = 0;
		expect(new Uint8Array(await bytes.read(0, MB))).toEqual(data.slice(0, MB));
		expect(reads).toEqual([[0, MB]]);
	});

	test('a failed read is not remembered as an answer', async () => {
		const { source, data, fail } = recorded(MB);
		const { bytes } = cacheIndexReads(source);
		fail(true);
		await expect(bytes.read(0, 16)).rejects.toThrow('gone');
		fail(false);
		expect(new Uint8Array(await bytes.read(0, 16))).toEqual(data.slice(0, 16));
	});

	test('once dropped it reads straight through, exactly what was asked', async () => {
		const { source, reads } = recorded(4 * MB);
		const cache = cacheIndexReads(source);
		await cache.bytes.read(0, MB);
		cache.drop();
		reads.length = 0;

		await cache.bytes.read(10, 20);
		await cache.bytes.read(10, 20);
		expect(reads).toEqual([
			[10, 20],
			[10, 20]
		]);
	});
});

/**
 * A stream: several addresses, each with its own answer. `routes` maps a path
 * to its body, or to a function of the call for a server that misbehaves.
 */
function site(routes: Record<string, Uint8Array | string | ((call: Call) => Response | Error)>) {
	const calls: (Call & { path: string })[] = [];
	const fetch: Fetch = async (url, init) => {
		const path = new URL(url).pathname;
		const call = { path, range: new Headers(init?.headers).get('range'), mode: init?.mode };
		calls.push(call);
		const route = routes[path];
		if (route === undefined) return new Response(null, { status: 404 });
		if (typeof route === 'function') {
			const out = route(call);
			if (out instanceof Error) throw out;
			return out;
		}
		const body = typeof route === 'string' ? new TextEncoder().encode(route) : route;
		const m = /^bytes=(\d+)-(\d*)$/.exec(call.range ?? '');
		if (!m) return new Response(body.slice(), { status: 200 });
		const start = Number(m[1]);
		const end = m[2] === '' ? body.byteLength : Math.min(Number(m[2]) + 1, body.byteLength);
		return new Response(body.slice(start, end), {
			status: 206,
			headers: { 'content-length': String(end - start) }
		});
	};
	return { fetch, calls };
}

const PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.m4s\n#EXT-X-ENDLIST\n';
const STREAM: Link = { url: 'https://films.example/film/master.m3u8', name: 'film' };

const openPlaylist = async (link: Link, opts: RemoteOptions): Promise<RemotePlaylist> => {
	const remote = await openRemote(link, opts);
	if (remote.kind !== 'playlist') throw new Error('expected the link to open as a playlist');
	return remote;
};

describe('a link that is a playlist', () => {
	test('is known by how it begins, whatever it is called and however it is served', async () => {
		// No .m3u8, no content type worth the name: the first bytes are the evidence.
		const { fetch, calls } = site({ '/watch': PLAYLIST });
		const remote = await openPlaylist(
			{ url: 'https://films.example/watch', name: 'watch' },
			{ fetch }
		);
		expect(remote.text).toBe(PLAYLIST);
		expect(remote.url).toBe('https://films.example/watch');
		expect(calls).toHaveLength(1);
	});

	test('is read whole from a server that does not do ranges', async () => {
		const { fetch } = site({
			'/film/master.m3u8': () =>
				new Response(PLAYLIST, {
					status: 200,
					headers: { 'content-type': 'application/vnd.apple.mpegurl' }
				})
		});
		expect((await openPlaylist(STREAM, { fetch })).text).toBe(PLAYLIST);
	});

	test('survives a byte-order mark', async () => {
		const { fetch } = site({ '/film/master.m3u8': `\uFEFF${PLAYLIST}` });
		expect((await openRemote(STREAM, { fetch })).kind).toBe('playlist');
	});

	test('fetches the addresses it names: whole, or the range asked for', async () => {
		const piece = pattern(5000);
		const { fetch, calls } = site({ '/film/master.m3u8': PLAYLIST, '/film/seg0.m4s': piece });
		const remote = await openPlaylist(STREAM, { fetch });

		const all = new Uint8Array(await remote.get('https://films.example/film/seg0.m4s'));
		expect(all).toEqual(piece);
		// No Range header on a piece asked for whole: nothing for a server to refuse.
		expect(calls[1].range).toBeNull();

		const part = await remote.get('https://films.example/film/seg0.m4s', { start: 100, end: 300 });
		expect(new Uint8Array(part)).toEqual(piece.slice(100, 300));
		expect(calls[2].range).toBe('bytes=100-299');
	});

	test('a range asked of a server that sends the whole piece is refused as that', async () => {
		const { fetch } = site({
			'/film/master.m3u8': PLAYLIST,
			'/film/seg0.m4s': () => new Response(pattern(5000), { status: 200 })
		});
		const remote = await openPlaylist(STREAM, { fetch, ...NO_WAIT });
		const fault = await faultFrom(
			remote.get('https://films.example/film/seg0.m4s', { start: 0, end: 10 })
		);
		expect(fault.code).toBe('ranges');
	});

	test('a web page where a piece should be is the link expiring, not video', async () => {
		const { fetch } = site({
			'/film/master.m3u8': PLAYLIST,
			'/film/seg0.m4s': () =>
				new Response('<html>log in</html>', {
					status: 200,
					headers: { 'content-type': 'text/html' }
				})
		});
		const remote = await openPlaylist(STREAM, { fetch, ...NO_WAIT });
		const fault = await faultFrom(remote.get('https://films.example/film/seg0.m4s'));
		expect(fault.code).toBe('http');
		expect(fault.detail).toContain('web page');
	});

	test('pieces on a second server that will not share are refused for that', async () => {
		// The playlist's server shares; the one its pieces live on does not. A
		// cross-origin request there throws, and only a no-cors one gets through.
		const { fetch, calls } = site({
			'/film/master.m3u8': PLAYLIST,
			'/cdn/seg0.m4s': (call) =>
				call.mode === 'no-cors' ? new Response(null) : new TypeError('Failed to fetch')
		});
		const remote = await openPlaylist(STREAM, { fetch, ...NO_WAIT });
		const fault = await faultFrom(remote.get('https://cdn.example/cdn/seg0.m4s'));
		expect(fault.code).toBe('cors');
		expect(fault.detail).toContain('cdn.example');
		expect(calls[calls.length - 1].mode).toBe('no-cors');
	});

	test('one missing piece is not mended by its neighbours being served', async () => {
		let gone = true;
		const { fetch } = site({
			'/film/master.m3u8': PLAYLIST,
			'/film/seg0.m4s': pattern(100),
			'/film/seg1.m4s': () =>
				gone ? new Response(null, { status: 404 }) : new Response(pattern(100), { status: 200 })
		});
		const remote = await openPlaylist(STREAM, { fetch, ...NO_WAIT, recheckMs: 5 });
		const health: (Fault | null)[] = [];
		let mend = () => {};
		const mended = new Promise<void>((resolve) => (mend = resolve));
		remote.onHealth((f) => {
			health.push(f);
			if (f === null) mend();
		});

		await faultFrom(remote.get('https://films.example/film/seg1.m4s'));
		expect(health.map((f) => f?.code ?? null)).toEqual(['http']);

		// Another piece arriving says nothing about the one that did not.
		await remote.get('https://films.example/film/seg0.m4s');
		expect(health).toHaveLength(1);

		// The address that failed is the one asked again, and the one believed.
		gone = false;
		await mended;
		expect(health).toHaveLength(2);
		remote.close();
	});
});
