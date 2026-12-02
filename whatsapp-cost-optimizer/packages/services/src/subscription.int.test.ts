import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Role } from "@wco/domain";
import { migrateTestDatabase, truncateAll, useTestEnv } from "@wco/testing";
import { createAppContext, createIntent, ingestCaktoWebhook, seedAll, signup, startCheckout, subscriptionStatus, type Actor, type AppContext } from "./index";

/**
 * Integration tests (PostgreSQL + Redis) of the WCO's own subscription: free month, Cakto checkout
 * and Cakto webhooks (signed as docs.cakto.com.br "Guia de Webhooks" describes), and the savings
 * pausing when the trial ends without a paid plan.
 */
const SECRET = "cakto-test-secret-0123456789";
const PEQUENA = "https://pay.cakto.com.br/ofPeq01";
const MEDIA = "https://pay.cakto.com.br/ofMed02";
let ctx: AppContext;
let owner: Actor;
let tenantId: string;
let callback: string;

beforeAll(async () => {
  useTestEnv({ CAKTO_WEBHOOK_SECRET: SECRET, CAKTO_CHECKOUT_PEQUENA: PEQUENA, CAKTO_CHECKOUT_MEDIA: MEDIA, TRIAL_DAYS: "30" });
  migrateTestDatabase();
  ctx = createAppContext({ service: "test", subscribe: false });
  await truncateAll(ctx.db);
  await ctx.redis.flushdb();
  await seedAll(ctx, { demoHistory: false });
  const s = await signup(ctx, { companyName: "Loja Assinante", name: "Dona", email: "dona@assinante.test", password: "senha-forte-123", acceptTerms: true });
  tenantId = s.user.tenant.id;
  owner = { type: "USER", id: s.user.id, tenantId, role: Role.OWNER };
});

afterAll(async () => {
  await ctx?.close();
});

function delivery(event: string, data: Record<string, unknown> | Record<string, unknown>[], opts: { sign?: boolean; secret?: string; ts?: number } = {}) {
  const raw = Buffer.from(JSON.stringify({ secret: opts.secret ?? SECRET, event, data }));
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const signature = `v1=${createHmac("sha256", opts.secret ?? SECRET).update(`${ts}.`).update(raw).digest("hex")}`;
  return ingestCaktoWebhook(ctx, opts.sign === false ? { rawBody: raw } : { rawBody: raw, timestamp: ts, signature });
}

const order = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  status: "paid",
  callback,
  customer: { email: "alguem@outro.test" },
  offer: { id: "ofPeq01" },
  subscription: { id: "sub-1", recurrence_period: 30 },
  ...extra,
});

async function trialOver() {
  await ctx.db.tenant.update({ where: { id: tenantId }, data: { trialEndsAt: new Date(Date.now() - 1000) } });
  ctx.tenants.invalidate(tenantId);
}

describe("WCO subscription (trial + Cakto)", () => {
  it("a new account gets a free month with the savings on", async () => {
    const s = await subscriptionStatus(ctx, tenantId);
    expect(s).toMatchObject({ state: "TRIAL", savingsActive: true, trialDaysLeft: 30 });
  });

  it("the checkout link is the plan's Cakto link with an opaque token of the account", async () => {
    const r = await startCheckout(ctx, owner, { plan: "PEQUENA" });
    const url = new URL(r.url);
    expect(`${url.origin}${url.pathname}`).toBe(PEQUENA);
    callback = url.searchParams.get("callback")!;
    expect(callback).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(callback).not.toContain("dona");
    expect((await startCheckout(ctx, owner, { plan: "MEDIA" })).url).toContain(`callback=${callback}`); // same token
  });

  it("trial over without paying: the savings pause, messages still go out as asked", async () => {
    await trialOver();
    expect(await subscriptionStatus(ctx, tenantId)).toMatchObject({ state: "TRIAL_ENDED", savingsActive: false });
    const actor: Actor = { type: "SYSTEM", id: null, tenantId, role: Role.OWNER };
    const { connectMock } = await import("./onboarding");
    await connectMock(ctx, owner);
    const waba = await ctx.db.waba.findFirstOrThrow({ where: { tenantId } });
    await ctx.db.template.create({ data: { tenantId, wabaId: waba.id, name: "aviso_teste", language: "pt_BR", declaredCategory: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Seu pedido mudou.", params: [], parameterFormat: "NAMED" }] } });
    ctx.tenants.invalidate(tenantId);
    const r = await createIntent(ctx, actor, { customer: "+5511950007001", eventType: "order.status", entityId: "PED-1", template: { name: "aviso_teste", language: "pt_BR" }, data: {}, consent: { optIn: true, source: "test" }, optimization: { allowAggregation: true, allowSupersession: true, allowDeduplication: true } });
    const intent = await ctx.db.messageIntent.findUniqueOrThrow({ where: { id: r.intentId } });
    expect(intent).toMatchObject({ allowAggregation: false, allowSupersession: false, allowDeduplication: false, mustSendImmediately: true });
  });

  it("rejects unsigned or wrongly signed deliveries and stale timestamps", async () => {
    expect((await delivery("purchase_approved", order("o-bad"), { secret: "outro-segredo" })).status).toBe(401);
    expect((await delivery("purchase_approved", order("o-old"), { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    expect((await ctx.db.subscription.findUnique({ where: { tenantId } }))?.provider ?? null).toBeNull(); // still the free row
  });

  it("payment approved: the plan is active and the savings run again; a repeated delivery changes nothing", async () => {
    expect(await delivery("purchase_approved", order("o-1"))).toEqual({ status: 200, handled: 1 });
    const sub = await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub).toMatchObject({ plan: "STARTER", status: "ACTIVE", provider: "cakto", externalId: "sub-1" });
    expect(sub.endsAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 86_400_000);
    expect(await subscriptionStatus(ctx, tenantId)).toMatchObject({ state: "PAID", savingsActive: true, plan: "STARTER" });
    expect((await ctx.tenants.get(tenantId)).savingsActive).toBe(true);
    expect(await delivery("purchase_approved", order("o-1"))).toEqual({ status: 200, handled: 0 });
  });

  it("renewal found by the gateway subscription id (no token), in the list format of webhook V2, extends the paid period", async () => {
    const before = (await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } })).endsAt!;
    expect(await delivery("subscription_renewed", [order("o-2", { callback: null })])).toEqual({ status: 200, handled: 1 });
    const after = (await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } })).endsAt!;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it("the body secret is accepted when no signature header comes", async () => {
    expect((await delivery("subscription_late", order("o-3"), { sign: false })).status).toBe(200);
    expect(await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } })).toMatchObject({ status: "PAST_DUE" });
    expect((await subscriptionStatus(ctx, tenantId)).savingsActive).toBe(true); // paid period not over yet
  });

  it("refund ends it at once: the savings pause again", async () => {
    await delivery("refund", order("o-1", { status: "refunded" }));
    expect(await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } })).toMatchObject({ status: "ENDED" });
    expect(await subscriptionStatus(ctx, tenantId)).toMatchObject({ savingsActive: false });
  });

  it("an offer that is not a WCO plan, or a payment of nobody's account, changes nothing", async () => {
    await delivery("purchase_approved", order("o-4", { offer: { id: "outra" } }));
    expect(await ctx.db.subscription.findUniqueOrThrow({ where: { tenantId } })).toMatchObject({ status: "ENDED" });
    expect(await delivery("purchase_approved", order("o-5", { callback: "desconhecido", subscription: null }))).toEqual({ status: 200, handled: 1 });
    expect(await ctx.db.billingEvent.findFirstOrThrow({ where: { dedupKey: "o-5:purchase_approved" } })).toMatchObject({ outcome: "no_account", tenantId: null });
  });

  it("Média by the owner's e-mail when the token is missing", async () => {
    expect(await delivery("purchase_approved", order("o-6", { callback: null, subscription: { id: "sub-2" }, offer: { id: "ofMed02" }, customer: { email: "DONA@assinante.test" } }))).toEqual({ status: 200, handled: 1 });
    expect(await subscriptionStatus(ctx, tenantId)).toMatchObject({ plan: "PRO", state: "PAID", savingsActive: true });
  });

  it("accounts from before trials (and the WCO team's contracts) are never paused", async () => {
    const legacy = await ctx.db.tenant.findFirstOrThrow({ where: { slug: "acme" } });
    expect((await subscriptionStatus(ctx, legacy.id)).savingsActive).toBe(true);
  });
});
