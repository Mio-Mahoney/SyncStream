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
	await input.fill(`${baseURL}${appPath(`/?room=${room.code}&s=local#k=${room.secret}`)}`);
	await expect(page.getByRole('button', { name: 'Join' })).toBeEnabled();
	await page.getByRole('button', { name: 'Join' }).click();

	// Joined at the address the link itself has (hooks.ts), strategy and key
	// included. This page pins no strategy, so `s` came from the paste.
	await expect(page).toHaveURL(
		new RegExp(`${appPath('/')}[?]room=${room.code}&s=local#k=${room.secret}$`)
	);
	await expect(page.getByTestId('room-code')).toHaveText(room.code);
});

test('the code is read from where the app would read it, not the first thing like it', async ({
	page
}) => {
	const room = freshRoom();
	await page.goto(appPath('/'));
	const input = page.getByLabel('Invite link');
	const join = page.getByRole('button', { name: 'Join' });

	// A `/room/` earlier in the address is not the room; on some deploy it is the base path.
	await input.fill(`https://example.com/room/?room=${room.code}#k=${room.secret}`);
	await expect(join).toBeEnabled();
	await input.fill(
		`https://example.com/room/app/?room=${room.code.toLowerCase()}#k=${room.secret}`
	);
	await expect(join).toBeEnabled();
});

test('a link to the room page itself is read the same way', async ({ page, baseURL }) => {
	const room = freshRoom();
	await page.goto(appPath('/'));
	// The shape every invite had before the code moved into the query.
	await page
		.getByLabel('Invite link')
		.fill(`${baseURL}${appPath(`/room/${room.code}?s=local#k=${room.secret}`)}`);
	await page.getByRole('button', { name: 'Join' }).click();
	await expect(page).toHaveURL(new RegExp(`[?]room=${room.code}&s=local#k=${room.secret}$`));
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
