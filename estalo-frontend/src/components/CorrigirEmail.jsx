import { useId, useState } from "react";
import { api } from "../api.js";
import { mensagemAmigavel } from "../erros.js";
import CampoSenha from "./CampoSenha.jsx";
import SugestaoEmail from "./SugestaoEmail.jsx";

/** Trocar o email digitado errado no cadastro, antes de confirmar.
 *  `aoCorrigir(usuario)` manda o código e troca de tela. */
export default function CorrigirEmail({ emailAtual, aoCorrigir, aoVoltar }) {
  const [email, setEmail] = useState(emailAtual);
  const [senha, setSenha] = useState("");
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const idErro = useId();

  async function salvar(e) {
    e.preventDefault();
    setErro(""); setOcupado(true);
    try {
      await aoCorrigir(await api.corrigirEmail(email, senha));
    } catch (err) {
      setErro(mensagemAmigavel(err));
      setOcupado(false);
    }
  }

  return (
    <form onSubmit={salvar}>
      <p className="auth-texto">Hoje sua conta está com <b>{emailAtual}</b>.</p>
      <label className="campo">
        <span>Email certo</span>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          aria-invalid={erro ? true : undefined}
          aria-describedby={erro ? idErro : undefined}
          autoFocus
          required
        />
      </label>
      <SugestaoEmail email={email} aoUsar={setEmail} />
      <CampoSenha
        rotulo="Sua senha do Estalo"
        valor={senha}
        aoMudar={setSenha}
        autoComplete="current-password"
        invalido={!!erro}
        descritoPor={erro ? idErro : undefined}
        dica="Você passa a entrar com o email novo. A senha, os decks e o progresso continuam iguais."
      />
      {erro && <p className="erro" id={idErro} role="alert">{erro}</p>}
      <button className="botao-principal" type="submit" disabled={ocupado}>
        {ocupado ? "Enviando…" : "Salvar e enviar código"}
      </button>
      <button type="button" className="botao-texto auth-link" onClick={aoVoltar} disabled={ocupado}>Voltar</button>
    </form>
  );
}
