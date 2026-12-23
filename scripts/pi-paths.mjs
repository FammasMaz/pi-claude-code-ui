import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sdk = process.env.PI_AGENT_ROOT
	? join(process.env.PI_AGENT_ROOT, 'dist/index.js')
	: process.env.PI_TEST_HOST
		? (await import('./hosts/host.mjs')).dist + 'index.js'
		: fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
export const root = dirname(dirname(sdk));
export const tuiRoot = dirname(dirname(createRequire(sdk).resolve('@earendil-works/pi-tui')));
