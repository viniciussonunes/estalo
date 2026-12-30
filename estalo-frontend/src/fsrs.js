// fsrs.js — quando a palavra de inglês volta, calculado no aparelho.
//
// A mesma regra do servidor (biblioteca `fsrs` do Python, configurada em
// services/vocabulario.py): FSRS-6 com os pesos padrão, passos de 1 e 10
// minutos, sem sorteio. O estado tem o mesmo formato de Review.fsrs.
//
// O servidor refaz a conta quando a resposta sobe, com a hora em que ela foi
// dada, e tem de chegar ao mesmo resultado: e2e/ingles-gabarito.spec.js
// compara com uma temporada inteira gravada nele.
const W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
  1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
const APRENDENDO = 1, REVISAO = 2, REAPRENDENDO = 3;
const ERREI = 1, DIFICIL = 2, BOM = 3, FACIL = 4;
const RETENCAO = 0.9;
const MAX_DIAS = 36500;
const MIN = 60 * 1000;
const DIA = 24 * 60 * MIN;
const PASSOS = { [APRENDENDO]: [1 * MIN, 10 * MIN], [REAPRENDENDO]: [10 * MIN] };

const DECAIMENTO = -W[20];
const FATOR = 0.9 ** (1 / DECAIMENTO) - 1;

/** round() do Python: o .5 exato vai pro par. */
export function arredondar(x) {
  const baixo = Math.floor(x);
  const resto = x - baixo;
  if (resto !== 0.5) return Math.round(x);
  return baixo % 2 === 0 ? baixo : baixo + 1;
}

const limitar = (d) => Math.min(Math.max(d, 1), 10);
const minimo = (s) => Math.max(s, 0.001);
const dificuldadeInicial = (nota) => W[4] - Math.exp(W[5] * (nota - 1)) + 1;

function proximaDificuldade(d, nota) {
  const comFreio = d + ((10 - d) * -(W[6] * (nota - 3))) / 9;
  return limitar(W[7] * dificuldadeInicial(FACIL) + (1 - W[7]) * comFreio);
}

function estabilidadeNoMesmoDia(s, nota) {
  const aumento = Math.exp(W[17] * (nota - 3 + W[18])) * s ** -W[19];
  return minimo(s * (nota === ERREI ? aumento : Math.max(aumento, 1)));
}

function proximaEstabilidade(d, s, dias, nota) {
  const lembra = (1 + (FATOR * Math.max(0, dias)) / s) ** DECAIMENTO;
  if (nota === ERREI) {
    const longo = W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.exp((1 - lembra) * W[14]);
    return minimo(Math.min(longo, s / Math.exp(W[17] * W[18])));
  }
  return minimo(s * (1 + Math.exp(W[8]) * (11 - d) * s ** -W[9] * (Math.exp((1 - lembra) * W[10]) - 1)
    * (nota === DIFICIL ? W[15] : 1) * (nota === FACIL ? W[16] : 1)));
}

function intervaloEmDias(s) {
  const dias = arredondar((s / FATOR) * (RETENCAO ** (1 / DECAIMENTO) - 1));
  return Math.min(Math.max(dias, 1), MAX_DIAS);
}

/** Data do servidor em ms. A que vem sem fuso é UTC. */
export function emMs(data) {
  return new Date(/Z$|[+-]\d\d:\d\d$/.test(data) ? data : `${data}Z`).getTime();
}

/** Aplica a nota (1 Errei, 2 Difícil, 3 Bom, 4 Fácil) e devolve o estado novo.
 *  `agora` em ms. */
export function agendar(estado, nota, agora) {
  const antes = estado ?? {};
  let etapa = antes.state ?? APRENDENDO;
  let passo = etapa === REVISAO ? null : antes.step ?? 0;
  let { stability: s, difficulty: d } = antes;
  const dias = antes.last_review ? Math.floor((agora - emMs(antes.last_review)) / DIA) : null;

  if (s == null || d == null) {
    s = minimo(W[nota - 1]);
    d = limitar(dificuldadeInicial(nota));
  } else {
    s = dias !== null && dias < 1 ? estabilidadeNoMesmoDia(s, nota) : proximaEstabilidade(d, s, dias ?? 0, nota);
    d = proximaDificuldade(d, nota);
  }

  let espera = null; // null = vira revisão de dias
  if (etapa === REVISAO) {
    if (nota === ERREI) { etapa = REAPRENDENDO; passo = 0; espera = PASSOS[REAPRENDENDO][0]; }
  } else {
    const passos = PASSOS[etapa];
    if (nota === ERREI) { passo = 0; espera = passos[0]; }
    else if (passo < passos.length && nota === DIFICIL) {
      if (passo > 0) espera = passos[passo];
      else espera = passos.length === 1 ? passos[0] * 1.5 : (passos[0] + passos[1]) / 2;
    } else if (nota === BOM && passo + 1 < passos.length) { passo += 1; espera = passos[passo]; }
  }
  if (espera === null) { etapa = REVISAO; passo = null; espera = intervaloEmDias(s) * DIA; }

  const quando = new Date(agora).toISOString();
  return {
    card_id: antes.card_id ?? 0, state: etapa, step: passo, stability: s, difficulty: d,
    due: new Date(agora + espera).toISOString(), last_review: quando,
    introduzido_em: antes.introduzido_em ?? quando,
  };
}

/** Em quantos segundos a palavra volta, por botão. */
export function prever(estado, agora) {
  return Object.fromEntries([ERREI, DIFICIL, BOM, FACIL].map(n =>
    [n, Math.max(0, arredondar((emMs(agendar(estado, n, agora).due) - agora) / 1000))]));
}

/** Nos passos de minutos: aprendendo ou reaprendendo. */
export const emAprendizado = (estado) => estado?.state === APRENDENDO || estado?.state === REAPRENDENDO;
/** Já saiu dos passos de minutos. */
export const aprendida = (estado) => estado?.state === REVISAO;
