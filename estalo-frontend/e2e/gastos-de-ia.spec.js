/**
 * Painel de gastos de IA (/admin, só administrador). A API é simulada; as
 * contas (períodos, previsão, filtro) são testadas no backend, em
 * tests/test_uso_ia.py.
 */
import { test, expect } from "@playwright/test";

const ADMIN = { id: 1, email: "dono@estalo.dev", created_at: "2026-03-05T14:20:00", is_admin: true };
const EMAILS = ["ana", "bia", "caio", "davi", "elisa", "fabio"].map(n => `${n}@exemplo.com`);
const linha = (chave, nome, custo_usd) =>
  ({ chave: String(chave), nome, chamadas: 1, tokens_entrada: 0, tokens_saida: 0, segundos_audio: 0, custo_usd });

function resposta({ periodo = "mes", pessoa = null, ...resto } = {}) {
  const total = pessoa ? 1 : 4;
  return {
    periodo, de: periodo === "mes_passado" ? "2026-11-01" : "2026-12-01",
    ate: periodo === "mes_passado" ? "2026-11-30" : "2026-12-03",
    medindo_desde: "2026-11-01", dolar_em_reais: 5.5, pessoa, pessoas_ativas: 6, chamadas: 9,
    custo_total_usd: total, custo_de_todos_usd: 4, custo_medio_por_pessoa_usd: 4 / 6,
    previsao_do_mes_usd: periodo === "mes" ? 40 : null,
    por_dia: [["2026-12-01", 1], ["2026-12-02", 2], ["2026-12-03", 1]].map(([dia, custo_usd]) => ({ dia, custo_usd })),
    por_recurso: [], por_modelo: [],
    por_grupo: [linha("v", "Podcast: voz", 3), linha("t", "Tutor: texto", 0.001)],
    por_pessoa: EMAILS.map((e, i) => linha(i + 10, e, (6 - i) / 5)),
    ...resto,
  };
}

async function abrir(page, aoPedir = q => resposta({
  periodo: q.get("periodo"), pessoa: q.get("pessoa") ? EMAILS[q.get("pessoa") - 10] : null,
})) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const token = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
  await page.addInitScript(([t, u]) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify(u));
  }, [token, ADMIN]);
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (!["xhr", "fetch"].includes(req.resourceType()) || !/^\/(auth|admin|notificacoes)(\/|$)/.test(url.pathname)) return route.continue();
    const json = (c, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(c) });
    if (url.pathname === "/auth/me") return json(ADMIN);
    if (url.pathname === "/admin/users") return json([{ user_id: 10, email: EMAILS[0], daily_tokens_consumed: 5, daily_limit: 50000 }]);
    if (url.pathname === "/admin/uso") {
      const c = await aoPedir(url.searchParams);
      return c ? json(c) : json({ detail: "Falhou" }, 500);
    }
    return json({});
  });
  await page.goto("/admin");
}

test.describe("Gastos de IA", () => {
  test("mostra total, previsão e recursos em reais, e a tabela de limites continua", async ({ page }) => {
    await abrir(page);
    await expect(page.locator(".gastos-total")).toHaveText("R$ 22,00");
    await expect(page.getByText("Gasto estimado em dezembro, até hoje")).toBeVisible();
    await expect(page.locator(".gastos-fatos")).toContainText("R$ 220,00previsão para o mês inteiro");
    await expect(page.locator(".gastos-linha").nth(1)).toContainText("menos de R$ 0,01");
    await expect(page.locator(".admin-tabela")).toContainText(EMAILS[0]);
  });

  test("trocar o período pede de novo e muda o texto", async ({ page }) => {
    await abrir(page);
    await page.getByRole("button", { name: "Mês passado" }).click();
    await expect(page.getByText("Gasto estimado em novembro", { exact: true })).toBeVisible();
    await expect(page.locator(".gastos-fatos")).toContainText("6pessoas usaram a IA");
  });

  test("tocar numa pessoa filtra, e dá pra voltar", async ({ page }) => {
    await abrir(page);
    await page.getByRole("button", { name: /bia@exemplo/ }).click();
    await expect(page.locator(".gastos h2.gastos-nome")).toHaveText("bia@exemplo.com");
    await expect(page.locator(".gastos-total")).toHaveText("R$ 5,50");
    await expect(page.locator(".gastos-fatos")).toContainText("25%do gasto de todos");
    await page.getByRole("button", { name: /Ver todo mundo/ }).click();
    await expect(page.locator(".gastos-total")).toHaveText("R$ 22,00");
  });

  test("resposta atrasada do período antigo não sobrescreve a nova", async ({ page }) => {
    let soltar;
    const presa = new Promise(r => { soltar = r; });
    await abrir(page, async q => {
      const periodo = q.get("periodo");
      if (periodo === "7dias") { await presa; return resposta({ periodo, custo_total_usd: 99 }); }
      return resposta({ periodo });
    });
    await expect(page.locator(".gastos-total")).toHaveText("R$ 22,00");
    await page.getByRole("button", { name: "7 dias" }).click();
    await page.getByRole("button", { name: "Mês passado" }).click();
    await expect(page.getByText("Gasto estimado em novembro", { exact: true })).toBeVisible();
    const chegou = page.waitForResponse(r => r.url().includes("periodo=7dias"));
    soltar();
    await chegou;
    await page.waitForTimeout(200);
    await expect(page.locator(".gastos-total")).toHaveText("R$ 22,00");
  });

  test("setas e toque mostram o valor do dia", async ({ page }) => {
    await abrir(page);
    const lido = page.locator(".gastos-cab span");
    await expect(lido).toHaveText("Maior: 2 de dezembro, R$ 11,00");
    await page.locator(".gastos-dias").focus();
    await page.keyboard.press("ArrowRight");
    await expect(lido).toHaveText("1 de dezembro, R$ 5,50");
  });

  test("cinco pessoas de cara, o resto num toque", async ({ page }) => {
    await abrir(page);
    await expect(page.locator("button.gastos-linha")).toHaveCount(5);
    await page.getByRole("button", { name: "Ver todas (6)" }).click();
    await expect(page.locator("button.gastos-linha")).toHaveCount(6);
  });

  test("sem nenhuma medição, explica em vez de mostrar gráfico vazio", async ({ page }) => {
    await abrir(page, () => resposta({
      medindo_desde: null, custo_total_usd: 0, custo_de_todos_usd: 0, custo_medio_por_pessoa_usd: 0,
      previsao_do_mes_usd: null, pessoas_ativas: 0, por_dia: [], por_grupo: [], por_pessoa: [],
    }));
    await expect(page.locator(".gastos-total")).toHaveText("R$ 0,00");
    await expect(page.getByText("Os gastos aparecem aqui assim que alguém usar a IA.")).toBeVisible();
    await expect(page.locator(".gastos-dias")).toHaveCount(0);
  });

  test("falha nos gastos não esconde os limites, e dá pra tentar de novo", async ({ page }) => {
    let falhar = true;
    await abrir(page, () => (falhar ? null : resposta()));
    await expect(page.locator(".gastos [role=alert]")).toBeVisible();
    await expect(page.locator(".admin-tabela")).toBeVisible();
    falhar = false;
    await page.getByRole("button", { name: "Tentar de novo" }).click();
    await expect(page.locator(".gastos-total")).toHaveText("R$ 22,00");
  });

  test("resposta fora do formato vira aviso, não tela quebrada", async ({ page }) => {
    await abrir(page, () => ({}));
    await expect(page.locator(".gastos [role=alert]")).toContainText("formato inesperado");
    await expect(page.locator(".admin-tabela")).toBeVisible();
  });

  test("cabe em 320 px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await abrir(page);
    await expect(page.locator(".gastos-total")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  });
});
