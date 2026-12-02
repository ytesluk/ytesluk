/** The subscription shape the rule needs (Prisma's Subscription row fits). */
export interface SubscriptionLike {
  plan: string;
  status: string;
  endsAt: Date | null;
  provider?: string | null;
}

/**
 * Whether the savings engines run for an account now (subscription.ts explains the plans):
 * a contract set by the WCO team, a paid period not over yet, or the free trial still running.
 */
export function savingsActive(tenant: { plan: string; trialEndsAt: Date | null }, sub: SubscriptionLike | null, now: Date): boolean {
  if (tenant.plan === "ENTERPRISE") return true; // contract handled by the WCO team
  if (isPaid(sub, now)) return true;
  // Accounts from before trials (and seeds) are never paused, unless a gateway subscription of theirs ended.
  if (!tenant.trialEndsAt) return !sub?.provider;
  return now < tenant.trialEndsAt;
}

/** A paid plan whose period is not over (the FREE row every account starts with does not count). */
export function isPaid(sub: (SubscriptionLike & { provider?: string | null }) | null, now: Date): boolean {
  return !!sub && sub.plan !== "FREE" && sub.status !== "ENDED" && sub.status !== "PAUSED" && (!sub.endsAt || sub.endsAt > now);
}
