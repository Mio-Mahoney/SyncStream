import { expect, test } from '@playwright/test';
import { guestPath, nameYourself, openGuest, openHost, openRoom, snapshot, until } from './helpers';

/**
 * Names in the room. The invite link opens the room straight away, so a guest is
 * on the host's presence line under a fallback name before anything can ask who
 * they are. The real name arrives later as a `rename`.
 */

test('a guest says who it is, and the room stops calling it a number', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const [alice, bob] = await Promise.all([
		openGuest(context, { code, secret }),
		openGuest(context, { code, secret })
	]);

	// Wait for both hellos, not just both links: `hello` carries the name and the
	// roster is built from names, so a peer count alone is up to a round trip early.
	await until(
		() => snapshot(page),
		(s) => s.peers.length === 2 && s.peers.every((p) => /^Guest \d+$/.test(p.name)),
		{
			what: 'both guests to reach the host and say who they are',
			timeout: 60_000
		}
	);

	await expect(page.getByTestId('guests')).toHaveText(/Guest \d+ and Guest \d+ are here\./);

	await nameYourself(alice.page, 'guest-name', 'Alice');

	// Either order: the list is in arrival order and the two guests race to connect.
	await expect(page.getByTestId('guests'), 'the host must read the name a guest chose').toHaveText(
		/(Alice and Guest \d+|Guest \d+ and Alice) are here\./,
		{ timeout: 45_000 }
	);

	// The rename must also reach the other guest's roster. The host is still unnamed.
	await expect(bob.page.getByTestId('company'), 'a rename must reach the other guests').toHaveText(
		'Watching with Host and Alice.',
		{ timeout: 45_000 }
	);

	// A guest's own roster leaves the guest out.
	await expect(alice.page.getByTestId('company')).toHaveText(/Watching with Host and Guest \d+\./);

	expect(alice.errors, 'guest page errors').toEqual([]);
});

test('the host says who it is, and guests both here and yet to come hear it', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	// No roster is sent until there is a film, so this guest only has the name from
	// the host's hello.
	const early = await openGuest(context, { code, secret });
	await expect(early.page.getByTestId('waiting-room')).toContainText('Connected to Host.', {
		timeout: 45_000
	});

	await nameYourself(page, 'host-name', 'Mio');

	await expect(
		early.page.getByTestId('waiting-room'),
		'a guest already waiting must learn the host renamed itself'
	).toContainText('Connected to Mio.', { timeout: 45_000 });

	const late = await openGuest(context, { code, secret });
	await expect(late.page.getByTestId('waiting-room')).toContainText('Connected to Mio.', {
		timeout: 45_000
	});

	expect(early.errors, 'guest page errors').toEqual([]);
});

test('a name is said once, not once per room', async ({ page }) => {
	await openRoom(page);
	await nameYourself(page, 'host-name', 'Mio');

	// A new room in the same browser keeps the name.
	await openRoom(page);
	await expect(page.getByTestId('host-name-name'), 'the room must remember who you are').toHaveText(
		'Mio'
	);
});

/**
 * A guest's name is peer input, and the host restates it to the whole room. The
 * oversized name is forged at the data channel because the name tag normalises
 * before it sends.
 */
test('a name off the wire cannot wreck the room it lands in', async ({ page, context }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');

	const guest = await context.newPage();
	await guest.addInitScript(() => {
		const send = RTCDataChannel.prototype.send;
		RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
			if (typeof data === 'string' && data.includes('"t":"rename"')) {
				try {
					const m = JSON.parse(data);
					if (m?.t === 'rename') {
						m.name = 'x'.repeat(100_000);
						data = JSON.stringify(m);
					}
				} catch {
					// Not JSON after all: pass it on untouched.
				}
			}
			return (send as (d: unknown) => void).call(this, data);
		};
	});
	// Not through openGuest: the patched send has to be installed before any page
	// script runs.
	await guest.goto(guestPath({ code, secret }));

	await until(
		() => snapshot(page),
		(s) => s.peers.length === 1 && /^Guest \d+$/.test(s.peers[0].name),
		{ what: 'the guest to reach the host and say who it is', timeout: 60_000 }
	);

	// The tag shows "Alice"; what leaves the tab is 100,000 characters.
	await nameYourself(guest, 'guest-name', 'Alice');

	const named = await until(
		() => snapshot(page),
		(s) => !/^Guest \d+$/.test(s.peers[0]?.name ?? ''),
		{ what: 'the forged name to reach the host', timeout: 45_000 }
	);

	// 24 is NAME_MAX in identity.ts.
	expect(
		named.peers[0].name.length,
		'the host must bound a name before it states it to the room'
	).toBeLessThanOrEqual(24);
	await expect(page.getByTestId('guests')).toHaveText(/^\s*x{1,24} is here\.$/);
});

/**
 * A guest who has never named themselves is asked on the way in. The prompt is
 * not a gate: the room connects behind it under the fallback name, and the
 * answer arrives as a rename (identity.ts).
 *
 * In a context with nothing stored, because playwright.config.ts marks every
 * other test's guests as already asked.
 */
const NEVER_ASKED = { storageState: { cookies: [], origins: [] } };

test('a new guest is asked who they are, and is in the room while they answer', async ({
	page,
	browser
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const fresh = await browser.newContext(NEVER_ASKED);
	const { page: guest } = await openGuest(fresh, { code, secret });

	await expect(guest.getByTestId('name-prompt'), 'a new guest must be asked').toBeVisible();

	// Arrived while the prompt is still open: asking held nobody up.
	await until(
		() => snapshot(page),
		(s) => s.peers.length === 1 && /^Guest \d+$/.test(s.peers[0].name),
		{ what: 'the guest to reach the host with the prompt still open', timeout: 60_000 }
	);
	await expect(guest.getByTestId('name-prompt')).toBeVisible();

	await guest.getByTestId('name-prompt-field').fill('  Alice  ');
	await guest.getByTestId('name-prompt-save').click();

	await expect(guest.getByTestId('name-prompt')).toBeHidden();
	await expect(page.getByTestId('guests'), 'the host must read the name they gave').toHaveText(
		/^\s*Alice is here\.$/
	);
	await expect(guest.getByTestId('guest-name-name')).toHaveText('Alice');

	// Asked once, ever: the name is remembered and the next room opens under it.
	await guest.reload();
	await expect(guest.getByTestId('guest-name-name')).toHaveText('Alice', { timeout: 45_000 });
	await expect(guest.getByTestId('name-prompt')).toHaveCount(0);
	await fresh.close();
});

test('a new guest can skip the name prompt, and is not asked again', async ({ page, browser }) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const fresh = await browser.newContext(NEVER_ASKED);
	const { page: guest } = await openGuest(fresh, { code, secret });

	// Escape is the native dialog's cancel, and counts as a skip.
	await expect(guest.getByTestId('name-prompt')).toBeVisible();
	await guest.keyboard.press('Escape');
	await expect(guest.getByTestId('name-prompt')).toBeHidden();
	await expect(guest.getByTestId('guest-name-name')).toHaveText(/^Guest \d+$/, {
		timeout: 45_000
	});

	await guest.reload();
	await expect(guest.getByTestId('guest-name-name')).toHaveText(/^Guest \d+$/, {
		timeout: 45_000
	});
	await expect(guest.getByTestId('name-prompt')).toHaveCount(0);
	await fresh.close();
});

test('the host is never asked', async ({ browser }) => {
	const fresh = await browser.newContext(NEVER_ASKED);
	const host = await fresh.newPage();
	await openRoom(host);
	await expect(host.getByTestId('host-name-name')).toHaveText('Host');
	await expect(host.getByTestId('name-prompt')).toHaveCount(0);
	await fresh.close();
});
