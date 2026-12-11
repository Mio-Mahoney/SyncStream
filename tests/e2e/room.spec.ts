import { expect, test, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
	fixture,
	inviteLink,
	landedSeek,
	openGuest,
	openHost,
	openRoom,
	snapshot,
	throttle,
	until,
	videoTime
} from './helpers';
import { BASE, BUILD } from './base';

/**
 * The streaming bars (first frame under 5s, seek under 2s) against the committed
 * 60s fixture. scale.spec.ts runs them against a multi-GB file.
 */
test('a guest joins and plays the host local file, in sync', async ({ page, context }) => {
	const { code, secret, errors: hostErrors } = await openHost(page, 'tiny-60s.mp4');

	const { page: guest, errors: guestErrors } = await openGuest(context, { code, secret });

	const ready = await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{
			what: 'the guest to render a first frame',
			timeout: 60_000
		}
	);
	expect(ready.ttff, 'time to first frame').toBeLessThan(5000);
	expect(ready.role).toBe('guest');

	const link = await until(
		() => snapshot(guest),
		(s) => s.iceState === 'connected' || s.iceState === 'completed',
		{
			what: 'ICE to connect'
		}
	);
	// The candidate type is the measurement of whether a TURN server is needed.
	expect(['host', 'srflx', 'prflx', 'relay']).toContain(link.candidateType);

	await page.getByTestId('play').click();

	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest playhead to advance' }
	);
	await until(
		() => videoTime(page),
		(t) => t > 1,
		{ what: 'the host playhead to advance' }
	);

	const synced = await until(
		() => snapshot(guest),
		(s) => s.playing && Math.abs(s.drift) < 0.5,
		{ what: 'the guest to lock onto the host clock' }
	);
	expect(Math.abs(synced.drift), 'drift once locked').toBeLessThan(0.5);
	expect(synced.rtt).toBeGreaterThan(0);

	expect(hostErrors, 'host page errors').toEqual([]);
	expect(guestErrors, 'guest page errors').toEqual([]);
});

/**
 * Every other test builds the guest URL itself; this one follows the link the
 * host copies. The deployed site lives under a path prefix (`paths.base`), so a
 * link assembled without it works on localhost and breaks in production.
 */
test('the link the host copies is the link a guest can actually open', async ({
	page,
	context
}) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');

	const link = await inviteLink(page);
	const url = new URL(link);

	// The app's root, not the room's path: the only address a rewrite-less static
	// host answers with a 200, which a preview crawler needs (src/hooks.ts).
	expect(url.pathname, 'the invite link must carry the app base path').toBe(`${BASE}/`);
	expect(url.searchParams.get('room'), 'the invite link names the room').toBe(code);
	// The key goes in the fragment, the one part of a URL a browser never sends
	// to the server hosting the page.
	expect(url.hash, 'the invite link carries the room key in its fragment').toBe(`#k=${secret}`);
	// Against the build tree: vite preview answers every path with a 200.
	expect(
		existsSync(join(BUILD, url.pathname.slice(BASE.length), 'index.html')),
		'the invite link must be a file a rewrite-less host serves with a 200'
	).toBe(true);
	// The link names the strategy that carried the room, so the guest tries that
	// one first instead of walking the ladder.
	expect(url.searchParams.get('s'), 'the link names the rendezvous strategy').toBeTruthy();
	// A guest opening the link must not be mistaken for a second host.
	expect(url.searchParams.get('create'), 'the invite link must not carry create=1').toBeNull();

	const guest = await context.newPage();
	await guest.goto(link);
	const ready = await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{ what: 'a guest opening the copied invite link to reach a first frame', timeout: 60_000 }
	);
	expect(ready.role).toBe('guest');
});

test('a host seek resolves quickly on the guest and both sides land together', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{
			what: 'first frame',
			timeout: 60_000
		}
	);

	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'playback to start' }
	);

	// Only the host scrubs; the host decides and broadcasts. The seek is timed to
	// a landed frame on the guest's screen, not to the playhead being assigned.
	const seekMs = await landedSeek(page, 40, { on: guest });
	expect(seekMs, 'a landed seek, under 2s').toBeLessThan(2000);

	await until(
		() => videoTime(page),
		(t) => t > 38 && t < 50,
		{
			what: 'the host to be where it sent the room'
		}
	);
});

/**
 * A starved guest trips the readiness barrier and the room recovers when the
 * throttle lifts. CDP's Network.emulateNetworkConditions does not shape WebRTC,
 * so the throttle is on the host's own send path.
 */
test('a throttled guest trips the readiness barrier, and lifting it recovers', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(guest),
		(s) => s.ttff !== null,
		{
			what: 'first frame',
			timeout: 60_000
		}
	);
	const guestName = (await snapshot(page)).peers[0]?.name;
	expect(guestName, 'the host knows the guest by name before the barrier trips').toMatch(
		/^Guest \d+$/
	);

	// 300 kbps starves every rung of this fixture (the lowest is ~500 kbps), so the
	// trip does not depend on which rung ABR picked, while the smallest segments
	// still finish inside the 15s host-fetch deadline. At 100 kbps none do, and
	// recovery wedges. Seeking past everything the guest pre-buffered lands it on
	// an empty buffer, so the barrier trips without waiting for a drain.
	await throttle(page, 300_000);
	await page.getByTestId('play').click();
	await page.getByTestId('seek').fill('45');
	await page.getByTestId('seek').dispatchEvent('change');

	const tripped = await until(
		() => snapshot(page),
		(s) => s.waitingOn.length > 0,
		{
			what: 'the barrier to trip on the throttled guest',
			timeout: 60_000
		}
	);
	// The name, not just a non-empty list: the banner has to say who it waits for.
	expect(tripped.waitingOn, 'the host names who it waits for').toContain(guestName);
	await expect(page.getByTestId('waiting')).toHaveText(
		new RegExp(`Waiting for ${guestName} to catch up`)
	);
	// Recovery below is measured as movement past where the guest was held.
	const stoodAt = await videoTime(guest);

	// The guest is addressed as "you", not by a fallback name it was never told.
	const guestNotice = guest.getByTestId('waiting');
	await expect(guestNotice).toHaveAttribute('data-you', 'true');
	await expect(guestNotice).toContainText('Waiting for you to catch up');
	await expect(guestNotice).not.toContainText(guestName!);
	await expect(guest.getByTestId('waiting-you')).toBeVisible();
	// The host is never one of the guests the barrier waits on.
	await expect(page.getByTestId('waiting')).toHaveAttribute('data-you', 'false');

	// The room must resume on its own once the guest catches up.
	await throttle(page, null);
	await until(
		() => snapshot(page),
		(s) => s.waitingOn.length === 0,
		{
			what: 'the room to recover once the throttle lifts',
			timeout: 60_000
		}
	);
	await until(
		() => videoTime(guest),
		(t) => t > stoodAt + 1,
		{ what: 'the guest to resume and advance past where it was held', timeout: 30_000 }
	);
	await until(
		() => snapshot(guest),
		(s) => s.playing && Math.abs(s.drift) < 0.5,
		{ what: 'the resumed guest to be back in sync', timeout: 30_000 }
	);
	await expect(guestNotice).toBeHidden();
	await expect(page.getByTestId('waiting')).toBeHidden();
});

/**
 * The barrier also holds the room before anything has played, while a new
 * guest's buffer fills. That wait has its own wording, distinct from a mid-film
 * stall.
 *
 * The throttle goes on before the file so that it shapes the opening buffer and
 * the wait lasts long enough to assert against.
 */
test('a guest loading the opening is not told their connection fell behind', async ({
	page,
	context
}) => {
	const { code, secret } = await openRoom(page);
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(page),
		(s) => s.peers.length === 1,
		{
			what: 'the guest to reach the host',
			timeout: 60_000
		}
	);
	const guestName = (await snapshot(page)).peers[0].name;

	await throttle(page, 400_000);
	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));

	// None of the mid-film stall wording may appear during the opening buffer.
	const guestNotice = guest.getByTestId('waiting');
	await expect(guestNotice).toBeVisible({ timeout: 60_000 });
	await expect(guestNotice).not.toContainText('fell behind');
	await expect(guestNotice).not.toContainText('catch up');
	await expect(guestNotice).not.toContainText('starts again');
	await expect(guestNotice).toContainText('Still loading the film for you');
	await expect(guestNotice).toHaveAttribute('data-started', 'false');
	await expect(guestNotice).toHaveAttribute('data-you', 'true');
	// The notice must still be addressed to the guest, not just withheld.
	await expect(guest.getByTestId('waiting-you')).toBeVisible();
	await expect(guestNotice).not.toContainText(guestName);

	const hostNotice = page.getByTestId('waiting');
	await expect(hostNotice).not.toContainText('catch up');
	await expect(hostNotice).toHaveText(new RegExp(`Still loading the film for ${guestName}\\.`));
	await expect(hostNotice).toHaveAttribute('data-started', 'false');

	// Once the film has played, a stall gets the mid-film wording.
	await throttle(page, null);
	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 0.5,
		{ what: 'the guest to start playing' }
	);
	// The trip has to be a real mid-film stall, hence the `mediaTime < 50` below:
	// a trip at the end of the file does not count.
	await throttle(page, 400_000);
	await expect(guestNotice).toBeHidden();
	await expect(hostNotice).toBeHidden();
	await until(
		() => snapshot(page),
		(s) => s.waitingOn.length > 0 && s.mediaTime < 50,
		{
			what: 'the barrier to trip again mid-film',
			timeout: 60_000
		}
	);
	await expect(guestNotice).toHaveAttribute('data-started', 'true');
	await expect(guestNotice).toContainText('fell behind');
});

/**
 * The host knows the duration from the file it opened, not from `timeupdate`,
 * which does not fire until playback starts.
 */
test('the host can scrub before playing anything', async ({ page }) => {
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible({ timeout: 45_000 });

	await expect(page.getByTestId('duration')).toHaveText('1:00');
	await expect(page.getByTestId('seek')).toHaveAttribute('max', '60');
	await expect(page.getByTestId('seek')).toBeEnabled();

	expect(await videoTime(page)).toBe(0);
	await page.getByTestId('seek').fill('30');
	await page.getByTestId('seek').dispatchEvent('change');

	await until(
		() => videoTime(page),
		(t) => t >= 29 && t <= 31,
		{
			what: 'the host to land on the scrubbed position without playing first'
		}
	);
	await expect(page.getByTestId('elapsed')).toHaveText('0:30');
});

test('keyboard shortcuts drive playback', async ({ page }) => {
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible({ timeout: 45_000 });
	const paused = () => page.evaluate(() => document.querySelector('video')!.paused);

	await page.getByTestId('video').click();
	await page.keyboard.press(' ');
	await until(paused, (p) => !p, { what: 'space to start playback' });

	await page.keyboard.press(' ');
	await until(paused, (p) => p, { what: 'space to pause again' });

	const before = await videoTime(page);
	await page.keyboard.press('ArrowRight');
	await until(
		() => videoTime(page),
		(t) => t >= before + 4,
		{
			what: 'ArrowRight to skip forward'
		}
	);

	await page.keyboard.press('m');
	expect(await page.evaluate(() => document.querySelector('video')!.muted)).toBe(true);
});

/**
 * Space is also how a keyboard works a focused button, so the playback shortcut
 * must not take it from one. The test above presses keys with no control focused.
 */
test('space works the control under the keyboard, not the film behind it', async ({ page }) => {
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible({ timeout: 45_000 });
	const paused = () => page.evaluate(() => document.querySelector('video')!.paused);

	await page.getByTestId('change-video').focus();
	await page.keyboard.press(' ');
	await expect(
		page.getByTestId('file-input'),
		'space on a focused button must work the button'
	).toBeVisible();
	expect(await paused(), 'and must not reach the film behind it').toBe(true);

	await page.getByTestId('mute').focus();
	await page.keyboard.press(' ');
	expect(await page.evaluate(() => document.querySelector('video')!.muted)).toBe(true);
	expect(await paused(), 'space on mute is not a play button').toBe(true);

	// A button does nothing with the arrow keys, so they still seek while one is
	// focused. Clicking play leaves it focused.
	await page.getByTestId('play').click();
	await until(paused, (p) => !p, { what: 'the film to start' });
	const before = await videoTime(page);
	await page.keyboard.press('ArrowRight');
	await until(
		() => videoTime(page),
		(t) => t >= before + 4,
		{
			what: 'ArrowRight to seek with the play button still focused'
		}
	);
});

/** How far the control bar's content overflows its box, in px. 0 means it fits. */
const barOverflow = (page: Page) =>
	page.evaluate(() => {
		const bar = document.querySelector('[data-testid="seek"]')!.parentElement!;
		return bar.scrollWidth - bar.clientWidth;
	});

const controlWidth = (page: Page, testid: string) =>
	page.evaluate(
		(id) =>
			Math.round(document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().width),
		testid
	);

/**
 * The player is `overflow-hidden`, so a control that does not fit the bar at
 * 390px is not scrolled off, it is unreachable.
 */
test('every player control is reachable on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible({ timeout: 45_000 });

	expect(await barOverflow(page)).toBe(0);
	for (const control of ['play', 'seek', 'elapsed', 'duration', 'mute', 'fullscreen']) {
		await expect(page.getByTestId(control)).toBeInViewport();
	}

	// Fitting by squeezing the seek to a sliver would pass the checks above. On a
	// phone it gets its own row.
	expect(await controlWidth(page, 'seek')).toBeGreaterThan(250);

	// The volume slider is dropped on a phone: there are hardware keys, and iOS
	// ignores `video.volume`. Mute stays because the keys have no equivalent.
	await expect(page.getByTestId('volume')).toBeHidden();
	await expect(page.getByTestId('mute')).toBeVisible();

	await page.setViewportSize({ width: 1280, height: 800 });
	expect(await barOverflow(page)).toBe(0);
	await expect(page.getByTestId('volume')).toBeVisible();
	await expect(page.getByTestId('fullscreen')).toBeInViewport();
});

/**
 * A 16:9 film across the full 1024px of the room block is 576px tall, which in
 * a 720px window pushes everything below the player under the fold. The film's
 * height is capped so the room fits without scrolling.
 *
 * `ratio: 1` matters: `toBeInViewport()` defaults to any intersection at all,
 * so a button with an 8px sliver showing would pass. The viewport is set
 * explicitly because the result depends on the film's height against the
 * window's.
 */
test('the room fits a laptop window with the film playing', async ({ page, context }) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	const { code, secret } = await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('change-video')).toBeVisible({ timeout: 45_000 });

	const height = (p: Page, testid: string) =>
		p.evaluate(
			(id) =>
				Math.round(document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().height),
			testid
		);
	const scrolls = (p: Page) =>
		p.evaluate(() => document.documentElement.scrollHeight > window.innerHeight);

	for (const control of ['guests', 'change-video', 'copy-link', 'play', 'seek', 'fullscreen']) {
		await expect(
			page.getByTestId(control),
			`the host's ${control} must be whole on screen`
		).toBeInViewport({ ratio: 1 });
	}
	expect(await scrolls(page), 'nothing in a playing room should need scrolling to').toBe(false);

	// Fitting by shrinking the film to a strip would satisfy everything above. It
	// gives up only the ~46px the bar needs: 530 of the 576 it would take uncapped.
	expect(await height(page, 'video')).toBeGreaterThan(480);

	// The guest's line is shorter than the host's bar, so the film keeps more of
	// its height there.
	const { page: guest } = await openGuest(context, { code, secret });
	await guest.setViewportSize({ width: 1280, height: 720 });
	await until(
		() =>
			guest.evaluate(() => (document.querySelector('video') as HTMLVideoElement)?.videoWidth ?? 0),
		(w) => w > 0,
		{ what: "the guest's film to have a shape to lay out", timeout: 60_000 }
	);
	await expect(
		guest.getByTestId('company-list'),
		'the guest roster must be whole on screen'
	).toBeInViewport({ ratio: 1 });
	expect(await scrolls(guest)).toBe(false);
	expect(await height(guest, 'video')).toBeGreaterThan(480);

	// The cap is a ceiling, not a size: a taller window renders the film uncapped,
	// as tall as its own shape makes it at the stage's width.
	await page.setViewportSize({ width: 1280, height: 1000 });
	const natural = () =>
		page.evaluate(() => {
			const v = document.querySelector<HTMLVideoElement>('[data-testid="video"]')!;
			const r = v.getBoundingClientRect();
			return Math.abs(r.height - (r.width * v.videoHeight) / v.videoWidth) < 1;
		});
	await expect.poll(natural, { message: 'a tall window to render the film unshrunk' }).toBe(true);
});

/**
 * The fullscreen element is the player, and nothing outside it is painted while
 * fullscreen is up, so the barrier notice has to live inside the player.
 * Containment is asserted because `toBeVisible` cannot tell: an element outside
 * the fullscreen element still has a layout box.
 *
 * Same setup as the opening-buffer test: throttle before the file, so the
 * barrier holds long enough to assert against.
 */
test('the barrier notice reaches a guest watching fullscreen', async ({ page, context }) => {
	const { code, secret } = await openRoom(page);
	const { page: guest } = await openGuest(context, { code, secret });
	await until(
		() => snapshot(page),
		(s) => s.peers.length === 1,
		{ what: 'the guest to reach the host', timeout: 60_000 }
	);

	await throttle(page, 400_000);
	await page.getByTestId('file-input').setInputFiles(fixture('tiny-60s.mp4'));

	const notice = guest.getByTestId('waiting');
	await expect(notice).toBeVisible({ timeout: 60_000 });

	await guest.getByTestId('fullscreen').click();
	const fs = await guest.evaluate(() => {
		const el = document.fullscreenElement;
		const n = document.querySelector('[data-testid="waiting"]');
		return { entered: !!el, painted: !!(el && n && el.contains(n)) };
	});
	expect(fs.entered, 'the fullscreen button must actually enter fullscreen').toBe(true);
	expect(fs.painted, 'a stalled guest in fullscreen must be told why the film stopped').toBe(true);
	await expect(notice).toContainText('Still loading the film for you');
	await expect(guest.getByTestId('waiting-you')).toBeVisible();
	await guest.evaluate(() => document.exitFullscreen());

	// The overlay spans the whole player, control bar included, so the bar has to
	// stay clickable through it. Checked against the notice specifically, not
	// "the play button is on top", because `?debug=1` adds an overlay of its own.
	const hitByNotice = await guest.evaluate(() => {
		const play = document.querySelector('[data-testid="play"]')!.getBoundingClientRect();
		const hit = document.elementFromPoint(play.x + play.width / 2, play.y + play.height / 2);
		const notice = document.querySelector('[data-testid="waiting"]')!;
		return !!hit && (notice.contains(hit) || notice.parentElement === hit);
	});
	expect(hitByNotice, 'the notice must not shield the controls under it').toBe(false);

	// The player is `overflow-hidden`, so an overlay that does not fit at phone
	// width is clipped away.
	await guest.setViewportSize({ width: 390, height: 844 });
	const clipped = await guest.evaluate(() => {
		const p = document.querySelector('.player')!.getBoundingClientRect();
		const n = document.querySelector('[data-testid="waiting"]')!.getBoundingClientRect();
		return n.top < p.top || n.bottom > p.bottom || n.left < p.left || n.right > p.right;
	});
	expect(clipped, 'the notice must not be clipped out of the player on a phone').toBe(false);
});

/**
 * The control bar is a 52px row inside the player, and the player is the
 * fullscreen element. In fullscreen the bar leaves the layout so the film gets
 * the whole screen, and it hides along with the pointer while the film plays
 * untouched. It stays up while paused, and always in the window.
 */
test('the controls get out of the way of a film watched fullscreen', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await openHost(page, 'tiny-60s.mp4');
	await expect(page.getByTestId('video')).toBeVisible({ timeout: 45_000 });
	await page.waitForFunction(() => {
		const v = document.querySelector('video');
		return !!v && v.videoWidth > 0;
	});

	const bar = () =>
		page.evaluate(() => {
			const el = document.querySelector('[data-testid="controls"]');
			if (!el) return { opacity: 'absent', clickable: true };
			const cs = getComputedStyle(el);
			return { opacity: cs.opacity, clickable: cs.pointerEvents !== 'none' };
		});
	// The <video> element's box, which is what the bar takes its height out of.
	const filmHeight = () =>
		page.evaluate(() =>
			Math.round(document.querySelector('video')!.getBoundingClientRect().height)
		);

	await page.getByTestId('play').click();
	await page.getByTestId('fullscreen').click();
	await expect
		.poll(() => page.evaluate(() => !!document.fullscreenElement), {
			message: 'the fullscreen button to enter fullscreen'
		})
		.toBe(true);

	// Polled: `document.fullscreenElement` is set before the `fullscreenchange`
	// listener that takes the bar out of the flow has run, so the first frame
	// can still measure the film at 720-52. 720 is the viewport height set above.
	await expect
		.poll(filmHeight, {
			message: 'a film watched fullscreen must have the whole screen, not the screen minus the bar'
		})
		.toBe(720);

	// Move once, then leave the pointer alone.
	await page.mouse.move(600, 300);
	await expect
		.poll(bar, { message: 'the controls to get out of the way of an untouched film' })
		.toMatchObject({ opacity: '0', clickable: false });
	expect(
		await page.evaluate(() => document.querySelector('.player')!.classList.contains('cursor-none')),
		'the pointer is the other half of the intrusion and goes with the bar'
	).toBe(true);

	await page.mouse.move(640, 400);
	await expect
		.poll(bar, { message: 'the controls to come back when the viewer moves' })
		.toMatchObject({ opacity: '1', clickable: true });

	// A paused film keeps its controls. The pointer is moved off the bar first: a
	// hovered bar never hides, so the check would pass whatever `playing` says.
	// The fixed wait runs past the idle timeout.
	await page.getByTestId('play').click();
	await page.mouse.move(600, 300);
	await page.waitForTimeout(4000);
	expect(await bar(), 'a paused fullscreen film must keep its controls').toMatchObject({
		opacity: '1',
		clickable: true
	});

	// In the window the bar never hides, even playing and well past the idle timeout.
	await page.keyboard.press('f');
	await expect
		.poll(() => page.evaluate(() => !!document.fullscreenElement), {
			message: 'the room to come back out of fullscreen'
		})
		.toBe(false);
	await page.getByTestId('play').click();
	await page.waitForTimeout(4000);
	expect(await bar(), 'the windowed bar is page chrome and must stay put').toMatchObject({
		opacity: '1',
		clickable: true
	});
});
