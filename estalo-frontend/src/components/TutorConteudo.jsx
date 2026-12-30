import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { estaOnline } from "../conexao.js";
import { frasesDe, palavraNoTempo, palavrasDosBlocos, pintar, temposDasPalavras } from "./palavrasFaladas.js";
import { buscarVoz, dividirFala, pronta } from "./vozDoTutor.js";

/**
 * Explicação do tutor (markdown) que se ouve em voz alta.
 *
 * Tocar num parágrafo começa a ler DALI e segue até o fim (pedido do usuário,
 * 2026-12-23: "tocar com o dedo no trecho e ele automaticamente já falar";
 * 2026-12-26: "quando terminar um parágrafo, pular para o próximo").
 * "Ouvir tudo" lê do começo ao fim. Enquanto toca, uma barra no pé tem
 * pausar/continuar e fechar; tocar de novo no mesmo parágrafo também pausa.
 *
 * Voz: MP3 gerado no servidor (Gemini Kore, OpenAI nova de reserva) e
 * guardado pelo texto, em partes (ver vozDoTutor.js): a primeira é curta, e
 * cada uma toca enquanto a próxima é preparada. Com `anteciparVoz` (Tutor
 * Inteligente), a primeira é pedida assim que o texto aparece, e ouvir
 * começa sem espera. O servidor diz em que segundo cada parágrafo começa
 * (X-Marcas); sem as marcas, ele é achado pela fração do texto. Sem
 * internet, ou com a IA fora, cai na voz do aparelho, parágrafo a parágrafo.
 *
 * Velocidade 1x / 1,25x / 1,5x, lembrada no aparelho.
 */

const temVoz = typeof window !== "undefined" && "speechSynthesis" in window;
const BLOCOS = "p, li, h1, h2, h3, h4, blockquote, pre";
export const VELOCIDADES = [1, 1.25, 1.5];
const CHAVE_VELOCIDADE = "estalo_tutor_velocidade";
// Quem abre o tutor e fecha logo em seguida não paga a voz.
const ESPERA_ANTECIPAR_MS = 600;

// O texto de um parágrafo como vai pro servidor: uma linha, espaços únicos.
const textoDe = (el) => el.textContent.replace(/\s+/g, " ").trim();

// Pai que rola (o modal do tutor), pra seguir a palavra falada na tela.
function paiQueRola(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

function velocidadeSalva() {
  try {
    const v = Number(localStorage.getItem(CHAVE_VELOCIDADE));
    return VELOCIDADES.includes(v) ? v : 1;
  } catch { return 1; }
}

function vozPortugues() {
  const vozes = window.speechSynthesis.getVoices().filter((v) => /^pt/i.test(v.lang));
  return vozes.find((v) => /^pt[-_]BR/i.test(v.lang)) || vozes[0] || null;
}

const rotulo = (v) => `${String(v).replace(".", ",")}x`;

export default function TutorConteudo({ texto, anteciparVoz = false }) {
  const caixaRef = useRef(null);
  const audioRef = useRef(null);
  const geracao = useRef(0);
  // parado | preparando | lendo | pausado
  const [estado, setEstado] = useState("parado");
  // O que está tocando: { de, ate, atual } em índices de parágrafo.
  const [faixa, setFaixa] = useState(null);
  const faixaRef = useRef(null);
  const [total, setTotal] = useState(0);
  const [aviso, setAviso] = useState("");
  const [velocidade, setVelocidade] = useState(velocidadeSalva);
  const velRef = useRef(velocidade);
  velRef.current = velocidade;
  const modo = useRef(null);   // "mp3" | "aparelho"
  const tocandoRef = useRef(null);   // url da parte que está tocando
  // Palavra por palavra: as palavras (com Range), quando cada uma começa,
  // qual está acesa, e se a tela segue a voz (para quando a pessoa rola).
  const palavrasRef = useRef([]);
  const temposRef = useRef([]);
  const acesa = useRef(-1);
  const seguir = useRef(true);

  function mudarFaixa(f) { faixaRef.current = f; setFaixa(f); }

  function blocosDoTexto() {
    const caixa = caixaRef.current;
    if (!caixa) return [];
    // Item de lista com parágrafo dentro: conta só o de dentro, uma vez.
    return [...caixa.querySelectorAll(BLOCOS)].filter((el) => !el.querySelector(BLOCOS) && textoDe(el));
  }

  function marcar(i) {
    const blocos = blocosDoTexto();
    blocos.forEach((el, j) => el.classList.toggle("tutor-lendo", j === i));
    const f = faixaRef.current;
    if (f && f.atual !== i) mudarFaixa({ ...f, atual: i });
  }

  function acender(i) {
    if (i === acesa.current) return;
    acesa.current = i;
    const p = palavrasRef.current[i];
    pintar(p?.range || null);
    if (!p || !seguir.current) return;
    const pai = paiQueRola(caixaRef.current);
    const r = p.range.getBoundingClientRect();
    const area = pai ? pai.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    // Fora da área visível (a barra de baixo come ~90 px): centraliza.
    if (r.top < area.top + 40 || r.bottom > area.bottom - 90) {
      const alvo = (pai ? pai.scrollTop : window.scrollY) + r.top - area.top - (area.bottom - area.top) / 3;
      (pai || window).scrollTo({ top: alvo, behavior: "smooth" });
    }
  }

  function calar() {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    const a = audioRef.current;
    if (a) { a.pause(); a.ontimeupdate = a.onended = a.onerror = null; }
  }
  function fechar() {
    calar();
    marcar(-1);
    acesa.current = -1;
    pintar(null);
    mudarFaixa(null);
    setEstado("parado");
  }

  // ---- voz do aparelho: parágrafo a parágrafo ----
  // `pulo`: quanto do primeiro parágrafo a voz do servidor já leu.
  function falarNoAparelho(blocos, de, ate, minha, pulo = 0) {
    if (!temVoz) { fechar(); setAviso("Não foi possível ouvir agora."); return; }
    modo.current = "aparelho";
    palavrasRef.current = palavrasDosBlocos(blocos);
    const voz = vozPortugues();
    setEstado("lendo");
    const falar = (i) => {
      if (minha !== geracao.current) return;
      if (i > ate) { fechar(); return; }
      marcar(i);
      const fala = new SpeechSynthesisUtterance(textoDe(blocos[i]).slice(i === de ? pulo : 0));
      fala.lang = voz?.lang || "pt-BR";
      if (voz) fala.voice = voz;
      fala.rate = velRef.current;
      fala.onend = () => falar(i + 1);
      // A voz do aparelho avisa cada palavra: aqui o destaque é exato.
      const doBloco = palavrasRef.current.map((p, k) => [p, k]).filter(([p]) => p.bloco === i);
      fala.onboundary = (ev) => {
        if (minha !== geracao.current || (ev.name && ev.name !== "word")) return;
        const achada = doBloco.filter(([p]) => p.pos <= ev.charIndex + (i === de ? pulo : 0)).at(-1);
        if (achada) acender(achada[1]);
      };
      fala.onerror = () => { if (minha === geracao.current) fechar(); };
      window.speechSynthesis.speak(fala);
    };
    window.speechSynthesis.cancel();
    falar(de);
  }

  // ---- MP3 em partes: cada uma toca enquanto a próxima é preparada ----
  async function tocarParte(k, blocos, partes, de, minha) {
    const parte = partes[k];
    // Entrando no meio (parágrafo tocado) ou seguindo da parte anterior.
    const inicio = Math.max(0, parte.linhas.findIndex((l) => l.bloco === de && l.pos === 0));
    const voz = partes.map((p) => pronta(p.texto)?.voz).find(Boolean);
    let audio = pronta(parte.texto);
    if (!audio && estaOnline()) {
      setEstado("preparando");
      audio = await buscarVoz(parte.texto, { voz }).catch(() => null);
      if (minha !== geracao.current) return;   // fechou ou tocou noutro enquanto preparava
    }
    const reserva = () => {
      if (minha !== geracao.current) return;
      if (temVoz) setAviso("Usando a voz do aparelho.");
      const l = parte.linhas[inicio];
      falarNoAparelho(blocos, l.bloco, blocos.length - 1, minha, l.pos);
    };
    if (!audio) { reserva(); return; }
    try { await tocarMp3(audio, k, inicio, blocos, partes, minha); } catch { reserva(); }
  }

  async function tocarMp3({ url, marcas, frases, voz }, k, inicio, blocos, partes, minha) {
    const a = audioRef.current;
    const { linhas } = partes[k];
    modo.current = "mp3";
    tocandoRef.current = url;
    if (a.src !== url) a.src = url;
    a.playbackRate = velRef.current;
    if (!a.duration) {
      await new Promise((ok, erro) => { a.onloadedmetadata = ok; a.onerror = erro; a.load?.(); });
      if (minha !== geracao.current) return;
    }
    // Onde cada linha começa, em segundos. Sem marcas do servidor: pela
    // fração do texto.
    let inicios = marcas?.length === linhas.length ? marcas : null;
    if (!inicios) {
      const soma = linhas.reduce((x, l) => x + l.texto.length, 0) || 1;
      let acc = 0;
      inicios = linhas.map((l) => { const t = acc / soma * a.duration; acc += l.texto.length; return t; });
    }
    a.ontimeupdate = () => {
      if (minha !== geracao.current) return;
      let i = inicio;
      while (i + 1 < linhas.length && a.currentTime >= inicios[i + 1]) i++;
      marcar(linhas[i].bloco);
    };
    a.onended = () => {
      if (minha !== geracao.current) return;
      if (k + 1 < partes.length) tocarParte(k + 1, blocos, partes, partes[k + 1].linhas[0].bloco, minha);
      else fechar();
    };
    a.onerror = () => {
      if (minha !== geracao.current) return;
      setAviso(temVoz ? "Usando a voz do aparelho." : "");
      falarNoAparelho(blocos, linhas[inicio].bloco, blocos.length - 1, minha, linhas[inicio].pos);
    };
    // Palavra por palavra: frase a frase se o servidor mandou onde cada
    // frase começa; senão, linha a linha.
    const linhaDe = (p) => linhas.findIndex((l) => l.bloco === p.bloco && p.pos >= l.pos && p.pos < l.pos + l.texto.length);
    const palavras = palavrasDosBlocos(blocos).filter((p) => linhaDe(p) >= 0);
    let unidades = frasesDe(palavras);
    let iniciosU = frases;
    if (!frases || frases.length !== unidades.length) {
      unidades = linhas.map((_, j) => palavras.flatMap((p, i) => (linhaDe(p) === j ? [i] : [])));
      iniciosU = inicios;
    }
    palavrasRef.current = palavras;
    temposRef.current = temposDasPalavras(palavras, unidades, iniciosU, a.duration);
    acesa.current = -1;
    const acompanhar = () => {
      if (minha !== geracao.current || tocandoRef.current !== url) return;
      if (!a.paused) acender(palavraNoTempo(temposRef.current, a.currentTime));
      requestAnimationFrame(acompanhar);
    };
    a.currentTime = inicio === 0 ? 0 : inicios[inicio];
    marcar(linhas[inicio].bloco);
    requestAnimationFrame(acompanhar);
    setEstado("lendo");
    await a.play();
    a.playbackRate = velRef.current;
    const proxima = partes[k + 1];
    if (proxima && minha === geracao.current && estaOnline()) buscarVoz(proxima.texto, { voz }).catch(() => {});
  }

  async function tocar(de, ate, tudo = false) {
    const blocos = blocosDoTexto();
    if (!blocos.length) return;
    calar();
    const minha = ++geracao.current;
    setAviso("");
    seguir.current = true;
    setTotal(blocos.length);
    mudarFaixa({ de, ate, atual: de, tudo });
    marcar(de);
    // Criado no toque: o navegador só deixa tocar som pedido por um toque.
    if (!audioRef.current) audioRef.current = new Audio();
    const partes = dividirFala(blocos.map(textoDe));
    const k = partes.findIndex((p) => p.linhas.some((l) => l.bloco === de && l.pos === 0));
    await tocarParte(k, blocos, partes, de, minha);
  }

  function pausar() {
    if (estado !== "lendo") return;
    if (modo.current === "mp3") audioRef.current?.pause();
    else { geracao.current++; if (temVoz) window.speechSynthesis.cancel(); }
    setEstado("pausado");
  }
  function continuar() {
    const f = faixaRef.current;
    if (estado !== "pausado" || !f) return;
    seguir.current = true;
    if (modo.current === "mp3") {
      audioRef.current.playbackRate = velRef.current;
      audioRef.current.play().then(() => setEstado("lendo")).catch(() => tocar(f.atual, f.ate));
    } else {
      // A voz do aparelho não retoma no meio da frase com segurança no
      // Android: recomeça o parágrafo em que parou.
      falarNoAparelho(blocosDoTexto(), f.atual, f.ate, ++geracao.current);
    }
  }

  function tocouNoTexto(e) {
    if (e.target.closest("a")) return;                     // link segue sendo link
    if (String(window.getSelection?.() || "").trim()) return; // estava selecionando pra copiar
    const blocos = blocosDoTexto();
    const i = blocos.findIndex((el) => el.contains(e.target));
    if (i < 0) return;
    const f = faixaRef.current;
    if (f && f.atual === i && estado === "lendo") return pausar();
    if (f && f.atual === i && estado === "pausado") return continuar();
    tocar(i, blocos.length - 1);
  }

  function mudarVelocidade(v) {
    setVelocidade(v);
    velRef.current = v;
    try { localStorage.setItem(CHAVE_VELOCIDADE, String(v)); } catch { /* sem storage: só nesta tela */ }
    const a = audioRef.current;
    if (modo.current === "mp3" && a && !a.paused) a.playbackRate = v;     // MP3 muda na hora
    else if (modo.current === "aparelho" && estado === "lendo" && faixaRef.current) {
      const f = faixaRef.current;                                          // aparelho: recomeça o parágrafo
      falarNoAparelho(blocosDoTexto(), f.atual, f.ate, ++geracao.current);
    }
  }

  // Rolou a tela com o dedo: para de seguir a voz até o próximo toque.
  useEffect(() => {
    const pai = paiQueRola(caixaRef.current) || window;
    const largar = () => { seguir.current = false; };
    pai.addEventListener("touchmove", largar, { passive: true });
    pai.addEventListener("wheel", largar, { passive: true });
    return () => { pai.removeEventListener("touchmove", largar); pai.removeEventListener("wheel", largar); };
  }, [texto]);

  // O começo da voz já fica pronto enquanto a pessoa lê.
  useEffect(() => {
    if (!anteciparVoz) return undefined;
    const t = setTimeout(() => {
      const [primeira] = dividirFala(blocosDoTexto().map(textoDe));
      if (primeira && estaOnline()) buscarVoz(primeira.texto, { antecipada: true }).catch(() => {});
    }, ESPERA_ANTECIPAR_MS);
    return () => clearTimeout(t);
  }, [texto, anteciparVoz]);

  // Texto novo ou tela fechada: para de falar.
  useEffect(() => () => {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    audioRef.current?.pause();
    pintar(null);
  }, [texto]);

  const ativo = estado !== "parado" && faixa;
  const tudo = faixa?.tudo;

  return (
    <div className="tutor-voz">
      <div className="tutor-ouvir-barra">
        <button type="button" className="tutor-ouvir" onClick={() => tocar(0, blocosDoTexto().length - 1, true)}>
          🔊 Ouvir tudo
        </button>
        <div className="tutor-velocidade" role="group" aria-label="Velocidade da voz">
          {VELOCIDADES.map((v) => (
            <button key={v} type="button" aria-pressed={velocidade === v} onClick={() => mudarVelocidade(v)}>
              {rotulo(v)}
            </button>
          ))}
        </div>
      </div>
      <p className="tutor-ouvir-dica">ou toque num parágrafo para ouvir a partir dele</p>
      {aviso && <p className="tutor-ouvir-aviso">{aviso}</p>}
      <div className="tutor-conteudo tutor-tocavel" ref={caixaRef} onClick={tocouNoTexto}>
        <ReactMarkdown>{texto}</ReactMarkdown>
      </div>
      {ativo && (
        <div className="tutor-player" role="region" aria-label="Controle da voz">
          <button type="button" className="tutor-player-play"
            aria-label={estado === "lendo" ? "Pausar" : "Continuar"}
            disabled={estado === "preparando"}
            onClick={estado === "lendo" ? pausar : continuar}>
            {estado === "preparando" ? "⏳" : estado === "lendo" ? "⏸" : "▶"}
          </button>
          <span className="tutor-player-info">
            {estado === "preparando" ? "Preparando a voz…"
              : `${tudo ? "Ouvindo tudo" : `Parágrafo ${faixa.atual + 1} de ${total}`}${estado === "pausado" ? " · pausado" : ""}`}
          </span>
          <button type="button" className="tutor-player-fechar" aria-label="Fechar a voz" onClick={fechar}>✕</button>
        </div>
      )}
    </div>
  );
}
