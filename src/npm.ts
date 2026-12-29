import { main } from './cli/main.ts';
import { setRepeatSignalGrace } from './cli/middleware/with-signal-handling.ts';

// Under `npm run`/`npx`, npm forwards SIGINT/SIGTERM to its child, so one Ctrl-C arrives twice.
const REPEAT_SIGNAL_GRACE_MS = 100;

setRepeatSignalGrace(REPEAT_SIGNAL_GRACE_MS);

void main();
