/**
 * The `syncstream://` scheme plugin: Shaka asks for a URI and gets bytes back.
 * The fetcher is module-global because `registerScheme` is itself global state
 * on NetworkingEngine; a second registration replaces the first.
 */

import shaka from 'shaka-player/dist/shaka-player.compiled.js';
import { SCHEME } from '$lib/media/manifest';
import { INIT_SEGMENT, type Track } from '$lib/protocol/control';

/**
 * Resolves segment bytes, or rejects. The signal fires when Shaka aborts.
 *
 * The fetcher must enforce its own deadline: with progressSupport=false,
 * NetworkingEngine (shaka-player 5.2.1) applies none of its request timeouts,
 * so a fetcher that never settles hangs Shaka. A rejection is retried.
 */
export type SegmentFetcher = (
	repId: number,
	track: Track,
	segIdx: number,
	signal: AbortSignal
) => Promise<Uint8Array>;

// The read side of the URI shape manifest.ts writes. `rep` sits in the
// authority position, which keeps the URI absolute when Shaka resolves it
// against the manifest URI.
const URI_RE = new RegExp(`^${SCHEME}://rep/(\\d+)/(video|audio)/(?:init|seg/(\\d+))$`);

export function parseSegmentUri(
	uri: string
): { repId: number; track: Track; segIdx: number } | null {
	const m = URI_RE.exec(uri);
	if (!m) return null;
	const repId = Number(m[1]);
	const segIdx = m[3] === undefined ? INIT_SEGMENT : Number(m[3]);
	if (!Number.isSafeInteger(repId) || !Number.isSafeInteger(segIdx)) return null;
	return { repId, track: m[2] as Track, segIdx };
}

let fetcher: SegmentFetcher | null = null;

function abortedError(): shaka.util.Error {
	return new shaka.util.Error(
		shaka.util.Error.Severity.CRITICAL,
		shaka.util.Error.Category.PLAYER,
		shaka.util.Error.Code.OPERATION_ABORTED
	);
}

/** RECOVERABLE and NETWORK so Shaka's retry logic applies. */
function fetchError(uri: string, cause: unknown, requestType: number): shaka.util.Error {
	return new shaka.util.Error(
		shaka.util.Error.Severity.RECOVERABLE,
		shaka.util.Error.Category.NETWORK,
		shaka.util.Error.Code.HTTP_ERROR,
		uri,
		cause,
		requestType
	);
}

/**
 * Remembers which of a fetcher's rejections happened while `during()` held;
 * `caused(err)` is true for a player error whose fetch was one of them.
 * `during()` is checked when the fetch fails because Shaka reports a streaming
 * failure only after a backoff, by which time it may no longer hold.
 */
export function rememberFailuresWhile(
	fetch: SegmentFetcher,
	during: () => boolean
): { fetch: SegmentFetcher; caused: (playerError: unknown) => boolean } {
	const seen = new WeakSet<object>();
	return {
		fetch: async (repId, track, segIdx, signal) => {
			try {
				return await fetch(repId, track, segIdx, signal);
			} catch (err) {
				if (during() && typeof err === 'object' && err !== null) seen.add(err);
				throw err;
			}
		},
		caused: (playerError) => {
			const e = playerError as { category?: unknown; data?: unknown } | null;
			if (e?.category !== shaka.util.Error.Category.NETWORK || !Array.isArray(e.data)) return false;
			// [uri, cause, requestType], as `fetchError` builds it.
			const cause: unknown = e.data[1];
			return typeof cause === 'object' && cause !== null && seen.has(cause);
		}
	};
}

async function run(
	fetch: SegmentFetcher,
	parsed: { repId: number; track: Track; segIdx: number },
	uri: string,
	request: shaka.extern.Request,
	requestType: number,
	signal: AbortSignal
): Promise<shaka.extern.Response> {
	let bytes: Uint8Array;
	try {
		// abort() must reject promptly, even if the fetcher is slow to unwind.
		bytes = await Promise.race([
			fetch(parsed.repId, parsed.track, parsed.segIdx, signal),
			aborts(signal)
		]);
	} catch (e) {
		if (signal.aborted) throw abortedError();
		throw fetchError(uri, e, requestType);
	}
	if (signal.aborted) throw abortedError();
	return {
		uri,
		originalUri: uri,
		// Only copies when `bytes` is a partial view.
		data: shaka.util.BufferUtils.toArrayBuffer(bytes),
		headers: {},
		originalRequest: request,
		fromCache: false
	};
}

function aborts(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		signal.addEventListener('abort', () => reject(abortedError()), { once: true });
	});
}

const plugin: shaka.extern.SchemePlugin = (uri, request, requestType) => {
	const parsed = parseSegmentUri(uri);
	if (!parsed) {
		return shaka.util.AbortableOperation.failed(
			new shaka.util.Error(
				shaka.util.Error.Severity.CRITICAL,
				shaka.util.Error.Category.NETWORK,
				shaka.util.Error.Code.UNSUPPORTED_SCHEME,
				uri
			)
		);
	}
	const fetch = fetcher;
	if (!fetch) {
		// Shaka outliving the transport is a teardown race, not a stream fault.
		return shaka.util.AbortableOperation.failed(abortedError());
	}
	const controller = new AbortController();
	return new shaka.util.AbortableOperation(
		run(fetch, parsed, uri, request, requestType, controller.signal),
		async () => controller.abort()
	);
};

export function registerSyncStreamScheme(fetch: SegmentFetcher): void {
	fetcher = fetch;
	// progressSupport stays false: segments resolve whole, and with it true a
	// slow one would be aborted at connectionTimeout, which only a progress
	// event clears. The cost is no request timers at all (see SegmentFetcher).
	shaka.net.NetworkingEngine.registerScheme(SCHEME, plugin);
}

export function unregisterSyncStreamScheme(): void {
	fetcher = null;
	shaka.net.NetworkingEngine.unregisterScheme(SCHEME);
}
