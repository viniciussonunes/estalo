// ingles.js — a sessão de inglês decidida no aparelho.
//
// Repete a escolha de GET /vocabulario/decks/{id}/proximo e a conta de
// /leitura (routers/vocabulario.py) sobre o que veio de /sessao. Se mudar
// lá, muda aqui: e2e/ingles-gabarito.spec.js compara os dois.
//
// Só contas: quem guarda é offlineDecks.js, quem busca é inglesOffline.js.
import { agendar, aprendida, arredondar, emAprendizado, emMs, prever } from "./fsrs.js";

// Sem nada vencido, a palavra dos passos de minutos vem até 20 min antes.
const ADIANTAR_MS = 20 * 60 * 1000;

function dia(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function conhecePct(sessao) {
  const falta = {};
  for (const p of sessao.palavras) if (!aprendida(p.fsrs)) Object.assign(falta, p.na_pagina);
  const { total } = sessao.pagina;
  if (!total) return 100;
  const n = Object.values(falta).reduce((a, b) => a + b, 0);
  return Math.max(0, Math.min(100, arredondar(100 * (1 - n / total))));
}

/** Frase e tipo de card, girando conforme quantas vezes a palavra já saiu. */
function comoPerguntar({ frases, fsrs, vezes }) {
  if (aprendida(fsrs) && vezes % 2 === 1) {
    const modo = Math.floor(vezes / 2) % 2 === 0 ? "escrever" : "ouvir";
    const inicio = Math.floor(vezes / 4) + (modo === "ouvir" ? 1 : 0);
    for (let k = 0; k < frases.length; k++) {
      const frase = frases[(inicio + k) % frases.length];
      if (frase.lacuna) return { frase, modo };
    }
  }
  return { frase: frases[vezes % frases.length], modo: "ler" };
}

/** A próxima palavra, no mesmo formato de GET /proximo. */
export function proximaDaSessao(sessao, agora = Date.now()) {
  const hoje = dia(agora);
  const escolhidas = [], aprendendo = [], revisar = [];
  let novas = [], novasHoje = 0;
  for (const p of sessao.palavras) {
    if (!p.estudada) { (p.escolhida ? escolhidas : novas).push(p); continue; }
    const introduzida = p.fsrs?.introduzido_em;
    if (introduzida && !p.escolhida && dia(emMs(introduzida)) >= hoje) novasHoje++;
    if (emAprendizado(p.fsrs)) aprendendo.push(p);
    else if (dia(emMs(p.vence)) <= hoje) revisar.push(p);
  }
  novas = novas.slice(0, Math.max(0, sessao.novas_por_dia - novasHoje));
  const porAtraso = (a, b) => emMs(a.vence) - emMs(b.vence);
  aprendendo.sort(porAtraso);
  revisar.sort(porAtraso);

  const contadores = { novas: escolhidas.length + novas.length, aprendendo: aprendendo.length, revisar: revisar.length };
  const pagina = sessao.pagina && { livro: sessao.pagina.livro, conhece_pct: conhecePct(sessao) };
  const faltaMs = aprendendo.length ? emMs(aprendendo[0].vence) - agora : null;

  let p = null;
  if (faltaMs !== null && faltaMs <= 0) p = aprendendo[0];
  else p = escolhidas[0] ?? revisar[0] ?? novas[0] ?? (faltaMs !== null && faltaMs <= ADIANTAR_MS ? aprendendo[0] : null);

  if (!p) {
    return {
      concluido: true, motivo: faltaMs === null ? "sem_cards" : "aguardando",
      volta_em_s: faltaMs === null ? null : Math.max(0, arredondar(faltaMs / 1000)),
      card: null, previsao: null, contadores, pagina,
    };
  }
  const { frase, modo } = comoPerguntar(p);
  return {
    concluido: false, motivo: null, volta_em_s: null,
    card: {
      card_id: p.card.id, palavra: p.palavra, traducao: p.traducao, fala: p.fala, classe: p.classe,
      frase: { en: frase.en, pt: frase.pt }, alerta: p.alerta, combina: p.combina,
      nova: !p.estudada, do_livro: frase.do_livro, modo,
    },
    previsao: prever(p.fsrs, agora), contadores, pagina,
  };
}

/** A fila de respostas fala a escala 0-5 (nota_para_rating no servidor). */
const notaDaFila = (quality) => (quality <= 2 ? 1 : ({ 3: 2, 4: 3 }[quality] ?? 4));

/** A sessão depois da resposta (_responder_vocabulario em routers/study.py). */
export function responderNaSessao(sessao, cardId, quality, agora) {
  return {
    ...sessao,
    palavras: sessao.palavras.map((p) => {
      if (p.card.id !== cardId) return p;
      const fsrs = agendar(p.fsrs, notaDaFila(quality), agora);
      const eraRevisao = p.fsrs && !emAprendizado(p.fsrs);
      const repetitions = emAprendizado(fsrs) ? 0 : (eraRevisao ? p.card.repetitions : 0) + 1;
      return {
        ...p, estudada: true, fsrs, vence: fsrs.due, vezes: p.vezes + 1,
        card: { ...p.card, repetitions, vence_em: dia(emMs(fsrs.due)) },
      };
    }),
  };
}

/** "Ler a página", no formato de GET /leitura. null = deck sem página. */
export function leituraDaSessao(sessao) {
  if (!sessao.pagina) return null;
  const palavras = sessao.palavras.map((p) => ({
    palavra: p.palavra, traducao: p.traducao, fala: p.fala, formas: p.formas,
    estado: aprendida(p.fsrs) ? "aprendida" : p.estudada ? "aprendendo" : "nova",
  }));
  return {
    titulo: sessao.titulo, livro: sessao.pagina.livro, texto: sessao.pagina.texto,
    conhece_pct: conhecePct(sessao), aprendidas: palavras.filter(p => p.estado === "aprendida").length, palavras,
  };
}
