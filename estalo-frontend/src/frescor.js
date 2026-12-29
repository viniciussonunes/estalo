// frescor.js — quando a cópia guardada no aparelho pode aparecer ANTES da
// resposta do servidor.
//
// As telas abrem com a cópia local e se atualizam por trás (ver _lerComCopia
// em api.js). Isso só é honesto se a cópia não contradisser o que a pessoa
// acabou de fazer. Dois controles, sem estado em tela nenhuma:
//
//  - geração: muda a cada ação da pessoa (responder, criar, apagar...). Uma
//    leitura que COMEÇOU antes da ação e chega depois dela traz o mundo
//    antigo: é descartada, em vez de desfazer na tela o que foi feito.
//  - "suja": criar, renomear, mover ou apagar deixa a cópia desatualizada de
//    um jeito que o app não sabe corrigir sozinho. Até chegar uma leitura
//    nova, aquela cópia volta a ser só reserva pra falta de internet.
//
// Responder um card NÃO suja: a própria resposta é aplicada na cópia (ver
// aplicarResposta em offlineDecks.js).
const CHAVE = "estalo_copia_suja";

let geracao = 0;
export const geracaoAtual = () => geracao;
export const marcarMudanca = () => { geracao++; };

function _ler() {
  try { return JSON.parse(localStorage.getItem(CHAVE) || "{}"); } catch { return {}; }
}

/** Escopos: "conta" (pastas, decks, números), "numeros", "decks" (os cards
 *  de todos) e "deck:<id>". */
export function sujar(...escopos) {
  marcarMudanca();
  const mapa = _ler();
  for (const e of escopos) mapa[e] = Date.now();
  try { localStorage.setItem(CHAVE, JSON.stringify(mapa)); } catch { /* sem disco: vale o que der */ }
}

/** A leitura feita em `buscadoEm` é posterior à última mudança nesses escopos? */
export function continuaValendo(buscadoEm, ...escopos) {
  if (!buscadoEm) return false;
  const mapa = _ler();
  return escopos.every(e => !(mapa[e] >= buscadoEm));
}

/** O que uma escrita no servidor desatualiza. null = nada que esteja guardado. */
export function escoposDaEscrita(caminho) {
  const p = caminho.split("?")[0];
  if (/\/(audio|tutor|explicar|conferir)(\/|$)/.test(p)) return null;
  let m = p.match(/^\/study\/decks\/(\d+)\/(quiz|reveal)$/);
  if (m) return [`deck:${m[1]}`];
  if (p === "/study/cards/enrich") return ["decks"];
  m = p.match(/^\/(?:decks\/(\d+)\/cards|vocabulario\/decks\/(\d+)\/palavras)/);
  if (m) return ["conta", `deck:${m[1] ?? m[2]}`];
  if (/^\/cards\/\d+$/.test(p)) return ["conta", "decks"];
  if (/^\/(folders|decks|vocabulario\/decks|import)(\/|$)/.test(p)) return ["conta"];
  return null;
}
