/**
 * Ouvir a explicação do tutor em voz alta.
 *
 * O que estes testes seguram (ver components/TutorConteudo.jsx):
 *   - a voz é a "nova", vinda do POST /tutor/voz com o texto sem markdown,
 *     um bloco por linha; baixada uma vez por texto;
 *   - o trecho lido fica destacado conforme o áudio anda;
 *   - velocidade 1x / 1,25x / 1,5x, muda na hora e fica lembrada;
 *   - servidor fora: cai na voz do aparelho, na mesma velocidade;
 *   - parar e fechar o tutor calam; parar enquanto prepara não toca depois.
 *
 * Não depende do backend: a API é simulada aqui. O player de áudio e a voz
 * do aparelho são gravadores falsos.
 */
import { test, expect } from "@playwright/test";

const TUTOR = "**Intune** gerencia dispositivos.\n\n- Item *um*\n- Item dois\n\nÚltimo parágrafo.";
const FALADO = "Intune gerencia dispositivos.\nItem um\nItem dois\nÚltimo parágrafo.";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes|tutor)(\/|$)/;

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

async function comecarSessao(page, quantosCards, voz) {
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
    if (p === "/tutor/voz") return voz(route, req);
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



async function aparelhoFalso(page, { semVoz = false } = {}) {
  await page.addInitScript((sem) => {
    window.__tocou = []; window.__pausas = 0; window.__falas = [];
    const M = HTMLMediaElement.prototype;
    M.play = function () { window.__audio = this; window.__tocou.push({ src: this.src, rate: this.playbackRate }); this.__tocando = true; return Promise.resolve(); };
    M.pause = function () { window.__pausas++; this.__tocando = false; };
    Object.defineProperty(M, "paused", { get() { return !this.__tocando; } });
    Object.defineProperty(M, "src", { get() { return this.__src || ""; }, set(v) { this.__src = v; } });
    Object.defineProperty(M, "duration", { get() { return this.__d ?? NaN; } });
    Object.defineProperty(M, "currentTime", { get() { return this.__t ?? 0; }, set(v) { this.__t = v; } });
    window.__andar = (t) => { const a = window.__audio; a.__d = 10; a.__t = t; a.dispatchEvent(new Event("timeupdate")); };
    window.__acabar = () => { window.__audio.__tocando = false; window.__audio.dispatchEvent(new Event("ended")); };
    if (sem) { delete window.speechSynthesis; delete Window.prototype.speechSynthesis; return; }
    const s = window.speechSynthesis;
    s.getVoices = () => [];
    s.speak = (u) => window.__falas.push({ texto: u.text, rate: Math.round(u.rate * 100) / 100 });
    s.cancel = () => {};
  }, semVoz);
}

function servidor({ falha = false, atraso = 0 } = {}) {
  const pedidos = [];
  const voz = async (route, req) => {
    pedidos.push(req.postDataJSON());
    if (atraso) await new Promise((r) => setTimeout(r, atraso));
    if (falha) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: "IA fora" }) });
    return route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("ID3-mp3-falso") });
  };
  return { voz, pedidos };
}

async function abrirTutor(page, voz) {
  await comecarSessao(page, 2, voz);
  await page.locator(".quiz-opcao").first().click();
  await page.getByRole("button", { name: "Perguntar ao Tutor" }).click();
  await expect(page.locator(".tutor-conteudo")).toContainText("gerencia dispositivos");
}
const tocou = (page) => page.evaluate(() => window.__tocou);

test("tutor: ouvir toca a voz do servidor com o texto sem markdown e destaca o trecho", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidor();
  await abrirTutor(page, srv.voz);
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(() => tocou(page)).toEqual([expect.objectContaining({ src: expect.stringMatching(/^blob:/), rate: 1 })]);
  expect(srv.pedidos).toEqual([{ texto: FALADO }]);
  await expect(page.getByRole("button", { name: "⏹ Parar" })).toBeVisible();
  await page.evaluate(() => window.__andar(0.5));
  await expect(page.locator(".tutor-lendo")).toHaveText("Intune gerencia dispositivos.");
  await page.evaluate(() => window.__andar(9.5));
  await expect(page.locator(".tutor-lendo")).toHaveText("Último parágrafo.");
  await page.evaluate(() => window.__acabar());
  await expect(page.locator(".tutor-lendo")).toHaveCount(0);
  // Ouvir de novo não baixa de novo.
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(2);
  expect(srv.pedidos).toHaveLength(1);
  expect(await page.evaluate(() => window.__falas.length)).toBe(0);
});

test("tutor: velocidade muda na hora, fica lembrada e vale ao tocar de novo", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor().voz);
  await expect(page.getByRole("button", { name: "1x" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await page.getByRole("button", { name: "1,5x" }).click();
  expect(await page.evaluate(() => window.__audio.playbackRate)).toBe(1.5);
  expect(await page.evaluate(() => localStorage.getItem("estalo_tutor_velocidade"))).toBe("1.5");
  await page.getByRole("button", { name: "⏹ Parar" }).click();
  await page.getByRole("button", { name: "1,25x" }).click();
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(async () => (await tocou(page)).at(-1).rate).toBe(1.25);
});

test("tutor: servidor fora cai na voz do aparelho, na velocidade escolhida", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ falha: true }).voz);
  await page.getByRole("button", { name: "1,25x" }).click();
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect(page.getByText("Usando a voz do aparelho.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__falas)).toEqual([{ texto: "Intune gerencia dispositivos.", rate: 1.25 }]);
  await expect(page.locator(".tutor-lendo")).toHaveText("Intune gerencia dispositivos.");
  expect(await tocou(page)).toHaveLength(0);
});

test("tutor: parar enquanto prepara não toca quando o áudio chega; fechar cala", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ atraso: 800 }).voz);
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect(page.getByRole("button", { name: "⏳ Preparando…" })).toBeVisible();
  await page.getByRole("button", { name: "⏳ Preparando…" }).click();
  await page.waitForTimeout(1200);
  expect(await tocou(page)).toHaveLength(0);
  await expect(page.getByRole("button", { name: "🔊 Ouvir explicação" })).toBeVisible();

  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  const antes = await page.evaluate(() => window.__pausas);
  await page.keyboard.press("Escape");
  await expect(page.locator(".tutor-conteudo")).toHaveCount(0);
  expect(await page.evaluate(() => window.__pausas)).toBeGreaterThan(antes);
});

test("tutor: sem voz no aparelho, a voz do servidor toca do mesmo jeito", async ({ page }) => {
  await aparelhoFalso(page, { semVoz: true });
  await abrirTutor(page, servidor().voz);
  await page.getByRole("button", { name: "🔊 Ouvir explicação" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
});
