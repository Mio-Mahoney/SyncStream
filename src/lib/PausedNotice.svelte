<script lang="ts">
	let {
		by,
		you = false
	}: {
		/** Who paused. The host never sends this to the person who paused. */
		by: string;
		/**
		 * The reader paused it. They get the same sentence without the lights: the
		 * picture stays clear for whoever stopped to look at it, and the note says
		 * the pause was the room's, not only theirs.
		 */
		you?: boolean;
	} = $props();
</script>

<!-- Overlaid on the player, not beside it, so it still shows in fullscreen. -->
<div
	class="pointer-events-none absolute inset-0 z-10 flex justify-center p-4 {you
		? 'items-start'
		: 'lights-up items-center'}"
>
	<div
		class="flex max-h-full items-center gap-3 overflow-y-auto rounded-xl border border-accent/35 bg-panel/95 text-ink shadow-[0_16px_48px_-12px_rgb(0_0_0/0.7)] {you
			? 'px-4 py-2.5 text-sm'
			: 'px-5 py-4'}"
		role="status"
		data-testid={you ? 'paused-by-you' : 'paused-by'}
	>
		<!-- A pause glyph, not a spinner: nothing is being worked on. -->
		<svg
			class="h-4 w-4 shrink-0 text-accent"
			viewBox="0 0 16 16"
			fill="currentColor"
			aria-hidden="true"
		>
			<rect x="4" y="3" width="3" height="10" rx="1" />
			<rect x="9" y="3" width="3" height="10" rx="1" />
		</svg>
		<p>{you ? 'You paused the film for everyone.' : `${by} paused the film.`}</p>
	</div>
</div>
