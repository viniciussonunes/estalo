import { api } from "../api.js";

/**
 * A voz do tutor em partes.
 *
 * Gravar a explicação inteira leva ~11 s, e a pessoa esperava tudo isso
 * parada. Em partes, a primeira (10-15 s de fala) fica pronta em ~5 s -- ou
 * antes do toque, quando é pedida junto com o texto -- e as outras são
 * gravadas enquanto a anterior toca. Preparar só o começo, e não tudo, é o
 * que segura o custo de quem lê e não ouve (decisão de 2026-12-30).
 */
const INTEIRA = 300;            // explicação curta vai de uma vez
const MINIMO = 150;             // ~10 s: tempo de gravar a parte seguinte
const TETOS = [220, 320, 640];  // caracteres por parte; 640 = uma chamada de voz
const RABO = 60;                // sobra menor que isto vai junto da anterior

/** Linhas (um parágrafo cada) -> [{ texto, linhas: [{ bloco, pos, texto }] }].
 *  Corta só entre frases; `pos` é onde a linha começa no parágrafo. */
export function dividirFala(paragrafos) {
  const frases = paragrafos.flatMap((texto, bloco) => {
    let pos = 0;
    return texto.split(/(?<=[.!?…])\s/).map((f) => { const r = { bloco, pos, texto: f }; pos += f.length + 1; return r; });
  });
  const tamanho = (lista) => lista.reduce((n, f) => n + f.texto.length + 1, -1);
  let grupos = [[]];
  if (tamanho(frases) <= INTEIRA) grupos = [frases];
  else {
    for (const f of frases) {
      const atual = grupos[grupos.length - 1];
      const teto = TETOS[Math.min(grupos.length, TETOS.length) - 1];
      if (tamanho(atual) < MINIMO || tamanho([...atual, f]) <= teto) atual.push(f);
      else grupos.push([f]);
    }
    if (grupos.length > 1 && tamanho(grupos.at(-1)) < RABO) grupos.at(-2).push(...grupos.pop());
  }
  return grupos.filter((g) => g.length).map((g) => {
    const linhas = [];
    for (const f of g) {
      const ultima = linhas[linhas.length - 1];
      if (ultima?.bloco === f.bloco) ultima.texto += ` ${f.texto}`;
      else linhas.push({ ...f });
    }
    return { texto: linhas.map((l) => l.texto).join("\n"), linhas };
  });
}

function numeros(cabecalhos, nome) {
  const bruto = cabecalhos?.get?.(nome);
  const m = bruto ? bruto.split(",").map(Number) : null;
  return m?.every(Number.isFinite) ? m : null;
}

// Nesta sessão, pelo texto: reabrir o tutor toca na hora.
const prontas = new Map();   // texto -> { url, marcas, frases, voz }
const pedidas = new Map();   // texto -> Promise

export const pronta = (texto) => prontas.get(texto) ?? null;

export async function buscarVoz(texto, opcoes = {}) {
  if (prontas.has(texto)) return prontas.get(texto);
  if (pedidas.has(texto)) {
    // Já a caminho (o toque alcançou o pedido antecipado): espera o mesmo.
    const audio = await pedidas.get(texto);
    if (audio || opcoes.antecipada) return audio;
  }
  const pedido = api.vozDoTutor(texto, opcoes).then((r) => {
    if (!r) return null;                  // não deu pra antecipar: o toque gera
    const audio = {
      url: URL.createObjectURL(new Blob([r.bytes], { type: "audio/mpeg" })),
      marcas: numeros(r.cabecalhos, "X-Marcas"),
      frases: numeros(r.cabecalhos, "X-Frases"),
      voz: r.cabecalhos?.get?.("X-Voz") || null,
    };
    prontas.set(texto, audio);
    return audio;
  }).finally(() => pedidas.delete(texto));
  pedidas.set(texto, pedido);
  return pedido;
}
