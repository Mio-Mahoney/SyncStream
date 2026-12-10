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
<div
	class="lights-up pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
>
	<div
		class="flex max-h-full max-w-md items-start gap-3 overflow-y-auto rounded-xl border border-accent/35 bg-panel/95 px-5 py-4 text-ink shadow-[0_16px_48px_-12px_rgb(0_0_0/0.7)]"
		role="status"
		data-testid="source-waiting"
	>
		<!-- A pause glyph, not a spinner: nothing moves until the link answers. -->
		<svg
			class="mt-1 h-4 w-4 shrink-0 text-accent"
			viewBox="0 0 16 16"
			fill="currentColor"
			aria-hidden="true"
		>
			<rect x="4" y="3" width="3" height="10" rx="1" />
			<rect x="9" y="3" width="3" height="10" rx="1" />
		</svg>
		<div>
			<p>The link this video comes from has stopped working.</p>
			<p class="mt-1 text-sm text-mute">
				{#if host}
					The film starts again on its own if the link comes back. What it said is beside the film.
				{:else}
					Nothing is wrong on your side. The film starts again on its own if the host's link comes
					back.
				{/if}
			</p>
		</div>
	</div>
</div>
