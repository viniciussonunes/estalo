import { useId, useState } from "react";
import { api, token } from "../api.js";
import { mensagemAmigavel } from "../erros.js";
import { TAMANHO_MINIMO_SENHA, validarSenha } from "../senha.js";
import CampoSenha from "./CampoSenha.jsx";
import CodigoPorEmail from "./CodigoPorEmail.jsx";

/** Criar senha nova por email: pedir o código, digitar, escolher a senha. */
export default function EsqueciSenha({ emailInicial, aoVoltar, aoEntrar }) {
  const [passo, setPasso] = useState("pedir"); // "pedir", "codigo" ou "nova"
  const [email, setEmail] = useState(emailInicial);
  const [codigo, setCodigo] = useState("");
  const [senha, setSenha] = useState("");
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const idErro = useId();

  async function rodar(e, acao) {
    e.preventDefault();
    setErro(""); setOcupado(true);
    try {
      await acao();
    } catch (err) {
      setErro(mensagemAmigavel(err));
    } finally {
      setOcupado(false);
    }
  }

  const pedir = (e) => rodar(e, async () => {
    await api.esqueciSenha(email);
    setPasso("codigo");
  });

  const salvar = (e) => {
    const problema = validarSenha(senha);
    if (problema) { e.preventDefault(); setErro(problema); return; }
    rodar(e, async () => {
      const { access_token } = await api.criarSenhaComCodigo(email, codigo, senha);
      token.set(access_token);
      aoEntrar(await api.eu());
    });
  };

  const aviso = erro && <p className="erro" id={idErro} role="alert">{erro}</p>;

  if (passo === "codigo") {
    return (
      <>
        <h1 className="auth-titulo">Digite o código</h1>
        <p className="auth-texto">
          Se existe uma conta com <b>{email}</b>, o código chega em instantes.
          Se não aparecer, olhe o spam.
        </p>
        <CodigoPorEmail
          rotuloBotao="Continuar"
          aoEnviar={async (c) => {
            await api.conferirCodigoDaSenha(email, c);
            setCodigo(c);
            setPasso("nova");
          }}
          aoReenviar={() => api.esqueciSenha(email)}
        >
          <button type="button" className="botao-texto auth-link" onClick={() => setPasso("pedir")}>
            Corrigir o email
          </button>
        </CodigoPorEmail>
      </>
    );
  }

  if (passo === "nova") {
    return (
      <form onSubmit={salvar}>
        <h1 className="auth-titulo">Crie uma senha nova</h1>
        <p className="auth-texto">Os outros aparelhos conectados vão precisar entrar de novo.</p>
        {/* Diz ao gerenciador de senhas de qual conta é a senha nova. */}
        <input type="email" value={email} autoComplete="username" readOnly hidden />
        <CampoSenha
          rotulo="Nova senha"
          valor={senha}
          aoMudar={setSenha}
          autoComplete="new-password"
          invalido={!!erro}
          descritoPor={erro ? idErro : undefined}
          dica={`Mínimo de ${TAMANHO_MINIMO_SENHA} caracteres.`}
          autoFocus
        />
        {aviso}
        <button className="botao-principal" type="submit" disabled={ocupado}>
          {ocupado ? "Aguarde…" : "Salvar e entrar"}
        </button>
        {/* Saída pra quem demorou e o código venceu nesta tela. */}
        <button type="button" className="botao-texto auth-link"
          onClick={() => { setErro(""); setPasso("pedir"); }}>
          Pedir outro código
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={pedir}>
      <h1 className="auth-titulo">Esqueceu a senha?</h1>
      <p className="auth-texto">
        Digite o email da sua conta. A gente manda um código para você criar outra.
      </p>
      <label className="campo">
        <span>Email</span>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="voce@email.com"
          autoComplete="username"
          aria-invalid={erro ? true : undefined}
          aria-describedby={erro ? idErro : undefined}
          autoFocus
          required
        />
      </label>
      {aviso}
      <button className="botao-principal" type="submit" disabled={ocupado}>
        {ocupado ? "Enviando…" : "Enviar código"}
      </button>
      <button type="button" className="botao-texto auth-link" onClick={aoVoltar}>Voltar</button>
    </form>
  );
}
