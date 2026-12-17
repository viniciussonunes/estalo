from datetime import datetime
from pydantic import BaseModel


class DeckCreate(BaseModel):
    title: str
    description: str | None = None
    folder_id: int | None = None


class DeckUpdate(BaseModel):
    title: str | None = None
    description: str | None = None
    folder_id: int | None = None


class DeckMove(BaseModel):
    """Payload de /decks/{id}/move. Diferente de DeckUpdate: folder_id aqui é
    sempre aplicado (inclusive None, pra mover o deck de volta pra raiz) —
    em DeckUpdate um None é ambíguo com "campo não enviado"."""
    folder_id: int | None


class DeckOut(BaseModel):
    id: int
    title: str
    description: str | None
    folder_id: int | None
    created_at: datetime
    total_cards: int = 0
    memorization_pct: float = 0.0   # 0–100; fases: 0=Novo, 50=Validando, 100=Dominado
    formato: str = "padrao"          # "padrao" | "vocabulario"
    tem_pagina: bool = False         # deck feito de uma página de livro (tela "Ler a página")

    model_config = {"from_attributes": True}
