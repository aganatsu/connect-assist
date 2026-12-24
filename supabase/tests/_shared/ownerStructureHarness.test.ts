/**
 * My Levels — EXECUTION tests on bot-scanner's real runScanForUser (harness of scalper15Harness.test.ts):
 *   1. no marks → no owner_chart_marks-driven fetch or alert; the scan meta reports an empty ownerStructure;
 *   2. the owner's LH + LL on EUR/USD with price now ABOVE the LH → a 1H close above the LH FLIPS the side to longs
 *      (step 3 rule, 2026-12-24): one Telegram, kv_cache remembers it;
 *   3. the same flip on the next scan is not sent again;
 *   4. a structure that has not broken sends nothing.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type CallRecord, FakeDb, type Row, withEnv, withFakeClock, withStubbedNetwork } from "./scannerHarness.ts";

const fx = JSON.parse(Deno.readTextFileSync(new URL("./fixtures/baseline_a_config.json", import.meta.url)));
const ENV: Record<string, string | undefined> = { TWELVE_DATA_API_KEY: "test-key", SUPABASE_URL: "http://fake.local", SUPABASE_SERVICE_ROLE_KEY: "test-service-key", POLYGON_API_KEY: undefined };
const { runScanForUser } = await import("../../functions/bot-scanner/index.ts");

const U = "00000000-0000-0000-0000-0000000000cd";
const BASE = Date.parse("2026-10-07T10:12:00Z"); // a Wednesday, London
const LEVEL: Record<string, number> = { "EUR/USD": 1.1, "USD/JPY": 150, "GBP/USD": 1.3, "CHF/JPY": 180, "NZD/CAD": 0.82, "NZD/CHF": 0.48 };
const priceOf = (s: string) => LEVEL[s.includes("/") ? s : `${s.slice(0, 3)}/${s.slice(3)}`] ?? 1;
const iso = (min: number) => new Date(BASE + min * 60_000).toISOString();
const swing = (label: string, price: number, minAgo: number, symbol = "EUR/USD"): Row =>
  ({ id: crypto.randomUUID(), user_id: U, symbol, kind: "swing", timeframe: "1h", price, label, bar_time: iso(-minAgo), status: "active" });

function seed(marks: Row[], kv: Row[] = [], positions: Row[] = []): FakeDb {
  return new FakeDb({
    bot_configs: [{ id: "cfg1", user_id: U, connection_id: null, config_json: fx.config_json, config_version: fx.config_version }],
    paper_accounts: [{ user_id: U, bot_id: "smc", balance: "100000", is_paused: false, entries_locked: false, execution_mode: "paper", scan_count: 0, signal_count: 0, rejected_count: 0 }],
    user_settings: [{ user_id: U, preferences_json: { telegramChatIds: ["chat-1"] } }],
    owner_chart_marks: marks,
    kv_cache: kv,
    paper_positions: positions,
  });
}
interface Run { db: FakeDb; calls: CallRecord[]; meta: any }
async function run(marks: Row[], kv: Row[] = [], positions: Row[] = []): Promise<Run> {
  const db = seed(marks, kv, positions), calls: CallRecord[] = [];
  await withEnv(ENV, () => withFakeClock(BASE, () => withStubbedNetwork(db, calls, BASE, priceOf, () => runScanForUser(db.client(), U, { isManualScan: true }))));
  const log = db.rows("scan_logs").at(-1) as any;
  const details = typeof log?.details_json === "string" ? JSON.parse(log.details_json) : log?.details_json;
  return { db, calls, meta: (details ?? []).find((d: any) => d?.__meta) };
}
const telegramCalls = (r: Run) => r.calls.filter((c) => c.url.includes("telegram-notify"));

await run([]); // warm the provider stub's cache
// Price trades ~1.1000: an LH at 1.0990 has been closed above since → broken. LH at 1.1200 → intact.
const BROKEN = [swing("LH", 1.099, 600), swing("LL", 1.09, 300)];
const INTACT = [swing("LH", 1.12, 600), swing("LL", 1.09, 300)];
const NONE = await run([]), BRK = await run(BROKEN);

Deno.test("no marks → empty ownerStructure, no alert", () => {
  assert(NONE.meta, "scan meta written");
  assertEquals(NONE.meta.ownerStructure, []);
  assertEquals(NONE.db.rows("kv_cache").filter((r: any) => String(r.key).startsWith("owner_structure_alert:")).length, 0);
});

Deno.test("broken LH + LL: the 1H close above the LH flips to longs — recorded, one Telegram, remembered in kv_cache", () => {
  const c = BRK.meta.ownerStructure.find((x: any) => x.symbol === "EUR/USD");
  assertEquals(c.direction, "long");
  assertEquals([c.flip?.from, c.flip?.to], ["short", "long"]);
  assert(c.flip.close > 1.099 && c.invalidation === c.flip.level, JSON.stringify(c));
  assert(c.reason.includes("above your LH 1.099") && c.reason.includes("→ longs"), c.reason);
  assertEquals(c.alerted, "sent");
  const kv = BRK.db.rows("kv_cache").find((r: any) => r.key === `owner_structure_alert:${U}:EUR/USD`) as any;
  assert(kv, "alert remembered");
  assertEquals(JSON.parse(kv.value).to, "long");
  assertEquals(telegramCalls(BRK).length, telegramCalls(NONE).length + 1, "exactly one extra Telegram: the flip alert");
});

Deno.test("the same flip on the next scan is not sent again", async () => {
  const kv = BRK.db.rows("kv_cache").filter((r: any) => String(r.key).startsWith("owner_structure_alert:"));
  const again = await run(BROKEN, kv.map((r) => ({ ...r })));
  const c = again.meta.ownerStructure.find((x: any) => x.symbol === "EUR/USD");
  assertEquals(c.alerted, "already");
  assertEquals(telegramCalls(again).length, telegramCalls(NONE).length, "no extra Telegram beyond what a plain scan sends");
});

Deno.test("an intact structure sends nothing", async () => {
  const ok = await run(INTACT);
  const c = ok.meta.ownerStructure.find((x: any) => x.symbol === "EUR/USD");
  assertEquals([c.direction, c.flip, c.invalidation], ["short", null, 1.12]);
  assertEquals(telegramCalls(ok).length, telegramCalls(NONE).length);
});

Deno.test("at the position cap (full scan exits early) the structure check still runs and alerts", async () => {
  // 10 open positions — above any cap — so the scan stops at "MAX POSITIONS REACHED" (2026-12-24 live state).
  const full = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, position_id: `pos${i}`, user_id: U, bot_id: "smc", symbol: "GBP/USD", direction: "long",
    entry_price: 1.29, current_price: 1.3, stop_loss: 1.28, take_profit: 1.33, size: 0.1, position_status: "open", open_time: iso(-600), signal_reason: "{}" }));
  const r = await run(BROKEN, [], full);
  const hist = r.db.rows("scan_history").map((x: any) => x.payload).find((p: any) => p?.mode === "management_only");
  assert(hist, `scan stopped at the cap: ${JSON.stringify(r.db.rows("scan_history").map((x: any) => x.payload?.mode))}`);
  const c = hist.ownerStructure.find((x: any) => x.symbol === "EUR/USD");
  assertEquals([c.direction, c.alerted], ["long", "sent"]);
  assert(r.db.rows("kv_cache").some((k: any) => k.key === `owner_structure_alert:${U}:EUR/USD`));
  assert(telegramCalls(r).length >= 1, "the structure alert went out while full");
});
