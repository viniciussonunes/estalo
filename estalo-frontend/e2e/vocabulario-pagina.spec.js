/**
 * Vocabulário a partir de uma página de livro (desde 16/12/2026).
 *
 * O que estes testes seguram (ver PaginaDoLivro e LerPagina em
 * pages/Vocabulario.jsx):
 *   - colar: a IA escolhe, tudo vem marcado, a pessoa só desmarca; o que vai
 *     pro servidor são as marcadas + o texto da página;
 *   - revisão: a frase do livro mostra de onde veio; o fim da sessão convida
 *     a ler a página com a porcentagem que a pessoa já conhece;
 *   - ler a página: aprendidas e ainda aprendendo sublinhadas diferente,
 *     tocar mostra a tradução.
 *
 * Não depende do backend: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes|vocabulario)(\/|$)/;
const DECK = {
  id: 77, title: "Cap. 3 · pág. 42", description: null, folder_id: 5, formato: "vocabulario",
  tem_pagina: true, created_at: "2026-12-01T00:00:00", total_cards: 3, memorization_pct: 0,
};
const PAGINA = "Every team eventually hits a wall: the database becomes the bottleneck. "
  + "Requests pile up, and someone suggests adding a cache.\n\n"
  + "The first pitfall is stale data. Before you roll out a cache, think about it twice.";

const ITENS = [
  { palavra: "hit a wall", na_pagina: ["hits a wall"], traducao: "chegar a um limite", fala: "HIT a UÓL", classe: "expressão",
    trecho: { en: "Every team eventually **hits a wall**.", pt: "Todo time chega a um limite." } },
  { palavra: "bottleneck", na_pagina: ["bottleneck"], traducao: "gargalo", fala: "BÓ·tol·nek", classe: "substantivo",
    trecho: { en: "…the database becomes the **bottleneck**.", pt: "…o banco vira o gargalo." } },
  { palavra: "stale", na_pagina: ["stale"], traducao: "desatualizado", fala: "STÉIL", classe: "adjetivo",
    trecho: { en: "The first pitfall is **stale** data.", pt: "O primeiro perigo são dados desatualizados." } },
].map((i) => ({ ...i, frases: [i.trecho, { en: `New **${i.palavra}**.`, pt: "Nova." }], alerta: null, combina: [] }));

const PITFALL = {
  palavra: "pitfall", na_pagina: ["pitfall"], traducao: "armadilha", fala: "PÍT·fól", classe: "substantivo",
  trecho: { en: "The first **pitfall** is stale data.", pt: "A primeira armadilha são dados desatualizados." },
  frases: [{ en: "The first **pitfall** is stale data.", pt: "A primeira armadilha são dados desatualizados." }],
  alerta: null, combina: [],
};

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function abrir(page, { analise = "ok", fila = null, explicar = "ok", tudoAprendido = false, leituraMs = 0, respostaExplicar = null, palavrasMs = 0 } = {}) {
  const ref = { analisar: [], criado: null, respostas: [], explicar: [], adicionadas: [] };
  const cartas = fila ?? [{
    card_id: 1, palavra: "stale", traducao: "desatualizado", fala: "STÉIL", classe: "adjetivo",
    frase: ITENS[2].trecho, alerta: null, combina: [], nova: true, do_livro: true,
  }];
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev" });
    if (p === "/folders") return json([{ id: 5, name: "Caching na prática", parent_id: null }]);
    if (p === "/decks") return json([DECK]);
    if (p === "/notificacoes") return json({ revisoes: { total: 0, criticos: 0 }, itens: [] });
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    if (p === "/vocabulario/pagina") {
      ref.analisar.push(req.postDataJSON());
      if (analise === "erro") return json({ detail: "A IA está indisponível agora." }, 503);
      return json({ itens: ITENS, total_palavras: 40, conhece_pct: 88, ja_estuda: ["trade-off", "overhead"] });
    }
    if (p === "/vocabulario/decks") {
      ref.criado = req.postDataJSON();
      return json({ ...DECK, id: 91, title: ref.criado.titulo }, 201);
    }
    if (p === `/vocabulario/decks/${DECK.id}/proximo`) {
      const contadores = { novas: cartas.length, aprendendo: 0, revisar: 0 };
      const pagina = { livro: "Caching na prática", conhece_pct: cartas.length ? 88 : 96 };
      if (!cartas.length) return json({ concluido: true, motivo: "sem_cards", contadores, pagina });
      return json({ concluido: false, card: cartas[0], previsao: { 1: 60, 2: 360, 3: 600, 4: 777600 }, contadores, pagina });
    }
    if (p.match(/^\/study\/cards\/\d+\/answer$/)) {
      ref.respostas.push(req.postDataJSON());
      cartas.shift();
      return json({ card_id: 1, interval: 0, ease_factor: 2.5, repetitions: 0, next_due: "2026-12-16T15:10:00", status: "novo" });
    }
    if (p === `/vocabulario/decks/${DECK.id}/explicar`) {
      ref.explicar.push(req.postDataJSON());
      if (explicar === "erro") return json({ detail: "A IA está indisponível agora." }, 503);
      if (respostaExplicar) return json(respostaExplicar(req.postDataJSON()));
      return json(PITFALL);
    }
    if (p === `/vocabulario/decks/${DECK.id}/palavras`) {
      if (palavrasMs) await new Promise((r) => setTimeout(r, palavrasMs));
      ref.adicionadas.push(...req.postDataJSON().itens);
      ref.hoje = req.postDataJSON().hoje;
      return json({ adicionadas: 1, repetidas: 0 });
    }
    if (p === `/vocabulario/decks/${DECK.id}/leitura`) {
      if (leituraMs) await new Promise((r) => setTimeout(r, leituraMs));
      const palavras = [
        { palavra: "hit a wall", traducao: "chegar a um limite", fala: "HIT a UÓL", formas: ["hits a wall"], estado: "aprendida" },
        { palavra: "bottleneck", traducao: "gargalo", fala: "BÓ·tol·nek", formas: ["bottleneck"], estado: "aprendida" },
        { palavra: "stale", traducao: "desatualizado", fala: "STÉIL", formas: ["stale"], estado: tudoAprendido ? "aprendida" : "aprendendo" },
        ...ref.adicionadas.map((i) => ({ palavra: i.palavra, traducao: i.traducao, fala: i.fala, formas: i.na_pagina, estado: "nova" })),
      ];
      return json({
        titulo: DECK.title, livro: "Caching na prática", texto: PAGINA,
        conhece_pct: tudoAprendido ? 100 : 96 - 3 * ref.adicionadas.length,
        aprendidas: palavras.filter((x) => x.estado === "aprendida").length, palavras,
      });
    }
    return json({});
  });
  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());
  return ref;
}

// Caminho de quem estuda um livro: entra na pasta do livro e cria o deck lá.
async function abrirColar(page) {
  await page.goto("/");
  await page.locator("text=Caching na prática >> visible=true").first().click();
  await page.getByRole("button", { name: /Novo Deck/ }).first().click();
  await page.getByRole("button", { name: "Montar deck de palavras" }).click();
  await expect(page.getByRole("heading", { name: "Que palavras você quer aprender?" })).toBeVisible();
  await page.getByRole("tab", { name: "Colar uma página" }).click();
  await expect(page.getByLabel("Página do livro")).toBeVisible();
}

async function abrirDeck(page) {
  await page.goto("/");
  await page.locator("text=Caching na prática >> visible=true").first().click();
  await page.getByText(DECK.title).first().click();
  await expect(page).toHaveURL(/\/deck\/77$/);
}

test("colar uma página: a IA escolhe, tudo vem marcado, e salva as marcadas com o texto", async ({ page }) => {
  const ref = await abrir(page);
  await abrirColar(page);
  await page.getByLabel("Nome do deck").fill("Cap. 3 · pág. 42");
  await page.getByLabel("Página do livro").fill(PAGINA);
  await page.getByRole("button", { name: "Escolher palavras com IA" }).click();

  await expect(page.getByText("Para ler esta página com fluidez:")).toContainText("3 palavras");
  await expect(page.getByText("Você já conhece ~88%")).toBeVisible();
  await expect(page.locator(".vc-pg-pulou code")).toHaveText(["trade-off", "overhead"]);
  expect(ref.analisar[0]).toEqual({ texto: PAGINA });

  const caixas = page.locator(".vc-pg-check");
  await expect(caixas).toHaveCount(3);
  for (let i = 0; i < 3; i++) await expect(caixas.nth(i)).toBeChecked();
  await expect(page.locator(".vc-pg-trecho b").first()).toHaveText("hits a wall");

  await page.getByLabel("Aprender bottleneck").uncheck();
  await page.getByRole("button", { name: "Criar deck com 2" }).click();
  await expect(page).toHaveURL(/\/deck\/91$/);
  expect(ref.criado.itens.map((i) => i.palavra)).toEqual(["hit a wall", "stale"]);
  expect(ref.criado.pagina_texto).toBe(PAGINA);
  expect(ref.criado.folder_id).toBe(5);   // fica na pasta do livro
  expect(ref.criado.itens[0].trecho.en).toContain("**hits a wall**");
});

test("página curta não chama a IA e página longa demais avisa", async ({ page }) => {
  const ref = await abrir(page);
  await abrirColar(page);
  const botao = page.getByRole("button", { name: "Escolher palavras com IA" });
  await page.getByLabel("Página do livro").fill("Only a few words here.");
  await expect(botao).toBeDisabled();
  await page.getByLabel("Página do livro").fill("word ".repeat(1700));
  await expect(page.getByText("Texto longo demais: cole uma página por vez.")).toBeVisible();
  await expect(botao).toBeDisabled();
  expect(ref.analisar).toHaveLength(0);
});

test("IA fora do ar não apaga a página colada", async ({ page }) => {
  await abrir(page, { analise: "erro" });
  await abrirColar(page);
  await page.getByLabel("Página do livro").fill(PAGINA);
  await page.getByRole("button", { name: "Escolher palavras com IA" }).click();
  await expect(page.getByText(/O texto continua aqui/)).toBeVisible();
  await expect(page.getByLabel("Página do livro")).toHaveValue(PAGINA);
});

test("deck de página: a revisão mostra a origem e o fim convida a ler", async ({ page }) => {
  await abrir(page);
  await abrirDeck(page);
  // No deck de página, o botão secundário é ler (não "+ Palavras").
  await expect(page.getByRole("button", { name: "📖 Ler a página" })).toBeVisible();
  await expect(page.getByRole("button", { name: "+ Palavras" })).toHaveCount(0);

  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await expect(page.locator(".vc-origem")).toHaveText("📖 Caching na prática · Cap. 3 · pág. 42");
  await page.keyboard.press("Space");
  await page.keyboard.press("4");
  await expect(page.getByText("Palavras de hoje feitas!")).toBeVisible();
  await expect(page.getByText(/Você já conhece 96% desta página/)).toBeVisible();
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page).toHaveURL(/\/deck\/77\/ler$/);
});

test("ler a página: sublinha o que já sabe e o que falta, e tocar mostra a tradução", async ({ page }) => {
  await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.locator(".vc-pg-ler-titulo")).toHaveText("Faltam 1 palavra para ler esta página com fluidez");
  await expect(page.locator(".vc-pg-ler-pct")).toHaveText("96% do texto você já entende · 2 de 3 aprendidas");
  await expect(page.locator(".vc-pg-texto-ler p")).toHaveCount(2);   // parágrafos preservados

  await expect(page.locator(".vc-pg-palavra.sabida")).toHaveText(["hits a wall", "bottleneck"]);
  await expect(page.locator(".vc-pg-palavra.falta")).toHaveText(["stale"]);
  // Palavra que não foi estudada não fica sublinhada (mas dá pra tocar).
  await expect(page.locator(".vc-pg-palavra", { hasText: "pitfall" })).toHaveCount(0);
  await expect(page.locator(".vc-pg-livre", { hasText: "pitfall" })).toHaveCount(1);

  await page.locator(".vc-pg-palavra", { hasText: "stale" }).click();
  const dica = page.getByRole("dialog", { name: "stale" });
  await expect(dica).toContainText("desatualizado");
  await expect(dica).toContainText("STÉIL");
  await page.keyboard.press("Escape");
  await expect(dica).toHaveCount(0);
});

test("no celular, colar e ler a página cabem na tela", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await abrir(page);
  await abrirColar(page);
  await page.getByLabel("Nome do deck").fill("Cap. 3 · pág. 42");
  await page.getByLabel("Página do livro").fill(PAGINA);
  await page.getByRole("button", { name: "Escolher palavras com IA" }).click();
  await expect(page.locator(".vc-pg-check")).toHaveCount(3);
  const largura = () => page.evaluate(() => document.documentElement.scrollWidth);
  expect(await largura()).toBeLessThanOrEqual(375);

  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-palavra", { hasText: "stale" }).click();
  const caixa = await page.getByRole("dialog", { name: "stale" }).boundingBox();
  expect(caixa.x).toBeGreaterThanOrEqual(0);
  expect(caixa.x + caixa.width).toBeLessThanOrEqual(375);
  expect(await largura()).toBeLessThanOrEqual(375);
});

test("ler a página: tocar numa palavra fora do deck explica e adiciona", async ({ page }) => {
  const ref = await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.locator(".vc-pg-ler-titulo")).toContainText("Faltam 1 palavra");

  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  const dica = page.getByRole("dialog", { name: "pitfall" });
  await expect(dica).toContainText("armadilha");
  await expect(dica).toContainText("PÍT·fól");
  expect(ref.explicar).toEqual([{ palavra: "pitfall" }]);

  await dica.getByRole("button", { name: "Não sei esta · adicionar ao deck" }).click();
  await expect(dica).toContainText("Já pode estudar hoje");
  expect(ref.adicionadas.map((i) => i.palavra)).toEqual(["pitfall"]);
  expect(ref.hoje).toBe(true);
  expect(ref.adicionadas[0].trecho.en).toBe("The first **pitfall** is stale data.");
  // A leitura recarregou: agora ela é do deck, tracejada, e o topo conta.
  await expect(page.locator(".vc-pg-palavra.falta")).toHaveText(["pitfall", "stale"]);
  await expect(page.locator(".vc-pg-ler-titulo")).toContainText("Faltam 2 palavras");
  await expect(page.locator(".vc-pg-ler-pct")).toContainText("93%");

  // Tocar de novo noutra palavra solta e depois voltar não chama a IA à toa.
  await page.keyboard.press("Escape");
  await expect(dica).toHaveCount(0);
});

test("ler a página: IA fora do ar ao tocar avisa sem travar", async ({ page }) => {
  await abrir(page, { explicar: "erro" });
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  const dica = page.getByRole("dialog", { name: "pitfall" });
  await expect(dica).toContainText("A IA está indisponível agora.");
  await expect(dica.getByRole("button", { name: /adicionar ao deck/ })).toHaveCount(0);
});

test("ler a página: com tudo aprendido o topo diz que a página está pronta", async ({ page }) => {
  await abrir(page, { tudoAprendido: true });
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.locator(".vc-pg-ler-titulo")).toHaveText("Página pronta. As 3 palavras do deck estão aprendidas.");
  await expect(page.locator(".vc-pg-palavra.falta")).toHaveCount(0);
});

test("colar texto de PDF junta as palavras partidas e dá pra desfazer", async ({ page }) => {
  const ref = await abrir(page);
  await abrirColar(page);
  await page.getByLabel("Nome do deck").fill("Cap. 3 · pág. 42");
  const sujo = "Every team eventually hits a wall: the database becomes the bottle- neck. Requests "
    + "pile up, and some-\none suggests adding a cache. That trade-off is pre- and post-processing work.\n\n"
    + "The first pitfall is stale data. Before you roll out a cache, think about it twice.";
  const campo = page.getByLabel("Página do livro");
  await campo.focus();
  await campo.evaluate((el, texto) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", texto);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, sujo);

  const limpo = await campo.inputValue();
  expect(limpo).toContain("the bottleneck. Requests");
  expect(limpo).toContain("and someone suggests");
  expect(limpo).toContain("That trade-off is pre- and post-processing");   // hífen de verdade fica
  const aviso = page.getByRole("status").filter({ hasText: "Arrumei o texto que veio do PDF" });
  await expect(aviso).toContainText("juntei 2 palavras");
  await expect(aviso).toContainText("bottle- neck → bottleneck");

  await aviso.getByRole("button", { name: "Desfazer" }).click();
  expect(await campo.inputValue()).toBe(sujo);
  await expect(aviso).toHaveCount(0);

  // Colar de novo e seguir: a IA recebe o texto arrumado.
  await campo.fill("");
  await campo.evaluate((el, texto) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", texto);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, sujo);
  await page.getByRole("button", { name: "Escolher palavras com IA" }).click();
  await expect(page.locator(".vc-pg-check")).toHaveCount(3);
  expect(ref.analisar[0].texto).toContain("the bottleneck.");
});

test("ler a página: palavra já explicada não chama a IA de novo, nem depois de sair da tela", async ({ page }) => {
  const ref = await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  expect(ref.explicar).toHaveLength(1);

  // Sai da tela e volta: a explicação ficou guardada no aparelho.
  await page.getByRole("button", { name: /Voltar/ }).first().click();
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  expect(ref.explicar).toHaveLength(1);

  // E funciona sem internet.
  await page.keyboard.press("Escape");
  await page.context().setOffline(true);
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  await page.context().setOffline(false);
});

test("revisão: tocar numa palavra da frase abre o balão em cima dela e adiciona", async ({ page }) => {
  const ref = await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await expect(page.locator(".vc-toque-dica")).toBeVisible();
  // A palavra estudada não é tocável (entregaria a resposta).
  await expect(page.locator(".vc-frase .vc-pg-livre", { hasText: /^stale$/ })).toHaveCount(0);

  const palavra = page.locator(".vc-frase .vc-pg-livre", { hasText: /^pitfall$/ });
  await palavra.click();
  const balao = page.getByRole("dialog", { name: "pitfall" });
  await expect(balao).toContainText("armadilha");
  expect(ref.explicar).toEqual([{ palavra: "pitfall", frase: "The first pitfall is stale data." }]);
  // O balão fica logo acima da palavra.
  const b = await balao.boundingBox();
  const w = await palavra.boundingBox();
  expect(b.y + b.height).toBeLessThanOrEqual(w.y);
  expect(w.y - (b.y + b.height)).toBeLessThan(20);

  await balao.getByRole("button", { name: "+ Não sei esta · adicionar" }).click();
  await expect(balao).toContainText("é uma das próximas de hoje");
  expect(ref.adicionadas.map((i) => i.palavra)).toEqual(["pitfall"]);
  expect(ref.hoje).toBe(true);

  // Tocar fora fecha; o card segue normal (espaço mostra, botões visíveis).
  await page.locator(".vc-palavra").click();
  await expect(balao).toHaveCount(0);
  await page.keyboard.press("Space");
  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^first$/ }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Fácil/ })).toBeInViewport();
});

test("revisão: IA fora do ar no toque avisa no balão e não trava o card", async ({ page }) => {
  await abrir(page, { explicar: "erro" });
  await abrirDeck(page);
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^pitfall$/ }).click();
  await expect(page.locator(".vc-balao")).toContainText("A IA está indisponível agora.");
  await expect(page.locator(".vc-balao-add")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".vc-balao")).toHaveCount(0);
  await page.getByRole("button", { name: "Mostrar resposta" }).click();
  await expect(page.getByRole("button", { name: /Bom/ })).toBeVisible();
});

// Voz falsa: guarda o que seria falado; window.__fim() termina a fala atual.
async function vozFalsa(page) {
  await page.addInitScript(() => {
    window.__falas = [];
    const s = window.speechSynthesis;
    s.speak = (u) => { window.__falas.push({ texto: u.text, taxa: u.rate }); window.__atual = u; };
    s.cancel = () => {};
    s.getVoices = () => [];
    window.__fim = () => window.__atual?.onend?.();
  });
}
const falas = (page) => page.evaluate(() => window.__falas);

test("ler a página em voz alta: frase a frase, com a frase lida destacada", async ({ page }) => {
  await vozFalsa(page);
  await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  const player = page.getByRole("region", { name: "Ouvir a página" });
  await expect(player).toContainText("Ouvir a página");

  await player.getByRole("button", { name: "Ouvir a página" }).click();
  await expect(player).toContainText("Frase 1 de 4");
  await expect(page.locator(".vc-pg-frase.agora")).toHaveText("Every team eventually hits a wall: the database becomes the bottleneck.");
  await page.evaluate(() => window.__fim());
  await expect(player).toContainText("Frase 2 de 4");
  expect((await falas(page)).map((f) => f.texto)).toEqual([
    "Every team eventually hits a wall: the database becomes the bottleneck.",
    "Requests pile up, and someone suggests adding a cache.",
  ]);

  // Velocidade recomeça a frase atual mais devagar; pausar não avança.
  await player.getByRole("button", { name: "0,75x" }).click();
  expect((await falas(page)).at(-1)).toMatchObject({ texto: "Requests pile up, and someone suggests adding a cache." });
  expect((await falas(page)).at(-1).taxa).toBeLessThan(0.75);
  await player.getByRole("button", { name: "Pausar" }).click();
  await page.evaluate(() => window.__fim());
  await expect(player).toContainText("Frase 2 de 4");

  // Próxima frase parado só move o marcador; play fala de lá. Fim da página.
  await player.getByRole("button", { name: "Próxima frase" }).click();
  await player.getByRole("button", { name: "Ouvir a página" }).click();
  expect((await falas(page)).at(-1).texto).toBe("The first pitfall is stale data.");
  await page.evaluate(() => window.__fim());
  await page.evaluate(() => window.__fim());
  await expect(player).toContainText("Página lida. Ouvir de novo?");
  await expect(page.locator(".vc-pg-frase.agora")).toHaveCount(0);

  // A velocidade escolhida fica guardada no aparelho.
  await page.reload();
  await expect(page.getByRole("button", { name: "0,75x" })).toHaveAttribute("aria-pressed", "true");
});

test("ler em voz alta: tocar numa palavra pausa e oferece ouvir desta frase", async ({ page }) => {
  await vozFalsa(page);
  await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  const player = page.getByRole("region", { name: "Ouvir a página" });
  await player.getByRole("button", { name: "Ouvir a página" }).click();

  await page.locator(".vc-pg-palavra", { hasText: "stale" }).click();
  const dica = page.getByRole("dialog", { name: "stale" });
  await expect(dica).toContainText("desatualizado");
  await expect(player.getByRole("button", { name: "Ouvir a página" })).toBeVisible();   // pausou
  // O painel da palavra fica acima do player, sem cobrir os botões.
  const d = await dica.boundingBox();
  const p = await player.boundingBox();
  expect(d.y + d.height).toBeLessThanOrEqual(p.y);

  // A palavra tocada é falada na hora (a leitura pausou antes).
  expect((await falas(page)).at(-1).texto).toBe("stale");

  await dica.getByRole("button", { name: "▶ Ouvir desta frase" }).click();
  await expect(dica).toHaveCount(0);
  await expect(player).toContainText("Frase 3 de 4");
  expect((await falas(page)).at(-1).texto).toBe("The first pitfall is stale data.");
});


test("tocar numa palavra fala ela em voz alta, na revisão e na página", async ({ page }) => {
  await vozFalsa(page);
  await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^pitfall$/ }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  expect((await falas(page)).map((f) => f.texto)).toEqual(["pitfall"]);
  // Tocar de novo fecha o balão, sem falar outra vez.
  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^pitfall$/ }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toHaveCount(0);
  expect((await falas(page)).length).toBe(1);

  await page.getByRole("button", { name: /Voltar/ }).first().click();
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  // Palavra do deck fala a forma do texto ("hits a wall"), solta fala ela mesma.
  await page.locator(".vc-pg-palavra", { hasText: "hits a wall" }).click();
  expect((await falas(page)).at(-1).texto).toBe("hits a wall");
  await page.locator(".vc-pg-livre", { hasText: /^suggests$/ }).click();
  expect((await falas(page)).at(-1).texto).toBe("suggests");
});

test("rede lenta não impede tocar numa palavra: só a queda de verdade", async ({ page }) => {
  // A página demora 3,2s: passa do limite e o app entra em "conexão lenta".
  const ref = await abrir(page, { leituraMs: 3200 });
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.getByText("Conexão lenta")).toBeVisible({ timeout: 8000 });
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  expect(ref.explicar).toEqual([{ palavra: "pitfall" }]);
});

test("explicação guardada sem pronúncia é pedida de novo quando há internet", async ({ page }) => {
  const ref = await abrir(page);
  await page.evaluate((item) => localStorage.setItem("estalo_explicadas",
    JSON.stringify([{ k: "1:77:pitfall", item: { ...item, fala: "" } }])), PITFALL);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("PÍT·fól");
  expect(ref.explicar).toHaveLength(1);
});

// Dicionário global: a 1ª resposta vem guardada ("dicionario"); pedir outro
// sentido vai à IA com outro_sentido.
const DO_DICIONARIO = {
  ...PITFALL, trecho: null, frases: PITFALL.frases.slice(0, 1), origem: "dicionario",
  traducao: "cova", trecho_pendente: "The first **pitfall** is stale data.",
};
const respostaDicionario = (corpo) => (corpo.outro_sentido ? { ...PITFALL, origem: "outro_sentido" } : DO_DICIONARIO);

test("dicionário: resposta guardada vem sem selo e dá pra pedir o sentido desta frase", async ({ page }) => {
  const ref = await abrir(page, { respostaExplicar: respostaDicionario });
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  const dica = page.getByRole("dialog", { name: "pitfall" });
  await expect(dica).toContainText("cova");
  await expect(dica.locator(".vc-selo-origem")).toHaveCount(0);   // selo do dicionário escondido

  await dica.getByRole("button", { name: "Não é esse sentido aqui" }).click();
  await expect(dica).toContainText("armadilha");
  await expect(dica.locator(".vc-selo-origem")).toHaveText("Sentido desta frase");
  await expect(dica.getByRole("button", { name: "Não é esse sentido aqui" })).toHaveCount(0);
  expect(ref.explicar).toEqual([{ palavra: "pitfall" }, { palavra: "pitfall", outro_sentido: true }]);

  // O sentido novo é o que fica guardado no aparelho.
  await page.keyboard.press("Escape");
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  await expect(page.getByRole("dialog", { name: "pitfall" })).toContainText("armadilha");
  expect(ref.explicar).toHaveLength(2);
});

test("dicionário: adicionar avisa que está traduzindo a frase do livro", async ({ page }) => {
  const ref = await abrir(page, { respostaExplicar: respostaDicionario, palavrasMs: 800 });
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await page.locator(".vc-pg-livre", { hasText: "pitfall" }).click();
  const dica = page.getByRole("dialog", { name: "pitfall" });
  await dica.getByRole("button", { name: "Não sei esta · adicionar ao deck" }).click();
  await expect(dica.getByRole("button", { name: "Traduzindo a frase do livro…" })).toBeVisible();
  await expect(dica).toContainText("Já pode estudar hoje");
  expect(ref.adicionadas[0].trecho_pendente).toBe("The first **pitfall** is stale data.");
});

test("dicionário: na revisão, palavra que muda de sentido mostra o selo e o balão pede outro sentido", async ({ page }) => {
  const ref = await abrir(page, {
    respostaExplicar: (corpo) => (corpo.outro_sentido ? { ...PITFALL, origem: "outro_sentido" }
      : corpo.palavra === "data" ? { ...PITFALL, palavra: "data", traducao: "dados", origem: "contexto" } : DO_DICIONARIO),
  });
  await abrirDeck(page);
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^data$/ }).click();
  const balaoData = page.getByRole("dialog", { name: "data" });
  await expect(balaoData.locator(".vc-selo-origem")).toHaveText("Traduzido para esta frase");
  await expect(balaoData.getByRole("button", { name: "Não é esse sentido aqui" })).toHaveCount(0);

  await page.locator(".vc-frase .vc-pg-livre", { hasText: /^pitfall$/ }).click();
  const balao = page.getByRole("dialog", { name: "pitfall" });
  await expect(balao).toContainText("cova");
  await balao.getByRole("button", { name: "Não é esse sentido aqui" }).click();
  await expect(balao).toContainText("armadilha");
  expect(ref.explicar.at(-1)).toEqual({ palavra: "pitfall", frase: "The first pitfall is stale data.", outro_sentido: true });
});

test("ler a página: expressão do deck que quebra de linha fica no fluxo do texto", async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 760 });
  await abrir(page);
  await abrirDeck(page);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  const expr = page.locator(".vc-pg-palavra", { hasText: "hits a wall" });
  await expect(expr).toBeVisible();
  expect(await expr.evaluate((el) => getComputedStyle(el).display)).toBe("inline");
  // Começa na mesma linha de "Every team eventually", não num bloco à parte.
  const { esq, parEsq } = await expr.evaluate((el) => ({
    esq: el.getClientRects()[0].left, parEsq: el.closest("p").getBoundingClientRect().left,
  }));
  expect(esq - parEsq).toBeGreaterThan(40);
});

test("no celular, o tocador da página cabe inteiro na tela", async ({ page }) => {
  await vozFalsa(page);
  for (const width of [340, 384]) {
    await page.setViewportSize({ width, height: 760 });
    await abrir(page);
    await abrirDeck(page);
    await page.getByRole("button", { name: "📖 Ler a página" }).click();
    const player = page.getByRole("region", { name: "Ouvir a página" });
    for (const alvo of [player.getByRole("button", { name: "1x", exact: true }), player.locator(".vc-pg-player-prog")]) {
      const c = await alvo.boundingBox();
      expect(c.x + c.width).toBeLessThanOrEqual(width - 12);
    }
    // O texto do meio não pode ser cortado nem vazar pra baixo da velocidade.
    expect(await player.locator(".vc-pg-player-pos").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.FOTO) await page.screenshot({ path: `${process.env.FOTO}/tocador-${width}.png` });
  }
});
