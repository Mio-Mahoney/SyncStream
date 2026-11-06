<script lang="ts">
	/** The reader's own name in the room, with an inline control to change it. */

	import { NAME_MAX, normalizeName } from '$lib/identity';
	import { tick } from 'svelte';

	let {
		name,
		onRename,
		testid = 'name-tag'
	}: {
		/** What the room currently calls the reader. */
		name: string;
		/** Only called with a normalized, non-empty name that differs from the current one. */
		onRename: (name: string) => void;
		testid?: string;
	} = $props();

	let editing = $state(false);
	let draft = $state('');
	let field = $state<HTMLInputElement>();

	async function open() {
		draft = name;
		editing = true;
		// The field only mounts once `editing` has flushed.
		await tick();
		field?.select();
	}

	function save() {
		const next = normalizeName(draft);
		// An empty draft keeps the current name: the room needs something to call them.
		if (next && next !== name) onRename(next);
		editing = false;
	}
</script>

{#if editing}
	<!-- A form so Enter submits. -->
	<form
		class="flex items-center gap-2 text-sm"
		onsubmit={(e) => {
			e.preventDefault();
			save();
		}}
	>
		<label class="text-moonstone-800" for="{testid}-field">Your name</label>
		<input
			id="{testid}-field"
			bind:this={field}
			bind:value={draft}
			maxlength={NAME_MAX}
			autocomplete="nickname"
			spellcheck="false"
			data-testid="{testid}-field"
			onkeydown={(e) => e.key === 'Escape' && (editing = false)}
			class="w-36 rounded border border-moonstone-400 bg-white px-2 py-1 outline-none focus:border-moonstone-500"
		/>
		<button
			type="submit"
			data-testid="{testid}-save"
			class="rounded border border-moonstone-400 px-2 py-1 transition hover:bg-white/80 focus-visible:ring-2 focus-visible:ring-moonstone-500 focus-visible:outline-none"
		>
			Save
		</button>
	</form>
{:else}
	<p class="flex items-center gap-2 text-sm text-moonstone-800" data-testid={testid}>
		<span
			>You're <b class="font-medium text-moonstone-900" data-testid="{testid}-name">{name}</b></span
		>
		<button
			type="button"
			onclick={open}
			data-testid="{testid}-edit"
			class="rounded px-1 underline decoration-moonstone-400 underline-offset-2 transition hover:text-moonstone-900 focus-visible:ring-2 focus-visible:ring-moonstone-500 focus-visible:outline-none"
		>
			Change
		</button>
	</p>
{/if}
