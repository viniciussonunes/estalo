/**
 * Cópia primeiro (29/12/2026): a tela abre com o que está no aparelho e se
 * atualiza por trás. Medido antes: com o deck baixado, abrir levava 0,1s SEM
 * internet, 0,9s com ela e 4,4s com sinal que não responde.
 *
 * O que estes testes seguram (ver _lerComCopia em api.js e frescor.js):
 *   - com sinal que NÃO responde, app, pasta, deck e estudo abrem na hora;
 *   - o que mudou no servidor aparece sozinho;
 *   - a cópia não contradiz a pessoa: card respondido não volta a vencer,
 *     item apagado ou renomeado não reaparece como era;
 *   - número de ontem não vira "tudo em dia" hoje.
 *
 * Não depende do backend: o servidor aqui é simulado, com estado.
 */
import { test, expect } from "@playwright/test";
import { acertarTudo, card, cartoes, linha, NA_HORA, servidor, visitar } from "./servidor-simulado.js";

test("sinal que não responde: app, deck e estudo abrem na hora, sem ter baixado nada", async ({ page }) => {
  const m = await servidor(page);
  await visitar(page, "Intune", 2);
  m.modo = "mudo";
  await page.goto("/?folder=2");
  await expect(linha(page, "Intune")).toBeVisible(NA_HORA);
  await expect(linha(page, "Intune").locator(".badge-critico-mini")).toHaveText("2 críticos", NA_HORA);
  await linha(page, "Intune").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(2, NA_HORA);
  await page.getByRole("button", { name: /Revisar|Estudar hoje/ }).click();
  await expect(page.locator(".quiz-opcao").first()).toBeVisible(NA_HORA);
});

test("mudança feita em outro aparelho aparece sozinha, e abrir não pede os cards duas vezes", async ({ page }) => {
  const m = await servidor(page);
  await linha(page, "Intune").getByTitle(/Baixar deck/).click();
  await expect(linha(page, "Intune").getByTitle(/Disponível offline/)).toBeVisible();
  m.cards[10].push(card(102));
  m.decks.push({ ...m.decks[0], id: 12, title: "Defender" });
  m.cards[12] = [card(120)];
  m.modo = 700;
  await linha(page, "Intune").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(2, { timeout: 500 });
  await expect(cartoes(page)).toHaveCount(3);
  m.pedidos = [];
  await page.getByRole("button", { name: "← Voltar" }).click();
  await expect(linha(page, "Intune")).toBeVisible({ timeout: 500 });
  await expect(linha(page, "Defender").locator(".badge-critico-mini")).toHaveText("1 crítico");
  expect(m.pedidos.filter(p => p.endsWith("/cards"))).toHaveLength(0);
});

test("card respondido não volta a vencer, nem com a resposta ainda por enviar", async ({ page }) => {
  const m = await servidor(page);
  await visitar(page, "Intune", 2);
  await linha(page, "Intune").locator(".lista-info").click();
  await page.getByRole("button", { name: /Revisar|Estudar hoje/ }).click();
  await expect(page.locator(".quiz-opcao").first()).toBeVisible();
  m.modo = "fora";
  await acertarTudo(page, 2);
  await page.getByRole("button", { name: /Voltar/ }).last().click();
  await expect(page.getByRole("button", { name: /Revisar \(|Estudar hoje \(/ })).toHaveCount(0);

  // Sem internet, reabrindo do zero: continua contado.
  await page.goto("/?folder=2");
  await expect(linha(page, "Intune")).toBeVisible();
  await expect(linha(page, "Intune").locator(".badge-critico-mini")).toHaveCount(0);
  await expect(linha(page, "Autopilot").locator(".badge-critico-mini")).toHaveText("1 crítico");
  expect(m.respostas).toHaveLength(0);

  // A internet volta devagar: em nenhum instante os 2 críticos reaparecem.
  m.modo = 300;
  await page.evaluate(() => {
    window.__voltou = false;
    new MutationObserver(() => { if (document.body.innerText.includes("2 críticos")) window.__voltou = true; })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(() => m.respostas.length).toBe(2);
  await linha(page, "Intune").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(2);
  await page.getByRole("button", { name: "← Voltar" }).click();
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => window.__voltou)).toBe(false);
  expect([...m.respostas].sort()).toEqual([100, 101]);
});

test("deck renomeado não volta ao nome antigo ao sair e voltar", async ({ page }) => {
  const m = await servidor(page);
  await visitar(page, "Intune", 2);
  m.modo = 300;
  await linha(page, "Intune").getByRole("button", { name: "Renomear deck" }).first().click();
  await page.locator(".lista-nome-input").fill("Intune novo");
  await page.locator(".lista-nome-input").press("Enter");
  await expect(linha(page, "Intune novo")).toBeVisible();
  await linha(page, "Autopilot").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(1);
  await page.getByRole("button", { name: "← Voltar" }).click();
  await expect(page.locator(".lista-deck .lista-nome").first()).toBeVisible();
  expect(await page.locator(".lista-deck .lista-nome").allTextContents()).toContain("Intune novo");
});

test("card apagado não reaparece quando a atualização chega durante o Desfazer", async ({ page }) => {
  const m = await servidor(page);
  await visitar(page, "Intune", 2);
  m.modo = 1200;
  m.cards[10] = m.cards[10].map(c => ({ ...c, explanation: "Mudou no servidor." }));
  await linha(page, "Intune").locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(2, { timeout: 800 });
  await cartoes(page).first().getByRole("button", { name: /Excluir/ }).click();
  await expect(cartoes(page)).toHaveCount(1);
  await page.waitForTimeout(1800);
  await expect(cartoes(page)).toHaveCount(1);
});

test("número de ontem não abre a tela de hoje", async ({ page }) => {
  const m = await servidor(page);
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const r = JSON.parse(localStorage.getItem("estalo_retrato_offline"));
    for (const d of Object.values(r[1].stats)) { d.criticos = 0; d.hoje = 0; d.due_now = 0; }
    r[1].em.stats -= 86400000;
    localStorage.setItem("estalo_retrato_offline", JSON.stringify(r));
  });
  m.modo = 800;
  await page.addInitScript(() => {
    window.__festejou = false;
    new MutationObserver(() => { if (/tudo em dia/i.test(document.body?.innerText ?? "")) window.__festejou = true; })
      .observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Estudar Tudo/ })).toBeVisible();
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => window.__festejou)).toBe(false);
});

test("erro do servidor ao conferir a conta não desloga ninguém", async ({ page }) => {
  await servidor(page);
  for (const resposta of [{ status: 500, body: "{}" }, { status: 200, body: "<html>" }]) {
    await page.route(/\/auth\/me$/, r => r.fulfill({ contentType: "application/json", ...resposta }));
    await page.goto("/?folder=2");
    await page.waitForTimeout(500);
    await expect(linha(page, "Intune")).toBeVisible();
    await page.unroute(/\/auth\/me$/);
  }
});

test("crachá que não vale mais: abre e cai no login", async ({ page }) => {
  await servidor(page);
  await page.route(/\/auth\/me$/, r => r.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ detail: "Crachá inválido ou expirado" }) }));
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});
