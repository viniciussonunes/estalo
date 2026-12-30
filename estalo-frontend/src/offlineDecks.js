// offlineDecks.js — os decks que o usuário baixou pra estudar sem internet.
//
// Nível 3B do roadmap de resiliência offline. O Nível 2 já garantia que a
// RESPOSTA não se perde; aqui o que passa a sobreviver é o CONTEÚDO: dá
// pra abrir o app no avião e estudar um deck do zero.
//
// Dois armazenamentos, de propósito:
//
//   - localStorage guarda o REGISTRO (id, título, quando baixou). É
//     pequeno, é síncrono, e o Dashboard precisa dele na hora de desenhar
//     a lista e os ícones -- ler isso de forma assíncrona faria a tela
//     piscar a cada render.
//   - Cache API guarda os DADOS dos cards (podem ser centenas de cards com
//     alternativas e explicações -- muito pro limite de ~5MB do
//     localStorage, e é exatamente pra isso que a Cache API existe).
//
// Não usa IndexedDB porque a Cache API resolve com API menor e sem
// dependência nova; o projeto inteiro é sem bibliotecas de estado.
import { api, token } from "./api.js";
import { continuaValendo, sujar } from "./frescor.js";
import { responderNaSessao } from "./ingles.js";

const CHAVE_REGISTRO = "estalo_decks_offline";
const CACHE_DADOS = "estalo-deck-dados";

// URL sintética (nunca vai à rede) usada só como chave dentro da Cache API,
// que indexa por Request. Inclui o usuário pra não misturar contas no mesmo
// navegador -- mesma preocupação do outbox.js.
function _chaveCache(userId, deckId) {
  return `/offline/u${userId}/deck/${deckId}`;
}

function _lerRegistro() {
  try {
    return JSON.parse(localStorage.getItem(CHAVE_REGISTRO) || "{}");
  } catch {
    return {};
  }
}

function _gravarRegistro(reg) {
  try {
    localStorage.setItem(CHAVE_REGISTRO, JSON.stringify(reg));
    return true;
  } catch {
    return false;
  }
}

function _chaveRegistro(userId, deckId) {
  return `${userId}:${deckId}`;
}

/** Decks baixados pelo usuário logado: { [deckId]: { deck, baixadoEm, totalCards } } */
export function listarBaixados() {
  const uid = token.usuarioId();
  if (!uid) return {};
  const reg = _lerRegistro();
  const meus = {};
  for (const [chave, valor] of Object.entries(reg)) {
    const [u, d] = chave.split(":");
    if (u === String(uid)) meus[d] = valor;
  }
  return meus;
}

export function estaBaixado(deckId) {
  const uid = token.usuarioId();
  return uid ? Boolean(_lerRegistro()[_chaveRegistro(uid, deckId)]) : false;
}

/**
 * Baixa (ou atualiza) um deck pra uso offline: busca os cards e as stats e
 * guarda tudo localmente. Precisa de internet -- é a chamada que o usuário
 * dispara de propósito, e também a que roda sozinha ao abrir um deck já
 * baixado estando online (decisão do usuário: manter atualizado sem ele
 * precisar pensar nisso).
 */
export async function baixarDeck(deck) {
  const uid = token.usuarioId();
  if (!uid) throw new Error("Sem usuário logado.");

  // exigirRede: baixar é a ação que EXISTE pra trazer da rede; cair na
  // cópia local aqui significaria regravar o que já estava guardado e
  // carimbar "baixado agora" numa cópia velha. Hoje a UI não deixa isso
  // acontecer (os botões de baixar ficam desabilitados quando a conexão
  // não está ok), mas a invariante é desta função, não da tela: basta a
  // conexão degradar DEPOIS do clique pra leitura cair no prazo de 3s e
  // servir a própria cópia (ver _lerComCopia).
  // As duas leituras já guardam o que trazem (ver guardarCardsDoDeck).
  // stats é enfeite: se falhar, o deck ainda serve pra estudar.
  // A sessão de inglês já traz os cards junto.
  const cards = deck.formato === "vocabulario"
    ? (await api.sessaoIngles(deck.id, { exigirRede: true })).palavras.map(p => p.card)
    : await api.listarCards(deck.id, { exigirRede: true });
  await api.statsEstudo(deck.id, { exigirRede: true }).catch(() => null);
  if (!(await lerCardsDoDeck(deck.id))) {
    // A pessoa mexeu em algo durante o download e a leitura foi recusada.
    await guardarCardsDoDeck(deck.id, cards, 0);
  }

  const reg = _lerRegistro();
  reg[_chaveRegistro(uid, deck.id)] = {
    deck,
    baixadoEm: new Date().toISOString(),
    totalCards: cards.length,
  };
  _gravarRegistro(reg);
  return cards.length;
}

/** Remove o deck do armazenamento offline (não mexe em nada no servidor). */
export async function removerDeck(deckId) {
  const uid = token.usuarioId();
  if (!uid) return;
  const reg = _lerRegistro();
  delete reg[_chaveRegistro(uid, deckId)];
  _gravarRegistro(reg);
  await _apagarCopia(uid, deckId);
}

// ===================================================================
//  Cópia dos cards (decks baixados e decks abertos há pouco)
// ===================================================================
//
// Todo deck aberto fica guardado sozinho, pra reabrir na hora e funcionar
// se o sinal cair. É diferente de "baixado" (escolha da pessoa, com selo e
// lista em /conta): a guarda automática tem teto e sai quando ela sai da
// conta.
const CHAVE_ABERTOS = "estalo_decks_abertos"; // { "uid:deckId": último uso }
const MAX_ABERTOS = 60;

function _lerAbertos() {
  try { return JSON.parse(localStorage.getItem(CHAVE_ABERTOS) || "{}"); } catch { return {}; }
}
function _gravarAbertos(m) {
  try { localStorage.setItem(CHAVE_ABERTOS, JSON.stringify(m)); } catch { /* sem disco */ }
}

const memoria = new Map(); // chave do cache -> { cards, stats, buscadoEm, diaStats }
const deckDoCard = new Map(); // `${uid}:${cardId}` -> deckId, montado na 1ª resposta
let indexado = null;

// Tudo que lê ou escreve a cópia passa por aqui, em ordem: duas respostas
// seguidas leem-mudam-gravam o mesmo deck, e em paralelo uma apagaria a outra.
let vez = Promise.resolve();
function _naVez(fn) {
  const p = vez.then(fn);
  vez = p.catch(() => {});
  return p;
}

async function _lerCopia(uid, deckId) {
  const chave = _chaveCache(uid, deckId);
  if (memoria.has(chave)) return memoria.get(chave);
  try {
    const resp = await (await caches.open(CACHE_DADOS)).match(chave);
    const copia = resp ? await resp.json() : null;
    if (!copia?.cards) return null;
    memoria.set(chave, copia);
    return copia;
  } catch {
    return null;
  }
}

async function _gravarCopia(uid, deckId, copia) {
  const chave = _chaveCache(uid, deckId);
  memoria.set(chave, copia);
  try {
    await (await caches.open(CACHE_DADOS)).put(chave, new Response(JSON.stringify(copia), {
      headers: { "Content-Type": "application/json" },
    }));
  } catch {
    // Cache API indisponível ou cheia: vale o que está em memória.
  }
}

async function _apagarCopia(uid, deckId) {
  return _naVez(async () => {
    const abertos = _lerAbertos();
    delete abertos[_chaveRegistro(uid, deckId)];
    _gravarAbertos(abertos);
    memoria.delete(_chaveCache(uid, deckId));
    try { await (await caches.open(CACHE_DADOS)).delete(_chaveCache(uid, deckId)); } catch { /* o registro já saiu */ }
  });
}

function _hoje() {
  return _dia(new Date());
}
function _dia(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function _daquiA(dias) {
  const d = new Date();
  d.setDate(d.getDate() + dias);
  return _dia(d);
}

/** Mesma conta de GET /study/decks/{id}/stats (routers/study.py), a partir dos cards. */
export function statsDosCards(cards) {
  const hoje = _hoje();
  const s = { novos: 0, validando: 0, dominados: 0, criticos: 0, hoje: 0, due_now: 0 };
  for (const c of cards) {
    const reps = c.repetitions ?? 0;
    if (reps === 0) s.novos++; else if (reps === 1) s.validando++; else s.dominados++;
    if (!c.vence_em) s.due_now++;
    else if (c.vence_em < hoje) { s.criticos++; s.due_now++; }
    else if (c.vence_em === hoje) { s.hoje++; s.due_now++; }
  }
  return { total_cards: cards.length, ...s, new_cards: s.novos, validating: s.validando, dominated: s.dominados };
}

const _valeAinda = (copia, deckId) => continuaValendo(copia.buscadoEm, "decks", `deck:${deckId}`);

export function lerCardsDoDeck(deckId) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve(null);
  return _naVez(async () => {
    const copia = await _lerCopia(uid, deckId);
    return copia && { dados: copia.cards, buscadoEm: copia.buscadoEm, fresca: _valeAinda(copia, deckId) };
  });
}

export function lerStatsDoDeck(deckId) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve(null);
  return _naVez(async () => {
    const copia = await _lerCopia(uid, deckId);
    if (!copia) return null;
    // Virou o dia: "vence hoje" de ontem é atrasado agora.
    const dados = copia.stats && copia.diaStats === _hoje() ? copia.stats : statsDosCards(copia.cards);
    return { dados, buscadoEm: copia.buscadoEm, fresca: _valeAinda(copia, deckId) };
  });
}

/** `inicio`: quando a leitura começou (ver frescor.js). `junto`: o que mais
 *  entra na mesma gravação (a sessão de inglês). */
export function guardarCardsDoDeck(deckId, cards, inicio, junto = {}) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve();
  return _naVez(async () => {
    const antes = await _lerCopia(uid, deckId);
    await _gravarCopia(uid, deckId, { stats: null, diaStats: null, ...antes, cards, buscadoEm: inicio, ...junto });
    for (const c of cards) deckDoCard.set(`${uid}:${c.id}`, deckId);

    const reg = _lerRegistro();
    const baixado = reg[_chaveRegistro(uid, deckId)];
    if (baixado) {
      _gravarRegistro({ ...reg, [_chaveRegistro(uid, deckId)]: { ...baixado, baixadoEm: new Date().toISOString(), totalCards: cards.length } });
    }
    const abertos = _lerAbertos();
    abertos[_chaveRegistro(uid, deckId)] = Date.now();
    const sobrando = Object.entries(abertos).filter(([k]) => !reg[k])
      .sort((a, b) => b[1] - a[1]).slice(MAX_ABERTOS);
    for (const [k] of sobrando) {
      delete abertos[k];
      const [u, d] = k.split(":");
      memoria.delete(_chaveCache(u, d));
      try { await (await caches.open(CACHE_DADOS)).delete(_chaveCache(u, d)); } catch { /* fica pra próxima */ }
    }
    _gravarAbertos(abertos);
  });
}

/** A sessão de inglês guardada: { dados, buscadoEm, fresca } ou null. */
export function lerIngles(deckId) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve(null);
  return _naVez(async () => {
    const guardada = (await _lerCopia(uid, deckId))?.ingles;
    return guardada ? { ...guardada, fresca: _valeAinda(guardada, deckId) } : null;
  });
}

/** Guarda a sessão e, com ela, os cards e os números do deck. */
export function guardarIngles(deckId, dados, inicio) {
  const cards = dados.palavras.map(p => p.card);
  return guardarCardsDoDeck(deckId, cards, inicio, {
    ingles: { dados, buscadoEm: inicio }, stats: statsDosCards(cards), diaStats: _hoje(),
  });
}

export function guardarStatsDoDeck(deckId, stats) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve();
  return _naVez(async () => {
    const copia = await _lerCopia(uid, deckId);
    if (copia) await _gravarCopia(uid, deckId, { ...copia, stats, diaStats: _hoje() });
  });
}

/** Ids dos decks que dá pra estudar sem internet: baixados + abertos há pouco. */
export function decksDisponiveis() {
  const uid = token.usuarioId();
  const ids = new Set(Object.keys(listarBaixados()));
  for (const k of Object.keys(_lerAbertos())) {
    const [u, d] = k.split(":");
    if (u === String(uid)) ids.add(d);
  }
  return ids;
}

/** Ao sair da conta: fica só o que a pessoa escolheu baixar. */
export function esquecerAbertos() {
  const uid = String(token.usuarioId());
  const reg = _lerRegistro();
  for (const k of Object.keys(_lerAbertos())) {
    const [u, d] = k.split(":");
    if (u === uid && !reg[k]) _apagarCopia(u, d);
  }
}

/**
 * Conta uma resposta na cópia do deck: sem isto, o card estudado voltaria
 * como pendente até o servidor confirmar (ou o dia inteiro, sem internet).
 *
 * Com `quality` (na hora de responder) a data é estimada pela mesma regra do
 * servidor; com `resultado` (quando ele confirma), é a de verdade.
 */
export function aplicarResposta(cardId, { quality, resultado, em = Date.now() }) {
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve();
  return _naVez(async () => {
    const deckId = await _acharDeck(uid, cardId);
    const copia = deckId === undefined ? null : await _lerCopia(uid, deckId);
    const card = copia?.cards.find(c => c.id === cardId);
    if (!card) { sujar("numeros"); return; } // deck não guardado: os números só o servidor sabe

    let muda;
    let { ingles } = copia;
    if (resultado?.next_due) {
      const venc = new Date(/Z$|[+-]\d\d:\d\d$/.test(resultado.next_due) ? resultado.next_due : `${resultado.next_due}Z`);
      muda = { repetitions: resultado.repetitions, vence_em: _dia(venc) };
    } else if (quality === undefined) {
      return;
    } else if (_ehVocabulario(deckId) || ingles) {
      // O inglês tem outra regra (FSRS). Sem a sessão guardada, só o servidor sabe.
      if (!ingles) return;
      ingles = { ...ingles, dados: responderNaSessao(ingles.dados, cardId, quality, em) };
      const novo = ingles.dados.palavras.find(p => p.card.id === cardId)?.card;
      if (!novo) return;
      muda = { repetitions: novo.repetitions, vence_em: novo.vence_em };
    } else if (quality < 3) {
      muda = { repetitions: 0, vence_em: _hoje() }; // errou: volta hoje mesmo
    } else {
      const reps = card.repetitions ?? 0;
      muda = { repetitions: reps + 1, vence_em: _daquiA(reps === 0 ? 1 : 6) };
    }
    const cards = copia.cards.map(c => (c.id === cardId ? { ...c, ...muda } : c));
    const stats = statsDosCards(cards);
    await _gravarCopia(uid, deckId, { ...copia, cards, ingles, stats, diaStats: _hoje() });
    _trocarNoRetrato(deckId, stats);
  });
}

async function _acharDeck(uid, cardId) {
  const chave = `${uid}:${cardId}`;
  if (!deckDoCard.has(chave) && indexado !== uid) {
    for (const d of decksDisponiveis()) {
      for (const c of (await _lerCopia(uid, d))?.cards ?? []) deckDoCard.set(`${uid}:${c.id}`, Number(d));
    }
    indexado = uid;
  }
  return deckDoCard.get(chave);
}

const _ehVocabulario = (deckId) => _retrato()?.decks?.find(d => d.id === deckId)?.formato === "vocabulario";

// ===================================================================
//  Retrato da conta (pastas, decks, números)
// ===================================================================
//
// Diferente dos downloads acima, isto NÃO é escolha do usuário: é uma
// cópia do formato da conta, atualizada sozinha toda vez que o Dashboard
// carrega com internet.
//
// Existe pra que ficar offline não mude a CARA do app. Antes, sem rede, o
// Dashboard virava uma lista chapada dos decks baixados -- sem hierarquia,
// sem trilha de navegação, e com o deck aparecendo em qualquer pasta que
// você abrisse, porque a lista ignorava a pasta dele. Informação errada é
// pior que informação ausente.
//
// Com o retrato, offline você vê exatamente a mesma tela: mesmas pastas,
// mesma trilha, mesmos decks nos lugares certos. A única diferença é que
// só dá pra ESTUDAR o que foi baixado.
//
// É um retrato, não a verdade: mostra como a conta estava no último
// acesso com internet. Como toda mutação (criar/renomear/mover/excluir)
// fica desabilitada offline, ele não sai de sincronia sozinho.
const CHAVE_RETRATO = "estalo_retrato_offline";

/** Guarda pedaços do retrato ({ pastas, decks, stats, heatmap, streak }). */
export function guardarRetrato(pedacos, inicio = Date.now()) {
  const uid = token.usuarioId();
  if (!uid) return;
  try {
    const todos = JSON.parse(localStorage.getItem(CHAVE_RETRATO) || "{}");
    const antes = todos[uid] || {};
    const em = { ...antes.em };
    for (const campo of Object.keys(pedacos)) em[campo] = inicio;
    todos[uid] = { ...antes, ...pedacos, em, salvoEm: new Date().toISOString() };
    localStorage.setItem(CHAVE_RETRATO, JSON.stringify(todos));
  } catch {
    // Sem espaço/permissão: offline cai no estado antigo de "não carregou".
  }
}

function _retrato() {
  const uid = token.usuarioId();
  if (!uid) return null;
  try {
    return JSON.parse(localStorage.getItem(CHAVE_RETRATO) || "{}")[uid] ?? null;
  } catch {
    return null;
  }
}

/** Os números de um deck mudaram por uma resposta dada aqui. */
function _trocarNoRetrato(deckId, stats) {
  const r = _retrato();
  if (r?.stats?.[deckId]) guardarRetrato({ stats: { ...r.stats, [deckId]: stats } }, r.em?.stats ?? 0);
  sujar("sequencia"); // ofensiva e calendário do dia: só o servidor conta
}

/** { dados, buscadoEm, fresca } de um pedaço do retrato, ou null. */
export function lerRetrato(campo) {
  const r = _retrato();
  const dados = r?.[campo];
  if (dados === undefined || dados === null) return null;
  const buscadoEm = r.em?.[campo];
  let fresca;
  if (campo === "pastas" || campo === "decks") {
    fresca = continuaValendo(buscadoEm, "conta");
  } else {
    // Número de ontem não abre a tela de hoje: "tudo em dia" ontem pode ser
    // 20 cards vencidos agora, e quem acredita nisso pula o dia.
    const escopos = campo === "stats" ? ["conta", "numeros"] : ["conta", "numeros", "sequencia"];
    fresca = continuaValendo(buscadoEm, ...escopos) && _dia(new Date(buscadoEm)) === _hoje();
  }
  return { dados, buscadoEm, fresca };
}

/**
 * Os números de todos os decks, valendo pra HOJE. Virou o dia sem falar com
 * o servidor: o que venceria hoje venceu, e a conta é refeita com os cards
 * guardados. Sem isto, abrir sem internet de manhã mostrava o "tudo em dia"
 * de ontem.
 */
export async function lerNumeros() {
  const r = lerRetrato("stats");
  if (!r?.buscadoEm || _dia(new Date(r.buscadoEm)) === _hoje()) return r;
  const dados = {};
  let sabeTudo = continuaValendo(r.buscadoEm, "conta", "numeros");
  for (const [id, s] of Object.entries(r.dados)) {
    const copia = await lerCardsDoDeck(Number(id));
    const estudado = s.validando + s.dominados + s.criticos + s.hoje > 0;
    if (estudado && !copia?.fresca) sabeTudo = false;
    dados[id] = copia ? statsDosCards(copia.dados) : { ...s, criticos: s.criticos + s.hoje, hoje: 0 };
  }
  return { dados, buscadoEm: r.buscadoEm, fresca: sabeTudo };
}
