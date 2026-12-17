import crypto from "node:crypto";
import axios from "axios";
import { one, q } from "../db";
import { withLock } from "../locks";
import { getRedis } from "../redis";
import { decrypt, encrypt } from "../secrets";

/**
 * Conta do Mercado Livre conectada à plataforma (OAuth "authorization_code").
 *
 * Em 16/12/2026 o ML passou a recusar o token só do app (client_credentials) para preço de produto:
 * /products/{id}/items dá 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES e a ficha vem sem buy_box_winner.
 * Com o token de um usuário (a conta do dono da plataforma, conectada uma vez no super admin) a leitura volta.
 *
 * É UMA conta para a plataforma inteira: o acervo de ofertas é o mesmo para todas as empresas e só a tag de
 * afiliado muda por empresa. Então o número de chamadas ao ML não cresce com o número de clientes.
 *
 * Segurança: o refresh token fica cifrado no banco (platform_settings.ml_user_refresh_enc); o access token fica
 * cifrado no Redis até vencer. O ML troca o refresh token a cada renovação (uso único), por isso a renovação roda
 * sob lock e grava o novo antes de liberar. Nada disso sai em log ou resposta.
 */

const API = "https://api.mercadolibre.com";
const AUTH = "https://auth.mercadolivre.com.br/authorization";
const ACCESS_KEY = "achadinhos:ml:user_access";
const STATE_PREFIX = "achadinhos:ml:oauth_state:";
const TIMEOUT_MS = 15000;

const clientId = () => String(process.env.ML_CLIENT_ID || "").trim();
const clientSecret = () => String(process.env.ML_CLIENT_SECRET || "").trim();

/** Endereço de volta do login. Precisa estar cadastrado igual no app do ML (Redirect URI). */
export const mlRedirectUri = (publicUrl: string) => `${publicUrl.replace(/\/+$/, "")}/api/ml/callback`;

type MlUserRow = { ml_user_refresh_enc: string; ml_user_id: string; ml_user_nick: string; ml_user_connected_at: string | null; ml_user_error: string };

export const mlUserStatus = async () => {
  const row = await one<MlUserRow>(
    "SELECT ml_user_refresh_enc, ml_user_id, ml_user_nick, ml_user_connected_at, ml_user_error FROM platform_settings WHERE id = 1"
  );
  return {
    connected: Boolean(row?.ml_user_refresh_enc),
    userId: row?.ml_user_id || "",
    nickname: row?.ml_user_nick || "",
    connectedAt: row?.ml_user_connected_at || null,
    error: row?.ml_user_error || ""
  };
};

/** Par PKCE (S256). O app do ML está com "PKCE necessário" ligado: sem code_challenge o login é recusado. Exportada para teste. */
export const pkcePair = () => {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

/** O state guarda quem começou o login e o verifier do PKCE. Aceita o formato antigo (só o id). Exportada para teste. */
export const parseState = (raw: string): { ownerId: number; verifier: string } => {
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === "object") return { ownerId: Number(data.owner) || 0, verifier: String(data.verifier || "") };
  } catch {
    // formato antigo
  }
  return { ownerId: Number(raw) || 0, verifier: "" };
};

/** Começa o login: guarda state e verifier por 10 min (contra CSRF) e devolve o endereço de autorização do ML. */
export const mlAuthorizeUrl = async (publicUrl: string, adminId: number): Promise<string> => {
  const redis = getRedis();
  if (!redis) throw new Error("Redis indisponível: o login com o Mercado Livre precisa dele para validar o retorno.");
  if (!clientId() || !clientSecret()) throw new Error("ML_CLIENT_ID e ML_CLIENT_SECRET não estão na stack.");
  const state = crypto.randomBytes(24).toString("hex");
  const { verifier, challenge } = pkcePair();
  await redis.set(`${STATE_PREFIX}${state}`, JSON.stringify({ owner: adminId, verifier }), "EX", 600);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId(),
    redirect_uri: mlRedirectUri(publicUrl),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });
  return `${AUTH}?${params.toString()}`;
};

const saveTokens = async (data: { access_token?: string; refresh_token?: string; expires_in?: number }) => {
  if (!data.access_token || !data.refresh_token) throw new Error("o Mercado Livre não devolveu o token da conta");
  await q("UPDATE platform_settings SET ml_user_refresh_enc = $1, ml_user_error = '' WHERE id = 1", [encrypt(data.refresh_token)]);
  const seconds = Math.max(300, Number(data.expires_in) || 21600);
  await getRedis()?.set(ACCESS_KEY, encrypt(data.access_token), "EX", seconds - 300);
  return data.access_token;
};

/** Volta do login: confere o state, troca o code pelo token e grava a conta. */
export const mlFinishLogin = async (publicUrl: string, code: string, state: string) => {
  const redis = getRedis();
  if (!redis || !/^[a-f0-9]{48}$/.test(state)) throw new Error("Retorno do login inválido. Comece de novo pelo super admin.");
  const saved = await redis.get(`${STATE_PREFIX}${state}`);
  if (!saved) throw new Error("O login expirou ou já foi usado. Comece de novo pelo super admin.");
  await redis.del(`${STATE_PREFIX}${state}`);
  const { ownerId, verifier } = parseState(saved);
  const body = new URLSearchParams({ grant_type: "authorization_code", client_id: clientId(), client_secret: clientSecret(), code, redirect_uri: mlRedirectUri(publicUrl) });
  if (verifier) body.set("code_verifier", verifier);
  const { data } = await axios.post(
    `${API}/oauth/token`,
    body.toString(),
    { headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, timeout: TIMEOUT_MS }
  );
  const access = await saveTokens(data);
  let nickname = "";
  try {
    const me = await axios.get(`${API}/users/me`, { headers: { Authorization: `Bearer ${access}` }, timeout: TIMEOUT_MS });
    nickname = String(me.data?.nickname || "");
  } catch {
    nickname = "";
  }
  await q("UPDATE platform_settings SET ml_user_id = $1, ml_user_nick = $2, ml_user_connected_at = now() WHERE id = 1", [String(data.user_id || ""), nickname]);
  return { nickname, ownerId };
};

export const mlDisconnect = async () => {
  await q("UPDATE platform_settings SET ml_user_refresh_enc = '', ml_user_id = '', ml_user_nick = '', ml_user_connected_at = NULL, ml_user_error = '' WHERE id = 1");
  await getRedis()?.del(ACCESS_KEY);
};

const cachedAccess = async () => {
  const packed = await getRedis()?.get(ACCESS_KEY);
  return packed ? decrypt(packed) : "";
};

/**
 * Token da conta conectada, ou "" se não houver conta (aí o chamador usa o token do app).
 * Renova sob lock: o refresh token é de uso único, e duas renovações ao mesmo tempo (API e worker) derrubariam a conta.
 */
export const mlUserToken = async (): Promise<string> => {
  const cached = await cachedAccess();
  if (cached) return cached;
  const row = await one<{ ml_user_refresh_enc: string }>("SELECT ml_user_refresh_enc FROM platform_settings WHERE id = 1");
  if (!row?.ml_user_refresh_enc) return "";
  const renewed = await withLock("ml-user-refresh", 60, async () => {
    const again = await cachedAccess();
    if (again) return again;
    const fresh = await one<{ ml_user_refresh_enc: string }>("SELECT ml_user_refresh_enc FROM platform_settings WHERE id = 1");
    const refresh = decrypt(fresh?.ml_user_refresh_enc || "");
    if (!refresh) return "";
    try {
      const { data } = await axios.post(
        `${API}/oauth/token`,
        new URLSearchParams({ grant_type: "refresh_token", client_id: clientId(), client_secret: clientSecret(), refresh_token: refresh }).toString(),
        { headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, timeout: TIMEOUT_MS }
      );
      return await saveTokens(data);
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      // 400/401 na renovação: a autorização foi revogada no ML. Desconecta e avisa no super admin (sem token em log).
      if (status === 400 || status === 401) {
        await q("UPDATE platform_settings SET ml_user_refresh_enc = '', ml_user_error = $1 WHERE id = 1", [
          "O Mercado Livre revogou a autorização. Conecte a conta de novo no super admin → Integrações."
        ]);
      }
      throw Object.assign(err as Error, { tokenFailed: true });
    }
  });
  if (renewed !== undefined) return renewed;
  // Outro processo está renovando: espera o token novo aparecer no Redis.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const token = await cachedAccess();
    if (token) return token;
  }
  return "";
};

/** Access token salvo deu 401: apaga do Redis para a próxima chamada renovar. */
export const mlForgetAccess = async () => {
  await getRedis()?.del(ACCESS_KEY);
};
