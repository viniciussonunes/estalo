import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, token } from "../api.js";
import { abrirIngles, abrirLeitura, seguinteIngles } from "../inglesOffline.js";
import { enfileirar, sincronizar } from "../outbox.js";
import useOnline, { useConexao } from "../hooks/useOnline.js";
import ToggleTema from "../components/ToggleTema.jsx";

// Vocabulário de inglês: a IA completa a palavra; a ordem e os tempos (FSRS)
// são decididos no aparelho, com a mesma regra do servidor (ver ingles.js).

const BOTOES = [
  { tecla: 1, classe: "errei", rotulo: "Errei" },
  { tecla: 2, classe: "dificil", rotulo: "Difícil" },
  { tecla: 3, classe: "bom", rotulo: "Bom" },
  { tecla: 4, classe: "facil", rotulo: "Fácil" },
];

// A resposta sobe pela mesma fila das outras telas, que fala a escala
// 0-5. O servidor converte de volta (nota_para_rating): 1->Errei,
// 3->Difícil, 4->Bom, 5->Fácil.
const NOTA_DO_BOTAO = { 1: 1, 2: 3, 3: 4, 4: 5 };

export const NOVAS_POR_DIA_OPCOES = [5, 10, 15, 20, 30];

export function tempoLegivel(segundos) {
  if (segundos < 60) return "<1 min";
  const min = Math.round(segundos / 60);
  if (min < 60) return `${min} min`;
  const horas = Math.round(segundos / 3600);
  if (horas < 24) return `${horas} h`;
  const dias = Math.round(segundos / 86400);
  if (dias < 30) return `${dias} ${dias === 1 ? "dia" : "dias"}`;
  const meses = Math.round(dias / 30);
  if (meses < 12) return `${meses} ${meses === 1 ? "mês" : "meses"}`;
  const anos = Math.round(dias / 365);
  return `${anos} ${anos === 1 ? "ano" : "anos"}`;
}

function comNegrito(texto) {
  return String(texto || "").split(/\*\*(.+?)\*\*/).map((p, i) => (i % 2 ? <b key={i}>{p}</b> : p));
}

function semNegrito(texto) {
  return String(texto || "").replace(/\*\*/g, "");
}

// Voz do próprio aparelho: grátis, instantânea e funciona sem internet.
// Onde não existe (alguns navegadores embutidos), o botão nem aparece.
const temVoz = typeof window !== "undefined" && "speechSynthesis" in window;

// Mesma voz que a pessoa escolheu no "Ouvir a página", quando escolheu.
function falar(texto, velocidade = 0.9) {
  if (!temVoz || !texto) return;
  try {
    window.speechSynthesis.cancel();
    const fala = new SpeechSynthesisUtterance(texto);
    fala.lang = "en-US";
    fala.rate = velocidade;
    const nome = _prefsLeitura().voz;
    const voz = nome && window.speechSynthesis.getVoices().find((v) => v.name === nome);
    if (voz) { fala.voice = voz; fala.lang = voz.lang; }
    window.speechSynthesis.speak(fala);
  } catch { /* sem voz: segue em silêncio */ }
}

function IconeAlto() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8v4h3l4 3.5v-11L6.5 8z" /><path d="M13.5 7.2a4 4 0 010 5.6M15.6 5a7 7 0 010 10" />
    </svg>
  );
}

function BotaoOuvir({ texto, pequeno = false }) {
  if (!temVoz) return null;
  return (
    <button type="button" className={`vc-audio${pequeno ? " pequeno" : ""}`}
      aria-label={`Ouvir "${texto}"`} title="Ouvir" onClick={() => falar(texto)}>
      <IconeAlto />
    </button>
  );
}

// "pri·TÉND": a sílaba tônica vem em maiúsculas da IA e ganha destaque.
function ComoSeFala({ fala }) {
  if (!fala) return null;
  const partes = fala.split("·");
  return (
    <p className="vc-fala" aria-label={`Pronúncia: ${fala}`}>
      {partes.map((s, i) => (
        <span key={i}>
          {i > 0 && <span className="vc-fala-ponto">·</span>}
          <span className={s !== s.toLowerCase() ? "vc-fala-forte" : ""}>{s}</span>
        </span>
      ))}
    </p>
  );
}

// ─── Escrever a palavra (fase 2) ───────────────────────────────────────────
// Palavra já aprendida alterna: uma revisão lendo, outra escrevendo. O
// servidor manda modo "escrever" e a frase com a palavra marcada em **; o
// app faz o buraco. Igual, erro de digitação e forma de dicionário no
// lugar da flexionada ("roll out" onde a frase pede "rolled out") são
// conferidos aqui, sem IA e sem internet; só resposta DIFERENTE vai pro
// POST /conferir (protótipo aprovado 2026-12-19: docs/prototipos-escrever).
//
// Ouvir (ditado) é o mesmo card com outra frente: o app fala a frase em
// inglês e mostra ela escrita com a lacuna; a tradução só aparece depois
// de conferir. Ouvir devagar conta como ajuda, igual à dica (protótipo
// aprovado 2026-12-22, variante "frase escrita": docs/prototipos-ouvir).
const DEVAGAR = 0.6;

// "Não posso ouvir agora": por 1 hora o ditado vira escrever e nada fala
// sozinho. Guardado no aparelho, porque quem está no ônibus sai de um deck
// e entra em outro. Tocar num botão de som continua funcionando.
const CHAVE_SEM_SOM = "estalo:vocabulario:sem-som-ate";
const SEM_SOM_MS = 60 * 60 * 1000;

function semSomAgora() {
  try { return Number(localStorage.getItem(CHAVE_SEM_SOM)) > Date.now(); } catch { return false; }
}

function guardarSemSom(ligado) {
  try {
    if (ligado) localStorage.setItem(CHAVE_SEM_SOM, String(Date.now() + SEM_SOM_MS));
    else localStorage.removeItem(CHAVE_SEM_SOM);
  } catch { /* vale só até sair da tela */ }
}

export function lacunaDa(fraseEn) {
  const partes = String(fraseEn || "").split(/\*\*(.+?)\*\*/);
  if (partes.length !== 3) return null;
  const forma = partes[1].split(/\s+/).filter(Boolean).join(" ");
  return forma ? { antes: partes[0], forma, depois: partes[2] } : null;
}

export function normalizarResposta(texto) {
  return String(texto || "").toLowerCase().replace(/[’‘]/g, "'").replace(/[.,!?;:"]+/g, "")
    .split(/\s+/).filter(Boolean).join(" ");
}

// Erro de digitação que o app aceita sozinho: só espaço a mais ou a menos
// ("bottle neck") e letra dobrada a mais ou a menos ("actualy"). Qualquer
// outra letra diferente pode ser OUTRA palavra -- "though" no lugar de
// "thought", "affect" no lugar de "effect" -- e só a IA sabe; vai pra ela.
function soGrafia(dela, certo) {
  const sem = (t) => t.replace(/ /g, "").replace(/(.)\1+/g, "$1");
  return dela !== certo && sem(dela) === sem(certo);
}

export function conferirAqui(resposta, forma, palavra) {
  const dela = normalizarResposta(resposta), certo = normalizarResposta(forma);
  if (dela === certo) return { veredito: "certo", local: true };
  if (dela === normalizarResposta(palavra)) return { veredito: "quase", local: true, tipo: "forma" };
  if (soGrafia(dela, certo)) return { veredito: "quase", local: true, tipo: "grafia" };
  return null;
}

// Botão que o Enter aperta depois de conferir. Sem a IA, quem decide é a pessoa.
function notaSugerida(resultado, dica) {
  if (!resultado) return null;
  if (resultado.veredito === "certo") return dica ? 2 : 3;
  if (resultado.veredito === "quase") return 2;
  if (resultado.veredito === "errado" || resultado.veredito === "naosei") return 1;
  return null;
}

// "na verdade" destacado na frase em português, quando aparece escrito igual.
function marcarTraducao(pt, traducao) {
  const opcoes = String(traducao || "").split(/[,;/]| ou /).map((o) => o.trim())
    .filter((o) => o.length >= 3).sort((a, b) => b.length - a.length);
  const baixo = pt.toLowerCase();
  for (const o of opcoes) {
    const i = baixo.indexOf(o.toLowerCase());
    if (i >= 0) return <>{pt.slice(0, i)}<mark>{pt.slice(i, i + o.length)}</mark>{pt.slice(i + o.length)}</>;
  }
  return pt;
}

// Destaca no certo o pedaço que mudou ("eventua<u>l</u>ly").
function Diferenca({ certo, dela }) {
  let i = 0;
  while (i < certo.length && certo[i] === dela[i]) i++;
  let j = 0;
  while (j < certo.length - i && j < dela.length - i && certo[certo.length - 1 - j] === dela[dela.length - 1 - j]) j++;
  return <>{certo.slice(0, i)}<u>{certo.slice(i, certo.length - j)}</u>{certo.slice(certo.length - j)}</>;
}

const ESCRITA_VAZIA = { resposta: "", dica: false, fase: "pergunta", resultado: null, copiada: false };

// Depois de errar, a pessoa escreve a palavra certa antes de seguir. A
// palavra está à vista, então a comparação só olha letras e números: acento,
// hífen ou apóstrofo que o teclado do celular não tem não pode prender ninguém.
function soLetras(texto) {
  return String(texto || "").normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function faltaCopiar(escrita, forma) {
  const veredito = escrita.fase === "resultado" ? escrita.resultado?.veredito : null;
  return (veredito === "errado" || veredito === "naosei") && !escrita.copiada && soLetras(forma) !== "";
}

const TITULO_VEREDITO = { certo: "✓ Certo", quase: "≈ Quase", errado: "✗ Não é essa", naosei: "Era esta", semia: "Confira você" };
const TITULO_OUVIR = { ...TITULO_VEREDITO, errado: "✗ Não foi isso", naosei: "Foi dito" };

function ResultadoEscrita({ resultado, forma, ouvindo = false, copiando = false }) {
  const { veredito, resposta, explicacao } = resultado;
  const classe = veredito === "naosei" ? "errado" : veredito === "semia" ? "quase" : veredito;
  let corpo = null;
  if (veredito === "certo") {
    corpo = explicacao ? <p>{explicacao}</p> : null;
  } else if (resultado.tipo === "grafia") {
    corpo = <p>Você escreveu <s>{resposta}</s>. Só a grafia: <span className="vc-esc-diff" lang="en">
      <Diferenca certo={forma} dela={normalizarResposta(resposta)} /></span></p>;
  } else if (resultado.tipo === "forma") {
    corpo = <p>Você escreveu <s>{resposta}</s>. {ouvindo ? "Na frase foi dito" : "Nesta frase a forma é"} <b lang="en">{forma}</b>.</p>;
  } else if (veredito === "semia") {
    corpo = <p>Você escreveu <b lang="en">{resposta}</b>. {resultado.erro || "A IA não conseguiu conferir agora."} Compare com a frase e escolha você a nota.</p>;
  } else if (veredito !== "naosei") {
    corpo = <><p>Você escreveu <s>{resposta}</s>.</p>{explicacao && <p>{explicacao}</p>}</>;
  }
  return (
    <div className={`vc-esc-res ${classe}`} role="status">
      <p className="vc-esc-res-titulo">{(ouvindo ? TITULO_OUVIR : TITULO_VEREDITO)[veredito]}</p>
      {corpo}
      {copiando && <><p className="vc-esc-certa" lang="en"><b>{forma}</b></p><p>Escreva na frase para continuar.</p></>}
      {resultado.ia && <p className="vc-esc-quem">Corrigido pela IA</p>}
    </div>
  );
}

function CopiarCerta({ lac, aoAcertar }) {
  const campoRef = useRef(null);
  const [texto, setTexto] = useState("");
  const certo = soLetras(lac.forma);
  const torto = !certo.startsWith(soLetras(texto));
  useEffect(() => { campoRef.current?.focus(); }, []);
  return (
    <>
      <p className="vc-esc-en" lang="en">
        {lac.antes}
        <input ref={campoRef} className={`vc-esc-lacuna${torto ? " vc-esc-torto" : ""}`} value={texto} lang="en"
          style={{ width: `${Math.max(lac.forma.length + 2, 8)}ch` }}
          aria-label="Escreva a palavra certa" aria-invalid={torto} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          onChange={(e) => { setTexto(e.target.value); if (soLetras(e.target.value) === certo) aoAcertar(); }} />
        {lac.depois}
      </p>
      <p className="vc-esc-torto-aviso" role="status">{torto ? "Confira as letras com a palavra acima." : ""}</p>
    </>
  );
}

function FrenteEscrever({ card, lac, ouvindo, escrita, setEscrita, aoConferir, aoNaoSei, aoSemSom, frenteRef, tocada, aoTocar, children }) {
  const campoRef = useRef(null);
  const { fase, resultado, dica, resposta } = escrita;
  const copiando = faltaCopiar(escrita, lac.forma);
  useEffect(() => { if (fase === "pergunta") campoRef.current?.focus(); }, [fase, card.card_id]);
  const dicaTexto = lac.forma.split("").map((c, i) => (c === " " ? " " : i === 0 ? c : "_")).join(" ");
  const inteira = semNegrito(card.frase.en);
  // Ditado começa falando sozinho; a pessoa já tocou na tela pra chegar aqui.
  // Se ela tocar em ouvir antes disso, a fala automática não passa por cima.
  const automatica = useRef(null);
  useEffect(() => {
    if (!ouvindo) return undefined;
    automatica.current = setTimeout(() => falar(inteira), 250);
    return () => clearTimeout(automatica.current);
  }, [ouvindo, card.card_id, inteira]);
  function ouvir(velocidade) {
    clearTimeout(automatica.current);
    falar(inteira, velocidade);
    campoRef.current?.focus();
  }
  function ouvirDevagar() {
    setEscrita((x) => ({ ...x, dica: true }));
    ouvir(DEVAGAR);
  }
  return (
    <div className="vc-frente vc-esc" ref={frenteRef}>
      <span className="cartao-lado-label">{ouvindo ? "Ouvir · Inglês" : "Escrever · Português → Inglês"}</span>
      {ouvindo ? (fase !== "resultado" && (
        <div className="vc-ouv-play">
          <button type="button" className="vc-ouv-play-botao" aria-label="Ouvir a frase"
            onClick={() => ouvir()}><IconeAlto /></button>
          <button type="button" className="vc-ouv-pilula" aria-pressed={dica} onClick={ouvirDevagar}>🐢 Devagar</button>
        </div>
      )) : (
        <p className="vc-esc-pt">{marcarTraducao(card.frase.pt, card.traducao)}</p>
      )}
      {fase !== "resultado" ? (
        <>
          <p className="vc-esc-en" lang="en">
            {lac.antes}
            <input ref={campoRef} className="vc-esc-lacuna" value={resposta} lang="en"
              style={{ width: `${Math.max(lac.forma.length + 2, 8)}ch` }}
              aria-label={ouvindo ? "Palavra que você ouviu" : "Palavra que falta"} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              disabled={fase === "conferindo"}
              onChange={(e) => setEscrita((x) => ({ ...x, resposta: e.target.value }))}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); aoConferir(); } }} />
            {lac.depois}
          </p>
          {dica && !ouvindo && <p className="vc-esc-dica" aria-label={`Dica: começa com ${lac.forma[0]}`}>{dicaTexto}</p>}
          <button className="botao-principal" onClick={aoConferir} disabled={!resposta.trim() || fase === "conferindo"}>
            {fase === "conferindo" ? "Conferindo…" : "Conferir"}
          </button>
          <div className="vc-esc-linha">
            {!ouvindo && (
              <button type="button" className="botao-texto" disabled={dica || fase === "conferindo"}
                onClick={() => { setEscrita((x) => ({ ...x, dica: true })); campoRef.current?.focus(); }}>Dica</button>
            )}
            <button type="button" className="botao-texto" disabled={fase === "conferindo"} onClick={aoNaoSei}>
              {ouvindo ? "Não entendi" : "Não sei"}
            </button>
            {ouvindo && (
              <button type="button" className="botao-texto" disabled={fase === "conferindo"}
                onClick={() => { clearTimeout(automatica.current); aoSemSom(); campoRef.current?.focus(); }}>
                Não posso ouvir agora
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <ResultadoEscrita resultado={resultado} forma={lac.forma} ouvindo={ouvindo} copiando={copiando} />
          {copiando ? (
            <CopiarCerta key={card.card_id} lac={lac} aoAcertar={() => setEscrita((x) => ({ ...x, copiada: true }))} />
          ) : (
            <p className="vc-frase vc-esc-inteira" lang="en">
              <FraseTocavel texto={card.frase.en} tocada={tocada} aoTocar={aoTocar} />
            </p>
          )}
          {ouvindo && <p className="vc-frase-pt vc-ouv-pt">{card.frase.pt}</p>}
          <ComoSeFala fala={card.fala} />
          {temVoz && (ouvindo ? (
            <div className="vc-ouv-linha">
              <button type="button" className="vc-ouv-pilula" onClick={() => falar(inteira)}>🔊 Ouvir de novo</button>
              <button type="button" className="vc-ouv-pilula" onClick={() => falar(inteira, DEVAGAR)}>🐢 Devagar</button>
            </div>
          ) : (
            <button type="button" className="botao-texto vc-ouvir-frase" onClick={() => falar(inteira)}>
              Ouvir a frase
            </button>
          ))}
        </>
      )}
      {children}
    </div>
  );
}

// ─── Toque na frase da revisão ─────────────────────────────────────────────
// Toda palavra da frase do card é tocável, menos a estudada (em negrito):
// tocá-la entregaria a resposta antes de a pessoa tentar lembrar. A
// tradução abre num balão em cima da própria palavra, pra não tirar o
// olho da frase (escolha do usuário sobre o protótipo, 2026-12-18).

function FraseTocavel({ texto, tocada, aoTocar }) {
  return String(texto || "").split(/\*\*(.+?)\*\*/).map((parte, i) => {
    if (i % 2) return <b key={i}>{parte}</b>;
    return parte.split(/([A-Za-z]+(?:['’][A-Za-z]+)*)/).map((p, j) => (j % 2 === 0 ? p : (
      <span key={`${i}-${j}`} role="button" tabIndex={0}
        className={`vc-pg-livre${tocada?.texto.toLowerCase() === p.toLowerCase() ? " tocada" : ""}`}
        onClick={(e) => aoTocar(p, e.currentTarget)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); aoTocar(p, e.currentTarget); } }}>
        {p}
      </span>
    )));
  });
}

// De onde veio a explicação (ver services/dicionario.py no backend). O
// selo só aparece quando houve espera, pra explicá-la; a resposta do
// dicionário vem sem selo (escolha do usuário sobre o protótipo).
const SELO_ORIGEM = {
  ia: "Traduzido pela IA",
  contexto: "Traduzido para esta frase",
  outro_sentido: "Sentido desta frase",
};

function SeloOrigem({ item }) {
  const texto = item && SELO_ORIGEM[item.origem];
  return texto ? <span className={`vc-selo-origem${item.origem === "ia" ? "" : " contexto"}`}>{texto}</span> : null;
}

function OutroSentido({ tocada, aoPedir }) {
  if (tocada.item?.origem !== "dicionario" || tocada.adicionada) return null;
  return (
    <button type="button" className="vc-outro-sentido" onClick={aoPedir} disabled={tocada.adicionando}>
      Não é esse sentido aqui
    </button>
  );
}

// Adicionar o que veio do dicionário traduz a frase do livro na hora.
const textoAdicionando = (item) => (item?.trecho_pendente ? "Traduzindo a frase do livro…" : "Adicionando…");

function BalaoPalavra({ tocada, alvo, caixa, aoFechar, aoAdicionar, aoOutroSentido }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    if (!alvo || !caixa || !ref.current) return;
    const pai = caixa.getBoundingClientRect();
    const w = alvo.getBoundingClientRect();
    const largura = ref.current.offsetWidth;
    const centro = w.left + w.width / 2 - pai.left;
    const esquerda = Math.min(Math.max(centro - largura / 2, 4), pai.width - largura - 4);
    setPos({ left: esquerda, bottom: pai.bottom - w.top + 10, seta: centro - esquerda });
  }, [alvo, caixa, tocada]);
  // Tocar fora fecha (e libera as linhas que o balão cobre).
  useEffect(() => {
    function fora(e) {
      if (ref.current?.contains(e.target) || e.target.closest?.(".vc-pg-livre")) return;
      aoFechar();
    }
    document.addEventListener("pointerdown", fora);
    return () => document.removeEventListener("pointerdown", fora);
  }, [aoFechar]);
  const nome = tocada.item?.palavra || tocada.texto;
  return (
    <div ref={ref} className="vc-balao" role="dialog" aria-label={nome}
      style={pos ? { left: pos.left, bottom: pos.bottom, "--seta": `${pos.seta}px` } : { visibility: "hidden" }}>
      <div className="vc-balao-topo">
        <b lang="en">{nome}</b>
        {tocada.item?.fala && <span className="vc-item-fala">{tocada.item.fala}</span>}
        <button type="button" className="botao-texto vc-balao-fechar" onClick={aoFechar} aria-label="Fechar">✕</button>
      </div>
      {tocada.erro ? <p className="erro vc-balao-erro">{tocada.erro}</p>
        : <p className="vc-balao-trad">{tocada.item ? tocada.item.traducao : "Traduzindo…"}</p>}
      <SeloOrigem item={tocada.item} />
      {tocada.adicionada ? (
        <p className="vc-balao-ok">✓ No deck: é uma das próximas de hoje.</p>
      ) : tocada.item && (
        <button type="button" className="vc-balao-add" onClick={aoAdicionar} disabled={tocada.adicionando}>
          {tocada.adicionando ? textoAdicionando(tocada.item) : "+ Não sei esta · adicionar"}
        </button>
      )}
      <OutroSentido tocada={tocada} aoPedir={aoOutroSentido} />
    </div>
  );
}

// ─── Revisão ───────────────────────────────────────────────────────────────

export function RevisaoVocabulario({ deck, aoVoltar, aoAdicionarPalavras, aoLerPagina }) {
  const [dados, setDados] = useState(null);
  const [virado, setVirado] = useState(false);
  const [carregando, setCarregando] = useState(true);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");
  const [explicacao, setExplicacao] = useState("");
  const [explicando, setExplicando] = useState(false);
  // Card de escrever: { resposta, dica, fase: pergunta|conferindo|resultado, resultado }.
  const [escrita, setEscrita] = useState(ESCRITA_VAZIA);
  const [semSom, setSemSom] = useState(semSomAgora);
  const online = useOnline();
  // Toque em palavra tenta mesmo com rede "lenta": ela marca uma leitura
  // que passou de 3s, e a IA costuma responder. Só "fora" recusa na hora.
  const conexao = useConexao();
  // Palavra tocada na frase: { texto, item?, erro?, adicionando?, adicionada? }.
  const [tocada, setTocada] = useState(null);
  const [alvo, setAlvo] = useState(null);
  const frenteRef = useRef(null);
  const fecharBalao = useCallback(() => setTocada(null), []);

  const carregar = useCallback(async ({ seguinte = false } = {}) => {
    setCarregando(true);
    setErro("");
    try {
      setDados(seguinte ? await seguinteIngles(deck.id) : await abrirIngles(deck.id, () => refChegou.current()));
      setVirado(false);
      setExplicacao("");
      setTocada(null);
      setEscrita(ESCRITA_VAZIA);
      // A hora pode ter acabado no meio da revisão: muda entre um card e outro.
      setSemSom((ligado) => ligado && semSomAgora());
    } catch (err) {
      setErro(err.message);
    } finally {
      setCarregando(false);
    }
  }, [deck.id]);

  // Chegou coisa nova do servidor (estudo ou palavra de outro aparelho). Com
  // um card na tela, ela entra no próximo; com a sessão no fim, agora.
  const refChegou = useRef(() => {});
  refChegou.current = () => { if (dados?.concluido) carregar({ seguinte: true }); };

  useEffect(() => { carregar(); }, [carregar]);

  const card = dados?.card ?? null;
  // Frase sem marca (não devia vir do servidor) cai no card de ler. Ouvir
  // sem voz no aparelho vira escrever: a frase em português no lugar do som.
  const lac = card?.modo === "escrever" || card?.modo === "ouvir" ? lacunaDa(card.frase.en) : null;
  const ouvindo = Boolean(lac) && card.modo === "ouvir" && temVoz && !semSom;
  const copiando = Boolean(lac) && virado && faltaCopiar(escrita, lac.forma);
  const sugerida = lac && virado && !copiando ? notaSugerida(escrita.resultado, escrita.dica) : null;

  function trocarSom(desligar) {
    guardarSemSom(desligar);
    setSemSom(desligar);
    if (temVoz) window.speechSynthesis.cancel();
    // Fica o que já foi digitado; "devagar" não vira dica de letra.
    setEscrita((x) => ({ ...x, dica: false }));
  }

  function falarSozinho(texto) {
    if (!semSom) falar(texto);
  }

  function mostrarResultado(resultado) {
    setEscrita((x) => ({ ...x, fase: "resultado", resultado }));
    setVirado(true);
    // No ditado a pessoa ouve a frase de novo, agora sabendo a palavra.
    falarSozinho(ouvindo ? semNegrito(card.frase.en) : lac.forma);
  }

  async function conferir() {
    const resposta = escrita.resposta.trim();
    if (!card || !lac || !resposta || escrita.fase !== "pergunta") return;
    const aqui = conferirAqui(resposta, lac.forma, card.palavra);
    if (aqui) { mostrarResultado({ ...aqui, resposta }); return; }
    if (conexao === "fora") { mostrarResultado({ veredito: "semia", resposta, erro: "Sem internet, a IA não conferiu." }); return; }
    const cardId = card.card_id;
    setEscrita((x) => ({ ...x, fase: "conferindo" }));
    try {
      const r = await api.conferirEscrita(deck.id, cardId, card.frase, resposta, ouvindo ? "ouvir" : "escrever",
        conexao === "lenta" ? 6000 : undefined);
      mostrarResultado({ ...r, resposta, ia: true });
    } catch (err) {
      mostrarResultado({ veredito: "semia", resposta, erro: err.message });
    }
  }

  function naoSei() {
    if (escrita.fase !== "pergunta") return;
    mostrarResultado({ veredito: "naosei", resposta: escrita.resposta.trim() });
  }

  function mostrar() {
    if (!card || virado || lac) return;
    setVirado(true);
    falarSozinho(card.palavra);
  }

  async function responder(tecla) {
    if (!card || !virado || copiando || enviando) return;
    setEnviando(true);
    setErro("");
    // Fila primeiro (ver outbox.js): a resposta fica guardada no aparelho
    // antes de qualquer envio, e sobe sozinha se a internet cair agora. A
    // próxima palavra sai do aparelho: ninguém espera o envio.
    enfileirar({ cardId: card.card_id, quality: NOTA_DO_BOTAO[tecla] });
    sincronizar();
    try {
      await carregar({ seguinte: true });
    } catch (err) {
      setErro(err.message);
    } finally {
      setEnviando(false);
    }
  }

  async function tocarNaFrase(texto, el) {
    if (tocada?.texto.toLowerCase() === texto.toLowerCase()) { setTocada(null); return; }
    setAlvo(el);
    falarSozinho(texto);
    const pronto = explicadaGuardada(deck.id, texto);
    if (pronto && (pronto.fala || conexao === "fora")) { setTocada({ texto, item: pronto }); return; }
    if (conexao === "fora") { setTocada({ texto, erro: "Sem internet: a tradução precisa da IA." }); return; }
    setTocada({ texto });
    try {
      const item = await api.explicarPalavra(deck.id, texto, semNegrito(card.frase.en));
      guardarExplicada(deck.id, texto, item);
      setTocada((t) => (t?.texto === texto ? { ...t, item } : t));
    } catch (err) {
      setTocada((t) => (t?.texto === texto ? { ...t, erro: err.message } : t));
    }
  }

  async function outroSentidoTocada() {
    const texto = tocada.texto;
    setTocada({ texto });
    try {
      const item = await api.explicarPalavra(deck.id, texto, semNegrito(card.frase.en), true);
      guardarExplicada(deck.id, texto, item);
      setTocada((t) => (t?.texto === texto ? { ...t, item } : t));
    } catch (err) {
      setTocada((t) => (t?.texto === texto ? { ...t, erro: err.message } : t));
    }
  }

  async function adicionarTocada() {
    const atual = tocada;
    setTocada({ ...atual, adicionando: true });
    try {
      await api.adicionarPalavras(deck.id, [atual.item], true);
      esquecerExplicada(deck.id, atual.texto);
      setTocada((t) => (t?.texto === atual.texto ? { ...t, adicionando: false, adicionada: true } : t));
    } catch (err) {
      setTocada((t) => (t?.texto === atual.texto ? { ...t, adicionando: false, erro: err.message } : t));
    }
  }

  async function explicar() {
    setExplicando(true);
    try {
      const r = await api.explicarConceito(card.card_id);
      setExplicacao(r.explanation || r.explicacao || "");
    } catch (err) {
      setExplicacao(err.message);
    } finally {
      setExplicando(false);
    }
  }

  // Atalhos: espaço mostra, 1-4 respondem. Nunca dentro de um campo.
  const refResponder = useRef(responder);
  refResponder.current = responder;
  const refMostrar = useRef(mostrar);
  refMostrar.current = mostrar;
  const refSugerida = useRef(sugerida);
  refSugerida.current = sugerida;
  useEffect(() => {
    function onKey(e) {
      if (e.key === "Escape") { setTocada(null); return; }
      if (e.target.closest?.("input, textarea, select, .vc-pg-livre, .vc-balao") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === " " || e.key === "Enter") {
        if (!virado) { e.preventDefault(); refMostrar.current(); }
        else if (e.key === "Enter" && refSugerida.current && !e.repeat) { e.preventDefault(); refResponder.current(refSugerida.current); }
      } else if (["1", "2", "3", "4"].includes(e.key) && virado) {
        e.preventDefault();
        refResponder.current(Number(e.key));
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [virado]);

  const contadores = dados?.contadores;
  const cabecalho = (
    <header className="topo">
      <div className="topo-esquerda">
        <button className="botao-texto" onClick={aoVoltar}>← Voltar</button>
        <span className="estudo-deck-nome">{deck.title}</span>
      </div>
      <div className="topo-direita">
        {contadores && (
          <div className="vc-progresso" aria-label="Palavras de hoje">
            {contadores.novas > 0 && <span className="vc-chip vc-chip-novo">{contadores.novas} {contadores.novas === 1 ? "nova" : "novas"}</span>}
            {contadores.aprendendo > 0 && <span className="vc-chip vc-chip-aprendendo">{contadores.aprendendo} aprendendo</span>}
            {contadores.revisar > 0 && <span className="vc-chip vc-chip-revisar">{contadores.revisar} para revisar</span>}
          </div>
        )}
        <ToggleTema />
      </div>
    </header>
  );

  if (carregando && !dados) {
    return <div className="pagina">{cabecalho}<main className="conteudo estudo-centro"><p className="vazio-dica">Carregando…</p></main></div>;
  }

  if (!card) {
    const aguardando = dados?.motivo === "aguardando";
    return (
      <div className="pagina">
        {cabecalho}
        <main className="conteudo estudo-centro">
          {erro ? (
            <div className="estudo-concluido">
              <p className="erro">{erro}</p>
              <button className="botao-principal estudo-concluido-botao" onClick={() => carregar()}>
                Tentar de novo
              </button>
            </div>
          ) : (
            <div className="estudo-concluido">
              <div className="estudo-concluido-icone">{aguardando ? "⏳" : "✓"}</div>
              <h2 className="estudo-concluido-titulo">
                {aguardando ? "Pausa curta" : "Palavras de hoje feitas!"}
              </h2>
              <p className="estudo-concluido-sub">
                {aguardando
                  ? `As palavras que você está aprendendo voltam em ${tempoLegivel(dados.volta_em_s)}.`
                  : dados?.pagina
                    ? <>Você já conhece <b>{dados.pagina.conhece_pct}%</b> desta página. Que tal ler agora e ver a diferença?</>
                    : "Amanhã tem mais. Quer aprender outras? Adicione palavras ao deck."}
              </p>
              {aguardando ? (
                <button className="botao-principal estudo-concluido-botao" onClick={() => carregar()}>Ver de novo</button>
              ) : dados?.pagina ? (
                <button className="botao-principal estudo-concluido-botao" onClick={aoLerPagina}>📖 Ler a página</button>
              ) : (
                <button className="botao-principal estudo-concluido-botao" onClick={aoAdicionarPalavras}>
                  + Adicionar palavras
                </button>
              )}
              <button className="botao-texto" onClick={aoVoltar}>Voltar ao deck</button>
            </div>
          )}
        </main>
      </div>
    );
  }

  return (
    <div className="pagina">
      {cabecalho}
      <main className="conteudo estudo-centro">
        {erro && <p className="erro">{erro}</p>}
        {temVoz && semSom && !virado && (
          <p className="vc-sem-som" role="status">
            🔇 Sem áudio por 1 hora
            <button type="button" className="botao-texto" disabled={escrita.fase === "conferindo"}
              onClick={() => trocarSom(false)}>Voltar a ouvir</button>
          </p>
        )}
        <div className="cartao-estudo vc-cartao">
          {lac ? (
            <FrenteEscrever card={card} lac={lac} ouvindo={ouvindo} escrita={escrita} setEscrita={setEscrita}
              aoConferir={conferir} aoNaoSei={naoSei} aoSemSom={() => trocarSom(true)} frenteRef={frenteRef} tocada={tocada} aoTocar={tocarNaFrase}>
              {tocada && (
                <BalaoPalavra tocada={tocada} alvo={alvo} caixa={frenteRef.current}
                  aoFechar={fecharBalao} aoAdicionar={adicionarTocada} aoOutroSentido={outroSentidoTocada} />
              )}
            </FrenteEscrever>
          ) : (
          <div className="vc-frente" ref={frenteRef}>
            <span className="cartao-lado-label">
              {card.nova ? "Palavra nova · " : ""}Inglês → Português
            </span>
            <div className="vc-palavra-linha">
              <h1 className="vc-palavra" lang="en">{card.palavra}</h1>
              <BotaoOuvir texto={card.palavra} />
            </div>
            <ComoSeFala fala={card.fala} />
            {card.classe && <p className="vc-classe">{card.classe}</p>}
            {card.do_livro && (
              <p className="vc-origem">📖 {dados.pagina?.livro ? `${dados.pagina.livro} · ` : ""}{deck.title}</p>
            )}
            <p className="vc-frase" lang="en">“<FraseTocavel texto={card.frase.en} tocada={tocada} aoTocar={tocarNaFrase} />”</p>
            {temVoz && (
              <button type="button" className="botao-texto vc-ouvir-frase" onClick={() => falar(semNegrito(card.frase.en))}>
                Ouvir a frase
              </button>
            )}
            <p className="vc-toque-dica">Travou em alguma palavra da frase? Toque nela.</p>
            {tocada && (
              <BalaoPalavra tocada={tocada} alvo={alvo} caixa={frenteRef.current}
                aoFechar={fecharBalao} aoAdicionar={adicionarTocada} aoOutroSentido={outroSentidoTocada} />
            )}
          </div>
          )}

          {!virado ? (lac ? null : (
            <>
              <button className="botao-principal botao-mostrar" onClick={mostrar}>Mostrar resposta</button>
              <p className="vc-atalho"><kbd>espaço</kbd> mostra a resposta</p>
            </>
          )) : copiando ? null : (
            <>
              {!lac && <div className="cartao-divisor" />}
              {!lac && <div className="vc-verso">
                <p className="vc-traducao">{card.traducao}</p>
                <p className="vc-frase-pt">{card.frase.pt}</p>
                {card.alerta && <p className="vc-alerta">⚠️ {card.alerta}</p>}
                {card.combina?.length > 0 && (
                  <p className="vc-combina">
                    Combina com: {card.combina.map((c) => <code key={c} lang="en">{c}</code>)}
                  </p>
                )}
              </div>}
              <div className="notas vc-notas">
                {BOTOES.map((b) => (
                  <button key={b.tecla} className={`nota nota-${b.classe}${sugerida === b.tecla ? " vc-nota-sugerida" : ""}`}
                    disabled={enviando} aria-description={sugerida === b.tecla ? "sugerido" : undefined}
                    onClick={() => responder(b.tecla)}>
                    <span className="vc-nota-tempo">{tempoLegivel(dados.previsao[String(b.tecla)])}</span>
                    {b.rotulo}
                    <kbd className="vc-nota-tecla">{b.tecla}</kbd>
                  </button>
                ))}
              </div>
              {sugerida && <p className="vc-atalho"><kbd>enter</kbd> usa a sugerida</p>}
              {explicacao ? (
                <div className="revelar-explicacao vc-explicacao">
                  <span className="cartao-lado-label">Explicação</span>
                  <p className="revelar-explicacao-texto">{explicacao}</p>
                </div>
              ) : (
                <button className="botao-texto vc-explicar" onClick={explicar} disabled={explicando || !online}
                  title={online ? undefined : "Precisa de internet"}>
                  {explicando ? "Explicando…" : `💡 Explique melhor “${card.palavra}”`}
                </button>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}

// ─── Criar / adicionar palavras ────────────────────────────────────────────

function ItemGerado({ item, aoMudar, aoRemover }) {
  const [editando, setEditando] = useState(false);
  return (
    <li className="vc-item">
      <BotaoOuvir texto={item.palavra} pequeno />
      <div className="vc-item-texto">
        <div className="vc-item-topo">
          <b lang="en">{item.palavra}</b>
          {!editando && item.fala && <span className="vc-item-fala">{item.fala}</span>}
          {item.classe && <span className="vc-item-classe">{item.classe}</span>}
          {item.alerta && <span className="vc-item-alerta" title={item.alerta}>falso cognato</span>}
        </div>
        {editando ? (
          <div className="vc-item-edicao">
            <label className="campo"><span>Tradução</span>
              <input value={item.traducao} onChange={(e) => aoMudar({ ...item, traducao: e.target.value })} />
            </label>
            <label className="campo"><span>Como se fala</span>
              <input value={item.fala} onChange={(e) => aoMudar({ ...item, fala: e.target.value })} />
            </label>
          </div>
        ) : (
          <>
            <span className="vc-item-traducao">{item.traducao}</span>
            <span className="vc-item-frase" lang="en">“{semNegrito(item.frases[0]?.en)}”</span>
          </>
        )}
      </div>
      <div className="vc-item-acoes">
        <button type="button" className="botao-texto" onClick={() => setEditando(!editando)}
          disabled={editando && !item.traducao.trim()}>
          {editando ? "Pronto" : "Editar"}
        </button>
        {!editando && (
          <button type="button" className="botao-texto vc-item-remover" onClick={aoRemover}
            aria-label={`Remover ${item.palavra}`}>Remover</button>
        )}
      </div>
    </li>
  );
}

export function CriarVocabulario({ pastaId = null, deck = null, aoVoltar, aoConcluir }) {
  // "digitar" = a pessoa escreve as palavras; "pagina" = cola uma página de
  // livro e a IA escolhe. Página só em deck novo: o deck É aquela página.
  const [modo, setModo] = useState("digitar");
  const [titulo, setTitulo] = useState("");
  const [texto, setTexto] = useState("");
  const [itens, setItens] = useState([]);
  const [novasPorDia, setNovasPorDia] = useState(10);
  const [gerando, setGerando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");
  const online = useOnline();

  const palavras = texto.split(/\n|,|;/).map((p) => p.trim()).filter(Boolean);
  const LIMITE = 30;

  async function completar() {
    setErro("");
    setGerando(true);
    try {
      const r = await api.gerarVocabulario(palavras.slice(0, LIMITE));
      // Junta com o que já foi completado antes, sem repetir palavra.
      setItens((atuais) => {
        const vistas = new Set(atuais.map((i) => i.palavra.toLowerCase()));
        return [...atuais, ...r.itens.filter((i) => !vistas.has(i.palavra.toLowerCase()))];
      });
      setTexto("");
    } catch (err) {
      setErro(`${err.message} As palavras continuam aqui.`);
    } finally {
      setGerando(false);
    }
  }

  async function salvar() {
    setErro("");
    setSalvando(true);
    try {
      if (deck) {
        await api.adicionarPalavras(deck.id, itens);
        aoConcluir(deck);
      } else {
        aoConcluir(await api.criarDeckVocabulario(titulo.trim(), itens, pastaId, novasPorDia));
      }
    } catch (err) {
      setErro(err.message);
      setSalvando(false);
    }
  }

  const podeSalvar = itens.length > 0 && (deck || titulo.trim()) && !salvando && online;

  return (
    <div className="pagina">
      <header className="topo">
        <div className="topo-esquerda">
          <button className="botao-texto" onClick={aoVoltar}>← Voltar</button>
          <span className="estudo-deck-nome">{deck ? deck.title : "Novo deck de vocabulário"}</span>
        </div>
        <ToggleTema />
      </header>
      <main className="conteudo vc-criar">
        <h1 className="vc-criar-titulo">{deck ? "Adicionar palavras" : "Que palavras você quer aprender?"}</h1>
        {!deck && (
          <div className="vc-abas" role="tablist" aria-label="Como escolher as palavras">
            <button type="button" role="tab" aria-selected={modo === "digitar"}
              className={`vc-aba${modo === "digitar" ? " ativa" : ""}`} onClick={() => setModo("digitar")}>
              Digitar palavras
            </button>
            <button type="button" role="tab" aria-selected={modo === "pagina"}
              className={`vc-aba${modo === "pagina" ? " ativa" : ""}`} onClick={() => setModo("pagina")}>
              Colar uma página
            </button>
          </div>
        )}
        {modo === "pagina" ? (
          <PaginaDoLivro titulo={titulo} setTitulo={setTitulo} pastaId={pastaId}
            novasPorDia={novasPorDia} setNovasPorDia={setNovasPorDia} aoConcluir={aoConcluir} online={online} />
        ) : (<>
        <p className="vc-criar-sub">
          Uma por linha. A IA completa a tradução, como se fala e 3 frases de exemplo no nível intermediário.
        </p>

        {!deck && (
          <label className="campo">
            <span>Nome do deck</span>
            <input value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder="Ex: Inglês — Trabalho" />
          </label>
        )}

        <label className="campo">
          <span>Palavras em inglês</span>
          <textarea className="vc-entrada" rows={5} value={texto} onChange={(e) => setTexto(e.target.value)}
            placeholder={"pretend\ndeadline\nfigure out"} lang="en" />
        </label>
        <div className="vc-completar-linha">
          <button type="button" className="botao-principal vc-completar" onClick={completar}
            disabled={!palavras.length || gerando || !online || palavras.length > LIMITE}>
            {gerando ? "Completando…" : `Completar com IA${palavras.length ? ` (${palavras.length})` : ""}`}
          </button>
          {palavras.length > LIMITE && <span className="vc-gerado-dica">No máximo {LIMITE} por vez.</span>}
          {!online && <span className="vc-gerado-dica">Precisa de internet.</span>}
        </div>
        {erro && <p className="erro">{erro}</p>}

        {itens.length > 0 && (
          <>
            <div className="vc-gerado-cabecalho">
              <span className="explorer-secao-titulo">
                {itens.length} {itens.length === 1 ? "palavra pronta" : "palavras prontas"}
              </span>
              <span className="vc-gerado-dica">Confira antes de salvar: dá pra corrigir ou tirar qualquer uma.</span>
            </div>
            <ul className="vc-lista">
              {itens.map((item, i) => (
                <ItemGerado key={item.palavra} item={item}
                  aoMudar={(novo) => setItens(itens.map((x, j) => (j === i ? novo : x)))}
                  aoRemover={() => setItens(itens.filter((_, j) => j !== i))} />
              ))}
            </ul>
            <div className="vc-criar-rodape">
              {!deck ? (
                <label className="vc-novas">
                  Palavras novas por dia
                  <select value={novasPorDia} onChange={(e) => setNovasPorDia(Number(e.target.value))}>
                    {NOVAS_POR_DIA_OPCOES.map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
              ) : <span />}
              <button className="botao-principal vc-criar-botao" onClick={salvar} disabled={!podeSalvar}>
                {salvando ? "Salvando…" : deck ? "Adicionar ao deck" : "Criar deck"}
              </button>
            </div>
          </>
        )}
        </>)}
      </main>
    </div>
  );
}

// ─── Colar uma página de livro ─────────────────────────────────────────────

const PAGINA_MAX = 8000;

const PALAVRA_RE = /[A-Za-z]+(?:['’][A-Za-z]+)*/g;

function contarPalavras(texto) {
  return (texto.match(PALAVRA_RE) || []).length;
}

// Texto copiado de PDF traz a hifenização do livro: "organi- zation" ou
// "organi-\nzation". Junta só quando depois do hífen vem espaço/quebra E
// letra minúscula ("trade-off" fica). "pre- and post-" também fica.
const NAO_JUNTAR = new Set(["and", "or", "nor", "to", "as", "vs"]);
// Hífen comum, tipográfico (U+2010/2011) ou invisível (U+00AD), seguido de
// qualquer espaço (o PDF manda NBSP). Mesma regra do servidor.
const QUEBRA_PDF = /([A-Za-z]{2,})(?:[-\u2010\u2011]\s+|\u00ad\s*)([a-z]+)/g;

export function arrumarTextoDoPdf(texto) {
  const juntadas = [];
  const arrumado = texto.replace(QUEBRA_PDF, (tudo, antes, depois) => {
    if (NAO_JUNTAR.has(depois)) return tudo;
    juntadas.push([`${antes}- ${depois}`, antes + depois]);   // mostrado sempre com "- "
    return antes + depois;
  });
  return { texto: arrumado, juntadas };
}

function Cobertura({ conhecePct, total }) {
  return (
    <section className="vc-pg-meta" aria-label="Quanto da página você conhece">
      <p className="vc-pg-meta-titulo">
        Para ler esta página com fluidez: <b>{total} {total === 1 ? "palavra" : "palavras"}</b>
      </p>
      <div className="vc-pg-barra" aria-hidden="true">
        <span className="vc-pg-barra-sabe" style={{ width: `${conhecePct}%` }} />
        <span className="vc-pg-barra-deck" style={{ width: `${100 - conhecePct}%` }} />
      </div>
      <p className="vc-pg-legenda">
        <span><i className="vc-pg-bola sabe" /> Você já conhece ~{conhecePct}%</span>
        <span><i className="vc-pg-bola deck" /> Este deck completa o resto</span>
      </p>
    </section>
  );
}

function PaginaDoLivro({ titulo, setTitulo, pastaId, novasPorDia, setNovasPorDia, aoConcluir, online }) {
  const [texto, setTexto] = useState("");
  const [analise, setAnalise] = useState(null);
  const [desmarcadas, setDesmarcadas] = useState(() => new Set());
  const [analisando, setAnalisando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");
  // { bruto, juntadas }: o que foi colado antes de arrumar, pra desfazer.
  const [arrumado, setArrumado] = useState(null);

  const palavrasNaPagina = contarPalavras(texto);
  const longa = texto.trim().length > PAGINA_MAX;
  const marcadas = analise ? analise.itens.filter((i) => !desmarcadas.has(i.palavra)) : [];

  async function analisar() {
    setErro("");
    setAnalisando(true);
    try {
      setAnalise(await api.analisarPagina(texto.trim()));
      setDesmarcadas(new Set());
    } catch (err) {
      setErro(`${err.message} O texto continua aqui.`);
    } finally {
      setAnalisando(false);
    }
  }

  function colar(e) {
    const colado = e.clipboardData?.getData("text") || "";
    const r = arrumarTextoDoPdf(colado);
    if (!r.juntadas.length) return;
    e.preventDefault();
    const campo = e.currentTarget;
    const inicio = campo.selectionStart ?? texto.length;
    const fim = campo.selectionEnd ?? texto.length;
    setTexto(texto.slice(0, inicio) + r.texto + texto.slice(fim));
    setArrumado({ bruto: texto.slice(0, inicio) + colado + texto.slice(fim), juntadas: r.juntadas });
  }

  function alternar(palavra) {
    setDesmarcadas((atual) => {
      const nova = new Set(atual);
      if (nova.has(palavra)) nova.delete(palavra); else nova.add(palavra);
      return nova;
    });
  }

  async function salvar() {
    setErro("");
    setSalvando(true);
    try {
      aoConcluir(await api.criarDeckVocabulario(titulo.trim(), marcadas, pastaId, novasPorDia, texto.trim()));
    } catch (err) {
      setErro(err.message);
      setSalvando(false);
    }
  }

  const campoNome = (
    <label className="campo">
      <span>Nome do deck</span>
      <input value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder="Ex: Cap. 3 · pág. 42" />
    </label>
  );

  if (!analise) {
    return (
      <>
        <p className="vc-criar-sub">
          Cole uma página do livro em inglês. A IA escolhe as palavras que faltam para você ler essa
          página com fluidez e guarda a frase do livro onde cada uma apareceu.
        </p>
        {campoNome}
        <label className="campo">
          <span>Página do livro</span>
          <textarea className="vc-entrada vc-pg-texto" rows={12} value={texto} lang="en"
            onChange={(e) => { setTexto(e.target.value); setArrumado(null); }} onPaste={colar}
            placeholder="Cole aqui o texto da página…" />
        </label>
        {arrumado && (
          <div className="vc-pg-arrumado" role="status">
            <span className="vc-pg-arrumado-icone" aria-hidden="true">✓</span>
            <div>
              <p>
                <b>Arrumei o texto que veio do PDF:</b> juntei {arrumado.juntadas.length}{" "}
                {arrumado.juntadas.length === 1 ? "palavra que estava partida" : "palavras que estavam partidas"} na quebra de linha.
              </p>
              <p className="vc-pg-arrumado-ex" lang="en">
                {arrumado.juntadas.slice(0, 2).map(([antes, depois], i) => (
                  <span key={i}>{i > 0 && " · "}<s>{antes}</s> → {depois}</span>
                ))}
                {arrumado.juntadas.length > 2 && ` · +${arrumado.juntadas.length - 2}`}
              </p>
            </div>
            <button type="button" className="botao-texto"
              onClick={() => { setTexto(arrumado.bruto); setArrumado(null); }}>Desfazer</button>
          </div>
        )}
        <div className="vc-completar-linha">
          <button type="button" className="botao-principal vc-completar" onClick={analisar}
            disabled={palavrasNaPagina < 15 || longa || analisando || !online}>
            {analisando ? "Lendo a página…" : "Escolher palavras com IA"}
          </button>
          {longa ? <span className="vc-gerado-dica">Texto longo demais: cole uma página por vez.</span>
            : palavrasNaPagina > 0 && <span className="vc-gerado-dica">{palavrasNaPagina} palavras na página</span>}
          {!online && <span className="vc-gerado-dica">Precisa de internet.</span>}
        </div>
        {erro && <p className="erro">{erro}</p>}
      </>
    );
  }

  return (
    <>
      {campoNome}
      <div className="vc-pg-colada">
        <span>Página colada · {analise.total_palavras} palavras</span>
        <button type="button" className="botao-texto" onClick={() => setAnalise(null)}>Trocar página</button>
      </div>
      {analise.itens.length === 0 ? (
        <p className="vc-pg-vazio">
          Nenhuma palavra nova nesta página: você já estuda tudo o que ela tem de difícil. 🎉
        </p>
      ) : (
        <>
          <Cobertura conhecePct={analise.conhece_pct} total={analise.itens.length} />
          {analise.ja_estuda.length > 0 && (
            <p className="vc-pg-pulou">
              Ficaram de fora {analise.ja_estuda.length} que você já estuda:
              {analise.ja_estuda.map((p) => <code key={p} lang="en">{p}</code>)}
            </p>
          )}
          <div className="vc-gerado-cabecalho">
            <span className="explorer-secao-titulo">Escolhidas pela IA</span>
            <span className="vc-gerado-dica">Já sabe alguma? É só desmarcar.</span>
          </div>
          <ul className="vc-lista">
            {analise.itens.map((it) => {
              const marcada = !desmarcadas.has(it.palavra);
              return (
                <li key={it.palavra} className={`vc-item vc-pg-item${marcada ? "" : " desmarcada"}`}>
                  <input type="checkbox" className="vc-pg-check" checked={marcada}
                    onChange={() => alternar(it.palavra)} aria-label={`Aprender ${it.palavra}`} />
                  <div className="vc-item-texto">
                    <div className="vc-item-topo">
                      <b lang="en">{it.palavra}</b>
                      {it.fala && <span className="vc-item-fala">{it.fala}</span>}
                      {it.classe && <span className="vc-item-classe">{it.classe}</span>}
                      {it.alerta && <span className="vc-item-alerta" title={it.alerta}>atenção</span>}
                    </div>
                    <span className="vc-item-traducao">{it.traducao}</span>
                    {it.trecho && (
                      <span className="vc-pg-trecho" lang="en">
                        <span className="vc-pg-selo">📖 no livro</span> {comNegrito(it.trecho.en)}
                      </span>
                    )}
                  </div>
                  <BotaoOuvir texto={it.palavra} pequeno />
                </li>
              );
            })}
          </ul>
        </>
      )}
      {erro && <p className="erro">{erro}</p>}
      <div className="vc-criar-rodape">
        <label className="vc-novas">
          Palavras novas por dia
          <select value={novasPorDia} onChange={(e) => setNovasPorDia(Number(e.target.value))}>
            {NOVAS_POR_DIA_OPCOES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button className="botao-principal vc-criar-botao" onClick={salvar}
          disabled={!marcadas.length || !titulo.trim() || salvando || !online}>
          {salvando ? "Salvando…" : `Criar deck com ${marcadas.length}`}
        </button>
      </div>
    </>
  );
}

// ─── Ler a página ──────────────────────────────────────────────────────────

const escaparRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Quebra o parágrafo em palavras do deck (sublinhadas; a forma mais longa
// ganha: "roll out" antes de "roll") e palavras soltas, que também são
// tocáveis -- a IA pode ter deixado de fora uma que a pessoa não sabe.
function marcarPalavras(paragrafo, formas, tocada, aoTocarDeck, aoTocarLivre) {
  const soltas = (trecho, chave) => trecho.split(/([A-Za-z]+(?:['’][A-Za-z]+)*)/).map((p, j) => {
    if (j % 2 === 0) return p;
    const ativa = tocada?.livre && tocada.texto.toLowerCase() === p.toLowerCase();
    return (
      <span key={`${chave}-${j}`} role="button" tabIndex={0} className={`vc-pg-livre${ativa ? " tocada" : ""}`}
        onClick={() => aoTocarLivre(p)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); aoTocarLivre(p); } }}>
        {p}
      </span>
    );
  });
  if (!formas.length) return soltas(paragrafo, "s");
  const re = new RegExp(`(?<![A-Za-z])(${formas.map(([f]) => f.split(/\s+/).map(escaparRegex).join("\\s+")).join("|")})(?![A-Za-z])`, "gi");
  const achar = (trecho) => {
    const t = trecho.toLowerCase().replace(/\s+/g, " ");
    return formas.find(([f]) => f.toLowerCase() === t)?.[1];
  };
  return paragrafo.split(re).map((parte, i) => {
    if (i % 2 === 0) return soltas(parte, i);
    const p = achar(parte);
    if (!p) return soltas(parte, i);
    const classe = p.estado === "aprendida" ? "sabida" : "falta";
    const ativa = !tocada?.livre && tocada?.palavra === p.palavra;
    const tocar = () => { if (!ativa) falar(parte); aoTocarDeck(ativa ? null : p.palavra); };
    return (
      // span e não <button>: o navegador desenha botão como bloco, e uma
      // expressão que quebra de linha saía do fluxo do texto.
      <span key={i} role="button" tabIndex={0} className={`vc-pg-palavra ${classe}${ativa ? " tocada" : ""}`}
        onClick={tocar}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); tocar(); } }}>
        {parte}
      </span>
    );
  });
}

// Explicações de palavras tocadas ficam no aparelho: cada palavra de cada
// página custa uma chamada à IA uma vez só, mesmo fechando a tela, e as já
// tocadas funcionam sem internet. Teto global porque um livro inteiro de
// páginas tocadas encheria o localStorage (~5MB pro domínio).
const CHAVE_EXPLICADAS = "estalo_explicadas";
const MAX_EXPLICADAS = 400;

function _explicadas() {
  try {
    const lista = JSON.parse(localStorage.getItem(CHAVE_EXPLICADAS) || "[]");
    return Array.isArray(lista) ? lista : [];
  } catch {
    return [];
  }
}
const _chaveExplicada = (deckId, palavra) => `${token.usuarioId()}:${deckId}:${palavra.toLowerCase()}`;

// Guardada sem pronúncia (até 2026-12-18 o servidor descartava a de uma
// sílaba, "when", "must"): com internet, quem chama pede de novo.
function explicadaGuardada(deckId, palavra) {
  const k = _chaveExplicada(deckId, palavra);
  return _explicadas().find((e) => e.k === k)?.item ?? null;
}

function guardarExplicada(deckId, palavra, item) {
  const k = _chaveExplicada(deckId, palavra);
  const lista = _explicadas().filter((e) => e.k !== k);
  lista.push({ k, item });
  try {
    localStorage.setItem(CHAVE_EXPLICADAS, JSON.stringify(lista.slice(-MAX_EXPLICADAS)));
  } catch {
    // Sem espaço: a próxima vez só chama a IA de novo.
  }
}

function esquecerExplicada(deckId, palavra) {
  const k = _chaveExplicada(deckId, palavra);
  try {
    localStorage.setItem(CHAVE_EXPLICADAS, JSON.stringify(_explicadas().filter((e) => e.k !== k)));
  } catch { /* ignora */ }
}

// ─── Ouvir a página ────────────────────────────────────────────────────────
// Voz do aparelho (grátis e sem internet), uma frase por vez: o Chrome
// corta falas longas, e frase a frase dá pra pular, voltar e recomeçar de
// onde a pessoa tocou. Escolhida sobre a voz da OpenAI em 2026-12-18.

const CHAVE_VOZ_LEITURA = "estalo_leitura_voz";

export function dividirFrases(paragrafo) {
  return paragrafo.trim().split(/(?<=[.!?…]["”’)]?)\s+(?=["“(]?[A-Z0-9])/).filter(Boolean);
}

function _prefsLeitura() {
  try { return JSON.parse(localStorage.getItem(CHAVE_VOZ_LEITURA) || "{}") || {}; } catch { return {}; }
}

function _vozesIngles() {
  const boa = (v) => (/(enhanced|premium|natural|neural|google us|samantha|ava|allison)/i.test(v.name) ? 0 : 1)
    + (/en[-_]US/i.test(v.lang) ? 0 : 0.5);
  return window.speechSynthesis.getVoices().filter((v) => /^en[-_]/i.test(v.lang)).sort((a, b) => boa(a) - boa(b));
}

// Marca a palavra que está sendo falada sem mexer no DOM (CSS Custom
// Highlight). Onde o aparelho não avisa a palavra, fica só a frase.
function marcarPalavraFalada(el, inicio, tamanho) {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
  CSS.highlights.delete("vc-falando");
  if (!el || inicio == null) return;
  const texto = el.textContent;
  const fim = tamanho ? inicio + tamanho : inicio + (texto.slice(inicio).match(/^[A-Za-z'’-]+/)?.[0].length || 0);
  if (fim <= inicio) return;
  const andar = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0, achouInicio = false;
  for (let n = andar.nextNode(); n; n = andar.nextNode()) {
    const t = n.textContent.length;
    if (!achouInicio && inicio < pos + t) { range.setStart(n, inicio - pos); achouInicio = true; }
    if (achouInicio && fim <= pos + t) { range.setEnd(n, fim - pos); CSS.highlights.set("vc-falando", new Highlight(range)); return; }
    pos += t;
  }
}

function useLeituraEmVoz(frases, caixaRef) {
  const [atual, setAtual] = useState(0);
  const [tocando, setTocando] = useState(false);
  const [terminou, setTerminou] = useState(false);
  const [taxa, setTaxa] = useState(() => (_prefsLeitura().taxa === 0.75 ? 0.75 : 1));
  const [vozes, setVozes] = useState([]);
  const [voz, setVoz] = useState(() => _prefsLeitura().voz || "");
  const geracao = useRef(0);
  const fala = useRef(null);   // o Chrome perde o onend se a fala for coletada

  useEffect(() => {
    if (!temVoz) return undefined;
    const carregar = () => setVozes(_vozesIngles());
    carregar();
    window.speechSynthesis.addEventListener("voiceschanged", carregar);
    const parar = () => { geracao.current++; window.speechSynthesis.cancel(); };
    window.addEventListener("pagehide", parar);
    return () => {
      window.speechSynthesis.removeEventListener("voiceschanged", carregar);
      window.removeEventListener("pagehide", parar);
      parar();
      marcarPalavraFalada(null);
    };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(CHAVE_VOZ_LEITURA, JSON.stringify({ taxa, voz })); } catch { /* cheio */ }
  }, [taxa, voz]);

  const falarFrase = useCallback((i, opcoes = {}) => {
    const g = ++geracao.current;
    const sint = window.speechSynthesis;
    sint.cancel();
    marcarPalavraFalada(null);
    const u = new SpeechSynthesisUtterance(frases[i]);
    u.lang = "en-US";
    u.rate = (opcoes.taxa ?? taxa) * 0.95;
    const nome = opcoes.voz ?? voz;
    const escolhida = vozes.find((v) => v.name === nome) || vozes[0];
    if (escolhida) u.voice = escolhida;
    u.onboundary = (e) => {
      if (g !== geracao.current || (e.name && e.name !== "word")) return;
      marcarPalavraFalada(caixaRef.current?.querySelector(`[data-frase="${i}"]`), e.charIndex, e.charLength);
    };
    u.onend = () => {
      if (g !== geracao.current) return;
      marcarPalavraFalada(null);
      if (i < frases.length - 1) { setAtual(i + 1); falarFrase(i + 1, opcoes); }
      else { setTocando(false); setTerminou(true); setAtual(0); }
    };
    fala.current = u;
    sint.speak(u);
  }, [frases, taxa, voz, vozes, caixaRef]);

  const tocar = useCallback((i = atual, opcoes) => {
    if (!temVoz || !frases.length) return;
    setAtual(i); setTocando(true); setTerminou(false);
    falarFrase(i, opcoes);
  }, [atual, frases.length, falarFrase]);

  // Pausar = parar e lembrar a frase: o pause() nativo trava no Android.
  const pausar = useCallback(() => {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    marcarPalavraFalada(null);
    setTocando(false);
  }, []);

  const irPara = (i) => {
    const alvo = Math.min(Math.max(i, 0), frases.length - 1);
    if (tocando) tocar(alvo); else { setAtual(alvo); setTerminou(false); }
  };

  return {
    atual, tocando, terminou, taxa, vozes, voz, tocar, pausar,
    anterior: () => irPara(atual - 1), proxima: () => irPara(atual + 1),
    mudarTaxa: (t) => { setTaxa(t); if (tocando) tocar(atual, { taxa: t }); },
    mudarVoz: (v) => { setVoz(v); if (tocando) tocar(atual, { voz: v }); },
  };
}

function PlayerLeitura({ leitura, total }) {
  const { atual, tocando, terminou, taxa, vozes, voz } = leitura;
  const comecou = tocando || atual > 0;
  return (
    <div className="vc-pg-player" role="region" aria-label="Ouvir a página">
      <div className="vc-pg-player-prog" aria-hidden="true">
        <span style={{ width: `${terminou ? 100 : (atual / total) * 100}%` }} />
      </div>
      <div className="vc-pg-player-linha">
        <button type="button" className="vc-pg-player-btn" onClick={leitura.anterior} disabled={atual === 0} aria-label="Frase anterior">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h2v14H6zM20 5v14L9 12z" /></svg>
        </button>
        <button type="button" className="vc-pg-player-btn play" onClick={() => (tocando ? leitura.pausar() : leitura.tocar())}
          aria-label={tocando ? "Pausar" : "Ouvir a página"}>
          {tocando
            ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg>
            : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z" /></svg>}
        </button>
        <button type="button" className="vc-pg-player-btn" onClick={leitura.proxima} disabled={atual >= total - 1} aria-label="Próxima frase">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5h2v14h-2zM4 5v14l11-7z" /></svg>
        </button>
        <span className="vc-pg-player-pos" aria-live="polite">
          {terminou ? "Página lida. Ouvir de novo?" : comecou ? <>Frase <b>{atual + 1}</b> de {total}</> : "Ouvir a página"}
        </span>
        <div className="vc-pg-player-vel" role="group" aria-label="Velocidade">
          {[[0.75, "0,75x"], [1, "1x"]].map(([t, rotulo]) => (
            <button key={t} type="button" aria-pressed={taxa === t} onClick={() => leitura.mudarTaxa(t)}>{rotulo}</button>
          ))}
        </div>
      </div>
      {vozes.length > 1 && (
        <label className="vc-pg-player-voz">
          Voz do aparelho
          <select value={vozes.some((v) => v.name === voz) ? voz : vozes[0].name} onChange={(e) => leitura.mudarVoz(e.target.value)}>
            {vozes.map((v) => <option key={`${v.name}-${v.lang}`} value={v.name}>{v.name} · {v.lang}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

export function LerPagina({ deck, aoVoltar }) {
  const conexao = useConexao();
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState("");
  // Palavra do deck: { palavra }. Palavra solta: { livre: true, texto,
  // item?, erro?, adicionando?, adicionada? }.
  const [tocada, setTocada] = useState(null);
  // Frase da palavra tocada: o painel oferece ouvir a partir dela.
  const [fraseTocada, setFraseTocada] = useState(null);
  const textoRef = useRef(null);
  const paragrafos = useMemo(
    () => (dados?.texto || "").trim().split(/\n\s*\n/).filter((p) => p.trim()).map(dividirFrases),
    [dados?.texto],
  );
  const frases = useMemo(() => paragrafos.flat(), [paragrafos]);
  const leitura = useLeituraEmVoz(frases, textoRef);

  // Frase lida sempre à vista, sem ficar atrás do player.
  useEffect(() => {
    if (!leitura.tocando) return;
    const el = textoRef.current?.querySelector(`[data-frase="${leitura.atual}"]`);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.top < 70 || r.bottom > window.innerHeight - 190) {
      const suave = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "center", behavior: suave ? "smooth" : "auto" });
    }
  }, [leitura.atual, leitura.tocando]);

  // Tocar numa palavra pausa a leitura (a tradução vem com a voz quieta).
  function aoTocarNoTexto(e) {
    const el = e.target.closest?.("[data-frase]");
    if (!el || !e.target.closest(".vc-pg-palavra, .vc-pg-livre")) return;
    setFraseTocada(Number(el.dataset.frase));
    if (leitura.tocando) leitura.pausar();
  }

  function ouvirDaqui() {
    const i = fraseTocada;
    setTocada(null);
    leitura.tocar(i);
  }

  const carregar = useCallback(async () => {
    setErro("");
    try {
      setDados(await abrirLeitura(deck.id, setDados));
    } catch (err) {
      setErro(err.message);
    }
  }, [deck.id]);
  useEffect(() => { carregar(); }, [carregar]);

  const refAlternar = useRef(null);
  refAlternar.current = () => (leitura.tocando ? leitura.pausar() : leitura.tocar());
  useEffect(() => {
    const fechar = (e) => {
      if (e.key === "Escape") setTocada(null);
      if (e.key === " " && !e.target.closest?.("button, input, textarea, select, [role=button]")) {
        e.preventDefault();
        refAlternar.current();
      }
    };
    window.addEventListener("keydown", fechar);
    return () => window.removeEventListener("keydown", fechar);
  }, []);

  async function tocarLivre(texto) {
    const chave = texto.toLowerCase();
    if (tocada?.livre && tocada.texto.toLowerCase() === chave) { setTocada(null); return; }
    falar(texto);
    const pronto = explicadaGuardada(deck.id, texto);
    if (pronto && (pronto.fala || conexao === "fora")) { setTocada({ livre: true, texto, item: pronto }); return; }
    if (conexao === "fora") { setTocada({ livre: true, texto, erro: "Sem internet: a tradução de palavras fora do deck precisa da IA." }); return; }
    setTocada({ livre: true, texto });
    try {
      const item = await api.explicarPalavra(deck.id, texto);
      guardarExplicada(deck.id, texto, item);
      setTocada((t) => (t?.livre && t.texto === texto ? { ...t, item } : t));
    } catch (err) {
      setTocada((t) => (t?.livre && t.texto === texto ? { ...t, erro: err.message } : t));
    }
  }

  async function outroSentido() {
    const texto = tocada.texto;
    setTocada({ livre: true, texto });
    try {
      const item = await api.explicarPalavra(deck.id, texto, null, true);
      guardarExplicada(deck.id, texto, item);
      setTocada((t) => (t?.livre && t.texto === texto ? { ...t, item } : t));
    } catch (err) {
      setTocada((t) => (t?.livre && t.texto === texto ? { ...t, erro: err.message } : t));
    }
  }

  async function adicionar() {
    const atual = tocada;
    setTocada({ ...atual, adicionando: true, erro: "" });
    try {
      await api.adicionarPalavras(deck.id, [atual.item], true);
      esquecerExplicada(deck.id, atual.texto);
      await carregar();
      setTocada((t) => (t?.texto === atual.texto ? { ...t, adicionando: false, adicionada: true } : t));
    } catch (err) {
      setTocada((t) => (t?.texto === atual.texto ? { ...t, adicionando: false, erro: err.message } : t));
    }
  }

  const formas = (dados?.palavras || [])
    .flatMap((p) => p.formas.map((f) => [f, p]))
    .sort((a, b) => b[0].length - a[0].length);
  const doDeck = !tocada?.livre && tocada ? dados?.palavras.find((p) => p.palavra === tocada.palavra) : null;
  const total = dados?.palavras.length || 0;
  const faltam = total - (dados?.aprendidas || 0);

  return (
    <div className={`pagina${temVoz && dados && frases.length ? " vc-pg-com-voz" : ""}`}>
      <header className="topo">
        <div className="topo-esquerda">
          <button className="botao-texto" onClick={aoVoltar}>← Voltar</button>
          <span className="estudo-deck-nome">{dados?.titulo || deck.title}</span>
        </div>
        <ToggleTema />
      </header>
      <main className="conteudo vc-pg-ler">
        {erro ? (
          <div className="estudo-concluido">
            <p className="erro">{erro}</p>
            <button className="botao-principal estudo-concluido-botao" onClick={carregar}>Tentar de novo</button>
          </div>
        ) : !dados ? (
          <p className="vazio-dica">Carregando…</p>
        ) : (
          <>
            <div className="vc-pg-ler-cabeca">
              {faltam > 0 ? (
                <p className="vc-pg-ler-titulo">
                  Faltam <b>{faltam} {faltam === 1 ? "palavra" : "palavras"}</b> para ler esta página com fluidez
                </p>
              ) : (
                <p className="vc-pg-ler-titulo pronta">
                  <b>Página pronta.</b>{" "}
                  {total === 1 ? "A palavra do deck está aprendida." : `As ${total} palavras do deck estão aprendidas.`}
                </p>
              )}
              <div className="vc-pg-ler-barra" aria-hidden="true"><span style={{ width: `${dados.conhece_pct}%` }} /></div>
              <p className="vc-pg-ler-sub">
                <span className="vc-pg-ler-pct">
                  {faltam > 0
                    ? `${dados.conhece_pct}% do texto você já entende · ${dados.aprendidas} de ${total} aprendidas`
                    : "Toque em qualquer palavra que ainda te trave"}
                </span>
                <span className="vc-pg-leg sabida">aprendida</span>
                <span className="vc-pg-leg falta">ainda aprendendo</span>
              </p>
            </div>
            <article className="vc-pg-texto-ler" lang="en" ref={textoRef} onClickCapture={aoTocarNoTexto}>
              {(() => {
                let n = 0;
                return paragrafos.map((par, i) => (
                  <p key={i}>{par.map((frase, j) => {
                    const k = n++;
                    const agora = k === leitura.atual && (leitura.tocando || leitura.atual > 0) && !leitura.terminou;
                    return (
                      <span key={j}>
                        {j > 0 && " "}
                        <span data-frase={k} className={`vc-pg-frase${agora ? " agora" : ""}`}>
                          {marcarPalavras(frase, formas, tocada, (palavra) => setTocada(palavra ? { palavra } : null), tocarLivre)}
                        </span>
                      </span>
                    );
                  })}</p>
                ));
              })()}
            </article>
            <p className="vc-pg-ler-dica">
              Toque em qualquer palavra para ver a tradução. Se uma que não está sublinhada te travou, adicione ao deck.
            </p>
          </>
        )}
      </main>
      {temVoz && dados && frases.length > 0 && <PlayerLeitura leitura={leitura} total={frases.length} />}
      {doDeck && (
        <div className="vc-pg-dica-palavra" role="dialog" aria-label={doDeck.palavra}>
          <div className="vc-pg-dp-linha">
            <BotaoOuvir texto={doDeck.palavra} />
            <div className="vc-pg-dp-texto">
              <p className="vc-pg-dp-topo">
                <b lang="en">{doDeck.palavra}</b>
                {doDeck.fala && <span className="vc-item-fala">{doDeck.fala}</span>}
              </p>
              <p className="vc-pg-dp-trad">{doDeck.traducao}</p>
            </div>
            <span className={`vc-chip ${doDeck.estado === "aprendida" ? "vc-chip-revisar" : "vc-chip-aprendendo"} vc-pg-dp-estado`}>
              {doDeck.estado === "aprendida" ? "aprendida" : "ainda aprendendo"}
            </span>
            <button type="button" className="botao-texto vc-pg-dp-fechar" onClick={() => setTocada(null)} aria-label="Fechar">✕</button>
          </div>
          {temVoz && fraseTocada != null && (
            <button type="button" className="vc-pg-dp-daqui" onClick={ouvirDaqui}>▶ Ouvir desta frase</button>
          )}
        </div>
      )}
      {tocada?.livre && (
        <div className="vc-pg-dica-palavra" role="dialog" aria-label={tocada.item?.palavra || tocada.texto}>
          <div className="vc-pg-dp-linha">
            {tocada.item && <BotaoOuvir texto={tocada.item.palavra} />}
            <div className="vc-pg-dp-texto">
              <p className="vc-pg-dp-topo">
                <b lang="en">{tocada.item?.palavra || tocada.texto}</b>
                {tocada.item?.fala && <span className="vc-item-fala">{tocada.item.fala}</span>}
              </p>
              {tocada.item ? <p className="vc-pg-dp-trad">{tocada.item.traducao}</p>
                : !tocada.erro && <p className="vc-pg-dp-trad">Traduzindo…</p>}
              <SeloOrigem item={tocada.item} />
            </div>
            <button type="button" className="botao-texto vc-pg-dp-fechar" onClick={() => setTocada(null)} aria-label="Fechar">✕</button>
          </div>
          {tocada.erro && <p className="erro vc-pg-dp-erro">{tocada.erro}</p>}
          {tocada.adicionada ? (
            <p className="vc-pg-dp-ok">✓ Adicionada. Já pode estudar hoje, com esta frase do livro.</p>
          ) : tocada.item && (
            <button type="button" className="botao-principal vc-pg-dp-add" onClick={adicionar} disabled={tocada.adicionando}>
              {tocada.adicionando ? textoAdicionando(tocada.item) : "Não sei esta · adicionar ao deck"}
            </button>
          )}
          <div className="vc-pg-dp-acoes">
            {temVoz && fraseTocada != null && (
              <button type="button" className="vc-pg-dp-daqui" onClick={ouvirDaqui}>▶ Ouvir desta frase</button>
            )}
            <OutroSentido tocada={tocada} aoPedir={outroSentido} />
          </div>
        </div>
      )}
    </div>
  );
}

