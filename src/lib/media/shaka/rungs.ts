/**
 * Which rungs a guest may select, as a height window for Shaka. Kept free of
 * Shaka imports, since Shaka cannot be loaded outside a browser.
 */

import { LADDER, NATIVE_REP } from '$lib/media/types';

export type RungCandidate = {
	repId: number;
	height: number;
	/** Whether this browser can decode it. Shaka's post-load variant list is already filtered. */
	playable: boolean;
};

export type RungWindow = { minHeight: number; maxHeight: number };

/**
 * Shaka restrictions are a height window and cannot express a gap; the ladder
 * warms top-down so the warm set is always contiguous.
 *
 * - `available` empty (warmth unknown): no window.
 * - Some playable rung is warm: span the warm, playable heights.
 * - No playable rung is warm (HEVC source, guest without HEVC): the smallest
 *   playable rung alone, since it is the cheapest for the host to encode.
 * - Nothing playable: null. The load fails on its own.
 */
export function rungWindow(candidates: RungCandidate[], available: number[]): RungWindow | null {
	const playable = candidates.filter((c) => c.playable && c.height > 0);
	if (playable.length === 0 || available.length === 0) return null;
	const warm = playable.filter((c) => available.includes(c.repId));
	if (warm.length === playable.length) return { minHeight: 0, maxHeight: Infinity };
	if (warm.length > 0) {
		return {
			minHeight: Math.min(...warm.map((c) => c.height)),
			maxHeight: Math.max(...warm.map((c) => c.height))
		};
	}
	const smallest = Math.min(...playable.map((c) => c.height));
	return { minHeight: smallest, maxHeight: smallest };
}

/**
 * Reads the video representations out of the MPD manifest.ts writes (a regex
 * is enough for that known shape). `isTypeSupported` is the question Shaka
 * asks when it drops a variant, so this predicts its post-load list.
 */
export function manifestRungs(
	mpd: string,
	isTypeSupported: (type: string) => boolean
): RungCandidate[] {
	const out: RungCandidate[] = [];
	const videoSet = /<AdaptationSet[^>]*contentType="video"[\s\S]*?<\/AdaptationSet>/.exec(mpd);
	if (!videoSet) return out;
	const rep = /<Representation\s([^>]*)\/>/g;
	let m: RegExpExecArray | null;
	while ((m = rep.exec(videoSet[0])) !== null) {
		const attrs = m[1];
		const id = /\bid="(\d+)"/.exec(attrs)?.[1];
		const height = /\bheight="(\d+)"/.exec(attrs)?.[1];
		const codecs = /\bcodecs="([^"]+)"/.exec(attrs)?.[1];
		if (id === undefined || height === undefined || codecs === undefined) continue;
		let playable = false;
		try {
			playable = isTypeSupported(`video/mp4; codecs="${codecs}"`);
		} catch {
			playable = false;
		}
		out.push({ repId: Number(id), height: Number(height), playable });
	}
	return out;
}

/** The ladder's static heights, for a rung whose real height the manifest did not give. */
export function ladderHeight(repId: number): number | null {
	if (repId === NATIVE_REP) return null;
	return LADDER.find((r) => r.id === repId)?.height ?? null;
}
