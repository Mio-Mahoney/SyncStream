import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/**
 * Where the app is served from, without a trailing slash. Empty for a root
 * domain; the GitHub Pages deploy sets it to /<repo>. Build every URL through
 * `$app/paths` or it breaks under a non-empty base.
 */
const base = process.env.BASE_PATH ?? '';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	preprocess: vitePreprocess(),

	kit: {
		adapter: adapter({
			pages: 'build',
			assets: 'build',
			// Nothing prerenders, so this fallback is the only HTML emitted and every
			// route boots from it. scripts/spa-fallback.js copies it to 404.html for
			// GitHub Pages.
			fallback: 'index.html',
			precompress: false,
			strict: false
		}),
		paths: { base }
	}
};

export default config;
