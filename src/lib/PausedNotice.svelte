<script lang="ts">
	let {
		by
	}: {
		/** Who paused. The host never sends this to the person who paused. */
		by: string;
	} = $props();
</script>

<!-- Overlaid on the player, not beside it, so it still shows in fullscreen. -->
<div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
	<div
		class="flex max-h-full items-center gap-3 overflow-y-auto rounded bg-vanilla-500 px-4 py-3 shadow-lg"
		role="status"
		data-testid="paused-by"
	>
		<svg class="h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<rect x="4" y="3" width="3" height="10" rx="1" />
			<rect x="9" y="3" width="3" height="10" rx="1" />
		</svg>
		<p>{by} paused the film.</p>
	</div>
</div>
