/**
 * The base path the suite runs the app under. Non-empty by default, matching
 * the Pages deploy, because a wrong `base` only shows when it is not empty.
 * Set BASE_PATH='' to run against a root domain. playwright.config.ts imports
 * this too, so the build and the tests use the same value.
 */
export const BASE = process.env.BASE_PATH ?? '/SyncStream';

export const appPath = (path: string): string => `${BASE}${path}`;

/**
 * The localhost signaling relay (local-relay.ts) that `?s=local` rooms use. The
 * relay binds this port, the config bakes the URL into the app build as
 * VITE_LOCAL_RELAY, and Playwright waits on the port.
 */
export const LOCAL_RELAY_PORT = 4174;
export const LOCAL_RELAY_URL = `ws://localhost:${LOCAL_RELAY_PORT}`;
