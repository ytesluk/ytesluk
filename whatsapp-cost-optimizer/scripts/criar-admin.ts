/**
 * pnpm criar-admin — creates (or resets the password of) the WCO operator's own account on a server.
 *
 * The operator e-mails in PLATFORM_ADMIN_EMAILS cannot sign up through the site (nobody may claim
 * them), so the first login is made here, from the server's terminal:
 *
 *   docker compose ... run --rm -it -e ADMIN_EMAIL=voce@empresa.com migrate pnpm criar-admin
 *
 * The password is typed in the terminal (echoed as "*") and only its hash is stored. The account is
 * the owner of its own company "WCO" on the Empresa grande plan, so the savings never pause there.
 * Running it again for an existing e-mail only sets a new password.
 */
import { stdin, stdout } from "node:process";

/** Without a terminal (piped input), the answers are read in order, one per line. */
let pipedLines: Promise<string[]> | undefined;
function piped(): Promise<string[]> {
  pipedLines ??= new Promise((resolve) => {
    let buf = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (c: string) => (buf += c));
    stdin.on("end", () => resolve(buf.split(/\r?\n/)));
  });
  return pipedLines;
}

/** Reads one line from the terminal; the password is echoed as "*". */
function readLine(question: string, secret: boolean): Promise<string> {
  stdout.write(question);
  if (!stdin.isTTY) return piped().then((lines) => (lines.shift() ?? "").trim());
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve) => {
    let buf = "";
    const onData = (chunk: string) => {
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

const email = (process.env.ADMIN_EMAIL || (await readLine("E-mail do administrador: ", false))).trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error("[erro] E-mail inválido.");
  process.exit(1);
}
const admins = (process.env.PLATFORM_ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase());
if (!admins.includes(email)) console.log(`[!] ${email} não está em PLATFORM_ADMIN_EMAILS: a conta será criada, mas sem o menu interno.`);

const password = await readLine("Senha (mínimo 10 caracteres): ", true);
if (password.length < 10) {
  console.error("[erro] A senha precisa ter pelo menos 10 caracteres.");
  process.exit(1);
}
if ((await readLine("Repita a senha: ", true)) !== password) {
  console.error("[erro] As senhas não são iguais.");
  process.exit(1);
}

// Sign-up refuses operator e-mails; this terminal on the server is the one place allowed to use them.
process.env.PLATFORM_ADMIN_EMAILS = "";
const { hashPassword } = await import("@wco/config");
const { createAppContext, signup } = await import("@wco/services");
const ctx = createAppContext({ service: "criar-admin", subscribe: false });
try {
  const existing = await ctx.db.user.findUnique({ where: { email } });
  if (existing) {
    await ctx.db.user.update({ where: { id: existing.id }, data: { passwordHash: hashPassword(password), active: true } });
    await ctx.redis.del(`wco-login-fail:${(await import("node:crypto")).createHash("sha256").update(email).digest("hex").slice(0, 32)}`);
    console.log(`[ok] Senha nova definida para ${email}.`);
  } else {
    const s = await signup(ctx, { companyName: "WCO", name: "Administrador", email, password, acceptTerms: true });
    await ctx.db.tenant.update({ where: { id: s.user.tenant.id }, data: { plan: "ENTERPRISE", trialEndsAt: null } });
    console.log(`[ok] Conta criada: ${email} (empresa "WCO", plano Empresa grande).`);
  }
} finally {
  await ctx.close();
}
