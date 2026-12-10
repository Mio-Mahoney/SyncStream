import { expect, test } from '@playwright/test';
import { openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * MKV and WebM open as they are, without a remux to MP4 first. The host reads
 * the Cues for the segment grid and repackages each segment as the same CMAF
 * an MP4 becomes, so the claim worth testing is the whole room: host and
 * guest both play, on one clock.
 */
for (const file of ['h264-aac.mkv', 'vp9-opus.webm', 'no-cues.webm']) {
	test(`${file} plays for host and guest without converting`, async ({ page, context }) => {
		const { code, secret, errors } = await openHost(page, file);
		const probed = await until(
			() => snapshot(page),
			(s) => s.tier !== null,
			{ what: 'the probe to classify the file', timeout: 45_000 }
		);
		expect(probed.tier).toBe('direct');

		const { page: guest } = await openGuest(context, { code, secret });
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
		expect(synced.stalls).toBe(0);
		expect(errors, 'host page errors').toEqual([]);
	});
}

/**
 * Vorbis decodes through WebCodecs but MSE will not take it in MP4: tier 2,
 * converted to AAC. Open-source Chromium builds ship no AAC encoder, and there
 * the probe's honest answer is a reject naming that, so the claim is only
 * testable where the encoder exists.
 */
test('h264-vorbis.mkv converts its audio and plays', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'h264-vorbis.mkv');
	const aacEncode = await page.evaluate(
		async () =>
			typeof AudioEncoder !== 'undefined' &&
			(
				await AudioEncoder.isConfigSupported({
					codec: 'mp4a.40.2',
					sampleRate: 48_000,
					numberOfChannels: 1,
					bitrate: 96_000
				})
			).supported === true
	);
	test.skip(!aacEncode, 'this browser has no AAC encoder, so tier 2 audio cannot exist here');
	await until(
		() => snapshot(page),
		(s) => s.tier === 'transcode',
		{ what: 'the probe to pick tier 2 for Vorbis', timeout: 45_000 }
	);
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to render a first frame', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest playhead to advance', timeout: 60_000 }
	);
});
