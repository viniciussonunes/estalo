import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";

/**
 * Explicação do tutor (markdown) com um botão de ouvir em voz alta.
 *
 * Voz do próprio aparelho em português: grátis, instantânea, sem internet.
 * Lê bloco por bloco (parágrafo, item de lista, título) e destaca o bloco
 * que está sendo lido -- dá pra acompanhar com o olho. Bloco por bloco
 * também evita o corte do Chrome em falas longas (~15 s). Sem pausa: o
 * pause() nativo falha no Android, então é ouvir / parar.
 */

const temVoz = typeof window !== "undefined" && "speechSynthesis" in window;
const BLOCOS = "p, li, h1, h2, h3, h4, blockquote, pre";

function vozPortugues() {
  const vozes = window.speechSynthesis.getVoices().filter((v) => /^pt/i.test(v.lang));
  return vozes.find((v) => /^pt[-_]BR/i.test(v.lang)) || vozes[0] || null;
}

export default function TutorConteudo({ texto }) {
  const caixaRef = useRef(null);
  const geracao = useRef(0);
  const [lendo, setLendo] = useState(false);

  function limparDestaque() {
    caixaRef.current?.querySelectorAll(".tutor-lendo").forEach((el) => el.classList.remove("tutor-lendo"));
  }

  function parar() {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
    limparDestaque();
    setLendo(false);
  }

  function ouvir() {
    const caixa = caixaRef.current;
    if (!temVoz || !caixa) return;
    // Item de lista com parágrafo dentro: lê só o de dentro, uma vez.
    const blocos = [...caixa.querySelectorAll(BLOCOS)]
      .filter((el) => !el.querySelector(BLOCOS) && el.textContent.trim());
    if (!blocos.length) return;
    window.speechSynthesis.cancel();
    const minha = ++geracao.current;
    const voz = vozPortugues();
    setLendo(true);
    const falar = (i) => {
      limparDestaque();
      if (minha !== geracao.current) return;
      if (i >= blocos.length) { setLendo(false); return; }
      blocos[i].classList.add("tutor-lendo");
      const fala = new SpeechSynthesisUtterance(blocos[i].textContent.trim());
      fala.lang = voz?.lang || "pt-BR";
      if (voz) fala.voice = voz;
      fala.onend = () => falar(i + 1);
      fala.onerror = () => { if (minha === geracao.current) { limparDestaque(); setLendo(false); } };
      window.speechSynthesis.speak(fala);
    };
    falar(0);
  }

  // Texto novo ou tela fechada: para de falar.
  useEffect(() => () => {
    geracao.current++;
    if (temVoz) window.speechSynthesis.cancel();
  }, [texto]);

  return (
    <>
      {temVoz && (
        <button type="button" className="tutor-ouvir" aria-pressed={lendo}
          onClick={lendo ? parar : ouvir}>
          {lendo ? "⏹ Parar" : "🔊 Ouvir explicação"}
        </button>
      )}
      <div className="tutor-conteudo" ref={caixaRef}>
        <ReactMarkdown>{texto}</ReactMarkdown>
      </div>
    </>
  );
}
