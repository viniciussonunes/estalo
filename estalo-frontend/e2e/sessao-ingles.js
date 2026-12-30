/**
 * O GET /vocabulario/decks/{id}/sessao de mentira, com estado: quem escolhe a
 * palavra é o app (src/ingles.js), então os testes montam as palavras no
 * ponto certo pra cada tipo de card sair.
 */
import { emMs } from "../src/fsrs.js";
import { responderNaSessao } from "../src/ingles.js";

const DIA = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const dia = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
// Vezes respondida em que a escolha cai em cada tipo (ver comoPerguntar).
const VEZES = { ler: 2, escrever: 1, ouvir: 3 };

/** Um card como a tela mostra ({ palavra, frase, modo, nova... }) virando
 *  palavra da sessão. `ordem` decide quem vem antes entre as vencidas. */
export function palavraDaSessao(c, ordem = 0) {
  const id = c.card_id ?? c.id;
  // Vencida desde ontem; `aprendida: true` = só volta daqui a dias.
  const vence = c.aprendida ? Date.now() + 5 * DIA : Date.now() - DIA + ordem * 60000;
  const fsrs = c.nova ? null : {
    card_id: 0, state: c.aprendendo ? 1 : 2, step: c.aprendendo ? 0 : null, stability: 9, difficulty: 5,
    due: iso(vence), last_review: iso(vence - 9 * DIA), introduzido_em: iso(vence - 30 * DIA),
  };
  return {
    card: { id, front: c.palavra, back: c.traducao, deck_id: 77, source: "ai", created_at: "2026-12-01T00:00:00",
      options: null, explanation: null, repetitions: c.nova ? 0 : 2, vence_em: c.nova ? null : dia(vence) },
    palavra: c.palavra, traducao: c.traducao, fala: c.fala, classe: c.classe,
    frases: c.frases ?? [{ ...c.frase, do_livro: c.do_livro ?? false, lacuna: /\*\*.+\*\*/.test(c.frase.en) }],
    alerta: c.alerta ?? null, combina: c.combina ?? [], escolhida: c.escolhida ?? false,
    estudada: !c.nova, fsrs, vence: fsrs?.due ?? null, vezes: c.nova ? 0 : VEZES[c.modo ?? "ler"],
    formas: c.formas ?? [c.palavra], na_pagina: c.na_pagina ?? {},
  };
}

export function sessaoDeIngles(cards, { titulo = "Inglês — Trabalho", novas_por_dia = 10, pagina = null } = {}) {
  return { titulo, novas_por_dia, pagina, palavras: cards.map(palavraDaSessao) };
}

/** O que o servidor faz com POST /study/cards/{id}/answer. */
export function respostaNoServidor(sessao, cardId, corpo) {
  const depois = responderNaSessao(sessao, cardId, corpo.quality, corpo.respondido_em ? emMs(corpo.respondido_em) : Date.now());
  const p = depois.palavras.find(x => x.card.id === cardId);
  return { depois, corpo: { card_id: cardId, interval: 1, ease_factor: 2.5, repetitions: p?.card.repetitions ?? 0,
    next_due: p?.vence ?? iso(Date.now()), status: "validando", difficulty_usada: 3 } };
}
