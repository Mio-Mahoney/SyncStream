/**
 * The two data channels we run per peer:
 *
 *   control  id 100  ordered, reliable, JSON
 *   data     id 101  ordered, reliable, binary
 *
 * Both are `negotiated: true`: trystero keeps its own channel through
 * `pc.ondatachannel`, and an in-band channel of ours would fire that handler
 * on the remote and replace trystero's reference. The ids are far from the low
 * ones trystero's channel is auto-assigned.
 */

import { type ControlMessage, decodeControl, encodeControl } from '$lib/protocol/control';
import {
	HEADER_BYTES,
	Reassembler,
	WireMsgType,
	chunk,
	decodeFrame,
	encodeFrame
} from '$lib/protocol/wire';

export const CONTROL_CHANNEL_ID = 100;
export const DATA_CHANNEL_ID = 101;

/**
 * Test-only token bucket over every outbound segment byte, shared across links
 * because a host has one uplink. Null means unshaped. Tests set it through
 * `window.__syncstream.throttle`, since CDP network emulation does not shape
 * WebRTC data channels.
 */
let uplinkCapBps: number | null = null;
let tokens = 0;
let lastRefill = 0;

/** Bytes/sec, or null to unshape. */
export function setUplinkCap(bytesPerSec: number | null): void {
	uplinkCapBps = bytesPerSec;
	tokens = 0;
	lastRefill = performance.now();
}

function abortError(): DOMException {
	return new DOMException('sendSegment aborted', 'AbortError');
}

/** Waits for `bytes` of uplink budget. Rejects on abort without taking tokens. */
async function spend(bytes: number, signal?: AbortSignal): Promise<void> {
	if (uplinkCapBps === null) return;
	for (;;) {
		if (signal?.aborted) throw abortError();
		const now = performance.now();
		const cap = uplinkCapBps;
		if (cap === null) return;
		tokens = Math.min(cap, tokens + ((now - lastRefill) / 1000) * cap);
		lastRefill = now;
		if (tokens >= bytes) {
			tokens -= bytes;
			return;
		}
		const waitMs = ((bytes - tokens) / cap) * 1000;
		await new Promise<void>((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', done);
				resolve();
			};
			const timer = setTimeout(done, Math.max(1, Math.ceil(waitMs)));
			signal?.addEventListener('abort', done, { once: true });
		});
	}
}

/**
 * Stop feeding the SCTP buffer above this. Without the gate a send loop queues
 * the whole file as fast as JS can iterate and the tab runs out of memory.
 */
export const HIGH_WATER = 1024 * 1024;
/** Resume once it has drained to here. */
export const LOW_WATER = 256 * 1024;

/**
 * Throughput is bucketed over a sliding window rather than an EWMA. An EWMA
 * needs a minimum sample interval and reads zero for a burst that fits inside
 * it, which is when Shaka asks for its first bandwidth estimate.
 */
const TP_WINDOW_MS = 2000;
const TP_BUCKETS = 20;
const TP_BUCKET_MS = TP_WINDOW_MS / TP_BUCKETS;

/**
 * Cancelled reqIds to remember. Frames still in flight after a cancel are
 * bounded by HIGH_WATER (~16 chunks), so this is far more than enough.
 */
const CANCEL_MEMORY = 256;

export type ChannelStats = {
	bytesSent: number;
	bytesRecv: number;
	throughputBps: number;
	outboundQueue: number;
	pendingInbound: number;
};

export type PeerChannels = {
	readonly peerId: string;
	/** Resolves when both channels are open; rejects if either dies first. */
	ready(): Promise<void>;
	sendControl(msg: ControlMessage): void;
	/** Rejects with an AbortError if cancelled (`cancelOutbound`) before or during the send. */
	sendSegment(reqId: number, payload: Uint8Array): Promise<void>;
	/** The remote's `segCancel`: stops a running send and refuses one that has yet to start. */
	cancelOutbound(reqId: number): void;
	onControl(cb: (msg: ControlMessage) => void): () => void;
	onSegment(cb: (reqId: number, payload: Uint8Array) => void): () => void;
	/**
	 * Admits the remote's SegData frames for `reqId` until the payload completes
	 * or `cancelInbound`. Frames for a reqId this side did not ask for are
	 * dropped before anything is retained (peer input).
	 */
	expectInbound(reqId: number): void;
	cancelInbound(reqId: number): void;
	readonly stats: ChannelStats;
	onClose(cb: () => void): () => void;
	close(): void;
};

export function attachChannels(pc: RTCPeerConnection, peerId: string): PeerChannels {
	const control = pc.createDataChannel('control', {
		negotiated: true,
		id: CONTROL_CHANNEL_ID,
		ordered: true
	});
	let data: RTCDataChannel;
	try {
		data = pc.createDataChannel('data', {
			negotiated: true,
			id: DATA_CHANNEL_ID,
			ordered: true
		});
	} catch (err) {
		// The caller gets no handle to close `control` with.
		control.close();
		throw err;
	}
	data.binaryType = 'arraybuffer';
	data.bufferedAmountLowThreshold = LOW_WATER;

	const reassembler = new Reassembler();
	const controlCbs = new Set<(msg: ControlMessage) => void>();
	const segmentCbs = new Set<(reqId: number, payload: Uint8Array) => void>();

	/**
	 * Control messages that arrived before anyone subscribed, replayed to the
	 * first subscriber; null after that. A negotiated channel opens as soon as
	 * SCTP is up, so a `hello` can arrive before a handler is registered here.
	 * One sent before this side created its channels at all is discarded by
	 * SCTP; answering the first hello received (host.ts / guest.ts) covers that.
	 */
	let earlyControl: ControlMessage[] | null = [];
	/** Bounds what a peer can make us buffer before we listen. */
	const EARLY_CONTROL_MAX = 64;
	const closeCbs = new Set<() => void>();
	/** Senders parked in `gate`, woken on close. */
	const gateWaiters = new Set<() => void>();
	/** Insertion-ordered, so the oldest entry is the one to evict. */
	const cancelled = new Set<number>();
	/** reqIds this side has asked the remote for and not yet received or given up on. */
	const expected = new Set<number>();
	/** Sends in flight, by the remote's reqId, so its `segCancel` can stop one. */
	const sending = new Map<number, AbortController>();
	/** Cancels that arrived before their send began (bytes still being read or encoded). */
	const cancelledOutbound = new Set<number>();

	let bytesSent = 0;
	let bytesRecv = 0;
	let closed = false;

	// Received bytes per bucket.
	const tpBuckets = new Float64Array(TP_BUCKETS);
	const tpStart = performance.now();
	let tpEpoch = Math.floor(tpStart / TP_BUCKET_MS);

	/** Zeroes the buckets that real time has moved past since the last touch. */
	function tpAdvance(now: number): void {
		const epoch = Math.floor(now / TP_BUCKET_MS);
		if (epoch === tpEpoch) return;
		const stale = Math.min(epoch - tpEpoch, TP_BUCKETS);
		for (let i = 1; i <= stale; i++) tpBuckets[(tpEpoch + i) % TP_BUCKETS] = 0;
		tpEpoch = epoch;
	}

	function recorded(bytes: number): void {
		const now = performance.now();
		bytesRecv += bytes;
		tpAdvance(now);
		tpBuckets[tpEpoch % TP_BUCKETS] += bytes;
	}

	function throughput(): number {
		const now = performance.now();
		tpAdvance(now);
		let sum = 0;
		for (const b of tpBuckets) sum += b;
		if (sum === 0) return 0;
		// Divide by the time observed, not the nominal window, so a link younger
		// than the window is not under-reported.
		const spanMs = Math.min(Math.max(now - tpStart, TP_BUCKET_MS), TP_WINDOW_MS);
		return (sum * 1000) / spanMs;
	}

	function shutdown(): void {
		if (closed) return;
		closed = true;

		control.removeEventListener('message', onControlMessage);
		data.removeEventListener('message', onDataMessage);
		for (const dc of [control, data]) {
			dc.removeEventListener('close', shutdown);
			dc.removeEventListener('error', shutdown);
			try {
				dc.close();
			} catch {
				// Already gone with the connection.
			}
		}
		// The pc belongs to trystero; only the channels are ours to close.

		for (const wake of [...gateWaiters]) wake();
		gateWaiters.clear();
		reassembler.clear();
		cancelled.clear();
		expected.clear();
		for (const c of sending.values()) c.abort();
		sending.clear();
		cancelledOutbound.clear();

		const cbs = [...closeCbs];
		closeCbs.clear();
		controlCbs.clear();
		segmentCbs.clear();
		for (const cb of cbs) cb();
	}

	function onControlMessage(ev: MessageEvent): void {
		if (typeof ev.data !== 'string') return; // control is JSON only
		recorded(ev.data.length);
		const msg = decodeControl(ev.data);
		if (!msg) return; // peer input: garbage is ignored, the link stays up
		if (controlCbs.size === 0 && earlyControl !== null) {
			if (earlyControl.length < EARLY_CONTROL_MAX) earlyControl.push(msg);
			return;
		}
		for (const cb of [...controlCbs]) cb(msg);
	}

	function onDataMessage(ev: MessageEvent): void {
		if (!(ev.data instanceof ArrayBuffer)) return;
		recorded(ev.data.byteLength);

		let done: Uint8Array | null;
		let reqId: number;
		try {
			const frame = decodeFrame(ev.data);
			if (frame.type !== WireMsgType.SegData) return;
			reqId = frame.requestId;
			// Not asked for, or cancelled: dropped before anything is allocated.
			if (!expected.has(reqId) || cancelled.has(reqId)) return;
			done = reassembler.push(frame);
		} catch {
			// Malformed framing drops one request, not the connection.
			return;
		}
		if (!done) return;
		expected.delete(reqId);
		for (const cb of [...segmentCbs]) cb(reqId, done);
	}

	control.addEventListener('message', onControlMessage);
	data.addEventListener('message', onDataMessage);
	for (const dc of [control, data]) {
		dc.addEventListener('close', shutdown);
		dc.addEventListener('error', shutdown);
	}

	function channelReady(dc: RTCDataChannel): Promise<void> {
		if (dc.readyState === 'open') return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const off = (): void => {
				dc.removeEventListener('open', onOpen);
				dc.removeEventListener('close', onFail);
				dc.removeEventListener('error', onFail);
			};
			const onOpen = (): void => {
				off();
				resolve();
			};
			const onFail = (): void => {
				off();
				reject(new Error(`channel: ${dc.label} to ${peerId} died before it opened`));
			};
			dc.addEventListener('open', onOpen);
			dc.addEventListener('close', onFail);
			dc.addEventListener('error', onFail);
		});
	}

	const readyPromise = Promise.all([channelReady(control), channelReady(data)]).then(
		() => undefined
	);
	// ready() may never be called; a failure must not go unhandled.
	readyPromise.catch(() => {});

	/**
	 * Backpressure. Resolves at once while the SCTP buffer has room, otherwise
	 * when 'bufferedamountlow' fires. The bufferedAmount check and the listener
	 * registration share one synchronous turn, so the event cannot be missed.
	 */
	function gate(signal?: AbortSignal): Promise<void> {
		if (closed) return Promise.reject(new Error(`channel: link to ${peerId} is closed`));
		if (data.bufferedAmount <= HIGH_WATER) return Promise.resolve();

		return new Promise<void>((resolve, reject) => {
			const off = (): void => {
				data.removeEventListener('bufferedamountlow', onLow);
				signal?.removeEventListener('abort', onAbort);
				gateWaiters.delete(onClosed);
			};
			const onLow = (): void => {
				off();
				resolve();
			};
			const onAbort = (): void => {
				off();
				reject(abortError());
			};
			const onClosed = (): void => {
				off();
				reject(new Error(`channel: link to ${peerId} closed mid-send`));
			};
			data.addEventListener('bufferedamountlow', onLow);
			signal?.addEventListener('abort', onAbort, { once: true });
			gateWaiters.add(onClosed);
		});
	}

	return {
		peerId,

		ready: () => readyPromise,

		sendControl(msg: ControlMessage): void {
			// Dropped rather than thrown when the channel is not open: a peer
			// leaving mid-broadcast is routine, and onClose reports it.
			if (control.readyState !== 'open') return;
			const raw = encodeControl(msg);
			control.send(raw);
			bytesSent += raw.length;
		},

		async sendSegment(reqId: number, payload: Uint8Array): Promise<void> {
			if (cancelledOutbound.delete(reqId)) throw abortError();
			const controller = new AbortController();
			const { signal } = controller;
			sending.set(reqId, controller);
			try {
				const chunks = chunk(payload);
				const total = chunks.length;
				for (let i = 0; i < total; i++) {
					if (signal.aborted) throw abortError();
					await gate(signal);
					await spend(chunks[i]!.byteLength + HEADER_BYTES, signal);
					if (signal.aborted) throw abortError();
					if (data.readyState !== 'open') {
						throw new Error(`channel: link to ${peerId} closed after ${i}/${total} chunks`);
					}
					const frame = encodeFrame(WireMsgType.SegData, reqId, i, total, chunks[i]);
					data.send(frame);
					bytesSent += frame.byteLength;
				}
			} finally {
				if (sending.get(reqId) === controller) sending.delete(reqId);
			}
		},

		cancelOutbound(reqId: number): void {
			const controller = sending.get(reqId);
			if (controller) {
				controller.abort();
				return;
			}
			cancelledOutbound.add(reqId);
			if (cancelledOutbound.size > CANCEL_MEMORY) {
				const oldest = cancelledOutbound.values().next().value;
				if (oldest !== undefined) cancelledOutbound.delete(oldest);
			}
		},

		onControl(cb) {
			controlCbs.add(cb);
			if (earlyControl !== null) {
				const queued = earlyControl;
				earlyControl = null;
				// Replayed in a microtask: the caller registers onControl and
				// onSegment back to back, and a `ready` delivered inside the first
				// call would start playback before the segment handler exists.
				if (queued.length > 0) {
					queueMicrotask(() => {
						for (const msg of queued) {
							if (closed) return;
							cb(msg);
						}
					});
				}
			}
			return () => controlCbs.delete(cb);
		},

		onSegment(cb) {
			segmentCbs.add(cb);
			return () => segmentCbs.delete(cb);
		},

		expectInbound(reqId: number): void {
			expected.add(reqId);
			cancelled.delete(reqId);
		},

		cancelInbound(reqId: number): void {
			expected.delete(reqId);
			reassembler.cancel(reqId);
			// Chunks already in flight keep arriving and must not open a new partial.
			cancelled.add(reqId);
			if (cancelled.size > CANCEL_MEMORY) {
				const oldest = cancelled.values().next().value;
				if (oldest !== undefined) cancelled.delete(oldest);
			}
		},

		get stats(): ChannelStats {
			return {
				bytesSent,
				bytesRecv,
				// Includes control traffic, which is negligible next to media.
				throughputBps: throughput(),
				outboundQueue: data.bufferedAmount + control.bufferedAmount,
				pendingInbound: reassembler.pendingBytes
			};
		},

		onClose(cb) {
			if (closed) {
				cb();
				return () => {};
			}
			closeCbs.add(cb);
			return () => closeCbs.delete(cb);
		},

		close: shutdown
	};
}
