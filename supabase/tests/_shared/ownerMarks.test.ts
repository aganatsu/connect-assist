// My Levels: paste parsing, swing snapping, direction from the owner's 1H swings, structure break.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { directionFromSwings, levelRole, parseLevelPaste, snapSwingPrice, structureBroken, type OwnerSwing } from "../../functions/_shared/ownerMarks.ts";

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
  assertEquals([snapSwingPrice(c, "HH"), snapSwingPrice(c, "LH"), snapSwingPrice(c, "HL"), snapSwingPrice(c, "LL")], [10, 10, 5, 5]);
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
