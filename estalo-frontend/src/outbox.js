// outbox.js — a "caixa de saída" das respostas de estudo.
//
// Nível 2 do roadmap de resiliência offline. A ideia: uma resposta é
// gravada PRIMEIRO aqui, no próprio aparelho, e só depois enviada. Se não
// houver conexão, ela fica guardada e sobe sozinha quando a internet
// voltar (ou no próximo boot do app). Enquanto isso o usuário pode fechar
// o app à vontade: o que está aqui sobrevive, porque mora no localStorage.
//
// Por que localStorage e não IndexedDB: cada entrada é um punhado de
// campos (uns 150 bytes); mesmo centenas de respostas não chegam perto do
// limite. E o projeto inteiro já guarda estado assim (token, tema,
// snapshot de sessão) -- não vale introduzir um segundo mecanismo.
//
// O que torna isso seguro de re-tentar:
//   - cada entrada carrega um `id` que vai como X-Request-ID; o backend
//     devolve o resultado original em vez de reprocessar (idempotência);
//   - cada entrada carrega `respondidoEm`, e o backend ancora histórico e
//     SM-2 nessa data -- 3 dias de estudo offline não colapsam em "hoje".
import { api, token, NetworkException } from "./api.js";
import { marcarMudanca, sujar } from "./frescor.js";
import { aplicarResposta } from "./offlineDecks.js";

const CHAVE = "estalo_outbox_respostas";

// Teto de segurança: se algo der muito errado (fila nunca esvazia), não
// deixa o localStorage crescer sem limite. Descarta as MAIS ANTIGAS -- as
// recentes são as que ainda têm chance de importar pro usuário.
const MAX_ENTRADAS = 500;

let emVoo = null; // a sincronização em andamento, se houver

// Plano B pra quando o localStorage não aceita gravar (janela anônima,
// armazenamento cheio): a resposta fica pelo menos em memória, e ainda tem
// chance de subir enquanto a aba estiver aberta. Sem isso ela sumiria na
// hora, em silêncio -- que é justamente o pior desfecho possível aqui.
let filaMemoria = [];

function _ler() {
  try {
    const raw = localStorage.getItem(CHAVE);
    if (!raw) return [];
    const lista = JSON.parse(raw);
    return Array.isArray(lista) ? lista : [];
  } catch {
    return []; // localStorage indisponível ou conteúdo corrompido
  }
}

/** Grava a fila persistente. Devolve false se o navegador não deixou. */
function _gravar(lista) {
  try {
    localStorage.setItem(CHAVE, JSON.stringify(lista.slice(-MAX_ENTRADAS)));
    return true;
  } catch {
    return false;
  }
}

/** Tudo que está aguardando envio: o que está no disco + o plano B em memória. */
function _tudo() {
  return [..._ler(), ...filaMemoria];
}

/** Quantas respostas do usuário logado estão aguardando envio. */
export function contar() {
  const uid = token.usuarioId();
  return _tudo().filter(e => e.userId === uid).length;
}

/**
 * Guarda uma resposta pra ser enviada. `respondidoEm` é carimbado AQUI (o
 * momento real em que a pessoa respondeu), não na hora do envio.
 *
 * Devolve `true` se conseguiu gravar em disco (sobrevive a fechar o app) e
 * `false` se caiu no plano B em memória (sobrevive só enquanto a aba viver).
 */
export function enfileirar({ cardId, quality, ignorarElegibilidade = false }) {
  const entrada = {
    id: crypto.randomUUID(),          // vira o X-Request-ID
    userId: token.usuarioId(),
    cardId,
    quality,
    ignorarElegibilidade,
    respondidoEm: new Date().toISOString(),
  };
  marcarMudanca();
  aplicarResposta(cardId, { quality, em: Date.parse(entrada.respondidoEm) }); // a cópia do deck já conta esta resposta
  if (_gravar([..._ler(), entrada])) return true;
  filaMemoria.push(entrada);
  return false;
}

/**
 * Tenta esvaziar a fila do usuário atual.
 *
 * Para no PRIMEIRO erro de rede (não adianta insistir nas outras se a
 * conexão caiu) e deixa o resto guardado pra próxima tentativa. Erro de
 * negócio (4xx -- card apagado, resposta já não faz sentido) descarta a
 * entrada: ela nunca vai passar, e mantê-la travaria a fila pra sempre.
 *
 * Devolve { enviadas, descartadas, restantes }.
 */
/**
 * O servidor recusou agora, mas aceitaria depois?
 *
 * Esta distinção é o que separa "adiar" de "perder o estudo da pessoa". A
 * fila descartava QUALQUER resposta não-rede, e isso incluía:
 *
 *   401/403 -- o token expirou, ou a senha foi trocada em outro aparelho
 *              (token_version). A resposta continua válida; falta crachá.
 *              Era o caso mais cruel: estudou offline, voltou, perdeu.
 *   5xx     -- o servidor tropeçou. Tentar de novo resolve.
 *   429     -- excesso de chamadas: é literalmente "tente mais tarde".
 *
 * O resto (404 card apagado, 422 payload inválido) nunca vai passar --
 * mantê-lo travaria a fila pra sempre, então é descartado mesmo.
 *
 * Sem `status` (erro que não veio de uma resposta HTTP) é tratado como
 * definitivo, igual a antes.
 */
function _vaiPassarDepois(status) {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
}

export function sincronizar() {
  // Quem chega no meio espera a que está em andamento (ela também leva o
  // que for enfileirado enquanto isso), em vez de voltar na hora achando
  // que a resposta já subiu. `descartadas` fica com quem começou, pra o
  // aviso não sair duas vezes.
  if (emVoo) return emVoo.then(() => ({ enviadas: 0, descartadas: 0, restantes: contar() }));
  const uid = token.usuarioId();
  if (!uid) return Promise.resolve({ enviadas: 0, descartadas: 0, restantes: 0 }); // deslogado
  emVoo = _esvaziar(uid);
  return emVoo;
}

async function _esvaziar(uid) {
  let enviadas = 0;
  let descartadas = 0;
  // Com a fila vazia, tudo abaixo rodaria antes de `emVoo` receber esta
  // promessa -- e o finally a apagaria cedo demais, travando a fila.
  await null;
  try {
    // Ordem cronológica: respostas do mesmo card precisam ser aplicadas na
    // sequência em que aconteceram pro SM-2 fazer sentido.
    for (;;) {
      const entrada = _tudo().find(e => e.userId === uid);
      if (!entrada) break;
      try {
        const resultado = await api.responderCard(
          entrada.cardId,
          entrada.quality,
          entrada.ignorarElegibilidade,
          entrada.id,
          entrada.respondidoEm,
        );
        enviadas++;
        marcarMudanca();
        // Agora com a data de verdade, a que o servidor calculou -- a não
        // ser que já exista resposta mais nova do mesmo card na fila.
        const outra = _tudo().some(e => e.userId === uid && e.cardId === entrada.cardId && e.id !== entrada.id);
        if (!outra) aplicarResposta(entrada.cardId, { resultado });
      } catch (e) {
        if (e instanceof NetworkException) break; // conexão caiu: para e guarda o resto
        if (_vaiPassarDepois(e.status)) {
          // A resposta é válida; o que falta é outra coisa (crachá novo,
          // servidor de pé). Guarda e para -- as próximas da fila baterão
          // no mesmo muro, e reenviar é seguro: o X-Request-ID torna o
          // reenvio idempotente no backend.
          console.warn(`[outbox] adiando ${contar()} resposta(s): servidor respondeu ${e.status}`);
          break;
        }
        console.error("[outbox] descartando resposta que o servidor recusou:", e.message);
        descartadas++;
        sujar("conta", "decks"); // a cópia contou uma resposta que não valeu
      }
      // Uma por uma, e relendo do disco: fechar o app no meio não reenvia o
      // que já foi, e o que entrou na fila durante o await não se perde.
      _gravar(_ler().filter(e => e.id !== entrada.id));
      filaMemoria = filaMemoria.filter(e => e.id !== entrada.id);
    }
  } finally {
    emVoo = null;
  }
  return { enviadas, descartadas, restantes: contar() };
}
