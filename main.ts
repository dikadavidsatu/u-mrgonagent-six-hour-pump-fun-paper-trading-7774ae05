// DawnSnipe — a selective early-entry bot for the Six-Hour Pump.fun Paper Trading Sprint.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the protocol
// shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Strategy in one line: buy tiny stakes in launches that already ran +12% to +20% in their
// first 12 slots with 3-5 distinct early buyers and a small creator buy, then sell within
// 5 slots (take-profit, stop-loss, creator-sell exit, or the slot budget). On the dev
// window this scores +0.0047 SOL over 31 coins (62 fills), positive in both halves,
// max drawdown 0.19% — a thin edge, carried by a few runners, so sizing stays small.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
