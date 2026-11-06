import { expect, test } from '@playwright/test';
import { fixture, openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * A host who reloads comes back as a new page on the same code. Guests who
 * stayed must see the room again and follow the new page's state, whose `seq`
 * starts again at 1. The old host plays for a while first so its last `seq` is
 * well ahead of the new page's.
 */
test('a host who reloads gets their guests back, following the new page at once', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'first frame', timeout: 60_000 }
	);

	await page.getByTestId('play').click();
	await until(
		() => videoTime(page),
		(t) => t > 12,
		{ what: 'the first host to have been playing a while', timeout: 30_000 }
	);

	await page.reload();
	await expect(page.getByTestId('file-input')).toBeAttached({ timeout: 45_000 });
	expect((await page.getByTestId('room-code').textContent())!.trim(), 'the same room').toBe(code);

	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'found', {
		timeout: 30_000
	});

	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));
	await expect(guest.getByTestId('waiting-room')).toHaveCount(0, { timeout: 30_000 });
	await until(
		() => guest.evaluate(() => document.querySelector('video')!.readyState),
		(r) => r >= 2,
		{ what: 'the guest to load the film from the new host', timeout: 30_000 }
	);

	await page.getByTestId('play').click();
	await until(
		() => videoTime(page),
		(t) => t > 0.5,
		{ what: 'the new host to be playing' }
	);

	// 5s is well inside the ~12s for which the old page's seq would outrank the new one's.
	const following = await until(
		() => snapshot(guest),
		(s) => s.playing && s.mediaTime > 0.5,
		{ what: "the guest to follow the new host's play", timeout: 5_000 }
	);
	expect(
		following.mediaTime,
		'the guest must be in the new film, not parked in the old'
	).toBeLessThan(10);
});
