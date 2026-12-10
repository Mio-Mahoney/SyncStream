<script lang="ts">
	/** The only place a `Fault` becomes markup. Tests find any fault by `data-fault`. */
	import type { Fault } from '$lib/protocol/control';

	let {
		fault,
		lead = '',
		tone = 'error',
		testid = 'fault'
	}: {
		fault: Fault;
		/** A sentence that gives the detail a subject, e.g. "Couldn't switch to X." */
		lead?: string;
		/** `note` is quieter: something that did not happen, rather than something broken. */
		tone?: 'error' | 'note';
		testid?: string;
	} = $props();
</script>

<div
	class="rounded-lg border px-4 py-3 text-sm text-ink {tone === 'error'
		? 'border-danger-line bg-danger-surface'
		: 'border-line bg-panel'}"
	role="alert"
	data-testid={testid}
	data-fault={fault.code}
>
	{#if lead}
		<p class="font-semibold">{lead}</p>
	{/if}
	<p class={lead ? 'mt-1' : ''}>{fault.detail}</p>
	{#if fault.remedy}
		<p class="mt-1.5 text-mute" data-testid="{testid}-remedy">{fault.remedy}</p>
	{/if}
</div>
