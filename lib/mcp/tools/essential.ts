import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createEntry, deleteEntry, getSummary, prisma, updateEntry } from "@/lib/db";
import { habitLogPayloadSchema, itemExceptionPayloadSchema, itemPayloadSchema } from "@/lib/lifeflow/contract";
import { resolveLifeFlowDay } from "@/lib/lifeflow/resolve-day";
import { registerLifeFlowTools } from "./lifeflow";
import { createWalletTransfer } from "@/lib/db/transfers";
import { fromIdrAmount, getUserCurrencyContext, getUserId, getWalletBalances, isValidDate, listUserWallets, ok, requireMcpScope, resolveWallet, toIdrAmount, toolError, type McpWallet } from "./utils";

const readAnnotations = { readOnlyHint: true, openWorldHint: false };
const writeAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const walletField = z.string().trim().min(1).optional()
  .describe("Wallet id or exact name from cashflow_wallets. Defaults to the active wallet.");

async function categoryNames(managementId: string) {
  const categories = await prisma.category.findMany({ where: { managementId }, select: { name: true }, orderBy: { name: "asc" } });
  return categories.map((category) => category.name);
}

export function registerEssentialTools(server: McpServer) {
  server.registerTool("cashflow_wallets", {
    title: "Cashflow Wallets",
    description: "List the user's wallets with their real balances (investment transfers included) and the total assets across all wallets. Amounts are in the user's preferred currency. Use a wallet's id or name as `wallet` in the other cashflow tools.",
    annotations: readAnnotations,
    inputSchema: z.object({}),
  }, async () => {
    try {
      requireMcpScope("cashflow:read");
      const [wallets, currency] = await Promise.all([listUserWallets(), getUserCurrencyContext()]);
      const balances = await getWalletBalances(wallets.map((wallet) => wallet.id));
      const totalAssets = wallets.reduce((total, wallet) => total + (balances.get(wallet.id) ?? 0), 0);
      return ok(`Found ${wallets.length} wallet${wallets.length === 1 ? "" : "s"}.`, {
        currency: currency.currency,
        totalAssets: fromIdrAmount(totalAssets, currency),
        wallets: wallets.map((wallet) => ({
          ...wallet,
          balance: fromIdrAmount(balances.get(wallet.id) ?? 0, currency),
        })),
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("cashflow_overview", {
    title: "Cashflow Overview",
    description: "Summarize one wallet and list its recent entries, optionally filtered by date or type. The balance is the wallet's real balance; income and expenses exclude investment transfers. Also returns the wallet's category names for cashflow_record.",
    annotations: readAnnotations,
    inputSchema: z.object({
      wallet: walletField,
      date: z.string().optional().describe("Only entries on this date, YYYY-MM-DD."),
      io: z.enum(["Income", "Expenses"]).optional(),
      limit: z.number().int().min(1).max(50).default(10),
    }),
  }, async ({ wallet: walletRef, date, io, limit }) => {
    try {
      requireMcpScope("cashflow:read");
      if (date && !isValidDate(date)) throw new Error("date must be YYYY-MM-DD");
      const wallet = await resolveWallet(walletRef);
      const [summary, entries, categories, currency] = await Promise.all([
        getSummary(wallet.id),
        prisma.entry.findMany({
          where: { managementId: wallet.id, date, io, deletedAt: null }, include: { category: true },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: limit,
        }),
        categoryNames(wallet.id),
        getUserCurrencyContext(),
      ]);
      return ok(`Cashflow overview for ${wallet.name}.`, {
        wallet: { id: wallet.id, name: wallet.name },
        currency: currency.currency,
        summary: {
          income: fromIdrAmount(summary.totalIncome, currency),
          expenses: fromIdrAmount(summary.totalExpenses, currency),
          balance: fromIdrAmount(summary.balance, currency),
        },
        categories,
        entries: entries.map((entry) => ({
          id: entry.id, name: entry.name, amount: fromIdrAmount(entry.nominal, currency),
          ...(entry.originalCurrency && entry.originalCurrency !== currency.currency
            ? { original: { amount: entry.originalNominal, currency: entry.originalCurrency } }
            : {}),
          io: entry.io, date: entry.date, category: entry.category?.name ?? null,
          isInvestmentTransfer: entry.isInvestmentTransfer,
        })),
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("cashflow_record", {
    title: "Manage Cashflow Record",
    description: "Create, update, or delete one income or expense record in a wallet. Amounts are in the user's preferred currency. For update and delete, the wallet is found from the record id when wallet is omitted. To move money between wallets use cashflow_transfer instead.",
    annotations: writeAnnotations,
    inputSchema: z.object({
      action: z.enum(["create", "update", "delete"]),
      wallet: walletField,
      id: z.string().optional().describe("Record id, required for update and delete."),
      name: z.string().trim().min(1).optional(),
      amount: z.number().positive().optional(),
      io: z.enum(["Income", "Expenses"]).optional(),
      date: z.string().optional().describe("YYYY-MM-DD"),
      category: z.string().optional().describe("Existing category name in the wallet; see cashflow_overview."),
    }),
  }, async ({ action, wallet: walletRef, id, name, amount, io, date, category }) => {
    try {
      requireMcpScope("cashflow:write");
      if (date && !isValidDate(date)) throw new Error("date must be YYYY-MM-DD");
      const wallets = await listUserWallets();
      let wallet: McpWallet;
      if (action !== "create" && !walletRef) {
        if (!id) throw new Error("id is required");
        const entry = await prisma.entry.findFirst({
          where: { id, deletedAt: null, managementId: { in: wallets.map((item) => item.id) } },
          select: { managementId: true },
        });
        if (!entry?.managementId) throw new Error("Entry not found");
        wallet = await resolveWallet(entry.managementId, wallets);
      } else {
        wallet = await resolveWallet(walletRef, wallets);
      }
      if (category && !(await categoryNames(wallet.id)).includes(category)) {
        throw new Error(`Category "${category}" not found in ${wallet.name}. Available: ${(await categoryNames(wallet.id)).join(", ")}`);
      }
      if (action === "delete") {
        if (!id) throw new Error("id is required");
        await deleteEntry(id, wallet.id);
        return ok(`Cashflow record deleted from ${wallet.name}.`, { id, wallet: wallet.name });
      }
      const currency = await getUserCurrencyContext();
      const nominal = amount === undefined ? undefined : await toIdrAmount(amount, currency);
      const snapshot = amount === undefined ? {} : {
        originalNominal: amount, originalCurrency: currency.currency,
        exchangeRateToIdr: currency.currency === "IDR" ? 1 : 1 / currency.rate, exchangeRateAt: new Date(),
      };
      if (action === "create") {
        if (!name || !amount || !io || !date || !category) throw new Error("name, amount, io, date, and category are required");
        const entry = await createEntry({ name, nominal: nominal!, ...snapshot, io, date, category, managementId: wallet.id, userId: getUserId() });
        return ok(`Cashflow record created in ${wallet.name}.`, { wallet: wallet.name, entry });
      }
      if (!id) throw new Error("id is required");
      const entry = await updateEntry(id, { name, nominal, io, date, category, managementId: wallet.id, ...snapshot });
      return ok(`Cashflow record updated in ${wallet.name}.`, { wallet: wallet.name, entry });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("cashflow_transfer", {
    title: "Transfer Between Wallets",
    description: "Move money from one of the user's wallets to another. Records an expense in the source wallet and income in the destination wallet; transfers to or from an investment wallet are kept out of income and expense totals. Amounts are in the user's preferred currency.",
    annotations: writeAnnotations,
    inputSchema: z.object({
      from: walletField.describe("Source wallet id or name. Defaults to the active wallet."),
      to: z.string().trim().min(1).describe("Destination wallet id or name."),
      amount: z.number().positive(),
      date: z.string().optional().describe("YYYY-MM-DD, defaults to today."),
      note: z.string().trim().min(1).optional().describe("Optional name for both records."),
    }),
  }, async ({ from, to, amount, date, note }) => {
    try {
      requireMcpScope("cashflow:write");
      if (date && !isValidDate(date)) throw new Error("date must be YYYY-MM-DD");
      const wallets = await listUserWallets();
      const [source, destination] = await Promise.all([resolveWallet(from, wallets), resolveWallet(to, wallets)]);
      const currency = await getUserCurrencyContext();
      const { fromEntry, toEntry } = await createWalletTransfer({
        fromManagementId: source.id,
        toManagementId: destination.id,
        userId: getUserId(),
        nominal: await toIdrAmount(amount, currency),
        originalNominal: amount,
        originalCurrency: currency.currency,
        exchangeRateToIdr: currency.currency === "IDR" ? 1 : 1 / currency.rate,
        date,
        note,
      });
      return ok(`Transferred ${amount} ${currency.currency} from ${source.name} to ${destination.name}.`, {
        from: { wallet: source.name, entryId: fromEntry.id },
        to: { wallet: destination.name, entryId: toEntry.id },
        amount,
        currency: currency.currency,
        date: fromEntry.date,
      });
    } catch (error) { return toolError(error); }
  });

  server.registerTool("lifeflow_today", {
    title: "LifeFlow Day",
    description: "Return unified habit and event occurrences for one floating local date. Recurrence is virtual, inclusive end dates and exceptions are applied, and habit completion is attached.",
    annotations: readAnnotations,
    inputSchema: z.object({ date: z.string().describe("Local calendar date in YYYY-MM-DD format.") }),
  }, async ({ date }) => {
    try {
      requireMcpScope("lifeflow:read");
      if (!isValidDate(date)) throw new Error("date must be YYYY-MM-DD");
      const entities = await prisma.lifeFlowEntity.findMany({
        where: { userId: getUserId(), deletedAt: null },
      });
      const parseKind = <T>(kind: string, schema: z.ZodType<T>) => entities
        .filter((item) => item.kind === kind)
        .map((item) => schema.parse(item.payload));
       const items = parseKind("item", itemPayloadSchema);
       const logs = parseKind("habit_log", habitLogPayloadSchema).filter((log) => log.date === date);
       const occurrences = resolveLifeFlowDay(date, items, parseKind("item_exception", itemExceptionPayloadSchema), logs);
       return ok("LifeFlow day ready.", {
         date,
         occurrences,
      });
    } catch (error) { return toolError(error); }
  });
  registerLifeFlowTools(server, writeAnnotations);
}
