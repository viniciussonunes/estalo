"""
Código de 6 números por email: criar, conferir, usar.

São só um milhão de combinações, então quem protege é a contagem: cada
código aceita 5 erros, vale 15 minutos, e uma conta recebe no máximo 10
por dia. É código e não link porque o link abriria o navegador, fora do
app instalado.
"""
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

import sentry_sdk
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.codigo_email import CodigoEmail
from app.models.user import User
from app.services import correio

SENHA = "senha"
CONFIRMAR = "confirmar"

VALIDADE_MIN = 15
MAX_ERROS = 5
ESPERA_S = 30           # entre um envio e outro pra mesma conta
MAX_POR_DIA = 10        # por conta
MAX_POR_ORIGEM_HORA = 20
# O Gmail comum corta perto de 500 por dia, e a conta que envia também é
# usada por uma pessoa: o app fica bem abaixo pra não travar o email dela.
MAX_GERAL_DIA = 100


def _agora() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _resumo(user: User, motivo: str, codigo: str) -> str:
    """O email entra na conta: código mandado pro antigo não prova o novo."""
    return hmac.new(settings.SECRET_KEY.encode(), f"codigo:{user.id}:{user.email}:{motivo}:{codigo}".encode(),
                    hashlib.sha256).hexdigest()


def _ultimo(user_id: int, motivo: str, db: Session) -> CodigoEmail | None:
    """Só o mais novo vale: pedir outro aposenta o anterior."""
    return (
        db.query(CodigoEmail)
        .filter(CodigoEmail.user_id == user_id, CodigoEmail.motivo == motivo)
        .order_by(CodigoEmail.id.desc())
        .first()
    )


def _vivo(c: CodigoEmail | None) -> bool:
    return (c is not None and c.usado_em is None and c.tentativas < MAX_ERROS
            and c.em > _agora() - timedelta(minutes=VALIDADE_MIN))


def tem_codigo_vivo(user: User, motivo: str, db: Session) -> bool:
    return _vivo(_ultimo(user.id, motivo, db))


def _pode_enviar(user: User, motivo: str, origem: str, db: Session) -> bool:
    agora = _agora()
    ultimo = _ultimo(user.id, motivo, db)
    # Código aposentado não faz esperar: quem corrigiu o email recebe já.
    if ultimo and ultimo.usado_em is None and ultimo.em > agora - timedelta(seconds=ESPERA_S):
        return False
    total = db.query(func.count(CodigoEmail.id))
    if total.filter(CodigoEmail.user_id == user.id).scalar() >= MAX_POR_DIA:
        return False
    if total.filter(CodigoEmail.origem == origem,
                    CodigoEmail.em > agora - timedelta(hours=1)).scalar() >= MAX_POR_ORIGEM_HORA:
        return False
    if total.scalar() >= MAX_GERAL_DIA:
        sentry_sdk.capture_message("Email: teto diário de envios atingido", level="error")
        return False
    return True


def mandar(user: User, motivo: str, origem: str, db: Session) -> bool:
    """Cria e envia. False = algum limite segurou (o código anterior, se
    houver, continua valendo). CorreioError = o envio falhou."""
    db.query(CodigoEmail).filter(CodigoEmail.em < _agora() - timedelta(days=1)).delete(synchronize_session=False)
    if not _pode_enviar(user, motivo, origem, db):
        db.commit()
        return False
    codigo = f"{secrets.randbelow(1_000_000):06d}"
    linha = CodigoEmail(user_id=user.id, motivo=motivo, resumo=_resumo(user, motivo, codigo),
                        origem=origem, em=_agora())
    db.add(linha)
    email = user.email
    db.commit()  # solta o banco antes de esperar pelo servidor de email
    try:
        correio.enviar_codigo(email, codigo, motivo, VALIDADE_MIN)
    except correio.CorreioError as e:
        print(f"[email] envio falhou motivo={motivo} erro={e}")
        sentry_sdk.capture_message(f"Email: envio falhou ({e})", level="error")
        db.delete(linha)  # quem não recebeu não pode ficar esperando 30 s
        db.commit()
        raise
    return True


def aposentar(user: User, db: Session) -> None:
    """O email mudou: os códigos já enviados param de valer. Continuam
    contando no limite do dia. Sem commit."""
    db.query(CodigoEmail).filter(CodigoEmail.user_id == user.id, CodigoEmail.usado_em.is_(None)).update(
        {CodigoEmail.usado_em: _agora()}, synchronize_session=False)


def conferir(user: User, motivo: str, codigo: str, db: Session) -> CodigoEmail | None:
    """O código certo e vivo, ou None. Errar gasta uma tentativa."""
    digitos = "".join(c for c in codigo if c in "0123456789")
    c = _ultimo(user.id, motivo, db)
    if not _vivo(c):
        return None
    # A tentativa é debitada ANTES de comparar, num comando só: senão, vários
    # palpites ao mesmo tempo passariam todos pela mesma contagem.
    coube = (
        db.query(CodigoEmail)
        .filter(CodigoEmail.id == c.id, CodigoEmail.usado_em.is_(None), CodigoEmail.tentativas < MAX_ERROS)
        .update({CodigoEmail.tentativas: CodigoEmail.tentativas + 1}, synchronize_session=False)
    )
    certo = bool(coube) and hmac.compare_digest(c.resumo, _resumo(user, motivo, digitos))
    if certo:  # acerto não gasta: a senha nova ainda vem num segundo pedido
        db.query(CodigoEmail).filter(CodigoEmail.id == c.id).update(
            {CodigoEmail.tentativas: CodigoEmail.tentativas - 1}, synchronize_session=False)
    db.commit()
    return c if certo else None


def usar(c: CodigoEmail, db: Session) -> bool:
    """Queima o código. False = outro pedido chegou antes. Sem commit: vale
    junto com o que o código autorizou."""
    return bool(
        db.query(CodigoEmail)
        .filter(CodigoEmail.id == c.id, CodigoEmail.usado_em.is_(None))
        .update({CodigoEmail.usado_em: _agora()}, synchronize_session=False)
    )
