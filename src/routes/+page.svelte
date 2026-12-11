<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import {
		generateRoomCode,
		generateRoomSecret,
		isValidRoomCode,
		linkLacksKey,
		parseRoomCode,
		roomFromLink,
		roomHash,
		type RoomRef
	} from '$lib/rendezvous/codes';
	import { roomQuery, strategyFromLink, strategyFromParams } from '$lib/rendezvous/room';
	import type { StrategyName } from '$lib/rendezvous/transport';
	import { DESCRIPTION } from '$lib/copy';

	let link = $state('');
	let error = $state('');

	/** The room the pasted link names, or null. The code alone cannot open a room: the link carries its key. */
	const room = $derived<RoomRef | null>(roomFromLink(link));
	const canJoin = $derived(room !== null);

	/**
	 * Goes to a room at the same address its invite has (hooks.ts), so a room has
	 * one address however it was entered. The strategy is the pasted link's, else
	 * a valid `?s=` on this page; the key rides in the fragment.
	 */
	function enter(ref: RoomRef, opts: { create?: boolean; strategy?: StrategyName } = {}) {
		const strategy = opts.strategy ?? strategyFromParams(page.url.searchParams);
		const query = roomQuery(ref.code, { create: opts.create, strategy });
		// The path is resolved; the rule cannot see through the appended query string.
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		goto(`${resolve('/')}${query}${roomHash(ref.secret)}`);
	}

	function join() {
		if (!room) {
			error = describe(link);
			return;
		}
		enter(room, { strategy: strategyFromLink(link) });
	}

	function describe(input: string): string {
		if (!input.trim()) return 'Paste the invite link the host sent you.';
		// The header shows the code, so people pass it on. It cannot open a room on its own.
		const bare = parseRoomCode(input.trim());
		if (bare && isValidRoomCode(bare)) {
			return "A room code on its own can't open a room: the key is only in the invite link. Ask the host to send the link.";
		}
		if (linkLacksKey(input)) {
			return "That link has lost its key - the part after '#'. Ask the host to copy the whole link again.";
		}
		return 'That is not an invite link. Check you copied the whole thing.';
	}

	function createRoom() {
		// `create` marks the host. It is a query param so it survives a reload,
		// and the share link never carries it. The key is minted with the code so
		// the host's first URL already has it.
		enter({ code: generateRoomCode(), secret: generateRoomSecret() }, { create: true });
	}

	function onInput() {
		error = link.trim() && !room ? describe(link) : '';
	}
</script>

<svelte:head>
	<!-- The description is in app.html, where a crawler that runs no script can read it. -->
	<title>SyncStream</title>
</svelte:head>

<main class="flex min-h-dvh flex-col px-5 py-6 sm:px-8">
	<div class="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-8 py-8">
		<!-- The lit screen in a dark room. Hosting is the one action on it. -->
		<section
			class="screen relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-line px-6 py-16 text-center sm:aspect-[2.2/1] sm:py-10"
		>
			<h1 class="text-5xl font-extrabold tracking-[-0.035em] sm:text-6xl">SyncStream</h1>
			<p class="mt-4 max-w-md text-lg text-balance text-mute">
				{DESCRIPTION}
			</p>
			<button class="btn btn-primary mt-8 px-7 py-3 text-base" onclick={createRoom}>
				Create room
			</button>
			<p class="mt-3 max-w-sm text-sm text-balance text-mute">
				Then pick a video and send the invite link. Keep this tab open while you watch: the film
				streams from your computer.
			</p>
		</section>

		<section class="mx-auto w-full max-w-xl">
			<label for="invite-link" class="label block">Have an invite link? Paste it here.</label>
			<div class="mt-2 flex gap-2">
				<input
					id="invite-link"
					bind:value={link}
					oninput={onInput}
					onkeydown={(e) => e.key === 'Enter' && join()}
					placeholder="https://…/?room=K7M4PQ#k=…"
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

		<!-- The reasons to trust it, next to the moment of trusting it, not in a legal footer. -->
		<ul
			class="mx-auto flex max-w-xl flex-wrap justify-center gap-x-6 gap-y-2 text-sm text-mute"
			aria-label="How it works"
		>
			<li class="flex items-center gap-2">
				<span class="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true"></span>No accounts
			</li>
			<li class="flex items-center gap-2">
				<span class="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true"></span>No uploads
			</li>
			<li class="flex items-center gap-2">
				<span class="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true"></span>Peer to peer,
				straight from the host's disk
			</li>
		</ul>
	</div>
</main>

<style>
	/*
	 * Night at the drive-in: the screen is the one lit thing on the lot. A cool
	 * projector wash from the top edge on the brightest navy we have, its light
	 * spilling onto the dark around it, and the warm lot lamps low at its foot.
	 */
	.screen {
		background:
			radial-gradient(ellipse 80% 95% at 50% -10%, rgb(var(--ink) / 0.14), transparent 70%),
			linear-gradient(rgb(var(--band-hi)), rgb(var(--band)));
		border-color: rgb(var(--ink) / 0.16);
		box-shadow:
			0 0 0 1px rgb(0 0 0 / 0.4),
			0 0 120px -20px rgb(var(--band-hi) / 0.9),
			0 60px 90px -50px rgb(var(--accent) / 0.35);
	}
	main {
		background: radial-gradient(
			ellipse 70% 60% at 50% 40%,
			rgb(var(--rail)),
			rgb(var(--ground)) 70%
		);
	}
</style>
