// My Levels: paste parsing, swing snapping, direction from the owner's 1H swings, structure break.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { directionFromSwings, labelWarnings, levelRole, parseLevelPaste, snapSwingPrice, structureBreak, structureBroken, type OwnerSwing } from "../../functions/_shared/ownerMarks.ts";

Deno.test("paste: TradingView axis prices with thousands commas, lists, junk", () => {
  assertEquals(parseLevelPaste("3,836.973\n3,761.086\n3,732.140").prices, [3836.973, 3761.086, 3732.14]);
  assertEquals(parseLevelPaste("3836.973, 3761.086;3732.14  3732.14").prices, [3836.973, 3761.086, 3732.14]);
  assertEquals(parseLevelPaste("1.08500 1.0920\t1.0875").prices, [1.092, 1.0875, 1.085]);
  assertEquals(parseLevelPaste("46,614.44 158.256").prices, [46614.44, 158.256]);
  const r = parseLevelPaste("3700 abc -5 0");
  assertEquals(r.prices, [3700]);
  assertEquals(r.rejected, ["abc", "-5", "0"]);
  assertEquals(parseLevelPaste("").prices, []);
});

Deno.test("snap: HH/LH sit on the candle high, HL/LL on the low", () => {
  const c = { high: 10, low: 5 };
  assertEquals([snapSwingPrice(c, "HH"), snapSwingPrice(c, "LH"), snapSwingPrice(c, "HL"), snapSwingPrice(c, "LL"), snapSwingPrice(c, "H"), snapSwingPrice(c, "L")], [10, 10, 5, 5, 10, 5]);
});

const sw = (h: number, label: OwnerSwing["label"], price: number): OwnerSwing => ({ symbol: "XAU/USD", barTime: new Date(Date.UTC(2026, 11, 20, h)).toISOString(), price, label });

Deno.test("direction: last swing high + last swing low decide", () => {
  assertEquals(directionFromSwings([sw(1, "HL", 100), sw(2, "HH", 110), sw(3, "HL", 104)]).direction, "long");
  const s = directionFromSwings([sw(1, "LH", 120), sw(2, "LL", 100), sw(3, "LH", 112), sw(4, "LL", 95)]);
  assertEquals([s.direction, s.invalidation, s.reason], ["short", 112, "LH + LL → shorts only"]);
  const m = directionFromSwings([sw(1, "HH", 120), sw(2, "LL", 90)]);
  assertEquals([m.direction, m.reason], [null, "HH + LL → mixed, no trade"]);
  assertEquals(directionFromSwings([sw(1, "HH", 120)]).direction, null);
  assertEquals(directionFromSwings([]).reason, "Mark at least one swing high and one swing low on the 1H");
  // order of the input does not matter — bar time does
  assertEquals(directionFromSwings([sw(3, "HL", 104), sw(2, "HH", 110), sw(1, "LL", 90)]).direction, "long");
});

Deno.test("structure break: a 1H close through the last HL (longs) / LH (shorts)", () => {
  const up = directionFromSwings([sw(1, "HL", 100), sw(2, "HH", 110), sw(3, "HL", 104)]);
  assertEquals([structureBroken(up, 104.5), structureBroken(up, 103.9)], [false, true]);
  const dn = directionFromSwings([sw(1, "LH", 112), sw(2, "LL", 95)]);
  assertEquals([structureBroken(dn, 111), structureBroken(dn, 112.1)], [false, true]);
  assertEquals(structureBroken(directionFromSwings([]), 1), false);
});

Deno.test("level role is its side of price", () => {
  assertEquals([levelRole(99, 100), levelRole(101, 100)], ["support", "resistance"]);
});

Deno.test("H / L — the owner's turn sequences (2026-12-24)", () => {
  // Downtrend → an H ABOVE the last LH (broke it) → no trade → H + HL = longs
  assertEquals(directionFromSwings([sw(1, "LH", 120), sw(2, "LL", 100)]).direction, "short");
  const turn = directionFromSwings([sw(1, "LH", 120), sw(2, "LL", 100), sw(3, "H", 125)]);
  assertEquals([turn.direction, turn.reason], [null, "H (reads as HH) + LL → mixed, no trade (downtrend broken — waiting for your HL)"]);
  const newUp = directionFromSwings([sw(1, "LH", 120), sw(2, "LL", 100), sw(3, "H", 125), sw(4, "HL", 108)]);
  assertEquals([newUp.direction, newUp.invalidation, newUp.reason], ["long", 108, "H (reads as HH) + HL → longs only"]);
  assertEquals(directionFromSwings([sw(3, "H", 125), sw(4, "HL", 108), sw(5, "HH", 130), sw(6, "HL", 115)]).direction, "long");
  // Uptrend → an L BELOW the last HL → no trade → L + LH = shorts
  assertEquals(directionFromSwings([sw(1, "HH", 130), sw(2, "HL", 115), sw(3, "L", 105)]).reason, "HH + L (reads as LL) → mixed, no trade (uptrend broken — waiting for your LH)");
  const newDn = directionFromSwings([sw(1, "HH", 130), sw(2, "HL", 115), sw(3, "L", 105), sw(4, "LH", 122)]);
  assertEquals([newDn.direction, newDn.invalidation], ["short", 122]);
  // No earlier swing of its kind → H / L count as the turn
  assertEquals(directionFromSwings([sw(1, "L", 100), sw(2, "H", 110)]).reason, "H (reads as HH) + L (reads as LL) → mixed, no trade (downtrend broken — waiting for your HL)");
});

Deno.test("H / L that did NOT break the prior swing are retracements (owner, 2026-12-24)", () => {
  // The owner's XAU/USD: LH 3719.88, LL 3628.54, LH 3687.86, LL 3567.61, H 3663.22 — H below the last LH
  const xau = directionFromSwings([sw(1, "LH", 3719.88), sw(2, "LL", 3628.54), sw(3, "LH", 3687.86), sw(4, "LL", 3567.61), sw(5, "H", 3663.22)]);
  assertEquals([xau.direction, xau.invalidation, xau.reason], ["short", 3663.22, "H (reads as LH) + LL → shorts only"]);
  // Mirror: an L above the last HL in an uptrend → longs continue, invalidation at the L
  const up = directionFromSwings([sw(1, "HL", 100), sw(2, "HH", 120), sw(3, "HL", 108), sw(4, "HH", 130), sw(5, "L", 112)]);
  assertEquals([up.direction, up.invalidation, up.reason], ["long", 112, "HH + L (reads as HL) → longs only"]);
});

Deno.test("structureBreak: first closed 1H candle after the latest swing that closes through", () => {
  const d = directionFromSwings([sw(1, "LH", 112), sw(2, "LL", 95)]);
  const t = (h: number) => Date.UTC(2026, 11, 20, h);
  assertEquals(structureBreak(d, [{ time: t(1), close: 120 }, { time: t(3), close: 111 }, { time: t(4), close: 112.5 }, { time: t(5), close: 113 }]), { time: t(4), close: 112.5 });
  assertEquals(structureBreak(d, [{ time: t(3), close: 111 }]), null, "no close through");
  assertEquals(structureBreak(d, [{ time: t(1), close: 130 }]), null, "closes before the latest swing don't count");
  assertEquals(structureBreak(directionFromSwings([sw(1, "HH", 1), sw(2, "LL", 0.5)]), [{ time: t(5), close: 9 }]), null, "no direction → nothing to break");
});

Deno.test("labelWarnings: labels that contradict the prices", () => {
  // the owner's first XAU marks: an HH that was really below the previous high
  const w = labelWarnings([sw(1, "LH", 3712), sw(2, "LL", 3610), sw(3, "HH", 3688)]);
  assertEquals(w, ["Your HH at 3688 is not above your previous high 3712 — should it be LH?"]);
  assertEquals(labelWarnings([sw(1, "HH", 10), sw(2, "HH", 12)]), ["Two swing highs in a row (HH 10 then HH 12) — is a low missing between them?"]);
  assertEquals(labelWarnings([sw(1, "HL", 10), sw(2, "LH", 20), sw(3, "LL", 12)]), ["Your LL at 12 is above your previous low 10 — should it be HL?"]);
  assertEquals(labelWarnings([sw(1, "LH", 20), sw(2, "LL", 10), sw(3, "H", 18), sw(4, "HL", 12)]), [], "H / L are not price-checked; HL 12 > LL 10 is fine");
});
