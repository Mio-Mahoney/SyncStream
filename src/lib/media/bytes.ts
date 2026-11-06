/**
 * Where a film's bytes come from, as the probe and the origin see it.
 *
 * Both used to take a `File`, and all either ever asked of it was its name,
 * its size and a byte range. Saying so is what lets a film come from somewhere
 * other than the host's disk: a link (remote.ts) answers the same three
 * questions over HTTP Range requests, and nothing above this file can tell the
 * difference. The inversion PLAN.md 3 rests on is unchanged - the host serves
 * ranges of something it never reads whole - only the something has moved.
 */

export type ByteSource = {
	/** What the host would call it: a filename. It becomes the film's title. */
	readonly name: string;
	readonly size: number;
	/**
	 * Bytes `[start, end)`, with `end` clamped to `size`, so a range that starts
	 * at or past the end is empty rather than an error. Rejects when the bytes
	 * cannot be had, and never resolves short: a caller that asked for a segment
	 * gets all of it or a reason.
	 */
	read(start: number, end: number): Promise<ArrayBuffer>;
};

/** The host's own file. `slice` already clamps and already reads lazily. */
export function fileBytes(file: File): ByteSource {
	return {
		name: file.name,
		size: file.size,
		read: (start, end) => file.slice(start, end).arrayBuffer()
	};
}

/** Bytes already in hand, for a reader that only knows how to ask for ranges. */
export function memoryBytes(name: string, bytes: Uint8Array): ByteSource {
	return {
		name,
		size: bytes.byteLength,
		read: async (start, end) => bytes.slice(start, Math.min(end, bytes.byteLength)).buffer
	};
}

/** Granularity of the index cache. The probe and the origin both read in 1MB steps. */
const BLOCK_BYTES = 1024 * 1024;

/**
 * The most the index cache may hold. As large as the widest read the indexing
 * pass makes (source.ts walks the tail back to 64MB), so even that one is
 * fetched once. It is held only until `drop()`, which is before the first
 * segment is cut and long before the encoder's working set exists.
 */
export const INDEX_CACHE_BYTES = 64 * 1024 * 1024;

export type IndexCache = {
	/** The same source, remembering what it has read until `drop()`. */
	readonly bytes: ByteSource;
	/** The index has been read. Forget everything and read straight through from now on. */
	drop(): void;
};

/**
 * Remembers what was read while a film is being indexed, so it is read once.
 *
 * The moov is parsed twice on the way to a film: the probe reads it to decide
 * whether the file can be served, then the origin reads it again to plan the
 * segment grid. Off a disk the second read costs nothing. Over a link it is a
 * second download of a sample table that runs to tens of megabytes for a long
 * film, all of it before the room is told a film is on.
 *
 * Blocks rather than exact ranges, because the two passes ask for overlapping
 * ranges and not identical ones (a 16-byte sniff, then the megabyte around it).
 * A read that fails caches nothing, so the retry asks the source again.
 *
 * Dropped once the origin exists: segment reads are one-shot and the origin
 * keeps its own segment cache, so holding blocks past that point would be a
 * second copy of the film's bytes for nobody.
 */
export function cacheIndexReads(source: ByteSource, capBytes = INDEX_CACHE_BYTES): IndexCache {
	/** Insertion order is recency: a hit is re-inserted, the oldest is evicted first. */
	const blocks = new Map<number, Uint8Array>();
	let held = 0;
	let dropped = false;

	const keep = (index: number, block: Uint8Array) => {
		const prev = blocks.get(index);
		if (prev) held -= prev.byteLength;
		blocks.delete(index);
		blocks.set(index, block);
		held += block.byteLength;
		while (held > capBytes) {
			const oldest = blocks.keys().next();
			if (oldest.done) break;
			held -= blocks.get(oldest.value)?.byteLength ?? 0;
			blocks.delete(oldest.value);
		}
	};

	/** Fetch blocks `[from, to]` in one read and return them, cached as far as the cap allows. */
	const fetchRun = async (from: number, to: number): Promise<Uint8Array[]> => {
		const start = from * BLOCK_BYTES;
		const end = Math.min((to + 1) * BLOCK_BYTES, source.size);
		const buf = new Uint8Array(await source.read(start, end));
		const out: Uint8Array[] = [];
		for (let i = from; i <= to; i++) {
			const at = (i - from) * BLOCK_BYTES;
			// A copy, so evicting one block frees it rather than pinning the run.
			const block = buf.slice(at, Math.min(at + BLOCK_BYTES, buf.byteLength));
			out.push(block);
			if (!dropped) keep(i, block);
		}
		return out;
	};

	const read = async (start: number, rawEnd: number): Promise<ArrayBuffer> => {
		const end = Math.min(rawEnd, source.size);
		if (dropped) return source.read(start, end);
		if (end <= start) return new ArrayBuffer(0);

		const first = Math.floor(start / BLOCK_BYTES);
		const last = Math.floor((end - 1) / BLOCK_BYTES);
		// Held by reference for the length of this read, so a block evicted to
		// make room for a later one in the same read is still there to copy from.
		const have = new Map<number, Uint8Array>();
		for (let i = first; i <= last; i++) {
			const hit = blocks.get(i);
			if (hit) {
				have.set(i, hit);
				keep(i, hit);
			}
		}
		for (let i = first; i <= last; i++) {
			if (have.has(i)) continue;
			let to = i;
			while (to < last && !have.has(to + 1)) to++;
			const run = await fetchRun(i, to);
			run.forEach((block, n) => have.set(i + n, block));
			i = to;
		}

		const out = new Uint8Array(end - start);
		for (let i = first; i <= last; i++) {
			const block = have.get(i) as Uint8Array;
			const blockStart = i * BLOCK_BYTES;
			const from = Math.max(start, blockStart) - blockStart;
			const to = Math.min(end, blockStart + block.byteLength) - blockStart;
			out.set(block.subarray(from, to), blockStart + from - start);
		}
		return out.buffer;
	};

	return {
		bytes: { name: source.name, size: source.size, read },
		drop: () => {
			dropped = true;
			blocks.clear();
			held = 0;
		}
	};
}
