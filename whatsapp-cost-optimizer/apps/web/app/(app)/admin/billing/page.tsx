"use client";

import { useState } from "react";
import { Button, Card, ErrorBox, KeyValue, Loading, Notice, PageHeader } from "@/components/ui";
import { PLANS, TRIAL_DAYS } from "@/components/landing/plans";
import { ApiError, api, useApi } from "@/lib/api";
import { int, money } from "@/lib/format";

/** GET billing/subscription (packages/services/src/subscription.ts). */
interface SubscriptionState {
  plan: string;
  savingsActive: boolean;
  state: "TRIAL" | "TRIAL_ENDED" | "PAID" | "CONTRACT" | "LEGACY";
  trialEndsAt: string | null;
  trialDaysLeft: number | null;
  subscription: { plan: string; status: string; endsAt: string | null; provider: string | null } | null;
  checkout: { PEQUENA: boolean; MEDIA: boolean };
  salesContactUrl: string | null;
}
interface Usage {
  usage: { periodKey: string; timezone: string; intents: number; messages: number };
}

const PLAN_NAME: Record<string, string> = { FREE: "Mês grátis", STARTER: "Empresa pequena", PRO: "Empresa média", ENTERPRISE: "Empresa grande" };
const CHECKOUT_KEY: Record<string, "PEQUENA" | "MEDIA"> = { STARTER: "PEQUENA", PRO: "MEDIA" };
const day = (v: string) => new Date(v).toLocaleDateString("pt-BR");

/** One line that says where the account stands, in the words the company uses. */
function StatusNotice({ s }: { s: SubscriptionState }) {
  const sub = s.subscription;
  if (s.state === "TRIAL")
    return (
      <Notice tone="good">
        <strong>
          Você está no mês grátis: falta{s.trialDaysLeft === 1 ? "" : "m"} {s.trialDaysLeft} dia{s.trialDaysLeft === 1 ? "" : "s"}
        </strong>
        {s.trialEndsAt ? ` (até ${day(s.trialEndsAt)})` : ""}. Assine um plano antes de acabar para a economia não pausar.
      </Notice>
    );
  if (s.state === "TRIAL_ENDED")
    return (
      <Notice tone="warning">
        <strong>Seu mês grátis acabou e a economia está pausada.</strong> As mensagens continuam saindo normalmente. Escolha um plano para voltar a economizar.
      </Notice>
    );
  if (s.state === "PAID" && sub?.status === "PAST_DUE")
    return (
      <Notice tone="warning">
        <strong>O pagamento da assinatura não foi aprovado.</strong> A Cakto vai tentar de novo; confira a forma de pagamento. A economia segue ligada{sub.endsAt ? ` até ${day(sub.endsAt)}` : ""}.
      </Notice>
    );
  if (s.state === "PAID" && sub?.status === "CANCELED")
    return <Notice tone="warning">Assinatura cancelada. A economia segue ligada até {sub.endsAt ? day(sub.endsAt) : "o fim do período pago"}.</Notice>;
  if (s.state === "PAID")
    return (
      <Notice tone="good">
        <strong>Plano {PLAN_NAME[s.plan] ?? s.plan} ativo.</strong> A economia está ligada{sub?.endsAt ? `; próxima renovação até ${day(sub.endsAt)}` : ""}.
      </Notice>
    );
  if (s.state === "CONTRACT") return <Notice tone="good">Plano Empresa grande, com condições combinadas com a equipe do WCO.</Notice>;
  return <Notice>Plano atual: {PLAN_NAME[s.plan] ?? s.plan}.</Notice>;
}

function Price({ fee }: { fee: number | null }) {
  return (
    <p className="mt-2 flex items-baseline gap-1.5">
      <span className={fee === null ? "font-display text-[24px] font-semibold text-ink" : "figure text-[26px] font-semibold text-ink"}>{fee === null ? "Sob consulta" : money(fee, "BRL", 0)}</span>
      {fee ? <span className="text-sm text-muted">/mês</span> : null}
    </p>
  );
}

/** The plan the company chose, with what it means for the account right now. */
function CurrentPlan({ s }: { s: SubscriptionState }) {
  const plan = PLANS.find((p) => p.code === s.plan);
  if (!plan) return null;
  const sub = s.subscription;
  const status =
    s.state === "CONTRACT"
      ? "Condições combinadas com a equipe do WCO"
      : sub?.status === "PAST_DUE"
        ? "Pagamento pendente"
        : sub?.status === "CANCELED"
          ? "Cancelado, ativo até o fim do período pago"
          : "Ativo";
  const items: [string, string][] = [
    ["Situação", status],
    ["Economia", s.savingsActive ? "ligada" : "pausada"],
  ];
  if (sub?.endsAt && s.state === "PAID") items.push([sub.status === "CANCELED" ? "Ativo até" : "Próxima renovação", day(sub.endsAt)]);
  return (
    <Card title="Seu plano" subtitle="O plano que a sua empresa escolheu.">
      <div className="flex flex-col gap-6 md:flex-row md:items-start">
        <div className="rounded-2xl border border-[var(--accent)] bg-surface p-5 md:w-[320px]">
          <p className="text-xs font-medium uppercase tracking-wide text-accent">Plano atual</p>
          <p className="mt-1 font-display text-[20px] font-semibold text-ink">{plan.name}</p>
          <Price fee={plan.fee} />
          <p className="mt-2 text-sm text-ink-2">{plan.blurb}</p>
        </div>
        <div className="flex-1">
          <KeyValue items={items} cols={1} />
          {s.state === "PAID" ? <p className="mt-4 text-xs text-muted">A cobrança é feita pela Cakto. Recibos e a forma de pagamento ficam no e-mail da compra.</p> : null}
        </div>
      </div>
    </Card>
  );
}

export default function BillingPage() {
  const status = useApi<SubscriptionState>("billing/subscription");
  const usage = useApi<Usage>("billing");
  const me = useApi<{ actor: { role: string } }>("auth/me");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const owner = me.data?.actor.role === "OWNER";
  const s = status.data;
  /** The company already chose a plan (paid on Cakto or agreed with the team): show it first, not as one more offer. */
  const hasPlan = !!s && (s.state === "PAID" || s.state === "CONTRACT") && PLANS.some((p) => p.code === s.plan);
  const others = hasPlan ? PLANS.filter((p) => p.code !== s!.plan) : PLANS;

  const subscribe = async (plan: "PEQUENA" | "MEDIA") => {
    setBusy(plan);
    setError(null);
    try {
      const r = await api<{ url: string }>("billing/checkout", { body: { plan } });
      window.location.href = r.url;
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, String(e)));
      setBusy(null);
    }
  };

  return (
    <>
      <PageHeader title="Plano e uso" description={`Sua assinatura do WCO. Toda conta começa com ${TRIAL_DAYS} dias grátis; as mensagens de WhatsApp continuam cobradas pela Meta, direto na sua conta.`} />
      {status.error ? <ErrorBox error={status.error} /> : null}
      {status.loading && !s ? <Loading /> : null}
      {s ? (
        <div className="space-y-6">
          <StatusNotice s={s} />

          {hasPlan ? <CurrentPlan s={s} /> : null}

          <Card
            title={hasPlan ? "Outros planos" : "Planos"}
            subtitle={
              hasPlan
                ? "Para trocar de plano, fale com a gente: ajustamos a assinatura sem cobrar duas vezes."
                : "Sem limite de mensagens. Se tiver dúvida de qual escolher, a nossa equipe indica o plano certo para a sua operação."
            }
          >
            {error ? (
              <div className="mb-4">
                <ErrorBox error={error} title="Não foi possível abrir o pagamento" />
              </div>
            ) : null}
            <ul className={`grid grid-cols-1 gap-4 ${others.length === 2 ? "md:grid-cols-2" : "md:grid-cols-3"}`}>
              {others.map((p) => {
                const key = CHECKOUT_KEY[p.code];
                return (
                  <li key={p.code} className="flex flex-col rounded-2xl border border-line bg-surface p-5">
                    <p className="font-display text-[18px] font-semibold text-ink">{p.name}</p>
                    <Price fee={p.fee} />
                    <p className="mt-2 flex-1 text-sm text-ink-2">{p.blurb}</p>
                    <div className="mt-4">
                      {hasPlan || !key ? (
                        s.salesContactUrl ? (
                          <a href={s.salesContactUrl} target="_blank" rel="noreferrer" className="inline-flex h-10 w-full items-center justify-center rounded-lg border border-rule bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-2">
                            {hasPlan ? "Trocar para este plano" : "Falar com a gente"}
                          </a>
                        ) : (
                          <p className="text-sm text-muted">Fale com a equipe do WCO.</p>
                        )
                      ) : owner ? (
                        <Button variant="primary" className="w-full" loading={busy === key} disabled={!s.checkout[key] || !!busy} onClick={() => void subscribe(key)}>
                          {s.checkout[key] ? "Assinar" : "Pagamento em breve"}
                        </Button>
                      ) : (
                        <p className="text-sm text-muted">Peça ao dono da conta para assinar.</p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {hasPlan ? null : <p className="mt-4 text-xs text-muted">O pagamento é feito na Cakto (cartão, Pix ou boleto). Assim que ele for aprovado, o plano é ativado sozinho aqui.</p>}
          </Card>

          {usage.data ? (
            <Card title={`Uso em ${usage.data.usage.periodKey}`} subtitle={`Mês civil no fuso ${usage.data.usage.timezone}.`}>
              <KeyValue
                items={[
                  ["Pedidos de envio recebidos", int(usage.data.usage.intents)],
                  ["Mensagens enviadas", int(usage.data.usage.messages)],
                  ["Economia", s.savingsActive ? "ligada" : "pausada"],
                ]}
              />
            </Card>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
