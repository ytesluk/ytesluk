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

export default function BillingPage() {
  const status = useApi<SubscriptionState>("billing/subscription");
  const usage = useApi<Usage>("billing");
  const me = useApi<{ actor: { role: string } }>("auth/me");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const owner = me.data?.actor.role === "OWNER";
  const s = status.data;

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

          <Card title="Planos" subtitle="Sem limite de mensagens. Se tiver dúvida de qual escolher, a nossa equipe indica o plano certo para a sua operação.">
            {error ? (
              <div className="mb-4">
                <ErrorBox error={error} title="Não foi possível abrir o pagamento" />
              </div>
            ) : null}
            <ul className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {PLANS.map((p) => {
                const key = CHECKOUT_KEY[p.code];
                const current = s.state === "PAID" || s.state === "CONTRACT" ? s.plan === p.code : false;
                return (
                  <li key={p.code} className={`flex flex-col rounded-2xl border p-5 ${current ? "border-[var(--accent)] bg-surface" : "border-line bg-surface"}`}>
                    <p className="font-display text-[18px] font-semibold text-ink">{p.name}</p>
                    <p className="mt-2 flex items-baseline gap-1.5">
                      <span className={p.fee === null ? "font-display text-[24px] font-semibold text-ink" : "figure text-[26px] font-semibold text-ink"}>{p.fee === null ? "Sob consulta" : money(p.fee, "BRL", 0)}</span>
                      {p.fee ? <span className="text-sm text-muted">/mês</span> : null}
                    </p>
                    <p className="mt-2 flex-1 text-sm text-ink-2">{p.blurb}</p>
                    <div className="mt-4">
                      {current ? (
                        <p className="text-sm font-medium text-accent">Seu plano atual</p>
                      ) : key ? (
                        owner ? (
                          <Button variant="primary" className="w-full" loading={busy === key} disabled={!s.checkout[key] || !!busy} onClick={() => void subscribe(key)}>
                            {s.checkout[key] ? "Assinar" : "Pagamento em breve"}
                          </Button>
                        ) : (
                          <p className="text-sm text-muted">Peça ao dono da conta para assinar.</p>
                        )
                      ) : s.salesContactUrl ? (
                        <a href={s.salesContactUrl} target="_blank" rel="noreferrer" className="inline-flex h-10 w-full items-center justify-center rounded-lg border border-rule bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-2">
                          Falar com a gente
                        </a>
                      ) : (
                        <p className="text-sm text-muted">Fale com a equipe do WCO.</p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className="mt-4 text-xs text-muted">O pagamento é feito na Cakto (cartão, Pix ou boleto). Assim que ele for aprovado, o plano é ativado sozinho aqui.</p>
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
