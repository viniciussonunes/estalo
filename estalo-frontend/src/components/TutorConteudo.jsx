import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { api } from "../api.js";
import { estaOnline } from "../conexao.js";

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
 * guardado pelo texto. Um arquivo só pra explicação inteira; o servidor diz
 * em que segundo cada parágrafo começa (cabeçalho X-Marcas). Sem as marcas
 * (servidor antigo), o parágrafo é achado pela fração do texto. Sem
 * internet, ou com a IA fora, cai na voz do aparelho, parágrafo a parágrafo.
 *
 * Velocidade 1x / 1,25x / 1,5x, lembrada no aparelho.
 */

const temVoz = typeof window !== "undefined" && "speechSynthesis" in window;
const BLOCOS = "p, li, h1, h2, h3, h4, blockquote, pre";
export const VELOCIDADES = [1, 1.25, 1.5];
const CHAVE_VELOCIDADE = "estalo_tutor_velocidade";
// Áudio já baixado nesta sessão, pelo texto: reabrir o tutor toca na hora.
// texto -> { url, marcas }
const baixados = new Map();

// O texto de um parágrafo como vai pro servidor: uma linha, espaços únicos.
const textoDe = (el) => el.textContent.replace(/\s+/g, " ").trim();

function lerMarcas(cabecalhos, n) {
  const m = (cabecalhos?.get?.("X-Marcas") || "").split(",").map(Number);
  return m.length === n && m.every((x) => Number.isFinite(x)) ? m : null;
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

export default function TutorConteudo({ texto }) {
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

  function calar() {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    const a = audioRef.current;
    if (a) { a.pause(); a.ontimeupdate = a.onended = a.onerror = null; }
  }
  function fechar() {
    calar();
    marcar(-1);
    mudarFaixa(null);
    setEstado("parado");
  }

  // ---- voz do aparelho: parágrafo a parágrafo ----
  function falarNoAparelho(blocos, de, ate, minha) {
    if (!temVoz) { fechar(); setAviso("Não foi possível ouvir agora."); return; }
    modo.current = "aparelho";
    const voz = vozPortugues();
    setEstado("lendo");
    const falar = (i) => {
      if (minha !== geracao.current) return;
      if (i > ate) { fechar(); return; }
      marcar(i);
      const fala = new SpeechSynthesisUtterance(textoDe(blocos[i]));
      fala.lang = voz?.lang || "pt-BR";
      if (voz) fala.voice = voz;
      fala.rate = velRef.current;
      fala.onend = () => falar(i + 1);
      fala.onerror = () => { if (minha === geracao.current) fechar(); };
      window.speechSynthesis.speak(fala);
    };
    window.speechSynthesis.cancel();
    falar(de);
  }

  // ---- MP3: um arquivo só; cada parágrafo começa na sua marca ----
  async function tocarMp3({ url, marcas }, blocos, de, ate, minha) {
    const a = audioRef.current;
    modo.current = "mp3";
    if (a.src !== url) a.src = url;
    a.playbackRate = velRef.current;
    // Em segundos. Sem marcas do servidor: pela fração do texto.
    let inicios = () => marcas;
    if (!marcas) {
      const tamanhos = blocos.map((el) => textoDe(el).length);
      const soma = tamanhos.reduce((x, y) => x + y, 0) || 1;
      let acc = 0;
      const fracoes = tamanhos.map((t) => { const ini = acc / soma; acc += t; return ini; });
      inicios = () => fracoes.map((f) => f * a.duration);
    }
    const fimDe = (i) => (i + 1 < blocos.length ? inicios()[i + 1] : Infinity);
    a.ontimeupdate = () => {
      if (minha !== geracao.current || !a.duration) return;
      const t = a.currentTime;
      if (t >= fimDe(ate)) { fechar(); return; }
      let i = de;
      while (i < ate && t >= fimDe(i)) i++;
      marcar(i);
    };
    a.onended = () => { if (minha === geracao.current) fechar(); };
    a.onerror = () => { if (minha === geracao.current) falarNoAparelho(blocos, de, ate, minha); };
    if (!a.duration) {
      await new Promise((ok, erro) => {
        a.onloadedmetadata = ok;
        a.onerror = erro;
        a.load?.();
      });
      a.onerror = () => { if (minha === geracao.current) falarNoAparelho(blocos, de, ate, minha); };
    }
    if (minha !== geracao.current) return;
    a.currentTime = inicios()[de];
    marcar(de);
    setEstado("lendo");
    await a.play();
    a.playbackRate = velRef.current;
  }

  async function tocar(de, ate, tudo = false) {
    const blocos = blocosDoTexto();
    if (!blocos.length) return;
    calar();
    const minha = ++geracao.current;
    setAviso("");
    setTotal(blocos.length);
    mudarFaixa({ de, ate, atual: de, tudo });
    marcar(de);
    // Criado no toque: o navegador só deixa tocar som pedido por um toque.
    if (!audioRef.current) audioRef.current = new Audio();
    const chave = blocos.map(textoDe).join("\n");
    let audio = baixados.get(chave);
    if (!audio && estaOnline()) {
      setEstado("preparando");
      try {
        const { bytes, cabecalhos } = await api.vozDoTutor(chave);
        audio = {
          url: URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" })),
          marcas: lerMarcas(cabecalhos, blocos.length),
        };
        baixados.set(chave, audio);
      } catch {
        audio = null;
      }
      if (minha !== geracao.current) return;   // fechou ou tocou noutro enquanto preparava
    }
    if (audio) {
      try { await tocarMp3(audio, blocos, de, ate, minha); return; } catch { /* cai na voz do aparelho */ }
      if (minha !== geracao.current) return;
    }
    if (temVoz) setAviso("Usando a voz do aparelho.");
    falarNoAparelho(blocos, de, ate, minha);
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

  // Texto novo ou tela fechada: para de falar.
  useEffect(() => () => {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    audioRef.current?.pause();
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
