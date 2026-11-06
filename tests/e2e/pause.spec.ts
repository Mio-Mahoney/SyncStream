import { expect, test, type Page } from '@playwright/test';
import { nameYourself, openGuest, openHost, snapshot, until } from './helpers';

/** Anyone in the room can pause the film for everyone, and the room says who did. */

/**
 * Turns the readiness barrier off for the rest of the run. The barrier's notice
 * outranks the paused-by notice on screen, so a barrier that trips on the
 * opening buffer would hide the sentence these tests assert.
 */
async function stopWatchingBuffers(host: Page) {
	await host.getByLabel('Pause when someone falls behind').uncheck();
	await until(
		() => snapshot(host),
		(s) => s.waitingOn.length === 0,
		{
			what: 'the barrier to let go of the room'
		}
	);
}

/** Everyone is named, the film is on, and it is running for the guest. */
async function watchingTogether(page: Page, ctx: Parameters<typeof openGuest>[0]) {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	await nameYourself(page, 'host-name', 'Alice');
	const { page: g } = await openGuest(ctx, { code, secret });
	await expect(g.getByTestId('video')).toBeVisible({ timeout: 45_000 });
	await nameYourself(g, 'guest-name', 'Bob');
	await stopWatchingBuffers(page);

	await page.getByTestId('play').click();
	await until(
		() => snapshot(g),
		(s) => s.playing && s.mediaTime > 0.3,
		{
			what: 'the film to be running for the guest'
		}
	);
	return { code, secret, guest: g };
}

test('a guest who pauses the film is named to everyone but themselves', async ({
	page,
	context
}) => {
	const { guest } = await watchingTogether(page, context);

	await guest.getByTestId('play').click();
	await until(
		() => snapshot(page),
		(s) => !s.playing,
		{ what: 'the host to stop' }
	);

	await expect(page.getByTestId('paused-by'), 'the room must say who stopped the film').toHaveText(
		'Bob paused the film.'
	);

	// Bob is not told about his own pause. `you` comes from the host, not from
	// matching a name another guest could share.
	await expect(guest.getByTestId('paused-by')).toHaveCount(0);
});

test('the host pausing is named to the guests, and clears when the film runs again', async ({
	page,
	context
}) => {
	const { guest } = await watchingTogether(page, context);

	await page.getByTestId('play').click();
	await until(
		() => snapshot(guest),
		(s) => !s.playing,
		{ what: 'the guest to stop' }
	);
	await expect(guest.getByTestId('paused-by')).toHaveText('Alice paused the film.');
	await expect(page.getByTestId('paused-by')).toHaveCount(0);

	// The attribution must not outlive the pause.
	await page.getByTestId('play').click();
	await until(
		() => snapshot(guest),
		(s) => s.playing,
		{ what: 'the guest to run again' }
	);
	await expect(guest.getByTestId('paused-by')).toHaveCount(0);
});

test('a guest arriving at a stopped film is told why it is stopped', async ({ page, context }) => {
	const { code, secret } = await watchingTogether(page, context);

	await page.getByTestId('play').click();
	await until(
		() => snapshot(page),
		(s) => !s.playing,
		{ what: 'the host to stop' }
	);

	const { page: late } = await openGuest(context, { code, secret });
	await expect(late.getByTestId('video')).toBeVisible({ timeout: 45_000 });
	await expect(late.getByTestId('paused-by')).toHaveText('Alice paused the film.');
});
