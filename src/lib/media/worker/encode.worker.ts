/**
 * WebCodecs transcode worker. The input is rep 0's own CMAF segment, and every
 * timing decision is read out of those bytes, so the output shares rep 0's grid.
 *
 * Every VideoFrame and AudioData is closed on every path, including errors. A
 * leaked frame holds a slot in the GPU decode pool, and an exhausted pool
 * wedges the encoder for the rest of the session.
 */

import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { createFile, Log, MP4BoxBuffer, type Sample } from 'mp4box';
import type { Track } from '$lib/protocol/control';
import type { CodecImpl } from '$lib/media/audio-codecs';

/** AAC-LC codes exactly 1024 samples per frame. The audio grid below depends on it. */
export const AAC_FRAME_SAMPLES = 1024;

/**
 * mp4-muxer starts a new fragment at any keyframe once the current one is at
 * least this long. One moof per CMAF segment is wanted, so this is past any
 * plausible segment duration. It must stay finite: the muxer rejects a
 * non-finite value.
 */
const NO_FRAGMENT_SPLIT_SEC = 1e9;

/** max_num_reorder_frames is capped at 16 by both H.264 and HEVC. */
const MAX_REORDER_DEPTH = 16;

export type VideoJobSpec = {
	kind: 'video';
	/** Already validated with VideoEncoder.isConfigSupported() on the main thread. */
	encoder: VideoEncoderConfig;
	decoder: VideoDecoderConfig;
};

export type AudioJobSpec = {
	kind: 'audio';
	encoder: AudioEncoderConfig;
	/** 'wasm' where the browser has no AAC encoder (audio-codecs.ts). */
	encoderImpl: CodecImpl;
	decoder: AudioDecoderConfig;
	/** 'wasm' for AC-3 and E-AC-3, which WebCodecs does not decode. */
	decoderImpl: CodecImpl;
};

export type JobSpec = VideoJobSpec | AudioJobSpec;

export type EncodeRequest = {
	t: 'encode';
	jobId: number;
	track: Track;
	/** Rep 0's init segment for this track: ftyp + moov, as source.ts produced it. */
	init: Uint8Array;
	/** Rep 0's media segment (moof + mdat) for the segment being produced. */
	seg: Uint8Array;
	/**
	 * Audio only, and absent at EOF: rep 0's next segment. The last AAC frame of
	 * this segment straddles the boundary and needs its first few samples.
	 */
	next?: Uint8Array;
	spec: JobSpec;
};

export type EncodeOk = {
	t: 'ok';
	jobId: number;
	/** ftyp + moov for this rung. Identical for every segment of the rung. */
	init: Uint8Array;
	/** moof + mdat, tfdt aligned to rep 0. */
	seg: Uint8Array;
};

export type EncodeErr = { t: 'err'; jobId: number; error: string };

export type EncodeResponse = EncodeOk | EncodeErr;

Log.setLogLevel(Log.error);

/** `self` types as a Window under lib.dom, which has a different postMessage. */
const ctx = self as unknown as {
	onmessage: ((ev: MessageEvent<EncodeRequest>) => void) | null;
	postMessage(message: EncodeResponse, transfer?: Transferable[]): void;
};

ctx.onmessage = (ev: MessageEvent<EncodeRequest>) => {
	const req = ev.data;
	if (!req || req.t !== 'encode') return;
	void run(req);
};

async function run(req: EncodeRequest): Promise<void> {
	try {
		const out =
			req.spec.kind === 'video'
				? await transcodeVideo(req, req.spec)
				: await transcodeAudio(req, req.spec);
		const res: EncodeOk = { t: 'ok', jobId: req.jobId, init: out.init, seg: out.seg };
		// The worker owns these buffers, so they are transferred rather than copied.
		ctx.postMessage(res, [out.init.buffer as ArrayBuffer, out.seg.buffer as ArrayBuffer]);
	} catch (err) {
		const res: EncodeErr = { t: 'err', jobId: req.jobId, error: messageOf(err) };
		ctx.postMessage(res);
	}
}

/* ---------------------------------------------------------------- video --- */

async function transcodeVideo(
	req: EncodeRequest,
	spec: VideoJobSpec
): Promise<{ init: Uint8Array; seg: Uint8Array }> {
	const { samples, timescale } = demux(req.init, [req.seg], 'video');
	if (samples.length === 0) throw new Error('rep 0 video segment contains no samples');

	// The re-encode has no B-frames, so the segment starts at the first frame the
	// decoder presents. Rep 0's tfdt is its first decode time, which is earlier
	// by the composition offset when the source has B-frames; MSE splices on
	// presentation time, so presentation start is what has to match. The map
	// keeps each microsecond timestamp's exact source value, so converting back
	// adds no rounding error.
	const ctsByUs = new Map<number, number>();
	let defaultDurUs = 0;
	for (const s of samples) {
		ctsByUs.set(toMicros(s.cts, timescale), s.cts);
		if (defaultDurUs === 0) defaultDurUs = toMicros(s.duration, timescale);
	}

	const width = spec.encoder.width;
	const height = spec.encoder.height;

	const muxer = new Muxer({
		target: new ArrayBufferTarget(),
		// mp4-muxer derives the track's timescale from `frameRate`, and it must be
		// rep 0's timescale. This is not a frame rate claim.
		video: { codec: 'avc', width, height, frameRate: timescale },
		fastStart: 'fragmented',
		// Rebase to zero here and patch tfdt to rep 0's presentation start below.
		// 'strict' would reject every segment after the first.
		firstTimestampBehavior: 'offset',
		minFragmentDuration: NO_FRAGMENT_SPLIT_SEC
	});

	const errors: Error[] = [];
	let canvas: OffscreenCanvas | null = null;
	let ctx: OffscreenCanvasRenderingContext2D | null = null;
	let framesIn = 0;
	let firstOutUs = -1;

	const encoder = new VideoEncoder({
		output: (chunk, meta) => {
			try {
				const data = new Uint8Array(chunk.byteLength);
				chunk.copyTo(data);
				muxer.addVideoChunkRaw(
					data,
					chunk.type,
					chunk.timestamp,
					chunk.duration ?? defaultDurUs,
					meta,
					0
				);
			} catch (err) {
				errors.push(asError(err));
			}
		},
		error: (err) => errors.push(asError(err))
	});
	encoder.configure(spec.encoder);

	const decoder = new VideoDecoder({
		output: (frame) => {
			let scaled: VideoFrame | null = null;
			try {
				if (framesIn === 0) firstOutUs = frame.timestamp;
				if (needsScale(frame, width, height)) {
					if (!canvas) {
						canvas = new OffscreenCanvas(width, height);
						ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
						if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');
					}
					ctx!.drawImage(frame, 0, 0, width, height);
					scaled = new VideoFrame(canvas, {
						timestamp: frame.timestamp,
						duration: frame.duration ?? defaultDurUs,
						alpha: 'discard'
					});
				}
				// A segment must open on an IDR or it is not independently decodable and
				// rung switching breaks.
				encoder.encode(scaled ?? frame, { keyFrame: framesIn === 0 });
				framesIn++;
			} catch (err) {
				errors.push(asError(err));
			} finally {
				scaled?.close();
				frame.close();
			}
		},
		error: (err) => errors.push(asError(err))
	});
	decoder.configure(spec.decoder);

	try {
		for (const s of samples) {
			if (!s.data) throw new Error('mp4box returned a video sample with no data');
			// Backpressure. The decoder runs far ahead of the encoder, and every
			// decoded frame is megabytes of raw video the encoder's queue holds until
			// it gets to it. Capping both queues bounds the raw frames in flight and
			// costs no throughput: the encoder is the bottleneck either way.
			while (
				decoder.decodeQueueSize > MAX_QUEUED_CHUNKS ||
				encoder.encodeQueueSize > MAX_QUEUED_FRAMES
			) {
				await dequeued(decoder, encoder);
				if (errors.length > 0) throw errors[0];
			}
			decoder.decode(
				new EncodedVideoChunk({
					type: s.is_sync ? 'key' : 'delta',
					timestamp: toMicros(s.cts, timescale),
					duration: toMicros(s.duration, timescale),
					data: s.data
				})
			);
		}
		await decoder.flush();
		await encoder.flush();
	} finally {
		if (decoder.state !== 'closed') decoder.close();
		if (encoder.state !== 'closed') encoder.close();
	}

	if (errors.length > 0) throw errors[0];
	if (framesIn === 0) throw new Error('decoder produced no frames');
	// A segment that opens on a CRA rather than an IDR has leading pictures that
	// reference the previous GOP, and the decoder correctly drops them; the tfdt
	// below accounts for that. Losing more than the codec's reorder bound is a
	// broken decode.
	if (samples.length - framesIn > MAX_REORDER_DEPTH) {
		throw new Error(`decoded only ${framesIn} of ${samples.length} frames`);
	}

	muxer.finalize();
	const parts = splitInitAndMedia(new Uint8Array(muxer.target.buffer));
	patchBaseMediaDecodeTime(
		parts.seg,
		ctsByUs.get(firstOutUs) ?? Math.round((firstOutUs * timescale) / 1e6)
	);
	return parts;
}

/** Chunks the decoder may hold, and raw frames the encoder may hold, before the feed waits. */
const MAX_QUEUED_CHUNKS = 8;
const MAX_QUEUED_FRAMES = 4;

/** Resolves when either codec drains an item, or at once if one has already errored. */
function dequeued(decoder: VideoDecoder, encoder: VideoEncoder): Promise<void> {
	return new Promise((resolve) => {
		const done = (): void => {
			decoder.removeEventListener('dequeue', done);
			encoder.removeEventListener('dequeue', done);
			resolve();
		};
		decoder.addEventListener('dequeue', done, { once: true });
		encoder.addEventListener('dequeue', done, { once: true });
		// A codec that has closed on error never dequeues; do not wait on it.
		if (decoder.state === 'closed' || encoder.state === 'closed') done();
	});
}

function needsScale(frame: VideoFrame, width: number, height: number): boolean {
	return (
		frame.codedWidth !== width ||
		frame.codedHeight !== height ||
		frame.displayWidth !== width ||
		frame.displayHeight !== height
	);
}

/* ---------------------------------------------------------------- audio --- */

/**
 * AAC codes on a fixed 1024-sample grid that does not divide rep 0's segment
 * boundaries. Restarting the grid at each segment would re-prime the encoder
 * and tick at every boundary, so the grid is global from sample zero and
 * segment N owns frames [ceil(start/1024), ceil(end/1024)). Consecutive
 * segments tile the timeline exactly, and each is still encodable on its own
 * from rep 0's segment N plus the first frame or so of segment N+1.
 */
async function transcodeAudio(
	req: EncodeRequest,
	spec: AudioJobSpec
): Promise<{ init: Uint8Array; seg: Uint8Array }> {
	const segs = req.next ? [req.seg, req.next] : [req.seg];
	const { samples, timescale } = demux(req.init, segs, 'audio');
	if (samples.length === 0) throw new Error('rep 0 audio segment contains no samples');

	const rate = spec.encoder.sampleRate;
	const segStart = readBaseMediaDecodeTime(req.seg);
	const segEnd = req.next
		? readBaseMediaDecodeTime(req.next)
		: samples[samples.length - 1].dts + samples[samples.length - 1].duration;

	// Absolute output-sample indices. tfdt and the encoder's clock agree because
	// mp4-muxer forces the audio track's timescale to the sample rate.
	const startSample = Math.round((segStart * rate) / timescale);
	const endSample = Math.round((segEnd * rate) / timescale);
	const gridStart = Math.ceil(startSample / AAC_FRAME_SAMPLES) * AAC_FRAME_SAMPLES;
	const gridEnd = Math.ceil(endSample / AAC_FRAME_SAMPLES) * AAC_FRAME_SAMPLES;
	const frames = gridEnd - gridStart;
	if (frames <= 0) throw new Error('audio segment is shorter than one AAC frame');

	const window = new PcmWindow(gridStart, frames, rate);
	if (spec.decoderImpl === 'wasm') {
		await decodeWithWasm(req, segs, gridEnd, window);
	} else {
		await decodeWithWebCodecs(samples, timescale, spec.decoder, gridEnd, window);
	}
	const planes = window.planes;
	const srcChannels = window.channels;
	if (!planes) throw new Error('audio decoder produced no data');

	const outChannels = spec.encoder.numberOfChannels;
	const mixed = downmix(planes, srcChannels, outChannels, frames);

	const muxer = new Muxer({
		target: new ArrayBufferTarget(),
		audio: { codec: 'aac', numberOfChannels: outChannels, sampleRate: rate },
		fastStart: 'fragmented',
		firstTimestampBehavior: 'offset',
		minFragmentDuration: NO_FRAGMENT_SPLIT_SEC
	});
	const mux: AacSink = (data, timestampUs, durationUs, meta) =>
		muxer.addAudioChunkRaw(data, 'key', timestampUs, durationUs, meta);

	if (spec.encoderImpl === 'wasm') {
		await encodeWithWasm(mixed, spec.encoder, gridStart, frames, mux);
	} else {
		await encodeWithWebCodecs(mixed, spec.encoder, gridStart, frames, mux);
	}

	muxer.finalize();
	const parts = splitInitAndMedia(new Uint8Array(muxer.target.buffer));
	patchBaseMediaDecodeTime(parts.seg, gridStart);
	return parts;
}

/**
 * The decoded audio of one segment's grid window, planar, at the encoder's
 * rate. Sized on the first delivery, which says how many channels there are.
 */
class PcmWindow {
	planes: Float32Array<ArrayBuffer> | null = null;
	channels = 0;

	constructor(
		readonly gridStart: number,
		readonly frames: number,
		readonly rate: number
	) {}

	/**
	 * Copies the part of one decoded chunk that lands inside the window. `at` is
	 * the chunk's first frame on the global sample grid. Both decoders' outputs
	 * (WebCodecs AudioData, Mediabunny AudioSample) copy out the same way.
	 */
	add(data: DecodedPcm, at: number): void {
		if (data.sampleRate !== this.rate) {
			throw new Error(
				`decoder emitted ${data.sampleRate} Hz but the encoder is configured for ${this.rate} Hz; no resampler exists in this path`
			);
		}
		if (!this.planes) {
			this.channels = data.numberOfChannels;
			this.planes = new Float32Array(this.channels * this.frames);
		}
		const { planes, channels, frames, gridStart } = this;
		const from = Math.max(gridStart, at);
		const to = Math.min(gridStart + frames, at + data.numberOfFrames);
		if (to <= from) return;
		const frameOffset = from - at;
		const frameCount = to - from;
		const dst = from - gridStart;
		for (let ch = 0; ch < Math.min(channels, data.numberOfChannels); ch++) {
			data.copyTo(planes.subarray(ch * frames + dst, ch * frames + dst + frameCount), {
				planeIndex: ch,
				format: 'f32-planar',
				frameOffset,
				frameCount
			});
		}
	}
}

type DecodedPcm = {
	sampleRate: number;
	numberOfChannels: number;
	numberOfFrames: number;
	copyTo(
		destination: Float32Array,
		options: { planeIndex: number; format: 'f32-planar'; frameOffset: number; frameCount: number }
	): void;
};

async function decodeWithWebCodecs(
	samples: Sample[],
	timescale: number,
	config: AudioDecoderConfig,
	gridEnd: number,
	window: PcmWindow
): Promise<void> {
	const rate = window.rate;
	const errors: Error[] = [];
	const decoder = new AudioDecoder({
		output: (data) => {
			try {
				window.add(data, Math.round((data.timestamp * rate) / 1e6));
			} catch (err) {
				errors.push(asError(err));
			} finally {
				data.close();
			}
		},
		error: (err) => errors.push(asError(err))
	});
	decoder.configure(config);

	try {
		for (const s of samples) {
			if (!s.data) throw new Error('mp4box returned an audio sample with no data');
			// All of rep 0's own segment, plus only as much of the next as the
			// straddling frame needs.
			if (Math.round((s.dts * rate) / timescale) >= gridEnd) break;
			decoder.decode(
				new EncodedAudioChunk({
					type: s.is_sync ? 'key' : 'delta',
					timestamp: toMicros(s.cts, timescale),
					duration: toMicros(s.duration, timescale),
					data: s.data
				})
			);
		}
		await decoder.flush();
	} finally {
		if (decoder.state !== 'closed') decoder.close();
	}
	if (errors.length > 0) throw errors[0];
}

/**
 * AC-3 and E-AC-3, through @mediabunny/ac3. Mediabunny drives its decoders
 * only from an Input it demuxes itself, so it reads the same init and segments
 * mp4box did; with no edit list in rep 0's init (source.ts withoutEditList),
 * both read the same timestamps.
 */
async function decodeWithWasm(
	req: EncodeRequest,
	segs: Uint8Array[],
	gridEnd: number,
	window: PcmWindow
): Promise<void> {
	const mb = await wasmDecoders();
	const input = new mb.Input({
		source: new mb.BufferSource(concat([req.init, ...segs])),
		formats: [mb.MP4]
	});
	try {
		const track = await input.getPrimaryAudioTrack();
		if (!track) throw new Error("rep 0's init segment declares no audio track");
		if (!(await track.canDecode())) {
			throw new Error(`no WebAssembly decoder for ${track.codec ?? 'this codec'}`);
		}
		const sink = new mb.AudioSampleSink(track);
		for await (const sample of sink.samples(undefined, gridEnd / window.rate)) {
			try {
				window.add(sample, Math.round(sample.timestamp * window.rate));
			} finally {
				sample.close();
			}
		}
	} finally {
		input.dispose();
	}
}

/** One encoded AAC frame, timed in microseconds, on its way to the muxer. */
type AacSink = (
	data: Uint8Array,
	timestampUs: number,
	durationUs: number,
	meta: EncodedAudioChunkMetadata | undefined
) => void;

async function encodeWithWebCodecs(
	mixed: Float32Array<ArrayBuffer>,
	config: AudioEncoderConfig,
	gridStart: number,
	frames: number,
	mux: AacSink
): Promise<void> {
	const rate = config.sampleRate;
	const errors: Error[] = [];
	const frameDurUs = Math.round((AAC_FRAME_SAMPLES * 1e6) / rate);
	const encoder = new AudioEncoder({
		output: (chunk, meta) => {
			try {
				const data = new Uint8Array(chunk.byteLength);
				chunk.copyTo(data);
				mux(data, chunk.timestamp, chunk.duration ?? frameDurUs, meta);
			} catch (err) {
				errors.push(asError(err));
			}
		},
		error: (err) => errors.push(asError(err))
	});
	encoder.configure(config);

	// One AudioData starting exactly on the grid: the encoder blocks it into
	// 1024-sample frames from that offset, which is what puts the output frames
	// back on the global grid.
	const input = new AudioData({
		format: 'f32-planar',
		sampleRate: rate,
		numberOfChannels: config.numberOfChannels,
		numberOfFrames: frames,
		timestamp: toMicros(gridStart, rate),
		data: mixed
	});
	try {
		encoder.encode(input);
		await encoder.flush();
	} finally {
		input.close();
		if (encoder.state !== 'closed') encoder.close();
	}
	if (errors.length > 0) throw errors[0];
}

/**
 * Through @mediabunny/aac-encoder, where the browser has no AAC encoder.
 * Mediabunny hands out a custom encoder's frames only from inside an Output,
 * so this runs one whose muxed bytes are discarded and keeps the frames as the
 * encoder emits them.
 *
 * FFmpeg's encoder opens with a priming frame, timed one frame before its
 * input. It is dropped, which leaves exactly the frames of the grid window,
 * each at its own time, as WebCodecs' encoders deliver them.
 */
async function encodeWithWasm(
	mixed: Float32Array<ArrayBuffer>,
	config: AudioEncoderConfig,
	gridStart: number,
	frames: number,
	mux: AacSink
): Promise<void> {
	const mb = await wasmAacEncoder();
	const rate = config.sampleRate;
	const encoded: { packet: EncodedPacket; meta: EncodedAudioChunkMetadata | undefined }[] = [];
	const output = new mb.Output({
		format: new mb.Mp4OutputFormat({ fastStart: 'fragmented' }),
		target: new mb.NullTarget()
	});
	const source = new mb.AudioSampleSource({
		codec: 'aac',
		bitrate: new mb.Quality(config.bitrate ?? 128_000),
		onEncodedPacket: (packet, meta) => {
			encoded.push({ packet, meta });
		}
	});
	output.addAudioTrack(source);
	await output.start();
	const input = new mb.AudioSample({
		format: 'f32-planar',
		sampleRate: rate,
		numberOfChannels: config.numberOfChannels,
		timestamp: gridStart / rate,
		data: mixed
	});
	try {
		await source.add(input);
		await output.finalize();
	} catch (err) {
		await output.cancel().catch(() => {});
		throw err;
	} finally {
		input.close();
	}

	// The decoder config rides on the first frame, which is the priming one.
	let meta: EncodedAudioChunkMetadata | undefined;
	let kept = 0;
	for (const e of encoded) {
		meta ??= e.meta;
		const at = Math.round(e.packet.timestamp * rate);
		if (at < gridStart || at >= gridStart + frames) continue;
		mux(e.packet.data, toMicros(at, rate), toMicros(AAC_FRAME_SAMPLES, rate), meta);
		meta = undefined;
		kept++;
	}
	if (kept === 0) throw new Error('the AAC encoder produced no frames');
}

/* ----------------------------------------------------------- wasm coders --- */

type Mediabunny = typeof import('mediabunny');
type EncodedPacket = InstanceType<Mediabunny['EncodedPacket']>;

let decoders: Promise<Mediabunny> | null = null;
let aacEncoder: Promise<Mediabunny> | null = null;

/**
 * Loaded on first use: the AC-3 build is a few hundred kilobytes, and most
 * films never need it. Registering is global to this worker, and Mediabunny
 * then picks it for any codec WebCodecs lacks.
 */
function wasmDecoders(): Promise<Mediabunny> {
	decoders ??= Promise.all([import('mediabunny'), import('@mediabunny/ac3')]).then(([mb, ac3]) => {
		ac3.registerAc3Decoder();
		return mb;
	});
	return decoders;
}

/**
 * Registered only by a job that the ladder found no native AAC encoder for.
 * Mediabunny prefers a registered encoder over the browser's own, so it must
 * never be registered where the browser has one.
 */
function wasmAacEncoder(): Promise<Mediabunny> {
	aacEncoder ??= Promise.all([import('mediabunny'), import('@mediabunny/aac-encoder')]).then(
		([mb, aac]) => {
			aac.registerAacEncoder();
			return mb;
		}
	);
	return aacEncoder;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

/**
 * Folds the decoded channels down to what the encoder takes (see
 * resolveAudioConfig in ladder.ts). Coefficients are ITU-R BS.775, normalised
 * rather than clipped.
 */
function downmix(
	planes: Float32Array<ArrayBuffer>,
	srcChannels: number,
	outChannels: number,
	frames: number
): Float32Array<ArrayBuffer> {
	if (srcChannels === outChannels) return planes;
	const out = new Float32Array(outChannels * frames);
	const plane = (ch: number) => planes.subarray(ch * frames, ch * frames + frames);

	if (outChannels === 2 && (srcChannels === 6 || srcChannels === 8)) {
		// MP4 channel order for 5.1 and 7.1: L R C LFE Ls Rs [Lb Rb]. LFE is dropped.
		const C = 0.707;
		const norm = 1 / (1 + C + C);
		const l = plane(0);
		const r = plane(1);
		const c = plane(2);
		const ls = plane(4);
		const rs = plane(5);
		const left = out.subarray(0, frames);
		const right = out.subarray(frames, 2 * frames);
		for (let i = 0; i < frames; i++) {
			left[i] = (l[i] + C * c[i] + C * ls[i]) * norm;
			right[i] = (r[i] + C * c[i] + C * rs[i]) * norm;
		}
		return out;
	}

	if (outChannels === 1) {
		const mono = out.subarray(0, frames);
		for (let ch = 0; ch < srcChannels; ch++) {
			const src = plane(ch);
			for (let i = 0; i < frames; i++) mono[i] += src[i] / srcChannels;
		}
		return out;
	}

	// Unknown layout: fold every source channel into every output channel evenly.
	for (let ch = 0; ch < outChannels; ch++) {
		const dst = out.subarray(ch * frames, ch * frames + frames);
		if (srcChannels < outChannels) {
			// Fewer sources than outputs, e.g. mono into an encoder that only takes
			// stereo. Striding from `ch` finds no source for ch >= srcChannels, which
			// would be a silent channel, so wrap and duplicate.
			const from = plane(ch % srcChannels);
			for (let i = 0; i < frames; i++) dst[i] = from[i];
			continue;
		}
		for (let src = ch; src < srcChannels; src += outChannels) {
			const from = plane(src);
			const n = Math.ceil((srcChannels - ch) / outChannels);
			for (let i = 0; i < frames; i++) dst[i] += from[i] / n;
		}
	}
	return out;
}

/* ---------------------------------------------------------------- demux --- */

type Demuxed = { samples: Sample[]; timescale: number };

/**
 * Parses rep 0's init plus one or more of its media segments back into
 * samples. The segments are appended at consecutive offsets so mp4box sees
 * one contiguous stream.
 */
function demux(init: Uint8Array, segs: Uint8Array[], kind: Track): Demuxed {
	const file = createFile(true);
	const samples: Sample[] = [];
	let trackId = -1;
	let timescale = 0;
	let parseError: string | null = null;

	file.onError = (module, message) => {
		parseError = `${module}: ${message}`;
	};
	file.onReady = (info) => {
		const track = (kind === 'video' ? info.videoTracks : info.audioTracks)[0];
		if (!track) return;
		trackId = track.id;
		timescale = track.timescale;
		file.setExtractionOptions(trackId, null, { nbSamples: Number.MAX_SAFE_INTEGER });
		file.start();
	};
	file.onSamples = (id, _user, batch) => {
		if (id !== trackId) return;
		for (const s of batch) samples.push(s);
	};

	file.appendBuffer(toMP4BoxBuffer(init, 0));
	let at = init.byteLength;
	for (const seg of segs) {
		file.appendBuffer(toMP4BoxBuffer(seg, at));
		at += seg.byteLength;
	}
	file.flush();

	if (parseError) throw new Error(`mp4box could not parse rep 0's segment (${parseError})`);
	if (trackId < 0) throw new Error(`rep 0's init segment declares no ${kind} track`);
	return { samples, timescale };
}

function toMP4BoxBuffer(bytes: Uint8Array, fileStart: number): MP4BoxBuffer {
	const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	return MP4BoxBuffer.fromArrayBuffer(copy, fileStart);
}

/* ----------------------------------------------------------------- boxes --- */

type BoxRef = { type: string; start: number; body: number; end: number };

function boxesIn(bytes: Uint8Array, from: number, to: number): BoxRef[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const boxes: BoxRef[] = [];
	let at = from;
	while (at + 8 <= to) {
		let size = view.getUint32(at);
		let body = at + 8;
		if (size === 1) {
			size = Number(view.getBigUint64(at + 8));
			body = at + 16;
		} else if (size === 0) {
			size = to - at;
		}
		if (size < 8 || at + size > to) break;
		let type = '';
		for (let i = 4; i < 8; i++) type += String.fromCharCode(bytes[at + i]);
		boxes.push({ type, start: at, body, end: at + size });
		at += size;
	}
	return boxes;
}

/**
 * mp4-muxer's fragmented output is ftyp | moov | moof | mdat | mfra. The first
 * two are the rung's init segment and the moof/mdat run is the media segment.
 * mfra, a whole-file random access index, is dropped.
 */
function splitInitAndMedia(out: Uint8Array): { init: Uint8Array; seg: Uint8Array } {
	const boxes = boxesIn(out, 0, out.byteLength);
	const first = boxes.findIndex((b) => b.type === 'moof');
	if (first < 1) throw new Error('muxer produced no fragment');
	let mediaEnd = boxes[first].end;
	for (let i = first; i < boxes.length; i++) {
		if (boxes[i].type !== 'moof' && boxes[i].type !== 'mdat') break;
		mediaEnd = boxes[i].end;
	}
	return {
		init: out.slice(0, boxes[first - 1].end),
		seg: out.slice(boxes[first].start, mediaEnd)
	};
}

function findTfdt(seg: Uint8Array): BoxRef {
	const moof = boxesIn(seg, 0, seg.byteLength).find((b) => b.type === 'moof');
	if (!moof) throw new Error('segment has no moof');
	const traf = boxesIn(seg, moof.body, moof.end).find((b) => b.type === 'traf');
	if (!traf) throw new Error('segment has no traf');
	const tfdt = boxesIn(seg, traf.body, traf.end).find((b) => b.type === 'tfdt');
	if (!tfdt) throw new Error('segment has no tfdt');
	return tfdt;
}

function readBaseMediaDecodeTime(seg: Uint8Array): number {
	const tfdt = findTfdt(seg);
	const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
	const version = view.getUint8(tfdt.body);
	return version === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4);
}

/**
 * Has to be rep 0's own value, in rep 0's timescale, or MSE splices the rung
 * in at the wrong place on every switch.
 */
function patchBaseMediaDecodeTime(seg: Uint8Array, value: number): void {
	const tfdt = findTfdt(seg);
	const view = new DataView(seg.buffer, seg.byteOffset, seg.byteLength);
	const version = view.getUint8(tfdt.body);
	if (version === 1) view.setBigUint64(tfdt.body + 4, BigInt(value));
	else view.setUint32(tfdt.body + 4, value);
}

/* ----------------------------------------------------------------- misc --- */

function toMicros(units: number, timescale: number): number {
	return Math.round((units * 1e6) / timescale);
}

function asError(err: unknown): Error {
	return err instanceof Error ? err : new Error(String(err));
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
