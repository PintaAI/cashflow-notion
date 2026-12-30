/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck -- Bun integration tests against an isolated PostgreSQL fixture.
import { afterAll, expect, mock, test as bunTest } from "bun:test";
const isolated = process.env.DATABASE_URL?.includes("127.0.0.1:55439/ethos_sync_test") === true;
const test = isolated ? bunTest : bunTest.skip;
mock.module("server-only", () => ({}));
const { prisma } = await import("@/lib/db/client");
const { managementContext } = await import("./utils");
const { registerCashflowTools } = await import("@/lib/mcp/tools");
const { generateRecurringEntries, updateRecurringEntry } = await import("@/lib/db/recurring");
const { applyEntrySyncMutations } = await import("@/lib/entry-sync");
const { todayInAppTimezone } = await import("@/lib/date");
const { addDaysToKey } = await import("@/lib/recurring-schedule");

const users: string[] = [], wallets: string[] = [];
const definitions = {};
registerCashflowTools({ registerTool: (name, definition, handler) => { definitions[name] = { definition, handler }; } });

async function fixture() {
  const id = `mcp-test-${crypto.randomUUID()}`, wallet = `wallet-${crypto.randomUUID()}`;
  users.push(id); wallets.push(wallet);
  await prisma.user.create({ data: { id, name: "MCP fixture", email: `${id}@example.invalid` } });
  await prisma.management.create({ data: { id: wallet, name: "Cash", members: { create: { userId: id, role: "OWNER" } } } });
  const call = async (name, input) => {
    const parsed = definitions[name].definition.inputSchema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues.map((issue) => issue.message).join("; ") };
    const result = await managementContext.run({ managementId: wallet, userId: id, scopes: ["lifeflow:read", "lifeflow:write", "cashflow:read", "cashflow:write"] }, () => definitions[name].handler(parsed.data));
    return result.isError ? { error: result.content[0].text } : result.structuredContent.data;
  };
  return { id, wallet, call };
}
const gym = { action: "create", kind: "event", name: "Gym", color: "#5B8CFF", starts_on: "2026-12-01", start_time: "09:00", end_time: "10:00",
  recurrence: { frequency: "daily", interval: 1, weekdays: [], ends_on: null } };
const brief = (result) => result.occurrences.map((item) => [item.date, item.name, item.startTime, item.notifyStart, item.notifyEnd]);

afterAll(async () => {
  if (!isolated) return;
  await prisma.management.deleteMany({ where: { id: { in: wallets } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});

test("partial edits keep notification choices and earlier occurrence changes", async () => {
  const { call } = await fixture();
  const { id } = await call("lifeflow_item", { ...gym, notify_start: false, notify_end: false });
  await call("lifeflow_item", { action: "update", id, name: "Gym pagi" });
  expect(brief(await call("lifeflow_today", { date: "2026-12-30" }))).toEqual([["2026-12-30", "Gym pagi", "09:00", false, false]]);
  await call("lifeflow_event_occurrence", { action: "update", item_id: id, original_date: "2026-12-30", replacement_date: "2026-12-31", start_time: "15:00", end_time: "16:00" });
  await call("lifeflow_event_occurrence", { action: "update", item_id: id, original_date: "2026-12-30", name: "Sauna" });
  expect(brief(await call("lifeflow_today", { date: "2026-12-30" }))).toEqual([]);
  expect(brief(await call("lifeflow_today", { date: "2026-12-31" }))).toContainEqual(["2026-12-31", "Sauna", "15:00", false, false]);
  await call("lifeflow_event_occurrence", { action: "update", item_id: id, original_date: "2026-12-30", start_time: null, end_time: null });
  expect(brief(await call("lifeflow_today", { date: "2026-12-31" }))).toContainEqual(["2026-12-31", "Sauna", null, false, false]);
});

test("create never replaces or revives an existing item", async () => {
  const { call } = await fixture();
  const { id } = await call("lifeflow_item", gym);
  expect((await call("lifeflow_item", { ...gym, id, name: "Other" })).error).toContain("already exists");
  await call("lifeflow_item", { action: "delete", id });
  expect((await call("lifeflow_item", { ...gym, id })).error).toContain("already exists");
});

test("invalid dates are rejected and one bad stored row does not hide the schedule", async () => {
  const { id: userId, call } = await fixture();
  const { id } = await call("lifeflow_item", gym);
  expect((await call("lifeflow_event_occurrence", { action: "update", item_id: id, original_date: "2026-12-30", replacement_date: "besok" })).error).toBeTruthy();
  expect((await call("lifeflow_habit_log", { item_id: id, date: "2026-12-9" })).error).toBeTruthy();
  expect((await call("lifeflow_today", { date: "2026-02-30" })).error).toBeTruthy();
  await prisma.lifeFlowEntity.create({ data: { userId, kind: "habit_log", entityId: `${id}|2026-12-9`, payload: { item_id: id, date: "2026-12-9" } } });
  const day = await call("lifeflow_today", { date: "2026-12-30" });
  expect(brief(day)).toHaveLength(1);
  expect(day.skippedInvalidRecords).toEqual([`habit_log ${id}|2026-12-9`]);
});

test("range, item list and overnight blocks are readable", async () => {
  const { call } = await fixture();
  await call("lifeflow_item", { ...gym, name: "Sleep", start_time: "23:00", end_time: "06:00", starts_on: "2026-12-30", recurrence: null });
  await call("lifeflow_item", { ...gym, name: "Rent", starts_on: "2026-01-31", recurrence: { ...gym.recurrence, frequency: "monthly" } });
  const range = await call("lifeflow_schedule", { start_date: "2026-11-25", days: 31 });
  expect([range.end_date, brief(range).map(([date, name]) => `${date} ${name}`)]).toEqual(["2026-12-25", ["2026-11-30 Rent"]]);
  const next = await call("lifeflow_today", { date: "2026-12-31" });
  expect(next.continuingFromPreviousDay.map((item) => item.name)).toEqual(["Sleep"]);
  expect((await call("lifeflow_items", { search: "sle" })).items.map((item) => [item.name, item.recurrence])).toEqual([["Sleep", null]]);
  expect((await call("lifeflow_schedule", { start_date: "2026-11-25", days: 32 })).error).toBeTruthy();
});

test("web generation and a phone upload share one entry per occurrence", async () => {
  const { id: userId, wallet, call } = await fixture();
  const today = todayInAppTimezone(), yesterday = addDaysToKey(today, -1), old = addDaysToKey(today, -2);
  const rule = await call("cashflow_recurring", { action: "create", name: "Coffee", amount: 100, io: "Expenses", frequency: "daily", start_date: old });
  // Recorded by an older app version, with a random id.
  await prisma.entry.create({ data: { id: `old-${crypto.randomUUID()}`, name: "Coffee", nominal: 100, io: "Expenses", date: old, managementId: wallet } });
  await Promise.all([generateRecurringEntries(wallet), generateRecurringEntries(wallet)]);
  const ids = async () => (await prisma.entry.findMany({ where: { managementId: wallet, id: { startsWith: "auto-" } }, orderBy: { date: "asc" } })).map((entry) => entry.id);
  expect(await ids()).toEqual([`auto-${rule.id}-${yesterday}`, `auto-${rule.id}-${today}`]);
  expect((await call("cashflow_recurring", { action: "list" })).rules[0].next_date).toBe(addDaysToKey(today, 1));

  await prisma.entry.update({ where: { id: `auto-${rule.id}-${yesterday}` }, data: { nominal: 250 } });
  await prisma.entry.update({ where: { id: `auto-${rule.id}-${today}` }, data: { deletedAt: new Date() } });
  const upload = (date) => ({ mutationId: crypto.randomUUID(), operation: "create", clientId: `auto-${rule.id}-${date}`, ifAbsent: true, data: { name: "Coffee", nominal: 100, date, io: "Expenses", categoryId: null } });
  const results = await applyEntrySyncMutations(wallet, userId, [upload(yesterday), upload(today)]);
  expect(results.map((result) => result.ok)).toEqual([true, true]);
  const kept = await prisma.entry.findMany({ where: { managementId: wallet, id: { startsWith: "auto-" } }, orderBy: { date: "asc" } });
  expect(kept.map((entry) => [entry.nominal, entry.deletedAt !== null])).toEqual([[250, false], [100, true]]);
  // The client pulls the real state because it is newer than what was acknowledged.
  results.forEach((result, index) => expect(kept[index].updatedAt.getTime()).toBeGreaterThan(new Date(result.entry.updatedAt).getTime()));
});

test("a resumed rule continues from today and other users' rules stay private", async () => {
  const owner = await fixture(), other = await fixture();
  const today = todayInAppTimezone();
  const rule = await owner.call("cashflow_recurring", { action: "create", name: "Rent", amount: 5, io: "Expenses", frequency: "daily", start_date: addDaysToKey(today, -20) });
  await updateRecurringEntry(rule.id, { active: false }, owner.wallet);
  expect(await generateRecurringEntries(owner.wallet)).toBe(0);
  expect((await owner.call("cashflow_recurring", { action: "resume", id: rule.id })).next_date).toBe(today);
  expect(await generateRecurringEntries(owner.wallet)).toBe(1);
  expect((await other.call("cashflow_recurring", { action: "delete", id: rule.id })).error).toContain("not found");
  expect((await owner.call("cashflow_recurring", { action: "update", id: rule.id, frequency: "monthly" })).error).toContain("start_date is required");
  const monthly = await owner.call("cashflow_recurring", { action: "update", id: rule.id, frequency: "monthly", start_date: "2027-01-31" });
  expect([monthly.day_of_month, monthly.next_date]).toEqual([31, "2027-01-31"]);
});
