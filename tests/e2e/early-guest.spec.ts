import { expect, test } from '@playwright/test';
import { freshRoom, guestPath, hostPath, snapshot, until } from './helpers';

/**
 * A room spends its first second and a half checking that its code is free, on
 * the connections it goes on to use. A guest that connects inside that window
 * must still be introduced to the host. Opening the guest first puts it inside
 * the window every time.
 */
test('a guest already waiting when the room opens is met, not missed', async ({
	page,
	context
}) => {
	const room = freshRoom();

	const guest = await context.newPage();
	await guest.goto(guestPath(room));
	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'searching');

	await page.goto(hostPath(room));
	await expect(page.getByTestId('file-input')).toBeAttached({ timeout: 45_000 });

	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'found', {
		timeout: 30_000
	});

	// The host lists a peer under its peer id until it has been introduced, then
	// under the name it gave.
	const met = await until(
		() => snapshot(page),
		(s) => s.peers.some((p) => /^Guest \d+$/.test(p.name)),
		{ what: 'the host to learn its guest by name', timeout: 10_000 }
	);
	expect(met.peers).toHaveLength(1);
	await expect(page.getByTestId('invite-panel')).toContainText(/Guest \d+/);
});
