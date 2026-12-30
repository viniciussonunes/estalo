// inglesOffline.js — de onde sai a sessão de inglês: do aparelho, com o
// servidor atualizando por trás. A escolha da palavra é de ingles.js.
import { api, NetworkException } from "./api.js";
import { estaOnline } from "./conexao.js";
import { leituraDaSessao, proximaDaSessao } from "./ingles.js";
import { lerIngles } from "./offlineDecks.js";
import { contar, sincronizar } from "./outbox.js";

const ESPERA_REDE_MS = 1200;

async function sessaoDoDeck(deckId, opcoes) {
  // Com resposta por enviar, o servidor traria de volta a palavra que acabou
  // de ser respondida.
  if (contar() > 0) {
    const enviando = sincronizar();
    if (estaOnline()) await Promise.race([enviando, new Promise(r => setTimeout(r, ESPERA_REDE_MS))]);
    if (contar() > 0) {
      const local = await lerIngles(deckId);
      if (local) return local.dados;
    }
  }
  try {
    return await api.sessaoIngles(deckId, { copiaPrimeiro: true, ...opcoes });
  } catch (e) {
    if (!(e instanceof NetworkException)) throw e;
    throw new Error("Este deck ainda não está guardado neste aparelho. Abra com internet uma vez e ele fica pronto.");
  }
}

/** Abre a revisão. `aoAtualizar` avisa que chegou coisa nova do servidor. */
export async function abrirIngles(deckId, aoAtualizar) {
  return proximaDaSessao(await sessaoDoDeck(deckId, { esperaMs: ESPERA_REDE_MS, aoAtualizar }));
}

/** A palavra seguinte, sem ir à rede. Só busca se a cópia ficou para trás
 *  (a pessoa acabou de adicionar uma palavra, por exemplo). */
export async function seguinteIngles(deckId) {
  const local = await lerIngles(deckId);
  return proximaDaSessao(local?.fresca ? local.dados : await sessaoDoDeck(deckId));
}

/** "Ler a página". Os números vêm da mesma sessão guardada. */
export async function abrirLeitura(deckId, aoAtualizar) {
  const leitura = leituraDaSessao(await sessaoDoDeck(deckId, {
    aoAtualizar: (s) => aoAtualizar?.(leituraDaSessao(s)),
  }));
  if (!leitura) throw new Error("Este deck não tem página de livro.");
  return leitura;
}
