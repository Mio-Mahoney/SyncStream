import { expect, test } from '@playwright/test';
import { openGuest, openHost, snapshot, until, videoTime } from './helpers';

/**
 * A guest whose browser cannot decode the host's native HEVC rung. Its player
 * drops that representation when it loads the manifest and plays the H.264
 * ladder instead. The guest denies HEVC through both isTypeSupported and
 * decodingInfo; a decoder that claims support and then fails is not covered.
 */
test('a guest that cannot decode the native rung is served one it can', async ({
	page,
	context
}) => {
	const { code, secret } = await openHost(page, 'hevc.mp4');
	// Premise: HEVC plays natively on the host, so its native rung is HEVC.
	await until(
		() => snapshot(page),
		(s) => s.tier === 'direct',
		{ what: 'the host to probe the file as directly playable', timeout: 45_000 }
	);

	const guest = await context.newPage();
	await guest.addInitScript(() => {
		const hevc = /hvc1|hev1/;
		const supported = MediaSource.isTypeSupported.bind(MediaSource);
		MediaSource.isTypeSupported = (type: string) => !hevc.test(type) && supported(type);
		const capabilities = navigator.mediaCapabilities;
		const decodingInfo = capabilities.decodingInfo.bind(capabilities);
		capabilities.decodingInfo = async (config: MediaDecodingConfiguration) =>
			hevc.test(config.video?.contentType ?? '')
				? ({
						supported: false,
						smooth: false,
						powerEfficient: false
					} as MediaCapabilitiesDecodingInfo)
				: decodingInfo(config);
	});
	await openGuest(context, { code, secret }, undefined, guest);

	const first = await until(
		() => snapshot(guest),
		(s) => s.ttff !== null && s.rung !== null,
		{ what: 'the guest to render a first frame', timeout: 60_000 }
	);
	expect(first.rung, 'the guest must be on an encoded rung, not the native one').toBeGreaterThan(0);

	await page.getByTestId('play').click();
	await until(
		() => videoTime(guest),
		(t) => t > 1,
		{ what: 'the guest playhead to advance', timeout: 30_000 }
	);
	const synced = await until(
		() => snapshot(guest),
		(s) => s.playing && Math.abs(s.drift) < 0.5,
		{ what: 'the guest to lock onto the host clock', timeout: 30_000 }
	);
	expect(synced.rung).toBeGreaterThan(0);
});
