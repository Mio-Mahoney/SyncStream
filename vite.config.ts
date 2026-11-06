import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [sveltekit()],

	// Without PUBLIC_ here the PUBLIC_TURN_* variables read in $lib/rtc/ice are undefined.
	envPrefix: ['VITE_', 'PUBLIC_'],

	// insecure-origin.spec.ts reaches the preview server under this name to get a
	// page that is not a secure context.
	preview: { allowedHosts: ['insecure.test'] },

	worker: {
		// The transcode worker imports ES modules, which a classic worker cannot.
		format: 'es'
	}
});
