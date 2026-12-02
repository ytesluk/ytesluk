-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "provider" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "billingRef" TEXT,
ADD COLUMN     "trialEndsAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "BillingEvent" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "tenantId" UUID,
    "outcome" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillingEvent_tenantId_createdAt_idx" ON "BillingEvent"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingEvent_provider_dedupKey_key" ON "BillingEvent"("provider", "dedupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Tenant_billingRef_key" ON "Tenant"("billingRef");


-- Plans as sold: 1 month free, then Pequena (R$ 199), Média (R$ 399) or Grande (price on request).
-- No message limit on any plan (the WCO team recommends the plan for each operation).
UPDATE "Plan" SET "name" = 'Teste grátis', "monthlyFee" = 0, "includedIntents" = 1000000000 WHERE "code" = 'FREE';
UPDATE "Plan" SET "name" = 'Pequena', "monthlyFee" = 199, "includedIntents" = 1000000000 WHERE "code" = 'STARTER';
UPDATE "Plan" SET "name" = 'Média', "monthlyFee" = 399, "includedIntents" = 1000000000 WHERE "code" = 'PRO';
UPDATE "Plan" SET "name" = 'Grande', "monthlyFee" = 0, "includedIntents" = 1000000000 WHERE "code" = 'ENTERPRISE';
