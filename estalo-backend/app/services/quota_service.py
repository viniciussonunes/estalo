"""
Quota Manager — controla consumo diário de tokens de IA por usuário, pra
uma conta sozinha não estourar a cota compartilhada da chave do Gemini
(ver app/models/user_quota.py pro motivo concreto).

A estimativa de tokens usada por quem chama check_and_consume_tokens é
grosseira de propósito (caracteres/4, ver _estimar_tokens em ai.py): serve
pra barrar ANTES de gastar. Ela só enxerga o que foi ENVIADO; quando a IA
de texto responde, acertar_consumo troca a estimativa pelo que o provedor
contou, resposta incluída.
"""
import sentry_sdk
from sqlalchemy import case, func
from sqlalchemy.orm import Session

from app.core import fuso
from app.core.config import settings
from app.models.user_quota import UserQuota

# QuotaExceededError mora em app/services/ai.py (não aqui) -- é lá que
# _chamar_ia (o Adaptador de provedor de IA) a levanta quando
# check_and_consume_tokens devolve False. Deixá-la em ai.py evita import
# circular (ai.py já importa deste módulo) e permite que ela subclasse
# IAError, reaproveitando o `except IAError` que os routers já têm, sem
# precisar mexer em cada endpoint.


def _buscar_ou_criar(user_id: int, db: Session) -> UserQuota:
    quota = db.get(UserQuota, user_id)
    if quota is None:
        quota = UserQuota(user_id=user_id, last_reset_date=fuso.hoje_da_cota())
        db.add(quota)
        db.flush()
    return quota


def reset_quotas_if_needed(user_id: int, db: Session) -> UserQuota:
    """Zera daily_tokens_consumed se last_reset_date não é hoje.

    Assinatura pedida originalmente era reset_quotas_if_needed(user_id),
    sem `db` -- sem uma sessão não dá pra consultar nem persistir nada,
    então o parâmetro foi acrescentado (mesmo ajuste já feito antes em
    get_all_deck_ids_in_folder, por motivo idêntico).
    """
    quota = _buscar_ou_criar(user_id, db)
    # Meia-noite de Brasília, nunca a do cabeçalho da request (ver
    # FUSO_DA_COTA em core/fuso.py).
    hoje = fuso.hoje_da_cota()
    if quota.last_reset_date != hoje:
        quota.daily_tokens_consumed = 0
        quota.last_reset_date = hoje
    db.commit()
    return quota


def _gasto_de_todos_hoje(db: Session) -> int:
    return db.query(func.coalesce(func.sum(UserQuota.daily_tokens_consumed), 0)).filter(
        UserQuota.last_reset_date == fuso.hoje_da_cota()
    ).scalar()


def _avisar_80_por_cento(antes: int, depois: int, teto: int) -> None:
    if antes < teto * 0.8 <= depois:
        sentry_sdk.capture_message(f"IA: 80% do teto diário de todos ({depois}/{teto} tokens)", level="warning")


def _cabe_no_teto_geral(tokens: int, db: Session) -> bool:
    """O Estalo inteiro ainda pode gastar hoje? Avisa no Sentry ao cruzar
    80% e 100%, pra dar tempo de aumentar o teto (ou achar o abuso)."""
    teto = settings.TETO_DIARIO_TOKENS
    if teto <= 0:
        return True
    antes = _gasto_de_todos_hoje(db)
    depois = antes + tokens
    _avisar_80_por_cento(antes, depois, teto)
    if depois > teto:
        print(f"[cota] teto geral do dia atingido: {depois}/{teto}")
        sentry_sdk.capture_message("IA: teto diário de todos atingido, pedidos recusados", level="error")
        return False
    return True


def check_and_consume_tokens(user_id: int, estimated_tokens: int, db: Session) -> bool:
    """Se o usuário ainda tem cota hoje, já debita estimated_tokens e
    retorna True. Se não tem, retorna False SEM debitar nada -- a chamada
    que motivou a estimativa não deve ser feita (ver ai.py/_chamar_ia).
    Vale também o teto do dia somando todas as contas. Todo gasto de IA
    passa por aqui, então é aqui que a falta de email confirmado barra
    (EmailNaoConfirmadoError).
    """
    # Import aqui dentro: aquele módulo usa ai.py, que usa este.
    from app.services import email_confirmado
    email_confirmado.exigir(user_id, db)

    reset_quotas_if_needed(user_id, db)
    if not _cabe_no_teto_geral(estimated_tokens, db):
        return False
    # Confere e debita num comando só: lendo antes e gravando depois, vários
    # pedidos ao mesmo tempo passariam todos com o mesmo saldo.
    debitou = (
        db.query(UserQuota)
        .filter(
            UserQuota.user_id == user_id,
            UserQuota.daily_tokens_consumed + estimated_tokens <= UserQuota.daily_limit,
        )
        .update(
            {UserQuota.daily_tokens_consumed: UserQuota.daily_tokens_consumed + estimated_tokens},
            synchronize_session=False,
        )
    )
    db.commit()
    return bool(debitou)


def acertar_consumo(user_id: int, estimado: int, real: int, db: Session) -> None:
    """Troca a estimativa já debitada pelo consumo real. Nunca lança: a
    resposta da IA já existe, e perder o acerto é melhor que perdê-la.

    Pode passar do limite: só dá pra saber o tamanho da resposta depois
    dela, então a última do dia estoura um pouco e a próxima é recusada.
    """
    diferenca = real - estimado
    if real <= 0 or diferenca == 0:
        return
    try:
        novo = UserQuota.daily_tokens_consumed + diferenca
        # last_reset_date: se o dia virou durante a chamada, o débito era
        # de ontem e não há o que acertar no contador novo.
        with db.begin_nested():
            db.query(UserQuota).filter(
                UserQuota.user_id == user_id, UserQuota.last_reset_date == fuso.hoje_da_cota(),
            ).update({UserQuota.daily_tokens_consumed: case((novo < 0, 0), else_=novo)}, synchronize_session=False)
        db.commit()
        teto = settings.TETO_DIARIO_TOKENS
        if teto > 0 and diferenca > 0:
            depois = _gasto_de_todos_hoje(db)
            _avisar_80_por_cento(depois - diferenca, depois, teto)
    except Exception as e:   # noqa: BLE001
        print(f"[cota] não acertou o consumo de {user_id}: {e!r}")
        sentry_sdk.capture_exception(e)
