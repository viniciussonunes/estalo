/**
 * Ouvir a explicação do tutor em voz alta (22/12/2026).
 *
 * O que estes testes seguram (ver components/TutorConteudo.jsx):
 *   - a explicação do tutor vem com um botão "Ouvir explicação";
 *   - a voz do aparelho lê em português, um bloco por vez (parágrafo, item
 *     de lista), sem os símbolos do markdown, e destaca o bloco lido;
 *   - "Parar" interrompe; fechar o tutor também;
 *   - sem voz no aparelho, o botão nem aparece.
 *
 * Não depende do backend: a API é simulada aqui. A voz é um gravador falso
 * que termina cada fala quando o teste manda.
 */
import { test, expect } from "@playwright/test";

const TUTOR = "**Intune** gerencia dispositivos.\n\n- Item *um*\n- Item dois\n\nÚltimo parágrafo.";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;

const PASTA = { id: 2, name: "MD-102", parent_id: null, depth: 1, color: null };

/** Baralho de N cards onde a resposta certa é sempre reconhecível pelo
 *  texto ("CERTA"), pra o teste conseguir errar de propósito. */
function baralho(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 100 + i,
    front: `Pergunta ${i + 1}`,
    back: `CERTA ${i + 1}`,
    source: "manual",
    repetitions: 1,
    vence_em: "2026-01-01", // todos críticos, como as stats abaixo dizem
    options: [`errada A${i + 1}`, `errada B${i + 1}`, `errada C${i + 1}`],
    explanation: "Explicação do card.",
  }));
}

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function comecarSessao(page, quantosCards) {
  const cards = baralho(quantosCards);
  const deck = { id: 10, title: "Intune", description: null, folder_id: 2, created_at: "2026-01-01T00:00:00", total_cards: quantosCards, memorization_pct: 0 };
  const stats = { total_cards: quantosCards, criticos: quantosCards, hoje: 0, novos: 0, validando: quantosCards, dominados: 0, new_cards: 0, validating: quantosCards, dominated: 0, due_now: quantosCards };

  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev" });
    if (p === "/folders") return json([{ ...PASTA, children: [] }]);
    if (p === "/decks") return json([deck]);
    if (p === "/study/decks/stats") return json({ 10: stats });
    if (p === "/study/heatmap-stats") return json({});
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    if (/^\/decks\/\d+\/cards$/.test(p)) return json(cards);
    if (/^\/study\/decks\/\d+\/stats$/.test(p)) return json(stats);
    if (/^\/study\/cards\/\d+\/tutor$/.test(p)) return json({ explanation: TUTOR });
    if (/^\/study\/cards\/\d+\/answer$/.test(p)) {
      return json({ card_id: 100, interval: 1, ease_factor: 2.5, repetitions: 1, next_due: "2026-01-02T00:00:00", status: "validando" });
    }
    return json({});
  });

  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());
  await page.goto("/?folder=2");
  await page.locator(".lista-deck .lista-info").first().click();
  await page.getByRole("button", { name: /Aprender|Estudar hoje|Revisar/ }).click();
  await expect(page.locator(".quiz-opcao").first()).toBeVisible();
}


async function vozFalsa(page, { semVoz = false } = {}) {
  await page.addInitScript((sem) => {
    if (sem) { delete window.speechSynthesis; delete Window.prototype.speechSynthesis; return; }
    window.__falas = [];
    window.__cancelou = 0;
    const s = window.speechSynthesis;
    s.getVoices = () => [];
    s.speak = (u) => { window.__falas.push({ texto: u.text, lang: u.lang }); window.__atual = u; };
    s.cancel = () => { window.__cancelou++; window.__atual = null; };
    window.__terminar = () => { const u = window.__atual; window.__atual = null; u?.onend?.(); };
  }, semVoz);
}
const falas = (page) => page.evaluate(() => window.__falas.map((f) => f.texto));

async function abrirTutor(page) {
  await comecarSessao(page, 2);
  await page.locator(".quiz-opcao").first().click();
  await page.getByRole("button", { name: "Perguntar ao Tutor" }).click();
  await expect(page.locator(".tutor-conteudo")).toContainText("gerencia dispositivos");
}

test("tutor: ouvir lê em português, bloco por bloco, sem markdown, e destaca o bloco", async ({ page }) => {
  await vozFalsa(page);
  await abrirTutor(page);
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(() => falas(page)).toEqual(["Intune gerencia dispositivos."]);
  expect(await page.evaluate(() => window.__falas[0].lang)).toBe("pt-BR");
  await expect(page.locator(".tutor-lendo")).toHaveText("Intune gerencia dispositivos.");
  await expect(page.getByRole("button", { name: "⏹ Parar" })).toHaveAttribute("aria-pressed", "true");
  for (let i = 0; i < 3; i++) await page.evaluate(() => window.__terminar());
  await expect.poll(() => falas(page)).toEqual(["Intune gerencia dispositivos.", "Item um", "Item dois", "Último parágrafo."]);
  await expect(page.locator(".tutor-lendo")).toHaveText("Último parágrafo.");
  await page.evaluate(() => window.__terminar());
  await expect(page.locator(".tutor-lendo")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "🔊 Ouvir explicação" })).toBeVisible();
});

test("tutor: parar interrompe, e fechar o tutor também cala a voz", async ({ page }) => {
  await vozFalsa(page);
  await abrirTutor(page);
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await page.getByRole("button", { name: "⏹ Parar" }).click();
  await expect(page.locator(".tutor-lendo")).toHaveCount(0);
  await page.evaluate(() => window.__terminar());            // fala cancelada não puxa a próxima
  await page.waitForTimeout(100);
  expect(await falas(page)).toHaveLength(1);

  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  const antes = await page.evaluate(() => window.__cancelou);
  await page.keyboard.press("Escape");
  await expect(page.locator(".tutor-conteudo")).toHaveCount(0);
  expect(await page.evaluate(() => window.__cancelou)).toBeGreaterThan(antes);
});

test("tutor: sem voz no aparelho, o botão de ouvir não aparece", async ({ page }) => {
  await vozFalsa(page, { semVoz: true });
  await abrirTutor(page);
  await expect(page.getByRole("button", { name: /Ouvir explicação/ })).toHaveCount(0);
});
