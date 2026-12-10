import { fileURLToPath } from 'node:url';

/**
 * The base path the suite runs the app under. Non-empty by default, matching
 * the Pages deploy, because a wrong `base` only shows when it is not empty.
 * Set BASE_PATH='' to run against a root domain. playwright.config.ts imports
 * this too, so the build and the tests use the same value.
 */
export const BASE = process.env.BASE_PATH ?? '/SyncStream';

/** The origin the suite's build is told it deploys to, so og:image is absolute. Nothing is served from it. */
export const ORIGIN = 'https://syncstream.test';

/** The build tree, for claims about what a static host would actually be handed. */
export const BUILD = fileURLToPath(new URL('../../build', import.meta.url));

/** An app-relative path, prefixed with the base the app is served under. */
export const appPath = (path: string): string => `${BASE}${path}`;

/**
 * The localhost signaling relay (local-relay.ts) that `?s=local` rooms use. The
 * relay binds this port, the config bakes the URL into the app build as
 * VITE_LOCAL_RELAY, and Playwright waits on the port.
 */
export const LOCAL_RELAY_PORT = 4174;
export const LOCAL_RELAY_URL = `ws://localhost:${LOCAL_RELAY_PORT}`;
