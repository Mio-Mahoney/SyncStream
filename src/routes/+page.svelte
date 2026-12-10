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

<main class="flex min-h-dvh flex-col px-5 py-6 sm:px-8">
	<div class="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-8 py-8">
		<!-- The lit screen in a dark room. Hosting is the one action on it. -->
		<section
			class="screen relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-line px-6 py-16 text-center sm:aspect-[2.2/1] sm:py-10"
		>
			<h1 class="text-5xl font-extrabold tracking-[-0.035em] sm:text-6xl">SyncStream</h1>
			<p class="mt-4 max-w-md text-lg text-balance text-mute">
				Play a video off your own disk and watch it together, in sync. Nothing uploads anywhere.
			</p>
			<button class="btn btn-primary mt-8 px-7 py-3 text-base" onclick={createRoom}>
				Create room
			</button>
			<p class="mt-3 text-sm text-faint">Then pick a video and send the invite link.</p>
		</section>

		<section class="mx-auto w-full max-w-xl">
			<label for="invite-link" class="label block">Have an invite link? Paste it here.</label>
			<div class="mt-2 flex gap-2">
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
					class="field min-w-0 flex-1 py-2.5 font-mono text-sm aria-[invalid=true]:border-danger-line"
				/>
				<button onclick={join} disabled={!canJoin} class="btn btn-secondary px-5">Join</button>
			</div>
			{#if error}
				<p class="mt-2 text-sm text-danger" role="alert" data-testid="join-error">
					{error}
				</p>
			{/if}
		</section>
	</div>

	<footer
		class="mx-auto flex max-w-4xl flex-wrap justify-center gap-x-6 gap-y-1 text-xs text-faint"
	>
		<span>No accounts</span>
		<span>No uploads</span>
		<span>Peer to peer, straight from the host's disk</span>
	</footer>
</main>

<style>
	/* The house lights are down and the screen is the one lit thing in the room. */
	.screen {
		background:
			radial-gradient(ellipse 70% 80% at 50% 0%, rgb(var(--amber) / 0.1), transparent 70%),
			rgb(var(--panel));
		box-shadow:
			0 40px 80px -40px rgb(var(--amber) / 0.18),
			0 24px 60px -24px rgb(0 0 0 / 0.8);
	}
</style>
