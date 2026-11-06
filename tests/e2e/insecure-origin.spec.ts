import { expect, test } from '@playwright/test';
import { appPath } from './base';

/**
 * A page served over plain http from a non-localhost address is not a secure
 * context, so the browser withholds `crypto.subtle` and signaling cannot work.
 * The room must say so. The resolver rule gives the loopback server a second
 * name, which makes the origin plain http on a host that is not localhost.
 */
test.use({
	launchOptions: { args: ['--host-resolver-rules=MAP insecure.test localhost'] }
});

for (const role of ['guest', 'host'] as const) {
	test(`a ${role} on a plain-http address is told why nothing will connect`, async ({ page }) => {
		const query = role === 'host' ? '?create=1&s=local' : '?s=local';
		await page.goto(`http://insecure.test:4173${appPath(`/room/K7M4PQ${query}`)}`);
		expect(await page.evaluate(() => window.isSecureContext), 'the premise').toBe(false);

		const waiting = page.getByTestId('waiting-room');
		// Shown at once, not after the rendezvous budget runs out.
		await expect(waiting).toHaveAttribute('data-phase', 'insecure', { timeout: 5_000 });
		await expect(page.getByTestId('waiting-title')).toHaveText("This address can't connect");
		await expect(waiting).toContainText('insecure.test:4173');
		await expect(waiting).toContainText('https');

		await expect(page.getByTestId('room-code')).toHaveCount(0);
		await expect(page.getByTestId('file-picker')).toHaveCount(0);
	});
}
