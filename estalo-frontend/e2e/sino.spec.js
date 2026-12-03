/**
 * Sino de avisos do cabeçalho (desde 02/12/2026).
 *
 * O que estes testes seguram -- as regras que fazem o sino valer a
 * pena olhar (ver components/Sino.jsx):
 *   - o NÚMERO conta só acontecimentos novos; revisões acendem só um ponto;
 *   - abrir marca como lido (avisa o servidor) e o número some, mas os
 *     novos continuam destacados enquanto o painel está aberto;
 *   - cada aviso leva aonde resolve: o podcast pro Ouvir, as revisões pra
 *     Revisão Geral;
 *   - servidor fora do ar não vira erro na tela -- o sino só fica quieto.
 *
 * Não depende do backend: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;
const agora = Date.now();
const NOTIF = {
  revisoes: { total: 12, criticos: 3 },
  itens: [
    { id: 3, tipo: "audio_pronto", deck_id: 423, deck_titulo: "Aula 4.1", criada_em: new Date(agora - 5 * 60e3).toISOString(), lida: false },
    { id: 2, tipo: "audio_falhou", deck_id: 425, deck_titulo: "Aula 4.3", mensagem: "O Google não está deixando gravar agora.", criada_em: new Date(agora - 40 * 60e3).toISOString(), lida: false },
    { id: 1, tipo: "audio_pronto", deck_id: 421, deck_titulo: "Aula 3.6", criada_em: new Date(agora - 26 * 3600e3).toISOString(), lida: true },
  ],
};

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function abrir(page, notif, { sinoFora = false } = {}) {
  const ref = { lidas: 0 };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/notificacoes") return sinoFora ? route.fulfill({ status: 500, body: "{}" }) : json(notif);
    if (p === "/notificacoes/lidas") { ref.lidas += 1; return route.fulfill({ status: 204, body: "" }); }
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev" });
    if (p === "/folders") return json([]);
    // Os decks dos avisos existem: o Ouvir volta pro início se não achar o deck.
    if (p === "/decks") return json([423, 425, 421].map(id => ({
      id, title: `Deck ${id}`, description: null, folder_id: null,
      created_at: "2026-01-01T00:00:00", total_cards: 2, memorization_pct: 0,
    })));
    if (/^\/decks\/\d+\/audio$/.test(p)) return json({ existe: false, gravacao: null });
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    return json({});
  });
  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());
  await page.goto("/");
  return ref;
}

const sino = (page) => page.locator(".sino-botao");

test.describe("Sino de avisos", () => {
  test("o número conta só os avisos novos", async ({ page }) => {
    await abrir(page, NOTIF);
    await expect(page.locator(".sino-contador")).toHaveText("2");
    await expect(sino(page)).toHaveAccessibleName("Avisos (2 novos)");
  });

  test("só revisões acendem um ponto, sem número", async ({ page }) => {
    await abrir(page, { revisoes: { total: 12, criticos: 0 }, itens: [] });
    await expect(page.locator(".sino-ponto")).toBeVisible();
    await expect(page.locator(".sino-contador")).toHaveCount(0);
  });

  test("nada pendente: sino apagado", async ({ page }) => {
    await abrir(page, { revisoes: { total: 0, criticos: 0 }, itens: [] });
    await expect(sino(page)).toBeVisible();
    await expect(page.locator(".sino-ponto, .sino-contador")).toHaveCount(0);
    await sino(page).click();
    await expect(page.locator(".sino-vazio")).toContainText("Tudo em dia");
  });

  test("abrir marca como lido, mas os novos ficam destacados", async ({ page }) => {
    const ref = await abrir(page, NOTIF);
    await sino(page).click();
    await expect(page.locator(".sino-painel")).toBeVisible();
    await expect.poll(() => ref.lidas).toBe(1);
    await expect(page.locator(".sino-contador")).toHaveCount(0);
    await expect(page.locator(".sino-item.novo")).toHaveCount(2);
    await expect(page.locator(".sino-revisoes")).toContainText("12 cards para revisar hoje");
    await expect(page.locator(".sino-revisoes")).toContainText("3 críticos");
  });

  test("abrir sem nada novo não chama o servidor à toa", async ({ page }) => {
    const ref = await abrir(page, { ...NOTIF, itens: [NOTIF.itens[2]] });
    await sino(page).click();
    await expect(page.locator(".sino-painel")).toBeVisible();
    await page.waitForTimeout(300);
    expect(ref.lidas).toBe(0);
  });

  test("o podcast pronto leva pro Ouvir do deck", async ({ page }) => {
    await abrir(page, NOTIF);
    await sino(page).click();
    await page.locator(".sino-item").filter({ hasText: "Aula 4.1" }).click();
    await expect(page).toHaveURL(/\/deck\/423\/ouvir$/);
    // A tela do Ouvir abriu de fato (sem o deck na navegação ela voltava
    // pro início -- o primeiro rascunho do sino caía nisso).
    await expect(page.locator("h1, .topo").filter({ hasText: "Deck 423" }).first()).toBeVisible();
    await expect(page).toHaveURL(/\/deck\/423\/ouvir$/);
  });

  test("o que falhou mostra o motivo e também leva pro Ouvir", async ({ page }) => {
    await abrir(page, NOTIF);
    await sino(page).click();
    const item = page.locator(".sino-item").filter({ hasText: "Aula 4.3" });
    await expect(item).toContainText("Não deu para gravar");
    await expect(item).toContainText("O Google não está deixando gravar agora.");
    await item.click();
    await expect(page).toHaveURL(/\/deck\/425\/ouvir$/);
  });

  test("as revisões levam pra Revisão Geral", async ({ page }) => {
    await abrir(page, NOTIF);
    await sino(page).click();
    await page.locator(".sino-revisoes").click();
    await expect(page).toHaveURL(/\/revisao-global$/);
  });

  test("fecha com Esc e clicando fora", async ({ page }) => {
    await abrir(page, NOTIF);
    await sino(page).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".sino-painel")).toHaveCount(0);
    await sino(page).click();
    await page.mouse.click(10, 500);
    await expect(page.locator(".sino-painel")).toHaveCount(0);
  });

  test("servidor fora não vira erro na tela", async ({ page }) => {
    await abrir(page, NOTIF, { sinoFora: true });
    await expect(sino(page)).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator(".toast-global")).toHaveCount(0);
    await expect(page.locator(".sino-contador, .sino-ponto")).toHaveCount(0);
  });
});

test.describe("Sino no celular", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("abre em tela cheia, com botão de fechar", async ({ page }) => {
    await abrir(page, NOTIF);
    await sino(page).click();
    const caixa = await page.locator(".sino-painel").boundingBox();
    expect(caixa.width).toBeGreaterThanOrEqual(412 - 1);
    await page.getByRole("button", { name: "Fechar avisos" }).click();
    await expect(page.locator(".sino-painel")).toHaveCount(0);
  });
});
