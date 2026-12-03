import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api.js";

/**
 * Sino de avisos do cabeçalho.
 *
 * Dois tipos de coisa moram aqui, e se comportam diferente de propósito:
 *
 * - SITUAÇÃO do momento: "12 cards para revisar hoje". Não é um
 *   acontecimento -- é o estado da conta agora. Vem calculada do servidor
 *   a cada abertura, fica fixa no topo e some sozinha quando a pessoa zera.
 *   Guardada como aviso, mentiria depois da revisão.
 * - ACONTECIMENTOS: "a conversa de X está pronta" / "não deu pra gravar
 *   X". Guardados no servidor (aparecem em qualquer aparelho), com lido e
 *   não lido.
 *
 * O NÚMERO do sino conta só acontecimentos não lidos. Se contasse as
 * revisões, ficaria aceso o dia inteiro e a pessoa pararia de olhar. As
 * revisões acendem só um ponto.
 *
 * Abrir o painel marca tudo como lido; os que eram novos continuam
 * destacados enquanto o painel está aberto, pra dar tempo de ver quais
 * eram.
 *
 * Critério do que vira aviso (decisão do usuário, 02/12/2026, "80/20"):
 * só o que aconteceu enquanto a pessoa não estava olhando E que ela
 * precisa fazer algo ou estava esperando. O que o app já mostra na hora
 * (cota acabou, download concluído) não entra.
 */
const ATUALIZAR_MS = 60_000;

export default function Sino() {
  const [dados, setDados] = useState(null);
  const [aberto, setAberto] = useState(false);
  const [novosAoAbrir, setNovosAoAbrir] = useState(() => new Set());
  const raiz = useRef(null);
  const navigate = useNavigate();

  async function carregar() {
    try {
      setDados(await api.notificacoes());
    } catch {
      // Sem rede ou servidor fora: o sino só fica quieto. Não é lugar
      // pra mostrar erro -- o resto da tela já avisa quando está offline.
    }
  }

  useEffect(() => {
    carregar();
    const id = setInterval(carregar, ATUALIZAR_MS);
    const aoVoltar = () => { if (document.visibilityState === "visible") carregar(); };
    document.addEventListener("visibilitychange", aoVoltar);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", aoVoltar); };
  }, []);

  useEffect(() => {
    if (!aberto) return;
    function fora(e) { if (raiz.current && !raiz.current.contains(e.target)) setAberto(false); }
    function esc(e) { if (e.key === "Escape") setAberto(false); }
    document.addEventListener("pointerdown", fora);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", fora); document.removeEventListener("keydown", esc); };
  }, [aberto]);

  const itens = dados?.itens ?? [];
  const naoLidas = itens.filter(i => !i.lida).length;
  const revisoes = dados?.revisoes?.total ?? 0;
  const criticos = dados?.revisoes?.criticos ?? 0;

  function abrir() {
    if (aberto) { setAberto(false); return; }
    setNovosAoAbrir(new Set(itens.filter(i => !i.lida).map(i => i.id)));
    setAberto(true);
    if (naoLidas > 0) {
      setDados(d => d && { ...d, itens: d.itens.map(i => ({ ...i, lida: true })) });
      api.marcarNotificacoesLidas().catch(() => {});
    }
  }

  function ir(caminho, state) {
    setAberto(false);
    navigate(caminho, state ? { state } : undefined);
  }

  // A tela do Ouvir recebe o deck pela navegação (sem ele, volta pro
  // início -- ver OuvirPage em App.jsx). O aviso só sabe id e título, então
  // pega o deck completo da lista (que funciona offline pela cópia local);
  // se não achar, segue com o que tem.
  async function abrirOuvir(item) {
    let deck = { id: item.deck_id, title: item.deck_titulo };
    try {
      deck = (await api.listarDecks()).find(d => d.id === item.deck_id) ?? deck;
    } catch { /* segue com id e título */ }
    ir(`/deck/${item.deck_id}/ouvir`, { deck });
  }

  const rotulo = naoLidas > 0
    ? `Avisos (${naoLidas} ${naoLidas === 1 ? "novo" : "novos"})`
    : "Avisos";

  return (
    <div className="sino" ref={raiz}>
      <button className="sino-botao" onClick={abrir} aria-label={rotulo} title="Avisos"
        aria-expanded={aberto}>
        <IconeSino />
        {naoLidas > 0 ? (
          <span className="sino-contador" aria-hidden="true">{naoLidas > 9 ? "9+" : naoLidas}</span>
        ) : revisoes > 0 ? (
          <span className="sino-ponto" aria-hidden="true" />
        ) : null}
      </button>

      {aberto && (
        <div className="sino-painel" role="dialog" aria-label="Avisos">
          <div className="sino-cabecalho">
            <h2>Avisos</h2>
            <button className="sino-fechar" onClick={() => setAberto(false)} aria-label="Fechar avisos">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
            </button>
          </div>

          {revisoes > 0 && (
            <button className={`sino-revisoes${criticos > 0 ? " critico" : ""}`} onClick={() => ir("/revisao-global")}>
              <span className="sino-item-icone" aria-hidden="true">{criticos > 0 ? "🔴" : "📚"}</span>
              <span className="sino-item-texto">
                <strong>{revisoes} {revisoes === 1 ? "card para revisar" : "cards para revisar"} hoje</strong>
                {criticos > 0 && <span>{criticos} {criticos === 1 ? "crítico" : "críticos"} — você está esquecendo</span>}
              </span>
              <span className="sino-acao">Revisar</span>
            </button>
          )}

          {itens.length === 0 ? (
            <p className="sino-vazio">
              {revisoes > 0 ? "Nenhum outro aviso." : "Tudo em dia. Quando um podcast ficar pronto, ele aparece aqui."}
            </p>
          ) : (
            <ul className="sino-lista">
              {itens.map(item => (
                <li key={item.id}>
                  <button className={`sino-item${novosAoAbrir.has(item.id) ? " novo" : ""}`}
                    onClick={() => abrirOuvir(item)}>
                    <span className="sino-item-icone" aria-hidden="true">{item.tipo === "audio_falhou" ? "⚠️" : "🎧"}</span>
                    <span className="sino-item-texto">
                      {item.tipo === "audio_falhou" ? (
                        <>
                          <strong>Não deu para gravar <em>{item.deck_titulo}</em></strong>
                          <span>{item.mensagem || "Toque para tentar de novo. O que já foi gravado continua salvo."}</span>
                        </>
                      ) : (
                        <>
                          <strong>A conversa de <em>{item.deck_titulo}</em> está pronta</strong>
                          <span>Toque para ouvir.</span>
                        </>
                      )}
                      <time dateTime={item.criada_em}>{haQuantoTempo(item.criada_em)}</time>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function haQuantoTempo(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "agora";
  const m = Math.floor(s / 60);
  if (m < 60) return `há ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `há ${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "ontem" : `há ${d} dias`;
}

function IconeSino() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 8a5 5 0 0 1 10 0c0 4 1.5 5.5 2 6H3c.5-.5 2-2 2-6z" />
      <path d="M8.3 16.5a1.8 1.8 0 0 0 3.4 0" />
    </svg>
  );
}
