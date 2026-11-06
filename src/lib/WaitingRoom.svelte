<script lang="ts">
	import { resolve } from '$app/paths';
	import { CODE_LENGTH } from '$lib/rendezvous/codes';
	import type { Phase } from '$lib/room/phase';
	import type { UnreachableCause } from '$lib/rendezvous/room';
	import type { Fault } from '$lib/protocol/control';
	import FaultNotice from '$lib/FaultNotice.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import Presence from '$lib/Presence.svelte';

	/**
	 * The screen for a room with no video on it: every wait and dead end, for guest
	 * and host. `roomPhase` in room/phase.ts picks the phase; the wording is here.
	 */

	let {
		phase,
		code,
		/** Where this page was loaded from, for the `insecure` phase to name. */
		address = '',
		hostName = '',
		/** Per-strategy diagnostics from a RendezvousError. */
		attempts = [] as readonly string[],
		/** What `unreachable` observed, which decides the advice. */
		cause = 'timeout' as UnreachableCause,
		/** The host's probe verdict, for the `rejected` phase. */
		reason = null as Fault | null,
		others = [] as readonly string[],
		onRetry,
		name = '',
		onRename
	}: {
		phase: Phase;
		code: string;
		address?: string;
		hostName?: string;
		attempts?: readonly string[];
		cause?: UnreachableCause;
		reason?: Fault | null;
		/** The other guests waiting, by name, without the host or the reader. Sent by the host. */
		others?: readonly string[];
		onRetry: () => void;
		/** What the room calls the reader; omitted where there is no room. */
		name?: string;
		onRename?: (name: string) => void;
	} = $props();

	/** Only while the reader is joining or in a room. The dead ends have no room to be named in. */
	const canBeNamed = $derived(
		!!onRename && (phase === 'searching' || phase === 'found' || phase === 'rejected')
	);

	/** `searching` has not found the host yet, so it has no roster. */
	const showOthers = $derived((phase === 'found' || phase === 'rejected') && others.length > 0);
</script>

<section
	class="mt-12 w-full max-w-md rounded-xl border border-moonstone-200 bg-white/70 p-8 text-center"
	data-testid="waiting-room"
	data-phase={phase}
>
	{#if phase === 'searching' || phase === 'found' || phase === 'rejected' || phase === 'opening' || phase === 'hostless'}
		<!-- `rejected` is a wait too: it resolves on its own when the host picks again. -->
		<div
			class="mx-auto mb-5 h-8 w-8 animate-spin rounded-full border-[3px] border-moonstone-200 border-t-tangerine-500"
			role="status"
			aria-label="Loading"
		></div>
	{/if}

	{#if phase === 'opening'}
		<!-- No code shown: it is only settled once the announce finds no rival host. -->
		<h2 class="text-lg font-medium" data-testid="waiting-title">Opening your room</h2>
		<p class="mx-auto mt-2 max-w-[18rem] text-sm text-moonstone-800">
			Announcing it through a relay so your friends can find it. This usually takes a few seconds.
		</p>
		<p class="mx-auto mt-2 max-w-[18rem] text-sm text-moonstone-800">
			Your room code and invite link appear as soon as it's live.
		</p>
	{:else if phase === 'searching'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">Looking for room {code}</h2>
		<p class="mx-auto mt-2 max-w-[18rem] text-sm text-moonstone-800">
			Finding the host through a relay. This usually takes a few seconds.
		</p>
	{:else if phase === 'found'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">You're in</h2>
		<p class="mx-auto mt-2 max-w-[18rem] text-sm text-moonstone-800">
			Connected to {hostName || 'the host'}. The video starts as soon as they pick one.
		</p>
	{:else if phase === 'rejected'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">That video won't play</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			{hostName || 'The host'} picked a video this app can't play, so nothing has started. They can pick
			another one - you'll stay in the room, and it will start on its own.
		</p>
	{:else if phase === 'failed'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">No one is hosting room {code}</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			A room only exists while its host has the page open. Check the code, or ask them to send the
			invite link again.
		</p>
	{:else if phase === 'unreachable'}
		<!--
			The room answered but no connection opened. A timeout, unlike an observed
			ICE failure, can also be a host who closed the page just after answering.
			Either end can be the one behind a strict NAT; nothing here can tell which.
		-->
		<h2 class="text-lg font-medium" data-testid="waiting-title">
			Couldn't connect to room {code}
		</h2>
		{#if cause === 'ice-failed'}
			<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800" data-cause={cause}>
				The room is open and someone in it answered, but your two networks wouldn't let a direct
				connection through. A VPN, a phone hotspot, or an office or campus network is usually why.
				Switching networks at either end often fixes it.
			</p>
		{:else}
			<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800" data-cause={cause}>
				The room is open and someone in it answered, but the connection never finished opening. That
				is usually two networks that won't let a direct connection through (a VPN, a hotspot, an
				office network), and sometimes a host who closed the page a moment ago. Try again; if it
				keeps happening, switching networks at either end often fixes it.
			</p>
		{/if}
	{:else if phase === 'hostless'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">No host in room {code}</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			Someone is in this room, but the host isn't. A room only plays while its host has the page
			open, so they may have closed it. Ask them to open their invite link again - you'll connect as
			soon as they do.
		</p>
	{:else if phase === 'nokey'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">That link is missing its key</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			An invite link ends in a key (the part after <code>#</code>), and this one doesn't, so the
			room can't let you in. Links sometimes lose their ending when pasted. Ask the host to copy the
			link again and send the whole thing.
		</p>
	{:else if phase === 'unopened'}
		<!--
			The host's `failed`. Usually a relay that would not answer, but an occupancy
			collision throws the same error; the details below say which.
		-->
		<h2 class="text-lg font-medium" data-testid="waiting-title">Couldn't open the room</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			A room has to be announced through a public relay before anyone can join it, and that didn't
			get through. Relays come and go, so trying again often works.
		</p>
	{:else if phase === 'insecure'}
		<!--
			Nothing is attempted: on a page served over plain http from another machine
			the browser silently withholds the encryption the connection is made with.
		-->
		<h2 class="text-lg font-medium" data-testid="waiting-title">This address can't connect</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			Browsers only allow the encryption a watch party runs on over https, or on the computer
			serving the page. This one was opened over plain http{address ? ` at ${address}` : ''}, so it
			can't reach anyone.
		</p>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			Open the site at its https address instead, on every computer that is joining.
		</p>
	{:else if phase === 'invalid'}
		<h2 class="text-lg font-medium" data-testid="waiting-title">That link isn't a room</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			Room codes are {CODE_LENGTH} characters, letters and numbers. The one in this address isn't, so
			the link was probably cut short somewhere. Ask the host to send it again.
		</p>
	{:else}
		<h2 class="text-lg font-medium" data-testid="waiting-title">The watch party is over</h2>
		<p class="mx-auto mt-2 max-w-[20rem] text-sm text-moonstone-800">
			The host closed the room. The video was streaming from their computer, so there is nothing
			left to play.
		</p>
	{/if}

	{#if showOthers}
		<div class="mt-3 flex justify-center">
			<Presence names={others} reader="guest-waiting" testid="waiting-others" />
		</div>
	{/if}

	{#if phase === 'failed' || phase === 'unreachable' || phase === 'hostless' || phase === 'ended' || phase === 'invalid' || phase === 'nokey' || phase === 'unopened'}
		<!-- Retry only where a second attempt can differ: a slow host, a different relay. -->
		<div class="mt-6 flex justify-center gap-3">
			{#if phase === 'failed' || phase === 'unreachable' || phase === 'hostless' || phase === 'unopened'}
				<button
					onclick={onRetry}
					class="rounded border border-tangerine-600 bg-tangerine-400 px-4 py-2 transition hover:bg-tangerine-500 active:bg-tangerine-600"
					data-testid="retry">Try again</button
				>
			{/if}
			<a
				href={resolve('/')}
				class="rounded border bg-moonstone-100 px-4 py-2 transition hover:bg-moonstone-200 active:bg-moonstone-300"
				data-testid="go-home">Back to start</a
			>
		</div>
	{/if}

	{#if canBeNamed && onRename}
		<div class="mt-6 flex justify-center border-t border-moonstone-100 pt-4">
			<NameTag {name} {onRename} testid="guest-name" />
		</div>
	{/if}

	{#if phase === 'rejected' && reason}
		<details class="mt-6 text-left">
			<summary class="cursor-pointer text-center text-xs text-moonstone-700">
				Why it won't play
			</summary>
			<!-- Attributed because the probe writes for the host: its "this browser" is the host's. -->
			<p class="mt-2 text-xs text-moonstone-700">What the host's browser found in the file:</p>
			<div class="mt-1 text-xs break-words">
				<FaultNotice fault={reason} tone="note" testid="reject-reason" />
			</div>
		</details>
	{/if}

	{#if (phase === 'failed' || phase === 'unreachable' || phase === 'unopened') && attempts.length}
		<details class="mt-6 text-left">
			<summary class="cursor-pointer text-center text-xs text-moonstone-700">
				Connection details
			</summary>
			<ul class="mt-2 space-y-1 font-mono text-xs break-words text-moonstone-700">
				{#each attempts as attempt (attempt)}
					<li>{attempt}</li>
				{/each}
			</ul>
		</details>
	{/if}
</section>
