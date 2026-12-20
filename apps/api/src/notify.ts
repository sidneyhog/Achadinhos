import { audit, one, q } from "./db";
import { sendMail, smtpReady } from "./mail";

/** Avisos de cobrança que deixam de valer quando a empresa paga, renova ou cancela. */
export const BILLING_NOTICE_KINDS_SQL = "(kind LIKE 'due_%' OR kind LIKE 'lapsed:%')";

/** Fecha os avisos de cobrança abertos da empresa (pagou, renovou ou cancelou). */
export const closeBillingNotices = (companyId: number) =>
  q(`UPDATE notices SET read_at = now() WHERE company_id = $1 AND ${BILLING_NOTICE_KINDS_SQL} AND read_at IS NULL`, [companyId]);

/**
 * Grava o aviso no painel da empresa e, com SMTP configurado, manda o mesmo texto por e-mail ao dono.
 * O mesmo `kind` para a mesma empresa não repete. Devolve true quando o aviso é novo.
 */
export const notifyOwner = async (companyId: number, kind: string, title: string, body: string) => {
  const inserted = await q<{ id: number }>(
    `INSERT INTO notices (company_id, kind, title, body, channel, status)
     VALUES ($1,$2,$3,$4,'panel','open')
     ON CONFLICT (company_id, kind) DO NOTHING
     RETURNING id`,
    [companyId, kind, title, body]
  );
  if (!inserted.length) return false;
  const noticeId = inserted[0].id;
  await audit(companyId, null, "remind", title);
  const owner = await one<{ name: string; email: string }>(
    "SELECT name, email FROM users WHERE company_id = $1 AND role = 'owner' ORDER BY id LIMIT 1",
    [companyId]
  );
  const mailOn = await smtpReady();
  if (!mailOn || !owner?.email) {
    await q("UPDATE notices SET detail = $2 WHERE id = $1", [noticeId, mailOn ? "sem e-mail do dono" : "SMTP não configurado; aviso só no painel"]);
    return true;
  }
  try {
    await sendMail({ to: owner.email, subject: title, text: `Olá, ${owner.name}.\n\n${body}\n` });
    await q("UPDATE notices SET channel = 'email', status = 'sent', detail = $2 WHERE id = $1", [noticeId, owner.email]);
  } catch (err) {
    await q("UPDATE notices SET status = 'failed', detail = $2 WHERE id = $1", [noticeId, String((err as Error).message || err).slice(0, 180)]);
  }
  return true;
};
