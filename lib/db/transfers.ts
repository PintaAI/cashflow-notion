import { prisma } from "@/lib/db/client";
import { entryCreatorSelect, toEntry } from "@/lib/db/entries";
import type { CashflowEntry, IOType } from "@/lib/db/types";
import { SUPPORTED_CURRENCIES } from "@/lib/currency";

const VALID_CURRENCIES = new Set(SUPPORTED_CURRENCIES.map((currency) => currency.code));

async function ensureTransferCategory(managementId: string, name: "Transfer In" | "Transfer Out", io: IOType) {
  const existing = await prisma.category.findFirst({
    where: { managementId, name },
    select: { id: true },
  });
  if (existing) return existing.id;

  const category = await prisma.category.create({
    data: {
      managementId,
      name,
      color: io === "Income" ? "green" : "gray",
      icon: io === "Income" ? "MoneyReceiveIcon" : "MoneySendIcon",
    },
    select: { id: true },
  });
  return category.id;
}

function todayDateKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * Moves money between two wallets as an expense in the source and income in the
 * destination. Callers must check that the user belongs to both wallets.
 */
export async function createWalletTransfer(data: {
  fromManagementId: string;
  toManagementId: string;
  userId: string;
  nominal: number;
  originalNominal?: number;
  originalCurrency?: string;
  exchangeRateToIdr?: number;
  exchangeRateAt?: Date;
  date?: string;
  note?: string;
}): Promise<{ fromEntry: CashflowEntry; toEntry: CashflowEntry }> {
  if (data.fromManagementId === data.toManagementId) {
    throw new Error("Destination wallet must be different");
  }
  if (data.nominal <= 0) {
    throw new Error("Amount must be greater than 0");
  }

  const [fromManagement, toManagement] = await Promise.all([
    prisma.management.findUnique({ where: { id: data.fromManagementId }, select: { name: true, category: true } }),
    prisma.management.findUnique({ where: { id: data.toManagementId }, select: { name: true, category: true } }),
  ]);
  if (!fromManagement || !toManagement) throw new Error("Wallet not found");
  const isInvestmentTransfer = fromManagement.category === "INVESTMENT" || toManagement.category === "INVESTMENT";

  const date = data.date ?? todayDateKey();
  const note = data.note?.trim();
  const fromName = note || `Transfer to ${toManagement.name}`;
  const toName = note || `Transfer from ${fromManagement.name}`;
  const originalNominal = data.originalNominal ?? data.nominal;
  const originalCurrency = data.originalCurrency ?? "IDR";
  const exchangeRateToIdr = data.exchangeRateToIdr ?? 1;
  const exchangeRateAt = data.exchangeRateAt ?? new Date();

  if (!Number.isFinite(originalNominal) || originalNominal <= 0) {
    throw new Error("Original amount must be greater than 0");
  }
  if (!VALID_CURRENCIES.has(originalCurrency)) {
    throw new Error("Invalid original currency");
  }
  if (!Number.isFinite(exchangeRateToIdr) || exchangeRateToIdr <= 0) {
    throw new Error("Exchange rate must be greater than 0");
  }

  const [fromCategoryId, toCategoryId] = await Promise.all([
    ensureTransferCategory(data.fromManagementId, "Transfer Out", "Expenses"),
    ensureTransferCategory(data.toManagementId, "Transfer In", "Income"),
  ]);

  const shared = {
    nominal: data.nominal,
    originalNominal,
    originalCurrency,
    exchangeRateToIdr,
    exchangeRateAt,
    date,
    isInvestmentTransfer,
    createdById: data.userId,
  };
  const include = { category: true, createdBy: { select: entryCreatorSelect } } as const;

  const [fromEntry, destinationEntry] = await prisma.$transaction([
    prisma.entry.create({
      data: { ...shared, managementId: data.fromManagementId, name: fromName, categoryId: fromCategoryId, io: "Expenses" },
      include,
    }),
    prisma.entry.create({
      data: { ...shared, managementId: data.toManagementId, name: toName, categoryId: toCategoryId, io: "Income" },
      include,
    }),
  ]);

  return { fromEntry: toEntry(fromEntry), toEntry: toEntry(destinationEntry) };
}
