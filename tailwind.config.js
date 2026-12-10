import defaultTheme from 'tailwindcss/defaultTheme';

/**
 * Colours are semantic and live as RGB channels in src/app.css, so a component
 * says what a surface is for (`bg-panel`, `text-mute`) rather than which hue it
 * happens to be. DESIGN.md records the system and the reasoning behind it.
 */
const token = (name) => `rgb(var(--${name}) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
export default {
	content: ['./src/**/*.{html,js,svelte,css}'],
	theme: {
		extend: {
			fontFamily: {
				sans: ['"Schibsted Grotesk Variable"', ...defaultTheme.fontFamily.sans],
				mono: defaultTheme.fontFamily.mono
			},
			colors: {
				ground: token('ground'),
				rail: token('rail'),
				panel: token('panel'),
				raised: token('raised'),
				line: token('line'),
				ink: token('ink'),
				mute: token('mute'),
				faint: token('faint'),
				velvet: {
					DEFAULT: token('velvet'),
					hi: token('velvet-hi')
				},
				amber: {
					DEFAULT: token('amber'),
					hi: token('amber-hi'),
					ink: token('amber-ink')
				},
				danger: {
					DEFAULT: token('danger'),
					surface: token('danger-surface'),
					line: token('danger-line')
				}
			}
		}
	},
	plugins: []
};
