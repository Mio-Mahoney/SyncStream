import { expect, test } from '@playwright/test';
import {
	fixture,
	openGuest,
	openHost,
	openRoom,
	snapshot,
	throttle,
	until,
	videoTime
} from './helpers';

/**
 * Probe tiering against real-world file shapes. A rejection must name the actual
 * cause.
 */
test('moov-at-end plays, which is the most common real-world shape', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'moov-at-end.mp4');
	const { page: guest } = await openGuest(context, { code, secret });

	const s = await until(
		() => snapshot(guest),
		(x) => x.ttff !== null,
		{
			what: 'the guest to play a file whose moov is after its mdat',
			timeout: 60_000
		}
	);
	expect(s.ttff).toBeLessThan(5000);
	expect((await snapshot(page)).tier).toBe('direct');
});

test('a file with no audio track plays', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'no-audio.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(x) => x.ttff !== null,
		{
			what: 'video-only playback',
			timeout: 60_000
		}
	);
});

/**
 * Chromium reports AudioDecoder.isConfigSupported({codec:'ac-3'}) === false, so
 * it cannot decode AC-3 and therefore cannot convert it to AAC either. The file
 * is rejected.
 */
test('AC-3 audio is rejected with the real reason, not silently muted', async ({ page }) => {
	await openHost(page, 'ac3-audio.mp4');

	const probed = await until(
		() => snapshot(page),
		(s) => s.tier !== null,
		{
			what: 'the probe to classify the file',
			timeout: 60_000
		}
	);
	expect(probed.tier).toBe('reject');

	await expect(page.getByTestId('unplayable')).toBeVisible();
	const shown = (await page.getByTestId('unplayable').textContent())!.toLowerCase();
	expect(shown, 'the message must name AC-3 rather than say "unsupported"').toContain('ac-3');
});

/**
 * Segments are cut only at sync samples and every representation shares rep 0's
 * segment grid, so a single-GOP file can only become a few enormous segments.
 * Transcoding inherits the same grid and cannot fix it.
 */
test('a sparse-keyframe file is rejected naming the cause, not streamed as one giant segment', async ({
	page
}) => {
	await openHost(page, 'sparse-keyframe.mp4');

	const probed = await until(
		() => snapshot(page),
		(s) => s.tier !== null,
		{
			what: 'the probe to classify the file',
			timeout: 60_000
		}
	);
	expect(probed.tier).toBe('reject');

	await expect(page.getByTestId('unplayable')).toBeVisible();
	const shown = (await page.getByTestId('unplayable').textContent())!.toLowerCase();
	expect(shown, 'the message must name the keyframe gap, not say "unsupported"').toContain(
		'keyframe'
	);
	expect(shown, 'the message must say what to do about it').toContain('re-encoding');
});

/** The picker stays mounted after a rejection; reloading instead would end the room. */
test('a host can pick another file after one is rejected', async ({ page }) => {
	const { errors } = await openHost(page, 'ac3-audio.mp4');

	await expect(page.getByTestId('unplayable')).toBeVisible();
	await expect(page.getByTestId('file-picker')).toBeVisible();

	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));

	await until(
		() => snapshot(page),
		(s) => s.tier === 'direct',
		{ what: 'the second file to probe as directly playable', timeout: 60_000 }
	);
	await expect(page.getByTestId('video')).toBeVisible();
	await expect(page.getByTestId('unplayable')).toBeHidden();
	expect(errors, 'host page errors').toEqual([]);
});

/**
 * The guest's side of the same rejection: shown in the waiting room as the
 * host's problem, not in the banner meant for whoever holds the file.
 */
test("a guest is told the host's file will not play, and not blamed for it", async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	const { page: guest, errors } = await openGuest(context, { code, secret });
	// The rejection is broadcast when it happens, so the guest has to be in the
	// room first.
	await until(
		() => snapshot(guest),
		(s) => s.peers.some((p) => p.role === 'host'),
		{ what: 'the guest to reach the host', timeout: 60_000 }
	);

	await page.getByTestId('file-input').setInputFiles(fixture('ac3-audio.mp4'));

	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'rejected', {
		timeout: 30_000
	});
	await expect(guest.getByTestId('unplayable')).toBeHidden();
	await expect(guest.getByTestId('waiting-title')).toHaveText("That video won't play");

	// The host's reason is kept behind a disclosure.
	await expect(guest.getByTestId('reject-reason')).toBeHidden();
	await guest.getByText("Why it won't play").click();
	expect((await guest.getByTestId('reject-reason').textContent())!.toLowerCase()).toContain('ac-3');

	expect(errors, 'guest page errors').toEqual([]);
});

test('a host picking a playable file clears the rejection from the guest', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	const { page: guest, errors } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.peers.some((p) => p.role === 'host'),
		{ what: 'the guest to reach the host', timeout: 60_000 }
	);

	await page.getByTestId('file-input').setInputFiles(fixture('ac3-audio.mp4'));
	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'rejected', {
		timeout: 30_000
	});

	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to play the second file', timeout: 60_000 }
	);

	await expect(guest.getByTestId('video')).toBeVisible();
	await expect(guest.getByTestId('waiting-room')).toBeHidden();
	await expect(guest.getByTestId('unplayable')).toBeHidden();
	expect(errors, 'guest page errors').toEqual([]);
});

/**
 * A guest throttled to 1.5 Mbps keeps playing on a lower rung with zero stalls.
 * The throttle is on the app's own send path because CDP cannot shape WebRTC.
 *
 * Recovery after the throttle lifts is in abr-recovery.spec.ts: against a 60s
 * fixture Shaka buffers the whole remaining file in seconds and then never
 * fetches again, so the estimator has nothing to re-evaluate.
 */
test('a throttled guest drops down the ladder and keeps playing', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{
			what: 'first frame',
			timeout: 60_000
		}
	);

	// Warming a rung is encode work, so it may not be done by the guest's first frame.
	await until(
		() => snapshot(page),
		(s) => s.availableRungs.length > 1,
		{ what: 'the ladder to offer more than one rung' }
	);

	// The barrier would pause the room the moment the guest is starved, which
	// would mask whether ABR reacted.
	await page.getByLabel('Pause when someone falls behind').uncheck();

	await throttle(page, 1_500_000);
	await page.getByTestId('play').click();

	const downshifted = await until(
		() => snapshot(guest),
		(s) => s.rung !== null && s.rung > 0,
		{
			what: 'ABR to downshift under a 1.5 Mbps cap',
			timeout: 90_000
		}
	);
	expect(downshifted.rung, 'a throttled guest must leave the native rung').toBeGreaterThan(0);
	expect(downshifted.availableRungs).toContain(downshifted.rung);
	// Shaka's restrictions are a numeric window that cannot express a hole: a set
	// like [0, 2, 3] would leave a cold 720p selectable. The ladder warms top-down
	// to keep the advertised set a contiguous prefix.
	expect(
		downshifted.availableRungs,
		'advertised rungs must be a contiguous prefix -- a hole is unstatable to Shaka'
	).toEqual(downshifted.availableRungs.map((_, i) => i));

	const was = await videoTime(guest);
	await until(
		() => videoTime(guest),
		(t) => t > was + 1.5,
		{
			what: 'a throttled guest to keep playing rather than stall',
			timeout: 30_000
		}
	);
	expect((await snapshot(guest)).bufferedAhead).toBeGreaterThan(0);
	// Stalls are counted, not inferred from the playhead moving: a one-second
	// rebuffer passes the assertion above.
	expect((await snapshot(guest)).stalls, 'stalls since the film started').toBe(0);
});

/**
 * Variable frame rate is what phone recordings and screen captures are; 5.1
 * audio is what a remuxed disc has.
 */
for (const file of ['vfr.mp4', 'surround-5.1.mp4']) {
	test(`${file} plays to a first frame and keeps going`, async ({ page, context }) => {
		const { code, secret, errors } = await openHost(page, file);
		const { page: guest, errors: guestErrors } = await openGuest(context, { code, secret });
		await until(
			() => snapshot(guest),
			(s) => s.ttff !== null,
			{ what: `the guest to play ${file}`, timeout: 60_000 }
		);
		await page.getByTestId('play').click();
		await until(
			() => videoTime(guest),
			(t) => t > 3,
			{ what: 'the guest to advance', timeout: 30_000 }
		);
		expect((await snapshot(guest)).stalls).toBe(0);
		expect(errors.concat(guestErrors), 'page errors').toEqual([]);
	});
}

test('the host can change the video without ending the room', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });

	await until(
		() => snapshot(guest),
		(x) => x.ttff !== null,
		{
			what: 'the guest to play the first film',
			timeout: 60_000
		}
	);
	const duration = (p: typeof page) =>
		p.evaluate(() => document.querySelector('video')?.duration ?? 0);
	expect(await duration(guest)).toBeGreaterThan(50);

	await page.getByTestId('change-video').click();
	await page.getByTestId('file-input').setInputFiles(fixture('no-audio.mp4'));

	// Duration tells the films apart: the two fixtures are 60s and 30s.
	await until(
		() => duration(guest),
		(d) => d > 25 && d < 35,
		{
			what: 'the guest to follow the host onto the second film',
			timeout: 60_000
		}
	);
	await until(
		() => duration(page),
		(d) => d > 25 && d < 35,
		{
			what: 'the host itself to be playing the second film',
			timeout: 30_000
		}
	);

	// A new film starts at the top, paused.
	await page.getByTestId('play').click();

	await until(
		() => videoTime(guest),
		(t) => t > 0.5,
		{
			what: 'the second film to actually play for the guest',
			timeout: 60_000
		}
	);
});
