# Colocar o WCO no ar (servidor + domínio próprio)

Resultado: o WCO funcionando 24 horas em `https://seudominio`, sem depender do Codespace.
Site, cadastro, login, painel, API, conversas, envio pela Meta, webhooks da Meta e da Cakto,
assinatura, alertas e backup diário do banco.

Tempo: cerca de 1 hora, quase toda esperando (DNS e a primeira montagem).

## 1. Comprar o domínio

- Domínio `.com.br`: [registro.br](https://registro.br), cerca de R$ 40 por ano (precisa de CPF ou CNPJ).
- Ou `.com`: em qualquer registrador (Cloudflare, Namecheap, Hostinger…).

## 2. Contratar o servidor (VPS)

Escolha um servidor com **Ubuntu 24.04** (ou 22.04), **4 GB de RAM** ou mais, 2 vCPUs e 40 GB de disco
(Intel/AMD ou ARM).
Exemplos: Hetzner (CX22/CPX21), Contabo, Hostinger VPS (KVM 2), DigitalOcean, Magalu Cloud.

Anote o **IP público** do servidor e a senha (ou chave SSH) do usuário `root`.

### Opção grátis: Oracle Cloud Always Free

1. Crie a conta em [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) (pede cartão só para
   verificar). **Home Region:** Brazil East (São Paulo) — não dá para trocar depois.
2. **Compute › Instances › Create instance**:
   - **Image:** Canonical Ubuntu 24.04 (a normal, não a "Minimal").
   - **Shape:** Ampere › **VM.Standard.A1.Flex**, 2 OCPUs e 12 GB de memória (dentro do grátis:
     até 4 OCPUs e 24 GB no total). Se aparecer "Out of capacity", tente outro *Availability domain*
     ou mais tarde.
   - **Networking:** deixe criar a VCN nova e marque **Assign a public IPv4 address**.
   - **Add SSH keys:** *Generate a key pair for me* e **baixe a chave privada** (arquivo `.key`).
   - **Boot volume:** 50 GB está bom (o grátis vai até 200 GB no total).
3. Liberar o site na rede da Oracle: na instância, clique na **Subnet** › **Security Lists** ›
   *Default Security List* › **Add Ingress Rules**:
   - Source CIDR `0.0.0.0/0`, IP Protocol **TCP**, Destination Port Range **80,443**.
   (O firewall dentro do servidor o instalador abre sozinho.)
4. Opcional, mas recomendado: em **Billing › Upgrade and Manage Payment**, mude para
   **Pay As You Go**. Continua sem custo dentro do limite grátis e a Oracle deixa de desligar
   instâncias grátis com pouco uso.
5. Entrar pelo Windows (PowerShell), com a chave baixada:
   ```powershell
   ssh -i C:\Users\SEU_USUARIO\Downloads\ssh-key.key ubuntu@IP_DO_SERVIDOR
   ```
   Na Oracle o usuário é `ubuntu` (não `root`); por isso o instalador roda com `sudo`.

## 3. Apontar o domínio para o servidor (DNS)

No painel do domínio (no registro.br: *Domínio › DNS › Editar zona*), crie:

| Tipo | Nome | Valor |
|---|---|---|
| A | (vazio, ou `@`) | IP do servidor |
| A | `www` | IP do servidor |

A propagação leva de alguns minutos a algumas horas. Para conferir: `nslookup seudominio`.

## 4. Instalar (um comando)

No seu computador (ou no terminal do Codespace), entre no servidor:

```bash
ssh root@IP_DO_SERVIDOR
```

E no servidor:

```bash
curl -fsSL https://raw.githubusercontent.com/ytesluk/ytesluk/claude/whatsapp-cost-optimizer-pyd4uw/whatsapp-cost-optimizer/infra/servidor/instalar.sh -o instalar.sh
sudo bash instalar.sh
```

Ele pergunta:

| Pergunta | Onde achar |
|---|---|
| Domínio | o que você comprou, ex.: `wco.com.br` |
| E-mail de administrador | o seu; vira o login do menu interno (Preços, Políticas, Observabilidade…) |
| ID do app e Chave secreta da Meta | developers.facebook.com › seu app › Configurações do app › Básico |
| Links de checkout e secret da Cakto | no Codespace: `grep -E '^(CAKTO_\|SALES_CONTACT_URL)' .env` |
| Contato da Empresa grande | link de WhatsApp (`https://wa.me/55...`), `mailto:` ou página |

Todas as outras senhas (banco, criptografia, sessão) são geradas sozinhas e ficam em
`/opt/wco/whatsapp-cost-optimizer/.env.producao`, que só o root lê. **Guarde uma cópia desse arquivo
num lugar seguro** (gerenciador de senhas): sem a `ENCRYPTION_KEY` dele, os tokens da Meta e os
telefones gravados não podem ser lidos.

No fim, ele cria a sua conta de administrador (a senha é digitada ali, sem aparecer) e mostra o resumo.

## 5. Ligar a Meta e a Cakto no endereço novo

**Meta** (developers.facebook.com › seu app › WhatsApp › Configuração › Webhook › Editar):

- URL de retorno: `https://seudominio/api/v1/webhooks/meta`
- Token de verificação: no servidor, `sudo grep VERIFY_TOKEN /opt/wco/whatsapp-cost-optimizer/.env.producao`
  (copie só o que está entre as aspas)
- Clique em **Verificar e salvar** e assine o campo **messages**.

**Cakto** (Integrações › Webhooks › webhook "WCO — assinaturas" › editar):

- Troque a URL para `https://seudominio/api/v1/billing/cakto` e salve.
- Clique em **Testar webhook**: deve dar 200.
- Se a Cakto gerar um secret novo ao editar, rode no servidor `sudo bash instalar.sh`, responda **n**
  para "usar a mesma configuração" e cole o secret novo (as outras respostas já vêm preenchidas).

**Meta, domínio do app**: em Configurações do app › Básico, coloque `seudominio` em *Domínios do app*
e os links de **Política de privacidade** e **Termos** (a Meta exige para o app ficar ativo).

## 6. Pronto: como as empresas usam

1. Entram em `https://seudominio`, clicam em **Começar grátis** e criam a conta (30 dias grátis).
2. Em **Conectar WhatsApp › Conecte agora**, informam o ID da conta (WABA), o ID do número e um token
   de acesso de usuário do sistema da empresa. O token é conferido na Meta e guardado criptografado.
3. Em **Plano e uso**, assinam pela Cakto; o pagamento aprovado ativa o plano sozinho.

O botão **Conectar com o Facebook** (Embedded Signup, sem copiar IDs e token) só aparece quando o app
for aprovado pela Meta como *Tech Provider*. Isso é um processo da Meta (verificação da empresa e
análise do app), não do WCO. Quando sair, adicione ao `.env.producao` e rode `atualizar.sh`:

```
META_PARTNER_TYPE='TECH_PROVIDER'
META_EMBEDDED_SIGNUP_CONFIG_ID='...'
META_ADVANCED_ACCESS_CONFIRMED='true'
```

## Dia a dia

| Para | Comando (no servidor) |
|---|---|
| Atualizar para a versão mais nova | `sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/atualizar.sh` |
| Trocar a senha do administrador | `sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/criar-admin.sh` |
| Ver o que está rodando | `sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/wco.sh ps` |
| Ver os registros | `sudo bash /opt/wco/whatsapp-cost-optimizer/infra/servidor/wco.sh logs -f --tail 100 api worker` |
| Backups do banco | `ls /opt/wco/whatsapp-cost-optimizer/backups` (um por dia, 14 dias) |

Copie os backups para fora do servidor de vez em quando (por exemplo `scp` para o seu computador ou um
backup automático do provedor da VPS).

### Restaurar um backup

```bash
cd /opt/wco/whatsapp-cost-optimizer
sudo bash infra/servidor/wco.sh stop api worker web
sudo bash infra/servidor/wco.sh exec -T postgres pg_restore -U wco -d wco --clean --if-exists < backups/wco-AAAA-MM-DD_HHMM.dump
sudo bash infra/servidor/atualizar.sh
```

## O que fica no servidor

| Peça | Exposta na internet? |
|---|---|
| Caddy (HTTPS automático, Let's Encrypt) | sim, portas 80 e 443 |
| Site e painel (Next.js) | não, só pelo Caddy |
| API (`/api/...`: sistemas das empresas, webhooks, documentação em `/api/docs`) | não, só pelo Caddy |
| Worker (envios, agendamentos, alertas) | não |
| PostgreSQL e Redis | não |
| Backup diário | não |

O firewall (ufw) deixa abertas só as portas do SSH, 80 e 443. Arquivos usados:
`infra/servidor/compose.producao.yml`, `Caddyfile`, `instalar.sh`, `atualizar.sh`, `criar-admin.sh`, `wco.sh` e `backup.sh`.
