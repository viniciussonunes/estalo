/**
 * Inglês sem internet (29/12/2026): a sessão inteira fica no aparelho, e a
 * próxima palavra não espera o servidor (ver src/inglesOffline.js).
 *
 *   - basta abrir o Início com internet uma vez: a revisão funciona sem
 *     sinal, inclusive fechando o app no meio, e as respostas sobem depois
 *     com a hora em que foram dadas;
 *   - com sinal fraco, ninguém espera entre uma palavra e outra;
 *   - o que veio de outro aparelho, ou acabou de ser adicionado, entra.
 *
 * A regra em si (qual palavra, quando volta) é de ingles-gabarito.spec.js.
 */
import { test, expect } from "@playwright/test";
import { linha, NA_HORA, servidor } from "./servidor-simulado.js";
import { palavraDaSessao, respostaNoServidor, sessaoDeIngles } from "./sessao-ingles.js";

const PAGINA = "The bottleneck is rarely the code. Latency matters, and nobody likes an outage.";
const palavra = (card_id, nome, extra = {}) => ({
  card_id, palavra: nome, traducao: `tradução de ${nome}`, fala: "FA·la", classe: "substantivo",
  frase: { en: `One **${nome}** here.`, pt: "Uma frase." }, formas: [nome], na_pagina: { [nome]: 10 }, ...extra,
});
const TRES = [palavra(201, "bottleneck"), palavra(202, "latency"), palavra(203, "outage")];

/** Conta com um deck de inglês. Espera o Início guardar tudo por trás. */
async function abrirConta(page, { palavras = TRES, comPagina = false, guardar = true } = {}) {
  const m = await servidor(page, (conta) => {
    conta.decks.push({ id: 20, title: "Inglês técnico", description: null, folder_id: 2, formato: "vocabulario",
      tem_pagina: comPagina, created_at: "2026-01-03T00:00:00", total_cards: palavras.length, memorization_pct: 0 });
    conta.ingles[20] = sessaoDeIngles(palavras, {
      titulo: "Inglês técnico", pagina: comPagina ? { livro: "Redes", texto: PAGINA, total: 100 } : null,
    });
  });
  if (guardar) {
    // Os decks comuns são guardados depois do inglês: com eles, acabou.
    await expect.poll(() => m.pedidos.filter(p => /decks\/(10|11)\/cards$/.test(p)).length, { timeout: 10000 }).toBe(2);
    await page.waitForTimeout(300);
  }
  return m;
}

const naTela = (page) => page.locator(".vc-palavra");
const revisar = (page) => page.getByRole("button", { name: "Revisar inglês" }).click();
async function responder(page, tecla) {
  await expect(naTela(page)).toBeVisible();
  await page.keyboard.press("Space");
  await expect(page.locator(".vc-notas")).toBeVisible();
  await page.keyboard.press(String(tecla));
}

test("sem internet: revisa, fecha o app no meio, continua, e tudo sobe depois", async ({ page }) => {
  const m = await abrirConta(page);
  m.modo = "fora";
  await revisar(page);
  await expect(naTela(page)).toHaveText("bottleneck", NA_HORA);
  await responder(page, 3);
  await expect(naTela(page)).toHaveText("latency", NA_HORA);
  await expect(page.getByText("2 para revisar")).toBeVisible();

  await page.goto("/?folder=2");
  await expect(page.locator(".hero-ingles-item")).toContainText("2 palavras esperando revisão");
  await revisar(page);
  await expect(naTela(page)).toHaveText("latency", NA_HORA);
  await responder(page, 1);
  await expect(naTela(page)).toHaveText("outage", NA_HORA);
  await responder(page, 3);
  // A que errou volta antes de acabar, também sem servidor.
  await expect(naTela(page)).toHaveText("latency", NA_HORA);
  await responder(page, 3);
  await expect(page.getByText("Palavras de hoje feitas!")).toBeVisible(NA_HORA);
  expect(m.respostas).toEqual([]);

  const antes = Date.now();
  m.modo = 0;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => m.corpos.map(c => [c.card, c.quality]), { timeout: 8000 })
    .toEqual([[201, 4], [202, 1], [203, 4], [202, 4]]);
  for (const c of m.corpos) expect(Date.parse(c.respondido_em)).toBeLessThan(antes);
});

test("o Início sem internet para de contar o inglês já feito", async ({ page }) => {
  const m = await abrirConta(page, { palavras: [TRES[0]] });
  await expect(page.locator(".hero-ingles-item")).toContainText("1 palavra esperando revisão");
  m.modo = "fora";
  await revisar(page);
  await responder(page, 3);
  await expect(page.getByText("Palavras de hoje feitas!")).toBeVisible(NA_HORA);
  await page.goto("/?folder=2");
  await expect(linha(page, "Inglês técnico")).toBeVisible();
  await expect(page.locator(".hero-ingles-item")).toHaveCount(0);
});

test("sinal que não responde: abre e troca de palavra na hora", async ({ page }) => {
  const m = await abrirConta(page);
  m.modo = "mudo";
  await revisar(page);
  await expect(naTela(page)).toHaveText("bottleneck", NA_HORA);
  await responder(page, 3);
  await expect(naTela(page)).toHaveText("latency", { timeout: 600 });
  await responder(page, 3);
  await expect(naTela(page)).toHaveText("outage", { timeout: 600 });
});

test("internet lenta: a próxima palavra não espera a resposta subir", async ({ page }) => {
  const m = await abrirConta(page);
  m.modo = 1500;
  await revisar(page);
  await expect(naTela(page)).toHaveText("bottleneck", NA_HORA);
  await responder(page, 3);
  await expect(naTela(page)).toHaveText("latency", { timeout: 600 });
  // A resposta sobe por trás e não traz a palavra de volta.
  await expect.poll(() => m.respostas, { timeout: 8000 }).toEqual([201]);
  await page.waitForTimeout(3500);
  await expect(naTela(page)).toHaveText("latency");
});

test("uma palavra por resposta: cada uma sobe uma vez e nada é baixado entre elas", async ({ page }) => {
  const m = await abrirConta(page);
  await revisar(page);
  await expect(naTela(page)).toHaveText("bottleneck");
  await page.waitForTimeout(500);
  m.pedidos.length = 0;
  for (const proxima of ["latency", "outage"]) {
    await responder(page, 3);
    await expect(naTela(page)).toHaveText(proxima);
  }
  await expect.poll(() => m.respostas).toEqual([201, 202]);
  expect(m.pedidos).toEqual(["POST /study/cards/201/answer", "POST /study/cards/202/answer"]);
});

test("estudou em outro aparelho: palavra vencida que chegou depois aparece no fim da sessão", async ({ page }) => {
  const m = await abrirConta(page, { palavras: [palavra(201, "bottleneck", { aprendida: true })] });
  m.ingles[20] = { ...m.ingles[20], palavras: [...m.ingles[20].palavras, palavraDaSessao(TRES[1])] };
  m.modo = 800;
  await linha(page, "Inglês técnico").locator(".lista-info").click();
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await expect(naTela(page)).toHaveText("latency", { timeout: 6000 });
});

test("estudou tudo em outro aparelho: o Início guarda de novo e não repete", async ({ page }) => {
  const m = await abrirConta(page);
  for (const id of [201, 202]) m.ingles[20] = respostaNoServidor(m.ingles[20], id, { quality: 4 }).depois;
  m.pedidos.length = 0;
  await page.goto("/?folder=2");
  await expect.poll(() => m.pedidos.filter(p => p.endsWith("/20/sessao")).length, { timeout: 8000 }).toBe(1);
  await page.waitForTimeout(300);
  m.modo = "fora";
  await revisar(page);
  await expect(naTela(page)).toHaveText("outage", NA_HORA);
});

test("virou o dia sem internet: a palavra que vencia hoje aparece", async ({ page }) => {
  const m = await abrirConta(page, { palavras: [palavra(201, "bottleneck", { aprendida: true })] });
  await expect(page.locator(".hero-ingles-item")).toHaveCount(0);
  m.modo = "fora";
  await page.clock.install({ time: Date.now() + 6 * 86400000 });
  await page.goto("/?folder=2");
  await expect(page.locator(".hero-ingles-item")).toContainText("1 palavra esperando revisão");
  await revisar(page);
  await expect(naTela(page)).toHaveText("bottleneck", NA_HORA);
});

test("escrever sem internet: o que o aparelho sabe conferir, confere; o resto, a pessoa decide", async ({ page }) => {
  const m = await abrirConta(page, { palavras: [{ ...TRES[0], modo: "escrever" }, { ...TRES[1], modo: "escrever" }] });
  m.modo = "fora";
  await revisar(page);
  const campo = page.getByRole("textbox", { name: "Palavra que falta" });
  await campo.fill("bottleneck");
  await campo.press("Enter");
  await expect(page.locator(".vc-esc-res.certo")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(campo).toHaveValue("");
  await campo.fill("delay");
  await campo.press("Enter");
  await expect(page.locator(".vc-esc-res")).toContainText("Confira você");
  await page.getByRole("button", { name: /Bom/ }).click();
  await expect(page.getByText("Palavras de hoje feitas!")).toBeVisible(NA_HORA);
});

test("ler a página sem internet, já contando a palavra que acabou de aprender", async ({ page }) => {
  const m = await abrirConta(page, { palavras: [palavra(201, "bottleneck", { aprendendo: true })], comPagina: true });
  m.modo = "fora";
  await linha(page, "Inglês técnico").locator(".lista-info").click();
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.locator(".vc-pg-ler-pct")).toContainText("90%", NA_HORA);
  await page.getByRole("button", { name: "← Voltar" }).click();
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await responder(page, 4);
  await expect(page.getByText(/Você já conhece 100% desta página/)).toBeVisible(NA_HORA);
  await page.getByRole("button", { name: "📖 Ler a página" }).click();
  await expect(page.getByText("The bottleneck is rarely the code.")).toBeVisible(NA_HORA);
});

test("nunca abriu com internet: diz o que fazer, e funciona quando ela volta", async ({ page }) => {
  const m = await abrirConta(page, { guardar: false });
  m.modo = "fora";
  await revisar(page);
  await expect(page.getByText(/ainda não está guardado neste aparelho/)).toBeVisible();
  m.modo = 0;
  await page.getByRole("button", { name: "Tentar de novo" }).click();
  await expect(naTela(page)).toHaveText("bottleneck");
});
