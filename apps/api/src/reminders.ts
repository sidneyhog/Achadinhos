import { loadAsaas } from "./asaas";
import { audit, q } from "./db";
import { sendMail, smtpReady } from "./mail";
import { notifyOwner } from "./notify";
import { loadPlatform } from "./platform";
import { getLive } from "./zapo/session";

const brDate = (date: Date) => date.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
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
export const billingMessage = (input: { owner: string; days: number; ends: Date; posts: number; priceCents: number; link: string; methods?: string }) => {
  const how = input.methods || "no Pix";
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
    ? `Pra ele não tirar férias e seus grupos não ficarem parados, renova aqui${price}, leva 1 minutinho ${how}:\n👉 ${input.link}`
    : `Pra ele continuar trabalhando por você sem parar, é só renovar aqui${price}, 1 minutinho ${how}:\n👉 ${input.link}`;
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

/** Manda a cobrança pelo WhatsApp conectado da empresa da plataforma e registra o aviso (enviado ou falhou). */
const sendBilling = async (row: DueRow, days: number, ends: Date, senderCompany: number, publicUrl: string, kind: string, title: string) => {
  const jid = billingJid(row.phone);
  if (!jid) return { ok: false, error: "O dono desta empresa não tem celular cadastrado." };
  const [sender] = await q<{ id: number }>(
    "SELECT id FROM whatsapp_sessions WHERE company_id = $1 AND enabled = true AND status = 'connected' ORDER BY id LIMIT 1",
    [senderCompany]
  );
  const live = sender ? getLive(sender.id) : null;
  if (!sender || !live) return { ok: false, error: "O WhatsApp da sua empresa está desconectado. Conecte e tente de novo." };
  const [stats] = await q<{ posts: number }>(
    "SELECT count(*)::int AS posts FROM posts WHERE company_id = $1 AND status = 'sent' AND created_at > now() - interval '30 days'",
    [row.id]
  );
  const cycle = row.cycle || "monthly";
  // Com o Asaas ativo o link é a tela "Minha assinatura" do painel (Pix, cartão ou boleto, liberação automática);
  // os links do Nubank só valem quando o Asaas está desligado.
  const asaas = await loadAsaas().catch(() => null);
  const panel = `${publicUrl.replace(/\/+$/, "")}/assinatura`;
  const link = asaas?.active ? panel : (row.pay_links?.[cycle] || row.pay_links?.monthly || panel);
  const methods = asaas?.active ? "(Pix, cartão ou boleto)" : "no Pix";
  const text = billingMessage({ owner: row.owner, days, ends, posts: stats?.posts || 0, priceCents: Number(row.price_cents ?? row.monthly_cents ?? 0), link, methods });
  let error = "";
  try {
    await live.client.message.send(jid, text);
  } catch (err) {
    error = String((err as Error).message || err).slice(0, 180);
  }
  const detail = error || jid.replace(/@.*/, "").replace(/\d(?=\d{4})/g, "*");
  await q(
    `INSERT INTO notices (company_id, kind, title, body, channel, status, detail)
     VALUES ($1,$2,$3,$4,'whatsapp',$5,$6) ON CONFLICT (company_id, kind) DO NOTHING`,
    [row.id, kind, title, text, error ? "failed" : "sent", detail]
  );
  await audit(row.id, null, "remind", `${title}: ${error ? "falhou" : "enviada"}`);
  return error ? { ok: false, error: `O WhatsApp não entregou: ${error}` } : { ok: true };
};

/** Cobrança automática: grava o aviso só depois de tentar, então tenta de novo no próximo tick se o WhatsApp estiver fora. */
const remindByWhatsApp = async (row: DueRow, days: number, ends: Date, senderCompany: number, publicUrl: string) => {
  if (!WHATSAPP_DUE_DAYS.has(days) || !billingHourOk(new Date())) return;
  const kind = `wa_due_${days}:${ends.toISOString().slice(0, 10)}`;
  const [done] = await q<{ id: number }>("SELECT id FROM notices WHERE company_id = $1 AND kind = $2", [row.id, kind]);
  if (done || !billingJid(row.phone)) return;
  await sendBilling(row, days, ends, senderCompany, publicUrl, kind, `Cobrança pelo WhatsApp (${dayLabel(days)})`);
};

const DUE_SQL = `SELECT c.id, c.name, u.email, u.name AS owner, u.phone, coalesce(s.current_period_end, s.trial_ends_at) AS ends_at,
            s.cycle, s.status AS sub_status, p.pay_links, p.monthly_cents,
            CASE s.cycle WHEN 'yearly' THEN p.yearly_cents WHEN 'quarterly' THEN p.quarterly_cents WHEN 'semiannual' THEN p.semiannual_cents ELSE p.monthly_cents END AS price_cents
     FROM subscriptions s
     JOIN companies c ON c.id = s.company_id
     LEFT JOIN plans p ON p.id = s.plan_id
     JOIN LATERAL (SELECT name, email, phone FROM users WHERE company_id = c.id AND role = 'owner' ORDER BY id LIMIT 1) u ON true
     WHERE NOT c.courtesy AND coalesce(s.current_period_end, s.trial_ends_at) IS NOT NULL`;

/** Botão "Cobrar" do admin: manda agora, a qualquer hora, com o texto certo para quanto falta (ou "venceu"). */
export const sendBillingNow = async (companyId: number): Promise<{ ok: boolean; error?: string }> => {
  const platform = await loadPlatform();
  const senderCompany = Number(platform.billing_company_id) || 1;
  if (!companyId || companyId === senderCompany) return { ok: false, error: "Escolha a empresa de um cliente." };
  const [row] = await q<DueRow>(`${DUE_SQL} AND c.id = $1`, [companyId]);
  if (!row) return { ok: false, error: "Empresa sem assinatura para cobrar (ou é cortesia)." };
  const ends = new Date(row.ends_at);
  const days = Math.max(0, Math.ceil((ends.getTime() - Date.now()) / 86400000));
  return sendBilling(row, days, ends, senderCompany, platform.public_url || "", `wa_manual:${Date.now()}`, "Cobrança pelo WhatsApp (manual)");
};

export const remindDue = async () => {
  const platform = await loadPlatform();
  const wanted = new Set(String(platform.warn_days || "7,3,1").split(",").map((item) => Number(item.trim())).filter((item) => Number.isFinite(item)));
  wanted.add(0);
  // Quem cancelou não recebe lembrete nem cobrança: o plano só vale até o fim do período.
  const rows = await q<DueRow>(`${DUE_SQL} AND c.status = 'active' AND s.status IN ('trialing', 'active') AND s.canceled_at IS NULL`);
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

/**
 * Aviso depois do vencimento: o robô já parou (runDeals não publica com o período vencido), e sem este aviso
 * o cliente só descobria olhando o grupo. Um aviso por vencimento, nos primeiros 30 dias.
 */
export const remindLapsed = async () => {
  const rows = await q<{ id: number; name: string; status: string; ends_at: string }>(
    `SELECT c.id, c.name, s.status, coalesce(s.current_period_end, s.trial_ends_at) AS ends_at
     FROM subscriptions s
     JOIN companies c ON c.id = s.company_id
     WHERE c.status = 'active' AND NOT c.courtesy AND s.canceled_at IS NULL
       AND (
         (s.status = 'active' AND s.current_period_end IS NOT NULL AND s.current_period_end < now())
         OR (s.status IN ('trialing', 'past_due') AND s.current_period_end IS NULL AND s.trial_ends_at IS NOT NULL AND s.trial_ends_at < now())
       )
       AND coalesce(s.current_period_end, s.trial_ends_at) > now() - interval '30 days'`
  );
  for (const row of rows) {
    const ends = new Date(row.ends_at);
    const trial = row.status !== "active";
    const title = trial ? "O teste grátis acabou e o robô está pausado" : "A assinatura venceu e o robô está pausado";
    const body = trial
      ? `O teste grátis de ${row.name} acabou em ${brDate(ends)} e o robô parou de publicar. Escolha um plano em Minha assinatura para ele voltar.`
      : `A assinatura de ${row.name} venceu em ${brDate(ends)} e o robô parou de publicar. Pague em Minha assinatura para ele voltar.`;
    await notifyOwner(row.id, `lapsed:${ends.toISOString().slice(0, 10)}`, title, body);
  }
};
