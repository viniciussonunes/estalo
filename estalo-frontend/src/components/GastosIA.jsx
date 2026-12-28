import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

const PERIODOS = [["7dias", "7 dias"], ["mes", "Este mês"], ["mes_passado", "Mês passado"]];
const PESSOAS_DE_CARA = 5;

/**
 * Quanto a IA custou, no painel de administração (GET /admin/uso).
 *
 * O valor é uma ESTIMATIVA pelo preço de tabela do plano pago, medida em
 * dólar; os reais saem de um dólar fixo que o servidor informa. O texto de
 * "Como este valor é calculado" diz isso, porque o número parece fatura.
 */
export default function GastosIA() {
  const [periodo, setPeriodo] = useState("mes");
  const [pessoa, setPessoa] = useState(null); // id
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState("");
  const [carregando, setCarregando] = useState(true);
  const [tentativa, setTentativa] = useState(0);
  const [todas, setTodas] = useState(false);
  const topo = useRef(null);

  useEffect(() => {
    let vivo = true; // trocar de período rápido: só a última resposta vale
    setCarregando(true);
    setErro("");
    api.adminUsoDeIA(periodo, pessoa)
      .then(d => {
        if (!Array.isArray(d?.por_dia)) throw new Error("O servidor respondeu os gastos num formato inesperado.");
        if (vivo) setDados(d);
      })
      .catch(e => { if (vivo) { setDados(null); setErro(e.message || "Não foi possível carregar os gastos."); } })
      .finally(() => { if (vivo) setCarregando(false); });
    return () => { vivo = false; };
  }, [periodo, pessoa, tentativa]);

  function verPessoa(p) {
    setPessoa(p);
    topo.current?.scrollIntoView({ block: "start" });
  }

  return (
    <div className="gastos" ref={topo}>
      <div className="gastos-periodos" role="group" aria-label="Período">
        {PERIODOS.map(([chave, nome]) => (
          <button key={chave} aria-pressed={periodo === chave} onClick={() => setPeriodo(chave)}>{nome}</button>
        ))}
      </div>

      {erro ? (
        <section className="conta-bloco" role="alert">
          <p>{erro}</p>
          <button className="botao-texto gastos-link" onClick={() => setTentativa(n => n + 1)}>Tentar de novo</button>
        </section>
      ) : !dados ? (
        <p className="vazio">Carregando gastos…</p>
      ) : (
        <div className="gastos-corpo" aria-busy={carregando}>
          <Resumo dados={dados} aoVerTodos={() => verPessoa(null)} />
          {dados.por_pessoa.length > 0 ? (
            <>
              <PorDia key={`${dados.periodo}-${dados.pessoa}`} dados={dados} />
              <div className="gastos-duas">
                <section className="conta-bloco">
                  <h2>Por recurso</h2>
                  {dados.por_grupo.length === 0 && <p className="conta-acao-sub">Nenhum uso neste período.</p>}
                  <ul className="gastos-lista">
                    {dados.por_grupo.map(g => (
                      <li key={g.chave} className="gastos-linha">
                        <Linha item={g} max={dados.por_grupo[0].custo_usd} dolar={dados.dolar_em_reais} />
                      </li>
                    ))}
                  </ul>
                </section>
                <section className="conta-bloco">
                  <h2>Por pessoa</h2>
                  <p className="conta-acao-sub">Toque para ver só essa pessoa.</p>
                  <ul className="gastos-lista">
                    {(todas ? dados.por_pessoa : dados.por_pessoa.slice(0, PESSOAS_DE_CARA)).map(p => {
                      const ativa = pessoa === p.chave;
                      return (
                        <li key={p.chave}>
                          <button className="gastos-linha" aria-pressed={ativa}
                            onClick={() => verPessoa(ativa ? null : p.chave)}>
                            <Linha item={p} max={dados.por_pessoa[0].custo_usd} dolar={dados.dolar_em_reais} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {!todas && dados.por_pessoa.length > PESSOAS_DE_CARA && (
                    <button className="botao-texto gastos-link" onClick={() => setTodas(true)}>
                      Ver todas ({dados.por_pessoa.length})
                    </button>
                  )}
                </section>
              </div>
            </>
          ) : (
            <section className="conta-bloco gastos-vazio">
              <strong>Nada medido neste período</strong>
              <p>{dados.medindo_desde
                ? `A medição começou em ${dataLonga(dados.medindo_desde)}.`
                : "Os gastos aparecem aqui assim que alguém usar a IA."}</p>
            </section>
          )}

          <details className="conta-bloco gastos-como">
            <summary>Como este valor é calculado</summary>
            <p>
              É uma estimativa pelo preço do plano pago dos provedores. Enquanto a
              Gemini estiver no plano gratuito, você paga menos do que aparece aqui.
            </p>
            <p>
              {dados.medindo_desde && `Só entra o que foi usado desde ${dataLonga(dados.medindo_desde)}. `}
              O valor em reais usa um dólar fixo de {reais(1, dados.dolar_em_reais)}.
            </p>
          </details>
        </div>
      )}
    </div>
  );
}

function Resumo({ dados, aoVerTodos }) {
  const dolar = dados.dolar_em_reais;
  const total = dados.custo_total_usd;
  const dias = dados.por_dia.length;
  const nomeMes = paraData(dados.de).toLocaleDateString("pt-BR", { month: "long" });
  // Rótulo e email saem do que o servidor respondeu, não do botão apertado:
  // enquanto o período novo carrega, o número na tela ainda é o antigo.
  const { pessoa } = dados;
  const quando = {
    "7dias": "nos últimos 7 dias", mes: `em ${nomeMes}, até hoje`, mes_passado: `em ${nomeMes}`,
  }[dados.periodo];

  const fatos = pessoa ? [
    [dias ? reais(total / dias, dolar) : "—", "média por dia"],
    [dados.custo_de_todos_usd > 0 ? `${Math.round((total / dados.custo_de_todos_usd) * 100)}%` : "—", "do gasto de todos"],
  ] : [
    [reais(dados.custo_medio_por_pessoa_usd, dolar), "média por pessoa que usou"],
    dados.previsao_do_mes_usd != null
      ? [reais(dados.previsao_do_mes_usd, dolar), "previsão para o mês inteiro"]
      : [String(dados.pessoas_ativas), dados.pessoas_ativas === 1 ? "pessoa usou a IA" : "pessoas usaram a IA"],
  ];

  return (
    <section className="conta-bloco">
      {pessoa && (
        <>
          <button className="botao-texto gastos-link" onClick={aoVerTodos}>← Ver todo mundo</button>
          <h2 className="gastos-nome">{pessoa}</h2>
        </>
      )}
      <p className="conta-acao-sub">Gasto estimado {quando}</p>
      <p className="gastos-total">{reais(total, dolar)}</p>
      <p className="conta-acao-sub">{dolares(total)}, com o dólar a {reais(1, dolar)}</p>
      <div className="gastos-fatos">
        {fatos.map(([valor, nome]) => (
          <div key={nome}><strong>{valor}</strong><span className="conta-acao-sub">{nome}</span></div>
        ))}
      </div>
    </section>
  );
}

/** Barras por dia. Passar o mouse, tocar ou usar as setas mostra o valor. */
function PorDia({ dados }) {
  const [escolhido, setEscolhido] = useState(null);
  const dias = dados.por_dia;
  if (dias.length < 2) {
    return (
      <section className="conta-bloco gastos-vazio">
        <strong>Só um dia até agora</strong>
        <p>O gráfico por dia aparece a partir do segundo dia.</p>
      </section>
    );
  }
  const max = Math.max(...dias.map(d => d.custo_usd));
  const indice = escolhido ?? dias.findIndex(d => d.custo_usd === max);
  const prender = i => Math.max(0, Math.min(dias.length - 1, i));

  function apontar(e) {
    const r = e.currentTarget.getBoundingClientRect();
    setEscolhido(prender(Math.floor(((e.clientX - r.left) / r.width) * dias.length)));
  }
  function teclar(e) {
    const passo = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!passo) return;
    e.preventDefault();
    setEscolhido(i => prender((i ?? (passo > 0 ? -1 : dias.length)) + passo));
  }

  return (
    <section className="conta-bloco">
      <div className="gastos-cab">
        <h2>Por dia</h2>
        <span className="conta-acao-sub" aria-live="polite">
          {escolhido === null && "Maior: "}
          {dataLonga(dias[indice].dia)}, {reais(dias[indice].custo_usd, dados.dolar_em_reais)}
        </span>
      </div>
      <div className={`gastos-dias${escolhido === null ? "" : " escolhendo"}`} tabIndex={0} role="group"
        aria-label="Gasto por dia. Use as setas para ver cada dia."
        onPointerDown={apontar} onKeyDown={teclar}
        onPointerMove={e => { if (e.pointerType === "mouse") apontar(e); }}
        onPointerLeave={e => { if (e.pointerType === "mouse") setEscolhido(null); }}>
        {dias.map((d, i) => (
          <i key={d.dia} className={i === escolhido ? "ativo" : undefined}>
            <span style={{ height: `${max > 0 ? (d.custo_usd / max) * 100 : 0}%` }} />
          </i>
        ))}
      </div>
      <div className="gastos-eixo"><span>{dataCurta(dias[0].dia)}</span><span>{dataCurta(dias.at(-1).dia)}</span></div>
    </section>
  );
}

function Linha({ item, max, dolar }) {
  return (
    <>
      <span className="gastos-nome">{item.nome}</span>
      <span className="gastos-valor">{reais(item.custo_usd, dolar)}</span>
      <span className="gastos-trilho"><span style={{ width: `${max > 0 ? (item.custo_usd / max) * 100 : 0}%` }} /></span>
    </>
  );
}

const DUAS_CASAS = { minimumFractionDigits: 2, maximumFractionDigits: 2 };

function reais(usd, dolar) {
  const v = usd * dolar;
  return v > 0 && v < 0.01 ? "menos de R$ 0,01" : `R$ ${v.toLocaleString("pt-BR", DUAS_CASAS)}`;
}

function dolares(usd) {
  return usd > 0 && usd < 0.01 ? "menos de US$ 0,01" : `US$ ${usd.toLocaleString("pt-BR", DUAS_CASAS)}`;
}

/** "2026-12-28" vira a data LOCAL; new Date(texto) leria como UTC e, no
 *  Brasil, mostraria o dia anterior. */
function paraData(iso) {
  const [a, m, d] = iso.split("-").map(Number);
  return new Date(a, m - 1, d);
}

const dataLonga = iso => paraData(iso).toLocaleDateString("pt-BR", { day: "numeric", month: "long" });
const dataCurta = iso => paraData(iso).toLocaleDateString("pt-BR", { day: "numeric", month: "short" });
