import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AlertSeverity, AlertType, Errors } from "@wco/domain";
import { audit, raiseAlert } from "./audit";
import { publishTenantChanged, type Actor, type AppContext } from "./context";
import { isPaid, savingsActive } from "./entitlement";

export { savingsActive } from "./entitlement";

/**
 * The WCO's own subscription: a free trial (TRIAL_DAYS), then a paid plan through the Cakto
 * checkout. When the trial ends without a paid plan the savings PAUSE: messages keep going out
 * exactly as asked (the company's operation never breaks), only the savings engines are off.
 *
 * Cakto (docs.cakto.com.br, "Guia de Webhooks" and "Redirect pós-pagamento"):
 *  - the checkout link carries `?callback=<token>`; the token comes back in every order webhook
 *    (`data.callback`) and is how the payment is tied to the account (opaque, no personal data);
 *  - every delivery is signed: `X-Cakto-Signature: v1=<hmac-sha256(secret, "{timestamp}.{raw body}")>`
 *    with `X-Cakto-Timestamp` (seconds); the body also carries `secret`;
 *  - deliveries can repeat (retries): `data.id` + event is the idempotency key;
 *  - "webhook V2" sends `data` as an array.
 */

export const PAID_PLANS = { PEQUENA: "STARTER", MEDIA: "PRO" } as const;
export type PaidPlanKey = keyof typeof PAID_PLANS;
/** Days of access kept after the paid period when a renewal is late (the gateway retries the charge). */
const GRACE_DAYS = 3;
const DAY = 86_400_000;
const SIGNATURE_TOLERANCE_S = 5 * 60;

/** What the account sees in "Plano e uso" and in the trial banner. */
export async function subscriptionStatus(ctx: AppContext, tenantId: string) {
  const tenant = await ctx.db.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { subscription: true } });
  const now = ctx.now();
  const sub = tenant.subscription;
  const active = savingsActive(tenant, sub, now);
  const paid = isPaid(sub, now);
  const trialDaysLeft = tenant.trialEndsAt && !paid ? Math.max(0, Math.ceil((tenant.trialEndsAt.getTime() - now.getTime()) / DAY)) : null;
  return {
    plan: tenant.plan,
    savingsActive: active,
    state: paid ? "PAID" : tenant.plan === "ENTERPRISE" ? "CONTRACT" : tenant.trialEndsAt ? (now < tenant.trialEndsAt ? "TRIAL" : "TRIAL_ENDED") : "LEGACY",
    trialEndsAt: tenant.trialEndsAt,
    trialDaysLeft,
    subscription: sub ? { plan: sub.plan, status: sub.status, endsAt: sub.endsAt, provider: sub.provider } : null,
    checkout: { PEQUENA: !!ctx.config.cakto.checkoutPequena, MEDIA: !!ctx.config.cakto.checkoutMedia },
    salesContactUrl: ctx.config.env.SALES_CONTACT_URL ?? null,
  };
}

function checkoutUrlFor(ctx: AppContext, key: PaidPlanKey): string | undefined {
  return key === "PEQUENA" ? ctx.config.cakto.checkoutPequena : ctx.config.cakto.checkoutMedia;
}

/** Offer id of a Cakto checkout link (https://pay.cakto.com.br/<offer id>). */
export function offerIdOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return seg ?? null;
  } catch {
    return null;
  }
}

export const CheckoutSchema = z.object({ plan: z.enum(["PEQUENA", "MEDIA"]) });

/** The checkout link for this account: the plan's Cakto link + its opaque callback token. */
export async function startCheckout(ctx: AppContext, actor: Actor, raw: unknown) {
  const { plan } = CheckoutSchema.parse(raw);
  const base = checkoutUrlFor(ctx, plan);
  if (!base) throw Errors.validation("Pagamento ainda não configurado neste servidor (CAKTO_CHECKOUT_PEQUENA / CAKTO_CHECKOUT_MEDIA).");
  let tenant = await ctx.db.tenant.findUniqueOrThrow({ where: { id: actor.tenantId } });
  if (!tenant.billingRef) {
    // Letters, digits, "-" and "_" only: the charset Cakto keeps in `callback`.
    tenant = await ctx.db.tenant.update({ where: { id: tenant.id }, data: { billingRef: `wco-${randomBytes(18).toString("base64url")}` } });
  }
  const url = new URL(base);
  url.searchParams.set("callback", tenant.billingRef!);
  await audit(ctx.db, { tenantId: tenant.id, actor, action: "billing.checkout_started", entityType: "Tenant", entityId: tenant.id, data: { plan } });
  return { url: url.toString() };
}

/** `X-Cakto-Signature` check (HMAC-SHA256 of "{timestamp}.{raw body}" with the webhook secret). */
export function verifyCaktoSignature(rawBody: Buffer, timestamp: string | undefined, signature: string | undefined, secret: string, nowMs: number): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return false;
  const expected = Buffer.from(`v1=${createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex")}`);
  // A future "v2" comes comma-separated next to v1 during a transition: compare the v1 entry.
  return signature
    .split(",")
    .map((s) => Buffer.from(s.trim()))
    .some((got) => got.length === expected.length && timingSafeEqual(got, expected));
}

function sameSecret(got: unknown, secret: string): boolean {
  if (typeof got !== "string") return false;
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

interface CaktoOrder {
  id?: string;
  status?: string;
  callback?: string | null;
  customer?: { email?: string | null } | null;
  offer?: { id?: string | null } | null;
  subscription?: { id?: string | null; recurrence_period?: number | null; next_payment_date?: string | null } | null;
}

const ACTIVATE = new Set(["purchase_approved", "subscription_created", "subscription_renewed", "subscription_late_recovered", "subscription_resumed"]);
const LATE = new Set(["subscription_late", "subscription_renewal_refused"]);
const END_NOW = new Set(["refund", "chargeback"]);

/**
 * Handles one Cakto delivery. Never throws for a bad or unknown payload (answering anything but 2xx
 * stops Cakto's retries): the result says what was done. Signature failures return 401.
 */
export async function ingestCaktoWebhook(ctx: AppContext, input: { rawBody: Buffer; timestamp?: string; signature?: string }): Promise<{ status: number; handled: number }> {
  const secret = ctx.config.cakto.webhookSecret;
  if (!secret) return { status: 503, handled: 0 };
  let body: { secret?: unknown; event?: unknown; data?: unknown };
  try {
    body = JSON.parse(input.rawBody.toString("utf8")) as typeof body;
  } catch {
    return { status: 400, handled: 0 };
  }
  const signed = input.signature ? verifyCaktoSignature(input.rawBody, input.timestamp, input.signature, secret, ctx.now().getTime()) : sameSecret(body.secret, secret);
  if (!signed) return { status: 401, handled: 0 };
  const event = typeof body.event === "string" ? body.event : "";
  const orders = (Array.isArray(body.data) ? body.data : [body.data]).filter((d): d is CaktoOrder => !!d && typeof d === "object");
  let handled = 0;
  for (const order of orders) if (await handleOrder(ctx, event, order)) handled++;
  return { status: 200, handled };
}

async function handleOrder(ctx: AppContext, event: string, order: CaktoOrder): Promise<boolean> {
  if (!order.id || event === "checkout_abandonment") return false; // abandonment has no order (no id)
  const dedupKey = `${order.id}:${event}`;
  const seen = await ctx.db.billingEvent.findUnique({ where: { provider_dedupKey: { provider: "cakto", dedupKey } } });
  if (seen) return false;

  const plan = planOfOffer(ctx, order.offer?.id ?? null);
  const tenantId = await findTenant(ctx, order);
  let outcome = "ignored";
  if (!tenantId) outcome = "no_account";
  else if (ACTIVATE.has(event) && order.status === "paid") outcome = plan ? await activate(ctx, tenantId, plan, order) : "unknown_offer";
  else if (LATE.has(event)) outcome = await setStatus(ctx, tenantId, "PAST_DUE", null);
  else if (event === "subscription_canceled") outcome = await setStatus(ctx, tenantId, "CANCELED", null);
  else if (event === "subscription_paused") outcome = await setStatus(ctx, tenantId, "PAUSED", ctx.now());
  else if (END_NOW.has(event)) outcome = await setStatus(ctx, tenantId, "ENDED", ctx.now());

  try {
    await ctx.db.billingEvent.create({ data: { provider: "cakto", dedupKey, event: event.slice(0, 64), tenantId, outcome } });
  } catch (e) {
    if ((e as { code?: string }).code !== "P2002") throw e; // the same delivery handled in parallel
  }
  if (tenantId) {
    await audit(ctx.db, { tenantId, action: "billing.cakto_event", entityType: "Tenant", entityId: tenantId, data: { event, outcome, plan } });
    ctx.tenants.invalidate(tenantId);
    await publishTenantChanged(ctx, tenantId);
  }
  return outcome !== "ignored";
}

function planOfOffer(ctx: AppContext, offerId: string | null): "STARTER" | "PRO" | null {
  if (!offerId) return null;
  if (offerId === offerIdOf(ctx.config.cakto.checkoutPequena)) return PAID_PLANS.PEQUENA;
  if (offerId === offerIdOf(ctx.config.cakto.checkoutMedia)) return PAID_PLANS.MEDIA;
  return null;
}

/** The account a payment belongs to: our checkout token first, then the gateway subscription, then the buyer's e-mail. */
async function findTenant(ctx: AppContext, order: CaktoOrder): Promise<string | null> {
  if (order.callback) {
    const t = await ctx.db.tenant.findUnique({ where: { billingRef: order.callback }, select: { id: true } });
    if (t) return t.id;
  }
  if (order.subscription?.id) {
    const s = await ctx.db.subscription.findFirst({ where: { provider: "cakto", externalId: order.subscription.id }, select: { tenantId: true } });
    if (s) return s.tenantId;
  }
  const email = order.customer?.email?.trim().toLowerCase();
  if (email) {
    const u = await ctx.db.user.findUnique({ where: { email }, select: { tenantId: true, role: true } });
    if (u && u.role === "OWNER") return u.tenantId;
  }
  return null;
}

async function activate(ctx: AppContext, tenantId: string, plan: "STARTER" | "PRO", order: CaktoOrder): Promise<string> {
  const now = ctx.now();
  const current = await ctx.db.subscription.findUnique({ where: { tenantId } });
  const next = order.subscription?.next_payment_date ? new Date(order.subscription.next_payment_date) : null;
  const periodDays = order.subscription?.recurrence_period && order.subscription.recurrence_period > 0 ? order.subscription.recurrence_period : 30;
  const from = current?.endsAt && current.endsAt > now ? current.endsAt : now;
  const paidUntil = next && !Number.isNaN(next.getTime()) && next > now ? next : new Date(from.getTime() + periodDays * DAY);
  const endsAt = new Date(paidUntil.getTime() + GRACE_DAYS * DAY);
  const data = { plan, status: "ACTIVE", endsAt, provider: "cakto", externalId: order.subscription?.id ?? current?.externalId ?? null };
  await ctx.db.$transaction([
    ctx.db.subscription.upsert({ where: { tenantId }, create: { tenantId, startedAt: now, ...data }, update: data }),
    ctx.db.tenant.update({ where: { id: tenantId }, data: { plan } }),
  ]);
  await raiseAlert(ctx.db, {
    tenantId,
    type: AlertType.BILLING,
    severity: AlertSeverity.INFO,
    title: "Pagamento confirmado",
    message: `Plano ${plan === "STARTER" ? "Empresa pequena" : "Empresa média"} ativo. A economia segue ligada.`,
    dedupKey: `billing:paid:${tenantId}:${order.id}`,
  });
  return "activated";
}

async function setStatus(ctx: AppContext, tenantId: string, status: string, endsAt: Date | null): Promise<string> {
  const sub = await ctx.db.subscription.findUnique({ where: { tenantId } });
  if (!sub) return "no_subscription";
  await ctx.db.subscription.update({ where: { tenantId }, data: { status, ...(endsAt ? { endsAt } : {}) } });
  if (status === "PAST_DUE" || status === "ENDED" || status === "PAUSED") {
    await raiseAlert(ctx.db, {
      tenantId,
      type: AlertType.BILLING,
      severity: AlertSeverity.WARNING,
      title: status === "PAST_DUE" ? "Pagamento da assinatura não aprovado" : "Assinatura encerrada",
      message: status === "PAST_DUE" ? "A Cakto vai tentar cobrar de novo. Confira a forma de pagamento para a economia não pausar." : "A economia foi pausada. As mensagens continuam saindo normalmente; assine em Plano e uso para voltar a economizar.",
      dedupKey: `billing:${status}:${tenantId}:${sub.updatedAt.toISOString()}`,
    });
  }
  return status.toLowerCase();
}
