// Sandbox entrypoint for predicted-options-all-week-01 (Node 22, stdlib only).
// The make.fun sandbox has no network and no secrets; all it must do is
// hand the bind receipt to the scorer: copy PREDICTED.json from the
// repository root (/bot) to /output/PREDICTED.json, byte for byte.
// The live trading bot is bot.mjs, run on the entrant's own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to /output');
