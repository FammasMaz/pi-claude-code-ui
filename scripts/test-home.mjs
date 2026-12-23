import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Load before Pi: group and theme defaults must not come from the developer's settings.
const home = mkdtempSync(join(tmpdir(), 'pi-cc-unit-'));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, 'agent');
process.env.PI_OFFLINE = '1';
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
