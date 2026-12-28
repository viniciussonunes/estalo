"""
Schemas do usuário — os "formulários" de entrada e saída da API.

Repara na diferença entre eles: o que ENTRA tem senha, o que SAI nunca tem.
Isso é de propósito: a senha nunca volta pro mundo, nem embaralhada.
"""
from datetime import date, datetime

from pydantic import BaseModel, Field

from app.models.user import (
    CARDS_POR_SESSAO_MAX,
    CARDS_POR_SESSAO_MIN,
    CARDS_POR_SESSAO_PADRAO,
)


class UserCreate(BaseModel):
    """O que o usuário manda no cadastro."""
    email: str
    password: str


class PasswordChange(BaseModel):
    """Troca de senha de quem já está logado.

    Pede a senha atual mesmo com o token na mão: token roubado (aparelho
    esquecido aberto, sessão vazada) não pode virar posse da conta. Sem essa
    confirmação, quem pegasse o crachá trocaria a senha e trancaria o dono
    do lado de fora -- e, como não existe recuperação de senha, seria
    definitivo.
    """
    senha_atual: str
    senha_nova: str


class EsqueciSenha(BaseModel):
    email: str = Field(max_length=254)


class CodigoDaSenha(EsqueciSenha):
    codigo: str = Field(max_length=12)


class SenhaNovaComCodigo(CodigoDaSenha):
    senha_nova: str


class CodigoDeConfirmacao(BaseModel):
    codigo: str = Field(max_length=12)


class CorrigirEmail(BaseModel):
    """Email digitado errado no cadastro. Pede a senha pelo mesmo motivo
    do PasswordChange: o email é por onde se recupera a conta."""
    email: str = Field(max_length=254)
    senha: str


class QuotaOut(BaseModel):
    """Quanto de IA a própria pessoa já usou hoje.

    Existia só o /admin/users, que lista TODO MUNDO e exige ser admin --
    ou seja, o usuário comum não tinha como saber sua situação. Ele
    descobria o limite batendo nele, com um modal (ver QuotaLimitModal no
    frontend). Isto é a mesma informação, sobre si mesmo.
    """
    consumido: int
    limite: int
    restante: int
    # Instante em que o contador zera, naive-UTC como toda data do projeto.
    # Quem formata pro fuso de quem lê é o frontend.
    renova_em: datetime


class UserOut(BaseModel):
    """O que a API devolve sobre um usuário. Sem senha, nunca."""
    id: int
    email: str
    created_at: datetime
    # Só pra a interface decidir se mostra o link do painel. NÃO é
    # autorização: quem barra é require_admin, em cada endpoint /admin/*.
    # Default False porque o /auth/register devolve este mesmo schema e
    # ninguém nasce admin.
    is_admin: bool = False
    # Quantos cards a Revisão Geral serve por vez. Vem junto do /auth/me
    # pra a interface já saber o número sem uma segunda chamada -- é ele
    # que o cartão da Home usa pra dizer "15+" (ver rotuloPendentes).
    cards_por_sessao: int = CARDS_POR_SESSAO_PADRAO

    # A tela mostra o aviso de confirmar o email, e a partir de que dia a
    # IA depende disso (None = não depende). Ver services/email_confirmado.py.
    pedir_confirmacao: bool = False
    confirmar_ate: date | None = None

    # Permite o Pydantic ler direto de um objeto do banco (o model User).
    model_config = {"from_attributes": True}


class PreferenciasEstudo(BaseModel):
    """Corpo do PATCH /auth/me/preferencias."""
    cards_por_sessao: int = Field(
        ge=CARDS_POR_SESSAO_MIN, le=CARDS_POR_SESSAO_MAX,
        description=f"Cards por sessão da Revisão Geral ({CARDS_POR_SESSAO_MIN}-{CARDS_POR_SESSAO_MAX})",
    )
