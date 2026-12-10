import { defineConfig, devices } from '@playwright/test';
import { BASE, LOCAL_RELAY_PORT, LOCAL_RELAY_URL, ORIGIN } from './tests/e2e/base';

/**
 * `channel: 'chromium'` (the full build) is required: the default headless
 * shell cannot decode HEVC, which the transcode tests need. WebCodecs also
 * needs a secure context, so tests run against http://localhost.
 *
 * PW_PORT lets concurrent checkouts run the suite side by side. With
 * `reuseExistingServer`, two runs on one port silently test each other's build.
 * The relay port (tests/e2e/base.ts) is fixed and shared.
 */
const PORT = Number(process.env.PW_PORT ?? 4173);

export default defineConfig({
	testDir: './tests/e2e',
	timeout: 120_000,
	expect: { timeout: 20_000 },
	fullyParallel: false,
	// Parallel workers contend for the hardware encoder and skew throughput assertions.
	workers: 1,
	forbidOnly: !!process.env.CI,
	retries: 0,
	reporter: process.env.CI ? [['github'], ['list']] : [['list']],

	use: {
		// Origin only: a leading-slash goto() would replace the base path, so tests
		// build paths with `appPath()`.
		baseURL: `http://localhost:${PORT}`,
		trace: 'retain-on-failure',
		video: 'off',
		// Locator calls have no timeout by default; bound them so a missing element
		// fails its own test.
		actionTimeout: 15_000,
		// Every guest has already answered the name prompt, so it does not cover
		// the room in other tests. naming.spec.ts clears this.
		storageState: {
			cookies: [],
			origins: [
				{
					origin: `http://localhost:${PORT}`,
					localStorage: [{ name: 'syncstream:name-asked', value: '1' }]
				}
			]
		}
	},

	projects: [
		{
			name: 'chromium',
			use: {
				...devices['Desktop Chrome'],
				channel: 'chromium',
				launchOptions: {
					args: [
						// Guests must start playing without a click.
						'--autoplay-policy=no-user-gesture-required',
						// mDNS .local ICE candidates do not resolve headless, so ICE never
						// completes without this. Test-environment only.
						'--disable-features=WebRtcHideLocalIpsWithMdns'
					]
				}
			}
		}
	],

	/**
	 * The app is served as static files by `vite preview`. The second server is
	 * the localhost signaling relay that `?s=local` rooms use, so the suite does
	 * not depend on public relays (only rendezvous.spec.ts walks the real ladder).
	 */
	webServer: [
		{
			command: `bun run build && bun run preview --port ${PORT} --strictPort`,
			port: PORT,
			reuseExistingServer: !process.env.CI,
			timeout: 180_000,
			// Build and tests must agree on the base path. The origin's trailing slash
			// is the form one copied from a browser arrives in; the build must trim it.
			env: { BASE_PATH: BASE, VITE_LOCAL_RELAY: LOCAL_RELAY_URL, PUBLIC_ORIGIN: `${ORIGIN}/` }
		},
		{
			command: 'bun tests/e2e/local-relay.ts',
			port: LOCAL_RELAY_PORT,
			reuseExistingServer: !process.env.CI,
			timeout: 30_000
		}
	]
});
