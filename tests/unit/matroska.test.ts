import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readMatroskaIndex, fileReader } from '$lib/media/matroska/index';
import {
	createMatroskaSource,
	planAudioStarts,
	planVideoStarts,
	probeMatroska
} from '$lib/media/matroska/source';
import type { ProbeResult } from '$lib/media/types';

const fixture = (name: string) => Bun.file(join(import.meta.dir, '..', 'fixtures', name));
const asFile = (name: string) => fixture(name) as unknown as File;

describe('readMatroskaIndex', () => {
	test('reads the Cues an ffmpeg-written MKV keeps at the end', async () => {
		const blob = fixture('h264-aac.mkv');
		const idx = await readMatroskaIndex(fileReader(blob), blob.size);
		expect(idx).not.toBeNull();
		expect(idx!.timestampScale).toBe(1_000_000);
		expect(idx!.tracks.map((t) => t.type)).toEqual(['video', 'audio']);
		// A keyframe every 48 frames at 24 fps.
		expect(idx!.cues.get(1)!.slice(0, 3)).toEqual([0, 2000, 4000]);
	});

	test('a live recording has no Cues, and says so rather than failing', async () => {
		const blob = fixture('no-cues.webm');
		const idx = await readMatroskaIndex(fileReader(blob), blob.size);
		expect(idx).not.toBeNull();
		expect(idx!.cues.size).toBe(0);
	});

	test('an MP4 is not Matroska', async () => {
		const blob = fixture('tiny-60s.mp4');
		expect(await readMatroskaIndex(fileReader(blob), blob.size)).toBeNull();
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
		expect(p!.video!.codec).toStartWith('avc1.');
		expect(p!.video!.description).toBeDefined();
		expect(p!.audio!.codec).toBe('mp4a.40.2');
		expect(p!.video!.maxRapGapSec).toBeCloseTo(2, 1);
	});

	test('a file without Cues is indexed by walking it, when it is small', async () => {
		const p = await probeMatroska(asFile('no-cues.webm'));
		expect(p!.problem).toBeNull();
		expect(p!.video!.maxRapGapSec).toBeCloseTo(2, 1);
	});
});

describe('createMatroskaSource', () => {
	const probe = { durationSec: 0 } as ProbeResult;

	for (const name of ['h264-aac.mkv', 'vp9-opus.webm', 'h264-vorbis.mkv', 'no-cues.webm']) {
		test(`${name}: every segment packages, and the grid covers the film`, async () => {
			const src = await createMatroskaSource(asFile(name), probe);
			try {
				for (const index of [src.videoIndex!, src.audioIndex!]) {
					const segs = index.segments;
					for (let i = 1; i < segs.length; i++) {
						expect(segs[i].time).toBe(segs[i - 1].time + segs[i - 1].duration);
					}
					for (let i = 0; i < segs.length; i++) {
						const bytes = await src.getSegment(index.track, i);
						expect(bytes.byteLength).toBeGreaterThan(0);
					}
				}
			} finally {
				src.close();
			}
		});
	}

	test('segment N is a pure function of N, and so is the init segment', async () => {
		const a = await createMatroskaSource(asFile('h264-aac.mkv'), probe);
		const b = await createMatroskaSource(asFile('h264-aac.mkv'), probe);
		try {
			for (const track of ['video', 'audio'] as const) {
				// Different orders, so nothing can depend on what was made first.
				const last = a.videoIndex!.segments.length - 1;
				const fromA = await a.getSegment(track, last);
				await b.getSegment(track, 0);
				const fromB = await b.getSegment(track, last);
				expect(Buffer.compare(Buffer.from(fromA), Buffer.from(fromB))).toBe(0);
				const initA = await a.getInit(track);
				const initB = await b.getInit(track);
				expect(Buffer.compare(Buffer.from(initA), Buffer.from(initB))).toBe(0);
			}
		} finally {
			a.close();
			b.close();
		}
	});

	test('negative opening timestamps are shifted and stated as a presentation offset', async () => {
		const src = await createMatroskaSource(asFile('h264-aac.mkv'), probe);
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
