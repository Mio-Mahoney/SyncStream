import { describe, expect, test } from 'bun:test';
import {
	audioFor,
	chooseVariant,
	mediaFault,
	parsePlaylist,
	type MasterPlaylist,
	type MediaPlaylist,
	type Variant
} from '$lib/media/hls';
import { FaultError } from '$lib/protocol/control';

const BASE = 'https://films.example/film/master.m3u8';

const media = (text: string, base = BASE): MediaPlaylist => {
	const playlist = parsePlaylist(text, base);
	if (playlist.kind !== 'media') throw new Error('expected a media playlist');
	return playlist;
};

const master = (text: string): MasterPlaylist => {
	const playlist = parsePlaylist(text, BASE);
	if (playlist.kind !== 'master') throw new Error('expected a master playlist');
	return playlist;
};

/** A finished fMP4 playlist, with `extra` lines put before its pieces. */
const vod = (extra = '', pieces = '#EXTINF:4.0,\nseg0.m4s\n#EXTINF:3.5,\nseg1.m4s\n') =>
	`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n${extra}${pieces}#EXT-X-ENDLIST\n`;

describe('parsePlaylist', () => {
	test('a media playlist: pieces, their lengths, and the init segment, addresses resolved', () => {
		const p = media(vod());
		expect(p.map).toEqual({ url: 'https://films.example/film/init.mp4', range: null });
		expect(p.segments).toEqual([
			{ url: 'https://films.example/film/seg0.m4s', range: null, durationSec: 4 },
			{ url: 'https://films.example/film/seg1.m4s', range: null, durationSec: 3.5 }
		]);
		expect(p.ended).toBe(true);
		expect(mediaFault(p)).toBeNull();
	});

	test('addresses may be absolute, rooted or on another server', () => {
		const p = media(
			vod('', '#EXTINF:2,\n/cdn/a.m4s\n#EXTINF:2,\nhttps://cdn.example/b.m4s?token=1\n')
		);
		expect(p.segments.map((s) => s.url)).toEqual([
			'https://films.example/cdn/a.m4s',
			'https://cdn.example/b.m4s?token=1'
		]);
	});

	test('byte ranges: stated offsets, and offsets left to follow the piece before', () => {
		const p = media(
			'#EXTM3U\n#EXT-X-MAP:URI="film.mp4",BYTERANGE="800@0"\n' +
				'#EXTINF:2,\n#EXT-X-BYTERANGE:1000@800\nfilm.mp4\n' +
				'#EXTINF:2,\n#EXT-X-BYTERANGE:500\nfilm.mp4\n' +
				'#EXT-X-ENDLIST\n'
		);
		expect(p.map?.range).toEqual({ start: 0, end: 800 });
		expect(p.segments.map((s) => s.range)).toEqual([
			{ start: 800, end: 1800 },
			{ start: 1800, end: 2300 }
		]);
	});

	test('tolerates CRLF, blank lines, comments and a byte-order mark', () => {
		const text = `\uFEFF${vod('# a comment\r\n\r\n').replace(/\n/g, '\r\n')}`;
		expect(media(text).segments).toHaveLength(2);
	});

	test('a master playlist: renderings with what they say of themselves, and soundtracks', () => {
		const m = master(
			'#EXTM3U\n' +
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English, stereo",LANGUAGE="en",DEFAULT=YES,URI="audio/index.m3u8"\n' +
				'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="subs.m3u8"\n' +
				'#EXT-X-STREAM-INF:BANDWIDTH=800000,AVERAGE-BANDWIDTH=700000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"\n' +
				'720p/index.m3u8\n' +
				'#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframes.m3u8"\n' +
				'#EXT-X-STREAM-INF:BANDWIDTH=200000\n' +
				'low/index.m3u8\n'
		);
		expect(m.variants).toEqual([
			{
				url: 'https://films.example/film/720p/index.m3u8',
				bandwidth: 800000,
				averageBandwidth: 700000,
				width: 1280,
				height: 720,
				codecs: ['avc1.64001f', 'mp4a.40.2'],
				audioGroup: 'aud'
			},
			{
				url: 'https://films.example/film/low/index.m3u8',
				bandwidth: 200000,
				averageBandwidth: null,
				width: null,
				height: null,
				codecs: null,
				audioGroup: null
			}
		]);
		// A quoted value keeps its comma, and only soundtracks are kept.
		expect(m.audio).toEqual([
			{
				groupId: 'aud',
				name: 'English, stereo',
				language: 'en',
				isDefault: true,
				autoselect: false,
				url: 'https://films.example/film/audio/index.m3u8'
			}
		]);
	});

	test('text that is not a playlist is refused as that', () => {
		expect(() => parsePlaylist('<html></html>', BASE)).toThrow(FaultError);
	});
});

describe('mediaFault', () => {
	const fault = (text: string) => mediaFault(media(text));

	test('a stream still being broadcast', () => {
		expect(fault(vod().replace('#EXT-X-ENDLIST\n', ''))?.code).toBe('live');
	});

	test('an encrypted stream, and METHOD=NONE is not one', () => {
		expect(fault(vod('#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'))?.code).toBe('encrypted');
		expect(fault(vod('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n'))?.detail).toContain(
			'SAMPLE-AES'
		);
		expect(fault(vod('#EXT-X-KEY:METHOD=NONE\n'))).toBeNull();
	});

	test('MPEG-TS pieces: no init segment', () => {
		const ts = fault('#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n');
		expect(ts?.code).toBe('container');
		expect(ts?.detail).toContain('MPEG-TS');
		expect(ts?.remedy).toContain('ffmpeg');
	});

	test('recordings joined end to end: a discontinuity, or a second init segment', () => {
		const cut = '#EXTINF:4,\na.m4s\n#EXT-X-DISCONTINUITY\n#EXTINF:4,\nb.m4s\n';
		expect(fault(vod('', cut))?.code).toBe('container');
		const remap = '#EXTINF:4,\na.m4s\n#EXT-X-MAP:URI="other.mp4"\n#EXTINF:4,\nb.m4s\n';
		expect(fault(vod('', remap))?.detail).toContain('joined');
		// Before the first piece a discontinuity separates nothing, and the same
		// init segment named twice is still one recording.
		expect(fault(vod('#EXT-X-DISCONTINUITY\n'))).toBeNull();
		expect(
			fault(vod('', '#EXTINF:4,\na.m4s\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nb.m4s\n'))
		).toBeNull();
	});

	test('an empty playlist, and a tag that is not read', () => {
		expect(fault('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-ENDLIST\n')?.code).toBe('damaged');
		expect(fault(vod('', '#EXT-X-GAP\n#EXTINF:4,\na.m4s\n'))?.detail).toContain('EXT-X-GAP');
	});

	test('encrypted and live are said before anything saving to a file would fix', () => {
		const text = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:6,\nseg0.ts\n';
		expect(fault(text)?.code).toBe('encrypted');
	});
});

describe('chooseVariant', () => {
	const variant = (height: number | null, bandwidth: number, codecs?: string[]): Variant => ({
		url: `https://films.example/${height ?? 'x'}-${bandwidth}.m3u8`,
		bandwidth,
		averageBandwidth: null,
		width: height ? Math.round((height * 16) / 9) : null,
		height,
		codecs: codecs ?? null,
		audioGroup: null
	});
	const of = (...variants: Variant[]): MasterPlaylist => ({ kind: 'master', variants, audio: [] });
	const any = () => true;

	test('the best picture at or under 1080p, by height and then by rate', () => {
		const m = of(variant(360, 400e3), variant(1080, 5e6), variant(1080, 8e6), variant(2160, 20e6));
		expect(chooseVariant(m, any)).toBe(m.variants[2]);
	});

	test('the smallest when everything on offer is larger than that', () => {
		const m = of(variant(2160, 20e6), variant(1440, 12e6));
		expect(chooseVariant(m, any)).toBe(m.variants[1]);
	});

	test('one this browser plays untouched is preferred to a better one it does not', () => {
		const m = of(variant(1080, 6e6, ['hvc1.2.4.L120']), variant(720, 3e6, ['avc1.64001f']));
		expect(chooseVariant(m, (v) => v.codecs?.[0].startsWith('avc1') ?? false)).toBe(m.variants[1]);
		// Nothing plays untouched: the best is offered anyway, for the probe to judge.
		expect(chooseVariant(m, () => false)).toBe(m.variants[0]);
	});

	test('a rendering with no picture is passed over while one with a picture exists', () => {
		const m = of(variant(null, 128e3, ['mp4a.40.2']), variant(480, 1e6));
		expect(chooseVariant(m, any)).toBe(m.variants[1]);
		const soundOnly = of(variant(null, 128e3, ['mp4a.40.2']));
		expect(chooseVariant(soundOnly, any)).toBe(soundOnly.variants[0]);
	});

	test('nothing to choose from is null', () => {
		expect(chooseVariant(of(), any)).toBeNull();
	});
});

describe('audioFor', () => {
	const rendition = (groupId: string, name: string, flags: { def?: boolean; auto?: boolean }) => ({
		groupId,
		name,
		language: null,
		isDefault: flags.def ?? false,
		autoselect: flags.auto ?? false,
		url: `https://films.example/${name}.m3u8`
	});
	const variant = (audioGroup: string | null): Variant => ({
		url: 'https://films.example/v.m3u8',
		bandwidth: 1,
		averageBandwidth: null,
		width: null,
		height: 720,
		codecs: null,
		audioGroup
	});

	test("the default of the variant's own group, then autoselect, then the first", () => {
		const m: MasterPlaylist = {
			kind: 'master',
			variants: [],
			audio: [
				rendition('other', 'x', { def: true }),
				rendition('aud', 'commentary', {}),
				rendition('aud', 'auto', { auto: true }),
				rendition('aud', 'main', { def: true })
			]
		};
		expect(audioFor(m, variant('aud'))?.name).toBe('main');
		const noDefault = { ...m, audio: m.audio.slice(0, -1) };
		expect(audioFor(noDefault, variant('aud'))?.name).toBe('auto');
		expect(audioFor(m, variant(null))).toBeNull();
		expect(audioFor(m, variant('missing'))).toBeNull();
	});
});
