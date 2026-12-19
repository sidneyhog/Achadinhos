import { useEffect, useState } from "react";
import { api } from "./api";

type Status = { keySet: boolean; sandbox: boolean; active: boolean; webhookUrl: string; webhookToken: string };
type Props = {
  run: (title: string, text: string, job: () => Promise<unknown>) => Promise<boolean>;
  tell: (title: string, text: string, tone?: "ok" | "bad") => void;
};

/**
 * Integrações → Asaas: chave da API (cifrada no servidor), ambiente, cobrança ativa e o webhook que confirma o
 * pagamento sozinho. Com o Asaas ativo, os links manuais (Nubank) deixam de aparecer para o cliente.
 */
export function AdminAsaas({ run, tell }: Props) {
  const [status, setStatus] = useState<Status | null>(null);
  const [key, setKey] = useState("");
  const [sandbox, setSandbox] = useState(false);
  const [active, setActive] = useState(false);
  const [showToken, setShowToken] = useState(false);

  const load = async () => {
    const next = await api<Status>("/api/admin/asaas");
    setStatus(next);
    setSandbox(next.sandbox);
    setActive(next.active);
  };
  useEffect(() => { load().catch(() => setStatus(null)); }, []);

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      tell("Copiado", `${what} copiado.`);
    } catch {
      tell("Copie à mão", "Selecione o texto e copie.", "bad");
    }
  };

  const on = Boolean(status?.active);
  return (
    <section className="sx-efi">
      <article className="sx-card sx-efi__status">
        <span className={`sx-badge ${on ? "is-ok" : "is-off"}`}>{on ? "Cobrando pelo Asaas" : status?.keySet ? "Chave salva, desligado" : "Não configurado"}</span>
        <strong>Asaas (Pix, cartão e boleto)</strong>
        <p className="sx-note">O cliente paga em "Minha assinatura" com Pix na tela ou cartão/boleto na página do Asaas. O Asaas avisa o sistema e o plano é liberado sozinho.</p>
        <div className="sx-meta">
          <div><span>Chave</span><b>{status?.keySet ? "gravada" : "vazia"}</b></div>
          <div><span>Ambiente</span><b>{status?.sandbox ? "Teste (sandbox)" : "Produção"}</b></div>
        </div>
        {status?.keySet && status.webhookUrl ? (
          <div className="sx-note">
            <p><b>Webhook (configure uma vez no Asaas → Integrações → Webhooks):</b></p>
            <p>URL: <code style={{ wordBreak: "break-all" }}>{status.webhookUrl}</code> <button type="button" className="sx-btn" onClick={() => copy(status.webhookUrl, "URL")}>Copiar</button></p>
            <p>Token de autenticação: <code style={{ wordBreak: "break-all" }}>{showToken ? status.webhookToken : "••••••••••••"}</code>{" "}
              <button type="button" className="sx-btn" onClick={() => setShowToken(!showToken)}>{showToken ? "Esconder" : "Mostrar"}</button>{" "}
              <button type="button" className="sx-btn" onClick={() => copy(status.webhookToken, "Token")}>Copiar</button>
            </p>
            <p>Eventos: marque os de <b>Cobranças</b> (pelo menos "Cobrança confirmada" e "Cobrança recebida"). Fila: sincronizada.</p>
          </div>
        ) : null}
      </article>
      <article className="sx-card">
        <form className="sx-form" onSubmit={async (event) => {
          event.preventDefault();
          const ok = await run("Salvo", active ? "O Asaas é a cobrança ativa." : "Asaas gravado (desligado).", () => api("/api/admin/asaas", { method: "PUT", body: JSON.stringify({ key, sandbox, active }) }));
          if (ok) {
            setKey("");
            await load().catch(() => undefined);
          }
        }}>
          <label className="is-wide">Chave da API do Asaas<input type="password" value={key} placeholder={status?.keySet ? "em branco mantém a atual" : "cole a chave ($aact_...)"} onChange={(event) => setKey(event.target.value)} autoComplete="new-password" /></label>
          <label>Ambiente<select value={sandbox ? "sandbox" : "production"} onChange={(event) => setSandbox(event.target.value === "sandbox")}><option value="production">Produção (dinheiro de verdade)</option><option value="sandbox">Teste (sandbox)</option></select></label>
          <label>Cobrança ativa<select value={active ? "yes" : "no"} onChange={(event) => setActive(event.target.value === "yes")}><option value="yes">Sim, cobrar pelo Asaas</option><option value="no">Não</option></select></label>
          <p className="sx-note is-wide">A chave de teste (sandbox) e a de produção são diferentes: use a do mesmo ambiente escolhido. A chave fica cifrada no servidor e não aparece de novo.</p>
          <div className="sx-actions">
            <button className="sx-btn is-solid" type="submit">Salvar</button>
            <button type="button" className="sx-btn" onClick={async () => {
              try {
                await api("/api/admin/asaas/test", { method: "POST" });
                tell("Asaas", "A chave foi aceita.");
              } catch (err) {
                tell("Asaas", err instanceof Error ? err.message : "A conexão falhou", "bad");
              }
            }}>Testar conexão</button>
          </div>
        </form>
      </article>
    </section>
  );
}
