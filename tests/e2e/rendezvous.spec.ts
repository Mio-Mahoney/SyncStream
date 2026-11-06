import { expect, test } from '@playwright/test';
import { openGuest, openRoom, snapshot, until } from './helpers';

/**
 * The only spec that crosses the public relay ladder; every other spec pins its
 * rooms to the localhost relay. Covers rendezvous and the hello in both
 * directions, with no media.
 */

// The rest of the suite runs with retries: 0. This spec depends on public relays,
// which hiccup a few percent of the time, and a real ladder regression fails all
// three attempts. Do not widen the timeouts instead.
test.describe.configure({ retries: 2 });

test('the public relay ladder still carries a room end to end', async ({ page, context }) => {
	// 'nostr' is the ladder's first rung, i.e. the production default. The helpers
	// pin to 'local' unless told otherwise.
	const { code, secret, errors: hostErrors } = await openRoom(page, { strategy: 'nostr' });
	const { page: guest, errors: guestErrors } = await openGuest(
		context,
		{ code, secret },
		{
			strategy: 'nostr'
		}
	);

	// The guest read the host's hello.
	await expect(guest.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'found', {
		timeout: 60_000
	});

	// And the host read the guest's: a peer only gets its role when its hello lands.
	await until(
		() => snapshot(page),
		(s) => s.peers.some((p) => p.role === 'guest'),
		{ what: "the guest's hello to reach the host", timeout: 60_000 }
	);

	const s = await snapshot(guest);
	expect(
		['nostr', 'mqtt'],
		'the room rendezvoused over a public strategy, not the test relay'
	).toContain(s.strategy);

	expect(hostErrors.concat(guestErrors), 'page errors').toEqual([]);
});
