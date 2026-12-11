import { expect, test } from '@playwright/test';
import { appPath } from './base';
import { fixture, freshRoom } from './helpers';

/**
 * A room can start from its film: a video picked on the landing page opens a
 * room as host and goes on as soon as the room is announced, with no separate
 * "Create room" step.
 */

test('a video picked on the landing page opens a room with it on', async ({ page }) => {
	await page.goto(appPath('/?s=local'));
	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));

	await expect(page, 'the pick is the host opening a room').toHaveURL(/[?&]create=1/);
	await expect(page.getByTestId('host-now-playing')).toContainText('tiny-60s.mp4', {
		timeout: 45_000
	});
	await expect(page.getByTestId('copy-link'), 'the invite is next').toBeVisible();
});

test('an invite link pasted where a video link goes joins its room', async ({ page }) => {
	const room = freshRoom();
	const invite = `${new URL(appPath('/'), 'http://localhost:4173').href}?room=${room.code}&s=local#k=${room.secret}`;
	await page.goto(appPath('/?s=local'));
	await page.getByTestId('link-input').fill(invite);
	await page.getByTestId('link-submit').click();
	await expect(page).toHaveURL(new RegExp(`[?]room=${room.code}&s=local#k=${room.secret}$`));
	await expect(page, 'a guest, not a second host').not.toHaveURL(/create=1/);
});

test('a video link pasted where an invite goes is pointed at the right box', async ({ page }) => {
	await page.goto(appPath('/'));
	await page.getByLabel('Invite link').fill('https://example.com/films/night.mp4');
	await expect(page.getByTestId('join-error')).toContainText('link to a video, not an invite');
});
