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

	/** What was pasted, verbatim, so the reader can see and fix it. */
	let link = $state('');
	let error = $state('');

	/**
	 * The room the pasted link names, or null. A link is the only way in: the
	 * room's key (codes.ts) is sixteen characters nobody should be typing, and
	 * the code alone has not opened a room since the key existed. So the box
	 * takes a link and reads the room out of it, rather than taking a code and
	 * mangling a pasted link into six valid-looking letters of one.
	 */
	const room = $derived<RoomRef | null>(roomFromLink(link));
	const canJoin = $derived(room !== null);

	/**
	 * A valid `?s=` on this page rides along to the room, as `&s=...` or
	 * `?s=...` per what precedes it. The room page is where the strategy is
	 * read, and this page sits in front of it: without the forward, opening the
	 * app with a strategy pinned (the e2e suite pinning `local`, or someone
	 * reproducing a relay bug with `nostr`) would shed it on the first click.
	 * Validated rather than passed through, so a garbage value dies here
	 * instead of riding into every URL the room mints.
	 */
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
		// The path IS resolved. The rule only recognises a bare resolve() call and
		// cannot see through appending a query string to one.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		goto(`${path}${strategyCarry(false)}${roomHash(room.secret)}`);
	}

	/** Why a pasted string is not a link into a room, said so the reader can fix it. */
	function describe(input: string): string {
		if (!input.trim()) return 'Paste the invite link the host sent you.';
		if (linkLacksKey(input)) {
			return "That link has lost its key - the part after '#'. Ask the host to copy the whole link again.";
		}
		return 'That is not an invite link. Check you copied the whole thing.';
	}

	function createRoom() {
		// `create` is what distinguishes hosting from joining. The share link the
		// host copies never carries it, so a guest opening that link can never
		// race the host for the same code. It has to survive a reload, so it is a
		// query param rather than navigation state: a host who refreshes must
		// still be the host, or the room dies under them.
		const path = resolve('/room/[id]', { id: generateRoomCode() });
		// The key is minted here with the code, so the host's very first URL
		// carries it and a reload keeps it (codes.ts).
		// The path IS resolved. The rule only recognises a bare resolve() call and
		// cannot see through appending a query string to one.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		goto(`${path}?create=1${strategyCarry(true)}${roomHash(generateRoomSecret())}`);
	}

	/**
	 * Said as the reader types, not only on Join: a link that lost its ending
	 * to a chat client looks complete, and the difference between "not a link"
	 * and "a link missing its key" is the difference between re-copying and
	 * asking the host for it.
	 */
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
		<!--
			The screen before the film: the one thing in a dark room that is lit.
			Hosting is the action a first-time visitor is here for, so it is the only
			action on it; joining needs a link they can only have been given, and
			sits below at lower weight.
		-->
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
			<!-- Belongs against the field it is about, not at the foot of the page. -->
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
