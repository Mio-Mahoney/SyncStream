<script lang="ts">
	/**
	 * Asks a new guest their name. Optional and non-modal: a card in the corner
	 * over the room panel, never over the film, so the room connects and the film
	 * plays and stays in reach meanwhile under the fallback name. Escape counts as
	 * "Not now".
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

	onMount(() => dialog?.show());

	/** Closing leaves focus where a viewer wants it next: on the film's controls. */
	function close() {
		dialog?.close();
		document.querySelector<HTMLElement>('[data-testid="play"]')?.focus({ preventScroll: true });
	}

	function skip() {
		close();
		onSkip();
	}

	function submit(e: SubmitEvent) {
		e.preventDefault();
		if (!name) return;
		close();
		onName(name);
	}
</script>

<dialog
	bind:this={dialog}
	onkeydown={(e) => {
		if (e.key !== 'Escape') return;
		e.preventDefault();
		skip();
	}}
	aria-labelledby="name-prompt-title"
	data-testid="name-prompt"
	class="fixed inset-x-4 top-auto bottom-4 z-50 m-0 w-auto rounded-2xl border border-accent/35 bg-panel p-5 text-ink shadow-[0_24px_60px_-16px_rgb(0_0_0/0.8)] sm:left-auto sm:w-72"
>
	<form onsubmit={submit}>
		<h2 id="name-prompt-title" class="text-lg font-semibold tracking-tight">
			What should we call you?
		</h2>
		<p class="mt-1 text-sm text-mute">Optional. The others see this beside you in the room.</p>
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
			class="field mt-3"
		/>
		<div class="mt-4 flex items-center justify-end gap-3">
			<button type="button" onclick={skip} data-testid="name-prompt-skip" class="btn btn-quiet">
				Not now
			</button>
			<button
				type="submit"
				disabled={!name}
				data-testid="name-prompt-save"
				class="btn btn-primary px-5"
			>
				Save name
			</button>
		</div>
	</form>
</dialog>
