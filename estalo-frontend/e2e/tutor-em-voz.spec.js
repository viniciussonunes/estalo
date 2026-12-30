/**
 * Ouvir a explicação do tutor em voz alta.
 *
 * O que estes testes seguram (ver components/TutorConteudo.jsx):
 *   - tocar num parágrafo começa a ler do segundo que o servidor marcou
 *     (X-Marcas) e segue pelos próximos até o fim;
 *   - "Ouvir tudo" lê do começo ao fim; a barra diz "Ouvindo tudo";
 *   - pausar/continuar pela barra ou tocando de novo no mesmo parágrafo;
 *   - a voz vem do POST /tutor/voz com o texto sem markdown, um parágrafo
 *     por linha, baixada uma vez por texto; sem marcas, estima pelo texto;
 *   - velocidade 1x / 1,25x / 1,5x, muda na hora e fica lembrada;
 *   - servidor fora: cai na voz do aparelho, na mesma velocidade;
 *   - fechar enquanto prepara não toca depois; fechar o tutor cala;
 *   - explicação longa vai em partes: a primeira é pedida sozinha quando o
 *     texto aparece (ouvir não espera), as outras enquanto a anterior toca;
 *   - a palavra falada fica acesa (CSS Custom Highlight), pelo tempo do
 *     pedaço de fala que o servidor marcou (X-Frases), ou pelo aviso de
 *     palavra da voz do aparelho.
 *
 * Não depende do backend: a API é simulada aqui. O player de áudio e a voz
 * do aparelho são gravadores falsos.
 */
import { test, expect } from "@playwright/test";

const TUTOR = "**Intune** gerencia dispositivos.\n\n- Item *um*\n- Item dois\n\nÚltimo parágrafo.";
const FALADO = "Intune gerencia dispositivos.\nItem um\nItem dois\nÚltimo parágrafo.";
const MARCAS = "0,2.5,4,6";   // áudio falso de 10 s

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

async function comecarSessao(page, quantosCards, voz, tutor = TUTOR) {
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
    if (/^\/study\/cards\/\d+\/tutor$/.test(p)) return json({ explanation: tutor });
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
    M.play = function () { window.__audio = this; window.__tocou.push({ src: this.src, rate: this.playbackRate, t: this.currentTime }); this.__tocando = true; return Promise.resolve(); };
    M.pause = function () { window.__pausas++; this.__tocando = false; };
    Object.defineProperty(M, "paused", { get() { return !this.__tocando; } });
    Object.defineProperty(M, "src", { get() { return this.__src || ""; }, set(v) { this.__src = v; } });
    Object.defineProperty(M, "duration", { get() { return this.__d ?? 10; } });
    Object.defineProperty(M, "currentTime", { get() { return this.__t ?? 0; }, set(v) { this.__t = v; } });
    window.__andar = (t) => { const a = window.__audio; a.__t = t; a.dispatchEvent(new Event("timeupdate")); };
    window.__acabar = () => { window.__audio.__tocando = false; window.__audio.dispatchEvent(new Event("ended")); };
    if (sem) { delete window.speechSynthesis; delete Window.prototype.speechSynthesis; return; }
    const s = window.speechSynthesis;
    s.getVoices = () => [];
    s.speak = (u) => { window.__falas.push({ texto: u.text, rate: Math.round(u.rate * 100) / 100 }); window.__fala = u; };
    s.cancel = () => {};
    window.__fimDaFala = () => window.__fala.onend?.();
    window.__fronteira = (i) => window.__fala.onboundary?.({ name: "word", charIndex: i });
  }, semVoz);
}

function servidor({ falha = false, atraso = 0, marcas = MARCAS, frases = MARCAS } = {}) {
  const pedidos = [];
  const voz = async (route, req) => {
    pedidos.push(req.postDataJSON());
    if (atraso) await new Promise((r) => setTimeout(r, atraso));
    if (falha) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: "IA fora" }) });
    const headers = {};
    if (marcas) headers["X-Marcas"] = marcas;
    if (frases) headers["X-Frases"] = frases;
    headers["Access-Control-Expose-Headers"] = "X-Marcas, X-Frases";
    return route.fulfill({ status: 200, contentType: "audio/mpeg", headers, body: Buffer.from("ID3-mp3-falso") });
  };
  return { voz, pedidos };
}

async function abrirTutor(page, voz, tutor) {
  await comecarSessao(page, 2, voz, tutor);
  await page.locator(".quiz-opcao").first().click();
  await page.getByRole("button", { name: "Perguntar ao Tutor" }).click();
  await expect(page.locator(".tutor-conteudo")).toContainText(tutor ? "Primeira" : "gerencia dispositivos");
}
const tocou = (page) => page.evaluate(() => window.__tocou);
const paragrafo = (page, texto) => page.locator(".tutor-conteudo").getByText(texto, { exact: true });
const barra = (page) => page.getByRole("region", { name: "Controle da voz" });

test("tutor: tocar num parágrafo lê dali, da marca do servidor, e segue pro próximo", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidor();
  await abrirTutor(page, srv.voz);
  await paragrafo(page, "Item dois").click();
  await expect.poll(() => tocou(page)).toEqual([expect.objectContaining({ src: expect.stringMatching(/^blob:/), rate: 1, t: 4 })]);
  expect(srv.pedidos.map((p) => p.texto)).toEqual([FALADO]);
  await expect(page.locator(".tutor-lendo")).toHaveText("Item dois");
  await expect(barra(page)).toContainText("Parágrafo 3 de 4");
  await page.evaluate(() => window.__andar(5.5));
  await expect(page.locator(".tutor-lendo")).toHaveText("Item dois");
  // Chegou no começo do próximo parágrafo: segue nele.
  await page.evaluate(() => window.__andar(6.1));
  await expect(page.locator(".tutor-lendo")).toHaveText("Último parágrafo.");
  await expect(barra(page)).toContainText("Parágrafo 4 de 4");
  expect(await page.evaluate(() => window.__audio.paused)).toBe(false);
  // Acabou o último: para.
  await page.evaluate(() => window.__acabar());
  await expect(barra(page)).toHaveCount(0);
  await expect(page.locator(".tutor-lendo")).toHaveCount(0);
  expect(await page.evaluate(() => window.__audio.paused)).toBe(true);
  // Outro parágrafo: não baixa de novo.
  await paragrafo(page, "Intune gerencia dispositivos.").click();
  await expect.poll(async () => (await tocou(page)).at(-1)?.t).toBe(0);
  expect(srv.pedidos).toHaveLength(1);
  expect(await page.evaluate(() => window.__falas.length)).toBe(0);
});

test("tutor: ouvir tudo lê do começo ao fim e a barra diz só 'Ouvindo tudo'", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor().voz);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await expect(barra(page)).toHaveText(/^\s*⏸\s*Ouvindo tudo\s*✕\s*$/);
  await page.evaluate(() => window.__andar(3));
  await expect(page.locator(".tutor-lendo")).toHaveText("Item um");
  await page.evaluate(() => window.__andar(9));
  await expect(page.locator(".tutor-lendo")).toHaveText("Último parágrafo.");
  await expect(barra(page)).toBeVisible();
  await page.evaluate(() => window.__acabar());
  await expect(barra(page)).toHaveCount(0);
});

test("tutor: pausar e continuar pela barra e tocando de novo no parágrafo", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor().voz);
  await paragrafo(page, "Item um").click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await page.evaluate(() => window.__andar(3));
  await barra(page).getByRole("button", { name: "Pausar" }).click();
  await expect(barra(page)).toContainText("Parágrafo 2 de 4 · pausado");
  expect(await page.evaluate(() => window.__audio.paused)).toBe(true);
  await barra(page).getByRole("button", { name: "Continuar" }).click();
  await expect.poll(async () => (await tocou(page)).at(-1)?.t).toBe(3);   // segue de onde parou
  await expect(barra(page)).not.toContainText("pausado");
  await paragrafo(page, "Item um").click();
  await expect(barra(page)).toContainText("pausado");
  await paragrafo(page, "Item um").click();
  await expect(barra(page)).not.toContainText("pausado");
  await barra(page).getByRole("button", { name: "Fechar a voz" }).click();
  await expect(barra(page)).toHaveCount(0);
  await expect(page.locator(".tutor-lendo")).toHaveCount(0);
});

test("tutor: sem marcas do servidor, acha o parágrafo pelo tamanho do texto", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ marcas: null }).voz);
  await paragrafo(page, "Último parágrafo.").click();
  // 29 + 7 + 9 = 45 de 62 caracteres -> 45/62 de 10 s
  await expect.poll(async () => (await tocou(page)).at(-1)?.t).toBeCloseTo(10 * 45 / 62, 2);
});

test("tutor: velocidade muda na hora, fica lembrada e vale ao tocar de novo", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor().voz);
  await expect(page.getByRole("button", { name: "1x" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await page.getByRole("button", { name: "1,5x" }).click();
  expect(await page.evaluate(() => window.__audio.playbackRate)).toBe(1.5);
  expect(await page.evaluate(() => localStorage.getItem("estalo_tutor_velocidade"))).toBe("1.5");
  await barra(page).getByRole("button", { name: "Fechar a voz" }).click();
  await page.getByRole("button", { name: "1,25x" }).click();
  await paragrafo(page, "Item dois").click();
  await expect.poll(async () => (await tocou(page)).at(-1).rate).toBe(1.25);
});

test("tutor: servidor fora cai na voz do aparelho, a partir do parágrafo tocado", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ falha: true }).voz);
  await page.getByRole("button", { name: "1,25x" }).click();
  await paragrafo(page, "Item um").click();
  await expect(page.getByText("Usando a voz do aparelho.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__falas)).toEqual([{ texto: "Item um", rate: 1.25 }]);
  await expect(page.locator(".tutor-lendo")).toHaveText("Item um");
  await page.evaluate(() => window.__fimDaFala());
  await expect(page.locator(".tutor-lendo")).toHaveText("Item dois");
  await page.evaluate(() => window.__fimDaFala());
  await page.evaluate(() => window.__fimDaFala());
  await expect(barra(page)).toHaveCount(0);
  expect((await page.evaluate(() => window.__falas)).map((f) => f.texto)).toEqual(["Item um", "Item dois", "Último parágrafo."]);
  expect(await tocou(page)).toHaveLength(0);
});

test("tutor: fechar enquanto prepara não toca quando o áudio chega; fechar o tutor cala", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ atraso: 800 }).voz);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect(barra(page)).toContainText("Preparando a voz…");
  await barra(page).getByRole("button", { name: "Fechar a voz" }).click();
  await page.waitForTimeout(1200);
  expect(await tocou(page)).toHaveLength(0);
  await expect(barra(page)).toHaveCount(0);

  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  const antes = await page.evaluate(() => window.__pausas);
  await page.keyboard.press("Escape");
  await expect(page.locator(".tutor-conteudo")).toHaveCount(0);
  expect(await page.evaluate(() => window.__pausas)).toBeGreaterThan(antes);
});

test("tutor: sem voz no aparelho, a voz do servidor toca do mesmo jeito", async ({ page }) => {
  await aparelhoFalso(page, { semVoz: true });
  await abrirTutor(page, servidor().voz);
  await paragrafo(page, "Último parágrafo.").click();
  await expect.poll(async () => (await tocou(page)).at(-1)?.t).toBe(6);
});

const acesa = (page) => page.evaluate(() => {
  const h = CSS.highlights.get("tutor-palavra");
  return h ? [...h][0].toString() : null;
});

test("tutor: a palavra falada fica acesa e anda com o áudio", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor().voz);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  // 1º pedaço vai de 0 a 2,5 s; fala até ~2,15 s, repartida pelo tamanho
  // das palavras: Intune (0), gerencia (~0,5), dispositivos. (~1,15).
  await page.evaluate(() => window.__andar(0.1));
  await expect.poll(() => acesa(page)).toBe("Intune");
  await page.evaluate(() => window.__andar(0.7));
  await expect.poll(() => acesa(page)).toBe("gerencia");
  await page.evaluate(() => window.__andar(1.5));
  await expect.poll(() => acesa(page)).toBe("dispositivos.");
  // Próximo pedaço começa na marca do servidor.
  await page.evaluate(() => window.__andar(4.05));
  await expect.poll(() => acesa(page)).toBe("Item");
  // Último pedaço: 6 a 10 s; "parágrafo." começa em ~7,4 s.
  await page.evaluate(() => window.__andar(6.9));
  await expect.poll(() => acesa(page)).toBe("Último");
  await page.evaluate(() => window.__andar(8));
  await expect.poll(() => acesa(page)).toBe("parágrafo.");
  // Pausou: a palavra continua acesa.
  await barra(page).getByRole("button", { name: "Pausar" }).click();
  expect(await acesa(page)).toBe("parágrafo.");
  // Fechou: apaga.
  await barra(page).getByRole("button", { name: "Fechar a voz" }).click();
  await expect.poll(() => acesa(page)).toBe(null);
});

test("tutor: sem as marcas de frase, a palavra acesa segue os parágrafos", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ frases: null }).voz);
  await paragrafo(page, "Item dois").click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await page.evaluate(() => window.__andar(4.05));
  await expect.poll(() => acesa(page)).toBe("Item");
  await page.evaluate(() => window.__andar(5.2));
  await expect.poll(() => acesa(page)).toBe("dois");
});

test("tutor: na voz do aparelho, acende a palavra que ela avisa", async ({ page }) => {
  await aparelhoFalso(page);
  await abrirTutor(page, servidor({ falha: true }).voz);
  await paragrafo(page, "Item dois").click();
  await expect.poll(() => page.evaluate(() => window.__falas.length)).toBe(1);
  await page.evaluate(() => window.__fronteira(0));
  await expect.poll(() => acesa(page)).toBe("Item");
  await page.evaluate(() => window.__fronteira(5));
  await expect.poll(() => acesa(page)).toBe("dois");
});

// --- Em partes ------------------------------------------------------------
const frase = (nome, n) => `${nome} ${"palavra ".repeat(n)}fim.`;
const P1 = [frase("Primeira", 11), frase("Segunda", 11), frase("Terceira", 11)];   // ~100 cada
const P2 = [frase("Quarta", 16), frase("Quinta", 16)];                              // ~140 cada
const LONGA = `${P1.join(" ")}\n\n${P2.join(" ")}`;
const PARTE1 = `${P1[0]} ${P1[1]}`;
const PARTE2 = `${P1[2]}\n${P2[0]}`;
const PARTE3 = P2[1];
/** Responde cada parte com uma marca por linha: 0, 3, 6... `segura(texto)`
 *  devolve uma promessa pra atrasar aquela parte; `falha`, um status. */
function servidorDePartes({ segura = () => null, falha = () => 0, voz = "gemini" } = {}) {
  const pedidos = [];
  return { pedidos, voz: async (route, req) => {
    const p = req.postDataJSON();
    pedidos.push(p);
    await segura(p.texto);
    const st = falha(p);
    if (st === 204) return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
    if (st) return route.fulfill({ status: st, contentType: "application/json", body: JSON.stringify({ detail: "fora" }) });
    const marcas = p.texto.split("\n").map((_, i) => i * 3).join(",");
    return route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("ID3"), headers: {
      "X-Marcas": marcas, "X-Voz": voz, "Access-Control-Expose-Headers": "X-Marcas, X-Frases, X-Voz" } });
  } };
}
const textos = (srv) => srv.pedidos.map((p) => p.texto);

test("tutor em partes: o começo é pedido sozinho e ouvir toca sem 'Preparando'", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes();
  await abrirTutor(page, srv.voz, LONGA);
  await expect.poll(() => srv.pedidos).toEqual([{ texto: PARTE1, antecipada: true }]);
  await page.waitForTimeout(500);
  expect(srv.pedidos).toHaveLength(1);                 // só o começo: quem não ouve não paga o resto
  await page.evaluate(() => {
    window.__viuPreparando = false;
    new MutationObserver(() => { if (document.body.textContent.includes("Preparando a voz")) window.__viuPreparando = true; })
      .observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await expect(barra(page)).toContainText("Ouvindo tudo");
  expect(await page.evaluate(() => window.__viuPreparando)).toBe(false);
  // Tocando a primeira, a segunda já vem, na mesma voz. A terceira, ainda não.
  await expect.poll(() => srv.pedidos[1]).toEqual({ texto: PARTE2, voz: "gemini" });
  await page.waitForTimeout(300);
  expect(srv.pedidos).toHaveLength(2);
});

test("tutor em partes: emenda as partes até o fim, com parágrafo e palavra certos", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes();
  await abrirTutor(page, srv.voz, LONGA);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await expect(page.locator(".tutor-lendo")).toContainText("Primeira");
  await expect.poll(() => acesa(page)).toBe("Primeira");
  await page.evaluate(() => window.__acabar());
  // A 2ª parte começa no meio do 1º parágrafo e passa pro 2º.
  await expect.poll(async () => (await tocou(page)).length).toBe(2);
  await expect.poll(() => acesa(page)).toBe("Terceira");
  await expect(page.locator(".tutor-lendo")).toContainText("Primeira");
  await page.evaluate(() => window.__andar(3.05));
  await expect.poll(() => acesa(page)).toBe("Quarta");
  await expect(page.locator(".tutor-lendo")).toContainText("Quarta");
  await page.evaluate(() => window.__acabar());
  await expect.poll(async () => (await tocou(page)).length).toBe(3);
  await expect.poll(() => acesa(page)).toBe("Quinta");
  expect(textos(srv)).toEqual([PARTE1, PARTE2, PARTE3]);
  await page.evaluate(() => window.__acabar());
  await expect(barra(page)).toHaveCount(0);
  // De novo: tudo já está no aparelho.
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(4);
  expect(srv.pedidos).toHaveLength(3);
});

test("tutor em partes: tocar no 2º parágrafo pede só a parte dele e entra na marca", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes();
  await abrirTutor(page, srv.voz, LONGA);
  await page.locator(".tutor-conteudo p").nth(1).click();
  await expect.poll(async () => (await tocou(page)).at(-1)?.t).toBe(3);
  await expect(barra(page)).toContainText("Parágrafo 2 de 2");
  await expect.poll(() => textos(srv).filter((t) => t !== PARTE1)).toEqual([PARTE2, PARTE3]);
});

test("tutor em partes: tocar antes de o começo chegar espera o mesmo pedido", async ({ page }) => {
  await aparelhoFalso(page);
  let soltar;
  const preso = new Promise((r) => { soltar = r; });
  const srv = servidorDePartes({ segura: (t) => (t === PARTE1 ? preso : null) });
  await abrirTutor(page, srv.voz, LONGA);
  await expect.poll(() => srv.pedidos.length).toBe(1);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect(barra(page)).toContainText("Preparando a voz…");
  expect(srv.pedidos).toHaveLength(1);
  soltar();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  expect(textos(srv).filter((t) => t === PARTE1)).toHaveLength(1);
});

test("tutor em partes: com a antecipação desligada no servidor, o toque gera", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes({ falha: (p) => (p.antecipada ? 204 : 0) });
  await abrirTutor(page, srv.voz, LONGA);
  await expect.poll(() => srv.pedidos.length).toBe(1);
  await page.waitForTimeout(200);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  expect(srv.pedidos[1]).toEqual({ texto: PARTE1 });
  await expect(page.locator(".tutor-ouvir-aviso")).toHaveCount(0);
});

test("tutor em partes: a voz cai no meio e o aparelho segue de onde parou", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes({ falha: (p) => (p.texto === PARTE1 ? 0 : 503), voz: "openai" });
  await abrirTutor(page, srv.voz, LONGA);
  await page.getByRole("button", { name: "🔊 Ouvir tudo" }).click();
  await expect.poll(async () => (await tocou(page)).length).toBe(1);
  await expect.poll(() => srv.pedidos[1]?.voz).toBe("openai");
  await page.evaluate(() => window.__acabar());
  await expect(page.getByText("Usando a voz do aparelho.")).toBeVisible();
  // Não repete as duas frases já lidas.
  await expect.poll(() => page.evaluate(() => window.__falas.at(-1)?.texto)).toBe(P1[2]);
  await page.evaluate(() => window.__fronteira(0));
  await expect.poll(() => acesa(page)).toBe("Terceira");
  await page.evaluate(() => window.__fimDaFala());
  await expect.poll(() => page.evaluate(() => window.__falas.at(-1)?.texto)).toBe(P2.join(" "));
});

test("tutor em partes: abrir e fechar logo não pede voz; falha ao antecipar fica quieta", async ({ page }) => {
  await aparelhoFalso(page);
  const srv = servidorDePartes({ falha: () => 429 });
  await abrirTutor(page, srv.voz, LONGA);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(900);
  expect(srv.pedidos).toHaveLength(0);
  await page.getByRole("button", { name: "Perguntar ao Tutor" }).click();
  await expect.poll(() => srv.pedidos.length).toBe(1);
  await page.waitForTimeout(300);
  await expect(page.locator(".tutor-ouvir-aviso")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(1);
});
