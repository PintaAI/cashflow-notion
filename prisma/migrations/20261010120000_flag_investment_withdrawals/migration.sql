-- Transfers out of INVESTMENT wallets are money movements too. Flag them and
-- bump "updatedAt" so incremental mobile entry sync pulls the new flag.

-- 1. Transfer legs living inside INVESTMENT wallets (both directions).
UPDATE "Entry" e
SET "isInvestmentTransfer" = true, "updatedAt" = now()
FROM "Management" m
WHERE m."id" = e."managementId"
  AND m."category" = 'INVESTMENT'
  AND e."isInvestmentTransfer" = false
  AND e."deletedAt" IS NULL
  AND (e."name" LIKE 'Transfer to %'
    OR e."name" LIKE 'Transfer from %'
    OR e."categoryId" IN (SELECT "id" FROM "Category" WHERE "name" IN ('Transfer In', 'Transfer Out')));

-- 2. Mobile/MCP withdrawals: "Transfer from <investment wallet>[ · note]" in a
--    wallet sharing a member with that investment wallet.
UPDATE "Entry" e
SET "isInvestmentTransfer" = true, "updatedAt" = now()
FROM "Management" x
WHERE x."category" = 'INVESTMENT'
  AND e."managementId" <> x."id"
  AND e."isInvestmentTransfer" = false
  AND e."deletedAt" IS NULL
  AND e."io"::text = 'Income'
  AND (e."name" = 'Transfer from ' || x."name"
    OR left(e."name", length('Transfer from ' || x."name") + 3) = 'Transfer from ' || x."name" || ' · ')
  AND EXISTS (
    SELECT 1 FROM "ManagementMember" a
    JOIN "ManagementMember" b ON b."userId" = a."userId"
    WHERE a."managementId" = x."id" AND b."managementId" = e."managementId"
  );

-- 3. Web withdrawals: the "Transfer In" leg paired with a flagged "Transfer Out"
--    leg in an INVESTMENT wallet, matched by the value signature both share.
UPDATE "Entry" e
SET "isInvestmentTransfer" = true, "updatedAt" = now()
FROM "Entry" t
JOIN "Category" tc ON tc."id" = t."categoryId"
JOIN "Management" tm ON tm."id" = t."managementId"
WHERE t."isInvestmentTransfer" = true
  AND tm."category" = 'INVESTMENT'
  AND tc."name" = 'Transfer Out'
  AND e."isInvestmentTransfer" = false
  AND e."categoryId" IN (SELECT "id" FROM "Category" WHERE "name" = 'Transfer In')
  AND t."managementId" <> e."managementId"
  AND t."createdById" IS NOT DISTINCT FROM e."createdById"
  AND t."date" IS NOT DISTINCT FROM e."date"
  AND t."nominal" = e."nominal"
  AND t."originalNominal" IS NOT DISTINCT FROM e."originalNominal"
  AND t."originalCurrency" IS NOT DISTINCT FROM e."originalCurrency"
  AND t."exchangeRateToIdr" IS NOT DISTINCT FROM e."exchangeRateToIdr"
  AND (e."name" = 'Transfer from ' || tm."name" OR e."name" NOT LIKE 'Transfer from %')
  AND t."deletedAt" IS NULL
  AND e."deletedAt" IS NULL;
