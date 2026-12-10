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
	 * The screen for a room with no video on it - mostly a guest's, and every
	 * dead end either end can reach.
	 *
	 * The waits are indistinguishable from the outside - all of them are
	 * "nothing is happening yet" - but they call for completely different
	 * actions: keep waiting, go get the right link, or leave. Naming which one
	 * you are in is the whole job of this screen. Which one that is, and the
	 * order they outrank each other in, is `roomPhase` in room/phase.ts; the
	 * sentences for each are here.
	 */

	let {
		phase,
		code,
		/** Where this page was loaded from, for the `insecure` phase to name. */
		address = '',
		hostName = '',
		/** Per-strategy diagnostics from a RendezvousError: `failed`, `unreachable` or `unopened`. */
		attempts = [] as readonly string[],
		/** What `unreachable` actually observed, which decides what to advise. */
		cause = 'timeout' as UnreachableCause,
		/** The host's probe verdict, for a `rejected` phase. */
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
		/**
		 * The other guests waiting alongside the reader, by name - the host and the
		 * reader both excluded. Only the host can say (see `Roster` in
		 * protocol/control), and only on the phases where there is a room to be in.
		 */
		others?: readonly string[];
		onRetry: () => void;
		/** What the room calls the reader; omitted where there is no room. */
		name?: string;
		onRename?: (name: string) => void;
	} = $props();

	/**
	 * Only where the reader is actually in a room. `failed`, `invalid` and
	 * `unopened` never reached one and `ended` no longer has one, so on those
	 * screens a name is a fact about nobody - and the only thing they are for is
	 * getting the reader out.
	 *
	 * This is the guest's counterpart of the host's invite panel: the wait for the
	 * host to pick a film is exactly the spare moment naming yourself needs, and
	 * doing it here means the host reads your name on the presence line they are
	 * watching rather than a number.
	 */
	const canBeNamed = $derived(
		!!onRename && (phase === 'searching' || phase === 'found' || phase === 'rejected')
	);

	/**
	 * Only the two phases where the reader is actually in a room with other
	 * people in it. `searching` has not found the host yet, so there is no roster
	 * to have been told; the dead ends have no room left to report on.
	 *
	 * The host has read this same fact by name since the invite panel - "Guest 640
	 * and Guest 528 are here" - while a guest waiting beside those very people had
	 * a screen that mentioned only the host. It is the half of the room the guest
	 * came for, and the wait is when it matters most: it is the difference between
	 * a party assembling and sitting alone wondering whether to bother.
	 */
	/**
	 * A wait that resolves into a film is shown as the screen the film will play
	 * on, dark and waiting; a dead end is a card with a way out.
	 */
	const waiting = $derived(
		phase === 'searching' ||
			phase === 'found' ||
			phase === 'rejected' ||
			phase === 'opening' ||
			phase === 'hostless'
	);

	const showOthers = $derived((phase === 'found' || phase === 'rejected') && others.length > 0);
</script>

<section
	class="w-full text-center {waiting
		? 'flex max-w-6xl flex-col items-center justify-center rounded-xl border border-line bg-black/50 px-6 py-14 sm:aspect-video sm:max-h-[calc(100dvh-6rem)]'
		: 'mt-6 max-w-md rounded-2xl border border-line bg-panel p-8 shadow-[0_24px_60px_-24px_rgb(0_0_0/0.7)] sm:mt-16'}"
	data-testid="waiting-room"
	data-phase={phase}
>
	{#if phase === 'searching' || phase === 'found' || phase === 'rejected' || phase === 'opening' || phase === 'hostless'}
		<!--
			The spinner is the only thing on this screen that distinguishes "working
			on it" from "hung". Rendezvous walks a ladder of public relays at ten
			seconds a rung, so this can honestly sit here for twenty seconds.

			`rejected` keeps it because it is a wait like the others and resolves on
			its own the moment the host picks again - without it the screen reads as
			a dead end, and the guest leaves a room that is about to start.
		-->
		<div
			class="mx-auto mb-6 h-8 w-8 animate-spin rounded-full border-[3px] border-line border-t-amber motion-reduce:[animation-duration:2.4s]"
			role="status"
			aria-label="Loading"
		></div>
	{/if}

	{#if phase === 'opening'}
		<!--
			The host's `searching`, and pointedly the one wait on this screen that
			does NOT name the code. Every other phase leads with it; this one cannot,
			because the code is not settled yet. We draw it ourselves and only find
			out whether it is free by announcing it and seeing whether a rival host
			answers - so until that check clears it is a guess, and a collision
			replaces it with a different one.

			That guess used to be the largest thing on screen, 2xl mono under a "Room"
			label, over an otherwise empty page. Explaining where the code went is the
			last line's job: a host who was looking at one and now is not would
			otherwise assume this is broken.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Opening your room
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Announcing it through a relay so your friends can find it. This usually takes a few seconds.
		</p>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Your room code and invite link appear as soon as it's live.
		</p>
	{:else if phase === 'searching'}
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			Looking for room {code}
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Finding the host through a relay. This usually takes a few seconds.
		</p>
	{:else if phase === 'found'}
		<!--
			Reached the instant the host says hello, which is well before there is
			anything to play. Saying so is the difference between a guest who waits
			and one who assumes the code was wrong and re-types it.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			You're in
		</h2>
		<p class="mx-auto mt-2 max-w-[22rem] text-sm text-mute">
			Connected to {hostName || 'the host'}. The video starts as soon as they pick one.
		</p>
	{:else if phase === 'rejected'}
		<!--
			The host's file was rejected. This used to reach the guest as the host's
			own verdict in a red banner - "The audio track is AC-3 and this browser
			cannot decode it" - which reads, to a guest, as an accusation against
			the browser they are sitting in front of and something they should go
			fix. It is neither: it is the host's file, on the host's machine, and
			the only person who can act is the host. So the fact stays, the blame
			moves, and the detail goes behind a disclosure like every other
			diagnostic on this screen.
		-->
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
			The room answered, so everything `failed` advises is wrong here: the
			code is right and someone is there. What did not happen is a connection,
			and `cause` is how much is actually known about why (see
			UnreachableCause). An observed ICE failure is two networks that will not
			let a direct connection through - the one thing this app has no server
			to fall back on, since it would have to carry the whole film. A deadline
			that ran out is usually the same, but is also what a host who closed the
			page a moment after answering looks like, so it is said with the
			hedge it deserves rather than sending someone to switch networks.

			Said about the two networks rather than about the reader's: either end
			can be the one behind the strict NAT, and nothing here can tell which.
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
		<!--
			Found people, found no host. Still searching - the spinner stays, since a
			host reopening their link is met within seconds - but the wait is named,
			because "Looking for room X" over a room that has already answered was a
			spinner with no end and no account of itself.
		-->
		<h2 class="text-xl font-semibold tracking-tight text-balance" data-testid="waiting-title">
			No host in room {code}
		</h2>
		<p class="mx-auto mt-2 max-w-[24rem] text-sm text-mute">
			Someone is in this room, but the host isn't. A room only plays while its host has the page
			open, so they may have closed it. Ask them to open their invite link again - you'll connect as
			soon as they do.
		</p>
	{:else if phase === 'nokey'}
		<!--
			The sibling of `invalid`. The code names a room, but the link has lost
			the key that opens it, so nothing is attempted: without the key no
			connection can be made, and a search would end in `failed` and send the
			reader to check a code that is right.
		-->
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
			The host's half of `failed`, and deliberately not worded as it. "No one
			is hosting" is the wrong sentence for the person who was trying to be
			the host: nobody failed to show up, the announce never went out, and
			there is no code to re-check because we drew it ourselves.

			The cause is not claimed outright. A relay that would not answer is what
			this almost always is, but an occupancy collision throws the same error
			with the same emptiness on screen, and the details below say which.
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
			Nothing was looked for, like `invalid`, and for a reason the reader
			cannot see: the address works, the page loads, and everything on it
			looks ready. It is the browser that refuses, silently, to let a page
			served over plain http from another machine use the encryption the
			connection is made with.

			It names the address because the address is the whole problem, and it
			names both ways out because which one applies depends on what the
			reader was doing: trying the app out across two of their own computers
			(use the https site on both), or sitting at the one that serves it
			(use localhost there).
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
		<!--
			A truncated or mistyped link. Deliberately not phrased as "no one is
			hosting": nothing was looked for, and telling someone their room is
			empty when their link is broken sends them to ask the host to reopen a
			room that is already open.
		-->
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

	<!--
		Under the copy that names the host, not folded into it: "Connected to Alice"
		is what proves the code was right, and this is a separate fact that arrives
		on its own clock as people turn up.
	-->
	{#if showOthers}
		<div class="mt-3 flex justify-center">
			<Presence names={others} reader="guest-waiting" testid="waiting-others" />
		</div>
	{/if}

	{#if phase === 'failed' || phase === 'unreachable' || phase === 'hostless' || phase === 'ended' || phase === 'invalid' || phase === 'nokey' || phase === 'unopened'}
		<!--
			Every dead end used to be a line of text and nothing else: the only way
			out was editing the URL. `failed` gets a retry because a host who is
			merely slow to open the room makes it succeed on the second press, and
			`unopened` because the relay that would not answer is not the same relay
			a second attempt reaches. `invalid` gets none - the same broken code
			cannot start working, so the button would be a lie.
		-->
		<div class="mt-7 flex justify-center gap-3">
			{#if phase === 'failed' || phase === 'unreachable' || phase === 'hostless' || phase === 'unopened'}
				<button onclick={onRetry} class="btn btn-primary" data-testid="retry">Try again</button>
			{/if}
			<a href={resolve('/')} class="btn btn-secondary" data-testid="go-home">Back to start</a>
		</div>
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
			<!--
				Attributed, because the probe writes for the host: "this browser
				cannot decode it" means the host's browser, and unattributed in front
				of a guest it names the wrong machine.
			-->
			<p class="mt-2 text-xs text-mute">What the host's browser found in the file:</p>
			<div class="mt-1 text-xs break-words">
				<FaultNotice fault={reason} tone="note" testid="reject-reason" />
			</div>
		</details>
	{/if}

	{#if (phase === 'failed' || phase === 'unreachable' || phase === 'unopened') && attempts.length}
		<!--
			The relay-by-relay diagnostic used to BE the error message a guest read,
			and the whole of what a host read. It is worth keeping for a bug report
			and worth hiding from someone who just wants to watch a film.
		-->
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
</section>
