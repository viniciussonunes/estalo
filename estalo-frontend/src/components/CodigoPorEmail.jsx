import { useEffect, useId, useState } from "react";
import { mensagemAmigavel } from "../erros.js";

// Igual a ESPERA_S no servidor (services/codigo_email.py): antes disso ele
// não manda outro.
const ESPERA_S = 30;

/**
 * Digitar o código de 6 números que chegou por email. Usado pra criar senha
 * nova e pra confirmar o email.
 *
 * `aoEnviar(codigo)` e `aoReenviar()` devolvem promessas; a frase do erro
 * que lançarem aparece aqui. `avisoInicial` e `erroInicial` contam o que
 * acabou de acontecer; com erro no envio, dá pra pedir outro na hora.
 */
export default function CodigoPorEmail({ rotuloBotao, aoEnviar, aoReenviar, avisoInicial = "", erroInicial = "", children }) {
  const [codigo, setCodigo] = useState("");
  const [erro, setErro] = useState(erroInicial);
  const [aviso, setAviso] = useState(avisoInicial);
  const [ocupado, setOcupado] = useState(false);
  const [espera, setEspera] = useState(erroInicial ? 0 : ESPERA_S);
  const idErro = useId();
  const esperando = espera > 0;

  useEffect(() => {
    if (!esperando) return;
    const t = setInterval(() => setEspera((s) => s - 1), 1000);
    return () => clearInterval(t);
  }, [esperando]);

  async function rodar(acao) {
    setErro(""); setAviso(""); setOcupado(true);
    try {
      await acao();
    } catch (err) {
      setErro(mensagemAmigavel(err));
    } finally {
      setOcupado(false);
    }
  }

  function enviar(e) {
    e.preventDefault();
    if (codigo.length !== 6) { setErro("O código tem 6 números."); return; }
    rodar(() => aoEnviar(codigo));
  }

  const reenviar = () => rodar(async () => {
    await aoReenviar();
    setCodigo("");
    setAviso("Mandamos outro código. O anterior não vale mais.");
    setEspera(ESPERA_S);
  });

  return (
    <form onSubmit={enviar}>
      <label className="campo">
        <span>Código de 6 números</span>
        <input
          className="campo-codigo"
          value={codigo}
          // Só os números: quem copia do email traz o espaço do meio junto.
          onChange={(e) => setCodigo(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          data-autofocus
          aria-invalid={erro ? true : undefined}
          aria-describedby={erro ? idErro : undefined}
        />
      </label>

      {erro && <p className="erro" id={idErro} role="alert">{erro}</p>}
      {aviso && <p className="auth-ok" role="status">{aviso}</p>}

      <button className="botao-principal" type="submit" disabled={ocupado}>
        {ocupado ? "Aguarde…" : rotuloBotao}
      </button>
      <button type="button" className="botao-texto auth-link" onClick={reenviar} disabled={ocupado || esperando}>
        {esperando ? `Enviar de novo em ${espera} s` : "Enviar outro código"}
      </button>
      {children}
    </form>
  );
}
