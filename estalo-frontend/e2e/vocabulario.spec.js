/**
 * Vocabulário de inglês (desde 16/12/2026).
 *
 * O que estes testes seguram (ver pages/Vocabulario.jsx):
 *   - criar: só as palavras entram; a IA completa; dá pra corrigir e tirar
 *     antes de salvar, e o que vai pro servidor é o que está na tela;
 *   - revisão: frente com palavra, pronúncia e frase; espaço mostra; os 4
 *     botões mostram em quanto tempo a palavra volta; 1-4 respondem pela
 *     mesma fila das outras telas;
 *   - o deck de palavras abre a revisão própria, não a de sempre.
 *
 * Não depende do backend: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";
import { respostaNoServidor, sessaoDeIngles } from "./sessao-ingles.js";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes|vocabulario)(\/|$)/;
const DECK = {
  id: 77, title: "Inglês — Trabalho", description: null, folder_id: null, formato: "vocabulario",
  created_at: "2026-12-01T00:00:00", total_cards: 2, memorization_pct: 0,
};

const PALAVRAS = [
  {
    card_id: 1, palavra: "pretend", traducao: "fingir", fala: "pri·TÉND", classe: "verbo",
    frase: { en: "Let's **pretend** we're on vacation.", pt: "Vamos fingir que estamos de férias." },
    alerta: "Falso cognato: não é 'pretender'.", combina: ["pretend to be"], nova: true,
  },
  {
    card_id: 2, palavra: "deadline", traducao: "prazo final", fala: "DÉD·lain", classe: "substantivo",
    frase: { en: "The **deadline** is Friday.", pt: "O prazo é sexta." },
    alerta: null, combina: [], nova: true,
  },
];

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function abrir(page, { fila = [...PALAVRAS], gerar = null } = {}) {
  const ref = { respostas: [], gerarPedidos: [], criado: null };
  let sessao = sessaoDeIngles(fila);
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev" });
    if (p === "/folders") return json([]);
    if (p === "/decks") return json([DECK]);
    if (p === "/notificacoes") return json({ revisoes: { total: 0, criticos: 0 }, itens: [] });
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    if (p === `/vocabulario/decks/${DECK.id}/sessao`) return json(sessao);
    const resposta = p.match(/^\/study\/cards\/(\d+)\/answer$/);
    if (resposta) {
      ref.respostas.push({ card: Number(resposta[1]), ...req.postDataJSON() });
      const r = respostaNoServidor(sessao, Number(resposta[1]), req.postDataJSON());
      sessao = r.depois;
      return json(r.corpo);
    }
    if (p === "/vocabulario/gerar") {
      ref.gerarPedidos.push(req.postDataJSON());
      if (gerar === "erro") return json({ detail: "A IA está indisponível agora." }, 503);
      return json({ itens: req.postDataJSON().palavras.map((w) => ({
        palavra: w, traducao: `tradução de ${w}`, fala: "FA·la", classe: "verbo",
        frases: [{ en: `I **${w}** it.`, pt: "Eu faço." }], alerta: null, combina: [],
      })) });
    }
    if (p === "/vocabulario/decks") {
      ref.criado = req.postDataJSON();
      return json({ ...DECK, id: 91, title: ref.criado.titulo, total_cards: ref.criado.itens.length }, 201);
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

async function abrirRevisao(page) {
  await page.goto("/");
  await page.getByText(DECK.title).first().click();
  await expect(page).toHaveURL(/\/deck\/77$/);
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await expect(page).toHaveURL(/\/deck\/77\/vocabulario$/);
}

test("deck de palavras abre a revisão própria, com palavra, pronúncia e frase", async ({ page }) => {
  await abrir(page);
  await abrirRevisao(page);
  await expect(page.locator(".vc-palavra")).toHaveText("pretend");
  await expect(page.locator(".vc-fala")).toContainText("TÉND");
  await expect(page.locator(".vc-fala-forte")).toHaveText("TÉND");
  await expect(page.locator(".vc-frase b")).toHaveText("pretend");
  await expect(page.getByText("2 novas")).toBeVisible();
  // A tradução só aparece depois de pedir.
  await expect(page.getByText("fingir", { exact: true })).toHaveCount(0);
});

test("espaço mostra a resposta com os tempos de cada botão, e a tecla 3 responde Bom", async ({ page }) => {
  const ref = await abrir(page);
  await abrirRevisao(page);
  await expect(page.locator(".vc-palavra")).toHaveText("pretend");
  await page.keyboard.press("Space");
  await expect(page.locator(".vc-traducao")).toHaveText("fingir");
  await expect(page.getByText("Falso cognato: não é 'pretender'.")).toBeVisible();
  const botoes = page.locator(".vc-notas .nota");
  await expect(botoes).toHaveCount(4);
  await expect(botoes.nth(0)).toContainText("1 min");
  await expect(botoes.nth(0)).toContainText("Errei");
  await expect(botoes.nth(1)).toContainText("6 min");
  await expect(botoes.nth(2)).toContainText("10 min");
  await expect(botoes.nth(3)).toContainText("8 dias");

  await page.keyboard.press("3");
  await expect(page.locator(".vc-palavra")).toHaveText("deadline");
  await expect.poll(() => ref.respostas).toHaveLength(1);
  expect(ref.respostas[0]).toMatchObject({ card: 1, quality: 4 });
  // Card novo começa virado pra baixo de novo.
  await expect(page.locator(".vc-traducao")).toHaveCount(0);
});

test("cada botão manda a nota certa e o fim do dia oferece adicionar palavras", async ({ page }) => {
  const ref = await abrir(page);
  await abrirRevisao(page);
  await page.getByRole("button", { name: "Mostrar resposta" }).click();
  await page.locator(".nota-errei").click();
  await expect(page.locator(".vc-palavra")).toHaveText("deadline");
  await page.getByRole("button", { name: "Mostrar resposta" }).click();
  await page.locator(".nota-facil").click();
  // A que errou volta na mesma sessão, até ser aprendida.
  await expect(page.locator(".vc-palavra")).toHaveText("pretend");
  await expect(page.getByText("1 aprendendo")).toBeVisible();
  await page.getByRole("button", { name: "Mostrar resposta" }).click();
  await page.locator(".nota-facil").click();
  await expect(page.getByText("Palavras de hoje feitas!")).toBeVisible();
  await expect.poll(() => ref.respostas.map((r) => r.quality)).toEqual([1, 5, 5]);

  await page.getByRole("button", { name: "+ Adicionar palavras" }).click();
  await expect(page).toHaveURL(/\/vocabulario\/novo$/);
  await expect(page.getByRole("heading", { name: "Adicionar palavras" })).toBeVisible();
});

test("tecla de resposta não faz nada antes de mostrar a resposta", async ({ page }) => {
  const ref = await abrir(page);
  await abrirRevisao(page);
  await expect(page.locator(".vc-palavra")).toHaveText("pretend");
  await page.keyboard.press("4");
  await page.waitForTimeout(300);
  expect(ref.respostas).toHaveLength(0);
});

test("criar deck: a IA completa, dá pra corrigir e tirar, e salva o que está na tela", async ({ page }) => {
  const ref = await abrir(page);
  await page.goto("/");
  await page.getByRole("button", { name: /Novo Deck/ }).first().click();
  await page.getByRole("button", { name: "Montar deck de palavras" }).click();
  await expect(page).toHaveURL(/\/vocabulario\/novo$/);
  // A tela anterior também tem um "Nome do deck": esperar a nova aparecer,
  // senão o preenchimento pode cair no campo da tela que está saindo.
  await expect(page.getByRole("heading", { name: "Que palavras você quer aprender?" })).toBeVisible();

  await page.getByLabel("Nome do deck").fill("Inglês — Reuniões");
  await page.getByLabel("Palavras em inglês").fill("pretend\ndeadline\n\nactually");
  await page.getByRole("button", { name: "Completar com IA (3)" }).click();
  await expect(page.locator(".vc-item")).toHaveCount(3);
  expect(ref.gerarPedidos[0]).toEqual({ palavras: ["pretend", "deadline", "actually"] });

  // Corrige a tradução de "pretend" e tira "deadline".
  const pretend = page.locator(".vc-item").filter({ hasText: "pretend" });
  await pretend.getByRole("button", { name: "Editar" }).click();
  await pretend.getByLabel("Tradução").fill("fingir");
  await pretend.getByRole("button", { name: "Pronto" }).click();
  await page.getByRole("button", { name: "Remover deadline" }).click();
  await expect(page.locator(".vc-item")).toHaveCount(2);

  await page.getByLabel("Palavras novas por dia").selectOption("15");
  await page.getByRole("button", { name: "Criar deck" }).click();
  await expect(page).toHaveURL(/\/deck\/91$/);
  expect(ref.criado.titulo).toBe("Inglês — Reuniões");
  expect(ref.criado.novas_por_dia).toBe(15);
  expect(ref.criado.itens.map((i) => [i.palavra, i.traducao])).toEqual([
    ["pretend", "fingir"], ["actually", "tradução de actually"],
  ]);
});

test("IA fora do ar não apaga as palavras digitadas", async ({ page }) => {
  await abrir(page, { gerar: "erro" });
  await page.goto("/");
  await page.getByRole("button", { name: /Novo Deck/ }).first().click();
  await page.getByRole("button", { name: "Montar deck de palavras" }).click();
  await expect(page.getByRole("heading", { name: "Que palavras você quer aprender?" })).toBeVisible();
  await page.getByLabel("Palavras em inglês").fill("pretend\ndeadline");
  await page.getByRole("button", { name: /Completar com IA/ }).click();
  await expect(page.getByText(/As palavras continuam aqui/)).toBeVisible();
  await expect(page.getByLabel("Palavras em inglês")).toHaveValue("pretend\ndeadline");
});

test("no celular, a revisão cabe na tela e os 4 botões ficam lado a lado", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await abrir(page);
  await abrirRevisao(page);
  await page.getByRole("button", { name: "Mostrar resposta" }).click();
  const largura = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(largura).toBeLessThanOrEqual(375);
  const caixas = await page.locator(".vc-notas .nota").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  expect(new Set(caixas.map(Math.round)).size).toBe(1);
});
