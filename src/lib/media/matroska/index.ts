/**
 * The part of a Matroska (.mkv / .webm) file the segment grid is planned from:
 * the timestamp scale, the track numbers, and the Cues.
 *
 * Why this exists beside Mediabunny, which reads the rest of the file: the
 * origin has to know every keyframe time before the first guest asks for
 * anything, because the static MPD lists the whole segment timeline up front
 * (types.ts TrackIndex). An MP4 carries that in its moov. A Matroska file
 * carries it in its Cues, a compact index near the start or end of the file,
 * and Mediabunny keeps its parse of them private. Asking Mediabunny for every
 * keyframe instead reads every cluster, which is the whole film: the one thing
 * the origin exists not to do.
 *
 * So this module reads only the EBML header, the SeekHead, Info, Tracks and
 * Cues, by byte range, and nothing else. It is deliberately small and knows
 * nothing about blocks, lacing or codecs; those stay in Mediabunny.
 *
 * Pure apart from the `read` callback, so the unit tier runs it against bytes.
 */

import type { ByteSource } from '$lib/media/bytes';

/** Reads [start, end) of the file. May return fewer bytes at EOF. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

export type MatroskaTrackType = 'video' | 'audio' | 'subtitle' | 'other';

export type MatroskaTrack = {
	/** TrackNumber, what blocks and cue points refer to. */
	number: number;
	type: MatroskaTrackType;
	/** CodecDelay in nanoseconds (Opus pre-skip, mostly). Zero when absent. */
	codecDelayNs: number;
};

export type MatroskaIndex = {
	/** Nanoseconds per raw timestamp tick (TimestampScale). 1,000,000 by default. */
	timestampScale: number;
	/** Info/Duration in seconds, or null when the file does not say (live recordings). */
	durationSec: number | null;
	tracks: MatroskaTrack[];
	/**
	 * Cue times per track number, raw ticks, ascending and de-duplicated. Empty
	 * when the file has no Cues at all, which is how MediaRecorder writes WebM.
	 */
	cues: Map<number, number[]>;
};

// EBML element ids, with their length-marker bits kept, as the spec lists them.
const ID = {
	EBML: 0x1a45dfa3,
	Segment: 0x18538067,
	SeekHead: 0x114d9b74,
	Seek: 0x4dbb,
	SeekID: 0x53ab,
	SeekPosition: 0x53ac,
	Info: 0x1549a966,
	TimestampScale: 0x2ad7b1,
	Duration: 0x4489,
	Tracks: 0x1654ae6b,
	TrackEntry: 0xae,
	TrackNumber: 0xd7,
	TrackType: 0x83,
	CodecDelay: 0x56aa,
	Cues: 0x1c53bb6b,
	CuePoint: 0xbb,
	CueTime: 0xb3,
	CueTrackPositions: 0xb7,
	CueTrack: 0xf7,
	Cluster: 0x1f43b675
} as const;

/** Matroska TrackType values. */
const TRACK_TYPES: Record<number, MatroskaTrackType> = { 1: 'video', 2: 'audio', 17: 'subtitle' };

const DEFAULT_TIMESTAMP_SCALE = 1_000_000;

/** Enough for the EBML header, the Segment header and a SeekHead in every muxer we know. */
const HEAD_READ_BYTES = 64 * 1024;

/**
 * Ceilings on the elements read whole. Real Cues for a three-hour film with a
 * keyframe every two seconds run to a few hundred KB; Tracks is a few KB plus
 * codec private data. These only stop a corrupt size field from asking for
 * gigabytes.
 */
const MAX_CUES_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_ELEMENT_BYTES = 16 * 1024 * 1024;

/**
 * How many top-level elements the fallback walk may step over looking for a
 * level-1 element the SeekHead did not point at. Each step is one small read
 * of an element header, clusters included, so this bounds the cost on a file
 * that genuinely has no Cues.
 */
const MAX_TOP_LEVEL_STEPS = 20_000;

/** An element header: where its body is, and how long. `size` is null for "unknown". */
type Header = { id: number; size: number | null; headerLen: number };

/** Reads an element id at `at`, keeping the marker bits. Null if malformed or truncated. */
function readId(b: Uint8Array, at: number): { value: number; len: number } | null {
	if (at >= b.length) return null;
	const first = b[at];
	let len = 1;
	while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
	if (len > 4 || at + len > b.length) return null;
	let value = 0;
	for (let i = 0; i < len; i++) value = value * 256 + b[at + i];
	return { value, len };
}

/** Reads a size vint at `at`. All-ones means unknown size, reported as null. */
function readSize(b: Uint8Array, at: number): { value: number | null; len: number } | null {
	if (at >= b.length) return null;
	const first = b[at];
	let len = 1;
	while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
	if (len > 8 || at + len > b.length) return null;
	let value = first & (0xff >> len);
	let allOnes = value === 0xff >> len;
	for (let i = 1; i < len; i++) {
		value = value * 256 + b[at + i];
		if (b[at + i] !== 0xff) allOnes = false;
	}
	return { value: allOnes ? null : value, len };
}

function readHeader(b: Uint8Array, at: number): Header | null {
	const id = readId(b, at);
	if (!id) return null;
	const size = readSize(b, at + id.len);
	if (!size) return null;
	return { id: id.value, size: size.value, headerLen: id.len + size.len };
}

function readUint(b: Uint8Array, from: number, to: number): number {
	let v = 0;
	for (let i = from; i < to; i++) v = v * 256 + b[i];
	return v;
}

function readFloat(b: Uint8Array, from: number, to: number): number {
	const view = new DataView(b.buffer, b.byteOffset + from, to - from);
	if (to - from === 4) return view.getFloat32(0);
	if (to - from === 8) return view.getFloat64(0);
	return 0;
}

/**
 * Calls `fn` for each child element of the body [from, to). Children with an
 * unknown size cannot be stepped over and end the walk; none of the elements
 * this module reads are allowed one.
 */
function eachChild(
	b: Uint8Array,
	from: number,
	to: number,
	fn: (id: number, bodyStart: number, bodyEnd: number) => void
): void {
	let at = from;
	while (at < to) {
		const h = readHeader(b, at);
		if (!h || h.size === null) return;
		const bodyStart = at + h.headerLen;
		const bodyEnd = bodyStart + h.size;
		if (bodyEnd > to) return;
		fn(h.id, bodyStart, bodyEnd);
		at = bodyEnd;
	}
}

/** Reads a whole element at an absolute file offset: its header and body. */
async function readElement(
	read: RangeReader,
	at: number,
	maxBytes: number
): Promise<{ id: number; body: Uint8Array } | null> {
	const head = await read(at, at + 16);
	const h = readHeader(head, 0);
	if (!h || h.size === null || h.size > maxBytes) return null;
	const body = await read(at + h.headerLen, at + h.headerLen + h.size);
	if (body.length < h.size) return null;
	return { id: h.id, body };
}

function parseInfo(b: Uint8Array): { timestampScale: number; durationTicks: number | null } {
	let timestampScale = DEFAULT_TIMESTAMP_SCALE;
	let durationTicks: number | null = null;
	eachChild(b, 0, b.length, (id, s, e) => {
		if (id === ID.TimestampScale) timestampScale = readUint(b, s, e) || DEFAULT_TIMESTAMP_SCALE;
		else if (id === ID.Duration) durationTicks = readFloat(b, s, e) || null;
	});
	return { timestampScale, durationTicks };
}

function parseTracks(b: Uint8Array): MatroskaTrack[] {
	const tracks: MatroskaTrack[] = [];
	eachChild(b, 0, b.length, (id, s, e) => {
		if (id !== ID.TrackEntry) return;
		let number = 0;
		let type: MatroskaTrackType = 'other';
		let codecDelayNs = 0;
		eachChild(b, s, e, (cid, cs, ce) => {
			if (cid === ID.TrackNumber) number = readUint(b, cs, ce);
			else if (cid === ID.TrackType) type = TRACK_TYPES[readUint(b, cs, ce)] ?? 'other';
			else if (cid === ID.CodecDelay) codecDelayNs = readUint(b, cs, ce);
		});
		if (number > 0) tracks.push({ number, type, codecDelayNs });
	});
	return tracks;
}

function parseCues(b: Uint8Array): Map<number, number[]> {
	const byTrack = new Map<number, number[]>();
	eachChild(b, 0, b.length, (id, s, e) => {
		if (id !== ID.CuePoint) return;
		let time: number | null = null;
		const trackNumbers: number[] = [];
		eachChild(b, s, e, (cid, cs, ce) => {
			if (cid === ID.CueTime) time = readUint(b, cs, ce);
			else if (cid === ID.CueTrackPositions) {
				eachChild(b, cs, ce, (pid, ps, pe) => {
					if (pid === ID.CueTrack) trackNumbers.push(readUint(b, ps, pe));
				});
			}
		});
		if (time === null) return;
		for (const n of trackNumbers) {
			let list = byTrack.get(n);
			if (!list) byTrack.set(n, (list = []));
			list.push(time);
		}
	});
	for (const [n, list] of byTrack) {
		list.sort((a, b) => a - b);
		byTrack.set(
			n,
			list.filter((t, i) => i === 0 || t !== list[i - 1])
		);
	}
	return byTrack;
}

/**
 * Reads the index of a Matroska file. Returns null when the bytes are not
 * Matroska at all, or when the Info or Tracks element cannot be found, which
 * is a damaged file rather than an unusual one.
 */
export async function readMatroskaIndex(
	read: RangeReader,
	fileSize: number
): Promise<MatroskaIndex | null> {
	const head = await read(0, Math.min(HEAD_READ_BYTES, fileSize));

	const ebml = readHeader(head, 0);
	if (!ebml || ebml.id !== ID.EBML || ebml.size === null) return null;
	const segAt = ebml.headerLen + ebml.size;
	const seg = readHeader(head, segAt);
	if (!seg || seg.id !== ID.Segment) return null;
	/** SeekPosition and CueClusterPosition are relative to here. */
	const segmentData = segAt + seg.headerLen;
	const segmentEnd = seg.size === null ? fileSize : Math.min(fileSize, segmentData + seg.size);

	// Level-1 element positions, from the SeekHead where it says, and from
	// walking the top level where it does not.
	const positions = new Map<number, number>();

	const seekHeadAt = segmentData;
	const sh = readHeader(head, seekHeadAt);
	if (sh && sh.id === ID.SeekHead && sh.size !== null) {
		const el = await readElement(read, seekHeadAt, MAX_HEADER_ELEMENT_BYTES);
		if (el) {
			const b = el.body;
			eachChild(b, 0, b.length, (id, s, e) => {
				if (id !== ID.Seek) return;
				let target = 0;
				let pos = -1;
				eachChild(b, s, e, (cid, cs, ce) => {
					if (cid === ID.SeekID) target = readUint(b, cs, ce);
					else if (cid === ID.SeekPosition) pos = readUint(b, cs, ce);
				});
				if (target && pos >= 0 && !positions.has(target)) positions.set(target, segmentData + pos);
			});
		}
	}

	// Anything the SeekHead left out is found by stepping over the top level,
	// one header read per element. Info and Tracks sit before the first
	// cluster in every muxer; Cues may sit after the last one, which is the
	// walk that can be long, and is bounded.
	const wanted = [ID.Info, ID.Tracks, ID.Cues];
	if (wanted.some((id) => !positions.has(id))) {
		let at = segmentData;
		for (let step = 0; step < MAX_TOP_LEVEL_STEPS && at < segmentEnd; step++) {
			const bytes = await read(at, at + 16);
			const h = readHeader(bytes, 0);
			if (!h) break;
			if (!positions.has(h.id)) positions.set(h.id, at);
			if (wanted.every((id) => positions.has(id))) break;
			// An unknown-size cluster (a live recording) cannot be stepped over.
			if (h.size === null) break;
			at += h.headerLen + h.size;
		}
	}

	const infoAt = positions.get(ID.Info);
	const tracksAt = positions.get(ID.Tracks);
	if (infoAt === undefined || tracksAt === undefined) return null;

	const info = await readElement(read, infoAt, MAX_HEADER_ELEMENT_BYTES);
	const tracksEl = await readElement(read, tracksAt, MAX_HEADER_ELEMENT_BYTES);
	if (!info || info.id !== ID.Info || !tracksEl || tracksEl.id !== ID.Tracks) return null;

	const { timestampScale, durationTicks } = parseInfo(info.body);
	const tracks = parseTracks(tracksEl.body);

	let cues = new Map<number, number[]>();
	const cuesAt = positions.get(ID.Cues);
	if (cuesAt !== undefined && cuesAt < fileSize) {
		const el = await readElement(read, cuesAt, MAX_CUES_BYTES);
		if (el && el.id === ID.Cues) cues = parseCues(el.body);
	}

	return {
		timestampScale,
		durationSec: durationTicks === null ? null : (durationTicks * timestampScale) / 1e9,
		tracks,
		cues
	};
}

/** A `RangeReader` over a film's bytes, on disk or behind a link. */
export function byteReader(file: ByteSource): RangeReader {
	return async (start, end) => new Uint8Array(await file.read(start, end));
}
