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
import { tokenFalso } from "./auditoria-layout.js";

const API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;
const dia = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const card = (id, extra = {}) => ({ id, front: `Pergunta ${id}`, back: `CERTA ${id}`, source: "ai", repetitions: 1, vence_em: dia(-1),
  options: ["errada A", "errada B", "errada C"], explanation: "Porque sim.", ...extra });

function numeros(cards) {
  const s = { total_cards: cards.length, novos: 0, validando: 0, dominados: 0, criticos: 0, hoje: 0, due_now: 0 };
  for (const c of cards) {
    if (!c.repetitions) s.novos++; else if (c.repetitions === 1) s.validando++; else s.dominados++;
    if (c.vence_em && c.vence_em < dia(0)) s.criticos++; else if (c.vence_em === dia(0)) s.hoje++;
  }
  return { ...s, due_now: s.criticos + s.hoje, new_cards: s.novos, validating: s.validando, dominated: s.dominados };
}

/** modo: 0 = na hora; N = N ms por chamada; "mudo" = nunca responde; "fora". */
async function servidor(page) {
  const m = { modo: 0, pedidos: [], respostas: [],
    pastas: [{ id: 2, name: "MD-102", parent_id: null, depth: 1, color: null, children: [] }],
    decks: [{ id: 10, title: "Intune", description: null, folder_id: 2, created_at: "2026-01-01T00:00:00", total_cards: 2, memorization_pct: 0 },
      { id: 11, title: "Autopilot", description: null, folder_id: 2, created_at: "2026-01-02T00:00:00", total_cards: 1, memorization_pct: 0 }],
    cards: { 10: [card(100), card(101)], 11: [card(110)] } };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname, met = req.method();
    if (!["xhr", "fetch"].includes(req.resourceType()) || !API.test(p)) return route.continue();
    m.pedidos.push(`${met} ${p}`);
    if (m.modo === "fora") return route.abort("internetdisconnected");
    if (m.modo === "mudo") return undefined;
    // O retrato é tirado na CHEGADA do pedido, como num banco de verdade.
    let corpo = {}, status = 200, x;
    if (p === "/auth/me") corpo = { id: 1, email: "estudante@estalo.dev" };
    else if (p === "/folders") corpo = m.pastas;
    else if (p === "/decks") corpo = m.decks;
    else if (p === "/study/decks/stats") corpo = Object.fromEntries(m.decks.map(d => [d.id, numeros(m.cards[d.id])]));
    else if (p === "/study/streak") corpo = { current_streak: 0, longest_streak: 0 };
    else if (p === "/notificacoes") corpo = { revisoes: { total: 0, criticos: 0 }, itens: [] };
    else if ((x = p.match(/^\/study\/decks\/(\d+)\/stats$/))) corpo = numeros(m.cards[x[1]]);
    else if ((x = p.match(/^\/decks\/(\d+)\/cards$/)) && met === "GET") corpo = m.cards[x[1]];
    else if ((x = p.match(/^\/decks\/(\d+)$/)) && met === "PATCH") {
      m.decks = m.decks.map(d => (d.id === Number(x[1]) ? { ...d, ...req.postDataJSON() } : d));
      corpo = m.decks.find(d => d.id === Number(x[1]));
    } else if ((x = p.match(/^\/cards\/(\d+)$/)) && met === "DELETE") {
      for (const d in m.cards) m.cards[d] = m.cards[d].filter(c => c.id !== Number(x[1]));
      status = 204;
    } else if ((x = p.match(/^\/study\/cards\/(\d+)\/answer$/))) {
      const id = Number(x[1]);
      m.respostas.push(id);
      for (const d in m.cards) m.cards[d] = m.cards[d].map(c => (c.id === id ? { ...c, repetitions: 2, vence_em: dia(6) } : c));
      corpo = { card_id: id, interval: 6, ease_factor: 2.5, repetitions: 2, next_due: `${dia(6)}T15:00:00`, status: "dominado", difficulty_usada: 4 };
    }
    const texto = JSON.stringify(corpo);
    if (m.modo > 0) await new Promise(r => setTimeout(r, m.modo));
    return route.fulfill({ status, contentType: "application/json", body: status === 204 ? "" : texto }).catch(() => {});
  });
  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
    localStorage.setItem("dashboard_view_mode", "list");
  }, tokenFalso());
  await page.goto("/?folder=2");
  await expect(linha(page, "Intune")).toBeVisible();
  await expect(linha(page, "Intune").locator(".badge-critico-mini")).toHaveText("2 críticos");
  return m;
}
const linha = (page, nome) => page.locator(".lista-deck").filter({ hasText: nome });
const cartoes = (page) => page.locator(".item-card");
const NA_HORA = { timeout: 1500 };

/** Abre o deck uma vez (o que guarda a cópia) e volta. */
async function visitar(page, nome, quantos) {
  await linha(page, nome).locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(quantos);
  await page.waitForTimeout(200);
  await page.getByRole("button", { name: "← Voltar" }).click();
  await expect(linha(page, nome)).toBeVisible();
}

async function acertarTudo(page, n) {
  for (let i = 0; i < n; i++) {
    await page.locator(".quiz-opcao").filter({ hasText: "CERTA" }).click();
    await page.getByRole("button", { name: /Próxim|Ver resultado|Finalizar/ }).click();
    await page.waitForTimeout(500);
  }
  await expect(page.locator(".sessao-resumo")).toBeVisible();
}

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
