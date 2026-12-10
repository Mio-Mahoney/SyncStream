<script lang="ts">
	/** The film's name under the player. The same line for the host and for guests. */
	let { title, testid }: { title: string; testid: string } = $props();
</script>

<!-- The tooltip keeps the full name; two lines before it truncates. -->
<div class="min-w-0" {title} data-testid={testid} data-title={title}>
	<p class="label">Now playing</p>
	<p
		class="mt-1.5 line-clamp-2 text-[17px] leading-snug font-semibold tracking-tight break-words text-ink"
	>
		{title}
	</p>
</div>
