import { useEffect, useState } from "react";
import { api } from "./api";

type Status = { connected: boolean; nickname: string; connectedAt: string | null; error: string; redirectUri: string };
type Props = { tell: (title: string, text: string, tone?: "ok" | "bad") => void };

/**
 * Conta do Mercado Livre da plataforma. Desde 16/12/2026 o ML só mostra preço de produto com token de usuário:
 * o dono conecta a conta uma vez e o robô lê o catálogo por ela para todas as empresas (cada uma segue com a sua tag).
 */
export function AdminMercadoLivre({ tell }: Props) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => api<Status>("/api/admin/ml").then(setStatus).catch(() => setStatus(null));
  useEffect(() => {
    void load();
    // Volta do login: o servidor manda ?ml=ok ou ?ml=erro&motivo=...
    const params = new URLSearchParams(window.location.search);
    const result = params.get("ml");
    if (result === "ok") tell("Mercado Livre conectado", "O robô passa a ler preços pela sua conta na próxima rodada.");
    if (result === "erro") tell("Não conectou", params.get("motivo") || "O Mercado Livre não autorizou.", "bad");
    if (result) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>("/api/admin/ml/connect", { method: "POST" });
      window.location.assign(url);
    } catch (err) {
      tell("Não conectou", err instanceof Error ? err.message : "Falha", "bad");
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm("Desconectar a conta do Mercado Livre? O robô deixa de conseguir preços do ML até conectar de novo.")) return;
    setBusy(true);
    try {
      await api("/api/admin/ml/disconnect", { method: "POST" });
      await load();
      tell("Desconectado", "A conta do Mercado Livre foi removida da plataforma.");
    } catch (err) {
      tell("Não desconectou", err instanceof Error ? err.message : "Falha", "bad");
    } finally {
      setBusy(false);
    }
  };

  const on = Boolean(status?.connected);
  return (
    <section className="sx-efi">
      <article className="sx-card sx-efi__status">
        <span className={`sx-badge ${on ? "is-ok" : "is-off"}`}>{on ? "Conectado" : "Não conectado"}</span>
        <strong>Mercado Livre (conta da plataforma)</strong>
        <p className="sx-note">
          O Mercado Livre só mostra preço de produto para uma conta conectada. Conecte a sua conta uma vez: o robô lê as ofertas
          por ela para todas as empresas, e cada empresa continua publicando com a própria tag de afiliado. A autorização é
          renovada sozinha.
        </p>
        {status?.error ? <p className="sx-note" style={{ color: "#b91c1c" }}>{status.error}</p> : null}
        <div className="sx-meta">
          <div><span>Conta</span><b>{on ? status?.nickname || "conectada" : "—"}</b></div>
          <div><span>Desde</span><b>{on && status?.connectedAt ? new Date(status.connectedAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—"}</b></div>
        </div>
        {status?.redirectUri ? (
          <p className="sx-note">
            No app do Mercado Livre (developers.mercadolivre.com.br → Suas aplicações → editar), o <b>URI de redirect</b> precisa ser
            exatamente: <code style={{ wordBreak: "break-all" }}>{status.redirectUri}</code>
          </p>
        ) : null}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="sx-btn is-solid" disabled={busy} onClick={connect}>{on ? "Conectar de novo" : "Conectar conta do Mercado Livre"}</button>
          {on ? <button type="button" className="sx-btn" disabled={busy} onClick={disconnect}>Desconectar</button> : null}
        </div>
      </article>
    </section>
  );
}
