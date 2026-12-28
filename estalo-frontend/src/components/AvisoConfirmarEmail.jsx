import { useState } from "react";
import { api } from "../api.js";
import { mensagemAmigavel } from "../erros.js";
import { useToast } from "../hooks/ToastContext.jsx";
import useOnline from "../hooks/useOnline.js";
import CodigoPorEmail from "./CodigoPorEmail.jsx";
import CorrigirEmail from "./CorrigirEmail.jsx";
import Modal from "./Modal.jsx";

/** "2027-01-10" -> "10/01". Sem Date: com fuso, o dia viraria a véspera. */
const diaMes = (iso) => iso.split("-").slice(1).reverse().join("/");

function hojeIso() {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

/**
 * Aviso de confirmar o email, com o modal do código. Quem decide se ele
 * aparece é o servidor (`pedir_confirmacao`), e some na hora em que confirma.
 */
export default function AvisoConfirmarEmail({ usuario, aoAtualizarUsuario }) {
  const [aberto, setAberto] = useState(false);
  const [abrindo, setAbrindo] = useState(false);
  const [corrigindo, setCorrigindo] = useState(false);
  const [inicio, setInicio] = useState({}); // avisoInicial/erroInicial da tela do código
  const mostrarToast = useToast();
  const online = useOnline();

  if (!usuario.pedir_confirmacao) return null;

  const ate = usuario.confirmar_ate;
  let motivo = "Assim você recupera a conta se esquecer a senha.";
  if (ate && ate <= hojeIso()) motivo = "Libera a IA e garante que você recupere a conta se esquecer a senha.";
  else if (ate) motivo = `A partir de ${diaMes(ate)}, a IA só funciona com o email confirmado.`;

  async function abrir() {
    setAbrindo(true);
    try {
      await api.enviarConfirmacao();
      setInicio({});
      setCorrigindo(false);
      setAberto(true);
    } catch (err) {
      mostrarToast(mensagemAmigavel(err), "erro");
    } finally {
      setAbrindo(false);
    }
  }

  // O email já foi corrigido; o envio é outro passo, e pode falhar sozinho.
  async function corrigiu(atualizado) {
    let novoInicio = { avisoInicial: "Email corrigido. Agora digite o código que mandamos." };
    try {
      await api.enviarConfirmacao();
    } catch (err) {
      novoInicio = { erroInicial: `Email corrigido, mas o código não saiu. ${mensagemAmigavel(err)}` };
    }
    aoAtualizarUsuario(atualizado);
    setInicio(novoInicio);
    setCorrigindo(false);
  }

  return (
    <section className="aviso-confirmar" aria-label="Confirmar email">
      <div className="aviso-confirmar-texto">
        <b>Confirme seu email</b>
        <span className="aviso-confirmar-email">{usuario.email}</span>
        {motivo}
      </div>
      <button className="botao-principal" onClick={abrir} disabled={!online || abrindo}
        title={online ? undefined : "Precisa de internet"}>
        {abrindo ? "Enviando…" : "Confirmar agora"}
      </button>

      <Modal aberto={aberto} aoFechar={() => setAberto(false)} titulo={corrigindo ? "Corrigir o email" : "Confirme seu email"} className="modal-confirmar">
        {corrigindo ? (
          <CorrigirEmail emailAtual={usuario.email} aoCorrigir={corrigiu}
            aoVoltar={() => { setInicio({}); setCorrigindo(false); }} />
        ) : (
          <>
            <p className="auth-texto">
              Mandamos um código para <b>{usuario.email}</b>. Se não aparecer, olhe o spam.
            </p>
            <button type="button" className="botao-texto link-corrigir" onClick={() => setCorrigindo(true)}>
              Não é esse email? Corrigir
            </button>
            <CodigoPorEmail
              {...inicio}
              rotuloBotao="Confirmar"
              aoEnviar={async (codigo) => {
                const atualizado = await api.confirmarEmail(codigo);
                mostrarToast("Email confirmado.", "sucesso");
                aoAtualizarUsuario(atualizado);
              }}
              aoReenviar={() => api.enviarConfirmacao({ novo: true })}
            >
              <button type="button" className="botao-texto auth-link" onClick={() => setAberto(false)}>Agora não</button>
            </CodigoPorEmail>
          </>
        )}
      </Modal>
    </section>
  );
}
