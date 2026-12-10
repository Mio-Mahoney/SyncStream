<script lang="ts">
	import { resolve } from '$app/paths';

	/**
	 * The way out of a dead end. "Back to start" is always here; `retry` only
	 * where doing the same thing again can get past it.
	 */
	let {
		retry
	}: {
		retry?: { label: string; testid: string; onclick: () => void };
	} = $props();
</script>

<div class="mt-7 flex justify-center gap-3">
	{#if retry}
		<button onclick={retry.onclick} class="btn btn-primary" data-testid={retry.testid}
			>{retry.label}</button
		>
	{/if}
	<a href={resolve('/')} class="btn btn-secondary" data-testid="go-home">Back to start</a>
</div>
