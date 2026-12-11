<script lang="ts">
	/**
	 * Invite link with a copy button. The clipboard can refuse (unfocused document,
	 * permissions policy, insecure origin), so a refusal leaves the link selected on screen.
	 */

	import { tick } from 'svelte';

	let {
		shareUrl,
		variant = 'panel',
		label = 'Copy',
		quiet = false
	}: {
		shareUrl: string;
		/** `panel` always shows the link; `compact` shows only the button until a copy is refused. */
		variant?: 'panel' | 'compact';
		label?: string;
		/** Drawn as a secondary action: orange is for what to do now, and mid-film inviting is not it. */
		quiet?: boolean;
	} = $props();

	let field = $state<HTMLInputElement>();
	let copied = $state(false);
	let manual = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;

	const showField = $derived(variant === 'panel' || manual);

	/** Selects the link before writing, so the manual fallback is in place if the write fails. */
	async function copy() {
		field?.select();
		try {
			await navigator.clipboard.writeText(shareUrl);
		} catch {
			manual = true;
			// The compact field only mounts once `manual` is set and flushed.
			await tick();
			field?.focus();
			field?.select();
			return;
		}
		manual = false;
		copied = true;
		// A second press must not inherit the first one's timer and clear "Copied" early.
		clearTimeout(timer);
		timer = setTimeout(() => (copied = false), 1500);
	}
</script>

<div class="flex gap-2">
	{#if showField}
		<input
			bind:this={field}
			value={shareUrl}
			readonly
			aria-label="Invite link"
			onfocus={(e) => e.currentTarget.select()}
			class="field min-w-0 flex-1 font-mono text-xs"
			data-testid="invite-link"
		/>
	{/if}
	<button
		onclick={copy}
		class="btn {quiet ? 'btn-secondary' : 'btn-primary'} shrink-0 {variant === 'compact' && !manual
			? 'w-full'
			: ''}"
		data-testid="copy-link"
	>
		{#if copied}
			<svg
				class="h-4 w-4"
				viewBox="0 0 16 16"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"><path d="m3 8.5 3 3 7-7" /></svg
			>
		{/if}
		{copied ? 'Copied' : label}
	</button>
</div>

{#if manual}
	<p class="mt-2 text-sm text-danger" role="alert" data-testid="copy-manual">
		The browser would not let the page reach the clipboard. The link is selected, so press Ctrl+C
		(or ⌘C on a Mac).
	</p>
{/if}
