<script lang="ts">
	/** Who is in the room, by name, with a dot that is lit when anyone is. */

	import { alsoHere, presence, watching } from '$lib/invite';

	let {
		names,
		people,
		testid,
		reader = 'host'
	}: {
		/** Everyone in the room but the reader, by name. */
		names: readonly string[];
		/**
		 * The whole room, reader included, as a roster to list by name. A note
		 * marks who is the host and which one is you. Without it only the
		 * sentence renders, which is what the waiting room wants.
		 */
		people?: readonly { name: string; note?: string }[];
		testid: string;
		/** Which end of the room is reading. Picks the sentence. */
		reader?: 'host' | 'guest' | 'guest-waiting';
	} = $props();

	/**
	 * A face for each name: an initial on a colour picked from the name, so the
	 * same person wears the same colour on every screen of every guest. Purely
	 * decorative; the sentence below is what says who is here.
	 */
	const SWATCHES = ['#ffa262', '#f4c86a', '#7fd1c7', '#9db4ff', '#e59ad3', '#c6d97a'];
	function swatch(n: string): string {
		let h = 0;
		for (const ch of n) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
		return SWATCHES[h % SWATCHES.length];
	}

	const here = $derived(
		reader === 'host' ? presence(names) : reader === 'guest' ? watching(names) : alsoHere(names)
	);
</script>

{#if people}
	<h2 class="label">In the room · {people.length}</h2>
	<ul class="flex flex-col gap-2" data-testid="{testid}-list">
		{#each people as person, i (i)}
			<li class="flex min-w-0 items-center gap-2.5 text-sm text-ink">
				<span
					class="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold text-accent-ink"
					style="background: {swatch(person.name)}"
					aria-hidden="true"
				>
					{(person.name.trim()[0] ?? '?').toUpperCase()}
				</span>
				<span class="truncate">{person.name}</span>
				{#if person.note}
					<span class="shrink-0 text-xs text-mute">{person.note}</span>
				{/if}
			</li>
		{/each}
	</ul>
{/if}
{#if here}
	<!--
		Beside a roster that already lists everyone, the sentence would only repeat
		it, so it is kept for screen readers alone, where it announces arrivals.
	-->
	<p
		class={people && names.length ? 'sr-only' : 'flex items-center gap-2 text-sm text-mute'}
		role="status"
		data-testid={testid}
	>
		{#if !names.length}
			<span class="h-2 w-2 shrink-0 rounded-full bg-line" aria-hidden="true"></span>
		{/if}
		{here}
	</p>
{/if}
