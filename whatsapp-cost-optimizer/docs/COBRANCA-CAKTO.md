# Cobrança do WCO pela Cakto

Toda conta nova ganha **30 dias grátis** (`TRIAL_DAYS`). Depois, a empresa assina um plano em
**Plano e uso**:

| Plano | Preço | Código interno |
|---|---|---|
| Empresa pequena | R$ 199/mês | `STARTER` |
| Empresa média | R$ 399/mês | `PRO` |
| Empresa grande | sob consulta (a equipe define o plano `ENTERPRISE` na área interna) | `ENTERPRISE` |

Nenhum plano tem limite de mensagens. Se o mês grátis acabar sem assinatura, **a economia pausa**:
as mensagens continuam saindo exatamente como foram pedidas (nada quebra na operação do cliente),
só os motores de economia ficam desligados até a empresa assinar.

Fonte da integração: documentação oficial da Cakto — [Guia de Webhooks](https://docs.cakto.com.br/conceitos/webhooks.md)
e [Redirect pós-pagamento](https://docs.cakto.com.br/conceitos/redirect-pos-pagamento.md).

## Jeito rápido: assistente

No terminal do Codespaces, na pasta do projeto:

```bash
node scripts/configurar-cakto.mjs
```

Ele pergunta se deve **criar tudo pela API da Cakto**. Respondendo sim, basta uma chave de API da Cakto
(*Integrações › Cakto API › Criar Chave de API*, com os escopos de produtos, ofertas e webhooks): o
assistente cria o produto de assinatura mensal, as ofertas "WCO Empresa pequena" (R$ 199) e "WCO Empresa
média" (R$ 399) e o webhook com os eventos certos, e pega o secret direto da resposta da Cakto. A chave
fica só na memória do comando. Respondendo não, ele pede os dois links de checkout e o secret.

Depois, nos dois casos: grava o `.env`, deixa a porta 4000 pública, reinicia o WCO, confere se o endereço
público aceita uma entrega assinada como a Cakto assina e, no modo automático, pede à própria Cakto um
evento de teste. Os passos abaixo fazem o mesmo à mão.

## Configurar (uma vez)

1. **Na Cakto, crie um produto de assinatura mensal** com duas ofertas: "WCO Empresa pequena" (R$ 199)
   e "WCO Empresa média" (R$ 399). Copie o link de checkout de cada oferta
   (`https://pay.cakto.com.br/<oferta>`).
2. **Crie um webhook** em *Integrações › Webhooks* (painel da Cakto) apontando para
   `https://<endereço público da API>/api/v1/billing/cakto`, com os eventos:
   `purchase_approved`, `subscription_created`, `subscription_renewed`,
   `subscription_renewal_refused`, `subscription_late`, `subscription_late_recovered`,
   `subscription_paused`, `subscription_resumed`, `subscription_canceled`, `refund` e `chargeback`.
   Copie o **secret** que a Cakto gera.
3. **No `.env` do servidor** (nunca no Git, nunca em chat):

   ```bash
   CAKTO_CHECKOUT_PEQUENA=https://pay.cakto.com.br/<oferta pequena>
   CAKTO_CHECKOUT_MEDIA=https://pay.cakto.com.br/<oferta média>
   CAKTO_WEBHOOK_SECRET=<secret do webhook>
   SALES_CONTACT_URL=https://wa.me/55...   # opcional: botão "Falar com a gente" do plano grande
   ```

   e suba de novo (`docker compose … up -d --build`).
4. Na Cakto, use **Testar webhook**: a resposta deve ser `200`.

## Como funciona

- O botão **Assinar** abre o checkout da Cakto com `?callback=<token da conta>`. O token é opaco
- Depois que a empresa assina, **Plano e uso** mostra o plano dela em destaque ("Seu plano"). Os outros planos aparecem com "Trocar para este plano", que leva ao contato (`SALES_CONTACT_URL`): a troca é feita pela equipe, para a empresa não ficar com duas assinaturas na Cakto.
  (não tem e-mail nem nome) e volta no webhook (`data.callback`), o que liga o pagamento à conta certa.
  Sem o token (por exemplo, numa renovação), a conta é achada pelo id da assinatura na Cakto e, por
  último, pelo e-mail do dono da conta.
- Cada entrega é verificada pela assinatura `X-Cakto-Signature` (HMAC-SHA256 de
  `"{X-Cakto-Timestamp}.{corpo}"` com o secret, até 5 minutos de diferença); sem o header, vale o
  campo `secret` do corpo. Entrega repetida (retentativa) é ignorada pelo par `data.id` + evento.
  O conteúdo da entrega não é guardado (só o evento e o resultado), nem dados do comprador.
- Pagamento aprovado/renovado: plano ativo até a próxima cobrança, mais 3 dias de folga.
  Atraso ou recusa: aviso para a empresa, economia ligada até o fim do período pago.
  Cancelamento: economia ligada até o fim do período pago. Reembolso ou chargeback: pausa na hora.
- Contas criadas antes do mês grátis existir não pausam.

O redirect de volta ao WCO depois do pagamento é opcional e depende de liberação da Cakto
(e-mail para compliance@cakto.com.br, ver a documentação). Sem ele, o comprador fica na tela de
aprovação da Cakto e o plano é ativado do mesmo jeito, pelo webhook.
