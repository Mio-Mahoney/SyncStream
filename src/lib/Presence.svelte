<script lang="ts">
	/** Who is in the room, by name, with a dot that is lit when anyone is. */

	import { alsoHere, presence, watching } from '$lib/invite';

	let {
		names,
		testid,
		reader = 'host'
	}: {
		/** Everyone in the room but the reader, by name. */
		names: readonly string[];
		testid: string;
		/** Which end of the room is reading. Picks the sentence. */
		reader?: 'host' | 'guest' | 'guest-waiting';
	} = $props();

	const here = $derived(
		reader === 'host' ? presence(names) : reader === 'guest' ? watching(names) : alsoHere(names)
	);
</script>

{#if here}
	<p class="flex items-center gap-2 text-sm text-moonstone-800" data-testid={testid}>
		<span
			class="h-2 w-2 shrink-0 rounded-full {names.length ? 'bg-moonstone-500' : 'bg-moonstone-200'}"
			aria-hidden="true"
		></span>
		{here}
	</p>
{/if}
