/**
 * Revisão Geral sem internet (29/12/2026): a fila é montada no aparelho com
 * os decks guardados, e o Início guarda sozinho os que faltam. Antes, sem
 * sinal, "Estudar Tudo" não abria.
 *
 * O que não pode acontecer: dizer que zerou sem saber, repetir card já
 * respondido, misturar inglês, ou servir fila velha com internet boa.
 */
import { test, expect } from "@playwright/test";
import { acertarTudo, card, cartoes, dia, linha, NA_HORA, servidor } from "./servidor-simulado.js";

const guardados = (page) => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("estalo_decks_abertos") || "{}")).map(k => k.split(":")[1]).sort());
const estudarTudo = (page) => page.getByRole("button", { name: "Estudar Tudo" }).click();
const opcoes = (page) => page.locator(".quiz-opcao").first();

test("sem internet, sem ter aberto deck nenhum: estuda tudo, zera e envia depois", async ({ page }) => {
  const m = await servidor(page);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  m.modo = "fora";
  await page.goto("/");
  await estudarTudo(page);
  await expect(opcoes(page)).toBeVisible(NA_HORA);
  await expect(page.getByText("Autopilot").first()).toBeVisible(); // ordem do servidor: A antes de I
  await acertarTudo(page, 3);
  await expect(page.locator(".sessao-restante")).toHaveText("Você zerou a revisão de hoje.");
  await page.getByRole("button", { name: "Voltar à Home" }).click();
  await expect(page.getByText(/tudo em dia/i)).toBeVisible();
  m.modo = 0;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => [...m.respostas].sort()).toEqual([100, 101, 110]);
});

test("sinal que não responde: abre na hora", async ({ page }) => {
  const m = await servidor(page);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  m.modo = "mudo";
  await page.goto("/");
  await estudarTudo(page);
  await expect(opcoes(page)).toBeVisible(NA_HORA);
});

test("lotes sem internet: 'Continuar' traz os que faltam, sem repetir", async ({ page }) => {
  const m = await servidor(page);
  m.cards[10] = Array.from({ length: 16 }, (_, i) => card(200 + i));
  await page.goto("/");
  await expect.poll(() => page.evaluate(async () => {
    const c = await caches.open("estalo-deck-dados");
    return (await (await c.match("/offline/u1/deck/10"))?.json())?.cards.length;
  })).toBe(16);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  m.modo = "fora";
  await estudarTudo(page);
  await acertarTudo(page, 15);
  await page.getByRole("button", { name: "Continuar · 2 restantes" }).click();
  await expect(page.locator(".cartao-texto")).toContainText(/Pergunta 21[45]/);
  await acertarTudo(page, 2);
  await expect(page.locator(".sessao-restante")).toHaveText("Você zerou a revisão de hoje.");
});

test("deck que não está no aparelho: estuda o que tem e não diz que zerou", async ({ page }) => {
  const m = await servidor(page);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  await page.evaluate(async () => {
    const a = JSON.parse(localStorage.getItem("estalo_decks_abertos")); delete a["1:10"];
    localStorage.setItem("estalo_decks_abertos", JSON.stringify(a));
    await (await caches.open("estalo-deck-dados")).delete("/offline/u1/deck/10");
  });
  m.modo = "fora";
  await page.goto("/");
  await estudarTudo(page);
  await acertarTudo(page, 1);
  await page.waitForTimeout(500);
  await expect(page.locator(".sessao-restante")).toHaveCount(0);
});

test("sem internet e sem nada guardado: diz o que fazer, não culpa a IA", async ({ page }) => {
  const m = await servidor(page);
  m.modo = "fora";
  await page.evaluate(async () => { localStorage.removeItem("estalo_decks_abertos"); await caches.delete("estalo-deck-dados"); });
  await page.goto("/revisao-global");
  await expect(page.getByText(/ainda não estão guardados neste aparelho/)).toBeVisible();
});

test("dia seguinte sem internet: o que vence hoje aparece, sem 'tudo em dia' de ontem", async ({ page }) => {
  const m = await servidor(page);
  for (const d in m.cards) m.cards[d] = m.cards[d].map(c => ({ ...c, vence_em: dia(1) }));
  await page.goto("/");
  await expect(page.getByText(/tudo em dia/i)).toBeVisible();
  await expect.poll(() => page.evaluate(async (amanha) => {
    const c = await caches.open("estalo-deck-dados");
    const t = await Promise.all([10, 11].map(async d => (await (await c.match(`/offline/u1/deck/${d}`))?.json())?.cards[0].vence_em));
    return t.every(v => v === amanha);
  }, dia(1))).toBe(true);
  m.modo = "fora";
  await page.clock.setFixedTime(Date.now() + 86400000);
  await page.goto("/");
  await expect(page.locator(".hero-revisao-contador")).toHaveText("3");
  await page.clock.resume();
  await estudarTudo(page);
  await expect(opcoes(page)).toBeVisible(NA_HORA);
});

test("estudou em outro aparelho: com internet, a fila é a de agora; inglês fica fora", async ({ page }) => {
  const m = await servidor(page);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  m.cards[11] = [card(110, { repetitions: 2, vence_em: dia(6) })];
  m.decks.push({ ...m.decks[0], id: 13, title: "A English", formato: "vocabulario" });
  m.cards[13] = [card(130)];
  await page.goto("/");
  await expect(page.locator(".hero-revisao-contador").first()).toHaveText("2");
  await estudarTudo(page);
  await acertarTudo(page, 2);
  expect([...m.respostas].sort()).toEqual([100, 101]);
  expect(await guardados(page)).not.toContain("13");
});

test("guardar em segundo plano: uma vez por deck, e deck lento não acende a faixa", async ({ page }) => {
  const m = await servidor(page);
  await expect.poll(() => guardados(page)).toEqual(["10", "11"]);
  m.pedidos = [];
  for (let i = 0; i < 2; i++) { await page.goto("/"); await page.waitForTimeout(2200); }
  expect(m.pedidos.filter(p => p.endsWith("/cards"))).toHaveLength(0);
  m.cards[10].push(card(102));
  await page.route(/\/decks\/10\/cards$/, async r => { await new Promise(x => setTimeout(x, 3500)); return r.fallback(); });
  await page.goto("/");
  await page.waitForTimeout(6500);
  await expect(page.getByText(/Conexão lenta/)).toHaveCount(0);
  await page.goto("/?folder=2");
  await linha(page, "Intune").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(3, NA_HORA);
});
