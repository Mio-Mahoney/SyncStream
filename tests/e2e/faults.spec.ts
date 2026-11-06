import { expect, test } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * Failures the room must report. Each travels as a `Fault` (protocol/control),
 * renders through FaultNotice, and is found by the code it carries, not by
 * matching prose.
 */

const playing = async (p: Parameters<typeof videoTime>[0], what: string) => {
	const was = await videoTime(p);
	await until(
		() => videoTime(p),
		(t) => t > was + 0.5,
		{ what, timeout: 30_000 }
	);
};

/** The new origin is built before anything of the running film is torn down. */
test("a second film that can't be built leaves the first playing, and says so everywhere", async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to play the first film', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await playing(guest, 'the guest to be watching');

	// A fragmented MP4, which the probe rejects.
	await page.getByTestId('change-video').click();
	await page.getByTestId('file-input').setInputFiles(fixture('fragmented.mp4'));

	const hostNotice = page.getByTestId('unplayable');
	await expect(hostNotice).toBeVisible({ timeout: 30_000 });
	await expect(hostNotice).toHaveAttribute('data-fault', 'container');
	await expect(hostNotice).toContainText('fragmented');
	await expect(page.getByTestId('unplayable-remedy')).toContainText('ffmpeg');

	// The guest sees the failed switch beside the film, not as a failure of its own film.
	const guestNote = guest.getByTestId('switch-failed');
	await expect(guestNote).toBeVisible({ timeout: 30_000 });
	await expect(guestNote).toHaveAttribute('data-fault', 'container');
	await expect(guestNote).toContainText('fragmented.mp4');
	await expect(guest.getByTestId('waiting-room')).toHaveCount(0);
	await expect(guest.getByTestId('error')).toHaveCount(0);

	await playing(guest, 'the guest to still be watching the first film');
	await playing(page, 'the host to still be watching the first film');
	// `tier` is the verdict on the last file offered, which was the rejection.
	expect((await snapshot(page)).tier).toBe('reject');
	await expect(page.getByTestId('host-now-playing')).toHaveAttribute('data-title', 'tiny-60s.mp4');
	await expect(guest.getByTestId('guest-now-playing')).toHaveAttribute(
		'data-title',
		'tiny-60s.mp4'
	);

	const { page: late } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(late),
		(s) => s.ttff !== null,
		{ what: 'a late joiner to play the film that stayed on', timeout: 60_000 }
	);
	await expect(late.getByTestId('guest-now-playing')).toHaveAttribute('data-title', 'tiny-60s.mp4');
	await expect(late.getByTestId('switch-failed')).toHaveCount(0);
});

/**
 * A renamed copy of the same file emits an identical manifest. The guest must
 * still take the host's `ready` as a new film.
 */
test('a renamed copy of the same file is a new film to the guest too', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to play the first film', timeout: 60_000 }
	);

	await page.getByTestId('change-video').click();
	await page.getByTestId('file-input').setInputFiles({
		name: 'renamed-copy.mp4',
		mimeType: 'video/mp4',
		buffer: await import('node:fs/promises').then((fs) => fs.readFile(fixture('tiny-60s.mp4')))
	});

	await expect(page.getByTestId('host-now-playing')).toHaveAttribute(
		'data-title',
		'renamed-copy.mp4',
		{
			timeout: 30_000
		}
	);
	await expect(guest.getByTestId('guest-now-playing')).toHaveAttribute(
		'data-title',
		'renamed-copy.mp4',
		{ timeout: 30_000 }
	);
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to reach a first frame of the new film', timeout: 60_000 }
	);
});

/**
 * A guest whose player cannot load the film is named to the host and dropped
 * from the readiness barrier. The guest here has a MediaSource that accepts
 * nothing, which is what a browser with none of the stream's codecs looks like
 * to Shaka.
 */
test("a guest whose browser can't play the film is named to the host, not waited for", async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');

	const cannot = await context.newPage();
	// Shaka prefers `decodingInfo` where it exists and falls back to
	// `isTypeSupported`, so both are shimmed.
	await cannot.addInitScript(() => {
		MediaSource.isTypeSupported = () => false;
		navigator.mediaCapabilities.decodingInfo = async () =>
			({ supported: false, smooth: false, powerEfficient: false }) as MediaCapabilitiesDecodingInfo;
	});
	await openGuest(context, { code, secret }, undefined, cannot);
	const { page: can } = await openGuest(context, { code, secret });

	const notice = page.getByTestId('cannot-play');
	await expect(notice).toBeVisible({ timeout: 60_000 });
	await expect(notice).toHaveAttribute('data-fault', 'unsupported-here');
	await expect(notice).toContainText(/Guest \d+'s browser can't play this video/);
	const host = await until(
		() => snapshot(page),
		(s) => s.peers.length === 2 && s.peers.some((p) => p.cannotPlay),
		{ what: 'the host to mark the guest that cannot play', timeout: 30_000 }
	);
	expect(host.waitingOn, 'the barrier must not hold the room for them').not.toContain(
		host.peers.find((p) => p.cannotPlay)!.name
	);

	await until(
		() => snapshot(can),
		(s) => s.ttff !== null,
		{ what: 'the other guest to reach a first frame', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await playing(can, 'the other guest to be watching');
	expect((await snapshot(page)).waitingOn).toEqual([]);

	await expect(cannot.getByTestId('error')).toContainText(/can't play|unsupported|codec|format/i);
});
