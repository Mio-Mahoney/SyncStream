<script lang="ts">
	/**
	 * The film's name, under the player, for whoever is watching it.
	 *
	 * Every other fact about the room has had a home under the player since
	 * iterations of presence work - who is here, who you are watching with, who it
	 * is waiting on - and the film itself had none, on either side. See film.ts.
	 *
	 * The same line for both roles, deliberately. Unlike presence ("Guest 4 is
	 * here" vs "Watching with Alice"), this fact does not change with its reader:
	 * the host and their guests are watching one film, and the whole point of the
	 * line is that they agree on which.
	 */
	let { title, testid }: { title: string; testid: string } = $props();
</script>

<!--
	`truncate` and not a shorter string: a long filename must not push the panel
	wider, and the tooltip is where the whole name stays. Two lines before it
	truncates, since a film's name is the one thing in this panel worth reading.
-->
<div class="min-w-0" {title} data-testid={testid} data-title={title}>
	<p class="label">Now playing</p>
	<p
		class="mt-1.5 line-clamp-2 text-[17px] leading-snug font-semibold tracking-tight break-words text-ink"
	>
		{title}
	</p>
</div>
