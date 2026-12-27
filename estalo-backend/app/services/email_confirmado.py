"""
Quando a IA passa a depender do email confirmado.

A pessoa entra e estuda na hora; só a IA, que é o que custa dinheiro,
espera. A data em CONFIRMACAO_DESDE liga a regra: conta criada a partir
dela precisa confirmar já; quem é mais antigo ganha DIAS_PARA_ANTIGOS.
Vazia, ou sem envio de email configurado, ninguém é cobrado.
"""
from datetime import date, timedelta

from sqlalchemy.orm import Session

from app.core import fuso
from app.core.config import settings
from app.models.user import User
from app.services import correio
from app.services.ai import QuotaExceededError

DIAS_PARA_ANTIGOS = 14
MENSAGEM = "Confirme seu email para usar a IA. O botão está na tela inicial."


class EmailNaoConfirmadoError(QuotaExceededError):
    """Herda da cota pra ninguém tentar o provedor reserva nem de novo."""


def _desde() -> date | None:
    try:
        return date.fromisoformat(settings.CONFIRMACAO_DESDE.strip())
    except ValueError:
        return None


def pedir(user: User) -> bool:
    """Mostrar o aviso na tela?"""
    return user.email_confirmado_em is None and correio.disponivel()


def prazo(user: User) -> date | None:
    """Primeiro dia em que a IA exige a confirmação desta conta."""
    desde = _desde()
    if desde is None or not pedir(user):
        return None
    if user.created_at.date() >= desde:
        return user.created_at.date()
    return desde + timedelta(days=DIAS_PARA_ANTIGOS)


def exigir(user_id: int, db: Session) -> None:
    if _desde() is None:
        return
    user = db.get(User, user_id)
    limite = prazo(user) if user else None
    if limite and fuso.hoje_da_cota() >= limite:
        raise EmailNaoConfirmadoError(MENSAGEM)
