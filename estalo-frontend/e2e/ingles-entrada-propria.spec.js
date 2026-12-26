/**
 * Inglês com entrada própria na tela inicial (pedido de 2026-12-26).
 *
 * A Revisão Geral do Dia é múltipla escolha; os decks de vocabulário têm a
 * revisão deles (revelar, escrever, ouvir). Então:
 *   - o número da Revisão Geral não conta as palavras de inglês;
 *   - o inglês aparece num quadro próprio, com as palavras vencidas, e o
 *     botão abre a revisão de vocabulário do deck;
 *   - com só inglês pendente, o quadro de cima não diz "tudo em dia";
 *   - dentro de uma pasta, vale o mesmo.
 *
 * Não depende do backend: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function inicio(page, { cards, ingles, url = "/" }) {
  const decks = [
    { id: 10, title: "Intune", description: null, folder_id: 2, created_at: "2026-01-01T00:00:00", total_cards: 40, memorization_pct: 60, formato: "padrao" },
    { id: 20, title: "Inglês do dia a dia", description: null, folder_id: 3, created_at: "2026-01-01T00:00:00", total_cards: 120, memorization_pct: 40, formato: "vocabulario" },
  ];
  const st = (c, h) => ({ total_cards: 40, criticos: c, hoje: h, novos: 2, validando: 5, dominados: 20, new_cards: 2, validating: 5, dominated: 20, due_now: c + h });
  const stats = { 10: st(Math.min(2, cards), Math.max(0, cards - 2)), 20: st(0, ingles) };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev", cards_por_sessao: 15 });
    if (p === "/folders") return json([
      { id: 2, name: "MD-102", parent_id: null, depth: 1, color: null, children: [] },
      { id: 3, name: "Inglês", parent_id: null, depth: 1, color: null, children: [] }]);
    if (p === "/decks") return json(decks);
    if (p === "/study/decks/stats") return json(stats);
    if (p === "/study/heatmap-stats") return json({});
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    if (p === "/notificacoes") return json({ itens: [], nao_lidas: 0 });
    return json({});
  });
  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());
  await page.goto(url);
  await expect(page.locator(".hero-revisao").first()).toBeVisible();
}

const ingles = (page) => page.locator(".hero-ingles-item");

test("Revisão Geral conta só os cards comuns; o inglês tem quadro e botão próprios", async ({ page }) => {
  await inicio(page, { cards: 7, ingles: 12 });
  await expect(page.locator(".hero-revisao .hero-revisao-contador")).toHaveText("7");
  await expect(ingles(page)).toHaveCount(1);
  await expect(ingles(page)).toContainText("12 palavras esperando revisão");
  await page.getByRole("button", { name: "Revisar inglês" }).click();
  await expect(page).toHaveURL(/\/deck\/20\/vocabulario/);
});

test("só com inglês pendente, o quadro de cima não diz que está tudo em dia", async ({ page }) => {
  await inicio(page, { cards: 0, ingles: 3 });
  await expect(page.getByText("Cards em dia ✓")).toBeVisible();
  await expect(page.getByText("Falta só o inglês, logo abaixo.")).toBeVisible();
  await expect(page.getByText(/Parabéns/)).toHaveCount(0);
  await expect(ingles(page)).toContainText("3 palavras");
});

test("sem inglês pendente, não aparece quadro de inglês", async ({ page }) => {
  await inicio(page, { cards: 0, ingles: 0 });
  await expect(page.getByText("Parabéns! Está tudo em dia para hoje ✓")).toBeVisible();
  await expect(ingles(page)).toHaveCount(0);
});

test("dentro da pasta, o inglês também fica separado", async ({ page }) => {
  await inicio(page, { cards: 7, ingles: 12, url: "/?folder=3" });
  await expect(page.getByText(/"Inglês" está em dia|Cards em dia/)).toBeVisible();
  await expect(ingles(page)).toContainText("12 palavras");
});
