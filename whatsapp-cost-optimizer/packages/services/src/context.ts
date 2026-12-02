import type { Redis } from "ioredis";
import { loadConfig, type AppConfig } from "@wco/config";
import { getDb, loadPolicyDefinitions, loadRateCatalog, type Db } from "@wco/database";
import { BillingCategory, type Role } from "@wco/domain";
import { getLogger, metrics, type Logger } from "@wco/logging";
import { DEFAULT_OPTIMIZATION_POLICIES, DEFAULT_POLICY, DEFAULT_RULESET, PolicyEngine, type OptimizationPolicyConfig, type RuleSet } from "@wco/policy";
import { CostEngine, PolicyRegistry, setUnknownPricingHook } from "@wco/pricing";
import type { TemplateInfo } from "@wco/optimization";
import { MetaCloudApiProvider, MockWhatsAppProvider, templateFreeFormShape, type TemplateComponent, type WhatsAppProvider } from "@wco/whatsapp";
import { createQueues, createRedis, QUEUE, type Queues } from "./queues";
import { savingsActive } from "./entitlement";
import { Vault } from "./vault";

export const CHANNEL_PRICING = "wco:pricing:changed";
export const CHANNEL_TENANT = "wco:tenant:changed";

/** Pricing policies and rate cards are cacheable (spec §54); invalidated on change via Redis pub/sub. */
export class PricingStore {
  private cached?: { engine: CostEngine; at: number };
  private loading?: Promise<CostEngine>;
  constructor(
    private readonly db: Db,
    private readonly ttlMs = 60_000,
  ) {}

  async engine(): Promise<CostEngine> {
    if (this.cached && Date.now() - this.cached.at < this.ttlMs) return this.cached.engine;
    if (!this.loading) {
      this.loading = (async () => {
        const [defs, catalog] = await Promise.all([loadPolicyDefinitions(this.db), loadRateCatalog(this.db)]);
        const engine = new CostEngine(new PolicyRegistry(defs), catalog);
        this.cached = { engine, at: Date.now() };
        return engine;
      })().finally(() => {
        this.loading = undefined;
      });
    }
    return this.loading;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

/**
 * Tenant policies plus the built-in defaults for event types the tenant has no row for — so a new
 * built-in flow (e.g. inbox replies) works for tenants created before it existed. Tenant rows win.
 */
function withBuiltInDefaults(rows: OptimizationPolicyConfig[]): OptimizationPolicyConfig[] {
  if (rows.length === 0) return DEFAULT_OPTIMIZATION_POLICIES;
  const own = new Set(rows.map((r) => r.eventType));
  return [...rows, ...DEFAULT_OPTIMIZATION_POLICIES.filter((p) => !own.has(p.eventType))];
}

export interface TemplateConfig extends TemplateInfo {
  id: string;
  parameterFormat: "NAMED" | "POSITIONAL";
  /** Components as Meta returned them (header, body, footer, buttons) — used to render free-form content. */
  components: TemplateComponent[];
}

/** A tenant endpoint that receives a copy of its Meta webhooks (MIRROR) or WCO events (EVENTS). Secrets stay in the DB. */
export interface OutboundWebhookConfig {
  id: string;
  kind: "MIRROR" | "EVENTS";
  url: string;
  fields: string[];
}

export interface WabaConfig {
  id: string;
  metaWabaId: string;
  businessAccountId: string;
  timezone: string;
  currency: string;
  provider: "MOCK" | "META_CLOUD_API";
  accessTokenEncrypted: string | null;
  authInternationalEligible: boolean;
}

export interface PhoneConfig {
  id: string;
  metaPhoneNumberId: string;
  wabaId: string;
  displayPhoneNumber: string;
  isDefault: boolean;
  throughputMps: number;
}

export interface TenantConfig {
  id: string;
  slug: string;
  requireOptIn: boolean;
  usesBsp: boolean;
  inboxEnabled: boolean;
  bspFeeModel: Record<string, unknown> | null;
  /** Fee model of the BSP used before connecting directly (BSP_MARKUP_AVOIDED). */
  legacyBspFeeModel: Record<string, unknown> | null;
  /** Enabled MIRROR endpoints: where the tenant's own Meta webhooks are copied to. */
  mirrorWebhookUrls: OutboundWebhookConfig[];
  /** Enabled EVENTS endpoints (e.g. INBOUND_WAKEUP_REQUESTED). */
  eventWebhookUrls: OutboundWebhookConfig[];
  defaultCurrency: string;
  defaultTimezone: string;
  policies: OptimizationPolicyConfig[];
  /** Trial running or plan paid (subscription.ts). Off = messages go out as asked, no savings engine. */
  savingsActive: boolean;
  rules: PolicyEngine;
  ruleSet: RuleSet;
  templates: Map<string, TemplateConfig>;
  phones: PhoneConfig[];
  wabas: Map<string, WabaConfig>;
}

/**
 * Savings paused (trial over without a paid plan): the same events, each sent as asked, right away,
 * with no joining, replacing, dropping of repeats or sending as a conversation.
 */
function savingsPolicies(active: boolean, policies: OptimizationPolicyConfig[]): OptimizationPolicyConfig[] {
  if (active) return policies;
  const off = (p: OptimizationPolicyConfig): OptimizationPolicyConfig => ({ ...p, maxDelaySeconds: 0, debounceSeconds: 0, allowAggregation: false, allowSupersession: false, allowDeduplication: false, allowFreeFormInWindow: false, allowMarketingFreeFormInWindow: false, consolidationTemplate: null });
  const list = policies.map(off);
  return list.some((p) => p.eventType === "*") ? list : [...list, off(DEFAULT_POLICY)];
}

/** Business configuration and template metadata are cacheable; permissions/security state are NOT (spec §54). */
export class TenantConfigCache {
  private readonly cache = new Map<string, { cfg: TenantConfig; at: number }>();
  constructor(
    private readonly db: Db,
    private readonly ttlMs = 30_000,
  ) {}

  invalidate(tenantId?: string): void {
    if (tenantId) this.cache.delete(tenantId);
    else this.cache.clear();
  }

  async get(tenantId: string): Promise<TenantConfig> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.cfg;
    const [tenant, policies, ruleSet, templates, phones, wabas, hooks] = await Promise.all([
      this.db.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { subscription: true } }),
      this.db.optimizationPolicy.findMany({ where: { tenantId } }),
      this.db.policyRuleSet.findFirst({ where: { tenantId, active: true }, orderBy: { updatedAt: "desc" } }),
      this.db.template.findMany({ where: { tenantId } }),
      this.db.phoneNumber.findMany({ where: { tenantId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }),
      this.db.waba.findMany({ where: { tenantId } }),
      this.db.outboundWebhook.findMany({ where: { tenantId, enabled: true }, select: { id: true, kind: true, url: true, fields: true }, orderBy: { createdAt: "asc" } }),
    ]);
    const rs: RuleSet = ruleSet ? PolicyEngine.validate(ruleSet.rules) : DEFAULT_RULESET;
    const cfg: TenantConfig = {
      id: tenant.id,
      slug: tenant.slug,
      requireOptIn: tenant.requireOptIn,
      usesBsp: tenant.usesBsp,
      inboxEnabled: tenant.inboxEnabled,
      bspFeeModel: (tenant.bspFeeModel as Record<string, unknown> | null) ?? null,
      legacyBspFeeModel: (tenant.legacyBspFeeModel as Record<string, unknown> | null) ?? null,
      mirrorWebhookUrls: hooks.filter((h) => h.kind === "MIRROR"),
      eventWebhookUrls: hooks.filter((h) => h.kind === "EVENTS"),
      defaultCurrency: tenant.defaultCurrency,
      defaultTimezone: tenant.defaultTimezone,
      savingsActive: savingsActive(tenant, tenant.subscription, new Date()),
      policies: savingsPolicies(savingsActive(tenant, tenant.subscription, new Date()), withBuiltInDefaults(
        policies.map((p) => ({
            eventType: p.eventType,
            maxDelaySeconds: p.maxDelaySeconds,
            debounceSeconds: p.debounceSeconds,
            allowAggregation: p.allowAggregation,
            allowSupersession: p.allowSupersession,
            allowDeduplication: p.allowDeduplication,
            dedupWindowSeconds: p.dedupWindowSeconds,
            priority: p.priority,
            requiresImmediateDelivery: p.requiresImmediateDelivery,
            supersessionGroup: p.supersessionGroup,
            consolidationTemplate: p.consolidationTemplate,
            defaultTemplate: p.defaultTemplate,
            defaultLanguage: p.defaultLanguage,
            category: p.category,
            allowFreeFormInWindow: p.allowFreeFormInWindow,
            allowMarketingFreeFormInWindow: p.allowMarketingFreeFormInWindow,
            inboundFirstGraceMinutes: p.inboundFirstGraceMinutes,
            maxConsolidatedItems: p.maxConsolidatedItems,
            enabled: p.enabled,
          })),
      )),
      rules: new PolicyEngine(rs),
      ruleSet: rs,
      templates: new Map(
        templates.map((t) => {
          const comps = t.components as Array<{ type?: string; params?: string[]; parameterFormat?: string }>;
          const components = (Array.isArray(t.components) ? t.components : []) as unknown as TemplateComponent[];
          const body = Array.isArray(comps) ? comps.find((c) => (c.type ?? "").toUpperCase() === "BODY") : undefined;
          const category = (t.metaCategory ?? t.declaredCategory) as unknown as BillingCategory;
          return [
            t.name,
            {
              id: t.id,
              name: t.name,
              language: t.language,
              category,
              approved: t.status === "APPROVED",
              consolidationParam: t.consolidationParam,
              maxParamLength: t.maxParamLength,
              bodyParams: body?.params ?? [],
              parameterFormat: body?.parameterFormat === "POSITIONAL" ? "POSITIONAL" : "NAMED",
              components,
              freeFormConvertible: templateFreeFormShape(components).ok,
            } satisfies TemplateConfig,
          ];
        }),
      ),
      phones: phones.map((p) => ({ id: p.id, metaPhoneNumberId: p.metaPhoneNumberId, wabaId: p.wabaId, displayPhoneNumber: p.displayPhoneNumber, isDefault: p.isDefault, throughputMps: p.throughputMps })),
      wabas: new Map(
        wabas.map((w) => [
          w.id,
          {
            id: w.id,
            metaWabaId: w.metaWabaId,
            businessAccountId: w.businessAccountId,
            timezone: w.timezone,
            currency: w.currency,
            provider: w.provider,
            accessTokenEncrypted: w.accessTokenEncrypted,
            authInternationalEligible: w.authInternationalEligible,
          },
        ]),
      ),
    };
    this.cache.set(tenantId, { cfg, at: Date.now() });
    return cfg;
  }
}

export interface Actor {
  type: "USER" | "API_KEY" | "SYSTEM";
  id: string | null;
  tenantId: string;
  role: Role;
}

export interface AppContext {
  config: AppConfig;
  db: Db;
  redis: Redis;
  queues: Queues;
  vault: Vault;
  pricing: PricingStore;
  tenants: TenantConfigCache;
  log: Logger;
  provider(waba: WabaConfig | null): WhatsAppProvider;
  now(): Date;
  close(): Promise<void>;
}

export function createAppContext(opts: { config?: AppConfig; service: string; subscribe?: boolean } ): AppContext {
  const config = opts.config ?? loadConfig();
  const db = getDb(config.env.DATABASE_URL, config.env.DATABASE_POOL_MAX);
  const redis = createRedis(config.env.REDIS_URL);
  const queues = createQueues(redis);
  const pricing = new PricingStore(db);
  const tenants = new TenantConfigCache(db);
  const log = getLogger(opts.service);
  setUnknownPricingHook((reason) => metrics.costCalculationErrors.inc({ reason }));

  let subscriber: Redis | undefined;
  if (opts.subscribe !== false) {
    subscriber = createRedis(config.env.REDIS_URL);
    void subscriber.subscribe(CHANNEL_PRICING, CHANNEL_TENANT);
    subscriber.on("message", (channel, message) => {
      if (channel === CHANNEL_PRICING) pricing.invalidate();
      if (channel === CHANNEL_TENANT) tenants.invalidate(message || undefined);
    });
  }

  const mock = new MockWhatsAppProvider({
    appSecret: config.meta.appSecret ?? "wco-dev-app-secret",
    wabaId: config.meta.devCredentials.wabaId ?? "mock-waba",
    deliveryRate: config.env.MOCK_DELIVERY_RATE,
    readRate: config.env.MOCK_READ_RATE,
    maxLatencyMs: config.env.MOCK_MAX_LATENCY_MS,
    emit: async (payload, delayMs) => {
      await queues[QUEUE.MOCK_EMIT].add("emit", { payload }, { delay: delayMs });
    },
  });
  let meta: MetaCloudApiProvider | undefined;
  const provider = (waba: WabaConfig | null): WhatsAppProvider => {
    if (config.meta.mock || !waba || waba.provider === "MOCK") return mock;
    if (!meta) {
      meta = new MetaCloudApiProvider({
        graphApiVersion: config.meta.graphApiVersion!,
        baseUrl: config.meta.graphApiBaseUrl,
        appSecret: config.meta.appSecret,
        timeoutMs: config.meta.timeoutMs,
      });
    }
    return meta;
  };

  return {
    config,
    db,
    redis,
    queues,
    vault: new Vault(config.encryptionKey, config.hashPepper),
    pricing,
    tenants,
    log,
    provider,
    now: () => new Date(),
    async close() {
      await Promise.allSettled(Object.values(queues).map((q) => q.close()));
      await subscriber?.quit().catch(() => undefined);
      await redis.quit().catch(() => undefined);
      await db.$disconnect();
    },
  };
}

export async function publishPricingChanged(ctx: AppContext): Promise<void> {
  ctx.pricing.invalidate();
  await ctx.redis.publish(CHANNEL_PRICING, "1");
}

export async function publishTenantChanged(ctx: AppContext, tenantId: string): Promise<void> {
  ctx.tenants.invalidate(tenantId);
  await ctx.redis.publish(CHANNEL_TENANT, tenantId);
}
