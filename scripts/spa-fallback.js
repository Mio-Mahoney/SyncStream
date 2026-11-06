/**
 * Makes the build servable on GitHub Pages, which has no rewrite rules:
 * - 404.html: Pages serves it for any unmatched path, so it must be the SPA shell.
 * - .nojekyll: stops Jekyll stripping the underscore-prefixed `_app/` directory.
 *
 * Cloudflare Pages and Netlify use static/_redirects instead and ignore both.
 */

import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const build = 'build';
const shell = join(build, 'index.html');

copyFileSync(shell, join(build, '404.html'));
writeFileSync(join(build, '.nojekyll'), '');

console.log('spa-fallback: wrote 404.html and .nojekyll');
