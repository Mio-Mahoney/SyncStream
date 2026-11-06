/**
 * Binary framing for the `data` channel. SCTP preserves message boundaries, so
 * one send is one frame and there is no length prefix.
 *
 *   [u8  msgType]
 *   [u32 requestId]
 *   [u32 chunkIndex]
 *   [u32 totalChunks]
 *   [payload]
 */

export const HEADER_BYTES = 13;

/** 64KB is the interop-safe message size across browsers; Chrome alone tolerates 256KB. */
export const CHUNK_BYTES = 64 * 1024;

/**
 * Ceiling on one reassembled payload, and therefore on `totalChunks`, a u32 off
 * the wire that sizes an allocation. Far above any real segment (~25MB at most).
 */
export const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CHUNKS = Math.ceil(MAX_PAYLOAD_BYTES / CHUNK_BYTES);

/**
 * Per-link caps on partial reassembly. Frames are only admitted for requests
 * this side made (`attachChannels`), so these bound a peer that starts replies
 * and never finishes them. Past either cap the oldest partial is dropped.
 */
export const MAX_PENDING_REQUESTS = 32;
export const MAX_PENDING_BYTES = 2 * MAX_PAYLOAD_BYTES;

export enum WireMsgType {
	/** Segment or init-segment payload, keyed by the reqId of a `segReq`. */
	SegData = 1
}

export type WireFrame = {
	type: WireMsgType;
	requestId: number;
	chunkIndex: number;
	totalChunks: number;
	payload: Uint8Array;
};

export function encodeFrame(
	type: WireMsgType,
	requestId: number,
	chunkIndex: number,
	totalChunks: number,
	payload: Uint8Array
): ArrayBuffer {
	const buf = new ArrayBuffer(HEADER_BYTES + payload.byteLength);
	const view = new DataView(buf);
	view.setUint8(0, type);
	view.setUint32(1, requestId);
	view.setUint32(5, chunkIndex);
	view.setUint32(9, totalChunks);
	new Uint8Array(buf, HEADER_BYTES).set(payload);
	return buf;
}

export function decodeFrame(buf: ArrayBuffer): WireFrame {
	if (buf.byteLength < HEADER_BYTES) {
		throw new Error(`wire: frame of ${buf.byteLength} bytes is shorter than the header`);
	}
	const view = new DataView(buf);
	return {
		type: view.getUint8(0),
		requestId: view.getUint32(1),
		chunkIndex: view.getUint32(5),
		totalChunks: view.getUint32(9),
		payload: new Uint8Array(buf, HEADER_BYTES)
	};
}

/** Split a payload into chunk-sized views. Zero-length payloads yield one empty chunk. */
export function chunk(payload: Uint8Array, size = CHUNK_BYTES): Uint8Array[] {
	if (payload.byteLength === 0) return [payload];
	const out: Uint8Array[] = [];
	for (let off = 0; off < payload.byteLength; off += size) {
		out.push(payload.subarray(off, Math.min(off + size, payload.byteLength)));
	}
	return out;
}

type Partial = {
	chunks: (Uint8Array | undefined)[];
	/** The totalChunks the first frame declared. Every later frame must agree. */
	total: number;
	got: number;
	bytes: number;
};

/**
 * Reassembles chunked frames per requestId. Frames are peer input: one that
 * disagrees with itself or with the entry it joins throws. Callers `cancel`
 * requests they no longer want; the caps above are the backstop.
 */
export class Reassembler {
	#pending = new Map<number, Partial>();
	#bytes = 0;
	readonly #maxRequests: number;
	readonly #maxBytes: number;

	constructor(maxRequests = MAX_PENDING_REQUESTS, maxBytes = MAX_PENDING_BYTES) {
		this.#maxRequests = maxRequests;
		this.#maxBytes = maxBytes;
	}

	/** Returns the complete payload once the last chunk of a request lands. */
	push(frame: WireFrame): Uint8Array | null {
		const { requestId, chunkIndex, totalChunks, payload } = frame;

		if (totalChunks === 0) return null;
		if (totalChunks > MAX_CHUNKS) {
			throw new Error(`wire: ${totalChunks} chunks exceeds the ${MAX_CHUNKS} cap`);
		}
		if (chunkIndex >= totalChunks) {
			throw new Error(`wire: chunk ${chunkIndex} out of range for ${totalChunks} total`);
		}
		// Without this the chunk-count cap bounds nothing.
		if (payload.byteLength > CHUNK_BYTES) {
			this.cancel(requestId);
			throw new Error(`wire: chunk of ${payload.byteLength} bytes exceeds ${CHUNK_BYTES}`);
		}

		if (totalChunks === 1) {
			this.cancel(requestId);
			// Copy: the payload is a view onto the received buffer.
			return new Uint8Array(payload);
		}

		let entry = this.#pending.get(requestId);
		if (!entry) {
			this.#makeRoom();
			entry = { chunks: new Array(totalChunks), total: totalChunks, got: 0, bytes: 0 };
			this.#pending.set(requestId, entry);
		} else if (entry.total !== totalChunks) {
			this.cancel(requestId);
			throw new Error(
				`wire: request ${requestId} changed from ${entry.total} to ${totalChunks} chunks`
			);
		}
		if (entry.chunks[chunkIndex]) return null; // duplicate

		entry.chunks[chunkIndex] = new Uint8Array(payload);
		entry.got++;
		entry.bytes += payload.byteLength;
		this.#bytes += payload.byteLength;
		if (this.#bytes > this.#maxBytes) this.#makeRoom(requestId);

		if (entry.got < totalChunks) return null;

		const out = new Uint8Array(entry.bytes);
		let off = 0;
		for (const c of entry.chunks) {
			out.set(c!, off);
			off += c!.byteLength;
		}
		this.cancel(requestId);
		return out;
	}

	/** Evicts oldest-first until both caps hold, sparing `keep`. */
	#makeRoom(keep?: number): void {
		for (const [id] of this.#pending) {
			if (this.#pending.size < this.#maxRequests && this.#bytes <= this.#maxBytes) return;
			if (id === keep) continue;
			this.cancel(id);
		}
	}

	cancel(requestId: number): void {
		const entry = this.#pending.get(requestId);
		if (!entry) return;
		this.#pending.delete(requestId);
		this.#bytes -= entry.bytes;
	}

	clear(): void {
		this.#pending.clear();
		this.#bytes = 0;
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	get pendingBytes(): number {
		return this.#bytes;
	}
}
