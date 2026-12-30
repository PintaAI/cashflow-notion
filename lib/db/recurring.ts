import { prisma } from "@/lib/db/client";
import { todayInAppTimezone } from "@/lib/date";
import { addDaysToKey, recurringEntryId, takeDueRecurringDates } from "@/lib/recurring-schedule";
import type { IOType, RecurringEntryData, RecurringFrequency } from "@/lib/db/types";

async function assertCategoryBelongsToManagement(categoryId: string | null | undefined, managementId: string) {
  if (!categoryId) return;
  const category = await prisma.category.findFirst({
    where: { id: categoryId, managementId },
    select: { id: true },
  });
  if (!category) throw new Error("Category not found");
}

export async function getRecurringEntries(managementId: string): Promise<RecurringEntryData[]> {
  const entries = await prisma.recurringEntry.findMany({
    where: { managementId },
    include: { category: true },
    orderBy: { createdAt: "desc" },
  });
  return entries.map((e) => ({
    id: e.id,
    name: e.name,
    nominal: e.nominal,
    categoryId: e.categoryId,
    categoryName: e.category?.name ?? null,
    io: e.io as IOType,
    frequency: e.frequency,
    reminderTime: e.reminderTime,
    dayOfWeek: e.dayOfWeek,
    dayOfMonth: e.dayOfMonth,
    monthOfYear: e.monthOfYear,
    startDate: e.startDate,
    endDate: e.endDate,
    lastGenerated: e.lastGenerated,
    active: e.active,
  }));
}

export async function createRecurringEntry(data: {
  id?: string;
  managementId: string;
  name: string;
  nominal: number;
  categoryId?: string | null;
  io: IOType;
  frequency: RecurringFrequency;
  reminderTime: string;
  dayOfWeek?: number | null;
  dayOfMonth?: number | null;
  monthOfYear?: number | null;
  startDate: string;
  endDate?: string | null;
}): Promise<RecurringEntryData> {
  await assertCategoryBelongsToManagement(data.categoryId, data.managementId);

  const entry = await prisma.recurringEntry.create({
    data: {
      ...(data.id ? { id: data.id } : {}),
      managementId: data.managementId,
      name: data.name,
      nominal: data.nominal,
      categoryId: data.categoryId ?? null,
      io: data.io,
      frequency: data.frequency,
      reminderTime: data.reminderTime,
      dayOfWeek: data.dayOfWeek ?? null,
      dayOfMonth: data.dayOfMonth ?? null,
      monthOfYear: data.monthOfYear ?? null,
      startDate: data.startDate,
      endDate: data.endDate ?? null,
    },
    include: { category: true },
  });
  return {
    id: entry.id,
    name: entry.name,
    nominal: entry.nominal,
    categoryId: entry.categoryId,
    categoryName: entry.category?.name ?? null,
    io: entry.io as IOType,
    frequency: entry.frequency,
    reminderTime: entry.reminderTime,
    dayOfWeek: entry.dayOfWeek,
    dayOfMonth: entry.dayOfMonth,
    monthOfYear: entry.monthOfYear,
    startDate: entry.startDate,
    endDate: entry.endDate,
    lastGenerated: entry.lastGenerated,
    active: entry.active,
  };
}

export async function updateRecurringEntry(
  id: string,
  data: Partial<{
    name: string;
    nominal: number;
    categoryId: string | null;
    io: IOType;
    frequency: RecurringFrequency;
    reminderTime: string;
    dayOfWeek: number | null;
    dayOfMonth: number | null;
    monthOfYear: number | null;
    startDate: string;
    endDate: string | null;
    active: boolean;
  }>,
  managementId: string,
): Promise<RecurringEntryData> {
  await assertCategoryBelongsToManagement(data.categoryId, managementId);

  // Resuming continues from today instead of recording everything it paused over.
  const yesterday = addDaysToKey(todayInAppTimezone(), -1);
  const resumed = data.active === true
    ? await prisma.recurringEntry.findFirst({ where: { id, managementId, active: false }, select: { lastGenerated: true } })
    : null;

  const updateData = {
    ...(resumed && (resumed.lastGenerated ?? "") < yesterday && { lastGenerated: yesterday }),
    ...(data.name !== undefined && { name: data.name }),
    ...(data.nominal !== undefined && { nominal: data.nominal }),
    ...(data.categoryId !== undefined && { categoryId: data.categoryId }),
    ...(data.io !== undefined && { io: data.io }),
    ...(data.frequency !== undefined && { frequency: data.frequency }),
    ...(data.reminderTime !== undefined && { reminderTime: data.reminderTime }),
    ...(data.dayOfWeek !== undefined && { dayOfWeek: data.dayOfWeek }),
    ...(data.dayOfMonth !== undefined && { dayOfMonth: data.dayOfMonth }),
    ...(data.monthOfYear !== undefined && { monthOfYear: data.monthOfYear }),
    ...(data.startDate !== undefined && { startDate: data.startDate }),
    ...(data.endDate !== undefined && { endDate: data.endDate }),
    ...(data.active !== undefined && { active: data.active }),
  };

  const result = await prisma.recurringEntry.updateMany({
    where: { id, managementId },
    data: updateData,
  });

  if (result.count === 0) throw new Error("Recurring entry not found");

  const entry = await prisma.recurringEntry.findFirst({
    where: { id, managementId },
    include: { category: true },
  });

  if (!entry) throw new Error("Recurring entry not found");

  return {
    id: entry.id,
    name: entry.name,
    nominal: entry.nominal,
    categoryId: entry.categoryId,
    categoryName: entry.category?.name ?? null,
    io: entry.io as IOType,
    frequency: entry.frequency,
    reminderTime: entry.reminderTime,
    dayOfWeek: entry.dayOfWeek,
    dayOfMonth: entry.dayOfMonth,
    monthOfYear: entry.monthOfYear,
    startDate: entry.startDate,
    endDate: entry.endDate,
    lastGenerated: entry.lastGenerated,
    active: entry.active,
  };
}

export async function deleteRecurringEntry(id: string, managementId: string): Promise<void> {
  await prisma.recurringEntry.deleteMany({ where: { id, managementId } });
}

/** Bounds one catch-up run; the next run continues from lastGenerated. */
const GENERATION_LIMIT = 50;

export async function generateRecurringEntries(managementId: string, today = todayInAppTimezone()): Promise<number> {
  const entries = await prisma.recurringEntry.findMany({ where: { managementId, active: true } });

  let generated = 0;
  let remaining = GENERATION_LIMIT;

  for (const recurring of entries) {
    if (remaining <= 0) break;
    let dates: string[];
    try {
      dates = takeDueRecurringDates(recurring, today, remaining);
    } catch (error) {
      // One malformed rule must not block the wallet's other rules.
      console.warn("[recurring] skipped invalid rule", recurring.id, error);
      continue;
    }
    if (dates.length === 0) continue;
    remaining -= dates.length;

    // Entries recorded by older app versions have random ids.
    const recorded = await prisma.entry.findMany({
      where: {
        managementId, name: recurring.name, nominal: recurring.nominal, io: recurring.io,
        date: { in: dates }, deletedAt: null, NOT: { id: { startsWith: "auto-" } },
      },
      select: { date: true },
    });
    const recordedDates = new Set(recorded.map((entry) => entry.date));

    // The deterministic id makes this a no-op for occurrences that a phone
    // already uploaded, including ones the user has since deleted.
    const [created] = await prisma.$transaction([
      prisma.entry.createMany({
        data: dates.filter((date) => !recordedDates.has(date)).map((date) => ({
          id: recurringEntryId(recurring.id, date),
          name: recurring.name,
          nominal: recurring.nominal,
          originalNominal: recurring.nominal,
          originalCurrency: "IDR",
          exchangeRateToIdr: 1,
          exchangeRateAt: new Date(),
          categoryId: recurring.categoryId,
          date,
          io: recurring.io,
          managementId,
        })),
        skipDuplicates: true,
      }),
      prisma.recurringEntry.update({ where: { id: recurring.id }, data: { lastGenerated: dates.at(-1) } }),
    ]);
    generated += created.count;
  }

  return generated;
}
