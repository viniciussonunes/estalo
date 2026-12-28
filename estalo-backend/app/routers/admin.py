"""
Endpoints administrativos: gestão de cota de tokens de IA por usuário.

Protegidos por require_admin (app/dependencies.py) -- não é só "logado",
é especificamente quem está em settings.ADMIN_EMAILS. Ver o comentário lá
sobre por que "protegido por autenticação" sozinho não seria suficiente
pra uma rota que lista e altera dados de TODOS os usuários.
"""
from calendar import monthrange
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core import fuso
from app.core.config import settings
from app.core.database import get_db
from app.dependencies import require_admin
from app.models import User
from app.models.user_quota import DEFAULT_DAILY_LIMIT, UserQuota
from app.models.uso_ia import UsoIA
from app.schemas.admin import AdminUserOut, UpdateLimitRequest, UsoDia, UsoLinha, UsoResumo
from app.services.uso import RECURSOS, grupo_de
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


def _limites(periodo: str, hoje: date) -> tuple[date, date]:
    if periodo == "7dias":
        return hoje - timedelta(days=6), hoje
    inicio = hoje.replace(day=1)
    if periodo == "mes":
        return inicio, hoje
    fim = inicio - timedelta(days=1)
    return fim.replace(day=1), fim


# Com um ou dois dias medidos, um único podcast viraria uma previsão absurda.
MINIMO_DE_DIAS_PRA_PREVER = 3


@router.get("/uso", response_model=UsoResumo)
def uso_de_ia(
    periodo: Literal["7dias", "mes", "mes_passado"] = "mes",
    pessoa: int | None = None,
    pessoas: int = Query(50, ge=1, le=1000),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Quanto de IA o Estalo gastou no período: por dia, por recurso, por
    modelo e por pessoa (as `pessoas` que mais gastaram). Com `pessoa`,
    tudo é só dela, menos a lista de pessoas e o total de todos. Custo =
    preço de tabela do plano pago (ver services/uso.py)."""
    hoje = fuso.hoje_da_cota()
    de, ate = _limites(periodo, hoje)
    somas = (
        func.coalesce(func.sum(UsoIA.chamadas), 0),
        func.coalesce(func.sum(UsoIA.tokens_entrada), 0),
        func.coalesce(func.sum(UsoIA.tokens_saida), 0),
        func.coalesce(func.sum(UsoIA.segundos_audio), 0.0),
        func.coalesce(func.sum(UsoIA.custo_usd), 0.0),
    )
    de_todos = (UsoIA.dia >= de, UsoIA.dia <= ate)
    filtro = de_todos if pessoa is None else (*de_todos, UsoIA.user_id == pessoa)

    def linhas(coluna, nome_de, onde, limite=None):
        q = (db.query(coluna, *somas).filter(*onde).group_by(coluna)
             .order_by(func.sum(UsoIA.custo_usd).desc(), coluna))
        if limite:
            q = q.limit(limite)
        return [
            UsoLinha(chave=str(chave), nome=nome_de(chave), chamadas=int(c), tokens_entrada=int(e),
                     tokens_saida=int(s), segundos_audio=round(float(a), 1), custo_usd=round(float(v), 6))
            for chave, c, e, s, a, v in q.all()
        ]

    por_pessoa = linhas(UsoIA.user_id, str, de_todos, pessoas)
    ids = {int(p.chave) for p in por_pessoa} | ({pessoa} if pessoa is not None else set())
    emails = dict(db.query(User.id, User.email).filter(User.id.in_(ids)).all())
    for p in por_pessoa:
        p.nome = emails.get(int(p.chave), p.chave)

    chamadas, _, _, _, total = db.query(*somas).filter(*filtro).one()
    total = float(total)
    ativas, total_de_todos = db.query(
        func.count(func.distinct(UsoIA.user_id)), func.coalesce(func.sum(UsoIA.custo_usd), 0.0),
    ).filter(*de_todos).one()

    # Dia anterior à medição não é "gasto zero", é desconhecido: fica fora
    # do gráfico e da média.
    desde = db.query(func.min(UsoIA.dia)).scalar()
    primeiro = max(de, desde) if desde else None
    gasto_no_dia = dict(
        db.query(UsoIA.dia, func.sum(UsoIA.custo_usd)).filter(*filtro).group_by(UsoIA.dia).all())
    n_dias = max(0, (ate - primeiro).days + 1) if primeiro else 0
    por_dia = [
        UsoDia(dia=d.isoformat(), custo_usd=round(float(gasto_no_dia.get(d, 0.0)), 6))
        for d in (primeiro + timedelta(days=i) for i in range(n_dias))
    ]
    previsao = None
    if periodo == "mes" and n_dias >= MINIMO_DE_DIAS_PRA_PREVER:
        previsao = round(total / n_dias * monthrange(hoje.year, hoje.month)[1], 6)

    return UsoResumo(
        periodo=periodo, de=de.isoformat(), ate=ate.isoformat(), medindo_desde=desde.isoformat() if desde else None,
        dolar_em_reais=settings.DOLAR_EM_REAIS,
        pessoa=emails.get(pessoa, str(pessoa)) if pessoa is not None else None,
        pessoas_ativas=ativas, chamadas=int(chamadas),
        custo_total_usd=round(total, 6),
        custo_de_todos_usd=round(float(total_de_todos), 6),
        custo_medio_por_pessoa_usd=round(float(total_de_todos) / ativas, 6) if ativas else 0.0,
        previsao_do_mes_usd=previsao,
        por_dia=por_dia,
        por_recurso=linhas(UsoIA.recurso, lambda r: RECURSOS.get(r, r), filtro),
        por_grupo=_juntar_grupos(linhas(UsoIA.recurso, grupo_de, filtro)),
        por_modelo=linhas(UsoIA.modelo, str, filtro),
        por_pessoa=por_pessoa,
    )


def _juntar_grupos(linhas: list[UsoLinha]) -> list[UsoLinha]:
    grupos: dict[str, UsoLinha] = {}
    for l in linhas:
        g = grupos.get(l.nome)
        if g is None:
            grupos[l.nome] = l.model_copy(update={"chave": l.nome})
            continue
        g.chamadas += l.chamadas
        g.tokens_entrada += l.tokens_entrada
        g.tokens_saida += l.tokens_saida
        g.segundos_audio = round(g.segundos_audio + l.segundos_audio, 1)
        g.custo_usd = round(g.custo_usd + l.custo_usd, 6)
    return sorted(grupos.values(), key=lambda g: (-g.custo_usd, g.nome))
