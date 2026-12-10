import { expect, test } from '@playwright/test';
import {
	freshRoom,
	guestPath,
	nameYourself,
	openGuest,
	openHost,
	openRoom,
	snapshot,
	until,
	videoTime
} from './helpers';
import { appPath, BASE } from './base';

/** The waiting-room screens: what a guest or host sees when there is no video on screen. */

test('a guest whose room has no host is told so, and given a way out', async ({ page }) => {
	// Nobody is hosting this room. Rendezvous exhausts its strategy budget before
	// saying so, hence the long timeout below.
	await page.goto(guestPath(freshRoom()));

	const waiting = page.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'searching');

	await expect(waiting).toHaveAttribute('data-phase', 'failed', { timeout: 60_000 });
	await expect(page.getByTestId('waiting-title')).toContainText('No one is hosting');

	await expect(page.getByTestId('retry')).toBeVisible();
	await page.getByTestId('go-home').click();
	await expect(page).toHaveURL(/\/$/);
});

test('a link with a broken code says so, rather than searching for it', async ({ page }) => {
	await page.goto(appPath('/room/badcode-nonsense'));

	const waiting = page.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'invalid');
	await expect(page.getByTestId('waiting-title')).toHaveText("That link isn't a room");

	await expect(page.getByTestId('room-code')).toHaveCount(0);
	// Nothing was attempted, so there is nothing to retry.
	await expect(page.getByTestId('retry')).toHaveCount(0);

	await page.getByTestId('go-home').click();
	await expect(page).toHaveURL(/\/$/);
});

test('a link that lost its key says so, rather than searching for a room it cannot enter', async ({
	page
}) => {
	// A valid code with the `#k=` fragment missing. No search is attempted.
	await page.goto(appPath('/room/K7M4PQ?s=local'));

	const waiting = page.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'nokey');
	await expect(page.getByTestId('waiting-title')).toHaveText('That link is missing its key');
	await expect(waiting).toContainText('Ask the host to copy the link again');
	await expect(page.getByTestId('room-code')).toHaveCount(0);
	await expect(page.getByTestId('retry')).toHaveCount(0);
	await page.getByTestId('go-home').click();
	await expect(page).toHaveURL(/\/$/);
});

test('a host without a key in their address is given one, and the invite link carries it', async ({
	page
}) => {
	// A host address without a key still opens a room, and the address bar is
	// corrected so a reload keeps the key.
	await page.goto(appPath('/room/K7M4PQ?create=1&s=local'));
	await expect(page.getByTestId('file-input')).toBeAttached({ timeout: 45_000 });
	expect(new URL(page.url()).hash, 'the address bar now carries the key').toMatch(
		/^#k=[A-Z2-9]{16}$/
	);
	await expect(page.getByTestId('invite-link')).toHaveValue(/#k=[A-Z2-9]{16}$/);
});

test('an invite link opens the room at its own address, and survives a reload', async ({
	page
}) => {
	// The address the host sends (src/hooks.ts): the code in the query, on the
	// root. Served in place, since the root is the address a static host answers
	// with a 200, on the first load and every reload.
	const invite = appPath(`/?room=K7M4PQ&s=local#k=ABCDEFGHJKLMNPQR`);
	await page.goto(invite);

	const waiting = page.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'searching');
	await expect(page.getByTestId('room-code')).toHaveText('K7M4PQ');
	const { pathname, search } = new URL(page.url());
	expect(pathname + search, 'the guest stays on the invite address').toBe(invite.split('#')[0]);

	await page.reload();
	await expect(waiting).toHaveAttribute('data-phase', 'searching');
	await expect(page.getByTestId('room-code')).toHaveText('K7M4PQ');
});

test('an invite link with a broken code says so too', async ({ page }) => {
	// Including one that would be extra path segments if it were pasted into the
	// room path unescaped: it must still reach the page that explains itself.
	await page.goto(appPath('/?room=bad/code-nonsense'));

	await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'invalid');
	await expect(page.getByTestId('waiting-title')).toHaveText("That link isn't a room");

	await page.getByTestId('go-home').click();
	await expect(page.getByRole('heading', { name: 'SyncStream' })).toBeVisible();
});

for (const dots of ['.', '..']) {
	test(`an invite whose code is "${dots}" is a broken link, not a different page`, async ({
		page
	}) => {
		// A URL collapses dot segments, so carried into the room path as-is these
		// would climb out of it.
		await page.goto(appPath(`/?room=${dots}`));

		await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'invalid');
		await expect(page.getByTestId('waiting-title')).toHaveText("That link isn't a room");
	});
}

// The root as hosts and messengers rewrite it. Each is the same file to the
// host, so each has to be the same room to the guest.
const ROOT_SPELLINGS = ['/index.html', ...(BASE ? [''] : [])];
for (const root of ROOT_SPELLINGS) {
	test(`an invite on "${BASE}${root}" opens the room like one on the root`, async ({ page }) => {
		await page.goto(appPath(`${root}?room=K7M4PQ&s=local#k=ABCDEFGHJKLMNPQR`));

		await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'searching');
		await expect(page.getByTestId('room-code')).toHaveText('K7M4PQ');
	});
}

test('an invite lowercased in transit opens the room it names', async ({ page }) => {
	// The join box reads `k7m4pq` as K7M4PQ; opening the link must agree.
	for (const query of ['?room=k7m4pq&s=local', '?ROOM=K7M4PQ&s=local']) {
		await page.goto(appPath(`/${query}#k=ABCDEFGHJKLMNPQR`));
		await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'searching');
		await expect(page.getByTestId('room-code')).toHaveText('K7M4PQ');
	}

	// And on the room's own path, the shape older invites had.
	await page.goto(appPath('/room/k7m4pq?s=local#k=ABCDEFGHJKLMNPQR'));
	await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'searching');
	await expect(page.getByTestId('room-code')).toHaveText('K7M4PQ');
});

test('an address that is no page at all gets a way back, not a bare 404', async ({ page }) => {
	// Neither the start page nor a room, so the room's own dead ends never load.
	await page.goto(appPath('/watch/tonight'));

	await expect(page.getByTestId('error-page')).toHaveAttribute('data-status', '404');
	await expect(page.getByTestId('error-title')).toHaveText("There's nothing at this address");
	await expect(page.getByTestId('reload')).toHaveCount(0);

	await page.getByTestId('go-home').click();
	await expect(page.getByRole('heading', { name: 'SyncStream' })).toBeVisible();
});

test('a page that fails to load says so, and offers a reload', async ({ page }) => {
	// The error page's only non-404 cause: the next page's files fail to fetch.
	// Nodes 0 and 1 are the layout and the error page itself.
	await page.goto(appPath('/'));
	await expect(page.getByRole('heading', { name: 'SyncStream' })).toBeVisible();
	await page.route(/\/_app\/immutable\/nodes\/(?![01]\.)/, (route) => route.abort());

	await page.getByText('Create room').click();

	await expect(page.getByTestId('error-page')).toHaveAttribute('data-status', '500');
	await expect(page.getByTestId('error-title')).toHaveText('Something went wrong');
	await expect(page.getByTestId('reload')).toBeVisible();
	await expect(page.getByTestId('error-details')).toBeAttached();
	await expect(page.getByTestId('go-home')).toBeVisible();
});

test('a broken code is a dead end for a would-be host too', async ({ page }) => {
	// `?create=1` is the host's URL. An invalid code must not fall through to the picker.
	await page.goto(appPath('/room/badcode-nonsense?create=1'));

	await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'invalid');
	await expect(page.getByTestId('file-picker')).toHaveCount(0);
	await expect(page.getByTestId('go-home')).toBeVisible();
});

test('the relay diagnostic survives, behind a disclosure', async ({ page }) => {
	await page.goto(guestPath(freshRoom()));
	await expect(page.getByTestId('waiting-room')).toHaveAttribute('data-phase', 'failed', {
		timeout: 60_000
	});

	// It must be the per-strategy detail, not a restatement of the title.
	await expect(page.getByText('Connection details')).toBeVisible();
	await page.getByText('Connection details').click();
	await expect(page.getByTestId('waiting-room')).toContainText(/no host answered within \d+ms/);
});

test('a host whose room will not open is told so, and given a way out', async ({ page }) => {
	// Every relay is dead: all WebSockets are closed on open. Pinned to the
	// localhost relay so the public ones are never dialled.
	await page.routeWebSocket(/.*/, (ws) => ws.close());
	await page.goto(appPath('/?debug=1&s=local'));
	await page.getByText('Create room').click();

	const waiting = page.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'unopened', { timeout: 60_000 });
	await expect(page.getByTestId('waiting-title')).toHaveText("Couldn't open the room");

	await expect(page.getByTestId('error')).toHaveCount(0);
	await expect(page.getByTestId('retry')).toBeVisible();

	// The code was never announced, so it must not be shown as a room to share.
	await expect(page.getByTestId('room-code')).toHaveCount(0);
	await expect(page).toHaveTitle(/Couldn't open the room/);

	await page.getByText('Connection details').click();
	await expect(waiting).toContainText(/did not connect within \d+ms/);

	await page.getByTestId('go-home').click();
	await expect(page).toHaveURL(/\/$/);
});

test('a host waiting for their room to open is told so, and shown no code yet', async ({
	page
}) => {
	// No code may be on screen until the announce lands. Polled in the page from
	// before its own scripts run, so the whole wait is covered, not just the
	// moments a check from the test would sample.
	await page.addInitScript(() => {
		const w = window as unknown as { __codeBeforeRoom: string[]; __opening: string[] };
		w.__codeBeforeRoom = [];
		w.__opening = [];
		setInterval(() => {
			const code = document.querySelector('[data-testid=room-code]')?.textContent?.trim();
			const open = document.querySelector('[data-testid=file-input]');
			if (code && !open) w.__codeBeforeRoom.push(code);
			// The opening screen ends when the relay answers, so a check from the
			// test side would race it. Record what it showed while it was up.
			const waiting = document.querySelector('[data-testid=waiting-room]');
			if (waiting?.getAttribute('data-phase') !== 'opening') return;
			w.__opening.push(
				JSON.stringify({ spinner: !!waiting.querySelector('[role=status]'), title: document.title })
			);
		}, 20);
	});
	await page.goto(appPath('/?s=local'));
	await page.getByText('Create room').click();

	await expect(page.getByTestId('file-input')).toBeAttached({ timeout: 45_000 });
	await expect(page.getByTestId('room-code')).toBeVisible();
	await expect(page.getByTestId('waiting-room')).toHaveCount(0);

	// Opening takes a relay round trip plus the occupancy probe, so the screen
	// is up for seconds and must show a spinner throughout.
	const opening = (
		await page.evaluate(() => (window as unknown as { __opening: string[] }).__opening)
	).map((f) => JSON.parse(f) as { spinner: boolean; title: string });
	expect(opening.length, 'the room must have been caught opening at all').toBeGreaterThan(0);
	expect(
		opening.filter((f) => !f.spinner),
		'the wait says it is working, every frame it is up'
	).toEqual([]);
	expect(
		[...new Set(opening.map((f) => f.title))].every((t) => /Opening your room/.test(t)),
		'and the tab says so too'
	).toBe(true);

	// The host draws its own code and only learns whether it is free by announcing
	// it and seeing whether another host answers. Until then the code may belong
	// to someone else's live room and can still be swapped.
	expect(
		await page.evaluate(() => (window as { __codeBeforeRoom?: string[] }).__codeBeforeRoom)
	).toEqual([]);
});

test('a guest who arrives before the host picks a file knows it is connected', async ({
	page,
	context
}) => {
	// openRoom stops at the picker: the room is announced and the host is
	// reachable, but there is no video yet.
	const { code, secret } = await openRoom(page);
	const { page: guest } = await openGuest(context, { code, secret });

	const waiting = guest.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'found', { timeout: 45_000 });
	await expect(waiting).toContainText('Connected to Host');
	await expect(guest.getByTestId('waiting-title')).toHaveText("You're in");
});

test('a guest whose host leaves has the film stopped, not just hidden', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });

	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{
			what: 'the guest to render a first frame',
			timeout: 60_000
		}
	);
	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest to advance' }
	);

	// The host leaves mid-film, with the guest's ~12s lookahead buffer full.
	await page.close();

	const waiting = guest.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'ended', { timeout: 30_000 });
	await expect(guest.getByTestId('waiting-title')).toHaveText('The watch party is over');

	// Hiding the player is not enough: display:none does not stop a <video>.
	const stopped = await guest.evaluate(() => {
		const v = document.querySelector('video') as HTMLVideoElement;
		return { paused: v.paused, at: v.currentTime };
	});
	expect(stopped.paused, 'the film stops when the room does').toBe(true);

	// Deliberate wait: GuestSync re-asserts the host's last state every tick, so a
	// single check would pass against a film that restarts a tick later.
	await new Promise((r) => setTimeout(r, 3000));
	const later = await guest.evaluate(() => {
		const v = document.querySelector('video') as HTMLVideoElement;
		return { paused: v.paused, at: v.currentTime };
	});
	expect(later.paused, 'and stays stopped -- nothing restarts it').toBe(true);
	expect(later.at, 'and does not advance').toBeCloseTo(stopped.at, 2);
});

test('a guest watching fullscreen is let out of it when the room ends', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });

	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'the guest to render a first frame', timeout: 60_000 }
	);
	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest to advance' }
	);

	await guest.getByTestId('fullscreen').click();
	await expect
		.poll(() => guest.evaluate(() => !!document.fullscreenElement), {
			message: 'the guest to be watching fullscreen'
		})
		.toBe(true);

	await page.close();

	const waiting = guest.getByTestId('waiting-room');
	await expect(waiting).toHaveAttribute('data-phase', 'ended', { timeout: 60_000 });

	// Hiding the player is not enough: display:none does not exit fullscreen, and
	// the browser would stay there with the fullscreen element rendering nothing.
	await expect
		.poll(() => guest.evaluate(() => document.fullscreenElement?.tagName ?? null), {
			message: 'the room ending to let the guest out of fullscreen'
		})
		.toBe(null);

	// The way out must be visible, not just in the DOM.
	await expect(guest.getByTestId('waiting-title')).toBeVisible();
	await expect(guest.getByRole('link', { name: 'Back to start' })).toBeVisible();
});

test('a guest waiting for the host is told who else is waiting', async ({ page, context }) => {
	const { code, secret } = await openRoom(page);

	// Named, because two fallback names differing only in their digits would
	// make it hard to tell which guest a screen is naming.
	const alice = await openGuest(context, { code, secret });
	await nameYourself(alice.page, 'guest-name', 'Alice');

	// Alone with the host so far: the line is absent, not "no one else is here".
	await expect(
		alice.page.getByTestId('waiting-others'),
		'a guest waiting alone is not told the room is empty'
	).toHaveCount(0);

	const bob = await openGuest(context, { code, secret });
	await nameYourself(bob.page, 'guest-name', 'Bob');

	// Asserted against the whole card so a failure prints everything the guest read.
	const waitingRoom = (p: typeof alice.page) => p.getByTestId('waiting-room');
	await expect(
		waitingRoom(alice.page),
		'a guest must be told who else is waiting with them'
	).toContainText('Bob is waiting too.', { timeout: 45_000 });
	await expect(waitingRoom(bob.page)).toContainText('Alice is waiting too.', { timeout: 45_000 });

	// The line must not include the guest's own name, or the host, who is named
	// on the line above.
	await expect(alice.page.getByTestId('waiting-others')).not.toContainText('Alice');
	await expect(bob.page.getByTestId('waiting-others')).not.toContainText('Bob');
	for (const g of [alice, bob]) {
		await expect(g.page.getByTestId('waiting-others')).not.toContainText('Host');
		await expect(g.page.getByTestId('waiting-room')).toContainText('Connected to Host.');
	}

	expect(alice.errors.concat(bob.errors), 'guest page errors').toEqual([]);
});
