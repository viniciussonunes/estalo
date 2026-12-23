"""
Voz do tutor: a explicação do tutor lida em voz alta pela voz "nova" da
OpenAI (a Beatriz do podcast), escolhida pelo usuário ouvindo amostras do
mesmo texto (2026-12-22, docs/prototipos-tutor-voz). A voz do aparelho,
que veio antes, soava robótica no Android dele.

O áudio é guardado no Blob privado pelo HASH do texto: a mesma explicação
(o tutor guarda a dele por card) só é gerada uma vez, e reouvir não gasta
cota nem chama a OpenAI. Não precisa de tabela: o caminho do arquivo é a
chave. Medido: ~27 s de áudio por explicação, ~4,5 s pra gerar, ~US$0,007.

Sem OpenAI, sem cota ou com a OpenAI fora, o app cai na voz do aparelho.
"""
import hashlib

import httpx
import sentry_sdk
from sqlalchemy.orm import Session

from app.core.config import settings
from app.services import audio_storage
from app.services.ai import QuotaExceededError
from app.services.quota_service import check_and_consume_tokens
from app.services.tts import (
    CHARS_POR_SEGUNDO, OPENAI_TTS_MODELO, OPENAI_TTS_URL, TOKENS_AUDIO_POR_SEGUNDO, TTSError,
)

VOZ = "nova"
INSTRUCOES = (
    "Fale em português do Brasil, com sotaque brasileiro natural. Você é um professor explicando "
    "um conceito para um aluno, com tom claro, próximo e acolhedor, em ritmo natural de conversa, "
    "sem pressa e sem arrastar. Pronuncie termos técnicos em inglês como um profissional brasileiro da área."
)
# Mudou a voz ou a instrução? Sobe a versão: os áudios antigos deixam de
# ser achados e cada explicação é gerada de novo na voz nova.
VERSAO = 1
# Explicação do tutor tem ~500-1500 caracteres. O teto segura a conta
# (e o tempo de geração dentro dos 60 s da função) se vier algo enorme.
LIMITE_CHARS = 4000


def _caminho(texto: str) -> str:
    chave = hashlib.sha256(texto.encode("utf-8")).hexdigest()
    return f"tutor-voz/v{VERSAO}-{VOZ}/{chave}.mp3"


def _guardado(caminho: str) -> bytes | None:
    if not audio_storage.blob_disponivel():
        return None
    try:
        from vercel.blob.sync import BlobNotFoundError, get_blob
    except ImportError:
        return None
    try:
        g = get_blob(caminho, access="private")
        corpo = g.body if isinstance(g.body, (bytes, bytearray)) else g.body.read()
        return bytes(corpo)
    except BlobNotFoundError:
        return None                        # primeira vez desta explicação: normal
    except Exception as e:                 # Blob fora: gera de novo, não derruba
        sentry_sdk.capture_exception(e)
        print(f"[tutor_voz] não leu {caminho}: {e!r}")
        return None


def _gerar(texto: str) -> bytes:
    if not settings.OPENAI_API_KEY:
        raise TTSError("Voz da OpenAI não configurada")
    try:
        resp = httpx.post(
            OPENAI_TTS_URL,
            json={"model": OPENAI_TTS_MODELO, "voice": VOZ, "input": texto,
                  "instructions": INSTRUCOES, "response_format": "mp3"},
            headers={"Authorization": f"Bearer {settings.OPENAI_API_KEY}"},
            timeout=45,
        )
    except httpx.RequestError as e:
        raise TTSError(f"Falha ao conectar no TTS da OpenAI: {e}") from e
    if resp.status_code >= 400:
        raise TTSError(f"OpenAI TTS recusou ({resp.status_code}): {resp.text[:200]}")
    return resp.content


def normalizar(texto: str) -> str:
    """Mesmo texto, mesmo arquivo: espaços e linhas em branco não contam."""
    blocos = [" ".join(b.split()) for b in str(texto or "").split("\n")]
    return "\n".join(b for b in blocos if b)


def voz_do_tutor(texto: str, user_id: int, db: Session) -> bytes:
    """MP3 da explicação. Pode lançar TTSError ou QuotaExceededError."""
    texto = normalizar(texto)[:LIMITE_CHARS]
    if not texto:
        raise ValueError("Texto vazio")
    caminho = _caminho(texto)
    guardado = _guardado(caminho)
    if guardado:
        return guardado
    # Debita antes de gerar, igual ao podcast; só a primeira vez paga.
    tokens = int(len(texto) / CHARS_POR_SEGUNDO * TOKENS_AUDIO_POR_SEGUNDO) + 1
    if not check_and_consume_tokens(user_id, tokens, db):
        raise QuotaExceededError("Limite diário de uso da IA atingido. Tente novamente amanhã.")
    mp3 = _gerar(texto)
    audio_storage.guardar(caminho, mp3)
    return mp3
