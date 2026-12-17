import { audit, q } from "./db";
import { sendMail, smtpReady } from "./mail";
import { loadPlatform } from "./platform";
import { getLive } from "./zapo/session";

const dayLabel = (days: number) => days <= 0 ? "hoje" : days === 1 ? "amanhã" : `em ${days} dias`;

/** Dias antes do vencimento em que a cobrança também vai pelo WhatsApp (0 = no dia em que venceu). */
export const WHATSAPP_DUE_DAYS = new Set([3, 1, 0]);

/** Número do dono (com ou sem 55, com máscara) vira o contato do WhatsApp; "" se não parecer celular do Brasil. Exportada para teste. */
export const billingJid = (phone: string): string => {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10 || digits.length === 11) return `55${digits}@s.whatsapp.net`;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) return `${digits}@s.whatsapp.net`;
  return "";
};

/** Só manda cobrança entre 9h e 20h de Brasília; fora disso espera o próximo horário bom. Exportada para teste. */
export const billingHourOk = (now: Date) => {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hourCycle: "h23" }).format(now));
  return hour >= 9 && hour < 20;
};

const money = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Texto da cobrança pelo WhatsApp: leve, com o resultado do robô e o link de pagamento. Exportada para teste. */
export const billingMessage = (input: { owner: string; days: number; ends: Date; posts: number; priceCents: number; link: string }) => {
  const first = String(input.owner || "").trim().split(/\s+/)[0] || "tudo bem";
  const date = input.ends.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" });
  const price = input.priceCents > 0 ? ` (${money(input.priceCents)})` : "";
  const result = input.posts > 0
    ? `Nos últimos 30 dias o robô publicou *${input.posts.toLocaleString("pt-BR")} ofertas* nos seus grupos, sem você mexer um dedo 🤖🔥`
    : "O robô está prontinho pra seguir caçando ofertas pros seus grupos 🤖🔥";
  const opening = input.days <= 0
    ? `Fala, ${first}! 👋 Aqui é o Sidney, do Achadinhos.\n\nSua mensalidade venceu (${date}) e o robô está aqui de olho no relógio 👀`
    : input.days === 1
      ? `Fala, ${first}! 👋 Aqui é o Sidney, do Achadinhos.\n\nPassando rapidinho: sua mensalidade vence *amanhã* (${date}).`
      : `Fala, ${first}! 👋 Aqui é o Sidney, do Achadinhos.\n\nSó um toque: sua mensalidade vence em ${input.days} dias (${date}).`;
  const cta = input.days <= 0
    ? `Pra ele não tirar férias e seus grupos não ficarem parados, renova aqui${price}, leva 1 minutinho no Pix:\n👉 ${input.link}`
    : `Pra ele continuar trabalhando por você sem parar, é só renovar aqui${price}, 1 minutinho no Pix:\n👉 ${input.link}`;
  return `${opening}\n\n${result}\n\n${cta}\n\nSe já pagou, desconsidera 😉 Valeu pela parceria! 🙌`;
};

type DueRow = {
  id: number;
  name: string;
  email: string;
  owner: string;
  phone: string;
  ends_at: string;
  cycle: string | null;
  sub_status: string;
  pay_links: Record<string, string> | null;
  monthly_cents: number | null;
  price_cents: number | null;
};

/** Cobrança pelo WhatsApp da empresa da plataforma. Grava um aviso próprio (wa_due_...) só depois de enviar, então tenta de novo no próximo tick se o WhatsApp estiver fora. */
const remindByWhatsApp = async (row: DueRow, days: number, ends: Date, senderCompany: number, publicUrl: string) => {
  if (!WHATSAPP_DUE_DAYS.has(days) || !billingHourOk(new Date())) return;
  const kind = `wa_due_${days}:${ends.toISOString().slice(0, 10)}`;
  const [done] = await q<{ id: number }>("SELECT id FROM notices WHERE company_id = $1 AND kind = $2", [row.id, kind]);
  if (done) return;
  const jid = billingJid(row.phone);
  if (!jid) return;
  const [sender] = await q<{ id: number }>(
    "SELECT id FROM whatsapp_sessions WHERE company_id = $1 AND enabled = true AND status = 'connected' ORDER BY id LIMIT 1",
    [senderCompany]
  );
  const live = sender ? getLive(sender.id) : null;
  if (!sender || !live) return;
  const [stats] = await q<{ posts: number }>(
    "SELECT count(*)::int AS posts FROM posts WHERE company_id = $1 AND status = 'sent' AND created_at > now() - interval '30 days'",
    [row.id]
  );
  const cycle = row.cycle || "monthly";
  const link = row.pay_links?.[cycle] || row.pay_links?.monthly || `${publicUrl.replace(/\/+$/, "")}/assinatura`;
  const text = billingMessage({ owner: row.owner, days, ends, posts: stats?.posts || 0, priceCents: Number(row.price_cents ?? row.monthly_cents ?? 0), link });
  let status = "sent";
  let detail = jid.replace(/@.*/, "").replace(/\d(?=\d{4})/g, "*");
  try {
    await live.client.message.send(jid, text);
  } catch (err) {
    status = "failed";
    detail = String((err as Error).message || err).slice(0, 180);
  }
  await q(
    `INSERT INTO notices (company_id, kind, title, body, channel, status, detail)
     VALUES ($1,$2,$3,$4,'whatsapp',$5,$6) ON CONFLICT (company_id, kind) DO NOTHING`,
    [row.id, kind, `Cobrança pelo WhatsApp (${dayLabel(days)})`, text, status, detail]
  );
  await audit(row.id, null, "remind", `Cobrança da mensalidade pelo WhatsApp: ${status === "sent" ? "enviada" : "falhou"}`);
};

export const remindDue = async () => {
  const platform = await loadPlatform();
  const wanted = new Set(String(platform.warn_days || "7,3,1").split(",").map((item) => Number(item.trim())).filter((item) => Number.isFinite(item)));
  wanted.add(0);
  const rows = await q<DueRow>(
    `SELECT c.id, c.name, u.email, u.name AS owner, u.phone, coalesce(s.current_period_end, s.trial_ends_at) AS ends_at,
            s.cycle, s.status AS sub_status, p.pay_links, p.monthly_cents,
            CASE s.cycle WHEN 'yearly' THEN p.yearly_cents WHEN 'quarterly' THEN p.quarterly_cents WHEN 'semiannual' THEN p.semiannual_cents ELSE p.monthly_cents END AS price_cents
     FROM subscriptions s
     JOIN companies c ON c.id = s.company_id
     LEFT JOIN plans p ON p.id = s.plan_id
     JOIN LATERAL (SELECT name, email, phone FROM users WHERE company_id = c.id AND role = 'owner' ORDER BY id LIMIT 1) u ON true
     WHERE c.status = 'active' AND NOT c.courtesy AND s.status IN ('trialing', 'active')
       AND coalesce(s.current_period_end, s.trial_ends_at) IS NOT NULL`
  );
  const mailOn = await smtpReady();
  const senderCompany = Number(platform.billing_company_id) || 1;
  for (const row of rows) {
    const ends = new Date(row.ends_at);
    const days = Math.ceil((ends.getTime() - Date.now()) / 86400000);
    if (days < 0) continue;
    // Teste grátis não recebe cobrança pelo WhatsApp: só quem já paga a mensalidade.
    if (row.sub_status === "active" && row.id !== senderCompany) {
      await remindByWhatsApp(row, days, ends, senderCompany, platform.public_url || "").catch(err => console.error("[cobrança]", err));
    }
    if (!wanted.has(days)) continue;
    const kind = `due_${days}:${ends.toISOString().slice(0, 10)}`;
    const title = days <= 0 ? "A assinatura vence hoje" : `A assinatura vence ${dayLabel(days)}`;
    const body = `${row.name} vence em ${ends.toLocaleDateString("pt-BR")}. Entre no painel para renovar.`;
    const inserted = await q<{ id: number }>(
      `INSERT INTO notices (company_id, kind, title, body, channel, status)
       VALUES ($1,$2,$3,$4,'panel','open')
       ON CONFLICT (company_id, kind) DO NOTHING
       RETURNING id`,
      [row.id, kind, title, body]
    );
    if (!inserted.length) continue;
    await audit(row.id, null, "remind", title);
    if (!mailOn || !row.email) {
      await q("UPDATE notices SET detail = $2 WHERE id = $1", [inserted[0].id, mailOn ? "sem e-mail do dono" : "SMTP não configurado; aviso só no painel"]);
      continue;
    }
    try {
      await sendMail({ to: row.email, subject: title, text: `Olá, ${row.owner}.\n\n${body}\n` });
      await q("UPDATE notices SET channel = 'email', status = 'sent', detail = $2 WHERE id = $1", [inserted[0].id, row.email]);
    } catch (err) {
      await q("UPDATE notices SET status = 'failed', detail = $2 WHERE id = $1", [inserted[0].id, String((err as Error).message || err).slice(0, 180)]);
    }
  }
};
