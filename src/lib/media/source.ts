/**
 * Rep 0: CMAF segments cut on demand from a film the host never reads whole.
 *
 * mp4box's `onSegment` is not used for media segments: it cuts on a
 * sample-count grid ANDed with the RAP table, and `seek()` shifts where later
 * cuts fall, so its boundaries are not addressable. Cut points are planned
 * here from the sample table and each segment is built with `createFragment`,
 * so segment N is a pure function of N. The sample table also gives its byte
 * range, so only that range is read.
 *
 * Nothing retains the file. The parsed sample table is the one resident cost.
 */

import {
	createFile,
	DataStream,
	MP4BoxBuffer,
	type ISOFile,
	type Movie,
	type Sample
} from 'mp4box';
import {
	NATIVE_REP,
	SEGMENT_CACHE_BYTES,
	SEGMENT_TARGET_SEC,
	type ProbeResult,
	type SegmentEntry,
	type TrackIndex
} from '$lib/media/types';
import { INIT_SEGMENT, segKey, type Track } from '$lib/protocol/control';
import type { ByteSource } from '$lib/media/bytes';
import { SegmentCache } from '$lib/media/segment-cache';

/** mp4box does not export the box classes by name; borrow the type off the API. */
type Trak = ReturnType<ISOFile['getTrackById']>;

/** Read granularity while walking boxes looking for the moov. */
const INDEX_READ_BYTES = 1024 * 1024;

/** Tail fallback for moov-at-end files, doubled until the moov is covered. */
const TAIL_START_BYTES = 2 * 1024 * 1024;
const TAIL_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Sample spans closer together than this are merged into one read: the other
 * track's bytes sit between a segment's samples. Larger holes are skipped.
 */
const READ_GAP_TOLERANCE = 256 * 1024;

export type Source = {
	readonly probe: ProbeResult;
	readonly videoIndex: TrackIndex | null;
	/** One per soundtrack, in `probe.soundtracks` order. */
	readonly audioIndexes: readonly TrackIndex[];
	readonly durationSec: number;
	/** See `Origin.leadInSec`. */
	readonly leadInSec: number;
	/** `repId` as `Origin` has it, and only rep 0 of the video: the source is rep 0. */
	getInit(repId: number, track: Track): Promise<Uint8Array>;
	getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array>;
	close(): void;
};

/** Inclusive sample range for one segment. */
type SegPlan = { start: number; end: number };

function fourcc(bytes: Uint8Array, at: number): string {
	return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

/** Container boxes on the path to a `trun`. */
const TRUN_PARENTS = new Set(['moof', 'traf']);
const TRUN_FLAG_CTS = 0x000800;
const TRUN_FLAG_DATA_OFFSET = 0x000001;
const TRUN_FLAG_FIRST_FLAGS = 0x000004;
const TRUN_FLAG_DURATION = 0x000100;
const TRUN_FLAG_SIZE = 0x000200;
const TRUN_FLAG_FLAGS = 0x000400;

/**
 * Marks every `trun` that carries a negative composition offset as version 1,
 * in place.
 *
 * mp4box's `createFragment` writes `sample_composition_time_offset` as the
 * signed `cts - dts` but always stamps the box version 0, under which the
 * field is unsigned. Sources with `ctts` v1 (ffmpeg `-movflags
 * negative_cts_offsets`, some GPAC output) have negative offsets.
 */
export function fixTrunVersions(bytes: Uint8Array): Uint8Array {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const walk = (start: number, end: number): void => {
		let at = start;
		while (at + 8 <= end) {
			let size = view.getUint32(at);
			const type = fourcc(bytes, at + 4);
			let header = 8;
			if (size === 1) {
				// 64-bit largesize.
				size = Number(view.getBigUint64(at + 8));
				header = 16;
			} else if (size === 0) {
				size = end - at;
			}
			if (size < header || at + size > end) return; // malformed: leave the rest alone
			if (TRUN_PARENTS.has(type)) walk(at + header, at + size);
			else if (type === 'trun') fixTrun(at + header, at + size);
			at += size;
		}
	};
	const fixTrun = (start: number, end: number): void => {
		if (start + 8 > end) return;
		const version = bytes[start];
		const flags = view.getUint32(start) & 0xffffff;
		if (version !== 0 || !(flags & TRUN_FLAG_CTS)) return;
		const count = view.getUint32(start + 4);
		let at = start + 8;
		if (flags & TRUN_FLAG_DATA_OFFSET) at += 4;
		if (flags & TRUN_FLAG_FIRST_FLAGS) at += 4;
		const perSample =
			(flags & TRUN_FLAG_DURATION ? 4 : 0) +
			(flags & TRUN_FLAG_SIZE ? 4 : 0) +
			(flags & TRUN_FLAG_FLAGS ? 4 : 0);
		for (let i = 0; i < count; i++) {
			const ctsAt = at + perSample;
			if (ctsAt + 4 > end) return;
			// Bit 31 set is a negative offset in the bytes as written.
			if (bytes[ctsAt] & 0x80) {
				bytes[start] = 1;
				return;
			}
			at = ctsAt + 4;
		}
	};
	walk(0, bytes.byteLength);
	return bytes;
}

type TrackState = {
	trackId: number;
	trak: Trak;
	samples: Sample[];
	plans: SegPlan[];
	index: TrackIndex;
	init: Uint8Array;
};

/** Serializes extraction: the parser holds mutable per-track cursors and a shared buffer list. */
export class Mutex {
	#tail: Promise<unknown> = Promise.resolve();

	run<T>(fn: () => Promise<T>): Promise<T> {
		// Both arms run `fn`: a rejected predecessor must not cancel its successor.
		const out = this.#tail.then(fn, fn);
		this.#tail = out.then(
			() => undefined,
			() => undefined
		);
		return out;
	}
}

/**
 * Walks boxes until the moov is parsed. Following the parser's returned
 * position skips the mdat of a moov-at-end file: once the mdat header is
 * parsed, the next parse position is already past it.
 */
async function readMoov(file: ByteSource, iso: ISOFile): Promise<Movie> {
	let info: Movie | undefined;
	// Read through a call so control-flow analysis does not narrow away the
	// assignment that happens inside the callback.
	const ready = () => info;
	iso.onReady = (movie) => {
		info = movie;
	};

	let pos = 0;
	while (pos < file.size) {
		const end = Math.min(pos + INDEX_READ_BYTES, file.size);
		const buf = await file.read(pos, end);
		const next = iso.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, pos));
		const got = ready();
		if (got) return got;
		pos = next !== undefined && next > pos ? next : end;
	}

	// A bogus mdat size, or zero meaning "to EOF", never yields a parse position
	// on the trailing moov, so walk the tail back instead. The parser already
	// has the buffer at offset 0 that it needs to stay initialized.
	for (let want = TAIL_START_BYTES; want < file.size * 2 && want <= TAIL_MAX_BYTES; want *= 2) {
		const start = Math.max(0, file.size - want);
		const buf = await file.read(start, file.size);
		iso.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, start));
		const got = ready();
		if (got) return got;
	}

	throw new Error(
		'source: no moov box in the head or the last 64MB of the file, so it cannot be segmented'
	);
}

/**
 * Cuts video at the first sync sample at or after each target, so segments run
 * at least SEGMENT_TARGET_SEC; snapping to the nearest sync sample would emit
 * runts on long-GOP files. Never cuts mid-GOP, so sparse keyframes give long
 * segments (the probe rejects a gap past MAX_RAP_GAP_SEC).
 */
function planByRap(samples: Sample[], targetTicks: number): SegPlan[] {
	const plans: SegPlan[] = [];
	let start = 0;
	while (start < samples.length) {
		const boundary = samples[start].dts + targetTicks;
		let next = -1;
		// `start` advances to `next` each round, so this scan is linear overall.
		for (let i = start + 1; i < samples.length; i++) {
			if (samples[i].is_sync && samples[i].dts >= boundary) {
				next = i;
				break;
			}
		}
		if (next === -1) {
			plans.push({ start, end: samples.length - 1 });
			break;
		}
		plans.push({ start, end: next - 1 });
		start = next;
	}
	return plans;
}

/**
 * Cuts a track at the given decode times, snapping to the first sample at or
 * after each one. Audio lands within one frame of the video boundary.
 */
function planBySplits(samples: Sample[], splits: number[]): SegPlan[] {
	const plans: SegPlan[] = [];
	let start = 0;
	let cursor = 1;
	for (const split of splits) {
		let next = -1;
		for (let i = cursor; i < samples.length; i++) {
			if (samples[i].dts >= split) {
				next = i;
				break;
			}
		}
		if (next === -1) break; // track ends before this boundary
		cursor = next + 1;
		if (next <= start) continue; // boundary too close to advance a frame
		plans.push({ start, end: next - 1 });
		start = next;
	}
	plans.push({ start, end: samples.length - 1 });
	return plans;
}

/**
 * Where the last frame shown ends, in media time. With B-frames this is past
 * `sampleEnd`, where the last frame decoded ends, by the reorder delay.
 */
function presentationEnd(samples: Sample[]): number {
	let end = 0;
	for (const s of samples) end = Math.max(end, s.cts + s.duration);
	return end;
}

function sampleEnd(samples: Sample[]): number {
	const last = samples[samples.length - 1];
	return last.dts + last.duration;
}

type Edit = { offset: number; durationSec: number | null };

const NO_EDIT: Edit = { offset: 0, durationSec: null };

/**
 * A track's edit list reduced to "start `offset` in, and play for this long":
 * optional leading empty edits (a track that starts late) followed by a single
 * media edit at rate 1. That covers B-frame reorder delay, AAC priming and a
 * trim made without re-encoding.
 *
 * Null means a timeline a segment index cannot express: several media edits,
 * a rate other than 1, or a start before the first sample. That is not "no
 * edit": the caller leaves such a track's edit list in its init segment.
 */
function readEdit(trak: NonNullable<Trak>, movieTimescale: number): Edit | null {
	const entries = trak.edts?.elst?.entries ?? [];
	if (entries.length === 0) return NO_EDIT;
	const timescale = trak.mdia.mdhd.timescale;
	let delay = 0;
	let i = 0;
	while (i < entries.length && entries[i].media_time === -1) {
		delay += entries[i].segment_duration;
		i++;
	}
	const edit = entries[i];
	if (!edit || i + 1 !== entries.length) return null;
	if (edit.media_rate_integer !== 1 || edit.media_rate_fraction !== 0) return null;
	if (movieTimescale <= 0) return null;

	const offset = edit.media_time - Math.round((delay * timescale) / movieTimescale);
	if (offset < 0) return null;
	return {
		offset,
		durationSec: edit.segment_duration > 0 ? edit.segment_duration / movieTimescale : null
	};
}

/**
 * How far before the edit's start the stream has to begin, in track units.
 *
 * An edit may start mid-GOP. A segmented stream discards everything before the
 * start of its timeline on append, and a discarded keyframe takes its GOP with
 * it, so the timeline starts at the keyframe instead and the host accounts for
 * the difference (`leadInSec`). Zero when the edit starts on a keyframe.
 */
function leadIn(samples: Sample[], offset: number): number {
	let keyframe = -1;
	for (const s of samples) {
		if (s.is_sync && s.cts <= offset && s.cts > keyframe) keyframe = s.cts;
	}
	// No keyframe at or before the start: the track begins late, and there is
	// nothing ahead of the edit to keep.
	return keyframe < 0 ? 0 : offset - keyframe;
}

const BOX_HEADER_BYTES = 8;

/** The direct children of the box body spanning [from, to), as type and extent. */
function childBoxes(
	bytes: Uint8Array,
	from: number,
	to: number
): { type: string; start: number; end: number }[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out: { type: string; start: number; end: number }[] = [];
	let at = from;
	while (at + BOX_HEADER_BYTES <= to) {
		const size = view.getUint32(at);
		// A 64-bit or to-end-of-file size never appears inside an init segment's
		// moov; stop rather than misread one.
		if (size < BOX_HEADER_BYTES || at + size > to) break;
		const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
		out.push({ type, start: at, end: at + size });
		at += size;
	}
	return out;
}

/**
 * Takes the edit list out of an init segment by retitling its box `free`, so
 * no size field in the moov has to change.
 *
 * The edit is stated once, as the manifest's presentationTimeOffset. Left in
 * the init segment too, it would be applied twice where MSE reads edit lists
 * (Chromium) and once where it does not.
 */
export function withoutEditList(init: Uint8Array): Uint8Array {
	const out = init.slice();
	for (const moov of childBoxes(out, 0, out.byteLength)) {
		if (moov.type !== 'moov') continue;
		for (const trak of childBoxes(out, moov.start + BOX_HEADER_BYTES, moov.end)) {
			if (trak.type !== 'trak') continue;
			for (const box of childBoxes(out, trak.start + BOX_HEADER_BYTES, trak.end)) {
				if (box.type === 'edts') out.set([0x66, 0x72, 0x65, 0x65], box.start + 4); // 'free'
			}
		}
	}
	return out;
}

function buildIndex(
	track: Track,
	timescale: number,
	samples: Sample[],
	plans: SegPlan[],
	edit: Edit
): TrackIndex {
	const end = sampleEnd(samples);
	const segments: SegmentEntry[] = plans.map((plan, i) => {
		const time = samples[plan.start].dts;
		const until = i + 1 < plans.length ? samples[plans[i + 1].start].dts : end;
		return { index: i, time, duration: until - time };
	});
	return {
		track,
		timescale,
		durationSec: (end - samples[0].dts) / timescale,
		presentationOffset: edit.offset,
		presentationEnd: presentationEnd(samples),
		presentationDurationSec: edit.durationSec,
		segments
	};
}

/**
 * Byte ranges covering samples [from, to], merged across small gaps. Sorted,
 * not assumed ascending: a mangled stsc/stco pairing must not corrupt silently.
 */
function readRanges(samples: Sample[], from: number, to: number): { start: number; end: number }[] {
	const spans: { start: number; end: number }[] = [];
	for (let i = from; i <= to; i++) {
		spans.push({ start: samples[i].offset, end: samples[i].offset + samples[i].size });
	}
	spans.sort((a, b) => a.start - b.start);

	const merged: { start: number; end: number }[] = [];
	for (const span of spans) {
		const last = merged[merged.length - 1];
		if (last && span.start - last.end <= READ_GAP_TOLERANCE) {
			last.end = Math.max(last.end, span.end);
		} else {
			merged.push({ ...span });
		}
	}
	return merged;
}

export async function createSource(file: ByteSource, probe: ProbeResult): Promise<Source> {
	const iso = createFile(false); // discard mdat payloads: we feed sample bytes ourselves
	const info = await readMoov(file, iso);

	if (info.isFragmented) {
		throw new Error(
			'source: this file is already fragmented (fMP4), which the passthrough origin cannot index'
		);
	}

	const videoTrack = info.videoTracks[0];
	// The probe's soundtracks, in its order: that order is the audio rep id.
	const audioTracks = probe.soundtracks.map((s) => {
		const t = info.audioTracks.find((a) => a.id === s.info.id);
		if (!t) throw new Error(`source: the file has no audio track ${s.info.id}`);
		return t;
	});
	if (!videoTrack && audioTracks.length === 0) {
		throw new Error('source: the file has no video or audio track to segment');
	}

	const videoTrak = videoTrack ? iso.getTrackById(videoTrack.id) : undefined;
	const audioTraks = audioTracks.map((t) => iso.getTrackById(t.id));
	const videoSamples = videoTrak?.samples ?? [];

	if (videoTrak && videoSamples.length === 0) {
		throw new Error('source: the video track has an empty sample table');
	}
	if (audioTraks.some((trak) => !trak || trak.samples.length === 0)) {
		throw new Error('source: an audio track has an empty sample table');
	}

	// Read before initializeSegmentation(), for the same reason the plans are made first.
	const videoEdit = videoTrak ? readEdit(videoTrak, info.timescale) : NO_EDIT;
	const audioEdits = audioTraks.map((trak) => readEdit(trak, info.timescale));

	// One lead-in for the whole stream, set by the track with keyframes to
	// respect: video if there is any, since every audio sample is a keyframe.
	const leadTrak = videoTrak ?? audioTraks[0];
	const leadEdit = videoTrak ? videoEdit : audioEdits[0];
	const leadInSec =
		leadTrak && leadEdit
			? leadIn(leadTrak.samples, leadEdit.offset) / leadTrak.mdia.mdhd.timescale
			: 0;

	// A track's edit as the stream states it: starting `leadInSec` early, and so
	// running that much longer. Audio may not have that much before its own edit;
	// it then starts where its samples do and leads the picture by the shortfall.
	const streamEdit = (edit: Edit | null, timescale: number): Edit => {
		if (!edit) return NO_EDIT;
		return {
			offset: Math.max(0, edit.offset - Math.round(leadInSec * timescale)),
			durationSec: edit.durationSec === null ? null : edit.durationSec + leadInSec
		};
	};

	// Plan before initializeSegmentation(): it calls resetTables(), which strips
	// stss and the rest of the sample tables out of the moov. `is_sync` is
	// mp4box's parse of stss, and is true for every sample when the track has no
	// stss (all-intra), where any boundary is legal.
	const videoPlans = videoTrak
		? planByRap(videoSamples, SEGMENT_TARGET_SEC * videoTrak.mdia.mdhd.timescale)
		: [];

	/**
	 * A soundtrack cut where the video is, so a segment of sound covers the
	 * same stretch of film as the picture's. Each soundtrack has its own
	 * timescale and frame size, so each gets its own plan off the same splits.
	 */
	const planAudio = (audioTrak: Trak): SegPlan[] => {
		const audioSamples = audioTrak.samples;
		const audioTimescale = audioTrak.mdia.mdhd.timescale;
		const splits: number[] = [];
		if (videoTrak) {
			const videoTimescale = videoTrak.mdia.mdhd.timescale;
			for (let i = 1; i < videoPlans.length; i++) {
				const dts = videoSamples[videoPlans[i].start].dts;
				splits.push(Math.round((dts * audioTimescale) / videoTimescale));
			}
		}
		// Audio that outlasts the last video boundary (or has no video) keeps
		// cutting on the target grid. A split is taken only if a whole segment's
		// worth of audio follows it; otherwise the remainder extends the last
		// segment. Audio routinely outruns video by a frame or two, and that must
		// not become a runt segment of its own.
		const audioEnd = sampleEnd(audioSamples);
		const step = SEGMENT_TARGET_SEC * audioTimescale;
		for (
			let t = (splits[splits.length - 1] ?? audioSamples[0].dts) + step;
			audioEnd - t >= step;
			t += step
		) {
			splits.push(t);
		}
		return planBySplits(audioSamples, splits);
	};
	const audioPlans = audioTraks.map(planAudio);

	// Registering the tracks gives initializeSegmentation() something to emit.
	// nbSamples is inert because start() is never called, but mp4box 2.x
	// requires every fragmented track to share one value.
	const fps =
		probe.video && probe.video.fps > 0
			? probe.video.fps
			: videoTrak
				? videoSamples.length / (sampleEnd(videoSamples) / videoTrak.mdia.mdhd.timescale)
				: 0;
	const nbSamples = Math.max(1, Math.round(SEGMENT_TARGET_SEC * fps) || 1);
	if (videoTrack) iso.setSegmentOptions(videoTrack.id, null, { nbSamples, rapAlignement: true });
	for (const t of audioTracks) {
		iso.setSegmentOptions(t.id, null, { nbSamples, rapAlignement: true });
	}

	const inits = iso.initializeSegmentation('per-track');
	const initFor = (id: number): Uint8Array => {
		const found = inits.find((entry) => entry.id === id);
		if (!found) throw new Error(`source: mp4box produced no init segment for track ${id}`);
		return new Uint8Array(found.buffer);
	};
	// The edit goes into the manifest or stays in the init segment, never both.
	const initWith = (id: number, edit: Edit | null): Uint8Array =>
		edit ? withoutEditList(initFor(id)) : initFor(id);

	const stateOf = (
		track: Track,
		trackId: number,
		trak: Trak,
		plans: SegPlan[],
		edit: Edit | null
	): TrackState => ({
		trackId,
		trak,
		samples: trak.samples,
		plans,
		index: buildIndex(
			track,
			trak.mdia.mdhd.timescale,
			trak.samples,
			plans,
			streamEdit(edit, trak.mdia.mdhd.timescale)
		),
		init: initWith(trackId, edit)
	});
	const videoState =
		videoTrack && videoTrak
			? stateOf('video', videoTrack.id, videoTrak, videoPlans, videoEdit)
			: null;
	const audioStates = audioTracks.map((t, i) =>
		stateOf('audio', t.id, audioTraks[i], audioPlans[i], audioEdits[i])
	);
	const allStates = [...(videoState ? [videoState] : []), ...audioStates];

	// The moov is parsed into boxes; drop the bytes it came from.
	iso.stream.buffers.length = 0;

	const cache = new SegmentCache(SEGMENT_CACHE_BYTES);
	const inflight = new Map<string, Promise<Uint8Array>>();
	const mutex = new Mutex();
	let closed = false;

	const stateFor = (repId: number, track: Track): TrackState => {
		const state =
			track === 'video' ? (repId === NATIVE_REP ? videoState : null) : audioStates[repId];
		if (!state) throw new Error(`source: the file has no ${track} rep ${repId}`);
		return state;
	};

	const getInit = async (repId: number, track: Track): Promise<Uint8Array> => {
		if (closed) throw new Error('source: closed');
		return stateFor(repId, track).init;
	};

	async function extract(repId: number, track: Track, segIdx: number): Promise<Uint8Array> {
		// close() empties the sample tables. A job queued behind the mutex must fail
		// as closed rather than index into them.
		if (closed) throw new Error('source: closed');

		const state = stateFor(repId, track);
		const plan = state.plans[segIdx];
		if (!plan) {
			throw new Error(
				`source: ${track} segment ${segIdx} is out of range (${state.plans.length} segments)`
			);
		}

		const ranges = readRanges(state.samples, plan.start, plan.end);
		let mdatBytes = 0;
		for (let i = plan.start; i <= plan.end; i++) mdatBytes += state.samples[i].size;

		try {
			// The reads are inside the try because insertBuffer hands the parser a
			// reference it keeps. If a later read rejects (the file moved, the link
			// stopped answering), the finally still clears the ranges already inserted.
			for (const range of ranges) {
				const buf = await file.read(range.start, range.end);
				if (closed) throw new Error('source: closed while reading');
				const mp4buf = MP4BoxBuffer.fromArrayBuffer(buf, range.start);
				// appendBuffer would re-run the box parser over media bytes; insertBuffer
				// only makes them findable. usedBytes is what appendBuffer would have zeroed.
				mp4buf.usedBytes = 0;
				iso.stream.insertBuffer(mp4buf);
			}

			// createMoof stamps mfhd.sequence_number from a running counter, which
			// would make a segment's bytes depend on how many were built before it.
			// Segments are content-addressed, and a cache miss must regenerate what the
			// hit served, so pin it to the index.
			iso.nextMoofNumber = segIdx;

			// Presize the DataStream: left to grow, it doubles from zero and copies at
			// every step. mdatBytes is exact; the rest bounds the moof (about 92 bytes
			// plus 16 per sample). Underestimating is safe.
			const capacity = 256 + 20 * (plan.end - plan.start + 1) + 8 + mdatBytes;

			// tfdt.baseMediaDecodeTime is the sample's absolute dts, so segment N does
			// not depend on what was produced before it. The declared return type omits
			// it, but this yields undefined when a sample's bytes are missing.
			const stream: DataStream | undefined = iso.createFragment(
				state.trackId,
				plan.start,
				plan.end,
				new DataStream(capacity)
			);
			if (!stream) {
				throw new Error(
					`source: ${track} segment ${segIdx} is missing sample data, so the index disagrees with the file`
				);
			}
			// Slice to what was written: with spare capacity the stream reports the
			// whole buffer, and its tail is uninitialized.
			return fixTrunVersions(new Uint8Array(stream.buffer, 0, stream.getPosition()).slice());
		} finally {
			// releaseUsedSamples() only walks forward from lastValidSample, so it frees
			// nothing after a backwards seek. Release exactly what this extraction
			// allocated, bounded by the live table: close() may have emptied it.
			for (let i = plan.start; i <= plan.end && i < state.samples.length; i++) {
				iso.releaseSample(state.trak, i);
			}
			iso.stream.buffers.length = 0;
		}
	}

	return {
		probe,
		videoIndex: videoState?.index ?? null,
		audioIndexes: audioStates.map((st) => st.index),
		leadInSec,
		durationSec:
			probe.durationSec > 0
				? probe.durationSec
				: Math.max(0, ...allStates.map((st) => st.index.durationSec)),

		getInit,

		getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array> {
			if (closed) return Promise.reject(new Error('source: closed'));
			if (segIdx === INIT_SEGMENT) return getInit(repId, track);

			const key = segKey(repId, track, segIdx);
			const hit = cache.get(key);
			if (hit) return Promise.resolve(hit);

			// Concurrent requests for the same segment share one extraction.
			const pending = inflight.get(key);
			if (pending) return pending;

			const job = mutex
				.run(async () => {
					const cached = cache.get(key);
					if (cached) return cached;
					const bytes = await extract(repId, track, segIdx);
					cache.put(key, bytes);
					return bytes;
				})
				.finally(() => {
					inflight.delete(key);
				});
			inflight.set(key, job);
			return job;
		},

		close(): void {
			closed = true;
			cache.clear();
			inflight.clear();
			iso.stream.buffers.length = 0;
			iso.onReady = undefined;
			// The traks hold the sample tables, the only large thing left; drop them now.
			for (const state of allStates) state.samples.length = 0;
		}
	};
}
