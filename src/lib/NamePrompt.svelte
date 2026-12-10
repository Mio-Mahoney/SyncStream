<script lang="ts">
	/**
	 * "What should we call you?", asked of a guest the first time they arrive.
	 *
	 * Asked, not required: the room is already connecting behind this, and the
	 * film already loading, under the guest's fallback name (identity.ts). The
	 * answer goes out as a rename, so a guest who takes their time costs the
	 * room nothing, and one who skips is the Guest NNN this app always had.
	 *
	 * A native modal <dialog> for the focus trap, the backdrop and Escape, which
	 * it raises as `cancel` and this treats as a skip.
	 */

	import { NAME_MAX, normalizeName } from '$lib/identity';
	import { onMount } from 'svelte';

	let {
		onName,
		onSkip
	}: {
		/** Normalized and non-empty. */
		onName: (name: string) => void;
		/** Closed without a name: the skip button, or Escape. */
		onSkip: () => void;
	} = $props();

	let dialog = $state<HTMLDialogElement>();
	let draft = $state('');
	const name = $derived(normalizeName(draft));

	onMount(() => dialog?.showModal());

	function submit(e: SubmitEvent) {
		e.preventDefault();
		if (!name) return;
		dialog?.close();
		onName(name);
	}
</script>

<dialog
	bind:this={dialog}
	oncancel={(e) => {
		e.preventDefault();
		dialog?.close();
		onSkip();
	}}
	aria-labelledby="name-prompt-title"
	data-testid="name-prompt"
	class="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-line bg-panel p-6 text-ink shadow-[0_24px_60px_-24px_rgb(0_0_0/0.7)] backdrop:bg-ground/75"
>
	<form onsubmit={submit}>
		<h2 id="name-prompt-title" class="text-xl font-semibold tracking-tight">
			What should we call you?
		</h2>
		<p class="mt-1 text-sm text-mute">This is how the others in the room will see you.</p>
		<label class="sr-only" for="name-prompt-field">Your name</label>
		<!-- svelte-ignore a11y_autofocus -->
		<input
			id="name-prompt-field"
			bind:value={draft}
			maxlength={NAME_MAX}
			autocomplete="nickname"
			spellcheck="false"
			autofocus
			placeholder="Your name"
			data-testid="name-prompt-field"
			class="field mt-4"
		/>
		<div class="mt-5 flex items-center justify-end gap-3">
			<button
				type="button"
				onclick={() => {
					dialog?.close();
					onSkip();
				}}
				data-testid="name-prompt-skip"
				class="btn btn-quiet"
			>
				Skip
			</button>
			<button
				type="submit"
				disabled={!name}
				data-testid="name-prompt-save"
				class="btn btn-primary px-5"
			>
				Join
			</button>
		</div>
	</form>
</dialog>
