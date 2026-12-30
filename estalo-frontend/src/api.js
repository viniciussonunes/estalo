// api.js — o ponto único de contato com o backend.
//
// Toda conversa com a API passa por aqui. Isso centraliza duas coisas chatas
// que senão você repetiria em toda tela: o endereço base e o crachá (token).

import { estaOnline, marcarLenta, marcarQueda, registrarResposta } from "./conexao.js";
import { escoposDaEscrita, geracaoAtual, sujar } from "./frescor.js";
import { marcarSessaoExpirada } from "./sessao.js";

const BASE = import.meta.env.VITE_API_URL || "http://localhost:8000";

// Calculado uma vez (não muda durante a sessão) — nome IANA do fuso do
// navegador (ex: "America/Sao_Paulo"), mandado em toda request pra o
// backend saber onde cai a meia-noite de "hoje" pra esse usuário (streak,
// crítico/hoje, elegibilidade de resposta). Nunca é usado pra armazenar
// nada — o banco continua sempre em UTC.
const FUSO_HORARIO = Intl.DateTimeFormat().resolvedOptions().timeZone;

// Lançada quando o backend recusa uma chamada por limite diário de tokens
// de IA estourado (HTTP 429 -- ver Quota Manager em app/services/ai.py).
// Classe própria (não um Error genérico) pra quem chama poder decidir
// tratar isso de um jeito diferente de "deu erro qualquer" (ver
// pedirTutor em Aprender.jsx).
export class QuotaExceededException extends Error {
  constructor(message) {
    super(message);
    this.name = "QuotaExceededException";
  }
}

// Lançada quando o fetch falha por REDE (servidor inalcançável, sem
// internet) -- distinta de um erro de negócio vindo do backend. Classe
// própria pra quem chama poder decidir re-tentar (ver comRetry em
// Aprender.jsx): erro de rede é transitório, erro de negócio (4xx) não.
export class NetworkException extends Error {
  constructor(message = "Sem conexão com o servidor.") {
    super(message);
    this.name = "NetworkException";
  }
}

// Uma leitura passou do prazo e foi abortada (só acontece quando existe
// cópia local pra servir no lugar -- ver _lerComCopia). Subclasse
// de NetworkException de propósito: pra quem trata "caiu", rede lenta
// demais é a mesma coisa.
export class ConexaoLentaException extends NetworkException {
  constructor() {
    super("Conexão lenta demais com o servidor.");
    this.name = "ConexaoLentaException";
  }
}

// O crachá fica guardado no navegador (localStorage), então o login
// "gruda" mesmo se você recarregar a página.
export const token = {
  get: () => localStorage.getItem("estalo_token"),
  set: (t) => localStorage.setItem("estalo_token", t),
  clear: () => localStorage.removeItem("estalo_token"),

  /**
   * Id do usuário dono do token atual (claim `sub` do JWT), ou null.
   *
   * Lê o payload SEM validar assinatura -- e tudo bem: isto não é controle
   * de acesso (quem valida é o backend, em toda request). É só pra a fila
   * offline saber de QUEM é cada resposta guardada, e não tentar enviar as
   * respostas de uma conta usando o token de outra que logou depois no
   * mesmo navegador (ver outbox.js).
   */
  usuarioId: () => {
    const t = localStorage.getItem("estalo_token");
    if (!t) return null;
    try {
      const payload = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return payload.sub ?? null;
    } catch {
      return null;
    }
  },
};

// Função base: monta a requisição, anexa o crachá e trata erro.
async function request(path, { method = "GET", body, form, headers: extra, prazoMs, avisarLentaMs, segundoPlano = false, binario = false } = {}) {
  const headers = { "X-User-Timezone": FUSO_HORARIO, ...extra };
  const t = token.get();
  if (t) headers["Authorization"] = `Bearer ${t}`;

  let payload;
  if (form) {
    // O login do FastAPI espera dados de formulário, não JSON.
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(form).toString();
  } else if (body) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  // prazoMs: quem chama só o usa quando tem uma alternativa pra servir no
  // lugar (a cópia local) -- sem alternativa, esperar é a resposta honesta.
  const controle = prazoMs ? new AbortController() : null;
  const cronometro = controle ? setTimeout(() => controle.abort(), prazoMs) : null;
  // avisarLentaMs: a faixa de conexão lenta aparece, mas a leitura segue.
  const aviso = avisarLentaMs ? setTimeout(marcarLenta, avisarLentaMs) : null;
  // Antes E depois da escrita: uma leitura que comece no meio dela pode
  // trazer o mundo antigo ou o novo, e não dá pra saber qual.
  const suja = method === "GET" ? null : escoposDaEscrita(path);
  if (suja) sujar(...suja);
  const inicio = Date.now();
  let resp;
  try {
    resp = await fetch(`${BASE}${path}`, { method, headers, body: payload, signal: controle?.signal });
    // Respondeu: existe servidor do outro lado. Tira a faixa de offline
    // se ela estiver na tela -- ou põe a de "lenta", se demorou demais.
    // Só leituras julgam a demora (ver conexao.js).
    // Leitura que ninguém está esperando pode demorar: não é sinal de rede ruim.
    registrarResposta(Date.now() - inicio, method === "GET" && !segundoPlano);
  } catch (falhaDeRede) {
    if (controle?.signal.aborted) {
      // Passou do prazo. Não é queda: o servidor pode até responder daqui
      // a 20s, mas quem estuda não vai esperar pra descobrir. Só leituras
      // mudam o estado da conexão -- uma IA demorada numa rede boa não é
      // rede lenta (ver conexao.js).
      if (method === "GET") marcarLenta();
      throw new ConexaoLentaException();
    }
    // fetch só lança aqui por falha de REDE de verdade (servidor
    // inalcançável, sem internet) -- nunca por causa de um status de erro
    // HTTP normal (isso vira resp.ok=false abaixo, sempre tratado por quem
    // chamou).
    //
    // Aqui NÃO se avisa nada: só se registra o fato. Quem conta pro
    // usuário é a faixa de offline, uma vez, enquanto durar. Antes saía um
    // toast vermelho por request falhada -- e como cada navegação refaz as
    // chamadas, virava um aviso por tela. Pior: saía mesmo quando a tela
    // funcionava inteira a partir da cópia local (ver
    // _lerComCopia abaixo), ou seja, erro na cara do usuário por
    // algo que não falhou pra ele. Ver src/conexao.js.
    marcarQueda();
    // NetworkException (não Error cru): mensagem amigável já embutida
    // (`.message` = "Sem conexão com o servidor.", pega pelos <p class="erro">
    // de Cards.jsx/CriarDeck.jsx no lugar do "Failed to fetch" do navegador)
    // e tipo identificável pra quem quiser tratar diferente.
    throw new NetworkException();
  } finally {
    if (cronometro) clearTimeout(cronometro);
    if (aviso) clearTimeout(aviso);
    if (suja) sujar(...suja);
  }

  if (!resp.ok) {
    // Tenta ler a mensagem de erro que o backend mandou.
    let detalhe = `Erro ${resp.status}`;
    try {
      const j = await resp.json();
      if (j.detail) detalhe = j.detail;
    } catch {
      /* resposta sem corpo JSON */
    }
    // 401 numa request que LEVOU crachá = o crachá não vale mais (expirou,
    // ou a troca de senha em outro aparelho derrubou as sessões antigas).
    // Não é erro daquela tela: é o fim da sessão, e quem desenha precisa
    // saber (ver sessao.js). O login fica de fora porque o 401 dele quer
    // dizer outra coisa -- "email ou senha incorretos".
    if (resp.status === 401 && t && path !== "/auth/login") marcarSessaoExpirada();

    // O status viaja junto do erro: sem ele, quem trata não consegue
    // separar "o servidor nunca vai aceitar isto" (404, 422) de "tente de
    // novo mais tarde" (401, 5xx) -- e a fila de respostas jogava fora as
    // duas coisas igual (ver outbox.js).
    const erro = resp.status === 429 ? new QuotaExceededException(detalhe) : new Error(detalhe);
    erro.status = resp.status;
    throw erro;
  }

  // 204 = sucesso sem conteúdo (ex: exclusão). Não tenta ler JSON.
  if (resp.status === 204) return null;

  // binario: o áudio do podcast volta como bytes (MP3), não JSON -- base64
  // dentro de um JSON inflaria em um terço e estouraria o limite de corpo
  // de resposta da função serverless (ver app/routers/audio.py). Os
  // cabeçalhos vêm junto porque a taxa de amostragem viaja num deles.
  try {
    if (binario) return { bytes: await resp.arrayBuffer(), cabecalhos: resp.headers };
    return await resp.json();
  } catch (e) {
    // A conexão caiu no meio do corpo: é falha de rede como as outras, com
    // direito à cópia local. JSON malformado (SyntaxError) não é.
    throw e instanceof SyntaxError ? e : new NetworkException();
  }
}

// 4s, não 3: com 3s o cold start da função na Vercel (a primeira chamada
// do dia, com a função dormindo) chegava a estourar o prazo numa rede
// perfeitamente boa, e a faixa de "Conexão lenta" piscava à toa logo na
// abertura. O teto do que se quer evitar continua intacto -- o problema
// real eram 25s de tela parada, não 4.
const PRAZO_COM_COPIA_MS = 4000;
// Por trás ninguém está esperando: dá tempo de uma rede fraca responder.
const PRAZO_POR_TRAS_MS = 30000;

/**
 * Leitura que tem cópia no aparelho.
 *
 * `copia.ler()` devolve { dados, fresca, buscadoEm } ou null;
 * `copia.gravar(dados, inicio)` guarda o que veio da rede. Fica AQUI, e não
 * em cada tela, pra elas continuarem só pedindo os cards.
 *
 * copiaPrimeiro: a tela abre com a cópia na hora e a rede atualiza por trás
 *   (chega em `aoAtualizar`, só se mudou alguma coisa). Medido antes disto:
 *   com o deck baixado, abrir levava 0,1s SEM internet e 0,9s com ela, 4,4s
 *   com sinal que não responde -- a cópia estava ali o tempo todo. Só vale
 *   com a cópia `fresca` (ver frescor.js).
 * esperaMs: quem vai ESTUDAR prefere o dado novo se ele vier logo. Com a
 *   cópia mais velha que VELHA_MS, espera a rede até isso antes de servir.
 *
 * Sem copiaPrimeiro (ou com a cópia suja), a rede vem primeiro e a cópia é
 * a reserva pra queda ou demora. Sem cópia nenhuma, não há prazo: um erro
 * aos 4s seria pior que os cards chegarem aos 25s.
 *
 * exigirRede: baixar/atualizar um deck. Cair na cópia ali significaria
 * regravar o que já estava guardado e dizer que atualizou.
 */
const VELHA_MS = 10 * 60 * 1000;

async function _lerComCopia(caminho, copia, {
  exigirRede = false, segundoPlano = false, copiaPrimeiro = false, esperaMs = 0, aoAtualizar, aoServirCopia, aoFalhar,
} = {}) {
  const validar = copia.validar ?? (d => d);

  async function daRede(opcoes) {
    const geracao = geracaoAtual();
    const inicio = Date.now();
    const dados = validar(await request(caminho, opcoes));
    const atual = geracao === geracaoAtual();
    if (atual) await copia.gravar(dados, inicio);
    return { dados, atual };
  }

  if (exigirRede) return (await daRede({ segundoPlano })).dados;

  const local = await copia.ler();
  if (local && copiaPrimeiro && local.fresca) {
    const nova = _atualizarPorTras(daRede, local.dados, { aoAtualizar, aoServirCopia, aoFalhar });
    if (esperaMs && estaOnline() && Date.now() - local.buscadoEm > VELHA_MS) {
      const chegou = await Promise.race([nova, new Promise(r => setTimeout(r, esperaMs, null))]);
      if (chegou) return chegou;
    }
    return local.dados;
  }

  try {
    return (await daRede(local ? { prazoMs: PRAZO_COM_COPIA_MS } : {})).dados;
  } catch (e) {
    if (!(e instanceof NetworkException) || !local) throw e;
    // Quem pediu pode querer dizer na tela que o que está vendo é a cópia
    // (ver Cards.jsx) -- em vez de o app afirmar isso por dedução, que
    // erraria quando a lista tivesse chegado fresca antes da rede cair.
    aoServirCopia?.(true);
    return local.dados;
  }
}

/** Nunca lança. Devolve os dados novos, ou null se não conseguiu. */
async function _atualizarPorTras(daRede, mostrado, { aoAtualizar, aoServirCopia, aoFalhar }) {
  // Demorou: a tela já pode dizer que é cópia, e desdiz se a resposta vier.
  const demora = setTimeout(() => aoServirCopia?.(true), PRAZO_COM_COPIA_MS);
  try {
    // Import dinâmico: outbox.js e offlineDecks.js importam este arquivo.
    const { contar, sincronizar } = await import("./outbox.js");
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      // Com resposta ainda por enviar, o servidor contaria a história de
      // antes dela: o card estudado voltaria a aparecer como pendente.
      if (contar() > 0 && (await sincronizar()).restantes > 0) { aoServirCopia?.(true); return null; }
      const { dados, atual } = await daRede({ avisarLentaMs: PRAZO_COM_COPIA_MS, prazoMs: PRAZO_POR_TRAS_MS });
      if (!atual) continue; // a pessoa mexeu enquanto isto voava: pede de novo
      if (JSON.stringify(dados) !== JSON.stringify(mostrado)) aoAtualizar?.(dados);
      aoServirCopia?.(false);
      return dados;
    }
  } catch (e) {
    if (e instanceof NetworkException) aoServirCopia?.(true);
    else aoFalhar?.(e);
  } finally {
    clearTimeout(demora);
  }
  return null;
}

const _offline = () => import("./offlineDecks.js");

/** Cópia de um pedaço do retrato da conta (pastas, decks, números). */
const _doRetrato = (campo, { validar } = {}) => ({
  validar,
  ler: async () => (await _offline()).lerRetrato(campo),
  gravar: async (dados, inicio) => (await _offline()).guardarRetrato({ [campo]: dados }, inicio),
});

/**
 * Garante que o que chegou é uma LISTA.
 *
 * Por que existe: as telas fazem `.map`/`.length` direto no que a API
 * devolve, e um corpo fora do formato (um `{}` de um proxy, uma página de
 * erro de CDN, um endpoint que mudou) virava `undefined.map is not a
 * function` NO RENDER -- fora de qualquer try/catch, direto no
 * ErrorBoundary da raiz: o app inteiro sumia e dava "Algo deu errado".
 * Reproduzido numa varredura, tanto no Revelar quanto no Dashboard.
 *
 * Virando erro AQUI, o estrago fica do tamanho certo: a tela que pediu
 * mostra sua mensagem de erro, com o resto do app de pé -- e o Sentry
 * continua vendo, porque é um erro de verdade.
 */
function _exigirLista(oQue) {
  return (dados) => {
    if (Array.isArray(dados)) return dados;
    const erro = new Error(`O servidor respondeu ${oQue} num formato inesperado.`);
    erro.formatoInesperado = true;
    throw erro;
  };
}

async function _lista(promessa, oQue) {
  return _exigirLista(oQue)(await promessa);
}

// --- Funções específicas que as telas usam ---

export const api = {
  registrar: (email, password) =>
    request("/auth/register", { method: "POST", body: { email, password } }),

  login: (email, password) =>
    request("/auth/login", { method: "POST", form: { username: email, password } }),

  // `temCopiaLocal`: existe uma identidade lembrada no aparelho pra desenhar
  // a tela se esta chamada demorar (ver useAuth em App.jsx). Só então ela
  // ganha prazo -- mesma regra das leituras com cópia (ver
  // _lerComCopia). É o que impede o app inteiro de ficar parado
  // atrás do /auth/me numa rede lenta: medido em 25,8s até a Home aparecer,
  // com tudo já baixado, enquanto o mesmo app OFFLINE abria em 0,4s.
  eu: ({ temCopiaLocal = false } = {}) =>
    request("/auth/me", temCopiaLocal ? { prazoMs: PRAZO_COM_COPIA_MS } : {}),

  // Esqueci minha senha: código de 6 números por email.
  esqueciSenha: (email) => request("/auth/esqueci", { method: "POST", body: { email } }),
  conferirCodigoDaSenha: (email, codigo) =>
    request("/auth/esqueci/conferir", { method: "POST", body: { email, codigo } }),
  criarSenhaComCodigo: (email, codigo, senhaNova) =>
    request("/auth/esqueci/trocar", { method: "POST", body: { email, codigo, senha_nova: senhaNova } }),

  // Sem `novo`, o servidor só envia se não houver um código ainda valendo.
  enviarConfirmacao: ({ novo = false } = {}) =>
    request(`/auth/confirmar-email/enviar${novo ? "?novo=true" : ""}`, { method: "POST" }),
  // Devolve o UserOut inteiro, como salvarPreferencias.
  confirmarEmail: (codigo) => request("/auth/confirmar-email", { method: "POST", body: { codigo } }),

  // Só enquanto o email não foi confirmado. Devolve o UserOut inteiro.
  corrigirEmail: (email, senha) => request("/auth/corrigir-email", { method: "POST", body: { email, senha } }),

  // Quanto de IA esta conta já usou hoje. Antes disso o usuário só
  // descobria o limite batendo nele (ver QuotaLimitModal).
  minhaCota: () => request("/auth/me/quota"),

  // Devolve o UserOut inteiro (mesmo corpo do /auth/me), pra quem chamou
  // atualizar a identidade de uma vez só.
  // ---- Ouvir (áudio do deck) ----
  // O roteiro é texto e sai numa chamada; o áudio sai bloco a bloco,
  // conduzido pelo cliente, porque um episódio inteiro não cabe no
  // maxDuration de uma função serverless (ver audioDecks.js).
  audioDoDeck: (deckId) => request(`/decks/${deckId}/audio`),

  criarRoteiroDeAudio: (deckId, { refazer = false } = {}) =>
    request(`/decks/${deckId}/audio/roteiro${refazer ? "?refazer=true" : ""}`, { method: "POST" }),

  // formato=mp3: o servidor comprime e guarda o bloco (fase 3). Sem ele, o
  // backend devolve PCM cru -- é o caminho do app antigo ainda em cache em
  // algum aparelho, que não saberia tocar MP3 como PCM.
  gravarBlocoDeAudio: (deckId, indice) =>
    request(`/decks/${deckId}/audio/bloco/${indice}?formato=mp3`, { method: "POST", binario: true }),

  // Desde 28/11/2026: pede pro SERVIDOR gravar sozinho, em segundo plano
  // (a pessoa pode apagar a tela). Responde na hora. Com
  // `em_segundo_plano: false` o servidor não tem como (sem fila), e quem
  // grava é o laço antigo deste app (gerarAudio em audioDecks.js).
  gravarAudioNoServidor: (deckId, { refazer = false } = {}) =>
    request(`/decks/${deckId}/audio/gravar${refazer ? "?refazer=true" : ""}`, { method: "POST" }),

  apagarAudioDoDeck: (deckId) => request(`/decks/${deckId}/audio`, { method: "DELETE" }),

  // Sino do cabeçalho: { revisoes: {total, criticos}, itens: [...] }.
  // Ver components/Sino.jsx pra diferença entre situação e acontecimento.
  notificacoes: () => request("/notificacoes"),
  marcarNotificacoesLidas: () => request("/notificacoes/lidas", { method: "POST" }),

  salvarPreferencias: (cardsPorSessao) =>
    request("/auth/me/preferencias", { method: "PATCH", body: { cards_por_sessao: cardsPorSessao } }),

  //
  // Guarda o crachá novo que o backend devolve, e isso NÃO é detalhe:
  // trocar a senha derruba todos os tokens da geração anterior -- o desta
  // aba inclusive. Sem trocar aqui, quem acabou de mudar a senha levaria
  // 401 na request seguinte e cairia no login.
  trocarSenha: async (senhaAtual, senhaNova) => {
    const r = await request("/auth/change-password", {
      method: "POST",
      body: { senha_atual: senhaAtual, senha_nova: senhaNova },
    });
    if (r?.access_token) token.set(r.access_token);
    return r;
  },

  // As chamadas que desenham o Dashboard têm cópia no retrato local (ver
  // "Retrato da conta" em offlineDecks.js): é o que faz a tela abrir na
  // hora e ficar IGUAL sem internet, em vez de virar uma lista chapada.
  listarPastas: (opcoes) => _lerComCopia("/folders",
    _doRetrato("pastas", { validar: _exigirLista("a lista de pastas") }), opcoes),

  criarPasta: (name, parent_id = null, color = null) =>
    request("/folders", { method: "POST", body: { name, parent_id, color } }),

  renomearPasta: (id, name, color) =>
    request(`/folders/${id}`, { method: "PATCH", body: { name, color } }),

  excluirPasta: (id) => request(`/folders/${id}`, { method: "DELETE" }),

  listarDecks: (opcoes) => _lerComCopia("/decks",
    _doRetrato("decks", { validar: _exigirLista("a lista de decks") }), opcoes),

  criarDeck: (title, description = null, folder_id = null) =>
    request("/decks", { method: "POST", body: { title, description, folder_id } }),

  // Vocabulário de inglês (ver routers/vocabulario.py no backend). A
  // resposta da revisão vai pelo responderCard/fila de sempre -- o
  // servidor reconhece o deck de vocabulário e usa o FSRS.
  gerarVocabulario: (palavras) =>
    request("/vocabulario/gerar", { method: "POST", body: { palavras } }),
  criarDeckVocabulario: (titulo, itens, folder_id = null, novas_por_dia = 10, pagina_texto = null) =>
    request("/vocabulario/decks", { method: "POST", body: { titulo, itens, folder_id, novas_por_dia, pagina_texto } }),
  // Página de livro: a IA escolhe as palavras que faltam pra ler a página.
  analisarPagina: (texto) =>
    request("/vocabulario/pagina", { method: "POST", body: { texto } }),
  // Palavra da página que a IA deixou de fora e a pessoa tocou na leitura.
  // Vem do dicionário global quando já foi explicada antes (origem
  // "dicionario"); outroSentido pula o dicionário e pede à IA o sentido
  // desta frase.
  explicarPalavra: (deckId, palavra, frase = null, outroSentido = false) =>
    request(`/vocabulario/decks/${deckId}/explicar`, {
      method: "POST",
      body: { palavra, ...(frase ? { frase } : {}), ...(outroSentido ? { outro_sentido: true } : {}) },
    }),
  // Card de escrever: só quando a resposta não bate com a esperada (o app
  // confere igual/erro de digitação sozinho). Devolve {veredito, explicacao, aceita}.
  // Com prazo: sem a IA, a própria pessoa confere e a revisão segue.
  conferirEscrita: (deckId, cardId, frase, resposta, modo = "escrever", prazoMs = 15000) =>
    request(`/vocabulario/decks/${deckId}/conferir`, {
      method: "POST",
      body: { card_id: cardId, frase_en: frase.en, frase_pt: frase.pt, resposta, modo },
      prazoMs,
    }),
  // hoje = palavra tocada: passa na frente e não gasta o limite de novas do dia.
  adicionarPalavras: (deckId, itens, hoje = false) =>
    request(`/vocabulario/decks/${deckId}/palavras`, { method: "POST", body: { itens, hoje } }),
  // A sessão inteira: o app escolhe as palavras e agenda sozinho (ver
  // inglesOffline.js, que é quem chama).
  sessaoIngles: (deckId, opcoes) => _lerComCopia(`/vocabulario/decks/${deckId}/sessao`, {
    validar: (dados) => { _exigirLista("as palavras do deck")(dados?.palavras); return dados; },
    ler: async () => (await _offline()).lerIngles(deckId),
    gravar: async (dados, inicio) => (await _offline()).guardarIngles(deckId, dados, inicio),
  }, opcoes),

  renomearDeck: (id, title) =>
    request(`/decks/${id}`, { method: "PATCH", body: { title } }),

  moverDeck: (id, folder_id) =>
    request(`/decks/${id}/move`, { method: "PATCH", body: { folder_id } }),

  excluirDeck: (id) => request(`/decks/${id}`, { method: "DELETE" }),

  atualizarCard: (id, front, back) =>
    request(`/cards/${id}`, { method: "PATCH", body: { front, back } }),

  proximoCard: (deckId) => request(`/study/decks/${deckId}/next`),

  // Fila Única de Revisão ("Estudar Tudo"): mesmo contrato de proximoCard,
  // só que sem deckId — o backend varre todos os decks do usuário e devolve
  // 1 card por chamada, já agrupado por pasta/deck (ver GET /study/global-reviews).
  // folderId opcional escopa a mesma fila pra uma pasta + subpastas
  // ("Estudar Pasta") em vez de todos os decks do usuário.
  // Quem chama é revisaoGeral.js, que também sabe montar a fila no aparelho.
  proximaRevisaoGlobal: (folderId, opcoes) =>
    _lista(request(folderId ? `/study/global-reviews?folder_id=${folderId}` : "/study/global-reviews", opcoes), "a fila de revisão"),

  // requestId (UUID) opcional -> header X-Request-ID: o backend guarda em
  // ReviewHistory.request_id e, numa segunda chamada com o MESMO id,
  // devolve o resultado original sem reprocessar (ver responder_card em
  // routers/study.py). É o que torna o retry seguro -- reenviar a mesma
  // resposta não duplica histórico nem reaplica o SM-2.
  // respondidoEm (ISO) opcional: quando a resposta veio da fila offline
  // (outbox.js), é a data em que a pessoa REALMENTE respondeu. O backend
  // ancora nela o histórico (streak/heatmap no dia certo) e o próximo
  // intervalo do SM-2. Ausente = servidor usa o próprio relógio.
  responderCard: (cardId, quality, ignorarElegibilidade = false, requestId = null, respondidoEm = null) =>
    request(`/study/cards/${cardId}/answer`, {
      method: "POST",
      body: {
        quality,
        ignorar_elegibilidade: ignorarElegibilidade,
        ...(respondidoEm ? { respondido_em: respondidoEm } : {}),
      },
      headers: requestId ? { "X-Request-ID": requestId } : undefined,
    }),

  statsEstudo: (deckId, opcoes) => _lerComCopia(`/study/decks/${deckId}/stats`, {
    ler: async () => (await _offline()).lerStatsDoDeck(deckId),
    gravar: async (dados) => (await _offline()).guardarStatsDoDeck(deckId, dados),
  }, opcoes),

  heatmapStats: (opcoes) => _lerComCopia("/study/heatmap-stats", _doRetrato("heatmap"), opcoes),

  streak: (opcoes) => _lerComCopia("/study/streak", _doRetrato("streak"), opcoes),

  // Tutor Inteligente: explicação didática sob demanda pra um card (ver
  // botão "Perguntar ao Tutor" em Aprender.jsx). Primeira chamada gera via
  // IA e o backend cacheia (Card.tutor_explanation); chamadas seguintes
  // pro mesmo card voltam instantâneas.
  tutorExplicarCard: (cardId) =>
    request(`/study/cards/${cardId}/tutor`, { method: "POST" }),

  // Explicação do tutor em MP3, voz "nova" (ver components/TutorConteudo.jsx).
  // O servidor guarda pelo texto: só a primeira vez gera (~5 s).
  // antecipada: antes do toque (volta null se não deu: o toque gera).
  // voz: quem gravou a parte anterior, pra não trocar de voz no meio.
  vozDoTutor: (texto, { antecipada, voz } = {}) =>
    request("/tutor/voz", { method: "POST", binario: true,
      body: { texto, ...(antecipada ? { antecipada: true } : {}), ...(voz ? { voz } : {}) } }),

  // Botão "Explicar" do Modo Revelar -- endpoint separado do Tutor
  // Inteligente acima: resposta sempre curta (≤3 frases) e sem cache,
  // pensada pra aparecer inline sem quebrar o fluxo de revelar cards em
  // sequência (ver POST /cards/{id}/tutor, routers/cards.py).
  explicarConceito: (cardId) =>
    request(`/cards/${cardId}/tutor?action=explain`, { method: "POST" }),

  // Mentoria Ativa: analisa a tentativa de resposta do usuário depois de
  // errar (ver botão "Errei" em Estudo.jsx) -- mesma rota do "Explicar"
  // acima, action=analyze em vez de explain. Resposta traz explanation +
  // tipo_erro (omissao/imprecisao/erro_conceitual) + gap_cognitivo.
  analisarFeedback: (cardId, userAttempt) =>
    request(`/cards/${cardId}/tutor?action=analyze`, {
      method: "POST",
      body: { user_attempt: userAttempt },
    }),

  // Resumo de uma rodada do Modo Aprender já encerrada (pro gráfico de
  // evolução do Dashboard). Chamado uma única vez, depois do Promise.all
  // de responderCard (ver _salvarProgresso em Aprender.jsx).
  logarSessao: (totalCards, acertosPrimeira, duracaoSeg, modo) =>
    request("/study/session/log", {
      method: "POST",
      body: { total_cards: totalCards, acertos_primeira: acertosPrimeira, duracao_seg: duracaoSeg, modo },
    }),

  // Auto-cura: pede pro backend gerar quiz (options/explanation) pra cards
  // que já existem mas nasceram sem alternativas. Ver Aprender.jsx (chamado
  // quando a fila recém-carregada tem cards sem quiz pronto).
  // prazoMs: a auto-cura do quiz roda ANTES de a sessão começar (ver
  // _repararSemQuiz em Aprender.jsx), e o backend pode levar até ~55s
  // (2 tentativas + reserva de provedor). Quem estuda não espera isso:
  // passou o prazo, a sessão começa com os cards que já têm quiz -- e o
  // servidor termina o trabalho mesmo assim, pra próxima vez.
  enriquecerCards: (cardIds, { prazoMs } = {}) =>
    request("/study/cards/enrich", { method: "POST", body: { card_ids: cardIds }, prazoMs }),

  // Carrega stats de vários decks numa única chamada; retorna Map<id, stats>.
  // Antes disparava 1 request HTTP por deck (statsMultiplos em paralelo) —
  // GET /study/decks/stats calcula tudo no backend com queries em
  // quantidade fixa, independente de quantos decks existam.
  statsMultiplos: (deckIds, opcoes) => {
    if (deckIds.length === 0) return Promise.resolve({});
    return _lerComCopia(`/study/decks/stats?ids=${deckIds.join(",")}`,
      // Falta algum deck no guardado: mostrar assim esconderia pendências.
      {
        ..._doRetrato("stats"),
        ler: async () => {
          const r = await (await _offline()).lerNumeros();
          return r && !deckIds.every(id => r.dados[id]) ? { ...r, fresca: false } : r;
        },
      }, opcoes);
  },

  listarCards: (deckId, opcoes) => _lerComCopia(`/decks/${deckId}/cards`, {
    validar: _exigirLista("a lista de cards"),
    ler: async () => (await _offline()).lerCardsDoDeck(deckId),
    gravar: async (dados, inicio) => (await _offline()).guardarCardsDoDeck(deckId, dados, inicio),
  }, opcoes),

  criarCard: (deckId, front, back) =>
    request(`/decks/${deckId}/cards`, { method: "POST", body: { front, back } }),

  excluirCard: (cardId) => request(`/cards/${cardId}`, { method: "DELETE" }),

  gerarCardsIA: (deckId, text, quantity) =>
    _lista(request(`/decks/${deckId}/cards/generate`, { method: "POST", body: { text, quantity } }), "os cards gerados"),

  gerarQuiz: (deckId) =>
    _lista(request(`/study/decks/${deckId}/quiz`, { method: "POST" }), "o quiz"),

  gerarRevelar: (deckId) =>
    _lista(request(`/study/decks/${deckId}/reveal`, { method: "POST" }), "as explicações"),

  // Painel /admin: gestão de cota de IA por usuário. Backend exige estar
  // em ADMIN_EMAILS (403 pra qualquer outro logado) -- ver AdminPage.jsx.
  adminListarUsuarios: () => _lista(request("/admin/users"), "a lista de usuários"),

  // `periodo`: "7dias", "mes" ou "mes_passado"; `pessoa` (id) filtra.
  adminUsoDeIA: (periodo, pessoa) =>
    request(`/admin/uso?periodo=${periodo}${pessoa ? `&pessoa=${pessoa}` : ""}`),

  adminAtualizarLimite: (userId, dailyLimit) =>
    request(`/admin/users/${userId}/limit`, {
      method: "PATCH",
      body: { daily_limit: dailyLimit },
    }),

  // Tutor Inteligente Evolutivo: explica por que UMA alternativa errada
  // específica está incorreta (diferente de tutorExplicarCard, que explica
  // o card em geral). Cache versionado por (card, alternativa) no backend
  // -- a mesma pergunta pro mesmo erro não gasta IA de novo.
  explicarErroCard: (cardId, alternativaEscolhida) =>
    request(`/study/cards/${cardId}/error-explanation`, {
      method: "POST",
      body: { alternativa_escolhida: alternativaEscolhida },
    }),

  // Feedback (👍/👎) sobre a explicação de erro atual. 👎 exige `motivo` e
  // pode devolver uma versão refinada (ver `versao`/`limite_atingido` na
  // resposta).
  feedbackErroCard: (cardId, alternativaEscolhida, positivo, motivo = null) =>
    request(`/study/cards/${cardId}/error-explanation/feedback`, {
      method: "POST",
      body: { alternativa_escolhida: alternativaEscolhida, positivo, motivo },
    }),
};
