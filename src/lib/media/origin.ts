/**
 * The host origin: a source emits rep 0's CMAF segments, ladder.ts encodes the
 * other rungs from them, and manifest.ts describes the result.
 */

import { buildMpd, frameRateAttr } from './manifest';
import type { Source } from './source';
import { createLadder, type Ladder } from './ladder';
import {
	LADDER,
	NATIVE_REP,
	type ManifestInput,
	type ManifestSoundtrack,
	type Origin,
	type RepresentationInfo
} from './types';
import type { Track } from '$lib/protocol/control';

/**
 * The MPD lists every rung the host can produce, not only the warm ones: a
 * static manifest is fetched once. Warmth is enforced by `availableRungs()`,
 * which travels the control channel and becomes Shaka's ABR restrictions.
 */
export async function createOrigin(source: Source): Promise<Origin> {
	const probe = source.probe;
	if (probe.tier === 'reject') {
		source.close();
		throw new Error(probe.reason);
	}

	// From the grid, not the duration: a stream's pieces are whatever length its publisher cut.
	const lastSegIdx =
		Math.max(
			source.videoIndex?.segments.length ?? 0,
			...source.audioIndexes.map((index) => index.segments.length)
		) - 1;

	let ladder: Ladder;
	try {
		ladder = createLadder(source, probe, lastSegIdx);
		// Fixes the codec strings the manifest needs. No encoding happens here.
		await ladder.ready();
	} catch (err) {
		source.close();
		throw new Error(
			`This file needs transcoding and the encoder could not start: ${(err as Error).message}`
		);
	}

	// When rep 0 has to come from the encoder and the encoder could not configure
	// it, fail here, not with a manifest whose every segment request throws.
	if (probe.videoAction === 'transcode' && !ladder.representation(NATIVE_REP, 'video')) {
		source.close();
		ladder.close();
		throw new Error(
			`The video track is ${probe.video?.codec ?? 'unknown'}, which this browser cannot re-encode for playback.`
		);
	}

	const reps = (track: Track): RepresentationInfo[] =>
		LADDER.map((r) => ladder.representation(r.id, track)).filter(
			(r): r is RepresentationInfo => r !== null
		);

	const videoReps = source.videoIndex ? reps('video') : [];
	// One representation per soundtrack, never per rung: audio is never
	// re-encoded for bitrate. A soundtrack the encoder can't set up is left out.
	const soundtracks: ManifestSoundtrack[] = [];
	for (const [repId, index] of source.audioIndexes.entries()) {
		const rep = ladder.representation(repId, 'audio');
		const s = probe.soundtracks[repId];
		if (rep && s) {
			soundtracks.push({ index, rep, language: s.info.language, label: s.label });
		}
	}
	if (probe.soundtracks.length > 0 && soundtracks.length === 0) {
		source.close();
		ladder.close();
		throw new Error(
			`The audio track is ${probe.soundtracks[0].info.codec}, which this browser cannot re-encode for playback.`
		);
	}

	const input: ManifestInput = {
		durationSec: source.durationSec,
		video:
			source.videoIndex && videoReps.length ? { index: source.videoIndex, reps: videoReps } : null,
		soundtracks
	};

	if (!input.video && input.soundtracks.length === 0) {
		source.close();
		ladder.close();
		throw new Error('No playable track survived probing, so there is nothing to stream.');
	}

	// NTSC content probes as 23.976, which @frameRate cannot hold (see manifest.ts).
	const frameRate = probe.video ? frameRateAttr(probe.video.fps) : null;
	const mpd = buildMpd(input, frameRate ? { frameRate } : {});

	return {
		mpd,
		durationSec: source.durationSec + source.leadInSec,
		leadInSec: source.leadInSec,
		getInit: (repId, track) => ladder.getInit(repId, track),
		getSegment: (repId, track, segIdx) => {
			// The request is the demand signal the ladder prioritises by.
			ladder.note(repId, track, segIdx);
			return ladder.getSegment(repId, track, segIdx);
		},
		release: (repId, track, segIdx) => ladder.release(repId, track, segIdx),
		segments: lastSegIdx + 1,
		segmentCount: (repId, track) => {
			if (track === 'video') {
				return videoReps.some((r) => r.repId === repId)
					? (source.videoIndex?.segments.length ?? 0)
					: 0;
			}
			return soundtracks.some((s) => s.rep.repId === repId)
				? source.audioIndexes[repId].segments.length
				: 0;
		},
		availableRungs: () => ladder.availableRungs(),
		onRungsChanged: (cb) => {
			ladder.onRungsChanged(cb);
		},
		close: () => {
			ladder.close();
			source.close();
		}
	};
}
