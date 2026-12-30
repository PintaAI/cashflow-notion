import { AsyncLocalStorage } from "node:async_hooks";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { ZodError } from "zod";
import { prisma } from "@/lib/db";
import { getAllRates } from "@/lib/exchange-rates";
import { convertFromIdr, convertToIdr } from "@/lib/currency";

interface MCPContext {
  managementId: string;
  userId: string;
  scopes: string[];
}

export interface UserCurrencyContext {
  currency: string;
  rate: number;
}

export const managementContext = new AsyncLocalStorage<MCPContext>();

export function ok(message: string, data?: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: data === undefined ? message : `${message}\n\n${JSON.stringify(data, null, 2)}` }],
    ...(data === undefined ? {} : { structuredContent: { data } }),
  };
}

export function toolError(error: unknown): CallToolResult {
  const message = error instanceof ZodError
    ? error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")
    : error instanceof Error ? error.message : "Unknown error";
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);

  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function getManagementId(): string {
  const ctx = managementContext.getStore();
  if (!ctx) {
    console.error("MCP: No management context available - managementId not set. Context may have been lost through async boundaries.");
    throw new Error("No management context");
  }
  return ctx.managementId;
}

export function getUserId(): string {
  const ctx = managementContext.getStore();
  if (!ctx) throw new Error("No management context");
  return ctx.userId;
}

export function requireMcpScope(scope: string): void {
  const ctx = managementContext.getStore();
  if (!ctx?.scopes.includes(scope)) throw new Error(`Missing required OAuth scope: ${scope}`);
}

export async function getUserCurrencyContext(): Promise<UserCurrencyContext> {
  const userId = getUserId();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { currency: true },
  });
  const currency = user?.currency ?? "IDR";
  if (currency === "IDR") return { currency, rate: 1 };

  const rates = await getAllRates();
  return { currency, rate: rates[currency] ?? 1 };
}

export async function toIdrAmount(nominal: number, ctx?: UserCurrencyContext): Promise<number> {
  const { currency, rate } = ctx ?? await getUserCurrencyContext();
  if (currency === "IDR") return nominal;
  return Math.round(convertToIdr(nominal, currency, rate));
}

export function fromIdrAmount(amount: number, ctx: UserCurrencyContext): number {
  if (ctx.currency === "IDR") return amount;
  return convertFromIdr(amount, ctx.currency, ctx.rate);
}

export interface McpWallet {
  id: string;
  name: string;
  category: string | null;
  role: string;
  memberCount: number;
  isActive: boolean;
}

/** Wallets the current user belongs to; the active one is the request's default wallet. */
export async function listUserWallets(): Promise<McpWallet[]> {
  const activeId = getManagementId();
  const memberships = await prisma.managementMember.findMany({
    where: { userId: getUserId() },
    include: { management: { select: { id: true, name: true, category: true, _count: { select: { members: true } } } } },
    orderBy: { joinedAt: "asc" },
  });
  return memberships.map(({ management, role }) => ({
    id: management.id,
    name: management.name,
    category: management.category,
    role,
    memberCount: management._count.members,
    isActive: management.id === activeId,
  }));
}

/**
 * Resolves a wallet by id or case-insensitive name among the user's wallets.
 * Without a reference it returns the request's active wallet.
 */
export async function resolveWallet(ref?: string, wallets?: McpWallet[]): Promise<McpWallet> {
  const all = wallets ?? await listUserWallets();
  const value = ref?.trim();
  const available = () => all.map((wallet) => wallet.name).join(", ");
  if (!value) {
    const active = all.find((wallet) => wallet.isActive);
    if (!active) throw new Error(`No active wallet. Pass wallet as one of: ${available()}`);
    return active;
  }
  const byId = all.find((wallet) => wallet.id === value);
  if (byId) return byId;
  const byName = all.filter((wallet) => wallet.name.toLowerCase() === value.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`More than one wallet is named "${value}". Use its id instead.`);
  throw new Error(`Wallet "${value}" not found. Available wallets: ${available()}`);
}

/** Real wallet balances in IDR, investment transfers included. */
export async function getWalletBalances(walletIds: string[]): Promise<Map<string, number>> {
  const rows = await prisma.entry.groupBy({
    by: ["managementId", "io"],
    where: { managementId: { in: walletIds }, deletedAt: null },
    _sum: { nominal: true },
  });
  const balances = new Map(walletIds.map((id) => [id, 0]));
  for (const row of rows) {
    if (!row.managementId) continue;
    const sign = row.io === "Income" ? 1 : row.io === "Expenses" ? -1 : 0;
    balances.set(row.managementId, (balances.get(row.managementId) ?? 0) + sign * (row._sum.nominal ?? 0));
  }
  return balances;
}
