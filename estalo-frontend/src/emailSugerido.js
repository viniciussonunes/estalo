const CONHECIDOS = [
  "gmail.com", "hotmail.com", "outlook.com", "live.com", "icloud.com",
  "yahoo.com", "yahoo.com.br", "hotmail.com.br", "outlook.com.br", "uol.com.br", "bol.com.br", "terra.com.br",
];
// Existem de verdade e ficam a uma letra de um conhecido.
const TAMBEM_EXISTEM = ["mail.com", "email.com", "ymail.com", "gmx.com", "aol.com",
  "yahoo.com.ar", "hotmail.com.ar", "outlook.com.ar"];

/** Um único deslize entre as duas palavras: letra a mais, a menos, trocada
 *  ou duas vizinhas invertidas. */
function umDeslize(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const ra = a.slice(i), rb = b.slice(i);
  return ra.slice(1) === rb || ra === rb.slice(1) || ra.slice(1) === rb.slice(1)
    || (ra.length > 1 && ra[0] === rb[1] && ra[1] === rb[0] && ra.slice(2) === rb.slice(2));
}

/** "ana@gmial.com" -> "ana@gmail.com". "" quando não há o que sugerir. */
export function emailSugerido(digitado) {
  const [nome, dominio, sobra] = digitado.trim().toLowerCase().split("@");
  if (!nome || !dominio || sobra !== undefined) return "";
  if (CONHECIDOS.includes(dominio) || TAMBEM_EXISTEM.includes(dominio)) return "";
  const certo = CONHECIDOS.find((c) => umDeslize(dominio, c));
  return certo ? `${nome}@${certo}` : "";
}
