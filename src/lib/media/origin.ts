/**
 * The host origin, assembled (PLAN.md 3).
 *
 * "The host becomes an origin server for its own local file." This is where
 * that becomes one object: a source emits rep 0's CMAF segments (source.ts
 * cuts them from a file, hls-source.ts passes a stream's own along), ladder.ts
 * encodes the other rungs from those segments, manifest.ts describes the
 * result, and everything above here just asks for bytes by (repId, track,
 * segIdx) and neither knows nor cares which of those answered.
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
 * Note the MPD lists every rung the host *can* produce, not only the warm ones.
 * A static VOD manifest is fetched once, so a rung that appears later could
 * never reach a loaded player. Warmth is enforced instead by
 * `availableRungs()` riding the control channel onto Shaka's abr.restrictions
 * (PLAN.md 4.5), which is the same guarantee by the mechanism the plan names.
 */
export async function createOrigin(source: Source): Promise<Origin> {
	const probe = source.probe;
	if (probe.tier === 'reject') {
		source.close();
		throw new Error(probe.reason);
	}

	// The last index either track's grid holds, so pre-generation stops where
	// the film does. Off the grid itself, not off the duration: a stream's
	// pieces are whatever length its publisher cut them.
	const lastSegIdx =
		Math.max(
			source.videoIndex?.segments.length ?? 0,
			...source.audioIndexes.map((index) => index.segments.length)
		) - 1;

	let ladder: Ladder;
	try {
		ladder = createLadder(source, probe, lastSegIdx);
		// Fixes the codec strings the manifest needs. Fast: a few
		// isConfigSupported calls, no encoding.
		await ladder.ready();
	} catch (err) {
		source.close();
		throw new Error(
			`This file needs transcoding and the encoder could not start: ${(err as Error).message}`
		);
	}

	// A tier-2 file whose rep 0 must come from the encoder is unplayable if the
	// encoder could not configure that rep. Fail here, with the reason, rather
	// than serving a manifest whose every segment request will throw.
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
	// One representation per soundtrack, never per rung: PLAN.md 4.4 never
	// re-encodes audio for bitrate. A soundtrack the encoder could not set up
	// for is left out of the manifest, and so cannot be asked for.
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

	// Through frameRateAttr, not String(fps): NTSC content probes as 23.976,
	// which is not a value @frameRate can hold (see manifest.ts).
	const frameRate = probe.video ? frameRateAttr(probe.video.fps) : null;
	const mpd = buildMpd(input, frameRate ? { frameRate } : {});

	return {
		mpd,
		durationSec: source.durationSec + source.leadInSec,
		leadInSec: source.leadInSec,
		getInit: (repId, track) => ladder.getInit(repId, track),
		getSegment: (repId, track, segIdx) => {
			// The request itself is the demand signal the ladder prioritises by,
			// and it is what keeps generation just ahead of the playhead.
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
