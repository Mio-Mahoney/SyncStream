import { expect, test } from '@playwright/test';
import { guestPath, openRoom, snapshot } from './helpers';

/**
 * With no TURN server, a guest behind a NAT that STUN cannot traverse finds the
 * room over the relay and then cannot connect to it. `iceTransportPolicy:
 * 'relay'` reproduces that: signaling works and no candidate pair can form.
 */
test('a guest who finds the room but cannot connect is told that, not that nobody is hosting', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);

	const guest = await context.newPage();
	await guest.addInitScript(() => {
		const Real = window.RTCPeerConnection;
		window.RTCPeerConnection = class extends Real {
			constructor(config?: RTCConfiguration) {
				super({ ...config, iceTransportPolicy: 'relay' });
			}
		};
	});
	await guest.goto(guestPath({ code, secret }));

	const waiting = guest.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'unreachable', { timeout: 60_000 });
	await expect(guest.getByTestId('waiting-title')).toContainText("Couldn't connect");
	await expect(guest.getByTestId('waiting-title')).toContainText(code);

	await expect(guest.getByTestId('retry')).toBeVisible();
	await expect(guest.getByTestId('go-home')).toBeVisible();

	await waiting.getByText('Connection details').click();
	await expect(waiting).toContainText('found the room');

	// With no TURN server a relay-only connection gathers nothing, and Chromium
	// leaves ICE sitting instead of failing it, so this is normally the deadline case.
	const cause = await waiting.locator('[data-cause]').getAttribute('data-cause');
	expect(['ice-failed', 'timeout']).toContain(cause);
	if (cause === 'timeout') await expect(waiting).toContainText('never finished opening');
	else await expect(waiting).toContainText("wouldn't let a direct connection through");

	// Only an observed ICE failure counts as "needed TURN". A deadline that ran out
	// cannot tell a strict NAT from a host who closed the page.
	expect((await snapshot(guest)).iceState).toBe(cause === 'ice-failed' ? 'failed' : 'new');
});
