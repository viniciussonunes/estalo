import { NetworkException } from "./api.js";

/**
 * Traduz a falha pra uma frase que ajuda.
 *
 * O backend já responde bem nos casos previstos ("Email ou senha
 * incorretos", "Esse email já está cadastrado") -- esses passam direto. O
 * que vazava cru era o resto: um "Erro 502" na cara de quem só queria
 * entrar, sem dizer se a culpa é da senha, da internet ou do servidor.
 */
export function mensagemAmigavel(err) {
  if (err instanceof NetworkException) {
    return "Não conseguimos falar com o servidor. Verifique sua internet e tente de novo.";
  }
  const bruta = String(err?.message ?? "").trim();
  if (/^Erro 5\d\d$/.test(bruta)) {
    return "O servidor não respondeu agora. Espere alguns instantes e tente de novo.";
  }
  if (/^Erro 4\d\d$/.test(bruta)) {
    return "Não deu pra concluir. Confira os dados e tente de novo.";
  }
  return bruta || "Algo deu errado. Tente de novo.";
}
