import { useState, useEffect } from "react";
import { Routes, Route, Navigate, useNavigate, useLocation, useParams } from "react-router-dom";
import { api, token, NetworkException } from "./api.js";
import { assinarFimDeSessao } from "./sessao.js";
import { useToast } from "./hooks/ToastContext.jsx";
import Auth from "./pages/Auth.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import Cards from "./pages/Cards.jsx";
import CriarDeck from "./pages/CriarDeck.jsx";
import Estudo from "./pages/Estudo.jsx";
import Aprender from "./pages/Aprender.jsx";
import Revelar from "./pages/Revelar.jsx";
import Admin from "./pages/Admin.jsx";
import Ouvir from "./pages/Ouvir.jsx";
import Conta from "./pages/Conta.jsx";
import { CriarVocabulario, LerPagina, RevisaoVocabulario } from "./pages/Vocabulario.jsx";

const ehVocabulario = (deck) => deck?.formato === "vocabulario";

// Última identidade confirmada pelo servidor, guardada pra conseguir abrir
// o app offline sem parecer deslogado. Não é credencial (quem autentica é
// o token JWT, que o backend valida em toda request) -- é só o nome/email
// pra desenhar a tela.
const CHAVE_USUARIO = "estalo_ultimo_usuario";

function _lembrarUsuario(u) {
  try { localStorage.setItem(CHAVE_USUARIO, JSON.stringify(u)); } catch { /* sem persistência */ }
  return u;
}

function _usuarioLembrado() {
  try { return JSON.parse(localStorage.getItem(CHAVE_USUARIO) || "null"); } catch { return null; }
}

function useAuth() {
  const mostrarToast = useToast();
  const [usuario, setUsuario] = useState(null);
  const [carregando, setCarregando] = useState(true);

  useEffect(() => {
    if (!token.get()) { setCarregando(false); return; }
    // Com identidade lembrada, esta chamada tem prazo: o app não fica
    // parado atrás dela quando a rede está lenta (ver api.eu).
    api.eu({ temCopiaLocal: !!_usuarioLembrado() })
      .then(u => {
        // Se a sessão foi encerrada enquanto esta chamada voava (um 401 de
        // outra request -- a fila de respostas sincroniza junto com o boot),
        // não ressuscite: sem esta guarda o app voltava a mostrar o usuário
        // logado com o token já apagado, e toda ação falhava em silêncio.
        if (token.get()) setUsuario(_lembrarUsuario(u));
      })
      .catch(err => {
        // Distinguir os dois motivos importa MUITO pro modo offline:
        //
        //  - Falha de REDE (queda, ou rede lenta demais -- a lenta chega
        //    aqui como ConexaoLentaException, subclasse de NetworkException):
        //    o token provavelmente continua válido, só não dá pra confirmar
        //    agora. Limpar aqui (o que o código fazia antes, pra qualquer
        //    erro) jogava o usuário na tela de login justamente quando ele
        //    não tem como logar -- beco sem saída. Então segue logado com a
        //    última identidade conhecida; a primeira request de verdade que
        //    voltar 401 é que decide.
        //  - Qualquer outro erro (401/403 = token inválido ou expirado):
        //    aí sim é deslogar pra valer.
        if (err instanceof NetworkException) {
          setUsuario(_usuarioLembrado());
        } else {
          token.clear();
          try { localStorage.removeItem(CHAVE_USUARIO); } catch { /* ignora */ }
        }
      })
      .finally(() => setCarregando(false));
  }, []);

  function sair() {
    token.clear();
    try { localStorage.removeItem(CHAVE_USUARIO); } catch { /* ignora */ }
    setUsuario(null);
  }

  // Sessão derrubada no meio do caminho (token expirado, ou senha trocada
  // em outro aparelho). Sem isto o app seguia desenhando dados velhos e
  // falhando em toda ação, sem dizer por quê. Avisa e manda pro login --
  // as respostas de estudo que ainda não subiram continuam guardadas e
  // sobem no próximo login (ver outbox.js).
  useEffect(() => assinarFimDeSessao(() => {
    if (!token.get()) return; // já tratado por outra request da mesma leva
    sair();
    mostrarToast("Sua sessão expirou. Entre de novo para continuar.", "erro");
  }), [mostrarToast]);

  return { usuario, setUsuario, sair, carregando };
}

function RequireAuth({ usuario, children }) {
  const location = useLocation();
  if (!usuario) return <Navigate to="/login" state={{ from: location }} replace />;
  return children;
}

// ─── Páginas com acesso ao router ──────────────────────────────────────────

function DashboardPage({ usuario, setUsuario }) {
  const navigate = useNavigate();
  return (
    <Dashboard
      usuario={usuario}
      aoAtualizarUsuario={u => setUsuario(_lembrarUsuario(u))}
      aoVerCards={deck => navigate(`/deck/${deck.id}`, { state: { deck } })}
      aoEstudar={deck => navigate(`/deck/${deck.id}/${ehVocabulario(deck) ? "vocabulario" : "aprender"}`, { state: { deck } })}
      aoCriarDeck={pastaId => navigate("/criar-deck", { state: { pastaId } })}
      aoEstudarTudo={() => navigate("/revisao-global")}
      aoEstudarPasta={(folderId, folderName) =>
        navigate("/revisao-global", { state: { folderId, folderName } })}
      aoAbrirConta={() => navigate("/conta")}
    />
  );
}

function CardsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;

  return (
    <Cards
      deck={deck}
      // Volta pra dentro da mesma pasta (se o deck pertence a uma) em vez
      // de sempre pro Início -- mesmo padrão do voltar de RevisaoGlobalPage.
      aoVoltar={() => navigate(deck.folder_id ? `/?folder=${deck.folder_id}` : "/")}
      aoEstudar={() => navigate(`/deck/${deck.id}/estudo`, { state: { deck } })}
      aoAprender={() => navigate(`/deck/${deck.id}/aprender`, { state: { deck } })}
      aoRevisar={() => navigate(`/deck/${deck.id}/revisar`, { state: { deck } })}
      aoRevelar={() => navigate(`/deck/${deck.id}/revelar`, { state: { deck } })}
      aoOuvir={() => navigate(`/deck/${deck.id}/ouvir`, { state: { deck } })}
      aoVocabulario={() => navigate(`/deck/${deck.id}/vocabulario`, { state: { deck } })}
      aoAdicionarPalavras={() => navigate("/vocabulario/novo", { state: { deck } })}
      aoLerPagina={() => navigate(`/deck/${deck.id}/ler`, { state: { deck } })}
    />
  );
}

function RevisaoVocabularioPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;
  if (!deck) return <Navigate to="/" replace />;
  return (
    <RevisaoVocabulario
      deck={deck}
      aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })}
      aoAdicionarPalavras={() => navigate("/vocabulario/novo", { state: { deck } })}
      aoLerPagina={() => navigate(`/deck/${deck.id}/ler`, { state: { deck } })}
    />
  );
}

function LerPaginaPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;
  if (!deck) return <Navigate to="/" replace />;
  return <LerPagina deck={deck} aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })} />;
}

// Sem deck no state = deck novo (pastaId vem de "+ Novo Deck"). Com deck =
// adicionar palavras a um que já existe.
function CriarVocabularioPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck ?? null;
  const pastaId = location.state?.pastaId ?? null;
  return (
    <CriarVocabulario
      deck={deck}
      pastaId={pastaId}
      aoVoltar={() => (deck ? navigate(`/deck/${deck.id}`, { state: { deck } }) : navigate(-1))}
      aoConcluir={d => navigate(`/deck/${d.id}`, { state: { deck: d } })}
    />
  );
}

function OuvirPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;

  return <Ouvir deck={deck} aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })} />;
}

function CriarDeckPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const pastaId = location.state?.pastaId ?? null;

  return (
    <CriarDeck
      pastaId={pastaId}
      aoVoltar={() => navigate("/")}
      aoVerCards={deck => navigate(`/deck/${deck.id}`, { state: { deck } })}
      aoVocabulario={() => navigate("/vocabulario/novo", { state: { pastaId } })}
    />
  );
}

function EstudoPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;
  return <Estudo deck={deck} aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })} />;
}

function RevisaoGlobalPage({ cardsPorSessao }) {
  const navigate = useNavigate();
  const location = useLocation();
  const folderId = location.state?.folderId ?? null;
  const folderName = location.state?.folderName ?? null;
  return (
    <Aprender
      modoGlobal
      cardsPorSessao={cardsPorSessao}
      folderId={folderId}
      folderName={folderName}
      // Volta pra dentro da mesma pasta (se veio de uma) em vez de sempre
      // pro Início — mais natural que "Estudar Pasta" te tirar dela.
      aoVoltar={() => navigate(folderId ? `/?folder=${folderId}` : "/")}
    />
  );
}

// Revisão do deck: só os cards vencidos dele, em lotes do tamanho de
// sessão da conta. É o que o "Estudar hoje (N)" / "Revisar (N)" da página
// do deck promete; antes abria o Aprender com o deck inteiro.
function RevisaoDeckPage({ cardsPorSessao }) {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;
  return (
    <Aprender
      revisaoDoDeck={deck}
      cardsPorSessao={cardsPorSessao}
      aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })}
    />
  );
}

function AprenderPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;
  return (
    <Aprender
      deck={deck}
      aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })}
      aoEstudoClassico={() => navigate(`/deck/${deck.id}/estudo`, { state: { deck } })}
    />
  );
}

function RevelarPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const deck = location.state?.deck;

  if (!deck) return <Navigate to="/" replace />;
  return <Revelar deck={deck} aoVoltar={() => navigate(`/deck/${deck.id}`, { state: { deck } })} />;
}

function AdminPage() {
  const navigate = useNavigate();
  return <Admin aoVoltar={() => navigate("/")} />;
}

function ContaPage({ usuario, setUsuario, sair }) {
  const navigate = useNavigate();
  return <Conta usuario={usuario} aoVoltar={() => navigate("/")} aoSair={sair}
    aoAtualizarUsuario={u => setUsuario(_lembrarUsuario(u))}
    aoAbrirAdmin={() => navigate("/admin")} />;
}

// ─── App root ──────────────────────────────────────────────────────────────

export default function App() {
  const { usuario, setUsuario, sair, carregando } = useAuth();

  if (carregando) return <div className="tela-centro">Carregando…</div>;

  return (
    <Routes>
      <Route path="/login" element={
        usuario ? <Navigate to="/" replace /> : <Auth aoEntrar={u => setUsuario(_lembrarUsuario(u))} />
      } />

      <Route path="/" element={
        <RequireAuth usuario={usuario}>
          <DashboardPage usuario={usuario} setUsuario={setUsuario} />
        </RequireAuth>
      } />

      <Route path="/criar-deck" element={
        <RequireAuth usuario={usuario}><CriarDeckPage /></RequireAuth>
      } />

      <Route path="/deck/:id" element={
        <RequireAuth usuario={usuario}><CardsPage /></RequireAuth>
      } />

      <Route path="/deck/:id/estudo" element={
        <RequireAuth usuario={usuario}><EstudoPage /></RequireAuth>
      } />

      <Route path="/revisao-global" element={
        <RequireAuth usuario={usuario}><RevisaoGlobalPage cardsPorSessao={usuario?.cards_por_sessao ?? 15} /></RequireAuth>
      } />

      <Route path="/deck/:id/aprender" element={
        <RequireAuth usuario={usuario}><AprenderPage /></RequireAuth>
      } />
      <Route path="/deck/:id/revisar" element={
        <RequireAuth usuario={usuario}><RevisaoDeckPage cardsPorSessao={usuario?.cards_por_sessao ?? 15} /></RequireAuth>
      } />

      <Route path="/deck/:id/revelar" element={
        <RequireAuth usuario={usuario}><RevelarPage /></RequireAuth>
      } />

      <Route path="/deck/:id/vocabulario" element={
        <RequireAuth usuario={usuario}><RevisaoVocabularioPage /></RequireAuth>
      } />
      <Route path="/deck/:id/ler" element={
        <RequireAuth usuario={usuario}><LerPaginaPage /></RequireAuth>
      } />
      <Route path="/vocabulario/novo" element={
        <RequireAuth usuario={usuario}><CriarVocabularioPage /></RequireAuth>
      } />

      <Route path="/deck/:id/ouvir" element={
        <RequireAuth usuario={usuario}><OuvirPage /></RequireAuth>
      } />

      <Route path="/conta" element={
        <RequireAuth usuario={usuario}><ContaPage usuario={usuario} setUsuario={setUsuario} sair={sair} /></RequireAuth>
      } />

      <Route path="/admin" element={
        <RequireAuth usuario={usuario}><AdminPage /></RequireAuth>
      } />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
