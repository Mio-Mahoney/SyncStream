import { expect, test } from '@playwright/test';
import { heardHz, openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * AC-3 and E-AC-3 (Dolby Digital and Dolby Digital Plus). No browser's
 * WebCodecs decodes them, so the host decodes them in WebAssembly
 * (@mediabunny/ac3) and converts them to AAC while the film streams. Where the
 * browser has no AAC encoder either, as in the Chromium these tests run in, a
 * WebAssembly one (@mediabunny/aac-encoder) does that half too.
 *
 * The oracle is what the guest's <video> actually plays: the fixture's tone,
 * not silence and not the host's idea of what it sent.
 */
const FILMS = [
	{ file: 'ac3-audio.mp4', codec: 'AC-3', hz: [440] },
	{ file: 'eac3-audio.mp4', codec: 'E-AC-3', hz: [440] },
	// 5.1 folds to stereo, where L (440 Hz) and R (660 Hz) are the loudest.
	{ file: 'eac3-5.1.mkv', codec: 'E-AC-3', hz: [440, 660] }
];

for (const { file, codec, hz } of FILMS) {
	test(`${file}: ${codec} audio is converted and heard by host and guest, in sync`, async ({
		page,
		context
	}) => {
		const { code, secret, errors } = await openHost(page, file);
		const probed = await until(
			() => snapshot(page),
			(s) => s.tier !== null,
			{ what: 'the probe to classify the file', timeout: 45_000 }
		);
		expect(probed.tier, `${codec} must be converted, not refused`).toBe('transcode');

		const { page: guest, errors: guestErrors } = await openGuest(context, { code, secret });
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null,
			{ what: 'the guest to render a first frame', timeout: 60_000 }
		);

		await page.getByTestId('play').click();
		await until(
			() => videoTime(page),
			(t) => t > 1,
			{ what: 'the host playhead to advance', timeout: 60_000 }
		);
		const synced = await until(
			() => snapshot(guest),
			(s) => s.playing && Math.abs(s.drift) < 0.5,
			{ what: 'the guest to lock onto the host clock', timeout: 30_000 }
		);
		expect(Math.abs(synced.drift)).toBeLessThan(0.5);

		const heard = (h: number) => hz.some((want) => Math.abs(h - want) < 20);
		await until(() => heardHz(page), heard, {
			what: `the host to hear the converted ${codec} soundtrack`,
			timeout: 30_000
		});
		await until(() => heardHz(guest), heard, {
			what: `the guest to hear the converted ${codec} soundtrack`,
			timeout: 30_000
		});

		// Past a segment boundary or two (4s each), where the converted audio is
		// stitched from separately encoded pieces.
		await until(
			() => videoTime(guest),
			(t) => t > 9,
			{ what: 'the guest to play past two segment boundaries', timeout: 30_000 }
		);
		expect((await snapshot(guest)).stalls, 'stalls since the film started').toBe(0);
		expect(errors.concat(guestErrors), 'page errors').toEqual([]);
	});
}
