"""
Freio de cadastro: poucas contas por hora vindas do mesmo lugar.

Cada conta nova ganha cota de IA, então criar contas em série era um jeito
de gastar sem limite. Conta TODA tentativa, inclusive a de email repetido:
isso também limita quem usa o cadastro pra descobrir que emails têm conta.

O teto é folgado de propósito: rede de celular e de escola põe muita gente
atrás do mesmo endereço. Quem segura o dinheiro de verdade é o teto geral
de IA do dia (services/quota_service.py); este aqui só tira a escala.
"""
import hashlib
import hmac
from datetime import datetime, timedelta, timezone

import sentry_sdk
from fastapi import Request
from sqlalchemy import func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.tentativa_cadastro import TentativaCadastro

MAX_POR_HORA = 10
MAX_POR_DIA = 30
MENSAGEM = "Muitos cadastros vindos deste lugar. Tente de novo mais tarde."


def _agora() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def origem_de(request: Request) -> str:
    """Código da origem do pedido. Os cabeçalhos são escritos pela própria
    Vercel, que descarta o que o cliente mandar com o mesmo nome."""
    ip = (
        request.headers.get("x-vercel-forwarded-for")
        or request.headers.get("x-real-ip")
        or (request.client.host if request.client else "")
    ).split(",")[0].strip()
    return hmac.new(settings.SECRET_KEY.encode(), f"cadastro:{ip}".encode(), hashlib.sha256).hexdigest()


def permitir(origem: str, db: Session) -> bool:
    """Registra a tentativa e diz se ela pode seguir. Se o banco falhar
    aqui (tabela ainda não criada), deixa passar: um freio quebrado não
    pode impedir gente de verdade de criar conta."""
    agora = _agora()
    try:
        with db.begin_nested():
            db.query(TentativaCadastro).filter(
                TentativaCadastro.em < agora - timedelta(days=1)
            ).delete(synchronize_session=False)
            desde = db.query(func.count(TentativaCadastro.id)).filter(TentativaCadastro.origem == origem)
            no_dia = desde.scalar() or 0
            na_hora = desde.filter(TentativaCadastro.em >= agora - timedelta(hours=1)).scalar() or 0
            pode = na_hora < MAX_POR_HORA and no_dia < MAX_POR_DIA
            if pode:
                db.add(TentativaCadastro(origem=origem, em=agora))
        db.commit()
        return pode
    except SQLAlchemyError as e:
        print(f"[cadastro] freio indisponível: {e!r}")
        sentry_sdk.capture_exception(e)
        return True
