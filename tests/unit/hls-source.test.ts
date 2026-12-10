import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hlsFeed, streamIndex, type Stream, type Timing } from '$lib/media/hls-source';
import type { ByteRange } from '$lib/media/remote';
import { FaultError, type Fault } from '$lib/protocol/control';

const FIXTURES = join(import.meta.dir, '../fixtures/hls');
const ROOT = 'https://films.example/';

type Got = { path: string; range: ByteRange | undefined };

/**
 * The fixtures as a stream: every address under ROOT is the file of that
 * path. `rewrite` edits a playlist on its way out, which is how a test says
 * what kind of stream it is being given.
 */
function stream(entry: string, rewrite: (path: string, text: string) => string = (_p, t) => t) {
	const got: Got[] = [];
	const file = (path: string): Uint8Array => {
		const bytes = new Uint8Array(readFileSync(join(FIXTURES, path)));
		return path.endsWith('.m3u8')
			? new TextEncoder().encode(rewrite(path, new TextDecoder().decode(bytes)))
			: bytes;
	};
	const s: Stream = {
		url: ROOT + entry,
		text: new TextDecoder().decode(file(entry)),
		get: async (url, range) => {
			const path = url.slice(ROOT.length);
			got.push({ path, range });
			const bytes = file(path);
			return (range ? bytes.slice(range.start, range.end) : bytes.slice()).buffer;
		}
	};
	return { stream: s, got };
}

const faultFrom = async (p: Promise<unknown>): Promise<Fault> => {
	try {
		await p;
	} catch (err) {
		if (err instanceof FaultError) return err.fault;
		throw err;
	}
	throw new Error('expected a FaultError, and nothing was thrown');
};

describe('streamIndex', () => {
	const timing: Timing = {
		timescale: 90000,
		firstDts: 900000,
		firstShown: 906006,
		reorder: 6006,
		samples: 48,
		span: 180180,
		keyframe: true
	};
	const pieces = (...secs: number[]) =>
		secs.map((durationSec, i) => ({ url: `${ROOT}${i}.m4s`, range: null, durationSec }));

	test("lays the playlist's durations end to end from where the stream's clock starts", () => {
		const index = streamIndex('video', pieces(2.002, 2.002, 1.001), timing, 10.0667);
		expect(index.segments).toEqual([
			{ index: 0, time: 900000, duration: 180180 },
			{ index: 1, time: 1080180, duration: 180180 },
			{ index: 2, time: 1260360, duration: 90090 }
		]);
		expect(index.presentationOffset).toBe(906003);
		// The last frame shown ends a reorder delay after the last one decoded.
		expect(index.presentationEnd).toBe(1350450 + 6006);
		expect(index.durationSec).toBeCloseTo(5.005, 6);
	});

	test('rounding does not build up over a long film', () => {
		// 5.994667s is 281 AAC frames at 48kHz said to three places, as some
		// packagers say it: a third of a millisecond out, every piece.
		const index = streamIndex(
			'audio',
			pieces(...Array.from({ length: 1200 }, () => 5.994667)),
			{ ...timing, timescale: 48000, firstDts: 0, firstShown: 0, reorder: 0 },
			0
		);
		const last = index.segments[1199];
		expect(Math.abs(last.time + last.duration - 1200 * 5.994667 * 48000)).toBeLessThan(1);
	});

	test('a piece the playlist calls zero seconds long still has a place', () => {
		const index = streamIndex('audio', pieces(2, 0, 2), { ...timing, firstDts: 0 }, 0);
		expect(index.segments.map((s) => s.duration)).toEqual([180000, 1, 179999]);
	});
});

describe('a stream read as rep 0', () => {
	// Bun has no MediaSource, and without one every film is refused before its
	// tracks are judged. One that plays everything lets the probe accept the
	// stream, which is the path these tests are about.
	const g = globalThis as { MediaSource?: unknown };
	beforeAll(() => {
		g.MediaSource = { isTypeSupported: () => true };
	});
	afterAll(() => {
		delete g.MediaSource;
	});

	test('the rendering and soundtrack are chosen, and described from what they hold', async () => {
		const { stream: s, got } = stream('film/master.m3u8');
		const feed = hlsFeed(s, 'film');
		const probe = await feed.probe();

		// Two playlists, then an init segment and a first piece for each track.
		expect(got.map((g) => g.path).sort()).toEqual([
			'film/720p/index.m3u8',
			'film/720p/init_0.mp4',
			'film/720p/seg0.m4s',
			'film/audio/index.m3u8',
			'film/audio/init_2.mp4',
			'film/audio/seg0.m4s'
		]);

		expect(probe.video).toMatchObject({ codec: 'avc1.64001f', width: 1280, height: 720, fps: 30 });
		expect(probe.video?.maxRapGapSec).toBe(2);
		expect(probe.video?.description?.byteLength).toBeGreaterThan(0);
		expect(probe.soundtracks).toHaveLength(1);
		expect(probe.soundtracks[0].info).toMatchObject({
			codec: 'mp4a.40.2',
			sampleRate: 48000,
			channels: 1
		});
		expect(probe.soundtracks[0].info.bitrate).toBeGreaterThan(30_000);
		// The master's average for the rendering, less the soundtrack it includes.
		expect(probe.video?.bitrate).toBe(355266 - probe.soundtracks[0].info.bitrate);
		expect(probe.durationSec).toBeGreaterThan(59.9);
		expect(probe.durationSec).toBeLessThanOrEqual(60);
	});

	test("the stream's grid is the index, and its pieces are the segments, untouched", async () => {
		const { stream: s, got } = stream('film/master.m3u8');
		const feed = hlsFeed(s, 'film');
		const source = await feed.open(await feed.probe());

		const video = source.videoIndex;
		const audio = source.audioIndexes[0];
		expect(video?.segments).toHaveLength(30);
		expect(video?.segments[3]).toEqual({ index: 3, time: 6 * 15360, duration: 2 * 15360 });
		// ffmpeg ends the soundtrack on a piece of its own, a frame long.
		expect(audio?.segments).toHaveLength(31);

		// Both tracks start being shown at the same moment of the film: the
		// picture's first frame, which is two frames after its first decode.
		expect(video?.presentationOffset).toBe(1024);
		expect((audio?.presentationOffset ?? 0) / 48000).toBeCloseTo(1024 / 15360, 4);
		expect(source.leadInSec).toBe(0);

		// The first piece was read to probe the stream, and is not read again.
		const before = got.length;
		const first = await source.getSegment(0, 'video', 0);
		expect(got.length).toBe(before);
		expect(first).toEqual(new Uint8Array(readFileSync(join(FIXTURES, 'film/720p/seg0.m4s'))));

		const [a, b] = await Promise.all([
			source.getSegment(0, 'video', 4),
			source.getSegment(0, 'video', 4)
		]);
		expect(a).toBe(b);
		expect(got.filter((g) => g.path === 'film/720p/seg4.m4s')).toHaveLength(1);
		expect(a).toEqual(new Uint8Array(readFileSync(join(FIXTURES, 'film/720p/seg4.m4s'))));

		await expect(source.getSegment(0, 'video', 30)).rejects.toThrow('out of range');
		source.close();
		await expect(source.getSegment(0, 'video', 1)).rejects.toThrow('closed');
	});

	test('the init segment is served without its edit list', async () => {
		const { stream: s } = stream('film/master.m3u8');
		const feed = hlsFeed(s, 'film');
		const source = await feed.open(await feed.probe());
		const init = await source.getInit(0, 'video');
		const original = new Uint8Array(readFileSync(join(FIXTURES, 'film/720p/init_0.mp4')));
		const text = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
		expect(text(original)).toContain('edts');
		expect(text(init)).not.toContain('edts');
		expect(init.byteLength).toBe(original.byteLength);
	});

	test('a link straight to one rendering, its pieces byte ranges of one file', async () => {
		const { stream: s, got } = stream('ranged/index.m3u8');
		const feed = hlsFeed(s, 'ranged');
		const probe = await feed.probe();
		expect(probe.video).toMatchObject({ width: 640, height: 360 });
		expect(probe.soundtracks).toEqual([]);
		expect(got).toEqual([
			{ path: 'ranged/index.m4s', range: { start: 0, end: 826 } },
			{ path: 'ranged/index.m4s', range: { start: 826, end: 59631 } }
		]);

		const source = await feed.open(probe);
		expect(source.audioIndexes).toEqual([]);
		const piece = await source.getSegment(0, 'video', 2);
		expect(got.at(-1)?.range).toEqual({ start: 135000, end: 206747 });
		expect(piece.byteLength).toBe(71747);
	});

	test('picture and sound in the same pieces is refused by name', async () => {
		const fault = await faultFrom(hlsFeed(stream('muxed/index.m3u8').stream, 'muxed').probe());
		expect(fault.code).toBe('container');
		expect(fault.detail).toContain('same pieces');
	});

	test('a live rendering is refused before any of its video is fetched', async () => {
		const { stream: s, got } = stream('film/master.m3u8', (path, text) =>
			path.includes('720p') ? text.replace('#EXT-X-ENDLIST', '') : text
		);
		const fault = await faultFrom(hlsFeed(s, 'film').probe());
		expect(fault.code).toBe('live');
		expect(got.every((g) => g.path.endsWith('.m3u8'))).toBe(true);
	});

	test('an encrypted soundtrack refuses the stream it belongs to', async () => {
		const { stream: s } = stream('film/master.m3u8', (path, text) =>
			path.includes('audio')
				? text.replace('#EXT-X-MAP', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXT-X-MAP')
				: text
		);
		expect((await faultFrom(hlsFeed(s, 'film').probe())).code).toBe('encrypted');
	});

	test('a master that lists nothing, and a rendering that is another master', async () => {
		const empty: Stream = {
			url: ROOT,
			text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n',
			get: async () => new ArrayBuffer(0)
		};
		expect((await faultFrom(hlsFeed(empty, 'x').probe())).code).toBe('damaged');

		const { stream: s } = stream('film/master.m3u8', (path, text) =>
			path.includes('720p') ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nx.m3u8\n' : text
		);
		expect((await faultFrom(hlsFeed(s, 'film').probe())).code).toBe('damaged');
	});
});
