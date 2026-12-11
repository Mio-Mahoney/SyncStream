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
	import FilePicker from '$lib/FilePicker.svelte';
	import { stashFilm, type PendingFilm } from '$lib/pending';
	import type { Fault } from '$lib/protocol/control';
	import { parseLink } from '$lib/media/remote';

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
		if (!linkLacksKey(input) && looksLikeVideo(input)) {
			return 'That is a link to a video, not an invite. Paste it in the box above to start a room with it.';
		}
		if (linkLacksKey(input)) {
			return "That link has lost its key - the part after '#'. Ask the host to copy the whole link again.";
		}
		return 'That is not an invite link. Check you copied the whole thing.';
	}

	function looksLikeVideo(input: string): boolean {
		try {
			return /\.(mp4|m4v|mkv|webm|mov|m3u8)$/i.test(
				new URL(parseLink(input, 'https:').url).pathname
			);
		} catch {
			return false;
		}
	}

	function createRoom() {
		// `create` marks the host. It is a query param so it survives a reload,
		// and the share link never carries it. The key is minted with the code so
		// the host's first URL already has it.
		enter({ code: generateRoomCode(), secret: generateRoomSecret() }, { create: true });
	}

	/** Why the last film offered here was refused before any room was made, or null. */
	let rejected = $state<Fault | null>(null);

	/** One gesture: the film is put on and the room it plays in is opened for it. */
	function startWith(film: PendingFilm) {
		rejected = null;
		stashFilm(film);
		createRoom();
	}

	/** An invite link pasted where a video link goes is still someone's way in. */
	function joinIfInvite(text: string): boolean {
		const ref = roomFromLink(text);
		if (!ref) return false;
		enter(ref, { strategy: strategyFromLink(text) });
		return true;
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
	<div class="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-7 py-6">
		<header class="text-center">
			<h1 class="text-4xl font-extrabold tracking-[-0.035em] sm:text-5xl">SyncStream</h1>
			<p class="mx-auto mt-3 max-w-md text-lg text-balance text-mute">{DESCRIPTION}</p>
		</header>

		<!--
			The lit screen in a dark lot, and the way in: putting a film on it is
			what opens the room. The film rides along in memory to the room page.
		-->
		<section aria-label="Start a room">
			<FilePicker
				lit
				heading="Choose a video to start a room"
				onFile={(file) => startWith({ kind: 'file', file })}
				onLink={(l) => startWith({ kind: 'link', link: l })}
				onReject={(fault) => (rejected = fault)}
				{rejected}
				intercept={joinIfInvite}
			/>
		</section>
		<p class="-mt-3 text-center text-sm text-balance text-mute">
			You'll get an invite link to send. Keep this tab open while you watch: the film streams from
			your computer.
		</p>

		<div class="mx-auto grid w-full max-w-3xl gap-6 border-t border-line pt-6 sm:grid-cols-2">
			<section>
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
			<section>
				<h2 class="label">Want to send the invite first?</h2>
				<p class="mt-2 text-sm text-mute">
					Open an empty room, share the link, and pick the video while people arrive.
				</p>
				<button class="btn btn-secondary mt-3" onclick={createRoom}>Create room</button>
			</section>
		</div>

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
	/* The dark lot around the screen, a shade lighter where its light falls. */
	main {
		background: radial-gradient(
			ellipse 70% 60% at 50% 40%,
			rgb(var(--rail)),
			rgb(var(--ground)) 70%
		);
	}
</style>
