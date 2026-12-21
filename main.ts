// Pump.fun 6H Paper Sprint (Dec 21) entry. The grader runs `node main.ts`;
// strategy.ts holds the trading logic and vendor/makefun-bot.ts is the kit SDK,
// vendored openly and credited as such.

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
