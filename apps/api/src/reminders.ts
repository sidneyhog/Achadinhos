import { q } from "./db";
import { notifyOwner } from "./notify";
import { loadPlatform } from "./platform";

const dayLabel = (days: number) => days <= 0 ? "hoje" : days === 1 ? "amanhã" : `em ${days} dias`;
const brDate = (date: Date) => date.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });

/** Aviso antes do vencimento (dias de Configurações, mais o próprio dia), do teste e da mensalidade. */
export const remindDue = async () => {
  const platform = await loadPlatform();
  const wanted = new Set(String(platform.warn_days || "7,3,1").split(",").map((item) => Number(item.trim())).filter((item) => Number.isFinite(item)));
  wanted.add(0);
  const rows = await q<{ id: number; name: string; ends_at: string }>(
    `SELECT c.id, c.name, coalesce(s.current_period_end, s.trial_ends_at) AS ends_at
     FROM subscriptions s
     JOIN companies c ON c.id = s.company_id
     WHERE c.status = 'active' AND NOT c.courtesy AND s.status IN ('trialing', 'active') AND s.canceled_at IS NULL
       AND coalesce(s.current_period_end, s.trial_ends_at) IS NOT NULL`
  );
  for (const row of rows) {
    const ends = new Date(row.ends_at);
    const days = Math.ceil((ends.getTime() - Date.now()) / 86400000);
    if (!wanted.has(days) || days < 0) continue;
    const title = days <= 0 ? "A assinatura vence hoje" : `A assinatura vence ${dayLabel(days)}`;
    const body = `${row.name} vence em ${brDate(ends)}. Entre no painel para renovar.`;
    await notifyOwner(row.id, `due_${days}:${ends.toISOString().slice(0, 10)}`, title, body);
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
