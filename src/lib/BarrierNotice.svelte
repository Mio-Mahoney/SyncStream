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
<div
	class="lights-up pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
>
	<div
		class="flex max-h-full items-start gap-3 overflow-y-auto rounded-xl border border-accent/35 bg-panel/95 px-5 py-4 text-ink shadow-[0_16px_48px_-12px_rgb(0_0_0/0.7)]"
		role="status"
		data-testid="waiting"
		data-you={you}
		data-started={started}
	>
		{#if started}
			<!-- A pause glyph, not a spinner: the room is stopped, not working. -->
			<svg
				class="mt-1 h-4 w-4 shrink-0 text-accent"
				viewBox="0 0 16 16"
				fill="currentColor"
				aria-hidden="true"
			>
				<rect x="4" y="3" width="3" height="10" rx="1" />
				<rect x="9" y="3" width="3" height="10" rx="1" />
			</svg>
		{:else}
			<div
				class="mt-0.5 h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent"
				aria-hidden="true"
			></div>
		{/if}
		<div>
			<p>{message}</p>
			{#if you}
				<p class="mt-1 text-sm text-mute" data-testid="waiting-you">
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
