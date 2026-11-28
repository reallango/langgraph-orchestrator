// Node 22+ treats an explicit argument such as `test/` as a glob entry, not as a directory to scan, so it
// would try to run the directory itself. This launcher makes `node --test test/` work: it runs every
// *.test.js file in a child test-runner process and propagates its exit code.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter(f => f.endsWith('.test.js')).sort().map(f => path.join(dir, f));
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT; // otherwise the child thinks it is a nested run and skips the files
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
process.exit(result.status ?? 1);
