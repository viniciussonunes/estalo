import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { api } from "../api.js";
import { estaOnline } from "../conexao.js";

/**
 * Explicação do tutor (markdown) com um botão de ouvir em voz alta.
 *
 * Voz "nova" da OpenAI, gerada no servidor e guardada pelo texto: a voz
 * do aparelho soava robótica e lenta no Android do usuário, que escolheu
 * a nova ouvindo amostras (2026-12-22, docs/prototipos-tutor-voz). Sem
 * internet, ou com a IA fora, cai na voz do aparelho -- melhor que nada.
 *
 * Velocidade 1x / 1,25x / 1,5x, lembrada no aparelho. O trecho lido fica
 * destacado: na voz do aparelho, bloco a bloco pelo fim de cada fala; no
 * MP3 (um arquivo só), pela fração do tempo contra a fração do texto --
 * aproximado, mas acompanha. Sem pausa: ouvir / parar.
 */

const temVoz = typeof window !== "undefined" && "speechSynthesis" in window;
const BLOCOS = "p, li, h1, h2, h3, h4, blockquote, pre";
export const VELOCIDADES = [1, 1.25, 1.5];
const CHAVE_VELOCIDADE = "estalo_tutor_velocidade";
// Áudio já baixado nesta sessão, pelo texto: reabrir o tutor toca na hora.
const baixados = new Map();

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
  // parado | preparando | lendo
  const [estado, setEstado] = useState("parado");
  const [aviso, setAviso] = useState("");
  const [velocidade, setVelocidade] = useState(velocidadeSalva);
  const velRef = useRef(velocidade);
  velRef.current = velocidade;

  function limparDestaque() {
    caixaRef.current?.querySelectorAll(".tutor-lendo").forEach((el) => el.classList.remove("tutor-lendo"));
  }
  function destacar(el) {
    if (el?.classList.contains("tutor-lendo")) return;
    limparDestaque();
    el?.classList.add("tutor-lendo");
  }

  function calar() {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    const a = audioRef.current;
    if (a) { a.pause(); a.ontimeupdate = a.onended = a.onerror = null; }
  }
  function parar() {
    calar();
    limparDestaque();
    setEstado("parado");
  }

  function blocosDoTexto() {
    const caixa = caixaRef.current;
    if (!caixa) return [];
    // Item de lista com parágrafo dentro: lê só o de dentro, uma vez.
    return [...caixa.querySelectorAll(BLOCOS)].filter((el) => !el.querySelector(BLOCOS) && el.textContent.trim());
  }

  function ouvirNoAparelho(blocos, minha) {
    if (!temVoz) { setEstado("parado"); return; }
    const voz = vozPortugues();
    setEstado("lendo");
    const falar = (i) => {
      if (minha !== geracao.current) return;
      if (i >= blocos.length) { limparDestaque(); setEstado("parado"); return; }
      destacar(blocos[i]);
      const fala = new SpeechSynthesisUtterance(blocos[i].textContent.trim());
      fala.lang = voz?.lang || "pt-BR";
      if (voz) fala.voice = voz;
      fala.rate = velRef.current;
      fala.onend = () => falar(i + 1);
      fala.onerror = () => { if (minha === geracao.current) { limparDestaque(); setEstado("parado"); } };
      window.speechSynthesis.speak(fala);
    };
    window.speechSynthesis.cancel();
    falar(0);
  }

  function tocarMp3(url, blocos, minha) {
    const a = audioRef.current;
    // Onde cada bloco termina, em fração do texto todo.
    const tamanhos = blocos.map((el) => el.textContent.trim().length);
    const total = tamanhos.reduce((x, y) => x + y, 0) || 1;
    let soma = 0;
    const fins = tamanhos.map((t) => (soma += t) / total);
    a.src = url;
    a.playbackRate = velRef.current;
    a.ontimeupdate = () => {
      if (minha !== geracao.current || !a.duration) return;
      const f = a.currentTime / a.duration;
      destacar(blocos[Math.min(fins.findIndex((fim) => f < fim), blocos.length - 1)] || blocos.at(-1));
    };
    a.onended = () => { if (minha === geracao.current) { limparDestaque(); setEstado("parado"); } };
    a.onerror = () => { if (minha === geracao.current) ouvirNoAparelho(blocos, minha); };
    setEstado("lendo");
    return a.play().then(() => { a.playbackRate = velRef.current; });
  }

  async function ouvir() {
    const blocos = blocosDoTexto();
    if (!blocos.length) return;
    calar();
    const minha = ++geracao.current;
    setAviso("");
    // Criado no toque: o navegador só deixa tocar som pedido por um toque,
    // e o MP3 pode levar uns segundos pra chegar.
    if (!audioRef.current) audioRef.current = new Audio();
    const chave = blocos.map((el) => el.textContent.trim()).join("\n");
    let url = baixados.get(chave);
    if (!url && estaOnline()) {
      setEstado("preparando");
      try {
        const { bytes } = await api.vozDoTutor(chave);
        url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
        baixados.set(chave, url);
      } catch {
        url = null;
      }
      if (minha !== geracao.current) return;   // parou ou fechou enquanto preparava
    }
    if (url) {
      try { await tocarMp3(url, blocos, minha); return; } catch { /* cai na voz do aparelho */ }
      if (minha !== geracao.current) return;
    }
    if (!temVoz) { setEstado("parado"); setAviso("Não foi possível ouvir agora."); return; }
    setAviso("Usando a voz do aparelho.");
    ouvirNoAparelho(blocos, minha);
  }

  function mudarVelocidade(v) {
    setVelocidade(v);
    velRef.current = v;
    try { localStorage.setItem(CHAVE_VELOCIDADE, String(v)); } catch { /* sem storage: só nesta tela */ }
    const a = audioRef.current;
    if (a && !a.paused) a.playbackRate = v;            // MP3 muda na hora
    else if (estado === "lendo") ouvir();               // aparelho: recomeça na nova velocidade
  }

  // Texto novo ou tela fechada: para de falar.
  useEffect(() => () => {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    audioRef.current?.pause();
  }, [texto]);

  return (
    <>
      <div className="tutor-ouvir-barra">
        <button type="button" className="tutor-ouvir" aria-pressed={estado !== "parado"}
          onClick={estado === "parado" ? ouvir : parar}>
          {estado === "preparando" ? "⏳ Preparando…" : estado === "lendo" ? "⏹ Parar" : "🔊 Ouvir explicação"}
        </button>
        <div className="tutor-velocidade" role="group" aria-label="Velocidade da voz">
          {VELOCIDADES.map((v) => (
            <button key={v} type="button" aria-pressed={velocidade === v} onClick={() => mudarVelocidade(v)}>
              {rotulo(v)}
            </button>
          ))}
        </div>
      </div>
      {aviso && <p className="tutor-ouvir-aviso">{aviso}</p>}
      <div className="tutor-conteudo" ref={caixaRef}>
        <ReactMarkdown>{texto}</ReactMarkdown>
      </div>
    </>
  );
}
