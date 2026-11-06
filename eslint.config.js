import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	eslint.configs.recommended,
	...tseslint.configs.recommended,
	...svelte.configs['flat/recommended'],
	prettier,
	...svelte.configs['flat/prettier'],
	{
		languageOptions: {
			globals: {
				...globals.browser,
				...globals.node
			}
		}
	},
	{
		// eslint-plugin-svelte does not set the inner parser for rune modules
		// (*.svelte.ts), so TypeScript in them fails to parse without this.
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				parser: tseslint.parser
			}
		}
	},
	{
		// .claude/ holds git worktrees (full nested checkouts); the others are local tool state.
		ignores: ['build/', '.svelte-kit/', 'dist/', '.claude/', '.agents/', '.gnhf/']
	}
);
