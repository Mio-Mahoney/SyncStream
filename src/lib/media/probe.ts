/**
 * File probe and tier classification: what would this browser have to do to a
 * file to stream it? Reads the moov by byte range, never the whole file.
 */

import { createFile, MP4BoxBuffer } from 'mp4box';
import type { Box, ISOFile, Movie, SampleEntry, Track as Mp4Track } from 'mp4box';
import type { FaultCode } from '$lib/protocol/control';
import { memoryBytes, type ByteSource } from '$lib/media/bytes';
import {
	defaultFirst,
	normalizeLanguage,
	soundtrackLabels,
	trackTitle
} from '$lib/media/soundtracks';
import { probeMatroska } from '$lib/media/matroska/source';
import { resolveAacEncoder, resolveAudioDecoder } from '$lib/media/audio-codecs';
import type {
	AudioTrackInfo,
	Capabilities,
	ProbeResult,
	RefusedSoundtrack,
	Soundtrack,
	Tier,
	TrackAction,
	TrackInfo,
	VideoTrackInfo
} from '$lib/media/types';

/** Read granularity while hunting for the moov. */
const PROBE_CHUNK_BYTES = 1024 * 1024;

/**
 * Tail windows for the fallback path. They grow because a long film's sample
 * tables run to tens of megabytes, and a small window would land inside the
 * moov rather than at its start.
 */
const TAIL_WINDOWS_BYTES = [2, 8, 32].map((mb) => mb * 1024 * 1024);

/** Bounds the parse loop on a malformed file. */
const MAX_APPENDS = 64;

/** H.264 Main@4.2, the encode the capability probe asks about. */
const TRANSCODE_VIDEO_CODEC = 'avc1.4d402a';

/** The one audio codec we encode to. */
const TRANSCODE_AUDIO_CODEC = 'mp4a.40.2';

/** Mirrors LADDER rung 1: the encode the host must be able to run. */
const VIDEO_ENCODE_PROBE: VideoEncoderConfig = {
	codec: TRANSCODE_VIDEO_CODEC,
	width: 1280,
	height: 720,
	bitrate: 2_500_000,
	framerate: 30
};

const AUDIO_ENCODE_PROBE: AudioEncoderConfig = {
	codec: TRANSCODE_AUDIO_CODEC,
	sampleRate: 48_000,
	numberOfChannels: 2,
	bitrate: 128_000
};

/** Baselines for the Capabilities flags. */
const VIDEO_DECODE_PROBE: VideoDecoderConfig = {
	codec: 'avc1.640028',
	codedWidth: 1920,
	codedHeight: 1080
};

const AUDIO_DECODE_PROBE: AudioDecoderConfig = {
	codec: TRANSCODE_AUDIO_CODEC,
	sampleRate: 48_000,
	numberOfChannels: 2
};

/** The payload of each of these boxes is the WebCodecs decoder description. */
const VIDEO_CONFIG_BOXES = ['avcC', 'hvcC', 'av1C', 'vpcC', 'vvcC'];

/** ISO 14496-1 descriptor tags. mp4box parses the esds tree but exports no type for it. */
const DECODER_CONFIG_DESCR_TAG = 0x04;
const DEC_SPECIFIC_INFO_TAG = 0x05;

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

type TypeSupportChecker = { isTypeSupported(type: string): boolean };

function globalValue(name: string): unknown {
	return (globalThis as unknown as Record<string, unknown>)[name];
}

function typeSupportChecker(name: string): TypeSupportChecker | null {
	const ctor = globalValue(name) as TypeSupportChecker | undefined;
	return ctor && typeof ctor.isTypeSupported === 'function' ? ctor : null;
}

/** ManagedMediaSource is the fallback: iPhone Safari ships only that. */
export function playbackChecker(): TypeSupportChecker | null {
	return typeSupportChecker('MediaSource') ?? typeSupportChecker('ManagedMediaSource');
}

/** `isConfigSupported` rejects with TypeError on a codec string it cannot parse: also a no. */
async function isSupported(probe: () => Promise<{ supported?: boolean }>): Promise<boolean> {
	try {
		return (await probe()).supported === true;
	} catch {
		return false;
	}
}

export async function detectCapabilities(): Promise<Capabilities> {
	const webCodecs =
		typeof VideoDecoder !== 'undefined' &&
		typeof VideoEncoder !== 'undefined' &&
		typeof AudioDecoder !== 'undefined' &&
		typeof AudioEncoder !== 'undefined';

	const [videoDecode, videoEncode, audioDecode, audioEncoder] = await Promise.all([
		webCodecs ? isSupported(() => VideoDecoder.isConfigSupported(VIDEO_DECODE_PROBE)) : false,
		webCodecs ? isSupported(() => VideoEncoder.isConfigSupported(VIDEO_ENCODE_PROBE)) : false,
		webCodecs ? isSupported(() => AudioDecoder.isConfigSupported(AUDIO_DECODE_PROBE)) : false,
		// WebCodecs or not: where the browser has no AAC encoder, a WebAssembly one stands in.
		resolveAacEncoder([AUDIO_ENCODE_PROBE])
	]);
	const audioEncode = audioEncoder !== null;

	return {
		mediaSource: typeSupportChecker('MediaSource') !== null,
		managedMediaSource: typeSupportChecker('ManagedMediaSource') !== null,
		webCodecs,
		videoDecode,
		videoEncode,
		audioDecode,
		audioEncode
	};
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type ParsedFile = { iso: ISOFile; info: Movie };

async function readRange(file: ByteSource, start: number, end: number): Promise<MP4BoxBuffer> {
	const buf = await file.read(start, Math.min(end, file.size));
	return MP4BoxBuffer.fromArrayBuffer(buf, start);
}

/** mp4box throws on some malformed input. A bad file is a probe result, not a crash. */
function append(iso: ISOFile, buf: MP4BoxBuffer): number | undefined {
	try {
		return iso.appendBuffer(buf);
	} catch {
		return undefined;
	}
}

function newIsoFile(): { iso: ISOFile; getInfo: () => Movie | null } {
	// keepMdatData=false: the probe never retains sample payload.
	const iso = createFile(false);
	let info: Movie | null = null;
	iso.onReady = (i) => {
		info = i;
	};
	return { iso, getInfo: () => info };
}

/**
 * Streams from byte 0, following `nextParsePosition`. On a moov-at-end file
 * mp4box reports the offset just past the mdat, so this goes from the ftyp to
 * the trailing moov without reading the payload in between.
 */
async function parseFromHead(file: ByteSource): Promise<ParsedFile | null> {
	const { iso, getInfo } = newIsoFile();
	let pos = 0;

	for (let i = 0; i < MAX_APPENDS && pos < file.size; i++) {
		const buf = await readRange(file, pos, pos + PROBE_CHUNK_BYTES);
		if (buf.byteLength === 0) break;

		const next = append(iso, buf);
		const info = getInfo();
		if (info) return { iso, info };

		// No forward progress: the box chain is broken or the size fields lie.
		if (next === undefined || !Number.isFinite(next) || next <= pos) break;
		pos = next;
	}
	return null;
}

/**
 * Fallback when the head walk fails: one contiguous window at the end of the
 * file. mp4box will not start parsing unless the first buffer is at fileStart
 * 0, so the head goes in first.
 *
 * This cannot rescue a file whose mdat size field is wrong: mp4box resumes at
 * the offset it recorded from that field.
 */
async function parseFromTail(file: ByteSource, windowBytes: number): Promise<ParsedFile | null> {
	const { iso, getInfo } = newIsoFile();

	const head = await readRange(file, 0, Math.min(PROBE_CHUNK_BYTES, file.size));
	if (head.byteLength === 0) return null;
	append(iso, head);
	const early = getInfo();
	if (early) return { iso, info: early };

	const start = Math.max(0, file.size - windowBytes);
	const tail = await readRange(file, start, file.size);
	if (tail.byteLength === 0) return null;
	append(iso, tail);

	const info = getInfo();
	return info ? { iso, info } : null;
}

async function parseMoov(file: ByteSource): Promise<ParsedFile | null> {
	const head = await parseFromHead(file);
	if (head) return head;

	for (const window of TAIL_WINDOWS_BYTES) {
		const tail = await parseFromTail(file, window);
		if (tail) return tail;
		// The window already spanned the file; growing it reads the same bytes.
		if (window >= file.size) break;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Track extraction
// ---------------------------------------------------------------------------

function sampleEntry(iso: ISOFile, trackId: number): SampleEntry | undefined {
	const trak = iso.getTrackById(trackId);
	return trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
}

function childBox(parent: Box, types: string[]): Box | undefined {
	return parent.boxes?.find((b) => types.includes(b.type));
}

/**
 * Reads a box's payload back off the source. `start` is an absolute file
 * offset in every parse path, so this works for boxes mp4box has no writer for.
 */
async function boxPayload(file: ByteSource, box: Box): Promise<Uint8Array | undefined> {
	const { start, hdr_size: hdr, size } = box;
	if (start === undefined || hdr === undefined || !size) return undefined;
	const from = start + hdr;
	const to = start + size;
	if (to <= from || to > file.size) return undefined;
	return new Uint8Array(await file.read(from, to));
}

type DescriptorNode = {
	data?: Uint8Array;
	findDescriptor(tag: number): DescriptorNode | undefined;
};

type EsdsBox = Box & { esd?: DescriptorNode };

/**
 * The esds usually hangs off the sample entry, but QuickTime-derived files
 * (ffmpeg's `mov` muxer, Final Cut, many cameras) nest it inside a `wave` box.
 * mp4box's codec string reads `esds ?? wave?.esds`; this matches that lookup
 * so the codec string and the description agree.
 */
function findEsds(entry: SampleEntry): EsdsBox | undefined {
	const direct = childBox(entry, ['esds']);
	if (direct) return direct as EsdsBox;
	const wave = childBox(entry, ['wave']);
	return wave ? (childBox(wave, ['esds']) as EsdsBox | undefined) : undefined;
}

async function videoDescription(
	file: ByteSource,
	iso: ISOFile,
	trackId: number
): Promise<Uint8Array | undefined> {
	const entry = sampleEntry(iso, trackId);
	if (!entry) return undefined;
	const box = childBox(entry, VIDEO_CONFIG_BOXES);
	return box ? boxPayload(file, box) : undefined;
}

/**
 * AAC's WebCodecs description is the AudioSpecificConfig, inside the esds
 * descriptor tree. Codecs without an esds (Opus, FLAC) get no description:
 * their registrations expect a specific header that would have to be
 * synthesised.
 */
async function audioDescription(iso: ISOFile, trackId: number): Promise<Uint8Array | undefined> {
	const entry = sampleEntry(iso, trackId);
	if (!entry) return undefined;
	const dsi = findEsds(entry)
		?.esd?.findDescriptor(DECODER_CONFIG_DESCR_TAG)
		?.findDescriptor(DEC_SPECIFIC_INFO_TAG);
	return dsi?.data ? new Uint8Array(dsi.data) : undefined;
}

function trackDurationSec(t: Mp4Track): number {
	const timescale = t.timescale || 1;
	const ticks = t.duration || t.samples_duration || 0;
	return ticks > 0 ? ticks / timescale : 0;
}

/**
 * The longest span with no sync sample to cut at: sync-to-sync, plus the tail
 * from the last sync sample to the end of the track. `is_sync` is mp4box's
 * parse of stss, and is true for every sample when the track has none
 * (all-intra).
 */
function maxRapGapSec(iso: ISOFile, trackId: number): number {
	const trak = iso.getTrackById(trackId);
	const samples = trak?.samples ?? [];
	if (samples.length === 0) return 0;
	const timescale = trak.mdia?.mdhd?.timescale || 1;
	let maxTicks = 0;
	let lastSync = samples[0].dts;
	for (const s of samples) {
		if (!s.is_sync) continue;
		if (s.dts - lastSync > maxTicks) maxTicks = s.dts - lastSync;
		lastSync = s.dts;
	}
	const last = samples[samples.length - 1];
	const tail = last.dts + (last.duration || 0) - lastSync;
	if (tail > maxTicks) maxTicks = tail;
	return maxTicks / timescale;
}

/** Average, not nominal: VFR files have no nominal rate. */
function trackFps(t: Mp4Track): number {
	const sec = (t.samples_duration || t.duration || 0) / (t.timescale || 1);
	if (!(sec > 0) || !t.nb_samples) return 0;
	return Math.round((t.nb_samples / sec) * 1000) / 1000;
}

function finiteBitrate(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

async function videoTrackInfo(
	file: ByteSource,
	iso: ISOFile,
	t: Mp4Track
): Promise<VideoTrackInfo> {
	return {
		id: t.id,
		kind: 'video',
		codec: t.codec,
		timescale: t.timescale || 1,
		durationSec: trackDurationSec(t),
		width: t.video?.width || Math.round(t.track_width) || 0,
		height: t.video?.height || Math.round(t.track_height) || 0,
		fps: trackFps(t),
		bitrate: finiteBitrate(t.bitrate),
		maxRapGapSec: maxRapGapSec(iso, t.id),
		description: await videoDescription(file, iso, t.id)
	};
}

async function audioTrackInfo(iso: ISOFile, t: Mp4Track): Promise<AudioTrackInfo> {
	const language = normalizeLanguage(t.language);
	const trak = iso.getTrackById(t.id);
	return {
		id: t.id,
		kind: 'audio',
		codec: t.codec,
		timescale: t.timescale || 1,
		durationSec: trackDurationSec(t),
		channels: t.audio?.channel_count || 0,
		sampleRate: t.audio?.sample_rate || 0,
		bitrate: finiteBitrate(t.bitrate),
		description: await audioDescription(iso, t.id),
		language,
		title: trackTitle(udtaName(trak) ?? t.name, language),
		// tkhd's track_enabled bit. Muxers set it on the one track of each kind
		// to play by default and clear it on the alternatives.
		isDefault: ((trak?.tkhd?.flags ?? 1) & 1) === 1
	};
}

/** The title a muxer keeps in the track's udta `name` box, which mp4box leaves unparsed. */
function udtaName(trak: ReturnType<ISOFile['getTrackById']> | undefined): string | null {
	const box = trak?.udta?.boxes?.find((b) => b.type === 'name') as
		{ data?: Uint8Array } | undefined;
	if (!box?.data?.length) return null;
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(box.data);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * The widest keyframe gap a file may have and still stream. Transcoding cannot
 * rescue a file past this: every representation shares rep 0's segment grid
 * (types.ts TrackIndex), so encoded rungs inherit the same giant segments, and
 * re-gridding would mean cutting rep 0 mid-GOP.
 */
const MAX_RAP_GAP_SEC = 30;

function sparseKeyframeReason(video: VideoTrackInfo): string {
	const gap = Math.round(video.maxRapGapSec);
	return (
		`The video track's keyframes are up to ${gap}s apart, and a stream can only be cut at keyframes, ` +
		`so this file would become a few enormous segments with no way to seek or adapt quality. ` +
		`It needs re-encoding with a normal keyframe interval (a few seconds) before it can be shared.`
	);
}

function isPlayable(info: TrackInfo, checker: TypeSupportChecker | null): boolean {
	if (!checker || !info.codec) return false;
	const mime = info.kind === 'video' ? 'video/mp4' : 'audio/mp4';
	try {
		return checker.isTypeSupported(`${mime}; codecs="${info.codec}"`);
	} catch {
		return false;
	}
}

async function isDecodable(info: TrackInfo): Promise<boolean> {
	if (!info.codec) return false;
	if (info.kind === 'video') {
		if (typeof VideoDecoder === 'undefined') return false;
		return isSupported(() =>
			VideoDecoder.isConfigSupported({
				codec: info.codec,
				codedWidth: info.width || undefined,
				codedHeight: info.height || undefined,
				description: info.description
			})
		);
	}
	// AC-3 and E-AC-3 decode in WebAssembly where WebCodecs cannot (audio-codecs.ts).
	const decoder = await resolveAudioDecoder({
		codec: info.codec,
		sampleRate: info.sampleRate || AUDIO_ENCODE_PROBE.sampleRate,
		numberOfChannels: info.channels || AUDIO_ENCODE_PROBE.numberOfChannels,
		description: info.description
	});
	return decoder !== null;
}

/** MPEG-4 object type indications (ISO 14496-1). */
function mp4aLabel(oti: string | undefined): string {
	switch ((oti ?? '').toLowerCase()) {
		case '40':
		case '66':
		case '67':
		case '68':
			return 'AAC';
		case '69':
		case '6b':
			return 'MP3';
		case 'a5':
			return 'AC-3';
		case 'a6':
			return 'E-AC-3';
		case 'a9':
		case 'aa':
		case 'ab':
		case 'ac':
			return 'DTS';
		default:
			return oti ? `MPEG-4 audio (object type 0x${oti})` : 'MPEG-4 audio';
	}
}

/** Plain-language codec names for rejection messages. */
function codecLabel(codec: string): string {
	const parts = codec.split('.');
	switch (parts[0].toLowerCase()) {
		case 'avc1':
		case 'avc3':
			return 'H.264';
		case 'hvc1':
		case 'hev1':
			return 'HEVC (H.265)';
		case 'vvc1':
		case 'vvi1':
			return 'VVC (H.266)';
		case 'av01':
			return 'AV1';
		case 'vp09':
			return 'VP9';
		case 'vp08':
		case 'vp8':
			return 'VP8';
		case 'mp4v':
			return 'MPEG-4 Part 2';
		case 'mjpg':
			return 'Motion JPEG';
		case 'ac-3':
			return 'AC-3';
		case 'ec-3':
			return 'E-AC-3';
		case 'ac-4':
			return 'AC-4';
		case 'opus':
			return 'Opus';
		case 'vorbis':
			return 'Vorbis';
		case 'mp3':
			return 'MP3';
		case 'truehd':
		case 'mlpa':
			return 'Dolby TrueHD';
		case 'flac':
			return 'FLAC';
		case 'alac':
			return 'ALAC';
		case 'dtsc':
		case 'dtse':
		case 'dtsh':
		case 'dtsl':
			return 'DTS';
		case 'mha1':
		case 'mha2':
		case 'mhm1':
		case 'mhm2':
			return 'MPEG-H 3D Audio';
		case 'mp4a':
			return mp4aLabel(parts[1]);
		default:
			return codec;
	}
}

type Verdict = { action: TrackAction; reason: string | null };

/**
 * `reason` is set only when the track is unrecoverable, and names the cause:
 * no WebCodecs, no decoder, or no encoder. WebCodecs draws on the same
 * decoders MSE does, so a file can be 'transcode' on one machine and 'reject'
 * on the next. Audio is the exception for AC-3 and E-AC-3, which decode in
 * WebAssembly everywhere.
 */
async function classifyTrack(
	info: TrackInfo,
	checker: TypeSupportChecker | null,
	caps: Capabilities,
	subject = `${info.kind} track`
): Promise<Verdict> {
	if (isPlayable(info, checker)) return { action: 'passthrough', reason: null };

	const kind = info.kind;
	const label = codecLabel(info.codec);
	const target = kind === 'video' ? 'H.264' : 'AAC';

	// Audio can be converted without WebCodecs: both of its WebAssembly coders
	// stand in where the browser has none.
	if (kind === 'video' && !caps.webCodecs) {
		return {
			action: 'none',
			reason: `The ${subject} is ${label}, which this browser cannot play, and this browser has no WebCodecs support, so there is nothing here that can convert it to ${target}.`
		};
	}

	if (!(await isDecodable(info))) {
		return {
			action: 'none',
			reason: `The ${subject} is ${label} and this browser cannot decode it, so it cannot be converted to ${target} either.`
		};
	}

	const encodable = kind === 'video' ? caps.videoEncode : caps.audioEncode;
	if (!encodable) {
		return {
			action: 'none',
			reason: `The ${subject} is ${label}, which this browser cannot play. It can be decoded, but this browser has no ${target} encoder to convert it into.`
		};
	}

	return { action: 'transcode', reason: null };
}

/** "the AC-3 audio track must be converted to AAC" */
function transcodeClause(info: TrackInfo, subject = `${info.kind} track`): string {
	const target = info.kind === 'video' ? 'H.264' : 'AAC';
	return `the ${codecLabel(info.codec)} ${subject} must be converted to ${target}`;
}

/** How a sentence names one audio track: by its label once there are several to tell apart. */
function audioSubject(label: string, several: boolean): string {
	return several ? `audio track "${label}"` : 'audio track';
}

/** "H.264 video and AAC audio" */
function passthroughList(tracks: TrackInfo[]): string {
	return tracks.map((t) => `${codecLabel(t.codec)} ${t.kind}`).join(' and ');
}

function directReason(video: VideoTrackInfo | null, soundtracks: Soundtrack[]): string {
	// One entry per codec, not per soundtrack: three AAC tracks are "AAC audio".
	const audio = [...new Map(soundtracks.map((s) => [codecLabel(s.info.codec), s.info])).values()];
	const present = [...(video ? [video] : []), ...audio];
	const list = passthroughList(present);
	const verb = present.length > 1 ? 'play' : 'plays';
	const missing = !video
		? ' The file has no video track.'
		: soundtracks.length === 0
			? ' The file has no audio track.'
			: '';
	return `${list} ${verb} natively here, so the file streams untouched.${missing}`;
}

// ---------------------------------------------------------------------------
// Container sniffing
// ---------------------------------------------------------------------------

function fourcc(bytes: Uint8Array, offset: number): string {
	if (bytes.length < offset + 4) return '';
	return String.fromCharCode(
		bytes[offset],
		bytes[offset + 1],
		bytes[offset + 2],
		bytes[offset + 3]
	);
}

type Container = 'mp4' | 'matroska' | 'avi' | 'ogg' | 'flv' | 'mpegts' | 'playlist' | 'unknown';

/** MPEG-TS: a sync byte every 188 bytes. One 0x47 at offset 0 is not evidence; three are. */
async function isTransportStream(file: ByteSource): Promise<boolean> {
	try {
		const b = new Uint8Array(await file.read(0, 188 * 3 + 1));
		return b.length > 376 && b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47;
	} catch {
		return false;
	}
}

async function sniffContainer(file: ByteSource): Promise<Container> {
	let head: Uint8Array;
	try {
		head = new Uint8Array(await file.read(0, 16));
	} catch {
		return 'unknown';
	}
	if (fourcc(head, 4) === 'ftyp') return 'mp4';
	if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)
		return 'matroska';
	if (fourcc(head, 0) === 'RIFF' && fourcc(head, 8) === 'AVI ') return 'avi';
	if (fourcc(head, 0) === 'OggS') return 'ogg';
	if (fourcc(head, 0).slice(0, 3) === 'FLV') return 'flv';
	// An HLS playlist saved and opened as a file. A link to one is read as a
	// stream instead; remote.ts decides that before the probe is asked.
	if (new TextDecoder().decode(head.subarray(0, 7)) === '#EXTM3U') return 'playlist';
	if (head[0] === 0x47 && (await isTransportStream(file))) return 'mpegts';
	return 'unknown';
}

/** What opens today, so a refusal can say where the line is. */
const SUPPORTED = 'MP4, MOV, MKV and WebM files open directly';

const REMUX_HINT =
	'Remux it to MP4 or MKV first (nothing is re-encoded): ffmpeg -i input -c copy output.mkv';

/** A rejection the container alone decides. */
function unreadable(container: Container): { code: FaultCode; reason: string; remedy?: string } {
	switch (container) {
		case 'mp4':
			return {
				code: 'damaged',
				reason:
					'This MP4 has no readable moov box, the index that says where every frame lives, so the file is truncated or damaged.'
			};
		case 'avi':
			return {
				code: 'container',
				reason: `This is an AVI file, which this app cannot read. ${SUPPORTED}.`,
				remedy: REMUX_HINT
			};
		case 'ogg':
			return {
				code: 'container',
				reason: `This is an Ogg file, which this app cannot read. ${SUPPORTED}.`,
				remedy: REMUX_HINT
			};
		case 'mpegts':
			return {
				code: 'container',
				reason: `This is an MPEG transport stream (.ts, .m2ts), which has no index to cut segments from. ${SUPPORTED}.`,
				remedy: REMUX_HINT
			};
		case 'flv':
			return {
				code: 'container',
				reason: `This is a Flash Video file (.flv), which this app cannot read. ${SUPPORTED}.`,
				remedy: REMUX_HINT
			};
		case 'playlist':
			return {
				code: 'container',
				reason:
					'This is a streaming playlist: a list of addresses, not a video. The segments it names are not in the file.',
				remedy: "Paste the stream's link instead of opening the playlist file."
			};
		default:
			return {
				code: 'container',
				reason: `This file has neither an MP4 moov box nor a Matroska header, so there are no tracks to read. ${SUPPORTED}.`,
				remedy: REMUX_HINT
			};
	}
}

/**
 * An already fragmented MP4 (fMP4/CMAF). Its sample table is spread across the
 * moofs, so there is no complete index to plan a segment grid from without
 * reading the whole file.
 */
const FRAGMENTED: { code: FaultCode; reason: string; remedy: string } = {
	code: 'container',
	reason:
		'This MP4 is already fragmented (fMP4), so its index is spread through the file and the stream cannot be cut from it.',
	remedy: 'Rewrite it as a plain MP4 first: ffmpeg -i input -c copy -movflags +faststart output.mp4'
};

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

function rejected(
	code: FaultCode,
	reason: string,
	capabilities: Capabilities,
	remedy?: string
): ProbeResult {
	return {
		tier: 'reject',
		reason,
		code,
		...(remedy ? { remedy } : {}),
		video: null,
		videoAction: 'none',
		soundtracks: [],
		refusedSoundtracks: [],
		durationSec: 0,
		container: 'mp4',
		brands: [],
		capabilities
	};
}

export async function probeFile(file: ByteSource): Promise<ProbeResult> {
	const capabilities = await detectCapabilities();

	// Sniff before parsing: a positively identified non-MP4 container will never
	// parse, and the attempts below would read every tail window to find that
	// out. 'unknown' still gets a parse attempt, e.g. an old QuickTime file with
	// an unusual first atom.
	const container = await sniffContainer(file);
	if (container === 'matroska') return probeMatroskaFile(file, capabilities);
	if (container !== 'mp4' && container !== 'unknown') {
		const u = unreadable(container);
		return rejected(u.code, u.reason, capabilities, u.remedy);
	}

	const parsed = await parseMoov(file);
	if (!parsed) {
		const u = unreadable(container);
		return rejected(u.code, u.reason, capabilities, u.remedy);
	}

	const { iso, info } = parsed;
	const brands = info.brands ?? [];

	if (info.isFragmented) {
		const result = rejected(FRAGMENTED.code, FRAGMENTED.reason, capabilities, FRAGMENTED.remedy);
		return { ...result, brands };
	}

	// The first video track, cut into rungs. Every audio track is a soundtrack.
	const videoSrc = info.videoTracks?.[0];
	const video = videoSrc ? await videoTrackInfo(file, iso, videoSrc) : null;
	const audio = await Promise.all((info.audioTracks ?? []).map((t) => audioTrackInfo(iso, t)));

	const movieDurationSec = info.timescale > 0 ? (info.duration || 0) / info.timescale : 0;
	const durationSec = Math.max(
		movieDurationSec,
		video?.durationSec ?? 0,
		...audio.map((a) => a.durationSec)
	);

	return judgeTracks({ video, audio, durationSec, brands }, capabilities);
}

/**
 * Matroska and WebM. matroska/source.ts reads the tracks; from there the film
 * is judged as an MP4 is, because the origin turns it into the same CMAF.
 */
async function probeMatroskaFile(
	file: ByteSource,
	capabilities: Capabilities
): Promise<ProbeResult> {
	const asMatroska = (result: ProbeResult): ProbeResult => ({ ...result, container: 'matroska' });
	let probed: Awaited<ReturnType<typeof probeMatroska>>;
	try {
		probed = await probeMatroska(file);
	} catch {
		probed = null;
	}
	if (!probed) {
		return asMatroska(
			rejected(
				'damaged',
				'This Matroska file (.mkv or .webm) has no readable track list, so it is truncated or damaged.',
				capabilities
			)
		);
	}
	const { facts, problem } = probed;
	if (problem) {
		const result = rejected(problem.code, problem.reason, capabilities, problem.remedy);
		return asMatroska({ ...result, video: facts.video, durationSec: facts.durationSec });
	}
	return asMatroska(await judgeTracks(facts, capabilities));
}

/** What a film's tracks are, before they are judged. */
export type TrackFacts = {
	video: VideoTrackInfo | null;
	/** Every audio track, in the film's own order. */
	audio: AudioTrackInfo[];
	durationSec: number;
	brands: string[];
};

/**
 * The verdict on a film's tracks: play them as they are, convert them, or
 * refuse, and why. Separate from `probeFile` because a stream (hls-source.ts)
 * gathers the same facts from an init segment, its first media segment and its
 * playlist.
 */
export async function judgeTracks(facts: TrackFacts, known?: Capabilities): Promise<ProbeResult> {
	const capabilities = known ?? (await detectCapabilities());
	const { video, audio, durationSec, brands } = facts;

	if (!video && audio.length === 0) {
		const result = rejected(
			'empty',
			'This file has no video and no audio track, only metadata, so there is nothing to play.',
			capabilities
		);
		return { ...result, brands, durationSec };
	}

	const checker = playbackChecker();
	if (!checker) {
		const result = rejected(
			'browser',
			'This browser has neither MediaSource nor ManagedMediaSource, so it cannot play a segmented stream at all, whatever the file contains. Hosting needs a current desktop browser.',
			capabilities
		);
		return { ...result, video, brands, durationSec };
	}

	const videoVerdict: Verdict = video
		? await classifyTrack(video, checker, capabilities)
		: { action: 'none', reason: null };

	// Labelled together, so a label tells apart tracks that are offered from
	// ones that are not as well as from each other.
	const labels = soundtrackLabels(audio);
	const several = audio.length > 1;
	const soundtracks: Soundtrack[] = [];
	const refusedSoundtracks: RefusedSoundtrack[] = [];
	for (const [i, info] of audio.entries()) {
		const verdict = await classifyTrack(
			info,
			checker,
			capabilities,
			audioSubject(labels[i], several)
		);
		if (verdict.action === 'none') {
			refusedSoundtracks.push({ info, label: labels[i], reason: verdict.reason ?? '' });
		} else {
			soundtracks.push({ info, action: verdict.action, label: labels[i] });
		}
	}

	const blockers = [videoVerdict.reason].filter((r): r is string => r !== null);
	// A film with sound has to keep some. One soundtrack this browser can play
	// is enough; the rest are left out and the host is told which.
	if (audio.length > 0 && soundtracks.length === 0) {
		blockers.push(...refusedSoundtracks.map((r) => r.reason));
	}

	// Sparse keyframes block every tier (see MAX_RAP_GAP_SEC). Checked after the
	// codec verdicts so a file with both problems is told both.
	if (video && video.maxRapGapSec > MAX_RAP_GAP_SEC) {
		blockers.push(sparseKeyframeReason(video));
	}

	const ordered = defaultFirst(soundtracks);
	let tier: Tier;
	let reason: string;
	let code: FaultCode = 'unknown';
	if (blockers.length > 0) {
		tier = 'reject';
		reason = blockers.join(' ');
		// With both problems the code is the more specific one, keyframes.
		code = video && video.maxRapGapSec > MAX_RAP_GAP_SEC ? 'keyframes' : 'codec';
	} else if (videoVerdict.action === 'transcode' || ordered.some((s) => s.action === 'transcode')) {
		tier = 'transcode';
		reason = `This file cannot stream untouched: ${transcodeClauses(video, videoVerdict.action, ordered).join(' and ')}.`;
	} else {
		tier = 'direct';
		reason = directReason(video, ordered);
	}

	return {
		tier,
		reason,
		code,
		video,
		videoAction: videoVerdict.action,
		soundtracks: tier === 'reject' ? [] : ordered,
		refusedSoundtracks,
		durationSec,
		container: 'mp4',
		brands,
		capabilities
	};
}

function transcodeClauses(
	video: VideoTrackInfo | null,
	videoAction: TrackAction,
	soundtracks: Soundtrack[]
): string[] {
	const clauses: string[] = [];
	if (video && videoAction === 'transcode') clauses.push(transcodeClause(video));
	const several = soundtracks.length > 1;
	for (const s of soundtracks) {
		if (s.action === 'transcode') {
			clauses.push(transcodeClause(s.info, audioSubject(s.label, several)));
		}
	}
	return clauses;
}

/** What one init segment declares: the parsed file, and the first track of each kind. */
export type InitTracks = {
	iso: ISOFile;
	video: VideoTrackInfo | null;
	audio: AudioTrackInfo | null;
	brands: string[];
};

/**
 * Reads an init segment (ftyp + moov, no samples) the way `probeFile` reads a
 * file's moov. What a sample table would have said (duration, frame rate,
 * keyframe spacing, bitrate) comes back as zero for the caller to fill in.
 * Null when the bytes hold no moov.
 */
export async function readInit(init: Uint8Array): Promise<InitTracks | null> {
	const { iso, getInfo } = newIsoFile();
	append(iso, MP4BoxBuffer.fromArrayBuffer(init.slice().buffer, 0));
	const info = getInfo();
	if (!info) return null;

	const file = memoryBytes('init', init);
	const videoSrc = info.videoTracks?.[0];
	const audioSrc = info.audioTracks?.[0];
	return {
		iso,
		video: videoSrc ? await videoTrackInfo(file, iso, videoSrc) : null,
		audio: audioSrc ? await audioTrackInfo(iso, audioSrc) : null,
		brands: info.brands ?? []
	};
}

/**
 * The soundtracks a playable film goes without, so the host knows the one they
 * wanted is missing.
 */
export function soundtrackNote(p: ProbeResult): string | null {
	const left = p.refusedSoundtracks;
	if (p.tier === 'reject' || left.length === 0) return null;
	const named = left.map((r) => `"${r.label}" (${codecLabel(r.info.codec)})`);
	const list =
		named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
	return left.length === 1
		? `The audio track ${list} is left out: this browser can't play it or convert it.`
		: `The audio tracks ${list} are left out: this browser can't play them or convert them.`;
}

/**
 * `p.reason`, except that a transcode-tier file's message depends on whether
 * the transcoder is available.
 */
export function tierMessage(p: ProbeResult, transcoderAvailable: boolean): string {
	if (p.tier !== 'transcode') return p.reason;

	const list = transcodeClauses(p.video, p.videoAction, p.soundtracks).join(' and ');

	return transcoderAvailable
		? `This file needs transcoding: ${list}. The host converts it while it streams.`
		: `This file needs transcoding, which is not built yet: ${list}.`;
}
