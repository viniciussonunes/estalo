/**
 * Destaque palavra por palavra da explicação do tutor enquanto a voz fala.
 *
 * As vozes (Gemini e OpenAI) não dizem quando cada palavra é falada. O
 * servidor manda onde cada pedaço de fala começa (X-Frases: frases e
 * trechos entre vírgulas), ajustado à pausa real da respiração; aqui,
 * dentro do pedaço, o tempo é repartido pelo tamanho das palavras. Como
 * cada pedaço recomeça no ponto certo, o erro não se acumula.
 *
 * O destaque usa a CSS Custom Highlight API: pinta um Range sem mexer no
 * HTML que o ReactMarkdown montou. Navegador sem ela: só não destaca.
 */

const NOME = "tutor-palavra";
// Mesma regra do servidor (FIM_DE_FRASE em services/tutor_voz.py).
const FIM_DE_FRASE = /[.!?…,;:]$/;
const RESPIRO = /[,;:]$/;
// Medido na Kore: ~14 caracteres por segundo; vírgula dá ~0,3 s de pausa.
const PESO_RESPIRO = 4;
// O fim de cada frase tem a pausa antes da próxima: a última palavra não
// deve ficar acesa durante ela inteira.
const PAUSA_FIM_FRASE_S = 0.35;

export const destaqueDisponivel = () =>
  typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight !== "undefined";

/** Palavras de cada bloco, com o Range no DOM e a posição no texto do
 *  bloco como vai pro servidor (espaços colapsados). */
export function palavrasDosBlocos(blocos) {
  const palavras = [];
  blocos.forEach((el, b) => {
    const nos = [];
    let bruto = "";
    const andar = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = andar.nextNode(); n; n = andar.nextNode()) {
      nos.push([n, bruto.length]);
      bruto += n.data;
    }
    const onde = (i) => {
      let k = nos.length - 1;
      while (k > 0 && nos[k][1] > i) k--;
      return [nos[k][0], i - nos[k][1]];
    };
    let pos = 0;
    const doBloco = [];
    for (const m of bruto.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(...onde(m.index));
      range.setEnd(...onde(m.index + m[0].length - 1).map((x, j) => (j === 1 ? x + 1 : x)));
      doBloco.push({ bloco: b, range, pos, texto: m[0] });
      pos += m[0].length + 1;
    }
    doBloco.forEach((p, i) => { p.fimFrase = i === doBloco.length - 1 || FIM_DE_FRASE.test(p.texto); });
    palavras.push(...doBloco);
  });
  return palavras;
}

/** Frases: listas de índices de palavras. */
export function frasesDe(palavras) {
  const frases = [];
  let atual = [];
  palavras.forEach((p, i) => {
    atual.push(i);
    if (p.fimFrase) { frases.push(atual); atual = []; }
  });
  if (atual.length) frases.push(atual);
  return frases;
}

/** Segundo em que cada palavra começa. `inicios` = início de cada unidade
 *  (frase, ou parágrafo se o servidor não mandou as frases); `unidades` =
 *  índices de palavras de cada uma; `duracao` = fim do áudio. */
export function temposDasPalavras(palavras, unidades, inicios, duracao) {
  const t = new Array(palavras.length).fill(0);
  unidades.forEach((idx, k) => {
    const ini = inicios[k];
    const prox = k + 1 < inicios.length ? inicios[k + 1] : duracao;
    const fala = Math.max(0.1, (prox - ini) - Math.min(PAUSA_FIM_FRASE_S, 0.25 * (prox - ini)));
    const pesos = idx.map((i) => palavras[i].texto.length + 1 + (RESPIRO.test(palavras[i].texto) ? PESO_RESPIRO : 0));
    const soma = pesos.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    idx.forEach((i, j) => { t[i] = ini + (acc / soma) * fala; acc += pesos[j]; });
  });
  return t;
}

/** Índice da palavra falada no segundo `s` (a última que já começou). */
export function palavraNoTempo(tempos, s, de = 0, ate = tempos.length - 1) {
  let lo = de, hi = ate, achou = de;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (tempos[m] <= s) { achou = m; lo = m + 1; } else hi = m - 1;
  }
  return achou;
}

export function pintar(range) {
  if (!destaqueDisponivel()) return;
  if (range) CSS.highlights.set(NOME, new Highlight(range));
  else CSS.highlights.delete(NOME);
}
