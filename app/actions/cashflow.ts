"use server";

import {
  getAllEntries,
  getSummary,
  createEntry,
  updateEntry,
  deleteEntry,
  getEntries,
  countEntries,
  getEntriesFiltered,
  getEntriesByIOPaginated,
  getCalendarEntries,
} from "@/lib/db";
import type { CashflowEntry, CashflowSummary, IOType, CategoryType, CalendarDayData } from "@/lib/db";
import { assertManagementAccess, resolveManagementId, getSession } from "@/lib/management";
import { checkBudgetAlerts } from "@/lib/budget-alerts";
import { prisma } from "@/lib/db";
import { entryCreatorSelect, toEntry as mapDbEntry } from "@/lib/db/entries";
import { createWalletTransfer } from "@/lib/db/transfers";
import { isUniqueConstraintError } from "@/lib/api/client-id";

export async function fetchAllEntries(managementId?: string): Promise<CashflowEntry[]> {
  managementId = await resolveManagementId(managementId);
  return getAllEntries(managementId);
}

export async function fetchSummary(managementId?: string): Promise<CashflowSummary> {
  managementId = await resolveManagementId(managementId);
  return getSummary(managementId);
}

export async function fetchEntriesPage(options?: {
  managementId?: string;
  pageSize?: number;
  skip?: number;
}): Promise<{
  entries: CashflowEntry[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const managementId = await resolveManagementId(options?.managementId);
  return getEntries({
    pageSize: options?.pageSize ?? 20,
    skip: options?.skip ?? 0,
    managementId,
  });
}

export async function fetchEntriesFiltered(options?: {
  managementId?: string;
  pageSize?: number;
  skip?: number;
  io?: IOType;
  date?: string;
  createdById?: string | null;
}): Promise<{
  entries: CashflowEntry[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const managementId = await resolveManagementId(options?.managementId);
  return getEntriesFiltered({
    pageSize: options?.pageSize ?? 20,
    skip: options?.skip ?? 0,
    io: options?.io,
    date: options?.date,
    createdById: options?.createdById,
    managementId,
  });
}

export async function fetchIncomeEntries(options?: {
  managementId?: string;
  pageSize?: number;
  skip?: number;
}): Promise<{
  entries: CashflowEntry[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const managementId = await resolveManagementId(options?.managementId);
  return getEntriesByIOPaginated("Income", {
    pageSize: options?.pageSize ?? 20,
    skip: options?.skip ?? 0,
    managementId,
  });
}

export async function fetchExpensesEntries(options?: {
  managementId?: string;
  pageSize?: number;
  skip?: number;
}): Promise<{
  entries: CashflowEntry[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const managementId = await resolveManagementId(options?.managementId);
  return getEntriesByIOPaginated("Expenses", {
    pageSize: options?.pageSize ?? 20,
    skip: options?.skip ?? 0,
    managementId,
  });
}

export async function fetchCategoryEntries(category: string, filters?: {
  managementId?: string;
  from?: string;
  to?: string;
  limit?: number;
}): Promise<CashflowEntry[]> {
  const managementId = await resolveManagementId(filters?.managementId);
  const endDate = filters?.to
    ? (() => {
        const [y, m, d] = filters.to.split("-").map(Number);
        const next = new Date(y, m - 1, d);
        next.setDate(next.getDate() + 1);
        return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
      })()
    : undefined;
  const result = await getEntriesFiltered({
    pageSize: filters?.limit ?? 50,
    skip: 0,
    category,
    startDate: filters?.from,
    endDate,
    managementId,
  });
  return result.entries;
}

export async function fetchTotalCount(managementId?: string): Promise<number> {
  managementId = await resolveManagementId(managementId);
  return countEntries(managementId);
}

export async function addEntry(data: {
  clientId?: string;
  managementId?: string;
  name: string;
  nominal: number;
  originalNominal?: number;
  originalCurrency?: string;
  exchangeRateToIdr?: number;
  exchangeRateAt?: Date;
  category?: CategoryType;
  date?: string;
  io?: IOType;
}): Promise<CashflowEntry> {
  const managementId = await resolveManagementId(data.managementId);
  const session = await getSession();
  if (data.clientId) {
    const existing = await prisma.entry.findFirst({
      where: { id: data.clientId, managementId, deletedAt: null },
      include: { category: true, createdBy: { select: entryCreatorSelect } },
    });
    if (existing) return mapDbEntry(existing);
  }
  let entry: CashflowEntry;
  try {
    entry = await createEntry({ ...data, id: data.clientId, managementId, userId: session?.user.id });
  } catch (error) {
    if (!data.clientId || !isUniqueConstraintError(error)) throw error;
    const existing = await prisma.entry.findFirst({
      where: { id: data.clientId, managementId, deletedAt: null },
      include: { category: true, createdBy: { select: entryCreatorSelect } },
    });
    if (!existing) throw error;
    entry = mapDbEntry(existing);
  }

  if (data.io === "Expenses" && data.category) {
    const cat = await prisma.category.findFirst({ where: { name: data.category, managementId } });
    if (cat) {
      checkBudgetAlerts(managementId, { categoryId: cat.id, io: data.io, date: data.date });
    }
  }

  return entry;
}

export async function editEntry(
  pageId: string,
  data: Partial<{
    managementId: string;
    name: string;
    nominal: number;
    originalNominal: number;
    originalCurrency: string;
    exchangeRateToIdr: number;
    exchangeRateAt: Date;
    category: CategoryType;
    date: string;
    io: IOType;
    createdById: string | null;
  }>
): Promise<CashflowEntry> {
  const managementId = await resolveManagementId(data.managementId);
  const entry = await updateEntry(pageId, { ...data, managementId });

  if (data.io === "Expenses" && data.category) {
    const cat = await prisma.category.findFirst({ where: { name: data.category, managementId } });
    if (cat) {
      checkBudgetAlerts(managementId, { categoryId: cat.id, io: data.io, date: data.date });
    }
  }

  return entry;
}

export async function removeEntry(pageId: string, managementId?: string): Promise<void> {
  managementId = await resolveManagementId(managementId);
  const entry = await prisma.entry.findFirst({
    where: { id: pageId, managementId, deletedAt: null },
    select: { id: true },
  });
  if (!entry) throw new Error("Entry not found");
  return deleteEntry(pageId, managementId);
}

export async function transferBetweenManagements(data: {
  fromManagementId?: string;
  toManagementId: string;
  nominal: number;
  originalNominal?: number;
  originalCurrency?: string;
  exchangeRateToIdr?: number;
  exchangeRateAt?: Date;
  date?: string;
  note?: string;
}): Promise<{ fromEntry: CashflowEntry; toEntry: CashflowEntry }> {
  const fromManagementId = await resolveManagementId(data.fromManagementId);
  const { session } = await assertManagementAccess(data.toManagementId);

  return createWalletTransfer({ ...data, fromManagementId, userId: session.user.id });
}

export async function fetchCalendarEntries(
  year: number,
  month: number,
  io?: IOType,
  managementId?: string,
): Promise<Record<string, CalendarDayData>> {
  managementId = await resolveManagementId(managementId);
  return getCalendarEntries(managementId, year, month, io);
}
