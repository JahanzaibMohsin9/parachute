// Prints the README's pricing table: the premium for $100 of cover on a SOL
// long at common leverages and windows, with the default pricing (80% vol).
//   npx tsx scripts/pricing-table.ts
import { DEFAULT_PRICING, estimateLiquidationPrice, quotePremium } from "../sdk/src/index.ts";

const spot = 150;
const windows: [string, number][] = [
  ["1 hour", 3_600],
  ["6 hours", 21_600],
  ["24 hours", 86_400],
  ["3 days", 259_200],
];
console.log(`| Leverage | Liquidation distance | ${windows.map(([l]) => l).join(" | ")} |`);
console.log(`|---|---|${windows.map(() => "---").join("|")}|`);
for (const lev of [3, 5, 10, 20]) {
  const trigger = estimateLiquidationPrice(spot, lev, "long");
  const cells = windows.map(([, secs]) => {
    try {
      const q = quotePremium(spot, trigger, 100, secs, DEFAULT_PRICING);
      return `$${q.premiumUsd.toFixed(2)} (${(q.probability * 100).toFixed(1)}%)`;
    } catch {
      return "not sold";
    }
  });
  console.log(`| ${lev}x | ${(((spot - trigger) / spot) * 100).toFixed(1)}% | ${cells.join(" | ")} |`);
}
