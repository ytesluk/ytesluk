/**
 * node scripts/configurar-cakto.mjs   — turns on the WCO subscription payments (Cakto) in one command.
 * Plain Node (>= 18), no `pnpm install` needed. Meant for GitHub Codespaces (works elsewhere with --url).
 * Guide: docs/COBRANCA-CAKTO.md.
 *
 * What only the person can do (their Cakto account): create the subscription offers and the webhook.
 * Everything else is done here:
 *   1. shows the webhook address to register in Cakto (this API's public /api/v1/billing/cakto);
 *   2. asks for the two checkout links and the webhook secret (the secret is echoed as "*");
 *   3. writes them to .env (never to Git), makes Codespaces port 4000 public and restarts the stack;
 *   4. checks that the public address answers a signed test delivery exactly as Cakto signs it.
 *
 * Values can also come from the environment: WCO_CAKTO_PEQUENA, WCO_CAKTO_MEDIA, WCO_CAKTO_SECRET,
 * WCO_SALES_CONTACT_URL. Options: --url <public base URL of port 4000> (outside Codespaces),
 * --sem-docker (do not restart docker compose), --env-file <path> (default .env).
 */
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    "sem-docker": { type: "boolean", default: false },
    "env-file": { type: "string", default: ".env" },
  },
});
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const say = (m = "") => console.log(m);
class SetupError extends Error {}
const fail = (m) => {
  throw new SetupError(m);
};

/** Reads one line from the terminal; secrets are echoed as "*" (pasting works). */
function readLine(question, secret) {
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          stdout.write("\n");
          resolve(buf.trim());
          return;
        }
        if (ch === "\u0003") {
          stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (buf.length) {
            buf = buf.slice(0, -1);
            stdout.write("\b \b");
          }
          continue;
        }
        if (ch < " ") continue;
        buf += ch;
        stdout.write(secret ? "*" : ch);
      }
    };
    stdin.on("data", onData);
  });
}

async function prompt(question, { secret = false, env, optional = false } = {}) {
  if (env && process.env[env]) return process.env[env].trim();
  if (!stdin.isTTY) return optional ? "" : fail(`Falta ${env} (entrada não interativa).`);
  return readLine(question, secret);
}

function writeEnv(path, updates) {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const seen = new Set();
  const out = lines.map((line) => {
    const key = line.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1];
    if (key && key in updates) {
      seen.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  const missing = Object.keys(updates).filter((k) => !seen.has(k));
  if (missing.length) out.push("", "# configurado por scripts/configurar-cakto.mjs", ...missing.map((k) => `${k}=${updates[k]}`));
  writeFileSync(path, out.join("\n").replace(/\n*$/, "\n"));
  chmodSync(path, 0o600);
}

function publicBase() {
  if (args.url) return args.url.replace(/\/$/, "");
  const name = process.env.CODESPACE_NAME;
  const domain = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;
  if (name && domain) return `https://${name}-4000.${domain}`;
  return fail("Fora do Codespaces: informe --url com o endereço público HTTPS da API (porta 4000).");
}

const run = (cmd, cmdArgs) => spawnSync(cmd, cmdArgs, { stdio: "inherit" }).status === 0;

/** A Cakto checkout link: https://pay.cakto.com.br/<offer id>, nothing else after it. */
function checkoutLink(v, label) {
  let u;
  try {
    u = new URL(v);
  } catch {
    return fail(`${label}: não é um link (ex.: https://pay.cakto.com.br/abc123).`);
  }
  if (u.protocol !== "https:" || !u.hostname.endsWith("cakto.com.br")) fail(`${label}: use o link de checkout da oferta na Cakto (https://pay.cakto.com.br/...).`);
  u.search = "";
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}

/** Sends one delivery signed the way Cakto signs it (an abandoned checkout: the WCO records nothing). */
async function signedTest(endpoint, secret) {
  const body = JSON.stringify({ secret, event: "checkout_abandonment", data: { offer: null, product: null, customerName: null, customerEmail: null, customerCellphone: null, checkoutUrl: null, createdAt: new Date().toISOString() } });
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = `v1=${createHmac("sha256", secret).update(`${ts}.`).update(body).digest("hex")}`;
  const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", "x-cakto-timestamp": ts, "x-cakto-signature": signature }, body });
  return res.status;
}

async function main() {
  say("WCO — ligar a cobrança pela Cakto\n");
  if (!existsSync("docker-compose.yml")) fail("Rode este comando na pasta do projeto (whatsapp-cost-optimizer).");
  const base = publicBase();
  const endpoint = `${base}/api/v1/billing/cakto`;

  say("1) Na Cakto, crie um produto de ASSINATURA MENSAL com duas ofertas:");
  say("     • WCO Empresa pequena — R$ 199/mês");
  say("     • WCO Empresa média   — R$ 399/mês");
  say("   e copie o link de checkout de cada oferta (https://pay.cakto.com.br/...).\n");
  say("2) Em Integrações › Webhooks, crie um webhook com este endereço:");
  say(`     ${endpoint}`);
  say("   e marque os eventos: purchase_approved, subscription_created, subscription_renewed,");
  say("   subscription_renewal_refused, subscription_late, subscription_late_recovered, subscription_paused,");
  say("   subscription_resumed, subscription_canceled, refund e chargeback. Copie o secret que a Cakto gera.\n");
  say("3) Cole os valores abaixo (o secret aparece como ****):\n");

  const pequena = checkoutLink(await prompt("   Link de checkout — Empresa pequena: ", { env: "WCO_CAKTO_PEQUENA" }), "Empresa pequena");
  const media = checkoutLink(await prompt("   Link de checkout — Empresa média: ", { env: "WCO_CAKTO_MEDIA" }), "Empresa média");
  if (pequena === media) fail("Os dois links são iguais: cada plano precisa da sua própria oferta.");
  const secret = await prompt("   Secret do webhook: ", { secret: true, env: "WCO_CAKTO_SECRET" });
  if (secret.length < 8) fail("Secret vazio ou curto demais: copie o secret do webhook na Cakto.");
  const sales = await prompt("   Contato para 'Empresa grande' (link de WhatsApp, mailto: ou página; Enter para pular): ", { env: "WCO_SALES_CONTACT_URL", optional: true });

  const updates = { CAKTO_CHECKOUT_PEQUENA: pequena, CAKTO_CHECKOUT_MEDIA: media, CAKTO_WEBHOOK_SECRET: secret };
  if (sales) updates.SALES_CONTACT_URL = sales;
  writeEnv(args["env-file"], updates);
  say(`\n[ok] ${args["env-file"]} atualizado (ele não vai para o Git).`);

  if (process.env.CODESPACE_NAME) {
    if (!run("gh", ["codespace", "ports", "visibility", "4000:public", "-c", process.env.CODESPACE_NAME])) {
      say("[!] Não consegui deixar a porta 4000 pública. Faça na aba Portas: botão direito na 4000 › Visibilidade › Pública.");
    } else say("[ok] Porta 4000 pública (a Cakto precisa alcançar o WCO).");
  }
  if (!args["sem-docker"]) {
    const files = process.env.CODESPACE_NAME ? ["-f", "docker-compose.yml", "-f", "infra/docker/compose.host-network.yml"] : [];
    say("\nReiniciando o WCO com a configuração nova…");
    if (!run("docker", ["compose", ...files, "up", "-d"])) fail("docker compose falhou (veja a saída acima).");
  }

  say("\nConferindo se o endereço público responde a uma entrega assinada como a Cakto assina…");
  let status = 0;
  for (let i = 0; i < 30 && status !== 200 && status !== 401; i++) {
    try {
      status = await signedTest(endpoint, secret);
    } catch {
      status = 0;
    }
    if (status !== 200) await sleep(3000);
  }
  if (status === 401) fail("O WCO recusou a assinatura: o secret do .env não é o que o servidor carregou. Rode de novo.");
  if (status === 503) fail("O WCO ainda não carregou o secret: confira o .env e rode de novo.");
  if (status !== 200) fail(`O endereço público não respondeu (status ${status || "sem resposta"}). A porta 4000 está pública?`);
  say("[ok] O WCO recebe e confere as entregas da Cakto.\n");

  say("Pronto! A cobrança está ligada:");
  say("  • Em Plano e uso, o botão 'Assinar' abre o pagamento da Cakto.");
  say("  • Pagamento aprovado ativa o plano sozinho; renovação, atraso, cancelamento e reembolso também.");
  say("  • Na Cakto, use 'Testar webhook': a resposta deve ser 200.");
  say("\nImportante: a Cakto só alcança o WCO enquanto este Codespace estiver ligado e com a porta 4000 pública.");
  say("Para cobrar clientes de verdade, coloque o WCO num servidor de produção (docs/DEPLOYMENT.md).");
}

main().catch((e) => {
  if (e instanceof SetupError) {
    console.error(`\n[erro] ${e.message}`);
    process.exit(1);
  }
  throw e;
});
