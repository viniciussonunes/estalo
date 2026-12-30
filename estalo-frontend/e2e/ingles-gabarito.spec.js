/**
 * O app escolhe e agenda as palavras de inglês sozinho, e o servidor refaz a
 * mesma conta quando as respostas sobem. Se os dois discordassem, a palavra
 * mudaria de dia sozinha. Aqui o app joga uma temporada de um ano gravada no
 * servidor (tests/test_vocabulario_sessao.py) e tem de dar o mesmo a cada passo.
 */
import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { emMs } from "../src/fsrs.js";
import { leituraDaSessao, proximaDaSessao, responderNaSessao } from "../src/ingles.js";

const NOTA_DO_BOTAO = { 1: 1, 2: 3, 3: 4, 4: 5 };

test("um ano de estudo dá, no aparelho, o mesmo que no servidor", () => {
  process.env.TZ = "America/Sao_Paulo"; // o fuso em que o gabarito foi gravado
  const g = JSON.parse(readFileSync(new URL("../../estalo-backend/tests/fixtures/ingles_gabarito.json", import.meta.url)));
  let sessao = g.inicial;
  g.passos.forEach((passo, i) => {
    const agora = emMs(passo.agora);
    const daqui = proximaDaSessao(sessao, agora);
    expect(daqui, `passo ${i} (${passo.agora})`).toEqual(passo.proximo);
    if (passo.leitura) {
      const depois = passo.botao ? responderNaSessao(sessao, daqui.card.card_id, NOTA_DO_BOTAO[passo.botao], agora) : sessao;
      expect(leituraDaSessao(depois), `leitura no passo ${i}`).toEqual(passo.leitura);
    }
    if (passo.botao) sessao = responderNaSessao(sessao, daqui.card.card_id, NOTA_DO_BOTAO[passo.botao], agora);
  });

  const comparavel = (p) => ({
    ...p, vence: p.vence && emMs(p.vence),
    fsrs: p.fsrs && { ...p.fsrs, card_id: 0, due: emMs(p.fsrs.due), last_review: emMs(p.fsrs.last_review),
      introduzido_em: emMs(p.fsrs.introduzido_em),
      stability: p.fsrs.stability.toFixed(4), difficulty: p.fsrs.difficulty.toFixed(4) },
  });
  expect(sessao.palavras.map(comparavel)).toEqual(g.final.palavras.map(comparavel));
});
