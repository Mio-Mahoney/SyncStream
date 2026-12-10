/**
 * Types shared by the probe, the host origin, the manifest and the transcode
 * ladder. Every rung shares rep 0's segment boundaries and timescale.
 */

import type { Fault, FaultCode, Track } from '$lib/protocol/control';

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
	/** Longest gap between sync samples, or from the last one to the end, in seconds. */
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

/** One audio track a viewer can pick. Sound has no bearing on sync. */
export type Soundtrack = {
	info: AudioTrackInfo;
	action: 'passthrough' | 'transcode';
	/** What every screen calls it. Unique within the film, so it names the choice. */
	label: string;
};

/** An audio track in the film that this browser can neither play nor convert. */
export type RefusedSoundtrack = {
	info: AudioTrackInfo;
	label: string;
	reason: string;
};

/** Feature-detected, never UA-sniffed. */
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
	/** Human-readable, and names the actual cause. */
	reason: string;
	/** 'unknown' only for a playable file; a rejection always has a real code. */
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
	/** What cuts rep 0: MP4 and fMP4 (source.ts, hls-source.ts) or Matroska (matroska/). Same CMAF out. */
	container: 'mp4' | 'matroska';
	brands: string[];
	capabilities: Capabilities;
};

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
 * H.264 for every encoded rung: it is the only codec with universally available
 * hardware encode, and the host encodes in realtime while also playing the film.
 */
export const LADDER: readonly Rung[] = [
	{ id: 0, label: 'native', width: null, height: null, videoBitrate: 0, encoded: false },
	{ id: 1, label: '720p', width: 1280, height: 720, videoBitrate: 2_500_000, encoded: true },
	{ id: 2, label: '480p', width: 854, height: 480, videoBitrate: 900_000, encoded: true },
	{ id: 3, label: '360p', width: 640, height: 360, videoBitrate: 400_000, encoded: true }
];

export const NATIVE_REP = 0;

export function probeFault(p: ProbeResult): Fault {
	return p.remedy
		? { code: p.code, detail: p.reason, remedy: p.remedy }
		: { code: p.code, detail: p.reason };
}

/** One segment's placement on the timeline, in `timescale` units. */
export type SegmentEntry = {
	index: number;
	time: number;
	duration: number;
};

/**
 * The segment index for one track. Every representation of the track shares it:
 * identical boundaries, identical timescale. Rung switching depends on that.
 */
export type TrackIndex = {
	track: Track;
	timescale: number;
	durationSec: number;
	/**
	 * The raw media time presented as zero, in timescale units: the manifest's
	 * `presentationTimeOffset`. It is the edit list's start moved back to its
	 * keyframe (see `Origin.leadInSec`), or zero with no edit to honour.
	 */
	presentationOffset: number;
	/**
	 * Where the last frame shown ends, as a raw media time in timescale units.
	 * Past the last segment's end by the reorder delay when there are B-frames.
	 */
	presentationEnd: number;
	/** From the edit list; null if it does not say. */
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
 * The host's origin, as seen by everything that serves bytes. Callers cannot
 * tell a passthrough slice of the film from a freshly encoded rung.
 */
export type Origin = {
	readonly mpd: string;
	readonly durationSec: number;
	/**
	 * Seconds of film the stream presents before the file's edit list starts,
	 * when the edit begins mid-GOP and the stream has to begin at the keyframe
	 * (source.ts `leadIn`). At the same frame, the stream's clock reads this
	 * much more than a <video> playing the file directly. Usually zero.
	 */
	readonly leadInSec: number;

	/**
	 * For video `repId` is the rung; for audio it is the soundtrack's place in
	 * `ProbeResult.soundtracks`. Audio is never re-encoded for bitrate, so the
	 * two never meet.
	 */
	getInit(repId: number, track: Track): Promise<Uint8Array>;
	getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array>;
	/** The caller of a `getSegment` no longer wants it. See Ladder.release. */
	release(repId: number, track: Track, segIdx: number): void;
	/**
	 * The exact number of segments in a representation's grid, never derived
	 * from duration. Video rungs share rep 0's grid; each soundtrack has its
	 * own. Zero for a representation the manifest does not offer.
	 */
	segmentCount(repId: number, track: Track): number;
	/** The longest grid any representation has: where the film ends, in segments. */
	readonly segments: number;

	/** Rungs whose leading segments are warm. See Ladder.availableRungs. */
	availableRungs(): number[];
	onRungsChanged(cb: (rungs: number[]) => void): void;

	close(): void;
};

export const SEGMENT_TARGET_SEC = 4;

/** LRU cap for produced segments on the host. */
export const SEGMENT_CACHE_BYTES = 200 * 1024 * 1024;
