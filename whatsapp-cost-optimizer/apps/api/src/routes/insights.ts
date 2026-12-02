import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Errors, Permission } from "@wco/domain";
import {
  RangeQuery,
  acknowledgeAlert,
  cost,
  daily,
  getConversation,
  insights,
  listAlerts,
  listAudit,
  listConversations,
  listWebhookEvents,
  operations,
  optimizationBreakdown,
  platformTenants,
  routingSummary,
  InboxReplySchema,
  DraftReplySchema,
  sendDraftInChat,
  getInboxConversation,
  listInbox,
  sendInboxReply,
  setInboxEnabled,
  billingOverview,
  CheckoutSchema,
  ingestCaktoWebhook,
  startCheckout,
  subscriptionStatus,
  changeTenantPlan,
  ChangePlanSchema,
  finopsSummary,
  summary,
  type AppContext,
} from "@wco/services";
import { actorOf, authenticate, doc, guard } from "../http";

export async function insightRoutes(app: FastifyInstance, ctx: AppContext) {
  const q = (req: { query: unknown }) => RangeQuery.parse(req.query);
  const t = (req: Parameters<typeof actorOf>[0]) => actorOf(req).tenantId;

  // ---------------------------------------------------------------- inbox (agents chat inside the WCO)
  app.get("/api/v1/inbox", { schema: { tags: ["inbox"], summary: "Conversations with last message, window and ad (FEP) deadlines" }, preHandler: guard(ctx, Permission.CONVERSATIONS_READ) }, async (req) => listInbox(ctx, actorOf(req).tenantId));
  app.get("/api/v1/inbox/:id", { schema: { tags: ["inbox"], summary: "Conversation transcript with send status and joined replies" }, preHandler: guard(ctx, Permission.CONVERSATIONS_READ) }, async (req) =>
    getInboxConversation(ctx, actorOf(req).tenantId, z.string().uuid().parse((req.params as { id: string }).id)),
  );
  app.post("/api/v1/inbox/:id/reply", { schema: { tags: ["inbox"], summary: "Agent reply: free-form text inside the window (joined with the next few messages) or an approved template", body: doc(InboxReplySchema) }, preHandler: guard(ctx, Permission.MESSAGES_WRITE) }, async (req, reply) =>
    reply.status(202).send(await sendInboxReply(ctx, actorOf(req), z.string().uuid().parse((req.params as { id: string }).id), req.body)),
  );
  app.post(
    "/api/v1/inbox/:id/draft",
    { schema: { tags: ["inbox"], summary: "Window closed: the agent's own text goes to Meta as a template and is sent to this customer once approved", body: doc(DraftReplySchema) }, preHandler: guard(ctx, Permission.MESSAGES_WRITE) },
    async (req, reply) => reply.status(202).send(await sendDraftInChat(ctx, actorOf(req), z.string().uuid().parse((req.params as { id: string }).id), req.body)),
  );
  app.post("/api/v1/inbox/settings", { schema: { tags: ["inbox"], summary: "Turn the inbox on/off (stores conversation texts, encrypted, with retention)" }, preHandler: guard(ctx, Permission.TENANT_MANAGE) }, async (req) => setInboxEnabled(ctx, actorOf(req), req.body));

  app.get("/api/v1/conversations", { schema: { tags: ["conversations"] }, preHandler: guard(ctx, Permission.CONVERSATIONS_READ) }, async (req) =>
    listConversations(ctx, t(req), { limit: Number((req.query as { limit?: string }).limit ?? 50) }),
  );
  app.get("/api/v1/conversations/:id", { schema: { tags: ["conversations"] }, preHandler: guard(ctx, Permission.CONVERSATIONS_READ) }, async (req) =>
    getConversation(ctx, t(req), z.string().uuid().parse((req.params as { id: string }).id)),
  );

  app.get("/api/v1/cost/estimate", { schema: { tags: ["cost"], querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.COST_READ) }, async (req) => cost(ctx, t(req), q(req), "estimate"));
  app.get("/api/v1/cost/actual", { schema: { tags: ["cost"], querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.COST_READ) }, async (req) => cost(ctx, t(req), q(req), "actual"));

  app.get("/api/v1/savings", { schema: { tags: ["savings"], summary: "Estimated vs realized savings; META, BSP and infrastructure separated", querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.ANALYTICS_READ) }, async (req) => {
    const s = await summary(ctx, t(req), q(req));
    return { currency: s.currency, isDemoRates: s.isDemoRates, range: s.range, savings: s.savings, costs: s.costs, daily: await daily(ctx, t(req), q(req)) };
  });

  app.get("/api/v1/analytics", { schema: { tags: ["analytics"], querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.ANALYTICS_READ) }, async (req) => {
    const [s, d, b, i, r] = await Promise.all([summary(ctx, t(req), q(req)), daily(ctx, t(req), q(req)), optimizationBreakdown(ctx, t(req), q(req)), insights(ctx, t(req), q(req)), routingSummary(ctx, t(req), q(req))]);
    return { summary: s, daily: d, breakdown: b, insights: i, routing: r };
  });
  app.get(
    "/api/v1/routing",
    { schema: { tags: ["analytics"], summary: "Cost routing: template→free-form, FEP priority, inbound-first, follow-ups, deliverability, mirror webhooks", querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.ANALYTICS_READ) },
    async (req) => {
      const s = await summary(ctx, t(req), q(req));
      return { ...(await routingSummary(ctx, t(req), q(req))), currency: s.currency, isDemoRates: s.isDemoRates, savings: s.savings.routing };
    },
  );
  app.get(
    "/api/v1/finops/summary",
    { schema: { tags: ["analytics"], summary: "FinOps ledger, mirror pools, global suppressions and monthly quota", querystring: doc(RangeQuery) }, preHandler: guard(ctx, Permission.ANALYTICS_READ) },
    async (req) => finopsSummary(ctx, t(req), q(req)),
  );

  app.get("/api/v1/observability", { schema: { tags: ["system"], summary: "Queue depth, throughput, error rate, Meta API latency" }, preHandler: guard(ctx, Permission.OBSERVABILITY_READ) }, async (req) => operations(ctx, t(req)));

  app.get("/api/v1/alerts", { schema: { tags: ["alerts"] }, preHandler: guard(ctx, Permission.ANALYTICS_READ) }, async (req) => listAlerts(ctx, t(req)));
  app.post("/api/v1/alerts/:id/ack", { schema: { tags: ["alerts"] }, preHandler: guard(ctx, Permission.POLICIES_WRITE) }, async (req) => acknowledgeAlert(ctx, actorOf(req), (req.params as { id: string }).id));

  app.get("/api/v1/audit", { schema: { tags: ["audit"] }, preHandler: guard(ctx, Permission.AUDIT_READ) }, async (req) => {
    const qq = req.query as { entityType?: string; entityId?: string; limit?: string };
    return listAudit(ctx, t(req), { entityType: qq.entityType, entityId: qq.entityId, limit: qq.limit ? Number(qq.limit) : undefined });
  });
  app.get("/api/v1/webhooks/events", { schema: { tags: ["webhooks"] }, preHandler: guard(ctx, Permission.WEBHOOKS_READ) }, async (req) => {
    const qq = req.query as { status?: string; limit?: string };
    return listWebhookEvents(ctx, t(req), { status: qq.status, limit: qq.limit ? Number(qq.limit) : undefined });
  });

  app.get("/api/v1/admin/platform/tenants", { schema: { tags: ["admin"], summary: "Platform view (PLATFORM_ADMIN_EMAILS only)" } }, async (req) => {
    const a = await authenticate(ctx, req);
    if (!a.platformAdmin) throw Errors.forbidden("Platform administrators only");
    return platformTenants(ctx);
  });
  app.post("/api/v1/admin/platform/tenants/:id/plan", { schema: { tags: ["admin"], summary: "Change a tenant's SaaS plan (PLATFORM_ADMIN_EMAILS only)", body: doc(ChangePlanSchema) } }, async (req) => {
    const a = await authenticate(ctx, req);
    if (!a.platformAdmin) throw Errors.forbidden("Platform administrators only");
    return changeTenantPlan(ctx, a, z.string().uuid().parse((req.params as { id: string }).id), req.body);
  });
  app.get("/api/v1/billing", { schema: { tags: ["billing"], summary: "WCO subscription: plan, current-month usage and draft invoices (not WhatsApp charges)" }, preHandler: guard(ctx, Permission.ANALYTICS_READ) }, async (req) => billingOverview(ctx, actorOf(req).tenantId));
  app.get("/api/v1/billing/subscription", { schema: { tags: ["billing"], summary: "Free trial / paid plan state and whether the savings are running" }, preHandler: guard(ctx, Permission.MESSAGES_READ) }, async (req) => subscriptionStatus(ctx, actorOf(req).tenantId));
  app.post("/api/v1/billing/checkout", { schema: { tags: ["billing"], summary: "Cakto checkout link for a plan (Pequena or Média), tied to this account", body: doc(CheckoutSchema) }, preHandler: guard(ctx, Permission.TENANT_MANAGE) }, async (req) => startCheckout(ctx, actorOf(req), req.body));
  // Cakto payment webhooks: signed (X-Cakto-Signature over the raw body), idempotent, never echo the payload.
  app.post("/api/v1/billing/cakto", { schema: { tags: ["billing"], summary: "Cakto webhook receiver (payments and subscriptions)" }, config: { rateLimit: { max: 300, timeWindow: "1 minute" } } }, async (req, reply) => {
    const header = (name: string) => (typeof req.headers[name] === "string" ? (req.headers[name] as string) : undefined);
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const r = await ingestCaktoWebhook(ctx, { rawBody: raw, timestamp: header("x-cakto-timestamp"), signature: header("x-cakto-signature") });
    if (r.status !== 200) return reply.status(r.status).send({ error: { code: r.status === 401 ? "INVALID_SIGNATURE" : r.status === 503 ? "NOT_CONFIGURED" : "INVALID_PAYLOAD", message: "rejected" } });
    return reply.status(200).send({ received: true, handled: r.handled });
  });
}
