<script lang="ts">
	/**
	 * Shown when the film's link stops answering. Takes precedence over BarrierNotice,
	 * which would blame whichever guest's buffer emptied first.
	 */

	let {
		host
	}: {
		host: boolean;
	} = $props();
</script>

<!-- Overlaid on the player, not beside it, so it still shows in fullscreen. -->
<div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
	<div
		class="flex max-h-full items-start gap-3 overflow-y-auto rounded bg-vanilla-500 px-4 py-3 shadow-lg"
		role="status"
		data-testid="source-waiting"
	>
		<svg class="mt-1 h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<rect x="4" y="3" width="3" height="10" rx="1" />
			<rect x="9" y="3" width="3" height="10" rx="1" />
		</svg>
		<div>
			<p>The link this video comes from has stopped working.</p>
			<p class="mt-1 text-sm text-moonstone-800">
				{#if host}
					The film starts again on its own if the link comes back. What it said is under the player.
				{:else}
					Nothing is wrong on your side. The film starts again on its own if the host's link comes
					back.
				{/if}
			</p>
		</div>
	</div>
</div>
