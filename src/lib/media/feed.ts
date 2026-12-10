/**
 * A film as offered, before it is judged: `probe()` then `open()` to rep 0's
 * `Source`, the same for a file (source.ts, matroska/) and a stream (hls-source.ts).
 */

import { cacheIndexReads, type ByteSource } from '$lib/media/bytes';
import { probeFile } from '$lib/media/probe';
import { createSource, type Source } from '$lib/media/source';
import { createMatroskaSource } from '$lib/media/matroska/source';
import type { ProbeResult } from '$lib/media/types';

export type Feed = {
	/** A filename, or the nearest thing to one. It becomes the film's title. */
	readonly name: string;
	/**
	 * A rejection is a result. A throw means the bytes failed to arrive, or the
	 * stream's shape leaves nothing to probe, and carries a `Fault`.
	 */
	probe(): Promise<ProbeResult>;
	/** Rep 0, for a film whose probe did not reject it. Called once, after `probe`. */
	open(probe: ProbeResult): Promise<Source>;
};

/**
 * A film that is one file. With `overLink`, index reads are cached between the
 * probe and the source (see cacheIndexReads) and dropped once the source is open.
 */
export function fileFeed(bytes: ByteSource, overLink: boolean): Feed {
	const index = overLink ? cacheIndexReads(bytes) : null;
	const src = index?.bytes ?? bytes;
	return {
		name: bytes.name,
		probe: () => probeFile(src),
		open: async (probe) => {
			try {
				return probe.container === 'matroska'
					? await createMatroskaSource(src, probe)
					: await createSource(src, probe);
			} finally {
				index?.drop();
			}
		}
	};
}
