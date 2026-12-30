import type { McpServer } from "@modelcontextprotocol/server";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { addDaysToKey } from "@/lib/recurring-schedule";
import { withLifeFlowTransaction } from "@/lib/lifeflow/store";
import { habitLogPayloadSchema, itemExceptionPayloadSchema, itemPayloadSchema, itemOccurrenceSnapshotSchema, localDateSchema, recurrenceSignature, systemItemId, weekdaySchema, type ItemPayload } from "@/lib/lifeflow/contract";
import { recurrenceApplies, resolveItemOccurrences } from "@/lib/lifeflow/resolve-day";
import { getUserId, ok, requireMcpScope, toolError } from "./utils";

type Annotations = { readOnlyHint: boolean; destructiveHint?: boolean; openWorldHint: boolean };

const RESERVED_ITEM_IDS = new Set([systemItemId("app_check_in"), systemItemId("journal")]);
const key = (userId: string, kind: string, entityId: string) => ({ userId_kind_entityId: { userId, kind, entityId } });
const json = (value: unknown) => value as Prisma.InputJsonValue;

const localDate = localDateSchema.describe("Local calendar date, YYYY-MM-DD.");
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:mm").nullable().optional()
  .describe("24-hour HH:mm. Set start_time and end_time together; null for both makes it untimed. An end before the start continues past midnight.");
const color = z.string().regex(/^#[0-9a-f]{6}$/i, "must be a six-digit hex color").optional().describe("Six-digit hex color such as #5B8CFF.");
const name = z.string().trim().min(1).max(200).optional();
const breakDurations = z.array(z.number().int().positive().multipleOf(5)).optional().describe("Break lengths in minutes, multiples of 5.");
const notifyStart = z.boolean().optional().describe("Notify on the phone when a timed item starts. Defaults to true on create.");
const notifyEnd = z.boolean().optional().describe("Notify on the phone when a timed item ends. Defaults to true on create.");
const recurrence = z.object({
  frequency: z.enum(["daily", "weekly", "monthly", "yearly"]), interval: z.number().int().positive().default(1),
  weekdays: z.array(weekdaySchema).default([]).describe("Required for weekly, empty otherwise."),
  ends_on: localDateSchema.nullable().default(null).describe("Inclusive last date, or null."),
}).strict();
const itemFields = {
  id: z.string().trim().min(1).max(200).optional().describe("Required for update and delete. Leave it out on create."),
  kind: z.enum(["habit", "event"]).optional(), name, color, starts_on: localDate.optional(),
  start_time: time, end_time: time, notify_start: notifyStart, notify_end: notifyEnd,
  break_durations: breakDurations, recurrence: recurrence.nullable().optional(), reset_history: z.boolean().optional(),
};

async function liveItem(tx: Prisma.TransactionClient, userId: string, id: string) {
  const entity = await tx.lifeFlowEntity.findUnique({ where: key(userId, "item", id) });
  if (!entity || entity.deletedAt) throw new Error(`item ${id} not found`);
  return { entity, item: itemPayloadSchema.parse(entity.payload) };
}

async function softDeleteChildren(tx: Prisma.TransactionClient, userId: string, itemId: string, now: Date) {
  const children = await tx.lifeFlowEntity.findMany({ where: { userId, kind: { in: ["habit_log", "item_exception"] }, deletedAt: null } });
  const ids = children.filter((child) => (child.payload as { item_id?: string })?.item_id === itemId).map((child) => child.id);
  if (ids.length) await tx.lifeFlowEntity.updateMany({ where: { id: { in: ids } }, data: { deletedAt: now } });
}

/** Loads the user's schedule. One unreadable row is reported, never fatal. */
async function loadSchedule(userId: string, logsFrom: string, logsTo: string) {
  const entities = await prisma.lifeFlowEntity.findMany({ where: { userId, deletedAt: null } });
  const skipped: string[] = [];
  const parseKind = <T>(kind: string, schema: z.ZodType<T>) => entities.filter((entity) => entity.kind === kind).flatMap((entity) => {
    const parsed = schema.safeParse(entity.payload);
    if (parsed.success) return [parsed.data];
    skipped.push(`${kind} ${entity.entityId}`);
    return [];
  });
  return {
    items: parseKind("item", itemPayloadSchema),
    exceptions: parseKind("item_exception", itemExceptionPayloadSchema),
    logs: parseKind("habit_log", habitLogPayloadSchema).filter((log) => log.date >= logsFrom && log.date <= logsTo),
    skipped,
  };
}

async function readSchedule(startDate: string, days: number) {
  const previousDate = addDaysToKey(startDate, -1);
  const { items, exceptions, logs, skipped } = await loadSchedule(getUserId(), previousDate, addDaysToKey(startDate, days - 1));
  const resolved = resolveItemOccurrences(previousDate, days + 1, items, exceptions, logs);
  const overnight = resolved.filter((item) => item.date === previousDate && item.startTime !== null && item.endTime !== null && item.endTime < item.startTime);
  return {
    occurrences: resolved.filter((item) => item.date !== previousDate),
    // Started the day before and still running after midnight on startDate.
    ...(overnight.length ? { continuingFromPreviousDay: overnight } : {}),
    ...(skipped.length ? { skippedInvalidRecords: skipped } : {}),
  };
}

function describeItem(item: ItemPayload) {
  return {
    id: item.id, kind: item.kind, name: item.name, color: item.color, starts_on: item.starts_on,
    start_time: item.start_time, end_time: item.end_time, notify_start: item.notify_start, notify_end: item.notify_end,
    break_durations: JSON.parse(item.break_durations_json) as number[],
    recurrence: item.recurrence_frequency ? {
      frequency: item.recurrence_frequency, interval: item.recurrence_interval,
      weekdays: JSON.parse(item.recurrence_weekdays_json) as string[], ends_on: item.recurrence_ends_on,
    } : null,
    system_type: item.system_type,
  };
}

export function registerLifeFlowTools(server: McpServer, annotations: Annotations, readAnnotations: Annotations) {
  server.registerTool("lifeflow_today", {
    title: "LifeFlow Day",
    description: "Return unified habit and event occurrences for one floating local date. Recurrence is virtual, inclusive end dates and exceptions are applied, and habit completion is attached. For several days use lifeflow_schedule.",
    annotations: readAnnotations,
    inputSchema: z.object({ date: localDate }),
  }, async ({ date }) => {
    try {
      requireMcpScope("lifeflow:read");
      return ok("LifeFlow day ready.", { date, ...await readSchedule(date, 1) });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_schedule", {
    title: "LifeFlow Schedule",
    description: "Return habit and event occurrences for a range of up to 31 local dates, sorted by date and time. Use it for a week or month view or to find free time.",
    annotations: readAnnotations,
    inputSchema: z.object({ start_date: localDate, days: z.number().int().min(1).max(31).default(7) }),
  }, async ({ start_date, days }) => {
    try {
      requireMcpScope("lifeflow:read");
      return ok("LifeFlow schedule ready.", { start_date, end_date: addDaysToKey(start_date, days - 1), ...await readSchedule(start_date, days) });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_items", {
    title: "LifeFlow Items",
    description: "List habit and event definitions with their ids, times, notification settings, and recurrence. Use it to find the id for lifeflow_item.",
    annotations: readAnnotations,
    inputSchema: z.object({ kind: z.enum(["habit", "event"]).optional(), search: z.string().trim().min(1).optional().describe("Case-insensitive part of the name.") }),
  }, async ({ kind, search }) => {
    try {
      requireMcpScope("lifeflow:read");
      const { items, skipped } = await loadSchedule(getUserId(), "", "");
      const matches = items.filter((item) => (!kind || item.kind === kind) && (!search || item.name.toLowerCase().includes(search.toLowerCase())));
      return ok(`Found ${matches.length} item${matches.length === 1 ? "" : "s"}.`, {
        items: matches.map(describeItem), ...(skipped.length ? { skippedInvalidRecords: skipped } : {}),
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_item", {
    title: "Manage LifeFlow Item",
    description: "Create, update, or delete a habit or event definition. Update keeps every omitted field. Recurrence is virtual and ends_on is inclusive; monthly and yearly items on day 29-31 use the last day of shorter months. Habits require recurrence (omitted recurrence defaults daily); events may be one-off. Timed items may overlap. Changing starts_on, frequency, interval, weekdays, or ends_on requires reset_history=true and soft-deletes logs and exceptions.",
    annotations,
    inputSchema: z.object({ action: z.enum(["create", "update", "delete"]), ...itemFields }),
  }, async (input) => {
    try {
      requireMcpScope("lifeflow:write");
      if (input.action !== "create" && !input.id) throw new Error("id is required; find it with lifeflow_items");
      const userId = getUserId(), now = new Date(), id = input.id ?? `item-${globalThis.crypto.randomUUID()}`;
      return await withLifeFlowTransaction(userId, async (tx) => {
        if (input.action === "create") {
          if (!input.kind || !input.name || !input.color || !input.starts_on) throw new Error("create requires kind, name, color, and starts_on");
          // Deleted ids stay reserved too, so a create can never revive old history.
          if (RESERVED_ITEM_IDS.has(id) || await tx.lifeFlowEntity.findUnique({ where: key(userId, "item", id) })) {
            throw new Error(`item ${id} already exists; use action update, or omit id to create a new item`);
          }
        }
        const existing = input.action === "create" ? null : await liveItem(tx, userId, id);
        if (existing?.item.system_type) throw new Error("System items cannot be updated or deleted through normal item actions");
        if (input.action === "delete") {
          await softDeleteChildren(tx, userId, id, now); await tx.lifeFlowEntity.update({ where: { id: existing!.entity.id }, data: { deletedAt: now } });
          return ok("Item deleted.", { id });
        }
        const current = existing?.item;
        if (current && input.kind && input.kind !== current.kind) throw new Error("Item kind cannot be changed after creation");
        const selectedRecurrence = input.recurrence === undefined
          ? current ? describeItem(current).recurrence : input.kind === "habit" ? { frequency: "daily" as const, interval: 1, weekdays: [], ends_on: null } : null
          : input.recurrence;
        const startTime = input.start_time === undefined ? current?.start_time ?? null : input.start_time;
        const payload = itemPayloadSchema.parse({
          id, kind: input.kind ?? current?.kind, name: input.name ?? current?.name, color: input.color ?? current?.color,
          starts_on: input.starts_on ?? current?.starts_on, start_time: startTime,
          end_time: input.end_time === undefined ? current?.end_time ?? null : input.end_time,
          notify_start: input.notify_start ?? current?.notify_start, notify_end: input.notify_end ?? current?.notify_end,
          // Existing breaks have no meaning once the item becomes untimed.
          break_durations_json: JSON.stringify(input.break_durations ?? (startTime === null ? [] : JSON.parse(current?.break_durations_json ?? "[]"))),
          recurrence_frequency: selectedRecurrence?.frequency ?? null, recurrence_interval: selectedRecurrence?.interval ?? 1,
          recurrence_weekdays_json: JSON.stringify(selectedRecurrence?.weekdays ?? []), recurrence_ends_on: selectedRecurrence?.ends_on ?? null,
          system_type: current?.system_type ?? null, created_at: current?.created_at ?? now.toISOString(),
        });
        const resets = current && recurrenceSignature(current) !== recurrenceSignature(payload);
        if (resets && !input.reset_history) throw new Error("Recurrence changes require reset_history=true because prior logs and exceptions will be deleted");
        if (resets) await softDeleteChildren(tx, userId, id, now);
        await tx.lifeFlowEntity.upsert({ where: key(userId, "item", id), create: { userId, kind: "item", entityId: id, payload: json(payload) }, update: { payload: json(payload), deletedAt: null } });
        return ok(`Item ${input.action}d.`, describeItem(payload));
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_habit_log", {
    title: "Set LifeFlow Habit Completion",
    description: "Complete or uncomplete one eligible local date. Events and protected system habits cannot be completed manually. Absence of a log means incomplete.", annotations,
    inputSchema: z.object({ item_id: z.string(), date: localDate, completed: z.boolean().default(true) }),
  }, async ({ item_id, date, completed }) => {
    try {
      requireMcpScope("lifeflow:write"); const userId = getUserId(), now = new Date();
      return await withLifeFlowTransaction(userId, async (tx) => {
        const { item } = await liveItem(tx, userId, item_id);
        if (item.kind !== "habit" || item.system_type) throw new Error("Only non-system habits can be completed manually");
        if (!recurrenceApplies(item, date)) throw new Error(`${date} is not an occurrence of habit ${item_id}`);
        const id = `${item_id}|${date}`, payload = json(habitLogPayloadSchema.parse({ item_id, date, completed_at: now.toISOString(), updated_at: now.toISOString() }));
        await tx.lifeFlowEntity.upsert({ where: key(userId, "habit_log", id), create: { userId, kind: "habit_log", entityId: id, payload, deletedAt: completed ? null : now }, update: { payload, deletedAt: completed ? null : now } });
        return ok("Habit completion updated.", { item_id, date, completed });
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_event_occurrence", {
    title: "Manage LifeFlow Event Occurrence",
    description: "Update, move, cancel, or restore one real occurrence of a recurring event. original_date is the date from the recurrence, even after the occurrence was moved. Updates keep omitted fields as this occurrence currently shows them, including earlier changes. Cancellation and restore use synchronized tombstones; overlap is allowed.", annotations,
    inputSchema: z.object({
      action: z.enum(["update", "cancel", "restore"]), item_id: z.string(), original_date: localDate, replacement_date: localDate.optional(),
      name, color, start_time: time, end_time: time, notify_start: notifyStart, notify_end: notifyEnd, break_durations: breakDurations,
    }),
  }, async (input) => {
    try {
      requireMcpScope("lifeflow:write"); const userId = getUserId(), now = new Date();
      return await withLifeFlowTransaction(userId, async (tx) => {
        const { item } = await liveItem(tx, userId, input.item_id);
        if (item.kind !== "event" || !item.recurrence_frequency || !recurrenceApplies(item, input.original_date)) throw new Error("original_date must be a real occurrence of a recurring event");
        const id = `${input.item_id}|${input.original_date}`;
        if (input.action === "restore") {
          await tx.lifeFlowEntity.updateMany({ where: { userId, kind: "item_exception", entityId: id }, data: { deletedAt: now } });
          return ok("Event occurrence restored.", { item_id: input.item_id, original_date: input.original_date });
        }
        const stored = await tx.lifeFlowEntity.findUnique({ where: key(userId, "item_exception", id) });
        const previous = stored && !stored.deletedAt ? itemExceptionPayloadSchema.safeParse(stored.payload).data : undefined;
        const base = previous?.replacement ?? item;
        const startTime = input.start_time === undefined ? base.start_time : input.start_time;
        const cancelled = input.action === "cancel";
        const payload = itemExceptionPayloadSchema.parse({
          item_id: input.item_id, original_date: input.original_date, cancelled,
          replacement_date: cancelled ? null : input.replacement_date ?? previous?.replacement_date ?? input.original_date,
          replacement: cancelled ? null : itemOccurrenceSnapshotSchema.parse({
            name: input.name ?? base.name, color: input.color ?? base.color, start_time: startTime,
            end_time: input.end_time === undefined ? base.end_time : input.end_time,
            notify_start: input.notify_start ?? base.notify_start, notify_end: input.notify_end ?? base.notify_end,
            break_durations_json: JSON.stringify(input.break_durations ?? (startTime === null ? [] : JSON.parse(base.break_durations_json))),
          }),
          created_at: previous?.created_at ?? now.toISOString(), updated_at: now.toISOString(),
        });
        await tx.lifeFlowEntity.upsert({ where: key(userId, "item_exception", id), create: { userId, kind: "item_exception", entityId: id, payload: json(payload) }, update: { payload: json(payload), deletedAt: null } });
        return ok(cancelled ? "Event occurrence cancelled." : "Event occurrence updated.", payload);
      });
    } catch (error) { return toolError(error); }
  });
}
