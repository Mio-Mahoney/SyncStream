/**
 * ABR ladder. Rung R's segment N is rep 0's segment N run through decode ->
 * encode -> mux, never a second cut of the film, so every rung shares rep 0's
 * boundaries and timescale by construction. Encoding is lazy.
 */

import type { Track } from '$lib/protocol/control';
import { segKey } from '$lib/protocol/control';
import {
	LADDER,
	NATIVE_REP,
	SEGMENT_CACHE_BYTES,
	type AudioTrackInfo,
	type ProbeResult,
	type RepresentationInfo,
	type Rung,
	type VideoTrackInfo
} from './types';
import type {
	AudioJobSpec,
	EncodeRequest,
	EncodeResponse,
	VideoJobSpec
} from './worker/encode.worker';
import { resolveAacEncoder, resolveAudioDecoder, type CodecImpl } from './audio-codecs';

/** The part of source.ts the ladder consumes: rep 0's bytes are the transcoder's only input. */
export type LadderSource = {
	getInit(repId: number, track: Track): Promise<Uint8Array>;
	getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array>;
};

export type Ladder = {
	/**
	 * Rungs safe to put in the manifest. A rung appears only once its leading
	 * segments are encoded, so Shaka's ABR estimator never reads encode latency
	 * as low throughput.
	 */
	availableRungs(): number[];
	onRungsChanged(cb: (rungs: number[]) => void): () => void;
	/**
	 * Resolves once encoder support has been probed, which fixes the codec
	 * strings in the manifest. Does not wait for any encoding. Await it before
	 * the first MPD.
	 */
	ready(): Promise<void>;
	/** What this rep will be, once known. Null when it does not exist on this device. */
	representation(repId: number, track: Track): RepresentationInfo | null;
	getInit(repId: number, track: Track): Promise<Uint8Array>;
	getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array>;
	/** This segment is wanted soon. Pre-generates ahead of the playhead. */
	note(repId: number, track: Track, segIdx: number): void;
	/**
	 * One `getSegment` caller no longer wants its answer. A queued job with no
	 * other waiters is dropped. A job already on a worker is untouched, and so
	 * are warm-up and lookahead jobs, which nobody was waiting on anyway.
	 */
	release(repId: number, track: Track, segIdx: number): void;
	close(): void;
};

/** Hardware encoders run well above realtime, so a few segments of lead is enough. */
const LOOKAHEAD_SEGMENTS = 3;

/** How much of a rung must exist before it is advertised. */
const WARM_SEGMENTS = 2;

/**
 * Encoded rungs are small next to rep 0's passthrough segments. A quarter of
 * rep 0's cap is far more than the working set of a playhead plus its lead.
 */
const ENCODED_CACHE_BYTES = Math.floor(SEGMENT_CACHE_BYTES / 4);

const PRIORITY_DEMAND = 0;
const PRIORITY_WARM = 1;
const PRIORITY_AHEAD = 2;

type Slot = {
	worker: Worker;
	busy: boolean;
	/** The job the worker is answering right now. A reply naming anything else is stale. */
	jobId: number;
	settle: ((res: EncodeResponse) => void) | null;
};

type Job = {
	key: string;
	repId: number;
	track: Track;
	segIdx: number;
	priority: number;
	/** `getSegment` callers awaiting this. Zero for warm-up and lookahead. */
	waiters: number;
	/** Queued by warm-up or lookahead, so it stays even with nobody waiting. */
	speculative: boolean;
	/** Handed to a worker. Past this point a release cannot stop it. */
	running: boolean;
	promise: Promise<Uint8Array>;
	resolve: (bytes: Uint8Array) => void;
	reject: (err: Error) => void;
};

export function createLadder(source: LadderSource, probe: ProbeResult, lastSegIdx: number): Ladder {
	const video = probe.video;
	const videoTranscode = probe.videoAction === 'transcode';
	/** Audio rep N is soundtrack N. Only the ones the browser cannot play are encoded. */
	const soundtracks = probe.soundtracks;
	const audioTranscode = (repId: number): boolean => soundtracks[repId]?.action === 'transcode';

	// The last segment the source has, read off its index. Never guessed from
	// duration: a stream's grid need not be cut near the target length.
	const maxSegIdx = Math.max(0, lastSegIdx);

	const cache = new Map<string, Uint8Array>();
	let cacheBytes = 0;
	const inits = new Map<string, Uint8Array>();
	const sourceInits = new Map<string, Promise<Uint8Array>>();

	const queue: Job[] = [];
	const pending = new Map<string, Job>();
	const slots: Slot[] = [];
	const maxWorkers = workerBudget();
	let nextJobId = 1;

	const configs = new Map<number, VideoEncoderConfig>();
	let videoDecoderConfig: VideoDecoderConfig | null = null;
	/** Per soundtrack that needs converting, once this browser has said it can. */
	const audioDecoderConfigs = new Map<number, { config: AudioDecoderConfig; impl: CodecImpl }>();
	const audioEncoderConfigs = new Map<number, { config: AudioEncoderConfig; impl: CodecImpl }>();

	let rungs: number[] = [NATIVE_REP];
	const listeners = new Set<(rungs: number[]) => void>();
	let focus = 0;
	let closed = false;

	const readyPromise = resolveConfigs();
	void readyPromise.then(warmUp, () => {});

	/* ------------------------------------------------------------ capability - */

	async function resolveConfigs(): Promise<void> {
		await Promise.all([resolveVideoConfigs(), resolveAudioConfigs()]);
	}

	async function resolveVideoConfigs(): Promise<void> {
		if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return;

		if (video) {
			const dec: VideoDecoderConfig = {
				codec: video.codec,
				description: video.description,
				codedWidth: video.width,
				codedHeight: video.height,
				optimizeForLatency: true
			};
			const decSupport = await VideoDecoder.isConfigSupported(dec).catch(() => null);
			if (decSupport?.supported) {
				videoDecoderConfig = decSupport.config ?? dec;
				for (const rung of LADDER) {
					if (rung.id === NATIVE_REP && !videoTranscode) continue;
					const cfg = await resolveVideoConfig(rung, video);
					if (cfg) configs.set(rung.id, cfg);
				}
			}
		}
	}

	/** WebCodecs where the browser has it, WebAssembly otherwise (audio-codecs.ts). */
	async function resolveAudioConfigs(): Promise<void> {
		for (const [repId, soundtrack] of soundtracks.entries()) {
			if (soundtrack.action !== 'transcode') continue;
			const audio = soundtrack.info;
			const dec = await resolveAudioDecoder({
				codec: audio.codec,
				description: audio.description,
				numberOfChannels: audio.channels,
				sampleRate: audio.sampleRate
			});
			if (!dec) continue;
			audioDecoderConfigs.set(repId, dec);
			const enc = await resolveAudioConfig(audio);
			if (enc) audioEncoderConfigs.set(repId, enc);
		}
	}

	/* ------------------------------------------------------------- warm-up --- */

	async function warmUp(): Promise<void> {
		// Rep 0 is advertised from the start regardless, but when it is a transcode
		// it wants a head start so the first frame does not wait on the first encode.
		if (videoTranscode && configs.has(NATIVE_REP)) {
			await request(NATIVE_REP, 'video', focus, PRIORITY_WARM).catch(() => null);
		}
		// The default soundtrack only: it is the one every player starts on. The
		// others are a choice somebody may never make, and encode when they do.
		if (audioTranscode(NATIVE_REP) && audioEncoderConfigs.has(NATIVE_REP)) {
			await request(NATIVE_REP, 'audio', focus, PRIORITY_WARM).catch(() => null);
		}

		// Started at once, not on first request: a guest's first pick is the lowest
		// warm rung (Shaka's untested-link estimate is 1 Mbps), so its first frame
		// waits on this whole loop.
		//
		// Top-down: 720p, then 480p, then 360p. Rep 0 is always in the set, so every
		// advertised set is a contiguous prefix of the ladder, the only shape
		// Shaka's restrictions window can express exactly (applyRungRestrictions in
		// shaka/config.ts). A cold rung inside the window would stay selectable.
		const order = [...configs.keys()].filter((id) => id !== NATIVE_REP).sort((a, b) => a - b);
		for (const rungId of order) {
			if (closed) return;
			const base = focus;
			let leading: Uint8Array | null = null;
			for (let i = 0; i < WARM_SEGMENTS && base + i <= maxSegIdx; i++) {
				const bytes = await request(rungId, 'video', base + i, PRIORITY_WARM).catch(() => null);
				if (i === 0) leading = bytes;
			}
			if (closed) return;
			// A rung whose leading segment will not encode is not advertised, and
			// neither is anything below it, which would leave a hole in the window.
			if (!leading) return;
			advertise(rungId);
		}
	}

	function advertise(rungId: number): void {
		if (rungs.includes(rungId)) return;
		rungs = [...rungs, rungId].sort((a, b) => a - b);
		const snapshot = [...rungs];
		for (const cb of listeners) cb(snapshot);
	}

	/* --------------------------------------------------------------- cache --- */

	function cacheGet(key: string): Uint8Array | undefined {
		const hit = cache.get(key);
		if (!hit) return undefined;
		cache.delete(key);
		cache.set(key, hit);
		return hit;
	}

	function cachePut(key: string, bytes: Uint8Array): void {
		const old = cache.get(key);
		if (old) {
			cache.delete(key);
			cacheBytes -= old.byteLength;
		}
		cache.set(key, bytes);
		cacheBytes += bytes.byteLength;
		for (const [k, v] of cache) {
			if (cacheBytes <= ENCODED_CACHE_BYTES) break;
			if (k === key) continue;
			cache.delete(k);
			cacheBytes -= v.byteLength;
		}
	}

	/* --------------------------------------------------------------- queue --- */

	function request(
		repId: number,
		track: Track,
		segIdx: number,
		priority: number
	): Promise<Uint8Array> {
		if (closed) return Promise.reject(new Error('ladder is closed'));
		const key = segKey(repId, track, segIdx);
		const hit = cacheGet(key);
		if (hit) return Promise.resolve(hit);

		const demanded = priority === PRIORITY_DEMAND;
		const existing = pending.get(key);
		if (existing) {
			// A segment somebody is waiting on outranks the same one queued speculatively.
			existing.priority = Math.min(existing.priority, priority);
			if (demanded) existing.waiters++;
			return existing.promise;
		}

		let resolve!: (bytes: Uint8Array) => void;
		let reject!: (err: Error) => void;
		const promise = new Promise<Uint8Array>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		const job: Job = {
			key,
			repId,
			track,
			segIdx,
			priority,
			waiters: demanded ? 1 : 0,
			speculative: !demanded,
			running: false,
			promise,
			resolve,
			reject
		};
		pending.set(key, job);
		queue.push(job);
		pump();
		return promise;
	}

	function pump(): void {
		while (!closed && queue.length > 0) {
			const slot = acquire();
			if (!slot) return;
			// Demand before speculation, then nearest the playhead. Distance rather
			// than index so a backward seek is served as promptly as a forward one.
			queue.sort(
				(a, b) => a.priority - b.priority || Math.abs(a.segIdx - focus) - Math.abs(b.segIdx - focus)
			);
			const job = queue.shift()!;
			void execute(job, slot);
		}
	}

	function release(repId: number, track: Track, segIdx: number): void {
		const job = pending.get(segKey(repId, track, segIdx));
		if (!job || job.running) return;
		job.waiters = Math.max(0, job.waiters - 1);
		if (job.waiters > 0 || job.speculative) return;
		pending.delete(job.key);
		const at = queue.indexOf(job);
		if (at !== -1) queue.splice(at, 1);
		job.reject(new DOMException('segment no longer wanted', 'AbortError'));
	}

	async function execute(job: Job, slot: Slot): Promise<void> {
		job.running = true;
		try {
			const bytes = await encode(job, slot);
			cachePut(job.key, bytes);
			job.resolve(bytes);
		} catch (err) {
			job.reject(asError(err));
		} finally {
			pending.delete(job.key);
			slot.busy = false;
			slot.settle = null;
			pump();
		}
	}

	async function encode(job: Job, slot: Slot): Promise<Uint8Array> {
		const spec = job.track === 'video' ? videoSpec(job.repId) : audioSpec(job.repId);
		// Every video rung is encoded from rep 0's picture; a soundtrack from itself.
		const from = job.track === 'video' ? NATIVE_REP : job.repId;
		const init = await sourceInit(from, job.track);
		const seg = await source.getSegment(from, job.track, job.segIdx);
		// The last AAC frame of an audio segment straddles rep 0's boundary (see
		// transcodeAudio in encode.worker.ts). Absent at EOF.
		const next =
			job.track === 'audio'
				? await source.getSegment(from, 'audio', job.segIdx + 1).catch(() => undefined)
				: undefined;

		// close() can only settle a job a worker already holds. This one was still
		// reading rep 0, and a post to a terminated worker is never answered.
		if (closed) throw new Error('ladder is closed');

		const req: EncodeRequest = {
			t: 'encode',
			jobId: nextJobId++,
			track: job.track,
			init,
			seg,
			next,
			spec
		};
		// No transfer list: these are the source's cached rep 0 bytes, and
		// transferring them would detach the copy its cache still holds.
		const res = await post(slot, req);
		if (res.t === 'err') throw new Error(res.error);

		const ik = initKey(job.repId, job.track);
		if (!inits.has(ik)) inits.set(ik, res.init);
		return res.seg;
	}

	function sourceInit(repId: number, track: Track): Promise<Uint8Array> {
		const key = initKey(repId, track);
		let p = sourceInits.get(key);
		if (!p) {
			p = source.getInit(repId, track);
			sourceInits.set(key, p);
		}
		return p;
	}

	/* -------------------------------------------------------------- workers --- */

	function acquire(): Slot | null {
		let slot = slots.find((s) => !s.busy);
		if (!slot) {
			if (slots.length >= maxWorkers) return null;
			slot = { worker: newWorker(), busy: false, jobId: 0, settle: null };
			slots.push(slot);
		}
		slot.busy = true;
		return slot;
	}

	function newWorker(): Worker {
		// Off the main thread, where the encode would jank the host's own playback.
		const worker = new Worker(new URL('./worker/encode.worker.ts', import.meta.url), {
			type: 'module'
		});
		worker.onmessage = (ev: MessageEvent<EncodeResponse>) => {
			const slot = slots.find((s) => s.worker === worker);
			// Slots outlive jobs, so a reply is this job's only if it names this job.
			if (!slot || ev.data?.jobId !== slot.jobId) return;
			const settle = slot.settle;
			slot.settle = null;
			settle?.(ev.data);
		};
		worker.onerror = (ev) => {
			// A worker that has raised an error event is not reusable, and a module
			// that failed to load never answers. Drop it and fail its job; pump()
			// builds a fresh one.
			const idx = slots.findIndex((s) => s.worker === worker);
			if (idx < 0) return;
			const slot = slots[idx];
			slots.splice(idx, 1);
			worker.terminate();
			const settle = slot.settle;
			slot.settle = null;
			settle?.({ t: 'err', jobId: slot.jobId, error: ev.message || 'encode worker failed' });
		};
		return worker;
	}

	function post(slot: Slot, req: EncodeRequest): Promise<EncodeResponse> {
		return new Promise((resolve) => {
			slot.jobId = req.jobId;
			slot.settle = resolve;
			slot.worker.postMessage(req);
		});
	}

	/* ---------------------------------------------------------------- specs --- */

	function videoSpec(repId: number): VideoJobSpec {
		const encoder = configs.get(repId);
		if (!encoder || !videoDecoderConfig) {
			throw new Error(`rung ${repId} is not available on this device`);
		}
		return { kind: 'video', encoder, decoder: videoDecoderConfig };
	}

	function audioSpec(repId: number): AudioJobSpec {
		const encoder = audioEncoderConfigs.get(repId);
		const decoder = audioDecoderConfigs.get(repId);
		if (!encoder || !decoder) throw new Error(audioUnavailableReason(repId));
		return {
			kind: 'audio',
			encoder: encoder.config,
			encoderImpl: encoder.impl,
			decoder: decoder.config,
			decoderImpl: decoder.impl
		};
	}

	function audioUnavailableReason(repId: number): string {
		const audio = soundtracks[repId]?.info;
		if (!audio) return `this file has no soundtrack ${repId}`;
		if (!audioDecoderConfigs.has(repId)) {
			return `audio is ${audio.codec}, which this browser cannot decode`;
		}
		return `audio is ${audio.codec}, which browsers cannot play, and this device cannot encode AAC to replace it`;
	}

	/* ------------------------------------------------------------- serving --- */

	function isEncoded(repId: number, track: Track): boolean {
		if (track === 'audio') return audioTranscode(repId);
		if (repId !== NATIVE_REP) return true;
		return videoTranscode;
	}

	async function getSegment(repId: number, track: Track, segIdx: number): Promise<Uint8Array> {
		if (track === 'audio') {
			if (!soundtracks[repId]) throw new Error(`this file has no soundtrack ${repId}`);
			if (!audioTranscode(repId)) return source.getSegment(repId, 'audio', segIdx);
			await readyPromise;
			if (!audioEncoderConfigs.has(repId)) throw new Error(audioUnavailableReason(repId));
			return request(repId, 'audio', segIdx, PRIORITY_DEMAND);
		}

		if (!video || probe.videoAction === 'none') throw new Error('this file has no video track');
		if (repId === NATIVE_REP && !videoTranscode) {
			return source.getSegment(NATIVE_REP, 'video', segIdx);
		}
		await readyPromise;
		if (!configs.has(repId)) {
			throw new Error(
				repId === NATIVE_REP
					? `video is ${video.codec}, which this browser can neither play nor re-encode`
					: `rung ${repId} is not available on this device`
			);
		}
		focus = segIdx;
		return request(repId, 'video', segIdx, PRIORITY_DEMAND);
	}

	async function getInit(repId: number, track: Track): Promise<Uint8Array> {
		if (track === 'audio' && !soundtracks[repId]) {
			throw new Error(`this file has no soundtrack ${repId}`);
		}
		if (!isEncoded(repId, track)) return sourceInit(track === 'video' ? NATIVE_REP : repId, track);
		await readyPromise;
		const key = initKey(repId, track);
		const have = inits.get(key);
		if (have) return have;
		// The init is a by-product of an encode: it carries the encoder's own avcC
		// or AudioSpecificConfig, which is only knowable by encoding something.
		await request(repId, track, Math.max(0, focus), PRIORITY_DEMAND);
		const init = inits.get(key);
		if (!init) throw new Error(`could not produce an init segment for rep ${repId} ${track}`);
		return init;
	}

	function note(repId: number, track: Track, segIdx: number): void {
		if (closed) return;
		if (track === 'video') focus = segIdx;
		if (!isEncoded(repId, track)) return;
		// A hint can arrive before the encoder configs are resolved, and must not
		// queue jobs for a rung this device lacks. Hints are speculative, so a
		// failed probe is swallowed here rather than left as an unhandled rejection.
		void readyPromise.then(
			() => {
				if (closed) return;
				if (track === 'video' && !configs.has(repId)) return;
				if (track === 'audio' && !audioEncoderConfigs.has(repId)) return;
				for (let i = 0; i < LOOKAHEAD_SEGMENTS; i++) {
					const idx = segIdx + i;
					if (idx > maxSegIdx) break;
					// A guess that does not pan out is not an error. The demand path reports.
					void request(repId, track, idx, PRIORITY_AHEAD).catch(() => {});
				}
			},
			() => {}
		);
	}

	function representation(repId: number, track: Track): RepresentationInfo | null {
		if (track === 'audio') {
			const audio = soundtracks[repId]?.info;
			if (!audio) return null;
			if (!audioTranscode(repId)) {
				return {
					repId,
					track: 'audio',
					codec: audio.codec,
					mimeType: 'audio/mp4',
					bandwidth: audio.bitrate,
					audioChannels: audio.channels,
					audioSampleRate: audio.sampleRate
				};
			}
			const enc = audioEncoderConfigs.get(repId);
			if (!enc) return null;
			return {
				repId,
				track: 'audio',
				codec: 'mp4a.40.2',
				mimeType: 'audio/mp4',
				bandwidth: enc.config.bitrate ?? 128_000,
				audioChannels: enc.config.numberOfChannels,
				audioSampleRate: enc.config.sampleRate
			};
		}

		if (!video || probe.videoAction === 'none') return null;
		if (repId === NATIVE_REP && !videoTranscode) {
			return {
				repId: NATIVE_REP,
				track: 'video',
				codec: video.codec,
				mimeType: 'video/mp4',
				bandwidth: video.bitrate,
				width: video.width,
				height: video.height
			};
		}
		const cfg = configs.get(repId);
		if (!cfg) return null;
		return {
			repId,
			track: 'video',
			codec: cfg.codec,
			mimeType: 'video/mp4',
			bandwidth: cfg.bitrate ?? 0,
			width: cfg.width,
			height: cfg.height
		};
	}

	function close(): void {
		if (closed) return;
		closed = true;
		for (const slot of slots) {
			// A terminated worker never replies, so settle its job first.
			const settle = slot.settle;
			slot.settle = null;
			settle?.({ t: 'err', jobId: slot.jobId, error: 'ladder is closed' });
			slot.worker.terminate();
		}
		slots.length = 0;
		for (const job of queue) job.reject(new Error('ladder is closed'));
		queue.length = 0;
		pending.clear();
		cache.clear();
		cacheBytes = 0;
		inits.clear();
		listeners.clear();
	}

	return {
		availableRungs: () => [...rungs],
		onRungsChanged: (cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		ready: () => readyPromise,
		representation,
		getInit,
		getSegment,
		note,
		release,
		close
	};
}

/* ----------------------------------------------------------------- config --- */

async function resolveVideoConfig(
	rung: Rung,
	video: VideoTrackInfo
): Promise<VideoEncoderConfig | null> {
	const size = fitSize(rung, video.width, video.height);
	if (!size) return null;
	const fps = video.fps > 0 ? Math.round(video.fps) : 30;
	const bitrate = rung.id === NATIVE_REP ? nativeBitrate(video) : rung.videoBitrate;
	const level = avcLevel(size.width, size.height, fps);

	// The software H.264 fallback (OpenH264) is Baseline only, so a High-profile
	// config is simply unsupported without a hardware encoder. Try from High down.
	for (const profile of ['64', '4d', '42']) {
		for (const hardwareAcceleration of ['prefer-hardware', undefined] as const) {
			const cfg: VideoEncoderConfig = {
				codec: `avc1.${profile}00${level}`,
				width: size.width,
				height: size.height,
				bitrate,
				framerate: fps,
				// avcC, not annexb: MSE wants length-prefixed NALs, and the muxer needs
				// the decoder config the encoder only emits in this format.
				avc: { format: 'avc' },
				// Scaled rungs are produced ahead of a moving playhead. Rep 0 is what
				// everyone falls back to and gets quality mode.
				latencyMode: rung.id === NATIVE_REP ? 'quality' : 'realtime',
				bitrateMode: 'variable',
				hardwareAcceleration
			};
			const support = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
			if (support?.supported) return support.config ?? cfg;
		}
	}
	return null;
}

async function resolveAudioConfig(
	audio: AudioTrackInfo
): Promise<{ config: AudioEncoderConfig; impl: CodecImpl } | null> {
	// Windows' AAC encoder is stereo-only, so a 5.1 source has to fold down. The
	// worker downmixes to whatever wins here.
	const channels = [...new Set([audio.channels, 2, 1])].filter((c) => c >= 1);
	return resolveAacEncoder(
		channels.map((numberOfChannels) => ({
			codec: 'mp4a.40.2',
			sampleRate: audio.sampleRate,
			numberOfChannels,
			bitrate: aacBitrate(numberOfChannels)
		}))
	);
}

/** Audio is never re-encoded for bitrate, so this is a quality floor. */
function aacBitrate(channels: number): number {
	return Math.min(256_000, Math.max(96_000, 64_000 * channels));
}

/**
 * Fit inside the rung's box, never upscale. A rung at or above the source's
 * own resolution is not offered.
 */
function fitSize(rung: Rung, srcW: number, srcH: number): { width: number; height: number } | null {
	if (srcW <= 0 || srcH <= 0) return null;
	if (rung.width === null || rung.height === null) return { width: even(srcW), height: even(srcH) };
	const scale = Math.min(rung.width / srcW, rung.height / srcH);
	if (scale >= 1) return null;
	return { width: even(srcW * scale), height: even(srcH * scale) };
}

function even(n: number): number {
	return Math.max(2, Math.round(n / 2) * 2);
}

/**
 * A transcoded rep 0 gets the source's own bitrate or a resolution-derived
 * floor, whichever is larger: HEVC at 4 Mbps does not survive a re-encode to
 * H.264 at 4 Mbps.
 */
function nativeBitrate(video: VideoTrackInfo): number {
	const fps = video.fps > 0 ? video.fps : 30;
	const estimate = Math.round(video.width * video.height * fps * 0.1);
	const target = Math.max(video.bitrate > 0 ? video.bitrate : 0, estimate);
	return Math.min(16_000_000, Math.max(1_000_000, target));
}

/** H.264 Annex A limits. The level must fit the picture or the config is refused. */
const AVC_LEVELS: { hex: string; maxFS: number; maxMBPS: number }[] = [
	{ hex: '1e', maxFS: 1620, maxMBPS: 40_500 }, // 3.0
	{ hex: '1f', maxFS: 3600, maxMBPS: 108_000 }, // 3.1
	{ hex: '20', maxFS: 5120, maxMBPS: 216_000 }, // 3.2
	{ hex: '28', maxFS: 8192, maxMBPS: 245_760 }, // 4.0
	{ hex: '2a', maxFS: 8704, maxMBPS: 522_240 }, // 4.2
	{ hex: '32', maxFS: 22_080, maxMBPS: 589_824 }, // 5.0
	{ hex: '33', maxFS: 36_864, maxMBPS: 983_040 }, // 5.1
	{ hex: '34', maxFS: 36_864, maxMBPS: 2_073_600 } // 5.2
];

function avcLevel(width: number, height: number, fps: number): string {
	const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
	const level = AVC_LEVELS.find((l) => l.maxFS >= macroblocks && l.maxMBPS >= macroblocks * fps);
	return level?.hex ?? '34';
}

/**
 * One or two concurrent encodes, to avoid hardware encoder contention: the
 * host is decoding and rendering the same film on the same chip.
 */
function workerBudget(): number {
	const cores = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency ?? 4) : 4;
	return cores >= 8 ? 2 : 1;
}

function initKey(repId: number, track: Track): string {
	return `${repId}/${track}`;
}

function asError(err: unknown): Error {
	return err instanceof Error ? err : new Error(String(err));
}
