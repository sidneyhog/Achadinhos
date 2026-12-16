import axios from "axios";
import { getRedis } from "../redis";
import { mlForgetAccess, mlUserToken } from "./mlUserAuth";
import { DealOffer } from "./types";

/**
 * Ofertas do Mercado Livre pela API oficial, com o token do próprio app (client_credentials).
 * Desde 21/10/2026 a página /ofertas responde com a tela "Segurança — Mercado Livre" para a VPS, e a busca
 * pública (/sites/MLB/search) dá 403 mesmo com token. Testado com o app em 21/10/2026, funcionam:
 * /highlights/MLB/category/{id} (20 mais vendidos), /products/{id}, /products/{id}/items e /products/search.
 * Produtos de vendedor (MLBU) e /items de terceiros dão 403/404 para o app, então ficam de fora.
 */

const API = "https://api.mercadolibre.com";
const CACHE_MS = 30 * 60 * 1000;
const PARALLEL = 4;
const TIMEOUT_MS = 15000;

/** Categorias de topo do MLB que têm "mais vendidos" (as outras quatro devolvem 404: carros, imóveis, ingressos, serviços). */
export const ML_HIGHLIGHT_CATEGORIES: Record<string, string> = {
  MLB5672: "Acessórios para Veículos",
  MLB271599: "Agro",
  MLB1403: "Alimentos e Bebidas",
  MLB1071: "Animais",
  MLB1367: "Antiguidades e Coleções",
  MLB1368: "Arte, Papelaria e Armarinho",
  MLB1384: "Bebês",
  MLB1246: "Beleza e Cuidado Pessoal",
  MLB1132: "Brinquedos e Hobbies",
  MLB1430: "Calçados, Roupas e Bolsas",
  MLB1039: "Câmeras e Acessórios",
  MLB1574: "Casa, Móveis e Decoração",
  MLB1051: "Celulares e Telefones",
  MLB1500: "Construção",
  MLB5726: "Eletrodomésticos",
  MLB1000: "Eletrônicos, Áudio e Vídeo",
  MLB1276: "Esportes e Fitness",
  MLB263532: "Ferramentas",
  MLB12404: "Festas e Lembrancinhas",
  MLB1144: "Games",
  MLB1499: "Indústria e Comércio",
  MLB1648: "Informática",
  MLB1182: "Instrumentos Musicais",
  MLB3937: "Joias e Relógios",
  MLB1196: "Livros, Revistas e Comics",
  MLB1168: "Música, Filmes e Seriados",
  MLB264586: "Saúde",
  MLB1953: "Mais Categorias"
};

export type MlGet = (path: string) => Promise<any>;

type ProductRef = { id: string; name?: string; pictures?: Array<{ id?: string; url?: string; secure_url?: string }>; category?: string };

/**
 * A API devolve a foto grande ("-F.jpg", ~160 KB) e o cartão de prévia do WhatsApp saiu sem imagem com ela.
 * A versão "-O" (~50 KB) é a mesma que a página /ofertas usava e que aparecia no cartão. Exportada para teste.
 */
export const mlPictureUrl = (picture: { id?: string; url?: string; secure_url?: string } | undefined): string | undefined => {
  const id = String(picture?.id || "");
  if (/^\d+-[A-Z]{3}\d+_\d+$/.test(id)) return `https://http2.mlstatic.com/D_NQ_NP_${id}-O.webp`;
  const url = String(picture?.secure_url || picture?.url || "");
  return /^https:\/\//.test(url) ? url : undefined;
};

type BestItem = { itemId: string; price: number; original: number; freeShipping: boolean };

/** Sem as duas variáveis da stack, a API oficial fica desligada (nada de chave padrão). */
export const mlOfficialConfigured = (): boolean =>
  Boolean(String(process.env.ML_CLIENT_ID || "").trim() && String(process.env.ML_CLIENT_SECRET || "").trim());

/**
 * O anúncio mais barato entre os que têm desconto de verdade. Preço e "antes" saem do mesmo anúncio: o mais
 * barato do produto às vezes não tem preço antigo, e juntar o preço de um com o "antes" de outro inventaria desconto.
 * Exportada para teste.
 */
export const bestDiscountedItem = (results: unknown): BestItem | null => {
  if (!Array.isArray(results)) return null;
  let best: BestItem | null = null;
  for (const row of results) {
    const price = Number(row?.price);
    const original = Number(row?.original_price);
    const itemId = String(row?.item_id || "");
    if (!itemId || !Number.isFinite(price) || price <= 0 || !Number.isFinite(original) || original <= price) continue;
    if (String(row?.currency_id || "BRL") !== "BRL") continue;
    if (!best || price < best.price) best = { itemId, price, original, freeShipping: Boolean(row?.shipping?.free_shipping) };
  }
  return best;
};

/** Monta a oferta com o anúncio escolhido. O link abre a página do produto já nesse anúncio. Exportada para teste. */
export const productOffer = (product: ProductRef, best: BestItem): DealOffer | null => {
  const title = String(product.name || "").trim();
  if (!title || !/^MLB\d+$/.test(product.id)) return null;
  const priceCents = Math.round(best.price * 100);
  const originalPriceCents = Math.round(best.original * 100);
  const picture = (product.pictures || []).map(mlPictureUrl).find(Boolean);
  return {
    externalId: best.itemId,
    title,
    priceCents,
    originalPriceCents,
    discountPercent: Math.round(((originalPriceCents - priceCents) / originalPriceCents) * 100),
    freeShipping: best.freeShipping,
    category: product.category || "",
    url: `https://www.mercadolivre.com.br/p/${product.id}?pdp_filters=item_id:${best.itemId}`,
    imageUrl: picture,
    marketplace: "ml"
  };
};

/**
 * Erros das consultas ao ML na última leitura, contados por tipo ("HTTP 403", "token do app: HTTP 401"…).
 * Antes eram engolidos e o painel só dizia "0 ofertas com desconto", sem o motivo.
 */
export const officialErrors = new Map<string, number>();
export const errorLabel = (err: unknown) => {
  const status = statusOf(err);
  const tokenFailed = Boolean((err as { tokenFailed?: boolean })?.tokenFailed);
  // O corpo do erro diz o motivo (ex.: "forbidden", "blocked_by: PolicyAgent", limite de uso). Sem ele, 403 era só "403".
  const body = (err as { response?: { data?: any } })?.response?.data;
  const reason = body && typeof body === "object"
    ? String(body.code || body.error || body.blocked_by || body.message || "").replace(/\s+/g, " ").slice(0, 60)
    : "";
  const base = status ? `HTTP ${status}${reason ? ` (${reason})` : ""}` : String((err as Error)?.message || err).slice(0, 60);
  return tokenFailed ? `token do app: ${base}` : base;
};
/** Primeiro corpo de erro da rodada, inteiro (sem cabeçalhos nem token), para o log do worker. */
export const errorSample = { text: "" };
const keepSample = (err: unknown) => {
  if (errorSample.text) return;
  const response = (err as { response?: { status?: number; data?: unknown; config?: { url?: string } } })?.response;
  if (!response) return;
  const path = String(response.config?.url || "").replace(/^https:\/\/api\.mercadolibre\.com/, "").split("?")[0];
  errorSample.text = `${response.status} ${path} ${JSON.stringify(response.data ?? "").slice(0, 300)}`;
};
/** Resumo curto dos erros para o painel, ex.: "HTTP 403 ×40". Exportada para teste. */
export const errorSummary = (errors: Map<string, number>) =>
  [...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, count]) => `${label} ×${count}`).join(", ");

/** Executa em lotes de `limit` ao mesmo tempo; para no primeiro 429 e devolve o que já tiver. */
const inBatches = async <T, R>(list: T[], limit: number, work: (item: T) => Promise<R | null>): Promise<R[]> => {
  const done: R[] = [];
  for (let index = 0; index < list.length; index += limit) {
    const settled = await Promise.allSettled(list.slice(index, index + limit).map(work));
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value) done.push(item.value);
      if (item.status === "rejected") {
        keepSample(item.reason);
        const label = errorLabel(item.reason);
        officialErrors.set(label, (officialErrors.get(label) || 0) + 1);
      }
    }
    if (settled.some(item => item.status === "rejected" && statusOf(item.reason) === 429)) break;
  }
  return done;
};

const statusOf = (err: unknown): number | undefined => (err as { response?: { status?: number } })?.response?.status;

/**
 * Em 16/12/2026 o ML passou a recusar /products/{id}/items para o token do app com
 * 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES (política, não limite: esperar não resolve). A ficha /products/{id} traz
 * o anúncio que ganha a venda (buy_box_winner) com preço e preço antigo. Quando a lista de anúncios é recusada, o
 * robô usa a ficha e deixa de pedir a lista por ITEMS_BLOCK_MS: uma chamada por produto em vez de duas.
 */
export const ITEMS_BLOCK_MS = 6 * 3600 * 1000;
export const itemsEndpoint = { blockedUntil: 0, viaProduct: 0, sample: "" };
const policyRefused = (err: unknown) =>
  statusOf(err) === 403 && /PA_UNAUTHORIZED|POLIC/i.test(JSON.stringify((err as { response?: { data?: unknown } })?.response?.data ?? ""));

/** Melhor anúncio com desconto e a ficha (quando lida), pela lista de anúncios ou, se recusada, pela ficha. Exportada para teste. */
export const priceOfProduct = async (get: MlGet, productId: string, now = Date.now()): Promise<{ best: BestItem | null; full: any }> => {
  if (now >= itemsEndpoint.blockedUntil) {
    try {
      const items = await get(`/products/${productId}/items?limit=20`);
      return { best: bestDiscountedItem(items?.results), full: null };
    } catch (err) {
      if (!policyRefused(err)) throw err;
      itemsEndpoint.blockedUntil = now + ITEMS_BLOCK_MS;
    }
  }
  const full = await get(`/products/${productId}`);
  itemsEndpoint.viaProduct += 1;
  const winner = full?.buy_box_winner;
  // Amostra (dados públicos do produto) para o log: mostra se a ficha traz preço e preço antigo.
  if (!itemsEndpoint.sample) {
    itemsEndpoint.sample = JSON.stringify({
      id: productId,
      keys: Object.keys(full || {}).slice(0, 40),
      winner: winner ? { price: winner.price, original_price: winner.original_price, currency_id: winner.currency_id, item_id: winner.item_id } : null
    }).slice(0, 700);
  }
  return { best: winner ? bestDiscountedItem([winner]) : null, full };
};

/** Preço de cada produto e, só para quem tem desconto, nome e fotos. Exportada para teste. */
export const offersForProducts = async (get: MlGet, products: ProductRef[], parallel = PARALLEL): Promise<DealOffer[]> =>
  inBatches(products, parallel, async product => {
    const { best, full: read } = await priceOfProduct(get, product.id);
    if (!best) return null;
    let details = product;
    if (!details.name || !details.pictures?.length) {
      const full = read || await get(`/products/${product.id}`);
      details = { ...product, name: full?.name, pictures: full?.pictures };
    }
    return productOffer(details, best);
  });

/** Mais vendidos de cada categoria (só produtos de catálogo). Exportada para teste. */
export const highlightProducts = async (get: MlGet, categories: Record<string, string>, parallel = PARALLEL): Promise<ProductRef[]> => {
  const lists = await inBatches(Object.entries(categories), parallel, async ([id, name]) => {
    const data = await get(`/highlights/MLB/category/${id}`);
    const content = Array.isArray(data?.content) ? data.content : [];
    return content
      .filter((entry: any) => entry?.type === "PRODUCT" && /^MLB\d+$/.test(String(entry?.id)))
      .map((entry: any): ProductRef => ({ id: String(entry.id), category: name }));
  });
  const seen = new Set<string>();
  return lists.flat().filter(item => !seen.has(item.id) && seen.add(item.id));
};

const token = { value: "", until: 0, loading: null as Promise<string> | null };

const appToken = async (): Promise<string> => {
  if (token.value && Date.now() < token.until) return token.value;
  if (token.loading) return token.loading;
  token.loading = (async () => {
    // Parâmetros no corpo do POST, como pede a página "Desenvolvimento seguro" do ML.
    const { data } = await axios.post<{ access_token?: string; expires_in?: number }>(
      `${API}/oauth/token`,
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: String(process.env.ML_CLIENT_ID || "").trim(),
        client_secret: String(process.env.ML_CLIENT_SECRET || "").trim()
      }).toString(),
      { headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, timeout: TIMEOUT_MS }
    ).catch(err => {
      // Chave do app recusada (app bloqueado, segredo trocado): marca para o painel dizer que o problema é o token.
      throw Object.assign(err, { tokenFailed: true });
    });
    if (!data?.access_token) throw new Error("o ML não devolveu token para o app");
    const seconds = Math.max(120, Number(data.expires_in) || 3600);
    token.value = String(data.access_token);
    token.until = Date.now() + (seconds - 60) * 1000;
    return token.value;
  })().finally(() => {
    token.loading = null;
  });
  return token.loading;
};

/**
 * Teto de chamadas ao ML por minuto para a PLATAFORMA inteira (API + worker, contado no Redis). Com 3 ou 1.000
 * empresas o acervo é o mesmo, então o teto não precisa crescer; ele só impede rajadas (ex.: acervo vazio depois
 * de um reinício) de estourarem o limite do ML. Acima do teto a chamada falha como 429 e a rodada para.
 */
export const ML_MAX_PER_MINUTE = Math.max(10, Number(process.env.ML_MAX_PER_MINUTE) || 300);
const localCount = { minute: 0, count: 0 };
const takeBudget = async () => {
  const minute = Math.floor(Date.now() / 60000);
  let used: number;
  const redis = getRedis();
  if (redis) {
    const key = `achadinhos:ml:rate:${minute}`;
    used = await redis.incr(key);
    if (used === 1) await redis.expire(key, 120);
  } else {
    if (localCount.minute !== minute) Object.assign(localCount, { minute, count: 0 });
    used = ++localCount.count;
  }
  if (used > ML_MAX_PER_MINUTE) {
    throw Object.assign(new Error(`teto de ${ML_MAX_PER_MINUTE} chamadas/min ao ML`), { response: { status: 429, data: { code: "LIMITE_LOCAL" } } });
  }
};

/** Token da conta conectada (super admin → Integrações); sem conta, o do app. */
const bearer = async () => (await mlUserToken().catch(() => "")) || (await appToken());

const apiGet: MlGet = async path => {
  const call = async () => {
    await takeBudget();
    return (await axios.get(`${API}${path}`, { headers: { Authorization: `Bearer ${await bearer()}`, Accept: "application/json" }, timeout: TIMEOUT_MS })).data;
  };
  try {
    return await call();
  } catch (err) {
    // 401: a chave do app venceu antes do prazo. Pede outra e tenta uma vez. 403 é recusa do ML (bloqueio, limite,
    // recurso fechado): repetir com token novo só dobrava as chamadas quando o ML já estava barrando (16/12/2026).
    const status = statusOf(err);
    if (status !== 401) throw err;
    token.value = "";
    token.until = 0;
    await mlForgetAccess().catch(() => undefined);
    return call();
  }
};

/**
 * Só as 28 categorias de topo davam ~340 ofertas, e a empresa que publica a cada 5 min esgotava o acervo em menos
 * de 3 dias (22% de repetição em 26/10/2026). As 403 subcategorias de 2º nível somam ~3.700 produtos de catálogo.
 * Cada rodada lê um bloco de categorias e soma ao acervo; o preço é conferido de novo na hora de publicar.
 */
export const CATEGORIES_PER_LOAD = 15;
export const POOL_HOURS = 12;
const CATEGORY_LIST_MS = 24 * 3600 * 1000;

/** Categorias de topo seguidas das subcategorias de 2º nível. Exportada para teste. */
export const expandCategories = (
  top: Record<string, string>,
  children: Record<string, Array<{ id?: unknown; name?: unknown }>>
): Record<string, string> => {
  const all: Record<string, string> = { ...top };
  // Uma subcategoria de cada categoria-mãe por vez: em ordem, o primeiro bloco do rodízio pegava 12 subcategorias de
  // "Acessórios para Veículos" e o grupo recebeu cinco produtos de carro seguidos (26/10/2026).
  const lists = Object.entries(top).map(([parent, name]) => ({ name, kids: children[parent] || [] }));
  const longest = Math.max(0, ...lists.map(list => list.kids.length));
  for (let index = 0; index < longest; index += 1) {
    for (const { name, kids } of lists) {
      const child = kids[index];
      const id = String(child?.id || "");
      if (/^MLB\d+$/.test(id) && !all[id]) all[id] = `${name} > ${String(child?.name || "").trim()}`;
    }
  }
  return all;
};

/** Próximo bloco do rodízio de categorias, voltando ao começo da lista. Exportada para teste. */
export const categorySlice = (ids: string[], cursor: number, size: number): string[] => {
  if (!ids.length) return [];
  const start = ((cursor % ids.length) + ids.length) % ids.length;
  return Array.from({ length: Math.min(size, ids.length) }, (_, index) => ids[(start + index) % ids.length]);
};

/** Junta a rodada nova ao acervo e tira o que passou de POOL_HOURS. Exportada para teste. */
export const mergeOfficialPool = (
  pool: Map<string, { at: number; offer: DealOffer }>,
  fresh: DealOffer[],
  now: number
): DealOffer[] => {
  for (const offer of fresh) pool.set(offer.externalId, { at: now, offer });
  for (const [key, entry] of pool) {
    if (now - entry.at > POOL_HOURS * 3600 * 1000) pool.delete(key);
  }
  return [...pool.values()].map(entry => entry.offer);
};

const categoryList = { at: 0, all: ML_HIGHLIGHT_CATEGORIES as Record<string, string> };

const loadCategoryList = async (): Promise<Record<string, string>> => {
  if (Date.now() - categoryList.at < CATEGORY_LIST_MS) return categoryList.all;
  const children: Record<string, Array<{ id?: unknown; name?: unknown }>> = {};
  await inBatches(Object.keys(ML_HIGHLIGHT_CATEGORIES), PARALLEL, async id => {
    const detail = await apiGet(`/categories/${id}`);
    children[id] = Array.isArray(detail?.children_categories) ? detail.children_categories : [];
    return id;
  });
  const all = expandCategories(ML_HIGHLIGHT_CATEGORIES, children);
  // Sem subcategoria nenhuma (ML fora do ar), tenta de novo na próxima rodada em vez de esperar 24 h.
  if (Object.keys(all).length > Object.keys(ML_HIGHLIGHT_CATEGORIES).length) categoryList.at = Date.now();
  categoryList.all = all;
  return all;
};

/** Um acervo para todas as empresas: mais vendidos não dependem de quem pergunta. */
const catalog = { at: 0, offers: [] as DealOffer[], cursor: 0, loading: null as Promise<DealOffer[]> | null, retryAt: 0, failures: 0 };

/**
 * Leitura que falhou (ML recusando, limite): espera antes de tentar de novo, 1, 2, 4… até 15 min.
 * Sem isso o robô pedia ao ML a cada rodada de cada empresa e podia manter o limite estourado. Exportada para teste.
 */
export const retryDelayMs = (failures: number) => Math.min(15 * 60_000, 60_000 * 2 ** Math.max(0, failures - 1));
const officialPool = new Map<string, { at: number; offer: DealOffer }>();
const searches = new Map<string, { at: number; offers: DealOffer[] }>();

/** Acervo pequeno (logo depois de reiniciar o worker): novo bloco de categorias a cada 10 min em vez de 30. Exportada para teste. */
export const SMALL_POOL = 1500;
export const catalogRefreshMs = (poolSize: number) => (poolSize < SMALL_POOL ? 10 * 60 * 1000 : CACHE_MS);

/**
 * Acervo salvo no Redis: antes vivia só na memória, e cada deploy/reinício começava do zero e disparava uma rajada
 * de chamadas ao ML. Agora o processo novo continua de onde o anterior parou (e API e worker veem o mesmo acervo).
 */
const POOL_KEY = "achadinhos:ml:pool";
const poolLoaded = { done: false };
const restorePool = async () => {
  if (poolLoaded.done) return;
  poolLoaded.done = true;
  try {
    const raw = await getRedis()?.get(POOL_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as { at: number; cursor: number; entries: Array<[string, { at: number; offer: DealOffer }]> };
    for (const [key, entry] of saved.entries || []) if (!officialPool.has(key)) officialPool.set(key, entry);
    catalog.offers = mergeOfficialPool(officialPool, [], Date.now());
    catalog.cursor = Number(saved.cursor) || 0;
    catalog.at = Number(saved.at) || 0;
  } catch {
    // Acervo salvo ilegível: começa do zero.
  }
};
const savePool = async () => {
  const redis = getRedis();
  if (!redis) return;
  const body = JSON.stringify({ at: catalog.at, cursor: catalog.cursor, entries: [...officialPool.entries()] });
  await redis.set(POOL_KEY, body, "EX", POOL_HOURS * 3600).catch(() => undefined);
};

const loadCatalog = async (): Promise<DealOffer[]> => {
  await restorePool();
  if (catalog.offers.length && Date.now() - catalog.at < catalogRefreshMs(catalog.offers.length)) return catalog.offers;
  if (catalog.loading) return catalog.loading;
  if (Date.now() < catalog.retryAt) return catalog.offers;
  catalog.loading = (async () => {
    officialErrors.clear();
    errorSample.text = "";
    itemsEndpoint.viaProduct = 0;
    itemsEndpoint.sample = "";
    const all = await loadCategoryList();
    const ids = Object.keys(all);
    const slice = categorySlice(ids, catalog.cursor, CATEGORIES_PER_LOAD);
    catalog.cursor = (catalog.cursor + slice.length) % Math.max(1, ids.length);
    const chosen = Object.fromEntries(slice.map(id => [id, all[id]]));
    const products = await highlightProducts(apiGet, chosen);
    const offers = await offersForProducts(apiGet, products);
    // Rodada vazia (ML fora do ar, limite) não apaga o acervo anterior.
    catalog.offers = mergeOfficialPool(officialPool, offers, Date.now());
    if (offers.length) catalog.at = Date.now();
    await savePool();
    const failures = errorSummary(officialErrors);
    if (!offers.length && failures) {
      catalog.failures += 1;
      catalog.retryAt = Date.now() + retryDelayMs(catalog.failures);
    } else {
      catalog.failures = 0;
      catalog.retryAt = 0;
    }
    // Uma linha por leitura no log do worker: mostra se o ML está respondendo e com qual erro.
    console.log(`[ml] ${slice.length} categorias, ${products.length} produtos, ${offers.length} ofertas novas, acervo ${catalog.offers.length}${failures ? `, erros: ${failures}` : ""}${catalog.retryAt ? `, nova tentativa em ${Math.round((catalog.retryAt - Date.now()) / 60000)} min` : ""}${itemsEndpoint.viaProduct ? `, ${itemsEndpoint.viaProduct} preços pela ficha do produto (${itemsEndpoint.sample})` : ""}${errorSample.text ? ` | exemplo: ${errorSample.text}` : ""}`);
    return catalog.offers;
  })().finally(() => {
    catalog.loading = null;
  });
  return catalog.loading;
};

const OFFICIAL_URL = /mercadolivre\.com\.br\/p\/(MLB\d+)\?pdp_filters=item_id:(MLB\d+)/;

/**
 * Oferta vinda da API oficial pode ter horas no acervo: confere o preço atual antes de publicar. Devolve a oferta
 * atualizada, null se o desconto acabou, ou a mesma oferta se não for da API oficial ou o ML não responder.
 */
export const confirmOfficialMlOffer = async (offer: DealOffer, get: MlGet = apiGet): Promise<DealOffer | null> => {
  const match = offer.url.match(OFFICIAL_URL);
  if (offer.marketplace !== "ml" || !match) return offer;
  let best: BestItem | null;
  try {
    ({ best } = await priceOfProduct(get, match[1]));
  } catch {
    return offer;
  }
  if (!best) return null;
  const priceCents = Math.round(best.price * 100);
  const originalPriceCents = Math.round(best.original * 100);
  return {
    ...offer,
    externalId: best.itemId,
    priceCents,
    originalPriceCents,
    discountPercent: Math.round(((originalPriceCents - priceCents) / originalPriceCents) * 100),
    freeShipping: best.freeShipping,
    url: offer.url.replace(`pdp_filters=item_id:${match[2]}`, `pdp_filters=item_id:${best.itemId}`)
  };
};

const loadSearch = async (query: string): Promise<DealOffer[]> => {
  const key = query.trim().toLowerCase();
  const cached = searches.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.offers;
  const data = await apiGet(`/products/search?status=active&site_id=MLB&q=${encodeURIComponent(query.trim())}&limit=20`);
  const products: ProductRef[] = (Array.isArray(data?.results) ? data.results : [])
    .filter((row: any) => /^MLB\d+$/.test(String(row?.id)) && row?.status !== "inactive")
    .map((row: any) => ({ id: String(row.id), name: row.name, pictures: row.pictures }));
  const offers = await offersForProducts(apiGet, products);
  searches.set(key, { at: Date.now(), offers });
  if (searches.size > 200) searches.delete(searches.keys().next().value as string);
  return offers;
};

/** Com palavra-chave, busca no catálogo; sem, usa os mais vendidos das categorias e subcategorias (em rodízio). */
export const officialMlOffers = async (query: string): Promise<DealOffer[]> =>
  query.trim() ? loadSearch(query) : loadCatalog();

/**
 * Diagnóstico: lê os mais vendidos de uma categoria e a ficha de alguns produtos e devolve só dados públicos
 * (preço, preço antigo, campos da ficha). Nunca devolve o token. Usado à mão no container da API.
 */
export const mlProbe = async (categoryId = "MLB1051", count = 3) => {
  const data = await apiGet(`/highlights/MLB/category/${categoryId}`);
  const ids = (Array.isArray(data?.content) ? data.content : [])
    .filter((entry: any) => entry?.type === "PRODUCT")
    .slice(0, count)
    .map((entry: any) => String(entry.id));
  const out: unknown[] = [];
  for (const id of ids) {
    try {
      const full = await apiGet(`/products/${id}`);
      const winner = full?.buy_box_winner;
      out.push({ id, status: full?.status, keys: Object.keys(full || {}), winner: winner ? { price: winner.price, original_price: winner.original_price, item_id: winner.item_id } : null });
    } catch (err) {
      out.push({ id, error: errorLabel(err) });
    }
  }
  return out;
};
