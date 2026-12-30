import { describe, expect, test } from "bun:test";

import { firstRecurringDateOnOrAfter, isDateKey, nextRecurringDueDate, recurringEntryId, takeDueRecurringDates } from "./recurring-schedule";

const rule = (overrides = {}) => ({
  frequency: "monthly", dayOfWeek: null, dayOfMonth: null, monthOfYear: null,
  startDate: "2026-01-31", endDate: null, lastGenerated: null, ...overrides,
});

describe("recurring cashflow schedule", () => {
  test("catches up missed dates, clamps short months and returns to the original day", () => {
    expect(takeDueRecurringDates(rule(), "2026-04-30", 50)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    expect(takeDueRecurringDates(rule({ lastGenerated: "2026-02-28" }), "2026-04-29", 50)).toEqual(["2026-03-31"]);
  });

  test("yearly rules keep a leap day", () => {
    expect(takeDueRecurringDates(rule({ frequency: "yearly", startDate: "2024-02-29" }), "2028-12-31", 50))
      .toEqual(["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
  });

  test("respects the limit, the inclusive end date and the latest known date", () => {
    const daily = rule({ frequency: "daily", startDate: "2026-12-01" });
    expect(takeDueRecurringDates(daily, "2026-12-30", 2)).toEqual(["2026-12-01", "2026-12-02"]);
    expect(takeDueRecurringDates({ ...daily, endDate: "2026-12-02" }, "2026-12-30", 50)).toEqual(["2026-12-01", "2026-12-02"]);
    expect(takeDueRecurringDates({ ...daily, lastGenerated: "2026-12-30" }, "2026-12-30", 50)).toEqual([]);
    // Mobile advanced startDate past an old lastGenerated.
    expect(nextRecurringDueDate({ ...daily, startDate: "2026-12-29", lastGenerated: "2026-12-10" })).toBe("2026-12-29");
  });

  test("weekly rules follow the selected weekday", () => {
    expect(firstRecurringDateOnOrAfter("2026-12-30", { frequency: "weekly", dayOfWeek: 1, dayOfMonth: null, monthOfYear: null })).toBe("2027-01-04");
  });

  test("rejects impossible dates and builds ids the sync API accepts", () => {
    expect([isDateKey("2026-02-30"), isDateKey("2026-12-9"), isDateKey("2026-12-30")]).toEqual([false, false, true]);
    expect(() => takeDueRecurringDates(rule({ startDate: "besok" }), "2026-12-30", 1)).toThrow("Invalid recurring date");
    expect(recurringEntryId("rule", "2026-12-30")).toBe("auto-rule-2026-12-30");
  });
});
