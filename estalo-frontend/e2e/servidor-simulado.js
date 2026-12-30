/** Servidor simulado COM ESTADO, para os testes de cópia local e de estudo sem internet. */
import { expect } from "@playwright/test";
import { tokenFalso } from "./auditoria-layout.js";
import { respostaNoServidor } from "./sessao-ingles.js";

const API = /^\/(auth|folders|decks|cards|study|notificacoes|vocabulario)(\/|$)/;
export const dia = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export const card = (id, extra = {}) => ({ id, front: `Pergunta ${id}`, back: `CERTA ${id}`, source: "ai", repetitions: 1, vence_em: dia(-1),
  options: ["errada A", "errada B", "errada C"], explanation: "Porque sim.", ...extra });

function numeros(cards) {
  const s = { total_cards: cards.length, novos: 0, validando: 0, dominados: 0, criticos: 0, hoje: 0, due_now: 0 };
  for (const c of cards) {
    if (!c.repetitions) s.novos++; else if (c.repetitions === 1) s.validando++; else s.dominados++;
    if (c.vence_em && c.vence_em < dia(0)) s.criticos++; else if (c.vence_em === dia(0)) s.hoje++;
  }
  return { ...s, due_now: s.criticos + s.hoje, new_cards: s.novos, validating: s.validando, dominated: s.dominados };
}

/** modo: 0 = na hora; N = N ms por chamada; "mudo" = nunca responde; "fora".
 *  `preparar(m)` muda a conta antes de o app abrir. m.ingles[deckId] = sessão
 *  de inglês (ver sessao-ingles.js); os cards do deck saem dela. */
export async function servidor(page, preparar) {
  const m = { modo: 0, pedidos: [], respostas: [],
    pastas: [{ id: 2, name: "MD-102", parent_id: null, depth: 1, color: null, children: [] }],
    decks: [{ id: 10, title: "Intune", description: null, folder_id: 2, created_at: "2026-01-01T00:00:00", total_cards: 2, memorization_pct: 0 },
      { id: 11, title: "Autopilot", description: null, folder_id: 2, created_at: "2026-01-02T00:00:00", total_cards: 1, memorization_pct: 0 }],
    cards: { 10: [card(100), card(101)], 11: [card(110)] }, ingles: {}, corpos: [] };
  const cardsDe = (id) => m.ingles[id]?.palavras.map(p => p.card) ?? m.cards[id];
  preparar?.(m);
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
    else if (p === "/study/decks/stats") corpo = Object.fromEntries(m.decks.map(d => [d.id, numeros(cardsDe(d.id))]));
    else if (p === "/study/global-reviews") {
      corpo = m.decks.filter(d => d.formato !== "vocabulario").sort((a, b) => a.title.localeCompare(b.title))
        .flatMap(d => m.cards[d.id].filter(c => c.vence_em && c.vence_em <= dia(0))
          .map(({ id, ...c }) => ({ ...c, card_id: id, deck_name: d.title, deck_color: null }))).slice(0, 15);
    }
    else if (p === "/study/streak") corpo = { current_streak: 0, longest_streak: 0 };
    else if (p === "/notificacoes") corpo = { revisoes: { total: 0, criticos: 0 }, itens: [] };
    else if ((x = p.match(/^\/study\/decks\/(\d+)\/stats$/))) corpo = numeros(cardsDe(x[1]));
    else if ((x = p.match(/^\/decks\/(\d+)\/cards$/)) && met === "GET") corpo = cardsDe(x[1]);
    else if ((x = p.match(/^\/vocabulario\/decks\/(\d+)\/sessao$/))) corpo = m.ingles[x[1]];
    else if ((x = p.match(/^\/decks\/(\d+)$/)) && met === "PATCH") {
      m.decks = m.decks.map(d => (d.id === Number(x[1]) ? { ...d, ...req.postDataJSON() } : d));
      corpo = m.decks.find(d => d.id === Number(x[1]));
    } else if ((x = p.match(/^\/cards\/(\d+)$/)) && met === "DELETE") {
      for (const d in m.cards) m.cards[d] = m.cards[d].filter(c => c.id !== Number(x[1]));
      status = 204;
    } else if ((x = p.match(/^\/study\/cards\/(\d+)\/answer$/))) {
      const id = Number(x[1]);
      m.respostas.push(id);
      m.corpos.push({ card: id, ...req.postDataJSON() });
      const deIngles = Object.keys(m.ingles).find(d => m.ingles[d].palavras.some(w => w.card.id === id));
      for (const d in m.cards) m.cards[d] = m.cards[d].map(c => (c.id === id ? { ...c, repetitions: 2, vence_em: dia(6) } : c));
      corpo = { card_id: id, interval: 6, ease_factor: 2.5, repetitions: 2, next_due: `${dia(6)}T15:00:00`, status: "dominado", difficulty_usada: 4 };
      if (deIngles) {
        const r = respostaNoServidor(m.ingles[deIngles], id, req.postDataJSON());
        m.ingles[deIngles] = r.depois;
        corpo = r.corpo;
      }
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
export const linha = (page, nome) => page.locator(".lista-deck").filter({ hasText: nome });
export const cartoes = (page) => page.locator(".item-card");
export const NA_HORA = { timeout: 1500 };

/** Abre o deck uma vez (o que guarda a cópia) e volta. */
export async function visitar(page, nome, quantos) {
  await linha(page, nome).locator(".lista-info").click();
  await expect(cartoes(page)).toHaveCount(quantos);
  await page.waitForTimeout(200);
  await page.getByRole("button", { name: "← Voltar" }).click();
  await expect(linha(page, nome)).toBeVisible();
}

export async function acertarTudo(page, n) {
  for (let i = 0; i < n; i++) {
    await page.locator(".quiz-opcao").filter({ hasText: "CERTA" }).click();
    await page.getByRole("button", { name: /Próxim|Ver resultado|Finalizar/ }).click();
    await page.waitForTimeout(500);
  }
  await expect(page.locator(".sessao-resumo")).toBeVisible();
}
