import crypto from "node:crypto";
import axios from "axios";
import { one, q } from "./db";
import { decrypt, encrypt } from "./secrets";

/**
 * Asaas (API v3): cobrança da assinatura com Pix, cartão ou boleto (billingType UNDEFINED: o cliente escolhe).
 *
 * - A chave da API fica cifrada em platform_settings.asaas_key_enc (cole no super admin → Integrações; nunca no chat).
 * - O aviso de pagamento (webhook) chega com o cabeçalho asaas-access-token, comparado com o token gerado aqui
 *   (asaas_webhook_token_enc). Sem token configurado o webhook é recusado (fail-closed).
 * - O corpo do aviso nunca libera nada sozinho: a cobrança é consultada no Asaas com a chave antes de liberar.
 */

export const asaasBase = (sandbox: boolean) =>
  process.env.ASAAS_API_URL || (sandbox ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3");

type AsaasRow = { asaas_key_enc: string; asaas_sandbox: boolean; asaas_webhook_token_enc: string; payment_provider: string; public_url: string };

export const loadAsaas = async () => {
  const row = await one<AsaasRow>(
    "SELECT asaas_key_enc, asaas_sandbox, asaas_webhook_token_enc, payment_provider, public_url FROM platform_settings WHERE id = 1"
  );
  const key = decrypt(row?.asaas_key_enc || "");
  return {
    key,
    sandbox: row?.asaas_sandbox === true,
    webhookToken: decrypt(row?.asaas_webhook_token_enc || ""),
    publicUrl: String(row?.public_url || "").replace(/\/+$/, ""),
    active: row?.payment_provider === "asaas" && Boolean(key)
  };
};

/** Token do webhook: gerado uma vez (aleatório, 48 hex) e guardado cifrado. Devolve o atual. */
export const ensureAsaasWebhookToken = async (): Promise<string> => {
  const cfg = await loadAsaas();
  if (cfg.webhookToken) return cfg.webhookToken;
  const token = crypto.randomBytes(24).toString("hex");
  await q("UPDATE platform_settings SET asaas_webhook_token_enc = $1 WHERE id = 1", [encrypt(token)]);
  return token;
};

/** Compara o cabeçalho do aviso com o token salvo, em tempo constante. */
export const asaasWebhookAllowed = (received: unknown, expected: string) => {
  const got = Buffer.from(String(received || ""));
  const want = Buffer.from(expected);
  return Boolean(expected) && got.length === want.length && crypto.timingSafeEqual(got, want);
};

const client = async () => {
  const cfg = await loadAsaas();
  if (!cfg.key) throw new Error("Asaas sem chave da API. Cole a chave em super admin → Integrações.");
  return {
    cfg,
    http: axios.create({
      baseURL: asaasBase(cfg.sandbox),
      timeout: 20000,
      headers: { access_token: cfg.key, "Content-Type": "application/json", accept: "application/json", "User-Agent": "Achadinhos/1.0" }
    })
  };
};

/** Mensagem legível a partir do erro do Asaas ({"errors":[{"code","description"}]}). Nunca inclui a chave. */
export const asaasError = (err: unknown) => {
  const response = (err as { response?: { status?: number; data?: { errors?: Array<{ code?: string; description?: string }> } } })?.response;
  const first = response?.data?.errors?.[0];
  if (response?.status === 401 || first?.code === "invalid_access_token") return "O Asaas recusou a chave da API. Confira a chave e o ambiente (sandbox ou produção).";
  if (first?.description) return `Asaas: ${first.description}`;
  if (response?.status && response.status >= 500) return "O Asaas não respondeu agora. Tente de novo em instantes.";
  return (err as Error)?.message || "Falha ao falar com o Asaas";
};

/** Cliente do Asaas da empresa: reaproveita o salvo (companies.asaas_customer_id) ou procura/cria pelo CPF/CNPJ. */
export const asaasCustomer = async (input: { companyId: number; name: string; email: string; taxId: string }) => {
  const { http } = await client();
  const saved = await one<{ asaas_customer_id: string; tax_id: string }>("SELECT asaas_customer_id, tax_id FROM companies WHERE id = $1", [input.companyId]);
  if (saved?.asaas_customer_id && String(saved.tax_id || "") === input.taxId) return saved.asaas_customer_id;
  const reference = `achadinhos-empresa-${input.companyId}`;
  const found = await http.get("/customers", { params: { cpfCnpj: input.taxId, externalReference: reference, limit: 1 } });
  let id = String(found.data?.data?.[0]?.id || "");
  if (!id) {
    const created = await http.post("/customers", {
      name: input.name.slice(0, 100) || "Cliente Achadinhos",
      cpfCnpj: input.taxId,
      ...(input.email ? { email: input.email } : {}),
      externalReference: reference,
      notificationDisabled: true
    });
    id = String(created.data?.id || "");
  }
  if (!id) throw new Error("O Asaas não devolveu o cliente");
  await q("UPDATE companies SET asaas_customer_id = $2 WHERE id = $1", [input.companyId, id]);
  return id;
};

/** Cria a cobrança (o cliente escolhe Pix, cartão ou boleto) e tenta trazer o QR do Pix para mostrar na tela. */
export const createAsaasPayment = async (input: { customerId: string; amountCents: number; description: string; reference: string; dueDate: string }) => {
  const { http } = await client();
  const { data } = await http.post("/payments", {
    customer: input.customerId,
    billingType: "UNDEFINED",
    value: Number((input.amountCents / 100).toFixed(2)),
    dueDate: input.dueDate,
    description: input.description.slice(0, 500),
    externalReference: input.reference
  });
  const id = String(data?.id || "");
  if (!id) throw new Error("O Asaas não devolveu a cobrança");
  let qrText = "";
  let qrImage = "";
  try {
    const pix = await http.get(`/payments/${encodeURIComponent(id)}/pixQrCode`);
    qrText = String(pix.data?.payload || "");
    qrImage = pix.data?.encodedImage ? `data:image/png;base64,${pix.data.encodedImage}` : "";
  } catch {
    // Conta sem chave Pix ou Pix indisponível agora: o cliente paga pela página do Asaas (invoiceUrl).
  }
  return { id, invoiceUrl: String(data?.invoiceUrl || ""), qrText, qrImage };
};

const PAID = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

/** Situação da cobrança no Asaas: paga (e quanto) ou não. */
export const getAsaasPayment = async (id: string) => {
  const { http } = await client();
  const { data } = await http.get(`/payments/${encodeURIComponent(id)}`);
  const status = String(data?.status || "");
  return { paid: PAID.has(status), status, paidCents: Math.round(Number(data?.value || 0) * 100), reference: String(data?.externalReference || "") };
};

/** Testa a chave: listar clientes responde 200 com chave boa e 401 com chave ruim. */
export const testAsaas = async () => {
  const { http, cfg } = await client();
  try {
    await http.get("/customers", { params: { limit: 1 } });
  } catch (err) {
    throw new Error(asaasError(err));
  }
  return { ok: true, sandbox: cfg.sandbox };
};
