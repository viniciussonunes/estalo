// revisaoGeral.js — a Revisão Geral ("Estudar Tudo" / "Estudar Pasta") montada
// no aparelho, a partir dos decks guardados (ver offlineDecks.js).
//
// Mesma regra de GET /study/global-reviews (routers/study.py): só card já
// estudado e vencido até hoje, sem os decks de inglês, por pasta, deck e
// atraso. Se mudar lá, muda aqui.
import { api, NetworkException } from "./api.js";
import { estaOnline } from "./conexao.js";
import { lerCardsDoDeck, lerIngles, lerRetrato, statsDosCards } from "./offlineDecks.js";
import { contar, sincronizar } from "./outbox.js";

const RECENTE_MS = 10 * 60 * 1000;
const ESPERA_REDE_MS = 1200;
const PRAZO_REDE_MS = 4000;
const REFRESCAR_MS = 24 * 60 * 60 * 1000;
// Menor que MAX_ABERTOS: guardar a revisão não pode expulsar os decks que a
// pessoa abriu.
const MAX_GUARDADOS = 40;
const MAX_INGLES = 10;

function hojeLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const pendentes = (s) => (s?.criticos ?? 0) + (s?.hoje ?? 0);
const jaEstudado = (s) => pendentes(s) + (s?.validando ?? 0) + (s?.dominados ?? 0) > 0;
const CONTAGENS = ["total_cards", "novos", "validando", "dominados", "criticos", "hoje"];

/** Os números do servidor, que o Início já busca, denunciam a cópia que
 *  ficou para trás (estudo em outro aparelho) sem baixar deck nenhum. */
function emDia(copia, numeros, numerosEm) {
  if (!copia?.fresca) return false;
  if (!numeros || copia.buscadoEm >= numerosEm) return true;
  const daCopia = statsDosCards(copia.dados);
  return CONTAGENS.every(c => (daCopia[c] ?? 0) === (numeros[c] ?? 0));
}

function achatar(pastas, saida = new Map()) {
  for (const p of pastas ?? []) { saida.set(p.id, p); achatar(p.children, saida); }
  return saida;
}

/**
 * { cards, completa, recente }, ou null se a conta nunca abriu aqui.
 * `completa` = nenhum card vencido pode ter ficado de fora. Sem isso não dá
 * pra afirmar que a pessoa zerou o dia.
 */
export async function lerRevisaoLocal(folderId = null, soComQuiz = false) {
  const decks = lerRetrato("decks");
  const pastas = lerRetrato("pastas");
  if (!decks || !pastas) return null;
  const numeros = lerRetrato("stats");

  const todas = achatar(pastas.dados);
  if (folderId && !todas.has(folderId)) return null;
  const alcance = folderId ? achatar([todas.get(folderId)]) : null;
  const pastaDe = (d) => todas.get(d.folder_id);
  const escolhidos = decks.dados
    .filter(d => d.formato !== "vocabulario" && (!alcance || alcance.has(d.folder_id)))
    .sort((a, b) => Number(!pastaDe(a)) - Number(!pastaDe(b))
      || (pastaDe(a)?.name ?? "").localeCompare(pastaDe(b)?.name ?? "")
      || a.title.localeCompare(b.title));

  const hoje = hojeLocal();
  const cards = [];
  let completa = decks.fresca && pastas.fresca;
  for (const deck of escolhidos) {
    const s = numeros?.dados[deck.id];
    const copia = await lerCardsDoDeck(deck.id);
    if (!copia) {
      // Sem cópia, só vale "não tem nada aqui" se o número for de hoje, ou
      // se o deck nunca foi estudado (esse não vence sozinho).
      const nadaVencido = s && numeros.fresca ? pendentes(s) === 0 : s && !jaEstudado(s);
      if (!nadaVencido && deck.total_cards !== 0) completa = false;
      continue;
    }
    if (numeros?.fresca ? !emDia(copia, s, numeros.buscadoEm) : !copia.fresca) completa = false;
    const vencidos = copia.dados
      .filter(c => c.vence_em && c.vence_em <= hoje)
      .sort((a, b) => a.vence_em.localeCompare(b.vence_em));
    for (const c of vencidos) {
      // Sem internet não dá pra gerar o quiz que falta: o card ocuparia
      // lugar no lote sem poder aparecer.
      if (soComQuiz && !(c.options?.length >= 3 && c.explanation)) { completa = false; continue; }
      cards.push({ ...c, deck_name: deck.title, deck_color: pastaDe(deck)?.color ?? null });
    }
  }
  const recente = !!numeros?.fresca && Date.now() - numeros.buscadoEm < RECENTE_MS;
  return { cards, completa, recente };
}

const daRede = (folderId, opcoes) => api.proximaRevisaoGlobal(folderId, opcoes)
  .then(lista => lista.map(({ card_id, ...c }) => ({ ...c, id: card_id })));

/** O próximo lote. Na hora quando o aparelho sabe tudo; senão, pergunta ao
 *  servidor e fica com o que está guardado se ele não responder. */
export async function buscarRevisao(folderId, limite) {
  // Com resposta por enviar, o servidor devolveria cards já respondidos.
  if (contar() > 0 && estaOnline()) {
    await Promise.race([sincronizar(), new Promise(r => setTimeout(r, ESPERA_REDE_MS))]);
  }
  const semServidor = !estaOnline() || contar() > 0;
  const local = await lerRevisaoLocal(folderId, semServidor);
  const lote = local?.cards.slice(0, limite) ?? [];

  if (lote.length > 0) {
    if (semServidor || (local.completa && local.recente)) return lote;
    if (local.completa) {
      const rede = daRede(folderId).catch(() => null);
      return (await Promise.race([rede, new Promise(r => setTimeout(r, ESPERA_REDE_MS, null))])) ?? lote;
    }
  }
  try {
    return await daRede(folderId, lote.length > 0 ? { prazoMs: PRAZO_REDE_MS } : {});
  } catch (e) {
    if (!(e instanceof NetworkException)) throw e;
    if (lote.length > 0 || local?.completa) return lote;
    throw new Error("Os cards desta revisão ainda não estão guardados neste aparelho. Abra o Estalo com internet uma vez e eles ficam prontos.");
  }
}

/** O que sobrou depois de um lote com respostas ainda por enviar. null =
 *  não dá pra saber. */
export async function restanteSemServidor(folderId, limite) {
  const local = await lerRevisaoLocal(folderId, true);
  if (!local || (local.cards.length === 0 && !local.completa)) return null;
  return local.cards.slice(0, limite);
}

let agendado = null;
let guardando = false;

/**
 * Deixa a revisão pronta pra funcionar sem internet: guarda, um por vez e em
 * segundo plano, os decks já estudados que faltam ou ficaram pra trás. Os
 * que não venceram também entram: é a revisão de amanhã.
 */
export function prepararRevisao(aoGuardar) {
  clearTimeout(agendado);
  agendado = setTimeout(() => _guardar(aoGuardar), 1500);
}

async function _guardar(aoGuardar) {
  if (guardando || navigator.connection?.saveData) return;
  guardando = true;
  let guardou = false;
  try {
    if (!estaOnline() || (await sincronizar()).restantes > 0) return;
    const numeros = lerRetrato("stats");
    if (!numeros?.fresca) return;
    const decks = (lerRetrato("decks")?.dados ?? [])
      .filter(d => d.formato !== "vocabulario" && jaEstudado(numeros.dados[d.id]))
      .sort((a, b) => pendentes(numeros.dados[b.id]) - pendentes(numeros.dados[a.id]))
      .slice(0, MAX_GUARDADOS);
    // Inglês primeiro: são poucos decks e a sessão guardada é o que faz a
    // revisão abrir sem internet. Os ainda não começados também entram.
    const ingles = (lerRetrato("decks")?.dados ?? [])
      .filter(d => d.formato === "vocabulario" && d.total_cards !== 0)
      .sort((a, b) => pendentes(numeros.dados[b.id]) - pendentes(numeros.dados[a.id]))
      .slice(0, MAX_INGLES);
    for (const deck of ingles) {
      const [sessao, copia] = [await lerIngles(deck.id), await lerCardsDoDeck(deck.id)];
      if (sessao?.fresca && emDia(copia, numeros.dados[deck.id], numeros.buscadoEm)
        && Date.now() - sessao.buscadoEm < REFRESCAR_MS) continue;
      if (!estaOnline() || contar() > 0) return;
      await api.sessaoIngles(deck.id, { exigirRede: true, segundoPlano: true });
      guardou = true;
    }
    for (const deck of decks) {
      const copia = await lerCardsDoDeck(deck.id);
      if (emDia(copia, numeros.dados[deck.id], numeros.buscadoEm)
        && Date.now() - copia.buscadoEm < REFRESCAR_MS) continue;
      if (!estaOnline() || contar() > 0) return;
      await api.listarCards(deck.id, { exigirRede: true, segundoPlano: true });
      guardou = true;
    }
  } catch (e) {
    // Ninguém pediu isto: fica pra próxima abertura do Início.
    console.warn("[revisão] não deu pra guardar todos os decks:", e.message);
  } finally {
    guardando = false;
    if (guardou) aoGuardar?.();
  }
}
