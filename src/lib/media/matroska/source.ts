/**
 * Matroska and WebM (.mkv, .webm) as rep 0: the same CMAF segments source.ts
 * cuts from an MP4, so nothing downstream (the manifest, the ladder, the mesh,
 * Shaka) can tell which kind of file the host opened, or whether it is on the
 * host's disk or behind a link.
 *
 * The split of work:
 *
 *  - index.ts reads the Cues, the keyframe index Matroska keeps near the
 *    start or end of the file, so the whole segment grid is known before the
 *    first request, exactly as an MP4's moov gives it to source.ts.
 *  - Mediabunny reads blocks: lacing, block groups, header stripping, codec
 *    private data and the WebCodecs decoder config it implies. That is the
 *    part of Matroska with the long tail of real-world shapes, and it is a
 *    maintained library's job rather than ours.
 *  - Mediabunny's CMAF writer packages each segment's packets as one
 *    moof+mdat, with the sample entry (avcC, hvcC, dOps, dac3, ...) MSE needs.
 *
 * The rules source.ts follows hold here too. The file is read by byte range
 * and never whole: one segment is the cue-to-cue span of clusters, read when
 * asked for. Segment N is a pure function of N, so a cache miss regenerates
 * the bytes a hit served (the mesh relies on that). Video cuts at keyframes,
 * and every soundtrack cuts at the same instants.
 *
 * Timestamps. Matroska stores presentation times only; Mediabunny's writer
 * derives decode times from them per segment (the sorted presentation times,
 * in decode order), which is the CMAF convention and puts each segment's
 * tfdt at its first presentation time. A file whose first timestamps are
 * negative (Matroska's CodecDelay, which ffmpeg writes for AAC and Opus
 * priming) is shifted forward by `shift` so every decode time is
 * non-negative, and the manifest's presentationTimeOffset takes the shift
 * back out, so the film still starts at zero.
 */

import type {
	AudioCodec,
	EncodedPacket,
	EncodedPacketSink,
	Input,
	InputAudioTrack,
	InputVideoTrack,
	VideoCodec
} from 'mediabunny';
import {
	NATIVE_REP,
	SEGMENT_CACHE_BYTES,
	SEGMENT_TARGET_SEC,
	type AudioTrackInfo,
	type ProbeResult,
	type SegmentEntry,
	type TrackIndex,
	type VideoTrackInfo
} from '$lib/media/types';
import type { ByteSource } from '$lib/media/bytes';
import type { TrackFacts } from '$lib/media/probe';
import { fixTrunVersions, Mutex, withoutEditList, type Source } from '$lib/media/source';
import { SegmentCache } from '$lib/media/segment-cache';
import { normalizeLanguage, trackTitle } from '$lib/media/soundtracks';
import { INIT_SEGMENT, segKey, type FaultCode, type Track } from '$lib/protocol/control';
import { byteReader, readMatroskaIndex, type MatroskaIndex } from '$lib/media/matroska/index';

/** Mediabunny is only loaded when a Matroska file is opened: MP4 hosts never pay for it. */
type Mediabunny = typeof import('mediabunny');
let mediabunny: Promise<Mediabunny> | null = null;
function loadMediabunny(): Promise<Mediabunny> {
	mediabunny ??= import('mediabunny');
	return mediabunny;
}

/**
 * The manifest's timescales. Video at 90 kHz holds every millisecond-based
 * Matroska timestamp exactly; audio at its own sample rate is what the
 * segments carry. These only state the grid: the segment bytes carry their
 * own timescale in their init segment, as they do for an MP4.
 */
const VIDEO_TIMESCALE = 90_000;
const FALLBACK_AUDIO_TIMESCALE = 48_000;

/**
 * Half a tick at the coarsest common TimestampScale (1 ms), for comparing a
 * cue time against the timestamp Mediabunny computed for the same block. The
 * two are the same rational number reached by different float paths.
 */
const TIME_EPSILON_SEC = 0.0005;

/**
 * Audio splits are video keyframe times, and an audio packet may legitimately
 * sit a fraction of a millisecond either side of one, so audio compares with
 * float noise only. Both neighbours of a split use the same rule, so a packet
 * lands in exactly one segment whichever side it falls.
 */
const AUDIO_EPSILON_SEC = 1e-6;

/**
 * A file with no Cues (a MediaRecorder WebM, mostly) can still be indexed,
 * by asking Mediabunny for every keyframe, but that reads every cluster: the
 * whole file. Worth it for a screen recording; not for a feature film, where
 * the honest answer is a one-line remux that writes the index.
 */
const MAX_UNINDEXED_BYTES = 1024 * 1024 * 1024;

/** Packets sampled for frame rate and audio bitrate. A few seconds of film, read once. */
const STATS_PACKETS = 240;

/** Mediabunny's reader cache. Two segments of a high-bitrate film, so video and audio share reads. */
const READ_CACHE_BYTES = 64 * 1024 * 1024;

export type MatroskaProblem = { code: FaultCode; reason: string; remedy?: string };

export type MatroskaProbe = {
	facts: TrackFacts;
	/** Set when the file cannot be served whatever the codecs say. */
	problem: MatroskaProblem | null;
};

/** One audio track with packets in it, and the span they cover in seconds. */
type OpenedAudio = { track: InputAudioTrack; first: number; end: number };

/** Everything both the probe and the source need, read once per open. */
type Opened = {
	input: Input;
	index: MatroskaIndex;
	video: InputVideoTrack | null;
	/** Every audio track, in the file's order. */
	audio: OpenedAudio[];
	/** Video keyframe times in Mediabunny's time base (seconds), ascending. */
	keyframes: number[];
	/** Added to every timestamp so none is negative. */
	shift: number;
	firstVideo: number | null;
	videoEnd: number;
	durationSec: number;
	problem: MatroskaProblem | null;
};

const REMUX_WITH_INDEX =
	'Remux it once to add the index (nothing is re-encoded): ffmpeg -i input.mkv -c copy output.mkv';

async function open(file: ByteSource): Promise<Opened | null> {
	const index = await readMatroskaIndex(byteReader(file), file.size);
	if (!index) return null;

	const mb = await loadMediabunny();
	const input = new mb.Input({
		source: new mb.CustomSource({
			getSize: () => file.size,
			read: async (start, end) => new Uint8Array(await file.read(start, end)),
			maxCacheSize: READ_CACHE_BYTES
		}),
		formats: [mb.MATROSKA, mb.WEBM]
	});

	const video = await input.getPrimaryVideoTrack();

	const firstOf = async (track: InputVideoTrack | InputAudioTrack | null) => {
		if (!track) return null;
		const p = await new mb.EncodedPacketSink(track).getFirstPacket({ metadataOnly: true });
		return p?.timestamp ?? null;
	};
	const firstVideo = await firstOf(video);

	// A track with no packets is dropped here, so nothing downstream offers it.
	const audio: OpenedAudio[] = [];
	for (const track of await input.getAudioTracks()) {
		const first = await firstOf(track);
		if (first !== null) audio.push({ track, first, end: await track.computeDuration() });
	}

	let problem: MatroskaProblem | null = null;
	let keyframes: number[] = [];
	if (video && firstVideo !== null) {
		keyframes = cueKeyframes(index, video);
		if (keyframes.length === 0) {
			if (file.size <= MAX_UNINDEXED_BYTES) {
				keyframes = await walkKeyframes(new mb.EncodedPacketSink(video));
			} else {
				problem = {
					code: 'container',
					reason:
						'This Matroska file has no index of its keyframes (Cues), so finding where to cut it would mean reading the whole file first.',
					remedy: REMUX_WITH_INDEX
				};
			}
		}
	}

	const starts = [firstVideo, ...audio.map((a) => a.first)].filter((t): t is number => t !== null);
	const earliest = starts.length ? Math.min(...starts) : 0;
	// Whole milliseconds, so the shift is exact in both manifest timescales.
	const shift = earliest < 0 ? Math.ceil(-earliest * 1000) / 1000 : 0;

	const videoEnd = video && firstVideo !== null ? await video.computeDuration() : 0;
	const durationSec = Math.max(videoEnd, ...audio.map((a) => a.end), 0);

	return {
		input,
		index,
		video: firstVideo === null ? null : video,
		audio,
		keyframes,
		shift,
		firstVideo,
		videoEnd,
		durationSec,
		problem
	};
}

/**
 * The video track's cue times in Mediabunny's time base. Mediabunny numbers
 * tracks by position among tracks of the same type, and so does this: the
 * n-th video TrackEntry is Mediabunny's video track n.
 */
function cueKeyframes(index: MatroskaIndex, video: InputVideoTrack): number[] {
	const entry = index.tracks.filter((t) => t.type === 'video')[video.number - 1];
	if (!entry) return [];
	const ticks = index.cues.get(entry.number) ?? [];
	return ticks.map((t) => (t * index.timestampScale - entry.codecDelayNs) / 1e9);
}

async function walkKeyframes(sink: EncodedPacketSink): Promise<number[]> {
	const out: number[] = [];
	let p = await sink.getFirstPacket({ metadataOnly: true });
	if (p && p.type !== 'key') p = await sink.getNextKeyPacket(p, { metadataOnly: true });
	while (p) {
		out.push(p.timestamp);
		p = await sink.getNextKeyPacket(p, { metadataOnly: true });
	}
	return out;
}

/**
 * Segment start times for video, in seconds: the first keyframe, then the
 * first keyframe at least SEGMENT_TARGET_SEC after the previous start. Same
 * rule as source.ts planByRap, for the same reason (no runt segments).
 */
export function planVideoStarts(keyframes: number[], first: number): number[] {
	const starts = [first];
	for (const k of keyframes) {
		if (k >= starts[starts.length - 1] + SEGMENT_TARGET_SEC - TIME_EPSILON_SEC) starts.push(k);
	}
	return starts;
}

/**
 * Audio segment start times: the video boundaries, then the plain target grid
 * past the end of the video, taking a split only when a whole segment's worth
 * of audio follows it (source.ts explains the runt this avoids).
 */
export function planAudioStarts(videoStarts: number[], first: number, end: number): number[] {
	const starts = [first];
	for (const t of videoStarts.slice(1)) if (t < end) starts.push(t);
	for (let t = starts[starts.length - 1] + SEGMENT_TARGET_SEC; end - t >= SEGMENT_TARGET_SEC;) {
		starts.push(t);
		t += SEGMENT_TARGET_SEC;
	}
	return starts;
}

/** The widest keyframe gap, including the tail after the last one. */
function maxGap(keyframes: number[], end: number): number {
	let gap = 0;
	for (let i = 1; i < keyframes.length; i++) gap = Math.max(gap, keyframes[i] - keyframes[i - 1]);
	if (keyframes.length) gap = Math.max(gap, end - keyframes[keyframes.length - 1]);
	return gap;
}

function buildIndex(
	track: Track,
	timescale: number,
	starts: number[],
	end: number,
	shift: number
): TrackIndex {
	const ticks = (sec: number) => Math.round((sec + shift) * timescale);
	const segments: SegmentEntry[] = starts.map((s, i) => {
		const time = ticks(s);
		const until = i + 1 < starts.length ? ticks(starts[i + 1]) : ticks(end);
		return { index: i, time, duration: Math.max(1, until - time) };
	});
	return {
		track,
		timescale,
		durationSec: end - starts[0],
		presentationOffset: Math.round(shift * timescale),
		presentationEnd: ticks(end),
		presentationDurationSec: null,
		segments
	};
}

function bytesOf(desc: AllowSharedBufferSource | undefined): Uint8Array | undefined {
	if (!desc) return undefined;
	if (desc instanceof Uint8Array) return new Uint8Array(desc);
	if (ArrayBuffer.isView(desc)) {
		return new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength).slice();
	}
	return new Uint8Array(desc).slice();
}

/**
 * The RFC 6381 string (`avc1.640028`, `mp4a.40.2`) MSE and WebCodecs are asked
 * about. A codec Mediabunny does not know comes back as the container's own id
 * (`A_TRUEHD`), which no browser claims, so the track is refused by name.
 */
async function codecOf(track: InputVideoTrack | InputAudioTrack): Promise<string> {
	const config = await track.getDecoderConfig();
	return config?.codec ?? track.internalCodecId?.toString() ?? 'unknown';
}

/**
 * Average bitrate over the file, less the audio: the honest number for a
 * manifest's @bandwidth, where a sample of the opening seconds (titles, a
 * black frame) would understate it badly.
 */
function videoBitrate(fileSize: number, durationSec: number, audioBitrate: number): number {
	if (!(durationSec > 0)) return 0;
	return Math.max(0, Math.round((fileSize * 8) / durationSec - audioBitrate));
}

async function audioInfo(a: OpenedAudio): Promise<AudioTrackInfo> {
	const t = a.track;
	const config = await t.getDecoderConfig();
	const stats = await t.computePacketStats(STATS_PACKETS);
	const language = normalizeLanguage(await t.getLanguageCode());
	return {
		id: t.id,
		kind: 'audio',
		codec: await codecOf(t),
		timescale: t.sampleRate || FALLBACK_AUDIO_TIMESCALE,
		durationSec: a.end - a.first,
		channels: t.numberOfChannels,
		sampleRate: t.sampleRate,
		bitrate: Math.round(stats.averageBitrate) || 0,
		description: bytesOf(config?.description),
		language,
		title: trackTitle(await t.getName(), language),
		isDefault: (await t.getDisposition()).default
	};
}

/** The film's tracks as the probe judges them, or null when it is not Matroska at all. */
export async function probeMatroska(file: ByteSource): Promise<MatroskaProbe | null> {
	const o = await open(file);
	if (!o) return null;
	try {
		const mb = await loadMediabunny();
		const writable = new Set<string>(new mb.CmafOutputFormat().getSupportedCodecs());

		const audio = await Promise.all(o.audio.map(audioInfo));
		const audioBitrate = audio.reduce((sum, a) => sum + a.bitrate, 0);

		let video: VideoTrackInfo | null = null;
		if (o.video) {
			const config = await o.video.getDecoderConfig();
			const stats = await o.video.computePacketStats(STATS_PACKETS);
			video = {
				id: o.video.id,
				kind: 'video',
				codec: await codecOf(o.video),
				timescale: VIDEO_TIMESCALE,
				durationSec: o.videoEnd - (o.firstVideo ?? 0),
				width: await o.video.getDisplayWidth(),
				height: await o.video.getDisplayHeight(),
				fps: Math.round(stats.averagePacketRate * 1000) / 1000,
				bitrate: videoBitrate(file.size, o.durationSec, audioBitrate),
				maxRapGapSec: o.keyframes.length ? maxGap(o.keyframes, o.videoEnd) : 0,
				description: bytesOf(config?.description)
			};
		}

		let problem = o.problem;
		// A video codec the CMAF writer has no sample entry for cannot become a
		// segment, whatever the browser could decode. An audio track like that is
		// one the browser cannot decode either (see codecOf), and is refused alone.
		if (!problem && o.video && video && (!o.video.codec || !writable.has(o.video.codec))) {
			problem = {
				code: 'codec',
				reason: `The video track's codec (${video.codec}) is not one this app can repackage for streaming.`
			};
		}

		return {
			facts: { video, audio, durationSec: o.durationSec, brands: [] },
			problem
		};
	} finally {
		o.input.dispose();
	}
}

/** One packaged segment, and the init segment the same writer produced with it. */
type Packaged = { init: Uint8Array; seg: Uint8Array };

async function packageCmaf(
	mb: Mediabunny,
	track: InputVideoTrack | InputAudioTrack,
	packets: EncodedPacket[]
): Promise<Packaged> {
	const target = new mb.BufferTarget();
	const initTarget = new mb.BufferTarget();
	const output = new mb.Output({ format: new mb.CmafOutputFormat(), target, initTarget });
	// The writer stamps the wall clock into mvhd/tkhd/mdhd by default, and an
	// init segment that differs by when it was made is not a pure function of
	// the file. Null writes zero.
	output.setMetadataTags({ creationTime: null });

	const config = await track.getDecoderConfig();
	if (!config || !track.codec)
		throw new Error(`source: no decoder config for the ${track.type} track`);

	if (track.isVideoTrack()) {
		const src = new mb.EncodedVideoPacketSource(track.codec as VideoCodec);
		output.addVideoTrack(src);
		await output.start();
		for (let i = 0; i < packets.length; i++) {
			await src.add(
				packets[i],
				i === 0 ? { decoderConfig: config as VideoDecoderConfig } : undefined
			);
		}
	} else {
		const src = new mb.EncodedAudioPacketSource(track.codec as AudioCodec);
		output.addAudioTrack(src);
		await output.start();
		for (let i = 0; i < packets.length; i++) {
			await src.add(
				packets[i],
				i === 0 ? { decoderConfig: config as AudioDecoderConfig } : undefined
			);
		}
	}
	await output.finalize();

	if (!target.buffer || !initTarget.buffer) {
		throw new Error('source: the CMAF writer produced no output');
	}
	return {
		// The edit, if the writer made one, is stated in the manifest instead
		// (source.ts withoutEditList explains why never both).
		init: withoutEditList(new Uint8Array(initTarget.buffer)),
		seg: fixTrunVersions(new Uint8Array(target.buffer))
	};
}

type TrackState = {
	track: InputVideoTrack | InputAudioTrack;
	sink: EncodedPacketSink;
	starts: number[];
	index: TrackIndex;
	init: Uint8Array | null;
};

export async function createMatroskaSource(file: ByteSource, probe: ProbeResult): Promise<Source> {
	const opened = await open(file);
	if (!opened) throw new Error('source: this is not a Matroska file the origin can read');
	const o = opened;
	if (o.problem) {
		o.input.dispose();
		throw new Error(o.problem.reason);
	}
	const mb = await loadMediabunny();

	let videoState: TrackState | null = null;
	let videoStarts: number[] = [];
	if (o.video && o.firstVideo !== null) {
		videoStarts = planVideoStarts(o.keyframes, o.firstVideo);
		videoState = {
			track: o.video,
			sink: new mb.EncodedPacketSink(o.video),
			starts: videoStarts,
			index: buildIndex('video', VIDEO_TIMESCALE, videoStarts, o.videoEnd, o.shift),
			init: null
		};
	}
	// The probe's soundtracks, in its order: that order is the audio rep id.
	const audioStates: TrackState[] = probe.soundtracks.map((s) => {
		const a = o.audio.find((x) => x.track.id === s.info.id);
		if (!a) {
			o.input.dispose();
			throw new Error(`source: the file has no audio track ${s.info.id}`);
		}
		const starts = planAudioStarts(videoStarts, a.first, a.end);
		const timescale = a.track.sampleRate || FALLBACK_AUDIO_TIMESCALE;
		return {
			track: a.track,
			sink: new mb.EncodedPacketSink(a.track),
			starts,
			index: buildIndex('audio', timescale, starts, a.end, o.shift),
			init: null
		};
	});
	if (!videoState && audioStates.length === 0) {
		o.input.dispose();
		throw new Error('source: the file has no video or audio track to segment');
	}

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

	/** The first packet at or after `t`, for audio, where every packet is a sync point. */
	async function firstAtOrAfter(sink: EncodedPacketSink, t: number): Promise<EncodedPacket | null> {
		const p = await sink.getPacket(t + AUDIO_EPSILON_SEC);
		if (!p) return sink.getFirstPacket();
		return p.timestamp < t - AUDIO_EPSILON_SEC ? sink.getNextPacket(p) : p;
	}

	/** Where segment `i` of a track begins, as a packet. Null past the end. */
	async function boundary(state: TrackState, i: number): Promise<EncodedPacket | null> {
		if (i >= state.starts.length) return null;
		if (i === 0) return state.sink.getFirstPacket();
		const t = state.starts[i];
		if (state.track.isAudioTrack()) return firstAtOrAfter(state.sink, t);
		const key = await state.sink.getKeyPacket(t + TIME_EPSILON_SEC);
		if (!key || Math.abs(key.timestamp - t) > TIME_EPSILON_SEC) {
			throw new Error(
				`source: the index promises a keyframe at ${t.toFixed(3)}s and the file has none there`
			);
		}
		return key;
	}

	async function extract(repId: number, track: Track, segIdx: number): Promise<Packaged> {
		if (closed) throw new Error('source: closed');
		const state = stateFor(repId, track);
		if (segIdx < 0 || segIdx >= state.starts.length) {
			throw new Error(
				`source: ${track} segment ${segIdx} is out of range (${state.starts.length} segments)`
			);
		}
		const start = await boundary(state, segIdx);
		const end = await boundary(state, segIdx + 1);
		if (!start) throw new Error(`source: ${track} segment ${segIdx} has no packets`);

		const packets: EncodedPacket[] = [];
		for await (const p of state.sink.packets(start, end ?? undefined)) {
			if (closed) throw new Error('source: closed while reading');
			packets.push(o.shift ? p.clone({ timestamp: p.timestamp + o.shift }) : p);
		}
		if (packets.length === 0) throw new Error(`source: ${track} segment ${segIdx} has no packets`);
		return packageCmaf(mb, state.track, packets);
	}

	/**
	 * The init segment comes out of the writer alongside a media segment, so
	 * the first one asked for is made by packaging segment 0, and the segment
	 * is cached too: it is the next thing a player asks for anyway.
	 */
	async function getInit(repId: number, track: Track): Promise<Uint8Array> {
		if (closed) throw new Error('source: closed');
		const state = stateFor(repId, track);
		if (state.init) return state.init;
		await getSegment(repId, track, 0);
		if (!state.init) throw new Error(`source: no init segment for ${track} rep ${repId}`);
		return state.init;
	}

	function getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array> {
		if (closed) return Promise.reject(new Error('source: closed'));
		if (segIdx === INIT_SEGMENT) return getInit(repId, track);

		const key = segKey(repId, track, segIdx);
		const hit = cache.get(key);
		if (hit) return Promise.resolve(hit);
		const pending = inflight.get(key);
		if (pending) return pending;

		const job = mutex
			.run(async () => {
				const cached = cache.get(key);
				if (cached) return cached;
				const out = await extract(repId, track, segIdx);
				const state = stateFor(repId, track);
				state.init ??= out.init;
				cache.put(key, out.seg);
				return out.seg;
			})
			.finally(() => {
				inflight.delete(key);
			});
		inflight.set(key, job);
		return job;
	}

	return {
		probe,
		videoIndex: videoState?.index ?? null,
		audioIndexes: audioStates.map((st) => st.index),
		// Matroska has no edit lists, so nothing starts ahead of its own timeline.
		leadInSec: 0,
		durationSec: probe.durationSec > 0 ? probe.durationSec : o.durationSec,
		getInit,
		getSegment,
		close(): void {
			if (closed) return;
			closed = true;
			cache.clear();
			inflight.clear();
			o.input.dispose();
		}
	};
}
