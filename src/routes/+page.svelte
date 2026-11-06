<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import {
		generateRoomCode,
		generateRoomSecret,
		linkLacksKey,
		roomFromLink,
		roomHash,
		type RoomRef
	} from '$lib/rendezvous/codes';
	import { STRATEGY_PARAM, strategyFromParams } from '$lib/rendezvous/room';

	let link = $state('');
	let error = $state('');

	/** The room the pasted link names, or null. The code alone cannot open a room: the link carries its key. */
	const room = $derived<RoomRef | null>(roomFromLink(link));
	const canJoin = $derived(room !== null);

	/** Forwards a valid `?s=` strategy to the room page, which is where it is read. Invalid values are dropped. */
	function strategyCarry(hasQuery: boolean): string {
		const s = strategyFromParams(page.url.searchParams);
		return s ? `${hasQuery ? '&' : '?'}${STRATEGY_PARAM}=${s}` : '';
	}

	function join() {
		if (!room) {
			error = describe(link);
			return;
		}
		const path = resolve('/room/[id]', { id: room.code });
		// The path is resolved; the rule cannot see through the appended query string.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		goto(`${path}${strategyCarry(false)}${roomHash(room.secret)}`);
	}

	function describe(input: string): string {
		if (!input.trim()) return 'Paste the invite link the host sent you.';
		if (linkLacksKey(input)) {
			return "That link has lost its key - the part after '#'. Ask the host to copy the whole link again.";
		}
		return 'That is not an invite link. Check you copied the whole thing.';
	}

	function createRoom() {
		// `create` marks the host. It is a query param so it survives a reload,
		// and the share link never carries it. The key is minted with the code so
		// the host's first URL already has it.
		const path = resolve('/room/[id]', { id: generateRoomCode() });
		// The path is resolved; the rule cannot see through the appended query string.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		goto(`${path}?create=1${strategyCarry(true)}${roomHash(generateRoomSecret())}`);
	}

	function onInput() {
		error = link.trim() && !room ? describe(link) : '';
	}
</script>

<svelte:head>
	<title>SyncStream</title>
	<meta
		name="description"
		content="Watch a local video together, in sync, with no upload and no server."
	/>
</svelte:head>

<main class="flex min-h-screen flex-col items-center justify-center px-6 py-12 font-sans">
	<h1 class="mb-3 text-center text-5xl">SyncStream</h1>
	<p class="mb-10 max-w-md text-center text-moonstone-800">
		Play a video off your own disk and watch it together, in sync. Nothing uploads anywhere.
	</p>

	<div class="w-full max-w-sm">
		<section class="rounded-xl border border-moonstone-200 bg-white/70 p-6 text-center">
			<h2 class="text-lg font-medium">Start a watch party</h2>
			<p class="mx-auto mt-1 mb-5 max-w-[16rem] text-sm text-moonstone-800">
				Open a room, pick a video, and invite people with a link.
			</p>
			<button
				class="w-full rounded border border-tangerine-600 bg-tangerine-400 px-4 py-3 text-xl transition hover:bg-tangerine-500 active:bg-tangerine-600"
				onclick={createRoom}>Create room</button
			>
		</section>

		<div class="my-5 flex items-center gap-3 text-sm text-moonstone-700">
			<span class="h-px flex-1 bg-moonstone-200"></span>
			<span>or join one</span>
			<span class="h-px flex-1 bg-moonstone-200"></span>
		</div>

		<section class="rounded-xl border border-moonstone-200 bg-white/70 p-6">
			<label for="invite-link" class="block text-center text-sm text-moonstone-800">
				Paste the invite link
			</label>
			<input
				id="invite-link"
				bind:value={link}
				oninput={onInput}
				onkeydown={(e) => e.key === 'Enter' && join()}
				placeholder="https://…/room/K7M4PQ#k=…"
				aria-label="Invite link"
				aria-invalid={error ? 'true' : undefined}
				autocapitalize="off"
				autocomplete="off"
				spellcheck="false"
				class="mt-3 h-[52px] w-full rounded border-2 border-slate-400 bg-white/75 px-3 text-center font-mono text-base outline-none focus:border-moonstone-500 focus:bg-white focus:placeholder-transparent"
			/>
			{#if error}
				<p
					class="mt-2 text-center text-sm text-tangerine-800"
					role="alert"
					data-testid="join-error"
				>
					{error}
				</p>
			{/if}
			<button
				onclick={join}
				disabled={!canJoin}
				class="mt-3 w-full rounded border bg-moonstone-100 px-4 py-2 text-xl transition hover:bg-moonstone-200 active:bg-moonstone-300 disabled:opacity-40 disabled:hover:bg-moonstone-100"
				>Join</button
			>
		</section>
	</div>
</main>
