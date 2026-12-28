"""
Endpoints administrativos: gestão de cota de tokens de IA por usuário.

Protegidos por require_admin (app/dependencies.py) -- não é só "logado",
é especificamente quem está em settings.ADMIN_EMAILS. Ver o comentário lá
sobre por que "protegido por autenticação" sozinho não seria suficiente
pra uma rota que lista e altera dados de TODOS os usuários.
"""
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core import fuso

from app.core.database import get_db
from app.dependencies import require_admin
from app.models import User
from app.models.user_quota import DEFAULT_DAILY_LIMIT, UserQuota
from app.models.uso_ia import UsoIA
from app.schemas.admin import AdminUserOut, UpdateLimitRequest, UsoLinha, UsoResumo
from app.services.uso import RECURSOS
from app.services.quota_service import reset_quotas_if_needed

router = APIRouter(prefix="/admin", tags=["Admin"])


@router.get("/users", response_model=list[AdminUserOut])
def listar_usuarios(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Lista todos os usuários com consumo/limite de tokens de IA.

    LEFT JOIN com user_quotas: um usuário que nunca chamou IA ainda não
    tem linha lá (só é criada no primeiro uso, ver quota_service) -- aqui
    ele aparece com os defaults (0 consumido, limite padrão), sem forçar
    a criação da linha só por causa desta listagem.
    """
    linhas = (
        db.query(User, UserQuota)
        .outerjoin(UserQuota, UserQuota.user_id == User.id)
        .order_by(User.id)
        .all()
    )
    return [
        AdminUserOut(
            user_id=user.id,
            email=user.email,
            daily_tokens_consumed=quota.daily_tokens_consumed if quota else 0,
            daily_limit=quota.daily_limit if quota else DEFAULT_DAILY_LIMIT,
        )
        for user, quota in linhas
    ]


@router.patch("/users/{user_id}/limit", response_model=AdminUserOut)
def atualizar_limite(
    user_id: int,
    dados: UpdateLimitRequest,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Atualiza o limite diário de tokens de um usuário específico.

    Reaproveita reset_quotas_if_needed (quota_service) pra criar a linha
    de cota se ainda não existir, em vez de duplicar essa lógica de
    get-or-create aqui.
    """
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuário não encontrado")

    quota = reset_quotas_if_needed(user_id, db)
    quota.daily_limit = dados.daily_limit
    db.commit()

    return AdminUserOut(
        user_id=user.id,
        email=user.email,
        daily_tokens_consumed=quota.daily_tokens_consumed,
        daily_limit=quota.daily_limit,
    )


@router.get("/uso", response_model=UsoResumo)
def uso_de_ia(
    dias: int = Query(30, ge=1, le=366),
    pessoas: int = Query(50, ge=1, le=1000),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Quanto de IA o Estalo gastou nos últimos `dias`: por recurso, por
    modelo e por pessoa (as `pessoas` que mais gastaram). É a fonte dos
    números reais da planilha de custo (docs/custos). Custo = preço de
    tabela do plano pago (ver services/uso.py)."""
    ate = fuso.hoje_da_cota()
    de = ate - timedelta(days=dias - 1)
    somas = (
        func.coalesce(func.sum(UsoIA.chamadas), 0),
        func.coalesce(func.sum(UsoIA.tokens_entrada), 0),
        func.coalesce(func.sum(UsoIA.tokens_saida), 0),
        func.coalesce(func.sum(UsoIA.segundos_audio), 0.0),
        func.coalesce(func.sum(UsoIA.custo_usd), 0.0),
    )
    no_periodo = (UsoIA.dia >= de, UsoIA.dia <= ate)

    def linhas(coluna, nome_de, limite=None):
        q = (db.query(coluna, *somas).filter(*no_periodo).group_by(coluna)
             .order_by(func.sum(UsoIA.custo_usd).desc(), coluna))
        if limite:
            q = q.limit(limite)
        return [
            UsoLinha(chave=str(chave), nome=nome_de(chave), chamadas=int(c), tokens_entrada=int(e),
                     tokens_saida=int(s), segundos_audio=round(float(a), 1), custo_usd=round(float(v), 6))
            for chave, c, e, s, a, v in q.all()
        ]

    por_pessoa = linhas(UsoIA.user_id, str, pessoas)
    emails = dict(db.query(User.id, User.email).filter(User.id.in_([int(p.chave) for p in por_pessoa])).all())
    for p in por_pessoa:
        p.nome = emails.get(int(p.chave), p.chave)

    chamadas, _, _, _, total = db.query(*somas).filter(*no_periodo).one()
    ativas = db.query(func.count(func.distinct(UsoIA.user_id))).filter(*no_periodo).scalar() or 0
    return UsoResumo(
        de=de.isoformat(), ate=ate.isoformat(), pessoas_ativas=ativas, chamadas=int(chamadas),
        custo_total_usd=round(float(total), 6),
        custo_medio_por_pessoa_usd=round(float(total) / ativas, 6) if ativas else 0.0,
        por_recurso=linhas(UsoIA.recurso, lambda r: RECURSOS.get(r, r)),
        por_modelo=linhas(UsoIA.modelo, str),
        por_pessoa=por_pessoa,
    )
