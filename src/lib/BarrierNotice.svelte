<script lang="ts">
	/** Shown while the readiness barrier holds the film for a guest who is out of buffer. */

	import { waitingMessage } from '$lib/barrier';

	let {
		on,
		you,
		started
	}: {
		/** The guests being waited on, never including the reader. */
		on: readonly string[];
		/** The reader is one of the guests being waited on. */
		you: boolean;
		/** False while the opening buffer fills, which the barrier also holds the room for. */
		started: boolean;
	} = $props();

	const message = $derived(waitingMessage(on, you, started));
</script>

<!-- Over the player so it shows in fullscreen. pointer-events-none keeps the controls usable. -->
<div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
	<div
		class="flex max-h-full items-start gap-3 overflow-y-auto rounded bg-vanilla-500 px-4 py-3 shadow-lg"
		role="status"
		data-testid="waiting"
		data-you={you}
		data-started={started}
	>
		{#if started}
			<svg class="mt-1 h-4 w-4 shrink-0" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
				<rect x="4" y="3" width="3" height="10" rx="1" />
				<rect x="9" y="3" width="3" height="10" rx="1" />
			</svg>
		{:else}
			<div
				class="mt-0.5 h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-moonstone-200 border-t-tangerine-500"
				aria-hidden="true"
			></div>
		{/if}
		<div>
			<p>{message}</p>
			{#if you}
				<p class="mt-1 text-sm text-moonstone-800" data-testid="waiting-you">
					{#if started}
						Your connection fell behind. The film starts again on its own once it catches up - you
						don't need to do anything.
					{:else}
						The film starts on its own once enough of it has arrived - you don't need to do
						anything.
					{/if}
				</p>
			{/if}
		</div>
	</div>
</div>
