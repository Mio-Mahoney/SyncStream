/**
 * A film offered to the room, before anyone has judged it.
 *
 * There are two ways the host comes by rep 0. A file (off disk or behind a
 * link) is one run of bytes with an index in it, which the probe reads and
 * source.ts cuts segments from. A stream (hls-source.ts) arrives already cut,
 * and what there is to know about it is spread across a playlist, an init
 * segment and its first piece. The room does the same with either: asks what
 * it is, refuses it by name or accepts it, and builds an origin on its rep 0.
 * This is that much of both, and nothing above here knows which it was given.
 */

import { cacheIndexReads, type ByteSource } from '$lib/media/bytes';
import { probeFile } from '$lib/media/probe';
import { createSource, type Source } from '$lib/media/source';
import type { ProbeResult } from '$lib/media/types';

export type Feed = {
	/** A filename, or the nearest thing there is to one. It becomes the film's title. */
	readonly name: string;
	/**
	 * What the film is and what it would take to play it. A rejection is a
	 * result, as it always was; a throw is the bytes failing to arrive, or a
	 * stream in a shape that leaves nothing to probe, and carries a `Fault`.
	 */
	probe(): Promise<ProbeResult>;
	/** Rep 0, for a film whose probe did not reject it. Called once, after `probe`. */
	open(probe: ProbeResult): Promise<Source>;
};

/**
 * A film that is one file. `overLink` says its bytes are a request away rather
 * than on disk: the probe and the source each read the index, which off a link
 * is the same download twice (see cacheIndexReads), so it is remembered
 * between them and let go the moment the source has what it needs.
 */
export function fileFeed(bytes: ByteSource, overLink: boolean): Feed {
	const index = overLink ? cacheIndexReads(bytes) : null;
	const src = index?.bytes ?? bytes;
	return {
		name: bytes.name,
		probe: () => probeFile(src),
		open: async (probe) => {
			try {
				return await createSource(src, probe);
			} finally {
				index?.drop();
			}
		}
	};
}
