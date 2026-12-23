// Where the programs that agent runs, reviews and merges start live (#130, docs/AGENT-REACH.md). The folder and every folder
// above it belong to root. The old place is inside the agents' own folder, where they can rename `bin` and put another there.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const SANDBOX_BIN = '/usr/local/lib/cchan-sandbox/bin';
export const OLD_SANDBOX_BIN = '/var/lib/cchan-agents/bin';

// The old place is used only until the owner has run the new ops/sandbox/setup.sh, so a deploy before that does not stop
// every run. Agents cannot bring that state back: they cannot remove root's file. Looked up per start, so no restart is needed.
export const sandboxProgram = (name, exists = existsSync) => join(exists(join(SANDBOX_BIN, name)) ? SANDBOX_BIN : OLD_SANDBOX_BIN, name);
export const programsProtected = (exists = existsSync) => ['node', 'claude'].every(name => exists(join(SANDBOX_BIN, name)));
