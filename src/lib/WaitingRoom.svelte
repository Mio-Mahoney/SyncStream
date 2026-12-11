<script lang="ts">
	import { CODE_LENGTH } from '$lib/rendezvous/codes';
	import type { Phase } from '$lib/room/phase';
	import type { UnreachableCause } from '$lib/rendezvous/room';
	import type { Fault } from '$lib/protocol/control';
	import FaultNotice from '$lib/FaultNotice.svelte';
	import DeadEndActions from '$lib/DeadEndActions.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import Presence from '$lib/Presence.svelte';
	import StatusCard from '$lib/StatusCard.svelte';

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
		onRename,
		film = ''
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
		/** A host's film, already chosen, that goes on as soon as the room opens. */
		film?: string;
	} = $props();

	/** Only while the reader is joining or in a room. The dead ends have no room to be named in. */
	const canBeNamed = $derived(
		!!onRename && (phase === 'searching' || phase === 'found' || phase === 'rejected')
	);

	/** A wait that resolves into a film is drawn as its screen; a dead end is a card with a way out. */
	const waiting = $derived(
		phase === 'searching' ||
			phase === 'found' ||
			phase === 'rejected' ||
			phase === 'opening' ||
			phase === 'hostless'
	);

	/** `searching` has not found the host yet, so it has no roster. */
	const showOthers = $derived((phase === 'found' || phase === 'rejected') && others.length > 0);
</script>

<StatusCard variant={waiting ? 'screen' : 'card'} data-testid="waiting-room" data-phase={phase}>
	{#if phase === 'searching' || phase === 'found' || phase === 'rejected' || phase === 'opening' || phase === 'hostless'}
		<!-- `rejected` is a wait too: it resolves on its own when the host picks again. -->
		<div
			class="mx-auto mb-6 h-8 w-8 animate-spin rounded-full border-[3px] border-line border-t-accent motion-reduce:[animation-duration:2.4s]"
			role="status"
			aria-label="Loading"
		></div>
	{/if}

	{#if phase === 'opening'}
		<!-- No code shown: it is only settled once the announce finds no rival host. -->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Opening your room
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Announcing it through a relay so your friends can find it. This usually takes a few seconds.
		</p>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			{#if film}
				Then <span class="font-medium text-ink" data-testid="opening-film">{film}</span> goes on, and
				your invite link appears beside it.
			{:else}
				Your room code and invite link appear as soon as it's live.
			{/if}
		</p>
	{:else if phase === 'searching'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Looking for room {code}
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Finding the host through a relay. This usually takes a few seconds.
		</p>
	{:else if phase === 'found'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			You're in
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Connected to {hostName || 'the host'}. The video starts as soon as they pick one.
		</p>
	{:else if phase === 'rejected'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			That video won't play
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			{hostName || 'The host'} picked a video this app can't play, so nothing has started. They can pick
			another one - you'll stay in the room, and it will start on its own.
		</p>
	{:else if phase === 'failed'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			No one is hosting room {code}
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			A room only exists while its host has the page open. Check the code, or ask them to send the
			invite link again.
		</p>
	{:else if phase === 'unreachable'}
		<!--
			The room answered but no connection opened. A timeout, unlike an observed
			ICE failure, can also be a host who closed the page just after answering.
			Either end can be the one behind a strict NAT; nothing here can tell which.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Couldn't connect to room {code}
		</h2>
		{#if cause === 'ice-failed'}
			<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute" data-cause={cause}>
				The room is open and someone in it answered, but your two networks wouldn't let a direct
				connection through. A VPN, a phone hotspot, or an office or campus network is usually why.
				Switching networks at either end often fixes it.
			</p>
		{:else}
			<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute" data-cause={cause}>
				The room is open and someone in it answered, but the connection never finished opening. That
				is usually two networks that won't let a direct connection through (a VPN, a hotspot, an
				office network), and sometimes a host who closed the page a moment ago. Try again; if it
				keeps happening, switching networks at either end often fixes it.
			</p>
		{/if}
	{:else if phase === 'hostless'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			No host in room {code}
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			Someone is in this room, but the host isn't. A room only plays while its host has the page
			open, so they may have closed it. Ask them to open their invite link again - you'll connect as
			soon as they do.
		</p>
	{:else if phase === 'nokey'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			That link is missing its key
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			An invite link ends in a key (the part after <code>#</code>), and this one doesn't, so the
			room can't let you in. Links sometimes lose their ending when pasted. Ask the host to copy the
			link again and send the whole thing.
		</p>
	{:else if phase === 'unopened'}
		<!--
			The host's `failed`. Usually a relay that would not answer, but an occupancy
			collision throws the same error; the details below say which.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Couldn't open the room
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			A room has to be announced through a public relay before anyone can join it, and that didn't
			get through. Relays come and go, so trying again often works.
		</p>
	{:else if phase === 'insecure'}
		<!--
			Nothing is attempted: on a page served over plain http from another machine
			the browser silently withholds the encryption the connection is made with.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			This address can't connect
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			Browsers only allow the encryption a watch party runs on over https, or on the computer
			serving the page. This one was opened over plain http{address ? ` at ${address}` : ''}, so it
			can't reach anyone.
		</p>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			Open the site at its https address instead, on every computer that is joining.
		</p>
	{:else if phase === 'invalid'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			That link isn't a room
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			Room codes are {CODE_LENGTH} characters, letters and numbers. The one in this address isn't, so
			the link was probably cut short somewhere. Ask the host to send it again.
		</p>
	{:else}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			The watch party is over
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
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
		<DeadEndActions
			retry={phase === 'failed' ||
			phase === 'unreachable' ||
			phase === 'hostless' ||
			phase === 'unopened'
				? { label: 'Try again', testid: 'retry', onclick: onRetry }
				: undefined}
		/>
	{/if}

	{#if canBeNamed && onRename}
		<div class="mt-6 flex justify-center border-t border-line pt-5">
			<NameTag {name} {onRename} testid="guest-name" />
		</div>
	{/if}

	{#if phase === 'rejected' && reason}
		<details class="mt-6 text-left">
			<summary class="cursor-pointer text-center text-xs font-medium text-faint hover:text-mute">
				Why it won't play
			</summary>
			<!-- Attributed because the probe writes for the host: its "this browser" is the host's. -->
			<p class="mt-2 text-xs text-mute">What the host's browser found in the file:</p>
			<div class="mt-1 text-xs break-words">
				<FaultNotice fault={reason} tone="note" testid="reject-reason" />
			</div>
		</details>
	{/if}

	{#if (phase === 'failed' || phase === 'unreachable' || phase === 'unopened') && attempts.length}
		<details class="mt-6 text-left">
			<summary class="cursor-pointer text-center text-xs font-medium text-faint hover:text-mute">
				Connection details
			</summary>
			<ul class="mt-2 space-y-1 font-mono text-xs break-words text-mute">
				{#each attempts as attempt (attempt)}
					<li>{attempt}</li>
				{/each}
			</ul>
		</details>
	{/if}
</StatusCard>
