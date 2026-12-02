import {
  AlertSeverity,
  AlertType,
  BillingCategory,
  MessageKind,
  MessageStatus,
  PricingStatus,
} from "@wco/domain";
import { metrics, withSpan } from "@wco/logging";
import { priceAt, sanitizeParam } from "@wco/optimization";
import { CircuitOpenError, isProviderError, templateToFreeForm, type FreeFormContent, type SendResult, type TemplateParameter } from "@wco/whatsapp";
import { audit, event, raiseAlert } from "./audit";
import type { AppContext } from "./context";
import { loadConversationContext, markBusinessReply } from "./conversations";
import { incrementQuota, incrementTier, loadCounters } from "./counters";
import { recordDeliveryFailure } from "./deliverability";
import { finopsBeforeDispatch, type FinOpsGate } from "./finops-dispatch";
import { costRows } from "./optimizer";
import { toIntentRecord } from "./records";
import { prioritizeForFreeEntryPoint } from "./routing";

/** Thrown when the job must be re-queued later without counting as a failure (pair rate limit, circuit open). */
export class RetryLaterError extends Error {
  constructor(
    readonly delayMs: number,
    reason: string,
  ) {
    super(reason);
    this.name = "RetryLaterError";
  }
}

/** Spec §55: one message every 6 seconds per (business number, user) — respected, never circumvented. */
const PAIR_SPACING_MS = 6_000;

export async function dispatchAttempt(ctx: AppContext, job: { tenantId: string; attemptId: string }, opts: { finalAttempt: boolean }): Promise<{ status: string }> {
  const attempt = await ctx.db.messageAttempt.findFirst({ where: { id: job.attemptId, tenantId: job.tenantId } });
  if (!attempt) return { status: "missing" };
  if (attempt.status !== MessageStatus.QUEUED && attempt.status !== MessageStatus.SENDING) return { status: `skipped:${attempt.status}` };
  const intent = await ctx.db.messageIntent.findFirstOrThrow({ where: { id: attempt.intentId, tenantId: job.tenantId } });
  const tenant = await ctx.tenants.get(job.tenantId);
  const customer = await ctx.db.customer.findFirstOrThrow({ where: { id: intent.customerId, tenantId: job.tenantId } });
  const phone = tenant.phones.find((p) => p.id === intent.phoneNumberId);
  const waba = phone ? (tenant.wabas.get(phone.wabaId) ?? null) : null;
  if (!phone) throw new Error(`Phone number ${intent.phoneNumberId} not found for tenant`);

  // Consent may have changed while the intent was buffered. Promotional content sent as a service
  // message (template → free-form, deferred follow-up) still follows the marketing opt-out.
  const marketing = (c: string | null) => c === BillingCategory.MARKETING || c === BillingCategory.MARKETING_LITE;
  const isMarketing = marketing(attempt.category) || marketing(intent.contentCategory);
  if (customer.optedOutAt || customer.erasedAt || (isMarketing && customer.marketingOptedOutAt)) {
    await ctx.db.$transaction([
      ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.CANCELLED, errorCode: "OPTED_OUT" } }),
      ctx.db.messageIntent.updateMany({ where: { tenantId: job.tenantId, id: { in: attempt.coveredIntentIds } }, data: { status: MessageStatus.BLOCKED, decisionReason: "opted_out_before_dispatch" } }),
    ]);
    return { status: "blocked:opt_out" };
  }

  const recipient = ctx.vault.decryptPhone(customer.phoneEncrypted);
  if (!recipient) throw new Error("Customer phone unavailable");
  const pairKey = `wco:pair:${phone.metaPhoneNumberId}:${customer.phoneHash}`;
  const ok = await ctx.redis.set(pairKey, "1", "PX", PAIR_SPACING_MS, "NX");
  if (!ok) {
    const ttl = await ctx.redis.pttl(pairKey);
    throw new RetryLaterError(Math.max(250, ttl), "pair rate limit spacing");
  }

  return withSpan("message.dispatch", async () => {
    const now = ctx.now();
    const engine = await ctx.pricing.engine();
    const timezone = waba?.timezone ?? tenant.defaultTimezone;
    const currency = waba?.currency ?? tenant.defaultCurrency;
    const { context, conversationId } = await loadConversationContext(ctx.db, tenant.id, intent.phoneNumberId, intent.customerId);
    const counters = await loadCounters(ctx.db, { tenantId: tenant.id, phoneNumberId: intent.phoneNumberId, businessAccountId: waba?.businessAccountId ?? "-", market: intent.market, timezone, at: now });
    const rec = toIntentRecord(intent, recipient);
    let kind = attempt.messageKind as MessageKind;
    let category = (attempt.category ?? intent.category ?? "UTILITY") as BillingCategory;
    let templateName = attempt.templateName;
    const pricing = { engine, counters, timezone, currency, quotaUsed: 0, tierPosition: 0, authInternationalEligible: waba?.authInternationalEligible ?? false };
    let estimate = priceAt(rec, now, kind, category, context, pricing, true);
    const payload = (attempt.payload ?? {}) as { parameters?: TemplateParameter[]; text?: string | null; renderFromTemplate?: string | null; deferredPromoText?: string | null; flowId?: string | null };
    const paramsOf = (t: { bodyParams: string[] } | undefined): TemplateParameter[] =>
      payload.parameters && payload.parameters.length > 0 ? payload.parameters : (t?.bodyParams ?? []).map((name) => ({ name, value: sanitizeParam(rec.data[name]) }));

    // Template → free-form: the message is the approved template's own content, rendered as text or
    // an interactive message. If the window closed meanwhile (or the content cannot be rendered any
    // more), the approved template is sent instead — the message the client asked for in the first place.
    let freeForm: FreeFormContent | null = null;
    if (kind === MessageKind.NON_TEMPLATE && payload.renderFromTemplate) {
      const source = tenant.templates.get(payload.renderFromTemplate);
      const rendered = source ? templateToFreeForm(source.components, paramsOf(source)) : null;
      if (estimate.pricingStatus !== PricingStatus.NOT_ELIGIBLE && rendered?.ok) {
        freeForm = rendered.content;
      } else if (source?.approved) {
        kind = MessageKind.TEMPLATE;
        category = source.category;
        templateName = source.name;
        estimate = priceAt(rec, now, kind, category, context, pricing, true);
        const reason = rendered && !rendered.ok ? `free_form_not_renderable:${rendered.reason}` : "customer_service_window_closed";
        await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { messageKind: kind, category, templateName } });
        await ctx.db.messageIntent.update({ where: { id: intent.id, tenantId: tenant.id }, data: { messageKind: kind, category, contentCategory: null, decisionReason: `${intent.decisionReason ?? ""},template_fallback` } });
        await event(ctx.db, { tenantId: tenant.id, type: "DECISION", intentId: intent.id, conversationId, occurredAt: now, data: { action: "TEMPLATE_FALLBACK", reasons: [reason], template: templateName } });
      }
    }
    if (estimate.pricingStatus === PricingStatus.NOT_ELIGIBLE) {
      // e.g. a free-form message whose customer service window closed while buffered: never send it.
      await ctx.db.$transaction([
        ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.CANCELLED, errorCode: "WINDOW_CLOSED", pricingStatus: estimate.pricingStatus } }),
        ctx.db.messageIntent.updateMany({ where: { tenantId: tenant.id, id: { in: attempt.coveredIntentIds } }, data: { status: MessageStatus.CANCELLED, decisionReason: "customer_service_window_closed_before_dispatch" } }),
      ]);
      await audit(ctx.db, { tenantId: tenant.id, action: "message.cancelled", entityType: "MessageAttempt", entityId: attempt.id, data: { reason: "window_closed" } });
      return { status: "cancelled:window_closed" };
    }

    // FinOps (packages/optimization/src/finops, wired in finops-dispatch.ts): the global deliverability
    // cache may hold this send back, and the template mirror pool may pick another approved variant.
    const serviceCost = kind === MessageKind.TEMPLATE ? Number(priceAt(rec, now, MessageKind.NON_TEMPLATE, BillingCategory.SERVICE, context, pricing, false).estimatedCost.toFixed(6)) : 0;
    const utilityCost = kind === MessageKind.TEMPLATE ? Number(priceAt(rec, now, MessageKind.TEMPLATE, BillingCategory.UTILITY, context, pricing, false).estimatedCost.toFixed(6)) : 0;
    const marketingCost = kind === MessageKind.TEMPLATE ? Number(priceAt(rec, now, MessageKind.TEMPLATE, BillingCategory.MARKETING, context, pricing, false).estimatedCost.toFixed(6)) : 0;
    const initialTemplate = templateName ? tenant.templates.get(templateName) : undefined;
    const templateLanguage = intent.templateLanguage ?? initialTemplate?.language ?? "pt_BR";
    const initialRendered = initialTemplate ? templateToFreeForm(initialTemplate.components, paramsOf(initialTemplate)) : null;
    const renderedBodyText = (initialRendered?.ok && initialRendered.content.type === "text" ? initialRendered.content.text : null) ?? payload.text ?? intent.freeFormText ?? templateName ?? undefined;

    // Savings paused (trial over, no paid plan): the FinOps engines are skipped, the message goes as asked.
    const gate = !tenant.savingsActive ? ({ action: "SEND" } satisfies FinOpsGate as FinOpsGate) : await finopsBeforeDispatch(ctx, {
      tenantId: tenant.id,
      intentId: intent.id,
      recipient,
      phoneNumberId: phone.metaPhoneNumberId,
      kind,
      category,
      templateName,
      language: templateLanguage,
      renderedBodyText,
      priority: intent.priority,
      deadlineAt: intent.deadlineAt,
      mustSendImmediately: intent.mustSendImmediately,
      marketingOptedOut: !!customer.marketingOptedOutAt,
      wabaId: waba?.businessAccountId,
      estimate,
      serviceCost,
      utilityCost,
      marketingCost,
      now,
      coveredIntentIds: attempt.coveredIntentIds,
      tierPosition: pricing.tierPosition,
      deferredPromoText: payload.deferredPromoText ?? null,
      flowId: payload.flowId ?? null,
      keepAliveEnabled: process.env.FINOPS_KEEP_ALIVE_ENABLED === "true",
    });
    if (gate.action === "SUPPRESS") {
      await ctx.db.$transaction([
        ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.CANCELLED, errorCode: "FINOPS_SUPPRESSED", errorMessage: gate.reason } }),
        ctx.db.messageIntent.updateMany({ where: { tenantId: tenant.id, id: { in: attempt.coveredIntentIds } }, data: { status: MessageStatus.BLOCKED, decisionReason: `finops:${gate.reason.toLowerCase()}` } }),
      ]);
      await event(ctx.db, { tenantId: tenant.id, type: "DECISION", intentId: intent.id, conversationId, occurredAt: now, data: { action: "FINOPS_SUPPRESSED", reasons: [gate.reason], strategies: gate.strategies } });
      await audit(ctx.db, { tenantId: tenant.id, action: "message.cancelled", entityType: "MessageAttempt", entityId: attempt.id, data: { reason: "finops_global_suppression", code: gate.reason } });
      return { status: "blocked:finops" };
    }
    if (gate.action === "DEFER") {
      await event(ctx.db, { tenantId: tenant.id, type: "DECISION", intentId: intent.id, conversationId, occurredAt: now, data: { action: "FINOPS_DEFERRED", reasons: [gate.reason], until: gate.until.toISOString(), strategies: gate.strategies } });
      throw new RetryLaterError(Math.max(1_000, gate.until.getTime() - now.getTime()), "finops marketing frequency cap");
    }
    if (gate.transport === "EXTERNAL_HTTP_BRIDGE") {
      const sentAt = now;
      const providerMessageId = gate.externalMessageId ?? `bridge_${attempt.id}`;
      await ctx.db.$transaction(async (tx) => {
        await tx.messageAttempt.update({
          where: { id: attempt.id },
          data: {
            status: MessageStatus.SENT,
            providerMessageId,
            sentAt,
            latencyMs: 0,
            estimatedCost: "0.00000000",
            pricingStatus: PricingStatus.FREE,
            freeReason: "finops_external_bridge",
            errorCode: null,
            errorMessage: null,
          },
        });
        await tx.messageIntent.update({
          where: { id: intent.id, tenantId: tenant.id },
          data: {
            status: MessageStatus.SENT,
            sentAt,
            estimatedCost: "0.00000000",
            decisionReason: `${intent.decisionReason ?? ""},finops_external_bridge`,
          },
        });
        await event(tx, {
          tenantId: tenant.id,
          type: "DISPATCH",
          intentId: intent.id,
          conversationId,
          occurredAt: sentAt,
          data: {
            attemptId: attempt.id,
            wamid: providerMessageId,
            transport: "EXTERNAL_HTTP_BRIDGE",
            handoffUrl: gate.handoffUrl,
            strategies: gate.strategies,
          },
        });
      });
      metrics.messagesSent.inc({ tenant_id: tenant.id, category });
      return { status: "sent" };
    }
    if (gate.deferredStep2Text) {
      await event(ctx.db, {
        tenantId: tenant.id,
        type: "DECISION",
        intentId: intent.id,
        conversationId,
        occurredAt: now,
        data: {
          action: "FINOPS_TWO_STEP_SPLIT",
          quickReplyButton: gate.quickReplyButton,
          deferredStep2Text: gate.deferredStep2Text,
          strategies: gate.strategies,
        },
      });
    }
    if (gate.convertToFreeForm && kind === MessageKind.TEMPLATE && templateName) {
      const src = tenant.templates.get(templateName);
      const rnd = src ? templateToFreeForm(src.components, paramsOf(src)) : null;
      if (rnd?.ok) {
        kind = MessageKind.NON_TEMPLATE;
        freeForm = rnd.content;
        estimate = priceAt(rec, now, kind, BillingCategory.SERVICE, context, pricing, true);
        await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { messageKind: kind } });
        await ctx.db.messageIntent.update({ where: { id: intent.id, tenantId: tenant.id }, data: { messageKind: kind, decisionReason: (intent.decisionReason ?? "") + ",finops_csw_free_form" } });
      }
    }
    if (gate.templateName && kind === MessageKind.TEMPLATE) {
      const variant = tenant.templates.get(gate.templateName);
      if (variant?.approved) {
        const from = templateName;
        templateName = variant.name;
        category = variant.category;
        estimate = priceAt(rec, now, kind, category, context, pricing, true);
        await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { templateName, category } });
        await ctx.db.messageIntent.update({ where: { id: intent.id, tenantId: tenant.id }, data: { category, decisionReason: `${intent.decisionReason ?? ""},finops_mirror_failover` } });
        await event(ctx.db, { tenantId: tenant.id, type: "DECISION", intentId: intent.id, conversationId, occurredAt: now, data: { action: "FINOPS_MIRROR_FAILOVER", from, template: templateName, strategies: gate.strategies } });
      }
    }

    await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.SENDING } });
    await ctx.db.messageIntent.update({ where: { id: intent.id, tenantId: tenant.id }, data: { status: MessageStatus.SENDING } });

    const template = templateName ? tenant.templates.get(templateName) : undefined;
    const params: TemplateParameter[] = paramsOf(template);
    const hint = {
      billable: estimate.pricingStatus === PricingStatus.PAID,
      // Mock only: free service messages (window or the monthly allowance) are reported as free_customer_service.
      type: (estimate.freeReason === "free_entry_point_window"
        ? "free_entry_point"
        : estimate.isFree && (estimate.freeReason === "customer_service_window" || estimate.freeReason === "free_monthly_quota")
          ? "free_customer_service"
          : "regular") as "regular" | "free_customer_service" | "free_entry_point",
      category: category.toLowerCase().replace("authentication_international", "authentication-international"),
    };
    const provider = ctx.provider(waba);
    const creds = { accessToken: waba?.accessTokenEncrypted ? ctx.vault.decryptSecret(waba.accessTokenEncrypted) : (ctx.config.meta.devCredentials.accessToken ?? "mock-token") };
    const base = { phoneNumberId: phone.metaPhoneNumberId, to: recipient, bizOpaqueCallbackData: attempt.id, mockPricingHint: hint };
    let res: SendResult;
    try {
      if (kind === MessageKind.TEMPLATE) {
        res = await provider.sendTemplate({ ...base, template: { name: templateName!, language: intent.templateLanguage ?? template?.language ?? "pt_BR", bodyParameters: params, parameterFormat: template?.parameterFormat } }, creds);
      } else if (freeForm && freeForm.type !== "text") {
        res = await provider.sendInteractive({ ...base, content: freeForm }, creds);
      } else {
        res = await provider.sendMessage({ ...base, text: freeForm?.text ?? payload.text ?? intent.freeFormText ?? "" }, creds);
      }
    } catch (e) {
      if (e instanceof CircuitOpenError) {
        await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.QUEUED, errorCode: "CIRCUIT_OPEN" } });
        throw new RetryLaterError(e.retryAfterMs, "circuit open");
      }
      const retryable = isProviderError(e) ? e.retryable : true;
      const code = isProviderError(e) ? String(e.providerCode ?? e.code) : "UNKNOWN";
      if (retryable && !opts.finalAttempt) {
        await ctx.db.messageAttempt.update({ where: { id: attempt.id }, data: { status: MessageStatus.QUEUED, errorCode: code, errorMessage: (e as Error).message.slice(0, 500), retryable: true } });
        throw e;
      }
      await failAttempt(ctx, tenant.id, attempt.id, attempt.coveredIntentIds, code, (e as Error).message, retryable);
      if (isProviderError(e)) await handleProviderAction(ctx, tenant.id, intent.customerId, e.action, code);
      if (isProviderError(e)) await recordDeliveryFailure(ctx, { tenantId: tenant.id, phoneHash: customer.phoneHash, code: e.providerCode, at: now });
      throw e;
    }

    const sentAt = res.acceptedAt;
    await ctx.db.$transaction(async (tx) => {
      await tx.messageAttempt.update({
        where: { id: attempt.id },
        data: {
          status: MessageStatus.SENT,
          providerMessageId: res.providerMessageId,
          sentAt,
          latencyMs: res.latencyMs,
          estimatedCost: estimate.estimatedCost.toFixed(8),
          pricingStatus: estimate.pricingStatus,
          freeReason: estimate.freeReason,
          errorCode: null,
          errorMessage: null,
        },
      });
      await tx.messageIntent.update({ where: { id: intent.id, tenantId: tenant.id }, data: { status: MessageStatus.SENT, sentAt, estimatedCost: estimate.estimatedCost.toFixed(8) } });
      await tx.costDecision.createMany({ data: costRows(tenant.id, intent.id, [estimate], now) as never });
      await event(tx, { tenantId: tenant.id, type: "DISPATCH", intentId: intent.id, conversationId, occurredAt: sentAt, data: { attemptId: attempt.id, wamid: res.providerMessageId, latencyMs: res.latencyMs, pricing: { status: estimate.pricingStatus, freeReason: estimate.freeReason, policy: estimate.policyVersion } } });
      if (estimate.pricingStatus === PricingStatus.QUOTA && estimate.eligibility.quota && waba) {
        await incrementQuota(tx, { tenantId: tenant.id, phoneNumberId: intent.phoneNumberId, wabaId: waba.id, businessAccountId: waba.businessAccountId, category, at: now, timezone, quota: estimate.eligibility.quota.amount, policyVersion: estimate.policyVersion ?? "", confirmed: false });
      }
      if (estimate.eligibility.countsTowardTier && waba) {
        await incrementTier(tx, { tenantId: tenant.id, businessAccountId: waba.businessAccountId, market: estimate.market, category: estimate.category, at: now, timezone, confirmed: false });
      }
      if (conversationId && estimate.eligibility.windows.freeEntryPoint.opensOnThisMessage) {
        const policy = engine.policies.forInstant(now, timezone);
        await markBusinessReply(tx, tenant.id, conversationId, sentAt, policy?.definition.freeEntryPoint.windowHours ?? 72, policy?.definition.freeEntryPoint.replyWithinHours ?? 24);
      }
    });
    metrics.messagesSent.inc({ tenant_id: tenant.id, category });
    // This reply opened a free entry point window: messages already scheduled for later can use it.
    if (conversationId && estimate.eligibility.windows.freeEntryPoint.opensOnThisMessage) {
      await prioritizeForFreeEntryPoint(ctx, { tenantId: tenant.id, phoneNumberId: intent.phoneNumberId, customerId: intent.customerId }).catch((e) => ctx.log.warn({ err: (e as Error).message }, "fep priority failed"));
    }
    if (estimate.eligibility.freeReason === "free_entry_point_window") metrics.freeEntryPointUsage.inc({ tenant_id: tenant.id });
    if (estimate.pricingStatus === PricingStatus.QUOTA) metrics.freeQuotaUsage.inc({ tenant_id: tenant.id });
    return { status: "sent" };
  });
}

export async function failAttempt(ctx: AppContext, tenantId: string, attemptId: string, covered: string[], code: string, message: string, retryable: boolean): Promise<void> {
  await ctx.db.$transaction([
    ctx.db.messageAttempt.update({ where: { id: attemptId }, data: { status: MessageStatus.FAILED, errorCode: code, errorMessage: message.slice(0, 500), retryable } }),
    ctx.db.messageIntent.updateMany({ where: { tenantId, id: { in: covered }, status: { in: [MessageStatus.QUEUED, MessageStatus.SENDING] } }, data: { status: MessageStatus.FAILED, failedAt: ctx.now() } }),
  ]);
  await audit(ctx.db, { tenantId, action: "message.failed", entityType: "MessageAttempt", entityId: attemptId, data: { code, retryable } });
}

async function handleProviderAction(ctx: AppContext, tenantId: string, customerId: string, action: string, code: string): Promise<void> {
  const now = ctx.now();
  switch (action) {
    case "MARKETING_OPT_OUT":
      await ctx.db.consentRecord.create({ data: { tenantId, customerId, type: "OPT_OUT", scope: "MARKETING", source: "WEBHOOK_ERROR_131050", occurredAt: now } });
      await ctx.db.customer.update({ where: { id: customerId }, data: { marketingOptedOutAt: now } });
      break;
    case "PAYMENT_ISSUE":
      await raiseAlert(ctx.db, { tenantId, type: AlertType.PAYMENT_METHOD_ISSUE, severity: AlertSeverity.CRITICAL, title: "Problema no método de pagamento da WABA", message: `A Meta recusou envios (código ${code}). Verifique o Billing Hub.`, dedupKey: `payment:${tenantId}:${now.toISOString().slice(0, 10)}` });
      break;
    case "AUTH_ISSUE":
    case "ACCOUNT_RESTRICTED":
      await raiseAlert(ctx.db, { tenantId, type: AlertType.ACCOUNT_RESTRICTION, severity: AlertSeverity.CRITICAL, title: "Acesso/conta restrita na Meta", message: `A Meta retornou ${code}. Verifique token, permissões e status da WABA.`, dedupKey: `account:${tenantId}:${code}:${now.toISOString().slice(0, 10)}` });
      break;
    default:
      break;
  }
}
