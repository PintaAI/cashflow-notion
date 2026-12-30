import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createRecurringEntry, deleteRecurringEntry, getRecurringEntries, updateRecurringEntry } from "@/lib/db/recurring";
import { prisma } from "@/lib/db/client";
import type { RecurringEntryData } from "@/lib/db/types";
import { todayInAppTimezone } from "@/lib/date";
import { isDateKey, nextRecurringDueDate, resolveRecurringRule } from "@/lib/recurring-schedule";
import { fromIdrAmount, getUserCurrencyContext, listUserWallets, ok, requireMcpScope, resolveWallet, toIdrAmount, toolError, type UserCurrencyContext } from "./utils";

const date = z.string().refine(isDateKey, "must be a valid YYYY-MM-DD date");

function describe(entry: RecurringEntryData, wallet: string, currency: UserCurrencyContext) {
  const next = entry.active ? nextRecurringDueDate(entry) : null;
  return {
    id: entry.id, wallet, name: entry.name, amount: fromIdrAmount(entry.nominal, currency), currency: currency.currency,
    io: entry.io, category: entry.categoryName, frequency: entry.frequency,
    day_of_week: entry.dayOfWeek, day_of_month: entry.dayOfMonth, month_of_year: entry.monthOfYear,
    end_date: entry.endDate, active: entry.active,
    next_date: next && (!entry.endDate || next <= entry.endDate) ? next : null,
  };
}

export function registerRecurringTools(server: McpServer, annotations: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean }) {
  server.registerTool("cashflow_recurring", {
    title: "Automatic Cashflow Records",
    description: "List, create, update, pause, resume, or delete rules that record an income or expense automatically every day, week, month, or year. Due records are added when the user next opens the app or the web dashboard, including dates missed since start_date, so use a past start_date only on purpose. Monthly and yearly rules on day 29-31 use the last day of shorter months. Deleting a rule keeps records it already made. Amounts are in the user's preferred currency.",
    annotations,
    inputSchema: z.object({
      action: z.enum(["list", "create", "update", "pause", "resume", "delete"]),
      wallet: z.string().trim().min(1).optional().describe("Wallet id or exact name from cashflow_wallets. Defaults to the active wallet."),
      id: z.string().optional().describe("Rule id, required for update, pause, resume, and delete."),
      name: z.string().trim().min(1).optional(),
      amount: z.number().positive().optional(),
      io: z.enum(["Income", "Expenses"]).optional(),
      category: z.string().optional().describe("Existing category name in the wallet; see cashflow_overview."),
      frequency: z.enum(["daily", "weekly", "monthly", "yearly"]).optional(),
      start_date: date.optional().describe("First date, YYYY-MM-DD. It sets the weekday, day of month, or month and day the rule repeats on. Required for create, and for update when frequency changes."),
      end_date: date.nullable().optional().describe("Inclusive last date, or null for none."),
    }),
  }, async (input) => {
    try {
      requireMcpScope(input.action === "list" ? "cashflow:read" : "cashflow:write");
      const wallets = await listUserWallets();
      const currency = await getUserCurrencyContext();
      if (input.action === "list") {
        const wallet = await resolveWallet(input.wallet, wallets);
        const entries = await getRecurringEntries(wallet.id);
        return ok(`Found ${entries.length} automatic record${entries.length === 1 ? "" : "s"} in ${wallet.name}.`, {
          wallet: wallet.name, today: todayInAppTimezone(), rules: entries.map((entry) => describe(entry, wallet.name, currency)),
        });
      }

      let wallet = input.action === "create" ? await resolveWallet(input.wallet, wallets) : null;
      let current: RecurringEntryData | undefined;
      if (!wallet) {
        if (!input.id) throw new Error("id is required; find it with action list");
        const row = await prisma.recurringEntry.findFirst({
          where: { id: input.id, managementId: { in: wallets.map((item) => item.id) } }, select: { managementId: true },
        });
        if (!row) throw new Error("Automatic record not found");
        wallet = await resolveWallet(row.managementId, wallets);
        current = (await getRecurringEntries(wallet.id)).find((entry) => entry.id === input.id);
      }
      if (input.action === "delete") {
        await deleteRecurringEntry(input.id!, wallet.id);
        return ok(`Automatic record deleted from ${wallet.name}.`, { id: input.id });
      }
      if (input.action === "pause" || input.action === "resume") {
        const entry = await updateRecurringEntry(input.id!, { active: input.action === "resume" }, wallet.id);
        return ok(`Automatic record ${input.action}d.`, describe(entry, wallet.name, currency));
      }

      let categoryId: string | undefined;
      if (input.category) {
        const categories = await prisma.category.findMany({ where: { managementId: wallet.id }, select: { id: true, name: true } });
        categoryId = categories.find((item) => item.name === input.category)?.id;
        if (!categoryId) throw new Error(`Category "${input.category}" not found in ${wallet.name}. Available: ${categories.map((item) => item.name).join(", ")}`);
      }
      const nominal = input.amount === undefined ? undefined : await toIdrAmount(input.amount, currency);
      const startDate = input.start_date ?? current?.startDate;
      if (input.end_date && startDate && input.end_date < startDate) throw new Error("end_date must be on or after start_date");
      if (input.action === "update" && input.frequency && input.frequency !== current?.frequency && !input.start_date) throw new Error("start_date is required when frequency changes");
      const frequency = input.frequency ?? current?.frequency;
      const anchor = input.start_date && frequency
        ? resolveRecurringRule({ frequency, dayOfWeek: null, dayOfMonth: null, monthOfYear: null }, input.start_date)
        : null;
      const schedule = anchor ? {
        dayOfWeek: frequency === "weekly" ? anchor.dayOfWeek : null,
        dayOfMonth: frequency === "monthly" || frequency === "yearly" ? anchor.dayOfMonth : null,
        monthOfYear: frequency === "yearly" ? anchor.monthOfYear : null,
        startDate: input.start_date!,
      } : null;

      if (input.action === "create") {
        if (!input.name || !nominal || !input.io || !input.frequency || !schedule) throw new Error("name, amount, io, frequency, and start_date are required");
        const entry = await createRecurringEntry({
          managementId: wallet.id, name: input.name, nominal, io: input.io, frequency: input.frequency,
          categoryId: categoryId ?? null, reminderTime: "09:00", endDate: input.end_date ?? null, ...schedule,
        });
        return ok(`Automatic record created in ${wallet.name}.`, describe(entry, wallet.name, currency));
      }
      const entry = await updateRecurringEntry(input.id!, {
        name: input.name, nominal, io: input.io, frequency: input.frequency, categoryId, endDate: input.end_date, ...(schedule ?? {}),
      }, wallet.id);
      return ok("Automatic record updated.", describe(entry, wallet.name, currency));
    } catch (error) { return toolError(error); }
  });
}
