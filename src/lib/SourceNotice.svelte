<script lang="ts">
	/**
	 * Why the film just stopped, when the link it is being read from is why.
	 *
	 * The third account of a stopped film, beside BarrierNotice and
	 * PausedNotice, and it outranks the barrier's for a reason: when a link
	 * stops giving the host bytes, every buffer in the room runs dry and the
	 * barrier holds the film for whichever guest emptied first. Left to speak,
	 * it tells that guest their connection fell behind and tells everyone else
	 * to wait for them, which is false twice. Nothing is wrong with anybody's
	 * connection, and no amount of waiting on a person fixes a link.
	 *
	 * Short, because it sits on the picture. What the server actually said, and
	 * what the host can do about it, is the FaultNotice under the player.
	 */

	let {
		host
	}: {
		/** The reader is the one person who can do something about it. */
		host: boolean;
	} = $props();
</script>

<!-- Over the film and centred on it, as its two siblings are and for their reasons. -->
<div class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4">
	<div
		class="flex max-h-full items-start gap-3 overflow-y-auto rounded bg-vanilla-500 px-4 py-3 shadow-lg"
		role="status"
		data-testid="source-waiting"
	>
		<!-- A pause glyph, not a spinner: whether this mends is not up to anything in the room. -->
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
