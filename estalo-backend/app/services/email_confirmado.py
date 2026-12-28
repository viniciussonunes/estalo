"""
Quando a IA passa a depender do email confirmado.

A pessoa entra e estuda na hora; só a IA, que é o que custa dinheiro,
espera. A data em CONFIRMACAO_DESDE liga a regra: conta criada a partir
dela precisa confirmar já; quem é mais antigo ganha DIAS_PARA_ANTIGOS.
Vazia, ou sem envio de email configurado, ninguém é cobrado.
"""
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import update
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
    # created_at é UTC; o dia que vale é o mesmo da cota (Brasília). Sem
    # converter, conta criada depois das 21h nasceria "amanhã".
    criada = user.created_at.replace(tzinfo=fuso.UTC).astimezone(fuso.FUSO_DA_COTA).date()
    if criada >= desde:
        return criada
    return desde + timedelta(days=DIAS_PARA_ANTIGOS)


def confirmar(user: User, db: Session) -> None:
    """Marca como provado o email que ESTE pedido leu. Se ele foi corrigido
    no meio do caminho, o código provou o antigo e nada muda. Sem commit."""
    db.execute(
        update(User)
        .where(User.id == user.id, User.email == user.email, User.email_confirmado_em.is_(None))
        .values(email_confirmado_em=datetime.now(timezone.utc).replace(tzinfo=None))
        .execution_options(synchronize_session=False)
    )


def exigir(user_id: int, db: Session) -> None:
    if _desde() is None:
        return
    user = db.get(User, user_id)
    limite = prazo(user) if user else None
    if limite and fuso.hoje_da_cota() >= limite:
        raise EmailNaoConfirmadoError(MENSAGEM)
