import { expect, test } from '@playwright/test';
import { appPath } from './base';
import { freshRoom } from './helpers';

/**
 * The landing page takes an invite link, not a code: the link's fragment
 * carries the room's key (codes.ts), and a code alone cannot open a room.
 */

test('pasting the invite link the host copied joins that room, key included', async ({
	page,
	baseURL
}) => {
	const room = freshRoom();
	await page.goto(appPath('/'));
	const input = page.getByLabel('Invite link');

	// The form the room's copy button puts on the clipboard.
	await input.fill(`${baseURL}${appPath(`/room/${room.code}?s=local#k=${room.secret}`)}`);
	await expect(page.getByRole('button', { name: 'Join' })).toBeEnabled();
	await page.getByRole('button', { name: 'Join' }).click();

	// The whole room goes through: code in the path, key in the fragment.
	await expect(page).toHaveURL(new RegExp(`/room/${room.code}(\\?[^#]*)?#k=${room.secret}$`));
});

test('a link with no room in it says so instead of inventing one', async ({ page }) => {
	await page.goto(appPath('/'));
	const input = page.getByLabel('Invite link');

	await input.fill('https://example.com/watch/tonight');

	await expect(page.getByTestId('join-error')).toContainText('not an invite link');
	await expect(page.getByRole('button', { name: 'Join' })).toBeDisabled();
});

test('a link that lost its key is told apart from a link to nowhere', async ({ page }) => {
	// As when a chat client trims the fragment.
	await page.goto(appPath('/'));
	const input = page.getByLabel('Invite link');

	await input.fill('https://example.com/SyncStream/room/K7M4PQ?s=nostr');

	await expect(page.getByTestId('join-error')).toContainText('lost its key');
	await expect(page.getByRole('button', { name: 'Join' })).toBeDisabled();
});

test('a bare code is not enough any more, and the box says so', async ({ page }) => {
	await page.goto(appPath('/'));
	const input = page.getByLabel('Invite link');

	await input.fill('K7M4PQ');
	await expect(page.getByRole('button', { name: 'Join' })).toBeDisabled();
	await input.press('Enter');
	await expect(page.getByTestId('join-error')).toBeVisible();
	await expect(page).toHaveURL(/\/$/);
});
