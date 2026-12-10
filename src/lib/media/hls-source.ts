/**
 * Rep 0 from a stream: an HLS playlist whose pieces are MP4 fragments, passed
 * on to the room as they are (PLAN.md 3, with the film somewhere else again).
 *
 * source.ts cuts rep 0 out of a file. A stream arrives already cut: its
 * pieces are CMAF segments behind one init segment, which is exactly what the
 * origin serves and what the ladder takes as its encoder input. So nothing is
 * re-wrapped here. The stream's own grid becomes rep 0's grid, a segment is
 * the piece the playlist names, and the lower rungs are made from those by
 * the same ladder that makes them for a file - the CMAF contract (PLAN.md
 * 4.1) holding by construction for the same reason it does there.
 *
 * What a file's moov would have said is spread across three places instead:
 *
 *  - The playlist says how many pieces there are and how long each plays.
 *    That is the whole index, and it is approximate: EXTINF is a decimal, not
 *    a count of ticks, and it is all any HLS player has to go on either.
 *  - The init segment says what the tracks are (codec, size, decoder config).
 *  - The first piece says where the stream's clock starts and how its frames
 *    are laid out, which nothing else does. It is wanted first anyway, so it
 *    is fetched whole and kept as segment 0.
 *
 * Time. A stream's clock need not start at zero, and its first frame need not
 * be shown at its first decode time. The presentation starts at the first
 * moment every track has something to show, stated as each track's
 * presentationTimeOffset. Edit lists in the init segment are taken out and
 * not honoured: what a stream's edit list says varies by packager and is
 * ignored by the players streams are tested against, so the raw timestamps of
 * the pieces are the timeline its publisher actually checked.
 */

import { MP4BoxBuffer, type ISOFile } from 'mp4box';
import { FaultError, INIT_SEGMENT, segKey, type Track } from '$lib/protocol/control';
import type { Feed } from '$lib/media/feed';
import {
	audioFor,
	chooseVariant,
	isAudioCodec,
	mediaFault,
	parsePlaylist,
	SAVE_REMEDY,
	type MediaPlaylist,
	type Rendition,
	type Segment,
	type Variant
} from '$lib/media/hls';
import { judgeTracks, playbackChecker, readInit, type InitTracks } from '$lib/media/probe';
import { normalizeLanguage, trackTitle } from '$lib/media/soundtracks';
import type { RemotePlaylist } from '$lib/media/remote';
import { SegmentCache } from '$lib/media/segment-cache';
import { withoutEditList, type Source } from '$lib/media/source';
import {
	NATIVE_REP,
	SEGMENT_CACHE_BYTES,
	type AudioTrackInfo,
	type ProbeResult,
	type TrackIndex,
	type VideoTrackInfo
} from '$lib/media/types';

/** As much of an opened playlist link as a stream is read through. */
export type Stream = Pick<RemotePlaylist, 'url' | 'text' | 'get'>;

/**
 * How far apart two tracks may start and still be treated as starting
 * together, with the later one deciding where the presentation begins. Real
 * streams differ by a frame or two of reorder delay. Past this the gap is
 * part of the film, and trimming it would cut seconds off the other track.
 */
const MAX_START_SPREAD_SEC = 1;

/** What the first piece of a track says about the track's clock. */
export type Timing = {
	timescale: number;
	/** The first sample's decode time: the piece's own tfdt, where the track's timeline starts. */
	firstDts: number;
	/** The earliest presentation time in the piece: when its first frame is shown. */
	firstShown: number;
	/** How far past the end of the last decode the last frame shown runs. Zero without B-frames. */
	reorder: number;
	/** Samples in the piece, and the ticks they span. Their ratio is the frame rate. */
	samples: number;
	span: number;
	/** Whether the piece opens on a sync sample, which is what lets it be played from. */
	keyframe: boolean;
};

type Loaded = { playlist: MediaPlaylist; init: Uint8Array; first: Uint8Array };

type TrackPlan = {
	segments: readonly Segment[];
	/** The init segment as it is served: the stream's own, less its edit list. */
	init: Uint8Array;
	first: Uint8Array;
	index: TrackIndex;
};

type Plan = Partial<Record<Track, TrackPlan>>;

const broken = (detail: string): FaultError => new FaultError({ code: 'damaged', detail });

const MUXED = new FaultError({
	code: 'container',
	detail:
		'This stream keeps its picture and its sound in the same pieces, and only a stream that keeps them apart can be relayed so far.',
	remedy: SAVE_REMEDY
});

/** The browser's word on a variant that states its codecs. */
function playableVariant(variant: Variant): boolean {
	const checker = playbackChecker();
	if (!checker || !variant.codecs) return true;
	return variant.codecs.every((codec) => {
		try {
			return checker.isTypeSupported(
				`${isAudioCodec(codec) ? 'audio' : 'video'}/mp4; codecs="${codec}"`
			);
		} catch {
			return false;
		}
	});
}

async function mediaAt(stream: Stream, url: string): Promise<MediaPlaylist> {
	const playlist = parsePlaylist(new TextDecoder().decode(await stream.get(url)), url);
	if (playlist.kind !== 'media') {
		throw broken('This stream lists other lists where its video should be, and no video.');
	}
	return playlist;
}

async function load(stream: Stream, playlist: MediaPlaylist): Promise<Loaded> {
	const map = playlist.map;
	const first = playlist.segments[0];
	if (!map || !first) throw broken('This stream lists no video at all.');
	const [init, piece] = await Promise.all([
		stream.get(map.url, map.range ?? undefined),
		stream.get(first.url, first.range ?? undefined)
	]);
	return { playlist, init: new Uint8Array(init), first: new Uint8Array(piece) };
}

/**
 * Reads the first piece's sample layout through the parser that already holds
 * its init segment. `at` is where the piece sits in the stream the parser has
 * seen so far, which is straight after the init.
 */
function measure(iso: ISOFile, trackId: number, at: number, first: Uint8Array, what: string) {
	const whole = first.byteOffset === 0 && first.byteLength === first.buffer.byteLength;
	const buf = (whole ? first.buffer : first.slice().buffer) as ArrayBuffer;
	try {
		iso.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, at));
	} catch {
		// Unparseable is the same answer as empty, and is given below.
	}
	const trak = iso.getTrackById(trackId);
	const samples = trak?.samples ?? [];
	// The parser has what it needs from the piece; the bytes are ours to keep.
	iso.stream.buffers.length = 0;
	if (samples.length === 0) {
		throw broken(`The first piece of this stream's ${what} holds nothing that reads as ${what}.`);
	}

	const first0 = samples[0];
	const last = samples[samples.length - 1];
	const decodeEnd = last.dts + last.duration;
	let firstShown = Infinity;
	let shownEnd = 0;
	for (const s of samples) {
		firstShown = Math.min(firstShown, s.cts);
		shownEnd = Math.max(shownEnd, s.cts + s.duration);
	}
	const timing: Timing = {
		timescale: trak.mdia.mdhd.timescale || 1,
		firstDts: first0.dts,
		firstShown,
		reorder: Math.max(0, shownEnd - decodeEnd),
		samples: samples.length,
		span: Math.max(1, decodeEnd - first0.dts),
		keyframe: first0.is_sync
	};
	// The sample table was only ever wanted for these numbers.
	samples.length = 0;
	return timing;
}

/**
 * The segment index for one track of a stream: the playlist's durations laid
 * end to end from where the first piece says the track's clock starts.
 *
 * Each boundary is rounded from the running total rather than each duration
 * on its own, so the error at piece N is half a tick, not N halves. What it
 * cannot do is be more exact than the playlist: the true boundaries are in
 * the pieces, and reading every one to learn them is the whole download.
 */
export function streamIndex(
	track: Track,
	segments: readonly Segment[],
	timing: Timing,
	startSec: number
): TrackIndex {
	const { timescale, firstDts } = timing;
	const edges: number[] = [firstDts];
	let total = 0;
	for (const seg of segments) {
		total += seg.durationSec;
		// Strictly increasing whatever the playlist claims: a zero-length piece
		// still occupies a place in the index, and a duration of zero is not one
		// a manifest can state.
		edges.push(Math.max(edges[edges.length - 1] + 1, firstDts + Math.round(total * timescale)));
	}
	const end = edges[edges.length - 1];
	return {
		track,
		timescale,
		durationSec: (end - firstDts) / timescale,
		presentationOffset: Math.max(0, Math.round(startSec * timescale)),
		presentationEnd: end + timing.reorder,
		presentationDurationSec: null,
		segments: segments.map((_, i) => ({
			index: i,
			time: edges[i],
			duration: edges[i + 1] - edges[i]
		}))
	};
}

/** One track as it was found: its pieces, its init segment read, and its clock. */
type Part<T> = { loaded: Loaded; info: T; timing: Timing };

function part<T extends VideoTrackInfo | AudioTrackInfo>(
	loaded: Loaded,
	init: InitTracks,
	info: T
): Part<T> {
	// An encrypted track declares itself as `encv`/`enca` wrapped round the real
	// codec, whether or not the playlist admitted to a key.
	if (/^enc[va]/i.test(info.codec)) {
		throw new FaultError({
			code: 'encrypted',
			detail: `This stream's ${info.kind} is encrypted, so its pieces cannot be passed on to the room as they are.`
		});
	}
	return {
		loaded,
		info,
		timing: measure(init.iso, info.id, loaded.init.byteLength, loaded.first, info.kind)
	};
}

/** The first piece's size over its length: the only bitrate a playlist of one rendering offers. */
const measuredRate = (p: Part<unknown>): number =>
	Math.round((p.loaded.first.byteLength * 8 * p.timing.timescale) / p.timing.span);

const planOf = (p: Part<unknown>, index: TrackIndex): TrackPlan => ({
	segments: p.loaded.playlist.segments,
	init: withoutEditList(p.loaded.init),
	first: p.loaded.first,
	index
});

async function readStream(stream: Stream): Promise<{ probe: ProbeResult; plan: Plan }> {
	const top = parsePlaylist(stream.text, stream.url);

	let variant: Variant | null = null;
	let picture: MediaPlaylist;
	let sound: MediaPlaylist | null = null;
	let rendition: Rendition | null = null;
	if (top.kind === 'master') {
		variant = chooseVariant(top, playableVariant);
		if (!variant) throw broken('This stream lists no renderings of the film to choose from.');
		rendition = audioFor(top, variant);
		[picture, sound] = await Promise.all([
			mediaAt(stream, variant.url),
			rendition?.url ? mediaAt(stream, rendition.url) : null
		]);
	} else {
		picture = top;
	}
	for (const playlist of [picture, sound]) {
		const fault = playlist && mediaFault(playlist);
		if (fault) throw new FaultError(fault);
	}

	const [main, extra] = await Promise.all([
		load(stream, picture),
		sound ? load(stream, sound) : null
	]);
	const mainInit = await readInit(main.init);
	if (!mainInit) throw broken('This stream has an init segment that does not read as one.');
	if (mainInit.video && mainInit.audio) throw MUXED;

	let video: Part<VideoTrackInfo> | null = null;
	let audio: Part<AudioTrackInfo> | null = null;
	if (mainInit.video) {
		video = part(main, mainInit, mainInit.video);
		if (extra) {
			const extraInit = await readInit(extra.init);
			if (!extraInit?.audio) throw broken("This stream's soundtrack holds no sound.");
			audio = part(extra, extraInit, extraInit.audio);
		}
	} else if (mainInit.audio) {
		// Sound only: a media playlist of a soundtrack, or a stream with no picture.
		audio = part(main, mainInit, mainInit.audio);
	}

	if (video && !video.timing.keyframe) {
		throw new FaultError({
			code: 'keyframes',
			detail:
				'The pieces of this stream do not each begin on a keyframe, so there is nowhere in it to start playing or to change quality.',
			remedy: SAVE_REMEDY
		});
	}

	const parts = [video, audio].filter((p) => p !== null);
	const shown = parts.map((p) => p.timing.firstShown / p.timing.timescale);
	const latest = Math.max(0, ...shown);
	const earliest = shown.length > 0 ? Math.min(...shown) : 0;
	const startSec = latest - earliest <= MAX_START_SPREAD_SEC ? latest : earliest;

	const plan: Plan = {};
	let durationSec = 0;
	const indexOf = (track: Track, p: Part<unknown>): TrackIndex => {
		const index = streamIndex(track, p.loaded.playlist.segments, p.timing, startSec);
		plan[track] = planOf(p, index);
		durationSec = Math.max(
			durationSec,
			(index.presentationEnd - index.presentationOffset) / index.timescale
		);
		return index;
	};

	const audioRate = audio ? measuredRate(audio) : 0;
	let audioInfo: AudioTrackInfo | null = null;
	if (audio) {
		const index = indexOf('audio', audio);
		audioInfo = { ...audio.info, durationSec: index.durationSec, bitrate: audioRate };
		// The playlist names its soundtrack; an init segment rarely does.
		if (rendition) {
			const language = rendition.language
				? normalizeLanguage(rendition.language)
				: audioInfo.language;
			audioInfo = {
				...audioInfo,
				language,
				title: trackTitle(rendition.name, language) ?? audioInfo.title
			};
		}
	}

	let videoInfo: VideoTrackInfo | null = null;
	if (video) {
		const index = indexOf('video', video);
		const { timing } = video;
		// A variant's BANDWIDTH covers everything it plays, the soundtrack too.
		const stated = variant ? (variant.averageBandwidth ?? variant.bandwidth) - audioRate : 0;
		videoInfo = {
			...video.info,
			durationSec: index.durationSec,
			fps: Math.round(((timing.samples * timing.timescale) / timing.span) * 1000) / 1000,
			bitrate: stated > 0 ? stated : measuredRate(video),
			// A stream can only be cut where it already is, so its longest piece is
			// the widest segment it forces on the grid, as a keyframe gap is a file's.
			maxRapGapSec:
				index.segments.reduce((max, s) => Math.max(max, s.duration), 0) / index.timescale
		};
	}

	const probe = await judgeTracks({
		video: videoInfo,
		audio: audioInfo ? [audioInfo] : [],
		durationSec,
		brands: mainInit.brands
	});
	return { probe, plan };
}

function streamSource(stream: Stream, probe: ProbeResult, plan: Plan): Source {
	const cache = new SegmentCache(SEGMENT_CACHE_BYTES);
	const inflight = new Map<string, Promise<Uint8Array>>();
	let closed = false;

	// Only what serving needs. The first pieces go into the cache, where they
	// can be evicted like any other; held here as well they never could be.
	const tracks: Partial<Record<Track, Omit<TrackPlan, 'first'>>> = {};
	for (const track of ['video', 'audio'] as const) {
		const p = plan[track];
		if (!p) continue;
		tracks[track] = { segments: p.segments, init: p.init, index: p.index };
		cache.put(segKey(NATIVE_REP, track, 0), p.first);
	}

	const trackFor = (track: Track) => {
		const t = tracks[track];
		if (!t) throw new Error(`hls: the stream has no ${track} track`);
		return t;
	};

	/** One soundtrack for now: the rendition `audioFor` picked is rep 0 of the audio. */
	const trackAt = (repId: number, track: Track) => {
		if (repId !== NATIVE_REP) throw new Error(`hls: the stream has no ${track} rep ${repId}`);
		return trackFor(track);
	};

	const getInit = async (repId: number, track: Track): Promise<Uint8Array> => {
		if (closed) throw new Error('hls: closed');
		return trackAt(repId, track).init;
	};

	return {
		probe,
		videoIndex: tracks.video?.index ?? null,
		audioIndexes: tracks.audio ? [tracks.audio.index] : [],
		durationSec: probe.durationSec,
		// A stream's pieces each begin on a keyframe, so there is never a GOP
		// ahead of the start to keep (source.ts `leadIn`).
		leadInSec: 0,

		getInit,

		getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array> {
			if (closed) return Promise.reject(new Error('hls: closed'));
			if (segIdx === INIT_SEGMENT) return getInit(repId, track);

			const key = segKey(repId, track, segIdx);
			const hit = cache.get(key);
			if (hit) return Promise.resolve(hit);
			const pending = inflight.get(key);
			if (pending) return pending;

			let piece: Segment | undefined;
			try {
				piece = trackAt(repId, track).segments[segIdx];
			} catch (err) {
				return Promise.reject(err);
			}
			if (!piece) {
				return Promise.reject(
					new Error(
						`hls: ${track} segment ${segIdx} is out of range (${trackFor(track).segments.length} segments)`
					)
				);
			}

			// No queue between requests, where source.ts has a mutex: there is no
			// parser here for two reads to share, and the pieces are separate files.
			const job = stream
				.get(piece.url, piece.range ?? undefined)
				.then((buf) => {
					const bytes = new Uint8Array(buf);
					if (!closed) cache.put(key, bytes);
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
		}
	};
}

/**
 * A film that is a stream. `name` is what to call it; the playlist has no
 * opinion. Probing is where every request that decides anything is made: the
 * playlists, the init segments and the first piece of each track.
 */
export function hlsFeed(stream: Stream, name: string): Feed {
	let plan: Plan | null = null;
	return {
		name,
		probe: async () => {
			const read = await readStream(stream);
			plan = read.plan;
			return read.probe;
		},
		open: async (probe) => {
			if (!plan) throw new Error('hls: opened before it was probed');
			const source = streamSource(stream, probe, plan);
			plan = null;
			return source;
		}
	};
}
