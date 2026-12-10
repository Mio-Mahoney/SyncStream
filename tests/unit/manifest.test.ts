import { describe, expect, test } from 'bun:test';
import { buildMpd } from '$lib/media/manifest';
import { manifestRungs } from '$lib/media/shaka/rungs';
import type { RepresentationInfo, TrackIndex } from '$lib/media/types';

const index = (track: 'video' | 'audio', timescale: number): TrackIndex => ({
	track,
	timescale,
	durationSec: 8,
	presentationOffset: 0,
	presentationEnd: 8 * timescale,
	presentationDurationSec: null,
	segments: [
		{ index: 0, time: 0, duration: 4 * timescale },
		{ index: 1, time: 4 * timescale, duration: 4 * timescale }
	]
});

const videoRep = (repId: number, height: number, codec: string): RepresentationInfo => ({
	repId,
	track: 'video',
	codec,
	mimeType: 'video/mp4',
	bandwidth: 1000 * height,
	width: Math.round((height * 16) / 9),
	height
});

const audioRep = (repId: number, codec = 'mp4a.40.2'): RepresentationInfo => ({
	repId,
	track: 'audio',
	codec,
	mimeType: 'audio/mp4',
	bandwidth: 128_000,
	audioChannels: 2,
	audioSampleRate: 48_000
});

const audioSets = (mpd: string): string[] =>
	[...mpd.matchAll(/<AdaptationSet[^>]*contentType="audio"[\s\S]*?<\/AdaptationSet>/g)].map(
		(m) => m[0]
	);

describe('buildMpd', () => {
	const mpd = buildMpd({
		durationSec: 8,
		video: {
			index: index('video', 90_000),
			reps: [videoRep(0, 1080, 'hvc1.2.4.L120.90'), videoRep(1, 720, 'avc1.640020')]
		},
		soundtracks: [
			{ index: index('audio', 48_000), rep: audioRep(0), language: 'en', label: 'English' }
		]
	});

	test('REVIEW F-18: the audio set carries exactly the representations it was given', () => {
		const sets = audioSets(mpd);
		expect(sets).toHaveLength(1);
		expect(sets[0].match(/<Representation /g)?.length).toBe(1);
	});

	test('the rung reader and the writer agree on the shape', () => {
		expect(manifestRungs(mpd, (t) => !/hvc1/.test(t))).toEqual([
			{ repId: 0, height: 1080, playable: false },
			{ repId: 1, height: 720, playable: true }
		]);
	});

	test('the presentation duration is measured off the emitted timeline', () => {
		expect(mpd).toContain('mediaPresentationDuration="PT8S"');
	});

	test('attribute values are escaped', () => {
		const odd = buildMpd({
			durationSec: 8,
			video: { index: index('video', 90_000), reps: [videoRep(0, 720, 'avc1"<&')] },
			soundtracks: []
		});
		expect(odd).toContain('codecs="avc1&quot;&lt;&amp;"');
	});
});

describe('buildMpd with several soundtracks', () => {
	const mpd = buildMpd({
		durationSec: 8,
		video: { index: index('video', 90_000), reps: [videoRep(0, 720, 'avc1.640020')] },
		soundtracks: [
			{ index: index('audio', 48_000), rep: audioRep(0), language: 'es', label: 'Español' },
			{
				index: index('audio', 44_100),
				rep: audioRep(1, 'ec-3'),
				language: 'en',
				label: 'English · Director & <cast>'
			}
		]
	});
	const sets = audioSets(mpd);

	test('each soundtrack is a set of its own, on its own grid, under its own rep id', () => {
		expect(sets).toHaveLength(2);
		expect(sets[0]).toContain('timescale="48000"');
		expect(sets[1]).toContain('timescale="44100"');
		expect(sets[0]).toContain('<Representation id="0" codecs="mp4a.40.2"');
		expect(sets[1]).toContain('<Representation id="1" codecs="ec-3"');
		// Set ids are unique in the period: the video set is 0.
		expect(sets.map((set) => /\bid="(\d+)"/.exec(set)?.[1])).toEqual(['1', '2']);
	});

	test('language and label are stated, the label escaped as text', () => {
		expect(sets[0]).toContain('lang="es"');
		expect(sets[0]).toContain('<Label>Español</Label>');
		expect(sets[1]).toContain('lang="en"');
		expect(sets[1]).toContain('<Label>English · Director &amp; &lt;cast&gt;</Label>');
	});

	test('the first soundtrack is the one to start on', () => {
		expect(sets[0]).toContain('value="main"');
		expect(sets[1]).toContain('value="alternate"');
	});

	test('the rung reader still finds only the video', () => {
		expect(manifestRungs(mpd, () => true)).toEqual([{ repId: 0, height: 720, playable: true }]);
	});
});
