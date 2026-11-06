import { expect, test } from '@playwright/test';
import { openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * The transcode tier from the host's side. The host's <video> is the room's
 * clock, so the host has to play the converted film too.
 *
 * No committed fixture lands in that tier where hevc.mp4 decodes natively, so
 * the host's MSE is made to refuse HEVC. WebCodecs can still decode the file,
 * which makes the probe pick `transcode`.
 */
test('the host can watch a film it has to convert', async ({ page, context }) => {
	await page.addInitScript(() => {
		const real = MediaSource.isTypeSupported.bind(MediaSource);
		MediaSource.isTypeSupported = (type: string) => !/hvc1|hev1/.test(type) && real(type);
	});

	const { code, secret, errors } = await openHost(page, 'hevc.mp4');
	await until(
		() => snapshot(page),
		(s) => s.tier === 'transcode',
		{ what: 'the probe to pick tier 2', timeout: 45_000 }
	);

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
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest playhead to advance', timeout: 30_000 }
	);
	const synced = await until(
		() => snapshot(guest),
		(s) => s.playing && Math.abs(s.drift) < 0.5,
		{ what: 'the guest to lock onto the host clock', timeout: 30_000 }
	);
	expect(Math.abs(synced.drift)).toBeLessThan(0.5);
	expect(errors, 'host page errors').toEqual([]);
});
