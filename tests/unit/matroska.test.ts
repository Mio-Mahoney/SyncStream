import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { byteReader, readMatroskaIndex } from '$lib/media/matroska/index';
import { fileBytes } from '$lib/media/bytes';
import {
	createMatroskaSource,
	planAudioStarts,
	planVideoStarts,
	probeMatroska
} from '$lib/media/matroska/source';
import type { ProbeResult } from '$lib/media/types';

const fixture = (name: string) => Bun.file(join(import.meta.dir, '..', 'fixtures', name));
const asFile = (name: string) => fileBytes(fixture(name) as unknown as File);

/** Every audio track offered as it is: what the probe would accept in a browser that plays them. */
async function offered(name: string): Promise<ProbeResult> {
	const p = await probeMatroska(asFile(name));
	return {
		durationSec: 0,
		soundtracks: p!.facts.audio.map((info, i) => ({
			info,
			action: 'passthrough',
			label: String(i)
		}))
	} as unknown as ProbeResult;
}

describe('readMatroskaIndex', () => {
	test('reads the Cues an ffmpeg-written MKV keeps at the end', async () => {
		const blob = fixture('h264-aac.mkv');
		const idx = await readMatroskaIndex(byteReader(fileBytes(blob as unknown as File)), blob.size);
		expect(idx).not.toBeNull();
		expect(idx!.timestampScale).toBe(1_000_000);
		expect(idx!.tracks.map((t) => t.type)).toEqual(['video', 'audio']);
		// A keyframe every 48 frames at 24 fps.
		expect(idx!.cues.get(1)!.slice(0, 3)).toEqual([0, 2000, 4000]);
	});

	test('a live recording has no Cues, and says so rather than failing', async () => {
		const blob = fixture('no-cues.webm');
		const idx = await readMatroskaIndex(byteReader(fileBytes(blob as unknown as File)), blob.size);
		expect(idx).not.toBeNull();
		expect(idx!.cues.size).toBe(0);
	});

	test('an MP4 is not Matroska', async () => {
		const blob = fixture('tiny-60s.mp4');
		expect(
			await readMatroskaIndex(byteReader(fileBytes(blob as unknown as File)), blob.size)
		).toBeNull();
	});
});

describe('segment planning', () => {
	test('video cuts at the first keyframe at least a target past the last cut', () => {
		expect(planVideoStarts([0, 2, 4, 6, 8, 10], 0)).toEqual([0, 4, 8]);
		expect(planVideoStarts([0, 3, 5, 9], 0)).toEqual([0, 5, 9]);
	});

	test('audio follows the video cuts, then the plain grid, with no runt at the end', () => {
		expect(planAudioStarts([0, 4, 8], 0, 20)).toEqual([0, 4, 8, 12, 16]);
		expect(planAudioStarts([0, 4, 8], 0, 19)).toEqual([0, 4, 8, 12]);
		expect(planAudioStarts([0, 4], -0.02, 9)).toEqual([-0.02, 4]);
	});
});

describe('probeMatroska', () => {
	test('names the codecs as WebCodecs and MSE spell them', async () => {
		const p = await probeMatroska(asFile('h264-aac.mkv'));
		expect(p!.problem).toBeNull();
		expect(p!.facts.video!.codec).toStartWith('avc1.');
		expect(p!.facts.video!.description).toBeDefined();
		expect(p!.facts.audio.map((a) => a.codec)).toEqual(['mp4a.40.2']);
		expect(p!.facts.video!.maxRapGapSec).toBeCloseTo(2, 1);
	});

	test('a file without Cues is indexed by walking it, when it is small', async () => {
		const p = await probeMatroska(asFile('no-cues.webm'));
		expect(p!.problem).toBeNull();
		expect(p!.facts.video!.maxRapGapSec).toBeCloseTo(2, 1);
	});

	test('every audio track is a soundtrack, with its language, title and default flag (a title that only names the language is dropped)', async () => {
		const p = await probeMatroska(asFile('multi-audio.mkv'));
		expect(p!.problem).toBeNull();
		expect(p!.facts.audio.map((a) => [a.codec, a.language, a.title, a.isDefault])).toEqual([
			['ec-3', 'en', null, true],
			['mp4a.40.2', 'es', null, false],
			['mp4a.40.2', 'en', "Director's commentary", false]
		]);
	});
});

describe('createMatroskaSource', () => {
	const names = [
		'h264-aac.mkv',
		'vp9-opus.webm',
		'h264-vorbis.mkv',
		'no-cues.webm',
		'multi-audio.mkv'
	];
	for (const name of names) {
		test(`${name}: every segment packages, and the grid covers the film`, async () => {
			const src = await createMatroskaSource(asFile(name), await offered(name));
			try {
				const reps = [
					{ repId: 0, index: src.videoIndex! },
					...src.audioIndexes.map((index, repId) => ({ repId, index }))
				];
				for (const { repId, index } of reps) {
					const segs = index.segments;
					for (let i = 1; i < segs.length; i++) {
						expect(segs[i].time).toBe(segs[i - 1].time + segs[i - 1].duration);
					}
					for (let i = 0; i < segs.length; i++) {
						const bytes = await src.getSegment(repId, index.track, i);
						expect(bytes.byteLength).toBeGreaterThan(0);
					}
				}
			} finally {
				src.close();
			}
		});
	}

	test('segment N is a pure function of N, and so is the init segment', async () => {
		const probe = await offered('h264-aac.mkv');
		const a = await createMatroskaSource(asFile('h264-aac.mkv'), probe);
		const b = await createMatroskaSource(asFile('h264-aac.mkv'), probe);
		try {
			for (const track of ['video', 'audio'] as const) {
				// Different orders, so nothing can depend on what was made first.
				const last = a.videoIndex!.segments.length - 1;
				const fromA = await a.getSegment(0, track, last);
				await b.getSegment(0, track, 0);
				const fromB = await b.getSegment(0, track, last);
				expect(Buffer.compare(Buffer.from(fromA), Buffer.from(fromB))).toBe(0);
				const initA = await a.getInit(0, track);
				const initB = await b.getInit(0, track);
				expect(Buffer.compare(Buffer.from(initA), Buffer.from(initB))).toBe(0);
			}
		} finally {
			a.close();
			b.close();
		}
	});

	test('negative opening timestamps are shifted and stated as a presentation offset', async () => {
		const src = await createMatroskaSource(asFile('h264-aac.mkv'), await offered('h264-aac.mkv'));
		try {
			// ffmpeg writes a CodecDelay for AAC priming, about 21 ms.
			const v = src.videoIndex!;
			expect(v.presentationOffset / v.timescale).toBeCloseTo(0.021, 3);
			expect(v.segments[0].time).toBe(v.presentationOffset);
		} finally {
			src.close();
		}
	});
});
