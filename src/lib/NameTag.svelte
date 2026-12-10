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
		class="flex flex-wrap items-center gap-2 text-sm"
		onsubmit={(e) => {
			e.preventDefault();
			save();
		}}
	>
		<label class="sr-only" for="{testid}-field">Your name</label>
		<input
			id="{testid}-field"
			bind:this={field}
			bind:value={draft}
			maxlength={NAME_MAX}
			autocomplete="nickname"
			spellcheck="false"
			placeholder="Your name"
			data-testid="{testid}-field"
			onkeydown={(e) => e.key === 'Escape' && (editing = false)}
			class="field w-40 flex-1 py-1.5"
		/>
		<button type="submit" data-testid="{testid}-save" class="btn btn-secondary py-1.5">Save</button>
	</form>
{:else}
	<p class="flex flex-wrap items-center gap-x-1 text-sm text-mute" data-testid={testid}>
		<span>You're <b class="font-semibold text-ink" data-testid="{testid}-name">{name}</b></span>
		<button type="button" onclick={open} data-testid="{testid}-edit" class="btn-quiet rounded">
			Change
		</button>
	</p>
{/if}
