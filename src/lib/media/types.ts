/**
 * Shared media contracts.
 *
 * These types are the seam between the probe (PLAN.md 4.3), the host origin
 * (4.1), the manifest, and the Phase 4 transcoder (4.5). They are declared in
 * one place because the CMAF contract -- every rung shares segment boundaries
 * and timescale with rep 0 -- is a cross-module invariant, and an invariant
 * split across four files is an invariant nobody maintains.
 */

import type { Fault, FaultCode, Track } from '$lib/protocol/control';

/** PLAN.md 4.3: probe and tier, not fail-loudly. */
export type Tier = 'direct' | 'transcode' | 'reject';

/** What we must do to a track to make it playable in a browser. */
export type TrackAction = 'passthrough' | 'transcode' | 'none';

export type VideoTrackInfo = {
	id: number;
	kind: 'video';
	/** RFC 6381 codec string, e.g. `avc1.640028`. */
	codec: string;
	timescale: number;
	durationSec: number;
	width: number;
	height: number;
	fps: number;
	bitrate: number;
	/**
	 * The longest span between consecutive sync samples (or from the last one
	 * to the end of the track), in seconds. Segments can only cut at sync
	 * samples, so this is the widest segment the file can force on the grid.
	 */
	maxRapGapSec: number;
	/** Raw avcC/hvcC decoder config, needed to configure a VideoDecoder. */
	description?: Uint8Array;
};

export type AudioTrackInfo = {
	id: number;
	kind: 'audio';
	codec: string;
	timescale: number;
	durationSec: number;
	channels: number;
	sampleRate: number;
	bitrate: number;
	description?: Uint8Array;
	/** BCP 47 (`en`, `pt-BR`), or `und` when the film does not say. */
	language: string;
	/** What the film calls this track ("Director's commentary"), if anything. */
	title: string | null;
	/** The film marks this track as the one to play when nobody has chosen. */
	isDefault: boolean;
};

export type TrackInfo = VideoTrackInfo | AudioTrackInfo;

/**
 * One audio track the room is offered. A film can carry several (languages,
 * commentary), and each viewer picks their own: sound has no bearing on sync.
 */
export type Soundtrack = {
	info: AudioTrackInfo;
	action: 'passthrough' | 'transcode';
	/** What every screen calls it. Unique within the film, so it can name the choice. */
	label: string;
};

/** An audio track in the film that this browser can neither play nor convert. */
export type RefusedSoundtrack = {
	info: AudioTrackInfo;
	label: string;
	reason: string;
};

/**
 * PLAN.md 4.8: feature-detect, never UA-sniff. Every capability claim rots, so
 * we ask the browser rather than assume, and surface the answers in the probe
 * so failure messages can be specific.
 */
export type Capabilities = {
	mediaSource: boolean;
	managedMediaSource: boolean;
	webCodecs: boolean;
	videoDecode: boolean;
	videoEncode: boolean;
	audioDecode: boolean;
	audioEncode: boolean;
};

export type ProbeResult = {
	tier: Tier;
	/** Human-readable and specific. Names the actual cause, never "unsupported". */
	reason: string;
	/**
	 * The cause, as a code a screen can branch on. 'unknown' is never a
	 * rejection's code; for a playable file it is simply unused.
	 */
	code: FaultCode;
	/** What the host can do about a rejection, when there is something. */
	remedy?: string;
	video: VideoTrackInfo | null;
	videoAction: TrackAction;
	/**
	 * The soundtracks offered, the default first. A soundtrack's place in this
	 * list is its audio representation id everywhere downstream: in segment
	 * keys, in the manifest and on the wire.
	 */
	soundtracks: Soundtrack[];
	/** The film's other audio tracks, left out and said why. */
	refusedSoundtracks: RefusedSoundtrack[];
	durationSec: number;
	brands: string[];
	capabilities: Capabilities;
};

/** PLAN.md 4.5. The ladder is data, so changing it is a config change. */
export type Rung = {
	id: number;
	label: string;
	/** null means native resolution (rep 0). */
	width: number | null;
	height: number | null;
	/** Target video bitrate in bits/sec. Ignored for rep 0 when passthrough. */
	videoBitrate: number;
	/** False only for rep 0 under direct play. */
	encoded: boolean;
};

/**
 * PLAN.md 4.5. H.264 for every encoded rung: it is the only codec with
 * universally available hardware encode, and we encode in realtime on a
 * machine that is simultaneously a participant.
 */
export const LADDER: readonly Rung[] = [
	{ id: 0, label: 'native', width: null, height: null, videoBitrate: 0, encoded: false },
	{ id: 1, label: '720p', width: 1280, height: 720, videoBitrate: 2_500_000, encoded: true },
	{ id: 2, label: '480p', width: 854, height: 480, videoBitrate: 900_000, encoded: true },
	{ id: 3, label: '360p', width: 640, height: 360, videoBitrate: 400_000, encoded: true }
];

export const NATIVE_REP = 0;

/** A rejected probe as the Fault every screen renders it through. */
export function probeFault(p: ProbeResult): Fault {
	return p.remedy
		? { code: p.code, detail: p.reason, remedy: p.remedy }
		: { code: p.code, detail: p.reason };
}

/** One segment's placement on the timeline, in `timescale` units. */
export type SegmentEntry = {
	index: number;
	/** Decode/presentation start, in timescale units. */
	time: number;
	/** Duration in timescale units. */
	duration: number;
};

/**
 * The segment index for one track. Every representation of a track shares this
 * index: identical boundaries, identical timescale. That is the CMAF contract
 * from PLAN.md 4.1 and the reason rung switching works at all.
 */
export type TrackIndex = {
	track: Track;
	timescale: number;
	durationSec: number;
	/**
	 * The media time, in timescale units, that the file's edit list presents as
	 * zero. Segment times are raw media times; this is the manifest's
	 * `presentationTimeOffset`. It is the edit list's start, moved back to the
	 * keyframe that start depends on (see `Origin.leadInSec`). Zero when the
	 * track has no edit to honour.
	 */
	presentationOffset: number;
	/**
	 * Where the last frame shown ends, as a raw media time in timescale units.
	 * Past the last segment's end by the reorder delay when there are B-frames.
	 */
	presentationEnd: number;
	/** How long the edit list says the track plays for, or null if it does not say. */
	presentationDurationSec: number | null;
	segments: SegmentEntry[];
};

export type RepresentationInfo = {
	repId: number;
	track: Track;
	/** RFC 6381 codec string as it appears in the manifest. */
	codec: string;
	mimeType: 'video/mp4' | 'audio/mp4';
	bandwidth: number;
	width?: number;
	height?: number;
	audioChannels?: number;
	audioSampleRate?: number;
};

/** One soundtrack as the manifest states it: its own grid, one representation. */
export type ManifestSoundtrack = {
	index: TrackIndex;
	rep: RepresentationInfo;
	language: string;
	label: string;
};

export type ManifestInput = {
	durationSec: number;
	video: { index: TrackIndex; reps: RepresentationInfo[] } | null;
	/** The default first, as `ProbeResult.soundtracks` orders them. */
	soundtracks: ManifestSoundtrack[];
};

/**
 * The host's origin, as seen by everything that serves bytes: the control
 * channel handler and the Phase 5 mesh. Whether a segment is a passthrough
 * slice of the user's file or a freshly encoded rung is entirely this
 * interface's problem and nobody else's.
 */
export type Origin = {
	/** The DASH MPD, already generated. */
	readonly mpd: string;
	readonly durationSec: number;
	/**
	 * Seconds of film the stream presents ahead of where the file's own edit
	 * list starts, because the edit begins partway through a GOP and the stream
	 * has to begin at its keyframe (source.ts `leadIn`). The stream's clock
	 * reads this much more than a <video> playing the file directly, at the same
	 * frame. Zero for nearly every file.
	 */
	readonly leadInSec: number;

	/**
	 * For video `repId` is the rung; for audio it is the soundtrack's place in
	 * `ProbeResult.soundtracks`. Audio is never re-encoded for bitrate, so the
	 * two never meet.
	 */
	getInit(repId: number, track: Track): Promise<Uint8Array>;
	getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array>;
	/**
	 * The caller of a `getSegment` no longer wants it. Drops an encode job
	 * nobody else is waiting on before it starts (see Ladder.release); nothing
	 * else to undo for a passthrough slice.
	 */
	release(repId: number, track: Track, segIdx: number): void;
	/**
	 * How many segments a representation's grid holds, so a request can be
	 * checked against the exact index rather than a duration-derived guess.
	 * Every video rung shares rep 0's grid (the CMAF invariant); each
	 * soundtrack has its own. Zero for a representation the manifest does not
	 * offer, which is how a request for one is refused.
	 */
	segmentCount(repId: number, track: Track): number;
	/** The longest grid any representation has: where the film ends, in segments. */
	readonly segments: number;

	/**
	 * Rungs currently safe to advertise. A rung appears here only once its
	 * leading segments are warm, so Shaka's ABR estimator never reads encode
	 * latency as network congestion (PLAN.md 4.2).
	 */
	availableRungs(): number[];
	onRungsChanged(cb: (rungs: number[]) => void): void;

	close(): void;
};

export const SEGMENT_TARGET_SEC = 4;

/** LRU cap for produced segments on the host (PLAN.md 7, Phase 2). */
export const SEGMENT_CACHE_BYTES = 200 * 1024 * 1024;
