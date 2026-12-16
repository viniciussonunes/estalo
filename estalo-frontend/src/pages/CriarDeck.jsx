import { useState, useEffect, useRef } from "react";
import { api, QuotaExceededException } from "../api.js";
import useOnline from "../hooks/useOnline.js";
import ToggleTema from "../components/ToggleTema.jsx";

const MSGS_IA = [
  "Lendo o texto fornecido...",
  "Decompondo conceitos essenciais...",
  "Criando alternativas falsas inteligentes...",
  "Finalizando a formatação dos cards...",
];

export default function CriarDeck({ pastaId, aoVoltar, aoVerCards, aoVocabulario }) {
  const [nome, setNome] = useState("");
  const [descricao, setDescricao] = useState("");
  // IA-first: a tela abre direto no formulário de IA -- manual é o caminho
  // alternativo, acessível por um link discreto, não uma aba de peso igual.
  const [modo, setModo] = useState("ia"); // "manual" | "ia"

  // Modo manual: linhas dinâmicas
  const [linhas, setLinhas] = useState([{ frente: "", verso: "" }]);

  // Modo IA
  const [textoIA, setTextoIA] = useState("");
  const [qtdIA, setQtdIA] = useState(5);

  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");
  const [msgIA, setMsgIA] = useState(MSGS_IA[0]);
  const online = useOnline();
  const msgIAIdx = useRef(0);

  useEffect(() => {
    if (!salvando || modo !== "ia") return;
    setMsgIA(MSGS_IA[0]);
    msgIAIdx.current = 0;
    const id = setInterval(() => {
      msgIAIdx.current = (msgIAIdx.current + 1) % MSGS_IA.length;
      setMsgIA(MSGS_IA[msgIAIdx.current]);
    }, 2500);
    return () => clearInterval(id);
  }, [salvando, modo]);

  function addLinha() {
    setLinhas(l => [...l, { frente: "", verso: "" }]);
  }

  function removeLinha(i) {
    if (linhas.length === 1) return;
    setLinhas(l => l.filter((_, idx) => idx !== i));
  }

  function updateLinha(i, campo, valor) {
    setLinhas(l => l.map((linha, idx) => idx === i ? { ...linha, [campo]: valor } : linha));
  }

  async function criar(e) {
    e.preventDefault();
    if (!nome.trim()) return;
    setSalvando(true);
    setErro("");
    let deck = null;
    try {
      deck = await api.criarDeck(nome.trim(), descricao.trim() || null, pastaId);

      if (modo === "manual") {
        const validos = linhas.filter(l => l.frente.trim() && l.verso.trim());
        for (const l of validos) {
          await api.criarCard(deck.id, l.frente.trim(), l.verso.trim());
        }
      } else if (textoIA.trim()) {
        await api.gerarCardsIA(deck.id, textoIA.trim(), qtdIA);
      }

      aoVerCards(deck);
    } catch (err) {
      // Se o deck já foi criado mas a geração de cards falhou no meio do
      // caminho, ele fica órfão e vazio na listagem -- desfaz pra não
      // acumular lixo a cada tentativa que dá erro (ver bug reportado:
      // "A IA não devolveu um JSON válido" deixando deck de 0 cards).
      if (deck) {
        try {
          await api.excluirDeck(deck.id);
        } catch {
          // Melhor esforço -- se nem a limpeza funcionar, o erro original
          // já é o que importa mostrar pro usuário.
        }
      }
      // Quando foi a IA que falhou, o que a pessoa colou está intacto
      // (é estado desta tela) -- mas ela não tem como saber disso só de
      // ver um erro, e é razoável imaginar que perdeu tudo. Diz. Cota
      // estourada fica de fora: a mensagem dela já diz "amanhã", e o
      // texto não sobrevive até lá.
      const foiAIA = deck && modo === "ia" && !(err instanceof QuotaExceededException);
      setErro(foiAIA ? `${err.message} O nome e o texto continuam aqui.` : err.message);
    } finally {
      setSalvando(false);
    }
  }

  return (
    <div className="pagina">
      <header className="topo">
        <div className="topo-esquerda">
          <button className="botao-texto" onClick={aoVoltar}>← Voltar</button>
          <span className="estudo-deck-nome">Novo deck</span>
        </div>
        <ToggleTema />
      </header>

      <main className="conteudo">
        <h1 className="titulo-pagina">Criar deck</h1>

        {aoVocabulario && (
          <div className="vc-link-criar">
            <p><b>Vocabulário de inglês?</b> Digite só as palavras: a IA completa tradução, pronúncia e frases, e a revisão é no estilo Anki, com 4 botões.</p>
            <button type="button" className="btn-secao-acao" onClick={aoVocabulario}>Montar deck de palavras</button>
          </div>
        )}

        <form onSubmit={criar}>
          {/* Info do deck */}
          <div className="criar-deck-info">
            <label className="campo">
              <span>Nome do deck *</span>
              <input
                value={nome}
                onChange={(e) => setNome(e.target.value)}
                placeholder="Ex: SC-900 Fundamentos"
                required
                autoFocus
              />
            </label>
            <label className="campo">
              <span>Descrição (opcional)</span>
              <input
                value={descricao}
                onChange={(e) => setDescricao(e.target.value)}
                placeholder="Ex: Conceitos de segurança e identidade Microsoft"
              />
            </label>
          </div>

          {/* Cards */}
          <div className="cards-criar">
            {erro && <p className="erro">{erro}</p>}

            {modo === "ia" ? (
              <>
                <div className="form-card">
                  <label className="campo">
                    <span>Material de estudo</span>
                    <textarea
                      value={textoIA}
                      onChange={(e) => setTextoIA(e.target.value)}
                      placeholder="Cole aqui suas anotações, um trecho do livro, a descrição de um conceito…"
                      rows={8}
                      autoFocus
                    />
                  </label>
                  <div className="form-card-rodape">
                    <label className="campo campo-inline">
                      <span>Quantidade de cards</span>
                      <input
                        type="number"
                        min={1}
                        max={30}
                        value={qtdIA}
                        onChange={(e) => setQtdIA(Number(e.target.value))}
                      />
                    </label>
                  </div>
                </div>
                <button
                  type="button"
                  className="botao-texto criar-deck-alternar"
                  onClick={() => setModo("manual")}
                >
                  Prefiro criar manualmente
                </button>
              </>
            ) : (
              <>
                <div className="linhas-cards">
                  {linhas.map((linha, i) => (
                    <div key={i} className="linha-card">
                      <span className="linha-card-num">{i + 1}</span>
                      <div className="linha-card-campos">
                        <textarea
                          value={linha.frente}
                          onChange={(e) => updateLinha(i, "frente", e.target.value)}
                          placeholder="Frente (pergunta)"
                          rows={2}
                        />
                        <textarea
                          value={linha.verso}
                          onChange={(e) => updateLinha(i, "verso", e.target.value)}
                          placeholder="Verso (resposta)"
                          rows={2}
                        />
                      </div>
                      {linhas.length > 1 && (
                        <button
                          type="button"
                          className="linha-card-remover"
                          onClick={() => removeLinha(i)}
                          title="Remover"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  ))}
                  <button type="button" className="botao-add-linha" onClick={addLinha}>
                    + Adicionar card
                  </button>
                </div>
                <button
                  type="button"
                  className="botao-texto criar-deck-alternar"
                  onClick={() => setModo("ia")}
                >
                  Prefiro gerar com IA
                </button>
              </>
            )}
          </div>

          <button
            className="botao-principal criar-deck-submit"
            type="submit"
            disabled={salvando || !nome.trim() || (modo === "ia" && !online)}
            title={modo === "ia" && !online ? "Precisa de internet — disponível quando a conexão voltar" : undefined}
          >
            {salvando
              ? (modo === "ia" ? msgIA : "Criando…")
              : (modo === "ia" ? "Gerar cards com IA" : "Criar deck")}
          </button>
        </form>
      </main>
    </div>
  );
}
