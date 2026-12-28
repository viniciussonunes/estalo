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


class UsoResumo(BaseModel):
    de: str
    ate: str
    pessoas_ativas: int
    chamadas: int
    custo_total_usd: float
    custo_medio_por_pessoa_usd: float
    por_recurso: list[UsoLinha]
    por_modelo: list[UsoLinha]
    por_pessoa: list[UsoLinha]
