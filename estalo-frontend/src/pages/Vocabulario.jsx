import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { enfileirar, sincronizar } from "../outbox.js";
import useOnline from "../hooks/useOnline.js";
import ToggleTema from "../components/ToggleTema.jsx";

// Vocabulário de inglês: a IA completa a palavra, o servidor decide a
// ordem e os tempos (FSRS, ver routers/vocabulario.py no backend).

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

function falar(texto) {
  if (!temVoz || !texto) return;
  try {
    window.speechSynthesis.cancel();
    const fala = new SpeechSynthesisUtterance(texto);
    fala.lang = "en-US";
    fala.rate = 0.9;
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

// ─── Revisão ───────────────────────────────────────────────────────────────

export function RevisaoVocabulario({ deck, aoVoltar, aoAdicionarPalavras }) {
  const [dados, setDados] = useState(null);
  const [virado, setVirado] = useState(false);
  const [carregando, setCarregando] = useState(true);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState("");
  const [explicacao, setExplicacao] = useState("");
  const [explicando, setExplicando] = useState(false);
  const online = useOnline();

  const carregar = useCallback(async () => {
    setCarregando(true);
    setErro("");
    try {
      setDados(await api.proximaPalavra(deck.id));
      setVirado(false);
      setExplicacao("");
    } catch (err) {
      setErro(err.message);
    } finally {
      setCarregando(false);
    }
  }, [deck.id]);

  useEffect(() => { carregar(); }, [carregar]);

  const card = dados?.card ?? null;

  function mostrar() {
    if (!card || virado) return;
    setVirado(true);
    falar(card.palavra);
  }

  async function responder(tecla) {
    if (!card || !virado || enviando) return;
    setEnviando(true);
    setErro("");
    // Fila primeiro (ver outbox.js): a resposta fica guardada no aparelho
    // antes de qualquer envio, e sobe sozinha se a internet cair agora.
    enfileirar({ cardId: card.card_id, quality: NOTA_DO_BOTAO[tecla] });
    try {
      await sincronizar();
      await carregar();
    } catch (err) {
      setErro(err.message);
    } finally {
      setEnviando(false);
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
  useEffect(() => {
    function onKey(e) {
      if (e.target.closest?.("input, textarea, select") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === " " || e.key === "Enter") {
        if (!virado) { e.preventDefault(); refMostrar.current(); }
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
              <button className="botao-principal estudo-concluido-botao" onClick={carregar} disabled={!online}>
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
                  : "Amanhã tem mais. Quer aprender outras? Adicione palavras ao deck."}
              </p>
              {aguardando ? (
                <button className="botao-principal estudo-concluido-botao" onClick={carregar}>Ver de novo</button>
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
        <div className="cartao-estudo vc-cartao">
          <div className="vc-frente">
            <span className="cartao-lado-label">
              {card.nova ? "Palavra nova · " : ""}Inglês → Português
            </span>
            <div className="vc-palavra-linha">
              <h1 className="vc-palavra" lang="en">{card.palavra}</h1>
              <BotaoOuvir texto={card.palavra} />
            </div>
            <ComoSeFala fala={card.fala} />
            {card.classe && <p className="vc-classe">{card.classe}</p>}
            <p className="vc-frase" lang="en">“{comNegrito(card.frase.en)}”</p>
            {temVoz && (
              <button type="button" className="botao-texto vc-ouvir-frase" onClick={() => falar(semNegrito(card.frase.en))}>
                Ouvir a frase
              </button>
            )}
          </div>

          {!virado ? (
            <>
              <button className="botao-principal botao-mostrar" onClick={mostrar}>Mostrar resposta</button>
              <p className="vc-atalho"><kbd>espaço</kbd> mostra a resposta</p>
            </>
          ) : (
            <>
              <div className="cartao-divisor" />
              <div className="vc-verso">
                <p className="vc-traducao">{card.traducao}</p>
                <p className="vc-frase-pt">{card.frase.pt}</p>
                {card.alerta && <p className="vc-alerta">⚠️ {card.alerta}</p>}
                {card.combina?.length > 0 && (
                  <p className="vc-combina">
                    Combina com: {card.combina.map((c) => <code key={c} lang="en">{c}</code>)}
                  </p>
                )}
              </div>
              <div className="notas vc-notas">
                {BOTOES.map((b) => (
                  <button key={b.tecla} className={`nota nota-${b.classe}`} disabled={enviando}
                    onClick={() => responder(b.tecla)}>
                    <span className="vc-nota-tempo">{tempoLegivel(dados.previsao[String(b.tecla)])}</span>
                    {b.rotulo}
                    <kbd className="vc-nota-tecla">{b.tecla}</kbd>
                  </button>
                ))}
              </div>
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
      </main>
    </div>
  );
}
