<script lang="ts">
	let {
		by
	}: {
		/** Who paused. The host never sends this to the person who paused. */
		by: string;
	} = $props();
</script>

<!-- Overlaid on the player, not beside it, so it still shows in fullscreen. -->
<div
	class="lights-up pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
>
	<div
		class="flex max-h-full items-center gap-3 overflow-y-auto rounded-xl border border-accent/35 bg-panel/95 px-5 py-4 text-ink shadow-[0_16px_48px_-12px_rgb(0_0_0/0.7)]"
		role="status"
		data-testid="paused-by"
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
		<p>{by} paused the film.</p>
	</div>
</div>
