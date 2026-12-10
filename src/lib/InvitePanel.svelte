<script lang="ts">
	/**
	 * The host's half of the wait, and the counterpart to WaitingRoom.
	 *
	 * A host who has just opened a room is doing two things at once: finding a
	 * file, and getting people in. The picker speaks for the first. Nothing spoke
	 * for the second - the invite was a small button in the far corner, and the
	 * arrivals it was supposed to produce were invisible until playback started,
	 * so a host waiting for friends had no way to tell whether to keep waiting or
	 * start without them.
	 *
	 * Once the film starts this gives way to HostBar, which carries the same two
	 * facts at the weight they deserve by then.
	 */

	import CopyLink from '$lib/CopyLink.svelte';
	import NameTag from '$lib/NameTag.svelte';
	import Presence from '$lib/Presence.svelte';

	let {
		shareUrl,
		guests,
		name,
		onRename
	}: {
		shareUrl: string;
		guests: readonly { peerId: string; name: string }[];
		/** What the room calls the host - "Host" until they say otherwise. */
		name: string;
		onRename: (name: string) => void;
	} = $props();
</script>

<div class="flex flex-col gap-6" data-testid="invite-panel">
	<section class="flex flex-col gap-3">
		<h2 class="text-lg font-semibold tracking-tight">Invite people</h2>
		<p class="text-sm text-mute">
			Send this link. It opens the room straight away, and it works now, so people can arrive while
			you pick a video.
		</p>
		<CopyLink {shareUrl} />
	</section>

	<!--
	Beside the arrivals, because it is the same subject read from the other end:
	this is who they will see when they get here, and that is who has.
-->
	<section class="flex flex-col gap-3 border-t border-line pt-5">
		<Presence
			names={guests.map((g) => g.name)}
			people={[{ name, note: 'you · host' }, ...guests.map((g) => ({ name: g.name }))]}
			testid="invite-guests"
		/>
		<NameTag {name} {onRename} testid="host-name" />
	</section>
</div>
