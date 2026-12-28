from pydantic import BaseModel, Field


class AdminUserOut(BaseModel):
    user_id: int
    email: str
    daily_tokens_consumed: int
    daily_limit: int


class UpdateLimitRequest(BaseModel):
    daily_limit: int = Field(..., ge=0)


class UsoLinha(BaseModel):
    chave: str          # recurso, modelo ou id da pessoa
    nome: str           # rótulo pra mostrar
    chamadas: int
    tokens_entrada: int
    tokens_saida: int
    segundos_audio: float
    custo_usd: float


class UsoDia(BaseModel):
    dia: str
    custo_usd: float


class UsoResumo(BaseModel):
    periodo: str
    de: str
    ate: str
    medindo_desde: str | None        # primeiro dia com alguma medição
    dolar_em_reais: float
    pessoa: str | None               # email, quando o pedido é de uma pessoa só
    pessoas_ativas: int              # sempre de todos
    chamadas: int
    custo_total_usd: float           # da pessoa, se houver filtro
    custo_de_todos_usd: float
    custo_medio_por_pessoa_usd: float
    previsao_do_mes_usd: float | None
    por_dia: list[UsoDia]
    por_recurso: list[UsoLinha]
    por_grupo: list[UsoLinha]        # recursos juntados, pra tela
    por_modelo: list[UsoLinha]
    por_pessoa: list[UsoLinha]       # sempre de todos
