// Owner request 2026-12-10: a block reason must say what the owner can do about it.
import { assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
const scanner = Deno.readTextFileSync(new URL("../../functions/bot-scanner/index.ts", import.meta.url));
const modal = Deno.readTextFileSync(new URL("../../../src/components/BotConfigModal.tsx", import.meta.url));

Deno.test("reaction gate reason names the toggles that are off and the switch that turns it off", () => {
  for (const [label, flag] of [["Displacement Detection", "config.useDisplacement === false"], ["Liquidity Sweeps", "config.enableLiquiditySweep === false"], ["AMD Phase Detection", "config.useAMD === false"]]) {
    assert(scanner.includes(`["${label}", ${flag}]`), label);
  }
  assert(scanner.includes('turn off Bot Config → Strategy → "Ranging-Market Reaction Gate" (it then only records).'));
  assert(scanner.includes("Reaction Confirmation BLOCKED: Ranging market with no reaction factor (need Displacement, Reversal, Sweep, or AMD).${reactionHint}"));
});

Deno.test("the switch the reason names exists and writes simplification.reactionGateMode", () => {
  assert(modal.includes('label="Ranging-Market Reaction Gate"'));
  assert(modal.includes(`onChange={v => updateField('simplification', 'reactionGateMode', v ? "gate" : "log")}`));
  assert(modal.includes(`checked={config.simplification?.reactionGateMode !== "log"}`), "absent = on (gate), as the scanner resolves it");
});

Deno.test("direction gate reason says it has no off switch and what feeds it", () => {
  assert(scanner.includes("nothing can switch this off — with no direction the bot has no side (long or short) to trade."));
  assert(scanner.includes("(agreement: ${(directionVerdict.agreement * 100).toFixed(0)}%).${dirHint}".replace("(agreement", "agreement")));
});
