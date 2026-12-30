"""POST /tutor/voz -- a explicação do tutor em MP3 (ver services/tutor_voz.py)."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.erros_ia import erro_http_de_ia
from app.dependencies import get_current_user_id
from app.services.ai import IAError
from app.services.tutor_voz import voz_do_tutor

router = APIRouter(prefix="/tutor", tags=["tutor"])


class PedidoVoz(BaseModel):
    # O texto já como o app mostra (sem markdown), um bloco por linha.
    texto: str = Field(min_length=1, max_length=8000)
    # O app pede o começo assim que o texto aparece, antes do toque.
    antecipada: bool = False
    # A voz que gravou a parte anterior da mesma explicação, pra continuar nela.
    voz: Literal["gemini", "openai"] | None = None


@router.post("/voz", response_class=Response,
             responses={200: {"content": {"audio/mpeg": {}}}})
def voz(pedido: PedidoVoz, db: Session = Depends(get_db), user_id: int = Depends(get_current_user_id)):
    try:
        gravada = voz_do_tutor(pedido.texto, user_id, db, antecipada=pedido.antecipada, voz=pedido.voz)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except IAError as e:
        raise erro_http_de_ia(e, "tutor_voz")
    if gravada is None:                    # não antecipou: o toque gera
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    mp3, marcas = gravada
    # Mesmo texto, mesmo áudio: o aparelho pode guardar.
    cabecalhos = {"Cache-Control": "private, max-age=2592000"}
    if marcas:
        # Onde cada parágrafo (cada linha do texto) e cada frase começa, em
        # segundos.
        cabecalhos["X-Marcas"] = ",".join(f"{m:g}" for m in marcas["p"])
        if marcas.get("f"):
            cabecalhos["X-Frases"] = ",".join(f"{m:g}" for m in marcas["f"])
        if marcas.get("v"):
            cabecalhos["X-Voz"] = marcas["v"]
    return Response(mp3, media_type="audio/mpeg", headers=cabecalhos)
