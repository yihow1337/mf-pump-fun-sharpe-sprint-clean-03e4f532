// Entrypoint: the grader runs `node main.ts` on Node 22, which strips the types as it reads them.
// Everything the bot runs lives in this repository; it opens no network and reads no environment.

import { run } from './protocol.ts';
import { Scalper } from './strategy.ts';

try {
  await run(new Scalper());
} catch (err) {
  console.error(`bot failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
}
