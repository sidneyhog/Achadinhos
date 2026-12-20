/** Testes unitários sem banco: rodam com `npm run test:unit`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { clampJobPace, AUDIENCE_LIMITS } from "../src/deals/audiencePolicy";
import { jobPaceOf } from "../src/engine/audience";
import { withLock } from "../src/locks";

test("ritmo salvo na fila (snake_case) chega ao clampJobPace", () => {
  const row = { interval_seconds: 900, per_hour: 4, per_day: 20, batch_size: 2 };
  assert.deepEqual(clampJobPace(jobPaceOf(row)), { intervalSeconds: 900, perHour: 4, perDay: 20, batchSize: 2 });
});

test("ritmo da fila continua limitado pelos tetos da política", () => {
  const pace = clampJobPace(jobPaceOf({ interval_seconds: 1, per_hour: 999, per_day: 9999, batch_size: 50 }));
  assert.equal(pace.intervalSeconds, AUDIENCE_LIMITS.minIntervalSeconds);
  assert.equal(pace.perHour, AUDIENCE_LIMITS.maxPerHour);
  assert.equal(pace.perDay, AUDIENCE_LIMITS.maxPerDay);
  assert.equal(pace.batchSize, AUDIENCE_LIMITS.maxBatch);
});

test("withLock sem Redis impede duas rodadas simultâneas da mesma chave", async () => {
  const saved = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  try {
    let release!: () => void;
    const first = withLock("unit", 5, () => new Promise<string>(resolve => { release = () => resolve("primeira"); }));
    const second = await withLock("unit", 5, async () => "segunda");
    assert.equal(second, undefined, "a segunda rodada deveria ser pulada");
    release();
    assert.equal(await first, "primeira");
    assert.equal(await withLock("unit", 5, async () => "depois"), "depois", "o lock é liberado ao terminar");
  } finally {
    if (saved) process.env.REDIS_URL = saved;
  }
});

test("segredos automáticos: gera uma vez, reaproveita e respeita o ambiente", async () => {
  const { loadAutoSecrets } = await import("../src/secrets");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "ach-secrets-"));
  const keys = ["JWT_SECRET", "APP_SECRET", "EFI_WEBHOOK_SECRET", "AUTO_SECRETS_FILE"] as const;
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.AUTO_SECRETS_FILE = join(dir, "sub", "segredos.json");
    loadAutoSecrets("teste");
    const first = { jwt: process.env.JWT_SECRET, app: process.env.APP_SECRET };
    assert.match(String(first.jwt), /^[0-9a-f]{64}$/);
    assert.notEqual(first.jwt, first.app);
    delete process.env.JWT_SECRET;
    delete process.env.APP_SECRET;
    loadAutoSecrets("teste");
    assert.equal(process.env.APP_SECRET, first.app, "na segunda subida o APP_SECRET não pode mudar");
    process.env.JWT_SECRET = "definido-no-ambiente";
    delete process.env.APP_SECRET;
    loadAutoSecrets("teste");
    assert.equal(process.env.JWT_SECRET, "definido-no-ambiente", "variável do ambiente vence o arquivo");
    const onDisk = JSON.parse(readFileSync(process.env.AUTO_SECRETS_FILE, "utf8"));
    assert.equal(onDisk.APP_SECRET, first.app);
  } finally {
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Mercado Livre: acha ofertas na lista padrão, em outro lugar da página e no JSON-LD", async () => {
  const { offersFromOffersPage } = await import("../src/deals/searchMercadoLivre");
  const card = (id: string, title: string, price: number) => ({
    metadata: { id, url: `produto.mercadolivre.com.br/${id}-x` },
    components: [{ type: "title", title: { text: title } }, { type: "price", price: { current_price: { value: price } } }]
  });
  const page = (ctx: unknown) => `<html><title>Mercado Libre</title><script>window.__NORDIC_RENDERING_CTX__ = ${JSON.stringify(ctx)};</script></html>`;

  const antigo = offersFromOffersPage(page({ appProps: { pageProps: { data: { items: [{ card: card("MLB1", "Fone", 99.9) }] } } } }));
  assert.equal(antigo.offers.length, 1);
  assert.equal(antigo.how, "lista padrão");
  assert.equal(antigo.offers[0].priceCents, 9990);

  const mudou = offersFromOffersPage(page({ appProps: { pageProps: { data: { sections: [{ content: { polycards: [card("MLB2", "Air fryer", 300), card("MLB3", "Mouse", 50)] } }] } } } }));
  assert.equal(mudou.offers.length, 2, "cartões fora da lista padrão também são lidos");
  assert.equal(mudou.how, "cartões encontrados na página");

  const ld = `<html><script type="application/ld+json">${JSON.stringify({ "@type": "ItemList", itemListElement: [{ item: { "@type": "Product", name: "Cafeteira", url: "https://produto.mercadolivre.com.br/MLB-123-cafeteira", offers: { price: "149.90" } } }] })}</script></html>`;
  const viaLd = offersFromOffersPage(ld);
  assert.equal(viaLd.offers.length, 1);
  assert.equal(viaLd.offers[0].externalId, "MLB123");
  assert.equal(viaLd.how, "dados estruturados");

  const vazio = offersFromOffersPage(page({ appProps: { pageProps: { data: { banners: [], filtros: {} } } } }));
  assert.equal(vazio.offers.length, 0);
  assert.equal(vazio.keys, "banners,filtros", "sem ofertas, mostra as chaves para diagnóstico");
  assert.equal(vazio.blocked, false);
});

test("Mercado Livre: reconhece a página de verificação de conta (bloqueio sem login)", async () => {
  const { offersFromOffersPage } = await import("../src/deals/searchMercadoLivre");
  // Trecho real (encurtado) do que /ofertas devolve em 16/10/2026, da VPS e de IP residencial: 302 -> /gz/account-verification.
  const ctx = {
    flags: {},
    assets: {},
    support: {},
    title: "Mercado Libre",
    framework: {},
    appProps: {
      pageProps: {
        openInApp: { shouldRedirect: false, from: { all: false }, redirectUrl: null },
        deviceType: "desktop",
        deviceOS: "windows",
        tid: "8e8e50bd-40e4-4b29-8a3f-cf454cc91f06",
        inWebview: false,
        authLinks: {
          login: "https://www.mercadolivre.com/jms/mlb/lgz/login?platform_id=ml&go=https%3A%2F%2Fwww.mercadolivre.com.br%2Fofertas&loginType=negative_traffic&trace_id=8e8e50bd-40e4-4b29-8a3f-cf454cc91f06",
          registration: "https://www.mercadolivre.com.br/registration?confirmation_url=https%3A%2F%2Fwww.mercadolivre.com.br%2Fofertas&registrationType=negative_traffic&trace_id=8e8e50bd-40e4-4b29-8a3f-cf454cc91f06"
        },
        header: { logoUrl: "https://http2.mlstatic.com/frontend-assets/ui-navigation/5.21.22/mercadolibre/logo__small@2x.png" }
      }
    },
    mainEntry: "gz-account-verification-index"
  };
  const html = `<html><head><title id="root-title">Mercado Libre</title></head><body><script>window.__NORDIC_RENDERING_CTX__ = ${JSON.stringify(ctx)};</script></body></html>`;
  const result = offersFromOffersPage(html);
  assert.equal(result.blocked, true);
  assert.equal(result.offers.length, 0);
});

test("Mercado Livre: lê o cartão real da página /ofertas logada e separa da parede sem login", async () => {
  const { offersFromOffersPage } = await import("../src/deals/searchMercadoLivre");
  // Trecho real de /ofertas com sessão logada em 16/10/2026 (1º de 48 itens; campos de sessão e rastreio removidos).
  const card = {
    metadata: { id: "MLB5187281878", variation_id: "186130844567", pid: "MLBI5187281878", pid_extended: "MLBI5187281878", url: "produto.mercadolivre.com.br/MLB-5187281878-camisa-gola-polo-masculina-pique-premium-algodo-confortavel-_JM", card_type: "grid-card", vertical: "" },
    pictures: { scale: "FILL", pictures: [{ id: "804138-MLB113502958558_072026" }], square: "Q", alt_text: "Imagem", sanitized_title: "-camisa-gola-polo-masculina-pique-premium-algodo-confortavel", overlay: true, variation_id: "186130844567" },
    components: [
      { type: "title", id: "title", title: { text: "Camisa Gola Polo Masculina Pique Premium Algodão Confortável", long_title: false, title_tag: "h3" } },
      { type: "seller", id: "seller", seller: { text: "mm {icon_cockade}", values: [{ key: "icon_cockade", type: "icon", icon: { key: "icon_cockade", alt_text: "Loja oficial", icon_id: "icon_cockade" } }] } },
      { type: "review_compacted", id: "review_compacted", review_compacted: { text: "{icon_star_fill} {label} {label2}", alt_text: "Classificação 4.7 de 5 estrelas. Mais de 100mil produtos vendidos.", values: [{ key: "icon_star_fill", type: "icon", icon: { key: "icon_star_fill", icon_id: "icon_star_fill" } }, { key: "label", type: "label", label: { text: "4.7" } }, { key: "label2", type: "label", label: { text: "| +100mil vendidos" } }] } },
      { type: "price", id: "price_v2", price: { price_labels: [{ version: "1", text: "{previous_price}", values: [{ type: "price", key: "previous_price", price: { value: 54.9, currency: "BRL", previous: true } }] }], discount_polylabel: { version: "1", text: "{previous_label}", values: [{ type: "pill", key: "previous_label", pill: { text: "38% OFF" } }] }, current_price: { value: 33.9, currency: "BRL", weight: "regular" } } },
      { type: "shipping_v2", id: "shipping_v2", shipping_v2: [{ version: "1", text: "{next_day_free_shipping} {full_icon}", values: [{ type: "pill", key: "next_day_free_shipping", pill: { text: "Chegará grátis amanhã" } }, { type: "icon", key: "full_icon", icon: { key: "vpp_full_icon", alt_text: "Enviado pelo FULL" } }] }] }
    ]
  };
  const logada = { title: "Ofertas | Mercadolivre Brasil", scopes: {}, flags: {}, support: {}, framework: {}, mainEntry: "desktopView", appProps: { pageProps: { data: { siteId: "MLB", paging: {}, items: [{ card, position: 1, type: "ORGANIC_ITEM" }] }, siteId: "MLB" } } };
  const script = (ctx: unknown) => `<html><head><title>Mercado Libre</title></head><body><script id="__NORDIC_RENDERING_CTX__" nonce="x">_n.ctx.r=${JSON.stringify(ctx)};</script></body></html>`;

  const result = offersFromOffersPage(script(logada), "https://www.mercadolivre.com.br/ofertas");
  assert.equal(result.blocked, false);
  assert.equal(result.how, "lista padrão");
  assert.equal(result.offers.length, 1);
  const [offer] = result.offers;
  assert.equal(offer.externalId, "MLB5187281878");
  assert.equal(offer.title, "Camisa Gola Polo Masculina Pique Premium Algodão Confortável");
  assert.equal(offer.priceCents, 3390);
  assert.equal(offer.originalPriceCents, 5490);
  assert.equal(offer.discountPercent, 38);
  assert.equal(offer.freeShipping, true);
  assert.equal(offer.rating, 4.7);
  assert.equal(offer.soldQuantity, 100000);
  assert.equal(offer.url, "https://produto.mercadolivre.com.br/MLB-5187281878-camisa-gola-polo-masculina-pique-premium-algodo-confortavel-_JM");
  assert.equal(offer.imageUrl, "https://http2.mlstatic.com/D_NQ_NP_804138-MLB113502958558_072026-O.webp");

  // Parede sem login com as mesmas chaves de topo vistas na VPS, mesmo sem o mainEntry e o loginType conhecidos.
  const parede = { flags: {}, assets: {}, support: {}, title: "Mercado Libre", framework: {}, appProps: { pageProps: { deviceType: "desktop", authLinks: { login: "https://www.mercadolivre.com/jms/mlb/lgz/login" } } }, mainEntry: "outra-pagina" };
  assert.equal(offersFromOffersPage(script(parede)).blocked, true, "pageProps sem data e com authLinks é a parede");
  assert.equal(offersFromOffersPage("<html></html>", "https://www.mercadolivre.com.br/gz/account-verification?go=x").blocked, true, "redirecionou para /gz/account-verification");
});

test("Mercado Livre: reconhece a página de segurança que aparece mesmo com o cookie salvo", async () => {
  const { offersFromOffersPage } = await import("../src/deals/searchMercadoLivre");
  // Chaves de topo e título vistos na VPS em 21/10/2026 com o cookie da empresa.
  const ctx = { title: "Segurança — Mercado Livre", scopes: {}, flags: {}, support: {}, framework: {}, mainEntry: "security", wrapperProps: {}, appProps: { pageProps: { deviceType: "desktop" } } };
  const html = `<html><head><title>Segurança — Mercado Livre</title></head><body><script id="__NORDIC_RENDERING_CTX__">_n.ctx.r=${JSON.stringify(ctx)};</script></body></html>`;
  const result = offersFromOffersPage(html, "https://www.mercadolivre.com.br/ofertas");
  assert.equal(result.blocked, true);
  assert.equal(result.security, true);
  assert.equal(result.offers.length, 0);
  const semTitulo = offersFromOffersPage(`<html><head><title>Segurança — Mercado Livre</title></head><body></body></html>`);
  assert.equal(semTitulo.security, true, "sem o contexto, o título já basta");
  const ofertas = offersFromOffersPage(html.replace(/Segurança — Mercado Livre/g, "Ofertas | Mercadolivre Brasil"));
  assert.equal(ofertas.security, false, "página comum sem itens não é confundida com a de segurança");
});

test("grupo que recusa com 403 (número removido ou banido) é reconhecido para ser desativado", async () => {
  const { removedFromGroup } = await import("../src/engine/runDeals");
  // Mensagem real gravada em posts.error em 20-21/10/2026 nos três grupos que baniram o número.
  assert.equal(removedFromGroup(new Error("group.metadata iq failed (403: forbidden)")), true);
  assert.equal(removedFromGroup(new Error("Connection Closed")), false, "queda de conexão não desativa grupo");
  assert.equal(removedFromGroup(new Error("timed out after 4030ms")), false);
});

test("Mercado Livre API oficial: preço e 'antes' saem do mesmo anúncio com desconto de verdade", async () => {
  const { bestDiscountedItem } = await import("../src/deals/mlOfficial");
  // Resposta real de /products/MLB54982411/items em 21/10/2026: o mais barato não tem preço antigo.
  const results = [
    { item_id: "MLB7076175320", price: 1349, original_price: null, currency_id: "BRL", shipping: { free_shipping: true } },
    { item_id: "MLB7854529398", price: 1380, original_price: null, currency_id: "BRL", shipping: { free_shipping: true } },
    { item_id: "MLB4217058289", price: 1392, original_price: 1699, currency_id: "BRL", shipping: { free_shipping: true } }
  ];
  assert.deepEqual(bestDiscountedItem(results), { itemId: "MLB4217058289", price: 1392, original: 1699, freeShipping: true });
  assert.equal(bestDiscountedItem(results.slice(0, 2)), null, "sem preço antigo não há desconto para anunciar");
  assert.equal(bestDiscountedItem([{ item_id: "MLB1", price: 100, original_price: 90, currency_id: "BRL" }]), null, "'antes' menor que o preço não conta");
  assert.equal(bestDiscountedItem(undefined), null);
});

test("Mercado Livre API oficial: mais vendidos viram ofertas com nome, foto, link e desconto", async () => {
  const { highlightProducts, offersForProducts } = await import("../src/deals/mlOfficial");
  // Trechos reais de /highlights/MLB/category/MLB1055, /products/{id} e /products/{id}/items (21/10/2026).
  const responses: Record<string, unknown> = {
    "/highlights/MLB/category/MLB1055": {
      query_data: { highlight_type: "BEST_SELLER", criteria: "CATEGORY", id: "MLB1055" },
      content: [
        { id: "MLB54982411", position: 1, type: "PRODUCT" },
        { id: "MLBU4367700495", position: 2, type: "USER_PRODUCT" },
        { id: "MLB55762063", position: 3, type: "PRODUCT" }
      ]
    },
    "/products/MLB54982411/items?limit=20": {
      paging: { total: 16, offset: 0, limit: 20 },
      results: [
        { item_id: "MLB7076175320", price: 1349, original_price: null, currency_id: "BRL", shipping: { free_shipping: true } },
        { item_id: "MLB4217058289", price: 1392, original_price: 1699, currency_id: "BRL", shipping: { free_shipping: true } }
      ]
    },
    "/products/MLB55762063/items?limit=20": { results: [{ item_id: "MLB999", price: 50, original_price: null, currency_id: "BRL" }] },
    "/products/MLB54982411": {
      id: "MLB54982411",
      name: "Celular Samsung Galaxy A17 Com Ia, 256gb, 8gb Ram, Câm De 50mp, Tela De 6.7 , Nfc, Ip54 - Azul",
      permalink: "",
      pictures: [{ id: "889169-MLA96868779849_102025", url: "https://http2.mlstatic.com/D_NQ_NP_889169-MLA96868779849_102025-F.jpg" }]
    }
  };
  const asked: string[] = [];
  const get = async (path: string) => {
    asked.push(path);
    if (!(path in responses)) throw Object.assign(new Error("404"), { response: { status: 404 } });
    return responses[path];
  };
  const products = await highlightProducts(get, { MLB1055: "Celulares e Telefones" });
  assert.deepEqual(products.map(item => item.id), ["MLB54982411", "MLB55762063"], "produto de vendedor (MLBU) fica de fora");
  const offers = await offersForProducts(get, products);
  assert.equal(offers.length, 1, "produto sem desconto não vira oferta");
  const [offer] = offers;
  assert.equal(offer.externalId, "MLB4217058289");
  assert.equal(offer.priceCents, 139200);
  assert.equal(offer.originalPriceCents, 169900);
  assert.equal(offer.discountPercent, 18);
  assert.equal(offer.freeShipping, true);
  assert.equal(offer.category, "Celulares e Telefones");
  assert.equal(offer.url, "https://www.mercadolivre.com.br/p/MLB54982411?pdp_filters=item_id:MLB4217058289");
  assert.equal(offer.imageUrl, "https://http2.mlstatic.com/D_NQ_NP_889169-MLA96868779849_102025-O.webp", "foto média, a que cabe no cartão de prévia");
  assert.match(offer.title, /^Celular Samsung Galaxy A17/);
  assert.equal(asked.includes("/products/MLB55762063"), false, "sem desconto, não gasta chamada buscando nome e foto");
});

test("PagBank: falta de liberação da API não vira \"token recusado\"", async () => {
  const { pagbankError } = await import("../src/pagbank");
  const resp = (status: number, code: string, description: string) => ({ response: { status, data: { error_messages: [{ code, description }] } } });
  assert.match(pagbankError(resp(403, "allowlist_access_required", "Access denied")), /ainda não liberou a API/);
  assert.match(pagbankError(resp(403, "whitelist_unauthorized", "")), /ainda não liberou a API/);
  assert.match(pagbankError(resp(401, "UNAUTHORIZED", "Invalid credential")), /recusou o token/);
  assert.equal(pagbankError(resp(400, "40002", "invalid_parameter")), "PagBank: invalid_parameter");
});

test("Amazon: alterna produtos da empresa com as promoções automáticas dos canais", async () => {
  const { interleaveBy, offerOrigin } = await import("../src/deals/variety");
  // Situação real de 11/11/2026: 19 produtos da extensão na frente e 28 dos canais sem vez nenhuma.
  const minhas = ["A", "B", "C"].map(title => ({ title, category: "extensão" }));
  const canais = ["x", "y"].map(title => ({ title, category: "" }));
  assert.deepEqual(interleaveBy([...minhas, ...canais], offerOrigin).map(item => item.title), ["A", "x", "B", "y", "C"]);
  assert.equal(offerOrigin({ category: "link" }), "empresa", "link colado também é escolha da empresa");
  assert.equal(offerOrigin({ category: "Casa, Móveis e Decoração" }), "automática");
  assert.deepEqual(interleaveBy(canais, offerOrigin), canais, "uma origem só: nada muda");
  assert.deepEqual(interleaveBy([], offerOrigin), []);
});

test("ofertas do mesmo tipo não saem em sequência", async () => {
  const { productTypeKeys, spreadByType } = await import("../src/deals/variety");
  assert.deepEqual(productTypeKeys({ title: "Fone de Ouvido Bluetooth JBL Tune 520BT", category: "Eletrônicos, Áudio e Vídeo > Fones" }), ["cat:eletronicos, audio e video", "word:fone"]);
  assert.deepEqual(productTypeKeys({ title: "Kit 2 Refil De Água Acqua Pure Electrolux" }), ["word:refil"], "'kit' e números não definem o tipo");
  assert.deepEqual(productTypeKeys({ title: "Fones Bluetooth X", category: "na fila" }), ["word:fone"], "plural vira singular; etiqueta da fila não é categoria");

  const item = (title: string, category = "") => ({ title, category });
  const sorteio = [
    item("Air Fryer Philco 6,5L", "Eletrodomésticos"),
    item("Air Fryer Mondial 4L", "Eletrodomésticos"),
    item("Air Fryer Fischer 8L", "Eletrodomésticos"),
    item("Fone Bluetooth JBL", "Eletrônicos, Áudio e Vídeo"),
    item("Whey Protein 900g", "Esportes e Fitness"),
    item("Fone Bluetooth QCY", "Eletrônicos, Áudio e Vídeo"),
    item("Lixeira Inteligente", "Casa, Móveis e Decoração")
  ];
  const ordem = spreadByType(sorteio).map(entry => entry.title);
  assert.deepEqual(ordem.slice(0, 5), ["Air Fryer Philco 6,5L", "Fone Bluetooth JBL", "Whey Protein 900g", "Lixeira Inteligente", "Air Fryer Mondial 4L"], "intercala os tipos mantendo a ordem do sorteio");
  assert.equal(ordem.length, sorteio.length, "nada some, só muda de lugar");
  const depois = spreadByType(sorteio, ["cat:eletrodomesticos", "word:air"]).map(entry => entry.title);
  assert.equal(depois[0], "Fone Bluetooth JBL", "tipo que saiu há pouco vai para o fim");
  assert.deepEqual(spreadByType([item("Air Fryer A"), item("Air Fryer B")]).map(entry => entry.title), ["Air Fryer A", "Air Fryer B"], "só tem um tipo: segue a ordem");
});

test("Mercado Livre API oficial: acervo maior com subcategorias em rodízio", async () => {
  const { expandCategories, categorySlice, mergeOfficialPool, POOL_HOURS } = await import("../src/deals/mlOfficial");
  const all = expandCategories(
    { MLB1574: "Casa, Móveis e Decoração", MLB1051: "Celulares e Telefones" },
    { MLB1574: [{ id: "MLB1631", name: "Cozinha" }, { id: "x", name: "inválida" }], MLB1051: [{ id: "MLB1055", name: "Celulares e Smartphones" }] }
  );
  assert.deepEqual(Object.keys(all), ["MLB1574", "MLB1051", "MLB1631", "MLB1055"], "topo primeiro, depois as subcategorias");
  assert.equal(all.MLB1631, "Casa, Móveis e Decoração > Cozinha");
  const misturado = expandCategories(
    { MLB5672: "Acessórios para Veículos", MLB1246: "Beleza" },
    { MLB5672: [{ id: "MLB1", name: "Peças" }, { id: "MLB2", name: "Som" }, { id: "MLB3", name: "Limpeza" }], MLB1246: [{ id: "MLB9", name: "Cabelos" }] }
  );
  assert.deepEqual(Object.keys(misturado), ["MLB5672", "MLB1246", "MLB1", "MLB9", "MLB2", "MLB3"], "subcategorias intercaladas entre as categorias-mãe");

  const ids = ["a", "b", "c", "d", "e"];
  assert.deepEqual(categorySlice(ids, 0, 2), ["a", "b"]);
  assert.deepEqual(categorySlice(ids, 4, 3), ["e", "a", "b"], "volta ao começo da lista");
  assert.deepEqual(categorySlice(ids, 0, 9), ids, "bloco maior que a lista não repete categoria");
  assert.deepEqual(categorySlice([], 3, 2), []);

  const { catalogRefreshMs } = await import("../src/deals/mlOfficial");
  assert.equal(catalogRefreshMs(300), 10 * 60 * 1000, "acervo pequeno enche mais rápido");
  assert.equal(catalogRefreshMs(2500), 30 * 60 * 1000);

  const offer = (id: string) => ({ externalId: id, title: id, priceCents: 100, url: "u", marketplace: "ml" as const });
  const pool = new Map();
  const now = Date.parse("2026-10-26T12:00:00Z");
  mergeOfficialPool(pool, [offer("A"), offer("B")], now - (POOL_HOURS + 1) * 3600_000);
  const merged = mergeOfficialPool(pool, [offer("B"), offer("C")], now);
  assert.deepEqual(merged.map(item => item.externalId).sort(), ["B", "C"], "o que passou do prazo sai; o que voltou na rodada fica");
});

test("Mercado Livre API oficial: preço conferido na hora de publicar", async () => {
  const { confirmOfficialMlOffer } = await import("../src/deals/mlOfficial");
  const base = {
    externalId: "MLB4217058289",
    title: "Celular Samsung Galaxy A17",
    priceCents: 139200,
    originalPriceCents: 169900,
    discountPercent: 18,
    url: "https://www.mercadolivre.com.br/p/MLB54982411?pdp_filters=item_id:MLB4217058289&matt_word=empresa1",
    marketplace: "ml" as const
  };
  const answer = (results: unknown) => async () => ({ results });
  const mudou = await confirmOfficialMlOffer(base, answer([{ item_id: "MLB999", price: 1299, original_price: 1699, currency_id: "BRL", shipping: { free_shipping: true } }]));
  assert.equal(mudou?.priceCents, 129900, "preço novo");
  assert.equal(mudou?.discountPercent, 24);
  assert.equal(mudou?.url, "https://www.mercadolivre.com.br/p/MLB54982411?pdp_filters=item_id:MLB999&matt_word=empresa1", "link aponta para o anúncio atual e mantém a tag");
  assert.equal(await confirmOfficialMlOffer(base, answer([{ item_id: "MLB1", price: 1392, original_price: null, currency_id: "BRL" }])), null, "desconto acabou: não publica");
  const falhou = await confirmOfficialMlOffer(base, async () => { throw new Error("timeout"); });
  assert.equal(falhou, base, "ML fora do ar: publica como estava");
  const pagina = { ...base, url: "https://produto.mercadolivre.com.br/MLB-123-x" };
  assert.equal(await confirmOfficialMlOffer(pagina, async () => { throw new Error("não devia chamar"); }), pagina, "oferta que não veio da API oficial passa direto");
});

test("Mercado Livre API oficial: fica desligada sem as duas variáveis da stack", async () => {
  const { mlOfficialConfigured } = await import("../src/deals/mlOfficial");
  const saved = { id: process.env.ML_CLIENT_ID, secret: process.env.ML_CLIENT_SECRET };
  try {
    delete process.env.ML_CLIENT_ID;
    delete process.env.ML_CLIENT_SECRET;
    assert.equal(mlOfficialConfigured(), false);
    process.env.ML_CLIENT_ID = "505076077288559";
    assert.equal(mlOfficialConfigured(), false, "só o ID não basta");
    process.env.ML_CLIENT_SECRET = "   ";
    assert.equal(mlOfficialConfigured(), false, "chave em branco não conta");
    process.env.ML_CLIENT_SECRET = "x";
    assert.equal(mlOfficialConfigured(), true);
  } finally {
    if (saved.id === undefined) delete process.env.ML_CLIENT_ID; else process.env.ML_CLIENT_ID = saved.id;
    if (saved.secret === undefined) delete process.env.ML_CLIENT_SECRET; else process.env.ML_CLIENT_SECRET = saved.secret;
  }
});

test("Amazon: links colados levam a tag da empresa, e o link curto da SiteStripe também entra", async () => {
  const { amazonOffersFromLinks } = await import("../src/deals/amazonLinks");
  const raw = [
    "https://www.amazon.com.br/Echo-Pop/dp/B09WXVH7WK/ref=sr_1_1?tag=outra-20 | Echo Pop | 299,00",
    "https://amzn.to/3XyZ9ab | Fone JBL | 189,90",
    "https://amzn.to/3XyZ9ab | repetido | 1",
    "https://www.amazon.com.br/dp/B09WXVH7WK | repetido pelo ASIN | 1",
    "https://amzn.to/ab | curto demais",
    "https://exemplo.com/amazon.html | não é Amazon"
  ].join("\n");
  const offers = amazonOffersFromLinks(raw, "sidneyhog-20");
  assert.equal(offers.length, 2);
  assert.equal(offers[0].url, "https://www.amazon.com.br/dp/B09WXVH7WK?tag=sidneyhog-20", "a tag colada no link é trocada pela da empresa");
  assert.equal(offers[0].priceCents, 29900);
  assert.equal(offers[1].url, "https://amzn.to/3XyZ9ab", "link curto segue como veio (já tem a tag de quem gerou)");
  assert.equal(offers[1].externalId, "amzn.to/3XyZ9ab");
  assert.equal(offers[1].title, "Fone JBL");
  assert.deepEqual(amazonOffersFromLinks(raw, ""), [], "sem tag não publica nada");
});

test("loja habilitada entra nas conexões que têm lista de lojas, com intervalo seguro", async () => {
  const { listWithStore, cadenceWithStore, NEW_STORE_DEFAULT_SECONDS } = await import("../src/deals/storeRollout");
  // Situação real de 22/10/2026: conexão "achei" salva só com ML, ML a cada 6 h; Amazon habilitada depois.
  assert.deepEqual(listWithStore(["ml"], "amazon"), ["ml", "amazon"]);
  assert.equal(listWithStore([], "amazon"), null, "lista vazia já publica todas as lojas");
  assert.equal(listWithStore(["ml", "amazon"], "amazon"), null, "já está na lista");
  assert.deepEqual(listWithStore('["ml"]', "shopee"), ["ml", "shopee"], "aceita a lista como texto JSON");
  assert.deepEqual(cadenceWithStore({ ml: 21600 }, "amazon"), { ml: 21600, amazon: 21600 }, "herda o intervalo mais longo da conexão");
  assert.deepEqual(cadenceWithStore({}, "natura"), { natura: NEW_STORE_DEFAULT_SECONDS }, "sem intervalo nenhum: 1 por hora, não o padrão de 2 min");
  assert.equal(cadenceWithStore({ ml: 300, amazon: 900 }, "amazon"), null, "intervalo que a empresa já escolheu não muda");
});

test("Amazon pela extensão: valida o produto enviado e monta a oferta com a tag da empresa", async () => {
  const { readAmazonItem, amazonQueueOffer } = await import("../src/deals/amazonExtension");
  const ok = readAmazonItem({
    asin: "b09wxvh7wk",
    title: "  Echo Pop | Smart speaker   compacto ",
    priceCents: 29900,
    originalPriceCents: 39900,
    imageUrl: "https://m.media-amazon.com/images/I/61u48FEs0rL._AC_SL1000_.jpg"
  });
  assert.deepEqual(ok, {
    asin: "B09WXVH7WK",
    title: "Echo Pop | Smart speaker compacto",
    priceCents: 29900,
    originalPriceCents: 39900,
    imageUrl: "https://m.media-amazon.com/images/I/61u48FEs0rL._AC_SL1000_.jpg"
  });
  assert.equal(readAmazonItem({ ...ok, asin: "123" }), null, "ASIN inválido");
  assert.equal(readAmazonItem({ ...ok, priceCents: 0 }), null, "sem preço não publica");
  assert.equal(readAmazonItem({ ...ok, imageUrl: "https://exemplo.com/x.jpg" })?.imageUrl, null, "foto só do CDN da Amazon");
  assert.equal(readAmazonItem({ ...ok, originalPriceCents: 100 })?.originalPriceCents, null, "'antes' menor que o preço não conta");

  const offer = amazonQueueOffer({ external_id: "B09WXVH7WK", title: "Echo Pop", price_cents: 29900, original_price_cents: 39900, image_url: null }, "sidneyhog-20");
  assert.equal(offer.url, "https://www.amazon.com.br/dp/B09WXVH7WK?tag=sidneyhog-20");
  assert.equal(offer.discountPercent, 25);
  assert.equal(offer.marketplace, "amazon");
  const outra = amazonQueueOffer({ external_id: "B09WXVH7WK", title: "Echo Pop", price_cents: 29900, original_price_cents: null, image_url: null }, "joao-20");
  assert.equal(outra.url, "https://www.amazon.com.br/dp/B09WXVH7WK?tag=joao-20", "cada empresa com a própria tag");
  assert.equal(outra.discountPercent, undefined);
});

test("Mercado Livre: /ofertas leva o cookie de sessão salvo pela empresa", async () => {
  const { offersPageHeaders } = await import("../src/deals/searchMercadoLivre");
  assert.equal(offersPageHeaders(" ssid=abc; nsa_rotok=x.y.z ").Cookie, "ssid=abc; nsa_rotok=x.y.z");
  assert.equal("Cookie" in offersPageHeaders(""), false, "sem cookie salvo, não manda cabeçalho vazio");
  assert.equal("Cookie" in offersPageHeaders(), false);
});

test("Status respeita o limite diário e o espaço mínimo entre publicações", async () => {
  const { statusAllowed, clampStatusPace, STATUS_LIMITS } = await import("../src/deals/statusPolicy");
  const now = Date.parse("2026-10-16T15:00:00Z");
  const pace = { perDay: 3, gapMinutes: 60 };
  assert.equal(statusAllowed({ ...pace, sentToday: 0, lastAt: null, now }), true, "primeiro Status do dia sai");
  assert.equal(statusAllowed({ ...pace, sentToday: 1, lastAt: now - 30 * 60_000, now }), false, "30 min depois ainda espera");
  assert.equal(statusAllowed({ ...pace, sentToday: 1, lastAt: now - 61 * 60_000, now }), true, "passada 1 h, libera");
  assert.equal(statusAllowed({ ...pace, sentToday: 3, lastAt: now - 5 * 3600_000, now }), false, "bateu o limite do dia");
  assert.deepEqual(clampStatusPace({ perDay: 999, gapMinutes: 1 }), { perDay: STATUS_LIMITS.maxPerDay, gapMinutes: STATUS_LIMITS.minGapMinutes });
  assert.deepEqual(clampStatusPace({ perDay: null, gapMinutes: "x" }), { perDay: STATUS_LIMITS.defaultPerDay, gapMinutes: STATUS_LIMITS.defaultGapMinutes });
  assert.equal(statusAllowed({ perDay: 999, gapMinutes: 0, sentToday: 30, lastAt: null, now }), false, "teto vale mesmo com valor salvo alto");
});

test("Status vai para os participantes dos grupos, sem repetir e sem o próprio número", async () => {
  const { statusRecipients } = await import("../src/deals/statusPolicy");
  const list = statusRecipients(
    [
      { id: "111@lid" },
      { jid: "5519999990000@s.whatsapp.net", lid: "222@lid" },
      { id: "111:3@lid" },
      { id: "333@lid" },
      { id: "120363@g.us" },
      { id: "5519988887777@s.whatsapp.net" }
    ],
    ["5519988887777@s.whatsapp.net", "333:12@lid"]
  );
  assert.deepEqual(list, ["111@lid", "222@lid"]);
  assert.equal(statusRecipients([{ id: "1@lid" }, { id: "2@lid" }, { id: "3@lid" }], [], 2).length, 2);
});

test("chave da extensão: formato, hash estável e cookie com sessão do ML", async () => {
  const { newExtensionKey, hashExtensionKey, looksLikeExtensionKey, isMlSessionCookie } = await import("../src/deals/extensionKey");
  const { key, hash } = newExtensionKey();
  assert.ok(looksLikeExtensionKey(key));
  assert.equal(hashExtensionKey(key), hash);
  assert.notEqual(newExtensionKey().hash, hash, "cada chave é nova");
  assert.equal(looksLikeExtensionKey("ach_123"), false);
  assert.equal(isMlSessionCookie("_d2id=abc; ssid=ghy-123; nsa_rotok=x.y.z"), true);
  assert.equal(isMlSessionCookie("_d2id=abc; nsa_rotok=x.y.z"), false, "sem ssid não é sessão");
  assert.equal(isMlSessionCookie(`ssid=1; x=${"a".repeat(20_001)}`), false, "texto gigante é recusado");
});

test("publicações: Status no formato curto, grupos no formato de sempre e prévia do link", async () => {
  const { groupCaption, statusCaption, shortTitle, previewText, jpegCandidates, isJpeg } = await import("../src/deals/messages");
  const offer = {
    externalId: "MLB1", marketplace: "ml", url: "https://x", title: "Air Fryer Philco Pfr2200p 6,5l 1500w Preto 127v",
    priceCents: 34990, originalPriceCents: 59990, freeShipping: true
  } as any;
  assert.equal(shortTitle(offer.title), "AIR FRYER PHILCO 6,5L 1500W");
  const status = statusCaption(offer, "https://meli.la/abc").replace(/ /g, " ");
  assert.equal(status, [
    "🔥 AIR FRYER PHILCO 6,5L 1500W (Mercado Livre) 🔥", "",
    "💰 De R$ 599,90 por R$ 349,90",
    "📉 42% OFF + FRETE GRÁTIS 🚚", "",
    "🛒 Garanta a sua aqui 👇", "https://meli.la/abc", "",
    "⏳ Oferta sujeita a alteração."
  ].join("\n"));
  const semDe = statusCaption({ ...offer, originalPriceCents: undefined, freeShipping: false, couponLabel: "10OFF" }, "u").replace(/ /g, " ");
  assert.match(semDe, /💰 Por apenas R\$ 349,90/);
  assert.match(semDe, /🎟️ Cupom: 10OFF/);
  assert.doesNotMatch(semDe, /📉/);
  const group = groupCaption(offer, "https://meli.la/abc");
  assert.ok(group.startsWith("🔥 OFERTA ENCONTRADA\n\n📦 Air Fryer Philco"));
  assert.match(group, /🛒 Comprar:\nhttps:\/\/meli\.la\/abc/);
  assert.equal(previewText(offer).description.replace(/ /g, " "), "Por R$ 349,90 · 42% OFF · Frete grátis");
  assert.deepEqual(jpegCandidates("https://http2.mlstatic.com/D_Q_NP_1-O.webp"), ["https://http2.mlstatic.com/D_Q_NP_1-O.webp", "https://http2.mlstatic.com/D_Q_NP_1-O.jpg"]);
  assert.ok(isJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])));
  assert.ok(!isJpeg(new Uint8Array([0x52, 0x49, 0x46, 0x46])));
});

test("Status: nunca passa de 10 linhas nem de 700 caracteres", async () => {
  const { statusCaption, STATUS_MAX_CHARS } = await import("../src/deals/messages");
  const offer = {
    externalId: "X", marketplace: "amazon", url: "u", title: "Produto ".repeat(30),
    priceCents: 10000, originalPriceCents: 20000, freeShipping: true, couponLabel: "CUPOM".repeat(30)
  } as any;
  const normal = statusCaption(offer, "https://amzn.to/abc");
  assert.ok(normal.split("\n").length <= 10);
  assert.ok(normal.length <= STATUS_MAX_CHARS);
  const longo = statusCaption(offer, `https://www.awin1.com/cread.php?p=${"x".repeat(520)}`);
  assert.ok(longo.length <= STATUS_MAX_CHARS, `ficou com ${longo.length}`);
  assert.match(longo, /🛒 Garanta a sua aqui 👇/);
});

test("Status: título curto não termina em palavra solta", async () => {
  const { shortTitle } = await import("../src/deals/messages");
  assert.equal(shortTitle("Mochila Para Notebook Impermeável com Porta USB e Senha Para Homem"), "MOCHILA PARA NOTEBOOK IMPERMEÁVEL");
  assert.equal(shortTitle("Colchão Antiescara Pneumático De Ar Com Compressor"), "COLCHÃO ANTIESCARA PNEUMÁTICO DE AR");
});

test("Mercado Livre: rodízio passa por todas as páginas e o acervo guarda o que foi lido", async () => {
  const { ML_SOURCES, ML_ROTATING_PER_LOAD, sourcesFor, mergeIntoPool } = await import("../src/deals/searchMercadoLivre");
  const seen = new Set<string>();
  let cursor = 0;
  for (let load = 0; load < Math.ceil(ML_SOURCES.length / ML_ROTATING_PER_LOAD); load += 1) {
    const sources = sourcesFor(cursor);
    assert.deepEqual(sources[0], {}, "a página 1 entra em toda leitura");
    sources.slice(1).forEach(source => seen.add(JSON.stringify(source)));
    cursor = (cursor + ML_ROTATING_PER_LOAD) % ML_SOURCES.length;
  }
  assert.equal(seen.size, ML_SOURCES.length, "em uma volta do rodízio todas as fontes são lidas");

  const offer = (id: string) => ({ externalId: id, title: id, priceCents: 100, url: `https://x/${id}`, marketplace: "ml" }) as never;
  const pool = new Map();
  mergeIntoPool(pool, [offer("a"), offer("b")], 0);
  const later = mergeIntoPool(pool, [offer("c")], 60_000);
  assert.deepEqual(later.map(item => (item as { externalId: string }).externalId).sort(), ["a", "b", "c"]);
  const old = mergeIntoPool(pool, [offer("d")], 7 * 3600_000);
  assert.deepEqual(old.map(item => (item as { externalId: string }).externalId), ["d"], "o que passou de 6 horas sai do acervo");
  assert.equal(mergeIntoPool(new Map(), [offer("1"), offer("2"), offer("3")], 0, 3600_000, 2).length, 2, "acervo respeita o teto");
});

test("variações do mesmo anúncio contam como repetição", async () => {
  const { titleKey } = await import("../src/deals/repeatPolicy");
  assert.equal(
    titleKey("Lava E Seca Samsung Wd11m Com Digital Inverter Bra"),
    titleKey("Lava  E Seca Samsung Wd11m Com Digital Inverter Ino")
  );
  assert.notEqual(titleKey("Tênis Kappa Park 2.0 Original Unissex"), titleKey("Tênis Casual Kappa Zenit Masculino"));
});

test("Status: agenda do celular entra antes dos grupos e a lista para no teto", async () => {
  const { orderAudience } = await import("../src/deals/statusPolicy");
  const agenda = ["10@lid", "11:2@lid"];
  const grupos = ["20@lid", "10@lid", "99@lid", "5519999990000@s.whatsapp.net"];
  assert.deepEqual(orderAudience([agenda, grupos], "99@lid", 10), ["10@lid", "11@lid", "20@lid"], "sem repetir, sem o próprio número e só LID");
  assert.deepEqual(orderAudience([agenda, grupos], "", 2), ["10@lid", "11@lid"], "com o teto cheio, a agenda fica e os grupos saem");
});

test("rodada em paralelo: só começa empresas paradas e respeita as vagas", async () => {
  const { pickStartable } = await import("../src/engine/runDeals");
  const companies = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  assert.deepEqual(pickStartable(companies, new Set(), 6).map(c => c.id), [1, 2, 3, 4]);
  assert.deepEqual(pickStartable(companies, new Set([2]), 3).map(c => c.id), [1, 3], "a 2 ainda está rodando e sobram 2 vagas");
  assert.deepEqual(pickStartable(companies, new Set([1, 2, 3]), 3), [], "sem vaga, ninguém começa");
});

test("lista do Status guardada vale por algumas horas e lista vazia não fica guardada", async () => {
  const { audienceFresh, STATUS_AUDIENCE_TTL_MS } = await import("../src/engine/runDeals");
  const now = 10 * STATUS_AUDIENCE_TTL_MS;
  assert.equal(audienceFresh({ at: now - 60_000, list: ["1@lid"] }, now), true);
  assert.equal(audienceFresh({ at: now - STATUS_AUDIENCE_TTL_MS - 1, list: ["1@lid"] }, now), false);
  assert.equal(audienceFresh({ at: now, list: [] }, now), false);
  assert.equal(audienceFresh(undefined, now), false);
});

test("Mercado Livre: uma leitura do catálogo serve todas as empresas", async (t) => {
  const axios = (await import("axios")).default;
  const { searchMercadoLivre } = await import("../src/deals/searchMercadoLivre");
  const card = (id: string) => ({
    metadata: { id, url: `produto.mercadolivre.com.br/${id}-x` },
    components: [{ type: "title", title: { text: `Produto ${id}` } }, { type: "price", price: { current_price: { value: 10 } } }]
  });
  let pages = 0;
  const cookies: string[] = [];
  t.mock.method(axios, "get", async (url: string, config: { headers?: Record<string, string> }) => {
    if (url.includes("api.mercadolibre.com")) throw Object.assign(new Error("forbidden"), { response: { status: 403 } });
    // Portal de afiliados fora deste teste: sessão pedindo login, e a busca cai na página de ofertas.
    if (url.includes("/afiliados/hub")) return { status: 302, headers: { location: "https://www.mercadolivre.com.br/jms/mlb/lgz/login" }, data: "" };
    pages += 1;
    cookies.push(String(config?.headers?.Cookie || ""));
    const ctx = { appProps: { pageProps: { data: { items: [{ card: card(`MLB${pages}`) }] } } } };
    return { status: 200, data: `<script>__NORDIC_RENDERING_CTX__ = ${JSON.stringify(ctx)};</script>`, request: {} };
  });
  const tracking = { params: [["matt_tool", "1"]], code: "" } as never;
  const [a, b] = await Promise.all([searchMercadoLivre("", tracking, "ssid=empresaA"), searchMercadoLivre("", tracking, "ssid=empresaB")]);
  assert.equal(pages, 4, "as duas empresas juntas fizeram uma leitura só (página 1 + 3 do rodízio)");
  assert.ok(cookies.every(cookie => cookie === "ssid=empresaA"), "a leitura usou o cookie de quem pediu primeiro");
  assert.equal(a.length, 4);
  assert.equal(b.length, 4);
  await searchMercadoLivre("", tracking, "ssid=empresaC");
  assert.equal(pages, 4, "dentro de 3 minutos o catálogo guardado é reaproveitado");
});

test("variedade: sorteio ponderado favorece a melhor oferta sem repetir sempre a mesma ordem", async () => {
  const { varietyOrder } = await import("../src/deals/variety");
  const items = [{ id: "boa", score: 70 }, { id: "media", score: 20 }, { id: "fraca", score: 0 }];
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const firsts: Record<string, number> = { boa: 0, media: 0, fraca: 0 };
  const orders = new Set<string>();
  for (let round = 0; round < 2000; round += 1) {
    const order = varietyOrder(items, item => item.score, rand);
    assert.equal(order.length, 3, "não perde nem duplica oferta");
    firsts[order[0].id] += 1;
    orders.add(order.map(item => item.id).join(","));
  }
  assert.ok(firsts.boa > firsts.media && firsts.media > firsts.fraca, `a melhor sai primeiro mais vezes (${JSON.stringify(firsts)})`);
  assert.ok(firsts.fraca > 0, "a mais fraca também tem chance de sair primeiro");
  assert.ok(orders.size >= 4, "a ordem muda entre as rodadas");
});

test("link rastreado: leva ao link de afiliado gravado e não conta robôs", async () => {
  const { trackedUrl, publicBase, countsAsClick, redirectTarget } = await import("../src/deals/trackedLink");
  assert.equal(trackedUrl("https://achadinhos.exemplo.com/", "0123456789abcdef"), "https://achadinhos.exemplo.com/go/0123456789abcdef");
  assert.equal(publicBase("https://achadinhos.exemplo.com/painel/"), "https://achadinhos.exemplo.com");
  assert.equal(publicBase(""), "", "sem endereço público, vai o link direto");
  assert.equal(publicBase("javascript:alert(1)"), "");
  const afiliado = "https://www.mercadolivre.com.br/p/MLB28439147?matt_tool=37146732&matt_word=robson&forceInApp=true";
  assert.equal(redirectTarget(afiliado), afiliado, "o destino é exatamente o link gravado, com loja e afiliado intactos");
  assert.equal(redirectTarget("https://s.shopee.com.br/AbCdE"), "https://s.shopee.com.br/AbCdE");
  assert.equal(redirectTarget("javascript:alert(1)"), null);
  assert.equal(redirectTarget(null), null);
  const celular = "Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
  assert.equal(countsAsClick("GET", celular), true);
  assert.equal(countsAsClick("HEAD", celular), false);
  assert.equal(countsAsClick("GET", "WhatsApp/2.24.1 A"), false);
  assert.equal(countsAsClick("GET", "facebookexternalhit/1.1"), false);
  assert.equal(countsAsClick("GET", "TelegramBot (like TwitterBot)"), false);
  assert.equal(countsAsClick("GET", ""), false);
});

test("mensagem mostra de qual loja é a oferta", async () => {
  const { statusCaption } = await import("../src/deals/messages");
  const base = { externalId: "1", title: "Console PlayStation 5 Slim Digital", priceCents: 370323, url: "https://x", category: "" };
  assert.match(statusCaption({ ...base, marketplace: "amazon" } as never, "https://a/go/1").split("\n")[0], /\(Amazon\)/);
  assert.match(statusCaption({ ...base, marketplace: "aliexpress" } as never, "https://a/go/1").split("\n")[0], /\(AliExpress\)/);
  assert.match(statusCaption({ ...base, marketplace: "ml" } as never, "https://a/go/1").split("\n")[0], /\(Mercado Livre\)/);
});

test("link curto: código de 7 caracteres na raiz, sem bater com páginas do painel", async () => {
  const crypto = await import("node:crypto");
  const { newShortCode, isShortCode, isClickToken, trackedUrl, SHORT_CODE_LENGTH } = await import("../src/deals/trackedLink");
  const codes = new Set<string>();
  for (let i = 0; i < 2000; i += 1) {
    const code = newShortCode(size => crypto.randomBytes(size));
    assert.equal(code.length, SHORT_CODE_LENGTH);
    assert.ok(isShortCode(code), code);
    codes.add(code);
  }
  assert.equal(codes.size, 2000, "2000 sorteios sem repetir");
  assert.equal(isShortCode("vitrine"), false, "páginas só com letras nunca viram código");
  assert.equal(isShortCode("cadastro"), false);
  assert.equal(isClickToken("43c9cfef9360e53a"), true, "links antigos continuam funcionando");
  assert.equal(isClickToken("../etc1"), false);
  assert.equal(trackedUrl("https://l.exemplo.com", "aB3x9Kp"), "https://l.exemplo.com/aB3x9Kp");
  assert.equal(trackedUrl("https://l.exemplo.com", "43c9cfef9360e53a"), "https://l.exemplo.com/go/43c9cfef9360e53a");
});

test("Magalu: lê produtos da vitrine e monta o link na loja de cada cliente", async () => {
  const { magaluStoreSlug, magaluAffiliateUrl, magaluOffersFromPage, magaluSourcesFor, MAGALU_CATEGORIES } = await import("../src/deals/searchMagalu");
  assert.equal(magaluStoreSlug("https://www.magazinevoce.com.br/magazinein_3139904/"), "magazinein_3139904");
  assert.equal(magaluStoreSlug("magazinein_3139904"), "magazinein_3139904");
  assert.equal(magaluStoreSlug("", "in_3139904"), "magazinein_3139904");
  assert.equal(magaluStoreSlug("loja com espaço"), "");
  const caminho = "/magazinein_3139904/air-fryer-philco-paf65a-preto-65l/p/240398500/ep/fryr/";
  assert.equal(magaluAffiliateUrl(caminho, "magazinerobson"), "https://www.magazinevoce.com.br/magazinerobson/air-fryer-philco-paf65a-preto-65l/p/240398500/ep/fryr/");
  const produto = (id: string, extra = {}) => ({
    id, variationId: id, title: `Produto ${id}`, available: true, ads: null, url: `/magazinein_3139904/produto-${id}/p/${id}/ep/fryr/`,
    image: "https://a-static.mlcdn.com.br/{w}x{h}/produto/1.jpeg", category: { name: "Eletroportáteis" },
    price: { bestPrice: "309.00", fullPrice: "399.00", price: "399.00", paymentMethodDescription: "no Pix" }, ...extra
  });
  const ctx = { props: { pageProps: { data: { search: { products: [produto("a1"), produto("b2", { available: false }), produto("c3", { ads: { id: 1 } }), produto("d4", { price: { bestPrice: "50.00", fullPrice: "50.00" } })] } } } } };
  const offers = magaluOffersFromPage(`<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(ctx)}</script></html>`);
  assert.deepEqual(offers.map(o => o.externalId), ["a1", "d4"], "fora de estoque e anúncio pago ficam de fora");
  assert.equal(offers[0].priceCents, 30900);
  assert.equal(offers[0].originalPriceCents, 39900);
  assert.equal(offers[0].discountPercent, 23);
  assert.equal(offers[0].imageUrl, "https://a-static.mlcdn.com.br/618x463/produto/1.jpeg");
  assert.equal(offers[1].originalPriceCents, undefined, "sem preço cheio maior, não inventa desconto");
  assert.equal(magaluOffersFromPage("<html>sem dados</html>").length, 0);
  const vistos = new Set<string>();
  for (let cursor = 0; cursor < MAGALU_CATEGORIES.length; cursor += 3) magaluSourcesFor(cursor).slice(1).forEach(path => vistos.add(path));
  assert.equal(vistos.size, MAGALU_CATEGORIES.length, "o rodízio passa por todas as categorias");
});

test("Fontes da Amazon: lê postagens do canal, preço, nome, foto e produto", async () => {
  const { channelName, channelList, readPrices, readTitle, readChannelPage, asinFromUrl } = await import("../src/deals/telegramSources");
  assert.equal(channelName("https://t.me/s/FadaPromos"), "fadapromos");
  assert.equal(channelName("@fadapromos"), "fadapromos");
  assert.equal(channelName("t.me/+convitePrivado"), "", "convite privado não é canal público");
  assert.deepEqual(channelList("t.me/aaaa1\n@aaaa1, bbbb2;;"), ["aaaa1", "bbbb2"]);

  assert.deepEqual(readPrices("🔥 Fone JBL\nDe R$ 399,00 por R$ 229,90\n🎟️ Cupom de R$ 20 OFF"), { priceCents: 22990, originalPriceCents: 39900 });
  assert.deepEqual(readPrices("Air Fryer\n💰 R$ 262\n✅ Frete grátis acima de R$ 99"), { priceCents: 26200, originalPriceCents: null });
  assert.deepEqual(readPrices("Ganhe um cupom de R$1000 OFF"), { priceCents: 0, originalPriceCents: null });
  assert.equal(readPrices("Notebook R$ 2.499,90 no Pix").priceCents, 249990);

  assert.equal(readTitle("🔥🔥 OFERTA 🔥🔥\n📦 Micro-ondas Philco 20L Branco\nR$ 299"), "Micro-ondas Philco 20L Branco");

  const post = (id: number, text: string, extra = "") => `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="canal/${id}">
    <a class="tgme_widget_message_photo_wrap" style="width:800px;background-image:url('https://cdn4.telesco.pe/file/abc${id}.jpg')"></a>
    <div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div>${extra}
    <time datetime="2026-11-10T15:03:00+00:00" class="time">15:03</time></div></div>`;
  const html = post(1, "Micro-ondas Philco 20L<br/><br/>R&#036; 299,00<br/><a href=\"https://amzn.to/abc123\">https://amzn.to/abc123</a>")
    + post(2, "Sem link de loja nenhuma R$ 10")
    + post(3, "Kindle 11ª geração<br/>por R$ 449,00<br/><a href=\"https://www.amazon.com.br/dp/B0CP31L73X?tag=outro-20\">link</a>");
  const posts = readChannelPage(html, "canal");
  assert.equal(posts.length, 2, "postagem sem link nenhum fica de fora");
  const encurtado = readChannelPage(post(9, "Fone Bluetooth JBL Tune<br/>por R$ 199,90<br/><a href=\"https://bit.ly/abc\">link</a> <a href=\"https://t.me/canal\">canal</a>"), "canal");
  assert.deepEqual(encurtado[0].links, ["https://bit.ly/abc"], "link de encurtador entra para ser seguido; link do Telegram não");
  assert.equal(posts[0].title, "Micro-ondas Philco 20L");
  assert.equal(posts[0].priceCents, 29900);
  assert.equal(posts[0].imageUrl, "https://cdn4.telesco.pe/file/abc1.jpg");
  assert.equal(posts[0].postedAt, Date.parse("2026-11-10T15:03:00+00:00"));
  assert.equal(asinFromUrl(posts[1].links[0]), "B0CP31L73X");
  assert.equal(asinFromUrl("https://www.amazon.com.br/b?node=220818659011&tag=x-20"), "", "página de categoria não vira produto");
  assert.equal(asinFromUrl("https://www.amazon.com.br/Kindle-Geracao/dp/B0CP31L73X/ref=x"), "B0CP31L73X");
});

test("Fontes da Amazon: oferta da fila central sai com a tag da empresa, não a da fonte", async () => {
  const { amazonQueueOffer } = await import("../src/deals/amazonExtension");
  const offer = amazonQueueOffer({ external_id: "B0CP31L73X", title: "Kindle", price_cents: 44900, original_price_cents: 54900, image_url: null }, "robson-20");
  assert.equal(offer.url, "https://www.amazon.com.br/dp/B0CP31L73X?tag=robson-20");
  assert.equal(offer.discountPercent, 18);
});

test("filtros da tela Publicações: só aceitam valores conhecidos", async () => {
  const { readPostFilter } = await import("../src/deals/postFilter");
  assert.deepEqual(readPostFilter({}), { by: "posts", period: "7d", store: "", dest: "", status: "", q: "", sort: "recent" });
  const f = readPostFilter({ by: "clicks", period: "today", store: "ml", dest: "120363410717498464@g.us", status: "error", q: "air fryer 100%", sort: "clicks" });
  assert.deepEqual(f, { by: "clicks", period: "today", store: "ml", dest: "120363410717498464@g.us", status: "error", q: "air fryer 100 ", sort: "clicks" });
  const ruim = readPostFilter({ by: "x", period: "1 day; drop", store: "loja'", dest: "x' or 1=1", status: "x" });
  assert.deepEqual([ruim.by, ruim.period, ruim.store, ruim.dest, ruim.status], ["posts", "7d", "", "", ""], "valor estranho vira o padrão");
  assert.equal(readPostFilter({ dest: "status" }).dest, "status");
  assert.equal(readPostFilter({ dest: "telegram" }).dest, "telegram");
});

test("Fontes da Amazon: nome do produto, não o bordão do canal", async () => {
  const { readTitle } = await import("../src/deals/telegramSources");
  assert.equal(readTitle("PRA ANDAR NO ESTILO!\nTênis Puma Smash V2 Masculino\nR$ 254"), "Tênis Puma Smash V2 Masculino");
  assert.equal(readTitle("Acabou de sair\nSmartphone Samsung Galaxy A36 5G 128GB\nR$ 999"), "Smartphone Samsung Galaxy A36 5G 128GB");
  assert.equal(readTitle("Geladeira TOP de linha, side by side.\nR$ 2.766"), "Geladeira TOP de linha, side by side.");
  assert.equal(readTitle("Jogo de Lençol 400 Fios Ponto Palito Cama Queen 3 Pçs\nR$ 25"), "Jogo de Lençol 400 Fios Ponto Palito Cama Queen 3 Pçs");
});

test("Fontes da Amazon: aviso de preço não vira nome", async () => {
  const { readTitle } = await import("../src/deals/telegramSources");
  assert.equal(readTitle("Preço pode ser alterado a qualquer momento\nProtetor Solar Skin Aqua FPS50 40g\nR$ 43"), "Protetor Solar Skin Aqua FPS50 40g");
});

test("só Mercado Livre, Amazon, Shopee e Magalu estão liberadas", async () => {
  const { isLiveStore, LIVE_STORES } = await import("../src/deals/types");
  assert.deepEqual([...LIVE_STORES].sort(), ["amazon", "magalu", "ml", "shopee"]);
  assert.equal(isLiveStore("aliexpress"), false);
  assert.equal(isLiveStore("awin"), false);
  assert.equal(isLiveStore("magalu"), true);
});

test("Fontes da Amazon: aviso de frete não vira nome", async () => {
  const { readTitle } = await import("../src/deals/telegramSources");
  assert.equal(readTitle("Frete grátis | Amazon Prime\nCreme Dental Sensodyne Alívio 3 unids de 90g\nR$ 18"), "Creme Dental Sensodyne Alívio 3 unids de 90g");
});

test("Shopee: erro 10000 (System Error) é passageiro; credencial errada não", async () => {
  const { shopeeTransientError } = await import("../src/deals/searchShopee");
  assert.equal(shopeeTransientError({ message: "error [10000]: System Error" }), true);
  assert.equal(shopeeTransientError({ message: "x", extensions: { code: 10000 } }), true);
  assert.equal(shopeeTransientError({ message: "Invalid Signature", extensions: { code: 10020 } }), false);
  assert.equal(shopeeTransientError(null), false);
});

test("Shopee: sem campanha, a busca varia de palavra e de página", async () => {
  const { shopeeSearchPlan, SHOPEE_KEYWORDS } = await import("../src/deals/searchShopee");
  const plans = Array.from({ length: 40 }, () => shopeeSearchPlan("oferta"));
  assert.ok(new Set(plans.map(plan => plan.keyword)).size > 5);
  assert.ok(plans.every(plan => SHOPEE_KEYWORDS.includes(plan.keyword) && plan.page >= 1 && plan.page <= 3));
  assert.equal(shopeeSearchPlan("Natal", () => 0.99).keyword, "Natal");
  assert.equal(shopeeSearchPlan('air "fryer"', () => 0).keyword, "air fryer");
  assert.equal(shopeeSearchPlan("", () => 0.999999).page, 3);
});

test("Link de pagamento: só https do PagBank", async () => {
  const { payLinkOf, payLinksOf } = await import("../src/payLinks");
  assert.equal(payLinkOf(""), "");
  assert.equal(payLinkOf("https://pag.ae/7abcDEF"), "https://pag.ae/7abcDEF");
  assert.equal(payLinkOf("https://cobranca.pagbank.com.br/abc"), "https://cobranca.pagbank.com.br/abc");
  assert.equal(payLinkOf("http://pag.ae/7abc"), null);
  assert.equal(payLinkOf("https://pag.ae.golpe.com/x"), null);
  assert.equal(payLinkOf("javascript:alert(1)"), null);
  assert.deepEqual(payLinksOf({ monthly: "https://pag.ae/1", yearly: "" , extra: "https://x.com" }), { monthly: "https://pag.ae/1" });
  assert.equal(payLinksOf({ monthly: "https://x.com/1" }), null);
  assert.deepEqual(payLinksOf(undefined), {});
});

test("Pix copia e cola: aceita código com CRC certo e recusa adulterado", async () => {
  const { isPixCode, payLinkOf } = await import("../src/payLinks");
  // Exemplo público do manual do BR Code (Banco Central).
  const code = "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D";
  assert.equal(isPixCode(code), true);
  assert.equal(payLinkOf(code), code);
  assert.equal(isPixCode(code.replace("Fulano", "Golpes")), false);
  assert.equal(payLinkOf("000201xyz"), null);
  assert.equal(payLinkOf("https://nubank.com.br/cobrar/abc"), "https://nubank.com.br/cobrar/abc");
});

test("conexão que caiu sem aviso é refeita só depois de 2 minutos desconectada", async () => {
  const { shouldRestart, DOWN_LIMIT_MS } = await import("../src/zapo/session");
  const now = 1_000_000;
  assert.equal(shouldRestart({ connected: true, registered: true }, now - DOWN_LIMIT_MS * 2, now), false, "conectada não mexe");
  assert.equal(shouldRestart({ connected: false, registered: false }, now - DOWN_LIMIT_MS * 2, now), false, "esperando QR não mexe");
  assert.equal(shouldRestart({ connected: false, registered: true }, now - 30_000, now), false, "queda curta: o próprio WhatsApp volta");
  assert.equal(shouldRestart({ connected: false, registered: true }, now - DOWN_LIMIT_MS, now), true);
  assert.equal(shouldRestart(undefined, now - DOWN_LIMIT_MS, now), false, "versão sem getState não mexe");
});

test("ML oficial: o painel mostra o erro que o ML devolveu, em vez de só \"0 ofertas\"", async () => {
  const { errorLabel, errorSummary } = await import("../src/deals/mlOfficial");
  assert.equal(errorLabel({ response: { status: 403 } }), "HTTP 403");
  assert.equal(errorLabel(Object.assign(new Error("x"), { response: { status: 401 }, tokenFailed: true })), "token do app: HTTP 401");
  const errors = new Map([["HTTP 403", 38], ["HTTP 429", 2]]);
  assert.equal(errorSummary(errors), "HTTP 403 ×38, HTTP 429 ×2");
  assert.equal(errorSummary(new Map()), "");
});

test("ML oficial: leitura que falha espera 1, 2, 4… até 15 min antes de tentar de novo", async () => {
  const { retryDelayMs } = await import("../src/deals/mlOfficial");
  assert.equal(retryDelayMs(1), 60_000);
  assert.equal(retryDelayMs(2), 120_000);
  assert.equal(retryDelayMs(3), 240_000);
  assert.equal(retryDelayMs(10), 15 * 60_000);
});

test("ML: lista de anúncios recusada por política usa o vencedor da ficha e para de pedir a lista", async () => {
  const { priceOfProduct, itemsEndpoint, ITEMS_BLOCK_MS } = await import("../src/deals/mlOfficial");
  itemsEndpoint.blockedUntil = 0;
  const calls: string[] = [];
  const refused = Object.assign(new Error("403"), { response: { status: 403, data: { code: "PA_UNAUTHORIZED_RESULT_FROM_POLICIES" } } });
  const get = async (path: string) => {
    calls.push(path);
    if (path.includes("/items")) throw refused;
    return { name: "Fone", pictures: [], buy_box_winner: { item_id: "MLB1", price: 80, original_price: 100, currency_id: "BRL", shipping: { free_shipping: true } } };
  };
  const now = 1_000_000;
  const first = await priceOfProduct(get, "MLB9", now);
  assert.deepEqual(first.best, { itemId: "MLB1", price: 80, original: 100, freeShipping: true });
  assert.equal(itemsEndpoint.blockedUntil, now + ITEMS_BLOCK_MS);
  calls.length = 0;
  await priceOfProduct(get, "MLB9", now + 1000);
  assert.deepEqual(calls, ["/products/MLB9"], "bloqueado: vai direto na ficha");
  // Outro erro (ex.: 404) não bloqueia a lista.
  itemsEndpoint.blockedUntil = 0;
  const missing = async (path: string) => { throw Object.assign(new Error("404"), { response: { status: 404, data: {} } }); };
  await assert.rejects(priceOfProduct(missing, "MLB9", now));
  assert.equal(itemsEndpoint.blockedUntil, 0);
});

test("ML: login da conta manda PKCE S256 e o verifier volta do state", async () => {
  const crypto = await import("node:crypto");
  const { pkcePair, parseState } = await import("../src/deals/mlUserAuth");
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(challenge, crypto.createHash("sha256").update(verifier).digest("base64url"));
  assert.notEqual(pkcePair().verifier, verifier);
  assert.deepEqual(parseState(JSON.stringify({ owner: 7, verifier })), { ownerId: 7, verifier });
  assert.deepEqual(parseState("7"), { ownerId: 7, verifier: "" });
});

const portalCard = (over: Record<string, unknown> = {}) => ({
  metadata: {
    id: "MLB4189368533",
    product_id: "MLB54514525",
    url: "www.mercadolivre.com.br/balanca-digital/p/MLB54514525",
    url_params: "?pdp_filters=item_id:MLB4189368533&extra_comm=true&brand_comm=false&matt_word=OUTRO&ref=XYZ",
    ...over
  },
  pictures: { pictures: [{ id: "603981-MLA115262802698_082026" }] },
  components: [
    { type: "title", title: { text: "Balança  Digital Bioimpedância" } },
    { type: "price", price: { previous_price: { value: 84.9, currency: "BRL" }, current_price: { value: 25.19, currency: "BRL" }, discount_label: { text: "70% OFF no Pix" } } }
  ]
});

test("ML portal: cartão da vitrine vira oferta com preço, desconto, foto e URL sem afiliado de ninguém", async () => {
  const { portalCardOffer } = await import("../src/deals/mlPortal");
  const offer = portalCardOffer(portalCard())!;
  assert.equal(offer.externalId, "MLB4189368533");
  assert.equal(offer.title, "Balança Digital Bioimpedância");
  assert.equal(offer.priceCents, 2519);
  assert.equal(offer.originalPriceCents, 8490);
  assert.equal(offer.discountPercent, 70);
  assert.equal(offer.pix, true);
  assert.equal(offer.imageUrl, "https://http2.mlstatic.com/D_NQ_NP_603981-MLA115262802698_082026-O.webp");
  assert.equal(offer.url, "https://www.mercadolivre.com.br/balanca-digital/p/MLB54514525?pdp_filters=item_id%3AMLB4189368533");
  assert.doesNotMatch(offer.url, /matt_|ref=|extra_comm|brand_comm/);
});

test("ML portal: sem preço antigo, preço antigo menor, outra moeda ou fora do ML não vira oferta", async () => {
  const { portalCardOffer } = await import("../src/deals/mlPortal");
  const semAntigo = portalCard();
  (semAntigo.components[1] as any).price.previous_price = undefined;
  assert.equal(portalCardOffer(semAntigo), null);
  const antigoMenor = portalCard();
  (antigoMenor.components[1] as any).price.previous_price.value = 20;
  assert.equal(portalCardOffer(antigoMenor), null);
  const dolar = portalCard();
  (dolar.components[1] as any).price.current_price.currency = "USD";
  assert.equal(portalCardOffer(dolar), null);
  assert.equal(portalCardOffer(portalCard({ url: "https://golpe.com/p/MLB1" })), null);
});

test("ML portal: a mesma oferta sai com a etiqueta de cada empresa, nunca com a de outra", async () => {
  const { portalCardOffer } = await import("../src/deals/mlPortal");
  const { applyMlTracking } = await import("../src/deals/mlAffiliate");
  const offer = portalCardOffer(portalCard())!;
  const empresaA = { params: [["matt_word", "EMPRESA_A"], ["matt_tool", "111"], ["forceInApp", "true"]] as Array<[string, string]>, code: "" };
  const empresaB = { params: [["matt_word", "EMPRESA_B"], ["matt_tool", "222"], ["forceInApp", "true"]] as Array<[string, string]>, code: "" };
  const linkA = new URL(applyMlTracking(offer.url, empresaA));
  const linkB = new URL(applyMlTracking(offer.url, empresaB));
  assert.equal(linkA.searchParams.get("matt_word"), "EMPRESA_A");
  assert.equal(linkA.searchParams.get("matt_tool"), "111");
  assert.equal(linkB.searchParams.get("matt_word"), "EMPRESA_B");
  assert.equal(linkB.searchParams.get("matt_tool"), "222");
  assert.doesNotMatch(linkA.toString(), /EMPRESA_B|OUTRO|ref=/);
  assert.doesNotMatch(linkB.toString(), /EMPRESA_A|OUTRO|ref=/);
});

test("ML portal: lê várias páginas sem repetir e para na página vazia", async () => {
  const { readPortal } = await import("../src/deals/mlPortal");
  const bodies: any[] = [];
  let pauses = 0;
  const cheia = (ids: string[]) => Array.from({ length: 18 }, (_, i) => portalCard({ id: ids[i] || `MLB9${i}` }));
  const pages: Record<number, any[]> = {
    0: cheia(["MLB4189368533", "MLB2"]),
    18: cheia(["MLB2", "MLB3"]),
    36: []
  };
  const { offers, ended } = await readPortal(async body => {
    bodies.push(body);
    return { polycard_client_model: { polycards: pages[body.offset as number] } };
  }, " fone ", [0, 18, 36, 54], async () => { pauses += 1; });
  assert.deepEqual(offers.slice(0, 3).map(o => o.externalId), ["MLB4189368533", "MLB2", "MLB92"]);
  assert.ok(offers.some(o => o.externalId === "MLB3"));
  assert.equal(ended, true, "página vazia é fim da fila");
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0], { search: "fone", sort: "relevance", filters: [], offset: 0 });
  assert.equal(pauses, 2, "espera entre uma página e outra, não antes da primeira");
});

test("ML portal: categoria vai no filtro, dá nome à oferta e página curta encerra a fila", async () => {
  const { readPortal } = await import("../src/deals/mlPortal");
  const bodies: any[] = [];
  const { offers, ended } = await readPortal(async body => {
    bodies.push(body);
    return { polycard_client_model: { polycards: [portalCard()] } };
  }, "", [0, 18], async () => undefined, "MLB1246");
  assert.deepEqual(bodies, [{ search: "", sort: "relevance", filters: [{ id: "category", value: "MLB1246" }], offset: 0 }]);
  assert.equal(offers[0].category, "Beleza e Cuidado Pessoal");
  assert.equal(ended, true);
});

test("ML portal: rodízio alterna vitrine e categorias, desce fundo e volta ao começo", async () => {
  const { portalNextRound, portalAdvance, PORTAL_CATEGORIES, PORTAL_SHOWCASE_MAX_OFFSET, PORTAL_CATEGORY_MAX_OFFSET } = await import("../src/deals/mlPortal");
  assert.ok(PORTAL_CATEGORIES.length >= 20);
  assert.ok(!PORTAL_CATEGORIES.includes("MLB1953"));
  const state = { round: 0, offsets: {} as Record<string, number> };
  const r0 = portalNextRound(state);
  assert.deepEqual(r0, { category: "", offsets: [0, 18, 36] });
  portalAdvance(state, r0.category, r0.offsets, false);
  const r1 = portalNextRound(state);
  assert.equal(r1.category, PORTAL_CATEGORIES[0]);
  assert.deepEqual(r1.offsets, [0, 18, 36]);
  portalAdvance(state, r1.category, r1.offsets, true);
  assert.equal(state.offsets[PORTAL_CATEGORIES[0]], 0, "categoria acabou: volta ao começo");
  assert.deepEqual(portalNextRound(state), { category: "", offsets: [54, 72, 90] }, "vitrine continua de onde parou");
  portalAdvance(state, "", [54, 72, 90], false);
  assert.equal(portalNextRound(state).category, PORTAL_CATEGORIES[1]);
  const fundo = { round: 0, offsets: { "": PORTAL_SHOWCASE_MAX_OFFSET - 18 } as Record<string, number> };
  const ultima = portalNextRound(fundo);
  assert.deepEqual(ultima.offsets, [PORTAL_SHOWCASE_MAX_OFFSET - 18, PORTAL_SHOWCASE_MAX_OFFSET]);
  portalAdvance(fundo, "", ultima.offsets, false);
  assert.equal(fundo.offsets[""], 0, "passou do fundo da vitrine: volta ao começo");
  assert.ok(PORTAL_SHOWCASE_MAX_OFFSET >= 1800 && PORTAL_CATEGORY_MAX_OFFSET >= 360);
});

test("ML portal: acervo junta rodadas e descarta o que passou de 3 horas", async () => {
  const { mergePortalPool, portalCardOffer, PORTAL_POOL_MS } = await import("../src/deals/mlPortal");
  const pool = new Map();
  const a = portalCardOffer(portalCard())!;
  const b = portalCardOffer(portalCard({ id: "MLB2" }))!;
  assert.equal(mergePortalPool(pool, [a], 0).length, 1);
  assert.equal(mergePortalPool(pool, [b], 1000).length, 2);
  assert.deepEqual(mergePortalPool(pool, [], PORTAL_POOL_MS + 500).map(o => o.externalId), ["MLB2"]);
});

test("ML portal: teto de consultas por hora e pausa de 3 h depois de recusa do ML", async () => {
  const { PortalBudget, PORTAL_HOURLY_CAP, PORTAL_PAUSE_MS } = await import("../src/deals/mlPortal");
  const budget = new PortalBudget();
  for (let i = 0; i < PORTAL_HOURLY_CAP; i += 1) budget.spend(1000 + i);
  assert.equal(budget.left(2000), 0, "bateu o teto da hora");
  assert.equal(budget.left(1000 + 3600 * 1000 + PORTAL_HOURLY_CAP), PORTAL_HOURLY_CAP, "uma hora depois o saldo volta");
  const refused = new PortalBudget();
  refused.pause(0);
  assert.equal(refused.left(PORTAL_PAUSE_MS - 1), 0, "pausado logo depois da recusa");
  assert.equal(refused.left(PORTAL_PAUSE_MS + 1), PORTAL_HOURLY_CAP, "volta depois de 3 h");
});

test("ML portal: sem saldo no meio da leitura, para e fica com o que já veio", async () => {
  const { readPortal } = await import("../src/deals/mlPortal");
  let calls = 0;
  const { offers, ended } = await readPortal(async () => {
    calls += 1;
    return calls === 1 ? { polycard_client_model: { polycards: Array.from({ length: 18 }, (_, i) => portalCard({ id: `MLB7${i}` })) } } : null;
  }, "", [0, 18, 36], async () => undefined);
  assert.equal(offers.length, 18);
  assert.equal(calls, 2);
  assert.equal(ended, false, "falta de saldo não é fim da fila");
});

test("Cobrança: número do dono vira contato do WhatsApp e só manda em horário comercial", async () => {
  const { billingJid, billingHourOk } = await import("../src/reminders");
  assert.equal(billingJid("(19) 99712-3456"), "5519997123456@s.whatsapp.net");
  assert.equal(billingJid("+55 19 99712-3456"), "5519997123456@s.whatsapp.net");
  assert.equal(billingJid("1932345678"), "551932345678@s.whatsapp.net");
  assert.equal(billingJid("123"), "");
  assert.equal(billingJid(""), "");
  assert.equal(billingHourOk(new Date("2026-12-17T13:00:00Z")), true, "10h em Brasília");
  assert.equal(billingHourOk(new Date("2026-12-17T23:30:00Z")), false, "20h30 em Brasília");
  assert.equal(billingHourOk(new Date("2026-12-18T09:36:00Z")), false, "6h36 em Brasília");
});

test("Cobrança: mensagem leve com o resultado do robô, valor e link de pagamento", async () => {
  const { billingMessage } = await import("../src/reminders");
  const ends = new Date("2026-12-18T09:36:33Z");
  const amanha = billingMessage({ owner: "Robson Ribeiro", days: 1, ends, posts: 1234, priceCents: 3990, link: "https://nubank.com.br/cobrar/x" });
  assert.match(amanha, /^Fala, Robson!/);
  assert.match(amanha, /vence \*amanhã\* \(18\/12\)/);
  assert.match(amanha, /1\.234 ofertas/);
  assert.match(amanha, /R\$\s?39,90/);
  assert.match(amanha, /👉 https:\/\/nubank\.com\.br\/cobrar\/x/);
  assert.match(amanha, /Se já pagou, desconsidera/);
  const venceu = billingMessage({ owner: "", days: 0, ends, posts: 0, priceCents: 0, link: "https://site/assinatura" });
  assert.match(venceu, /mensalidade venceu \(18\/12\)/);
  assert.doesNotMatch(venceu, /R\$/);
  assert.match(venceu, /prontinho/);
});

test("Asaas: aviso só passa com o token certo (e nunca sem token configurado)", async () => {
  const { asaasWebhookAllowed } = await import("../src/asaas");
  const token = "a".repeat(48);
  assert.equal(asaasWebhookAllowed(token, token), true);
  assert.equal(asaasWebhookAllowed("b".repeat(48), token), false);
  assert.equal(asaasWebhookAllowed(undefined, token), false);
  assert.equal(asaasWebhookAllowed(token.slice(1), token), false);
  assert.equal(asaasWebhookAllowed("", ""), false, "sem token salvo: recusa");
});

test("Asaas: mensagem do erro sem vazar a chave", async () => {
  const { asaasError } = await import("../src/asaas");
  assert.match(asaasError({ response: { status: 401, data: { errors: [{ code: "invalid_access_token" }] } } }), /recusou a chave/);
  assert.equal(asaasError({ response: { status: 400, data: { errors: [{ code: "x", description: "CPF inválido" }] } } }), "Asaas: CPF inválido");
  assert.match(asaasError({ response: { status: 503 } }), /não respondeu/);
});

test("Cobrança: com o Asaas, a mensagem leva à tela de assinatura e cita Pix, cartão ou boleto", async () => {
  const { billingMessage } = await import("../src/reminders");
  const text = billingMessage({ owner: "Robson", days: 0, ends: new Date("2026-12-18T09:36:33Z"), posts: 10, priceCents: 3990, link: "https://achadinhos.nexiabr.online/assinatura", methods: "(Pix, cartão ou boleto)" });
  assert.match(text, /1 minutinho \(Pix, cartão ou boleto\)/);
  assert.match(text, /👉 https:\/\/achadinhos\.nexiabr\.online\/assinatura/);
  assert.doesNotMatch(text, /nubank/);
});
