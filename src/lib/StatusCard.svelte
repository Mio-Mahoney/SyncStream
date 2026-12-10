<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	/**
	 * Every screen without a film on it: a room's waits and dead ends
	 * (WaitingRoom) and the dead ends that are not a room's (+error.svelte), so
	 * they cannot drift apart. A wait that resolves into a film is drawn as the
	 * dark screen it will play on; a dead end is a card with a way out.
	 */
	let {
		children,
		variant = 'card',
		...rest
	}: { children: Snippet; variant?: 'screen' | 'card' } & HTMLAttributes<HTMLElement> = $props();
</script>

<section
	class="w-full text-center {variant === 'screen'
		? 'flex max-w-6xl flex-col items-center justify-center rounded-xl border border-line bg-black/50 px-6 py-14 sm:aspect-video sm:max-h-[calc(100dvh-6rem)]'
		: 'mt-6 max-w-md rounded-2xl border border-line bg-panel p-8 shadow-[0_24px_60px_-24px_rgb(0_0_0/0.7)] sm:mt-16'}"
	{...rest}
>
	{@render children()}
</section>
