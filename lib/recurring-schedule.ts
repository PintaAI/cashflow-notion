// Pure recurrence rules for automatic cashflow entries.
// Keep in step with ethos `src/data/cashflow/recurringMaterialization.ts`: both
// sides generate entries, and only agree when they compute identical dates.

export type RecurringRule = {
  frequency: string;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  monthOfYear: number | null;
};

const pad = (value: number) => String(value).padStart(2, "0");

export function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parts(dateKey: string) {
  if (!isDateKey(dateKey)) throw new Error(`Invalid recurring date ${dateKey}`);
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

export function addDaysToKey(dateKey: string, days: number): string {
  const { year, month, day } = parts(dateKey);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Months are 1-based; a day past the end of the month becomes its last day. */
function clampedDate(year: number, month: number, day: number): string {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad(month)}-${pad(Math.min(day, lastDay))}`;
}

/** Older rules carry no explicit day; their anchor date defines it. */
export function resolveRecurringRule(rule: RecurringRule, anchorDate: string): RecurringRule {
  const anchor = parts(anchorDate);
  return {
    frequency: rule.frequency,
    dayOfWeek: rule.dayOfWeek ?? anchor.weekday,
    dayOfMonth: rule.dayOfMonth ?? anchor.day,
    monthOfYear: rule.monthOfYear ?? anchor.month,
  };
}

export function firstRecurringDateOnOrAfter(dateKey: string, unresolved: RecurringRule): string {
  const rule = resolveRecurringRule(unresolved, dateKey);
  const date = parts(dateKey);
  if (rule.frequency === "daily") return dateKey;
  if (rule.frequency === "weekly") return addDaysToKey(dateKey, (rule.dayOfWeek! - date.weekday + 7) % 7);
  if (rule.frequency === "monthly") {
    const candidate = clampedDate(date.year, date.month, rule.dayOfMonth!);
    if (candidate >= dateKey) return candidate;
    return date.month === 12 ? clampedDate(date.year + 1, 1, rule.dayOfMonth!) : clampedDate(date.year, date.month + 1, rule.dayOfMonth!);
  }
  if (rule.frequency === "yearly") {
    const candidate = clampedDate(date.year, rule.monthOfYear!, rule.dayOfMonth!);
    return candidate >= dateKey ? candidate : clampedDate(date.year + 1, rule.monthOfYear!, rule.dayOfMonth!);
  }
  throw new Error(`Invalid recurring frequency ${rule.frequency}`);
}

/** First occurrence that has not been generated yet. */
export function nextRecurringDueDate(entry: RecurringRule & { startDate: string; lastGenerated: string | null }): string {
  const rule = resolveRecurringRule(entry, entry.startDate);
  // Mobile moves startDate forward to its next due date, so the later one wins.
  const from = entry.lastGenerated && entry.lastGenerated >= entry.startDate
    ? addDaysToKey(entry.lastGenerated, 1)
    : entry.startDate;
  return firstRecurringDateOnOrAfter(from, rule);
}

export function takeDueRecurringDates(
  entry: RecurringRule & { startDate: string; lastGenerated: string | null; endDate: string | null },
  today: string,
  limit: number,
): string[] {
  const rule = resolveRecurringRule(entry, entry.startDate);
  const through = entry.endDate && entry.endDate < today ? entry.endDate : today;
  const dates: string[] = [];
  let cursor = nextRecurringDueDate(entry);
  while (cursor <= through && dates.length < limit) {
    dates.push(cursor);
    cursor = firstRecurringDateOnOrAfter(addDaysToKey(cursor, 1), rule);
  }
  return dates;
}

/** The same occurrence gets the same id from web and from every phone. */
export function recurringEntryId(recurringId: string, dateKey: string): string {
  return `auto-${recurringId}-${dateKey}`;
}
