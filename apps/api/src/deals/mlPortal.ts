import axios from "axios";
import { createHash } from "node:crypto";
import { DealOffer } from "./types";

/**
 * Ofertas do Mercado Livre pela vitrine do portal de afiliados (/afiliados/hub), com o cookie da própria empresa.
 *
 * Desde 16/12/2026 a API oficial não devolve preço para o app (403 de política, ficha sem buy_box_winner), nem com
 * a conta conectada. A vitrine do portal traz título, preço, preço antigo, desconto e foto (polycards), e responde
 * para a VPS (testado em 17/12/2026).
 *
 * A referência de afiliado NÃO sai daqui: a URL é limpa (sem matt_*, ref, extra_comm). O link de cada empresa é
 * montado depois com a etiqueta dela (applyMlTracking e o gerador oficial com o cookie dela).
 */

const HUB = "https://www.mercadolivre.com.br/afiliados/hub";
const SEARCH = "https://www.mercadolivre.com.br/affiliate-program/api/hub/search?is_affiliate=true&device=desktop";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const TIMEOUT_MS = 20000;
const PAGE_SIZE = 18;
/** Páginas lidas por rodada: 3 × 18 = 54 produtos. */
export const PORTAL_PAGES = 3;
/** A vitrine vai bem além disso; o rodízio volta ao começo aqui para não ficar só no fundo da lista. */
export const PORTAL_MAX_OFFSET = 900;
/** Nova leitura da vitrine a cada 10 min; o acervo guarda as rodadas por até 3 h (preço de vitrine muda rápido). */
const CACHE_MS = 10 * 60 * 1000;
export const PORTAL_POOL_MS = 3 * 3600 * 1000;
const CSRF_MS = 20 * 60 * 1000;

const keyOf = (cookie: string) => createHash("sha256").update(cookie).digest("hex").slice(0, 32);

/** Parâmetros que carregam afiliado ou comissão: saem da URL para o link levar só a etiqueta de quem publica. */
const DROP_PARAM = /^(matt_|ref$|forceInApp$|extra_comm$|brand_comm$|tracking_id$|reco_|c_id$|c_uid$)/i;

/** URL do produto sem afiliado, presa ao anúncio da oferta. Exportada para teste. */
export const portalProductUrl = (metadata: any): string => {
  const raw = String(metadata?.url || "").trim();
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return "";
  }
  if (!/(^|\.)mercadolivre\.com\.br$/i.test(url.hostname)) return "";
  url.hash = "";
  [...url.searchParams.keys()].forEach(key => url.searchParams.delete(key));
  const params = new URLSearchParams(String(metadata?.url_params || "").replace(/^\?/, ""));
  params.forEach((value, key) => {
    if (!DROP_PARAM.test(key) && key === "pdp_filters") url.searchParams.set(key, value);
  });
  const itemId = String(metadata?.id || "");
  if (/\/p\/MLB\d+/.test(url.pathname) && /^MLB\d+$/.test(itemId) && !url.searchParams.has("pdp_filters")) {
    url.searchParams.set("pdp_filters", `item_id:${itemId}`);
  }
  return url.toString();
};

const component = (card: any, type: string) => (Array.isArray(card?.components) ? card.components.find((c: any) => c?.type === type) : undefined);

/** Um cartão da vitrine vira oferta. Sem preço antigo maior que o atual não há desconto, e fica de fora. Exportada para teste. */
export const portalCardOffer = (card: any, category = ""): DealOffer | null => {
  const metadata = card?.metadata || {};
  const externalId = String(metadata.id || "");
  if (!/^MLB\d+$/.test(externalId)) return null;
  const title = String(component(card, "title")?.title?.text || "").replace(/\s+/g, " ").trim();
  const price = component(card, "price")?.price || {};
  const current = Number(price?.current_price?.value);
  const previous = Number(price?.previous_price?.value);
  if (!title || !Number.isFinite(current) || current <= 0 || !Number.isFinite(previous) || previous <= current) return null;
  if (String(price?.current_price?.currency || "BRL") !== "BRL") return null;
  const url = portalProductUrl(metadata);
  if (!url) return null;
  const priceCents = Math.round(current * 100);
  const originalPriceCents = Math.round(previous * 100);
  const pictureId = String(card?.pictures?.pictures?.[0]?.id || "");
  const label = String(price?.discount_label?.text || "");
  const texts = JSON.stringify(card?.components || []);
  return {
    externalId,
    title,
    priceCents,
    originalPriceCents,
    discountPercent: Math.round(((originalPriceCents - priceCents) / originalPriceCents) * 100),
    pix: /pix/i.test(label) || undefined,
    freeShipping: /frete gr[aá]tis|chega gr[aá]tis/i.test(texts) || undefined,
    category,
    url,
    imageUrl: /^\d+-[A-Z]{3}\d+_\d+$/.test(pictureId) ? `https://http2.mlstatic.com/D_NQ_NP_${pictureId}-O.webp` : undefined,
    marketplace: "ml"
  };
};

export type PortalPost = (body: Record<string, unknown>) => Promise<any>;

/** Próximos offsets do rodízio, sempre múltiplos de 18 e voltando a 0 depois de PORTAL_MAX_OFFSET. Exportada para teste. */
export const portalOffsets = (cursor: number, pages = PORTAL_PAGES): number[] =>
  Array.from({ length: pages }, (_, index) => ((cursor + index) * PAGE_SIZE) % (PORTAL_MAX_OFFSET + PAGE_SIZE));

/** Lê algumas páginas da vitrine (ou da busca) e junta as ofertas sem repetir. Exportada para teste. */
export const readPortal = async (post: PortalPost, query: string, offsets: number[]): Promise<DealOffer[]> => {
  const seen = new Set<string>();
  const offers: DealOffer[] = [];
  for (const offset of offsets) {
    const data = await post({ search: query.trim(), sort: "relevance", filters: [], offset });
    const cards = data?.polycard_client_model?.polycards;
    if (!Array.isArray(cards) || !cards.length) break;
    for (const card of cards) {
      const offer = portalCardOffer(card);
      if (offer && !seen.has(offer.externalId)) {
        seen.add(offer.externalId);
        offers.push(offer);
      }
    }
  }
  return offers;
};

/** Junta a rodada nova ao acervo (a mais nova vence) e tira o que passou de PORTAL_POOL_MS. Exportada para teste. */
export const mergePortalPool = (pool: Map<string, { at: number; offer: DealOffer }>, fresh: DealOffer[], now: number): DealOffer[] => {
  for (const offer of fresh) pool.set(offer.externalId, { at: now, offer });
  for (const [id, entry] of pool) {
    if (now - entry.at > PORTAL_POOL_MS) pool.delete(id);
  }
  return [...pool.values()].map(entry => entry.offer);
};

const pools = new Map<string, Map<string, { at: number; offer: DealOffer }>>();
const csrfCache = new Map<string, { at: number; token: string }>();
const offerCache = new Map<string, { at: number; offers: DealOffer[] }>();
const cursors = new Map<string, number>();
export const portalStatus = { last: "" };

const csrfFor = async (cookie: string): Promise<string> => {
  const key = keyOf(cookie);
  const cached = csrfCache.get(key);
  if (cached && Date.now() - cached.at < CSRF_MS) return cached.token;
  const page = await axios.get(HUB, {
    headers: { Cookie: cookie, "User-Agent": UA, Accept: "text/html" },
    maxRedirects: 0,
    timeout: TIMEOUT_MS,
    validateStatus: () => true
  });
  if (page.status >= 300 && page.status < 400) throw new Error("sessão do Mercado Livre expirada (o portal pediu login)");
  const html = typeof page.data === "string" ? page.data : "";
  const token = html.match(/name="csrf-token"\s+content="([^"]+)"/i)?.[1] || "";
  if (!token) throw new Error(`portal de afiliados sem token de sessão (HTTP ${page.status})`);
  csrfCache.set(key, { at: Date.now(), token });
  if (csrfCache.size > 200) csrfCache.delete(csrfCache.keys().next().value as string);
  return token;
};

const postFor = (cookie: string): PortalPost => async body => {
  const send = async () =>
    axios.post(SEARCH, body, {
      headers: {
        Cookie: cookie,
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "x-custom-origin": "https://www.mercadolivre.com.br",
        "x-csrf-token": await csrfFor(cookie),
        Origin: "https://www.mercadolivre.com.br",
        Referer: HUB
      },
      timeout: TIMEOUT_MS,
      validateStatus: () => true
    });
  let response = await send();
  if (response.status === 401 || response.status === 403) {
    // Token da sessão venceu: pega outro uma vez.
    csrfCache.delete(keyOf(cookie));
    response = await send();
  }
  if (response.status !== 200) throw new Error(`portal de afiliados respondeu HTTP ${response.status}`);
  return response.data;
};

/**
 * Ofertas da vitrine com o cookie da empresa. Sem palavra-chave, anda pela vitrine em rodízio (54 produtos por
 * rodada); com palavra-chave, usa a busca do portal. Sem cookie ou com erro, devolve [] e o chamador tenta outra fonte.
 */
export const portalMlOffers = async (cookie: string, query: string): Promise<DealOffer[]> => {
  const clean = String(cookie || "").trim();
  if (!clean.includes("=")) {
    portalStatus.last = "sem cookie do Mercado Livre";
    return [];
  }
  const key = `${keyOf(clean)}|${query.trim().toLowerCase()}`;
  const cached = offerCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.offers;
  const owner = keyOf(clean);
  const cursor = cursors.get(owner) || 0;
  const offsets = query.trim() ? portalOffsets(0) : portalOffsets(cursor);
  try {
    const fresh = await readPortal(postFor(clean), query, offsets);
    let offers = fresh;
    if (!query.trim()) {
      cursors.set(owner, (cursor + PORTAL_PAGES) % Math.ceil((PORTAL_MAX_OFFSET + PAGE_SIZE) / PAGE_SIZE));
      const pool = pools.get(owner) || new Map();
      pools.set(owner, pool);
      offers = mergePortalPool(pool, fresh, Date.now());
    }
    portalStatus.last = `${fresh.length} ofertas novas, acervo ${offers.length}`;
    if (offers.length) {
      offerCache.set(key, { at: Date.now(), offers });
      if (offerCache.size > 300) offerCache.delete(offerCache.keys().next().value as string);
    }
    return offers;
  } catch (err) {
    portalStatus.last = String((err as Error).message || err).slice(0, 100);
    return [];
  }
};
