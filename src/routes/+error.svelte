<script lang="ts">
	import { page } from '$app/state';
	import DeadEndActions from '$lib/DeadEndActions.svelte';
	import StatusCard from '$lib/StatusCard.svelte';

	/**
	 * Every dead end that is not a room's own: an address that matches no route,
	 * and the rare failure of the page itself. Drawn like WaitingRoom's dead ends.
	 */
	const missing = $derived(page.status === 404);
	const title = $derived(missing ? 'Page not found' : 'Something went wrong');
</script>

<svelte:head>
	<title>{title} - SyncStream</title>
</svelte:head>

<main class="flex min-h-dvh flex-col items-center px-4 py-6">
	<StatusCard data-testid="error-page" data-status={page.status}>
		{#if missing}
			<h1 class="text-xl font-semibold tracking-tight text-balance" data-testid="error-title">
				There's nothing at this address
			</h1>
			<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
				SyncStream is a start page and the rooms people open from it, and this address is neither.
				If someone sent you here to watch something, ask them for the invite link again.
			</p>
		{:else}
			<!-- Reload first: the realistic cause is a page file that failed to fetch. -->
			<h1 class="text-xl font-semibold tracking-tight text-balance" data-testid="error-title">
				Something went wrong
			</h1>
			<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
				The page hit a problem it couldn't recover from. Reloading usually clears it.
			</p>
		{/if}

		<DeadEndActions
			retry={missing
				? undefined
				: { label: 'Reload', testid: 'reload', onclick: () => location.reload() }}
		/>

		{#if !missing && page.error?.message}
			<!-- Worth keeping for a bug report, worth hiding from someone here for a film. -->
			<details class="mt-6 text-left">
				<summary class="cursor-pointer text-center text-xs text-mute"> Error details </summary>
				<p class="mt-2 font-mono text-xs break-words text-mute" data-testid="error-details">
					{page.status}: {page.error.message}
				</p>
			</details>
		{/if}
	</StatusCard>
</main>
