"""
Voz do tutor: a explicação do tutor lida em voz alta, do mesmo jeito que
o podcast grava a Beatriz: voz Kore da Gemini primeiro (o Estalo roda no
plano gratuito dela) e, se a Gemini recusar ou cair, a voz "nova" da
OpenAI, que o usuário escolheu como par da Kore ouvindo amostras
(2026-12-22, docs/prototipos-tutor-voz). A voz do aparelho, que veio
antes, soava robótica no Android dele.

O áudio é guardado no Blob privado pelo HASH do texto: a mesma explicação
(o tutor guarda a dele por card) só é gerada uma vez, e reouvir não gasta
cota nem chama provedor nenhum. Como no podcast, quem gravou primeiro fica:
uma explicação gravada pela reserva continua na "nova". Não precisa de
tabela: o caminho do arquivo é a chave.

Medido na OpenAI: ~27 s de áudio por explicação, ~4,5 s pra gerar. A
Gemini gera a ~3,3x o tempo real, então a explicação é picada em trechos
(entre parágrafos) gravados ao mesmo tempo.

Sem nenhum provedor, sem cota ou com os dois fora, o app cai na voz do
aparelho.
"""
import hashlib
import re
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import sentry_sdk
from sqlalchemy.orm import Session

from app.core.config import settings
from app.services import audio_storage
from app.services.ai import QuotaExceededError
from app.services.quota_service import check_and_consume_tokens
from app.services.tts import (
    CHARS_POR_SEGUNDO, OPENAI_TTS_MODELO, OPENAI_TTS_URL, TOKENS_AUDIO_POR_SEGUNDO, TTS_MODELOS,
    VOZ_MULHER, VOZES_OPENAI, TTSError, _chamar_modelo, silencio,
)

LOCUTORA = "Beatriz"
VOZ_GEMINI = VOZ_MULHER                 # Kore, a Beatriz do podcast
VOZ = VOZES_OPENAI[VOZ_MULHER]          # "nova", o par dela na OpenAI
INSTRUCOES = (
    "Fale em português do Brasil, com sotaque brasileiro natural. Você é um professor explicando "
    "um conceito para um aluno, com tom claro, próximo e acolhedor, em ritmo natural de conversa, "
    "sem pressa e sem arrastar. Pronuncie termos técnicos em inglês como um profissional brasileiro da área."
)
# Mudou a voz ou a instrução? Sobe a versão: os áudios antigos deixam de
# ser achados e cada explicação é gerada de novo na voz nova.
# v1 = só a OpenAI (2026-12-23); v2 = Gemini primeiro, igual ao podcast.
VERSAO = 2
# Explicação do tutor tem ~500-1500 caracteres. O teto segura a conta
# (e o tempo de geração dentro dos 60 s da função) se vier algo enorme.
LIMITE_CHARS = 4000
# Trecho de uma chamada da Gemini: ~45 s de fala (a ~3,3x, ~14 s pra gerar).
CHARS_POR_TRECHO = int(45 * CHARS_POR_SEGUNDO)
TRECHOS_AO_MESMO_TEMPO = 3
PAUSA_ENTRE_TRECHOS_S = 0.35
# Tempo da função é 60 s: a Gemini tem até PRAZO_GEMINI_S, e o que sobra
# fica pra reserva (a OpenAI grava uma explicação em ~5-15 s).
PRAZO_GEMINI_S = 35
PRAZO_OPENAI_S = 20


def _caminho(texto: str) -> str:
    chave = hashlib.sha256(texto.encode("utf-8")).hexdigest()
    return f"tutor-voz/v{VERSAO}/{chave}.mp3"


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


def trechos(texto: str) -> list[str]:
    """Pica a explicação em trechos de até CHARS_POR_TRECHO, cortando entre
    parágrafos e, num parágrafo grande demais, entre frases."""
    pedacos: list[str] = []
    for paragrafo in texto.split("\n"):
        if len(paragrafo) <= CHARS_POR_TRECHO:
            pedacos.append(paragrafo)
        else:
            pedacos += re.split(r"(?<=[.!?…])\s+", paragrafo)
    saida: list[str] = []
    for p in pedacos:
        if saida and len(saida[-1]) + 1 + len(p) <= CHARS_POR_TRECHO:
            saida[-1] += "\n" + p
        else:
            saida.append(p)
    return [t for t in saida if t.strip()]


def _trecho_gemini(trecho: str, prazo: float) -> tuple[bytes, int]:
    """Um trecho pela Gemini, percorrendo os modelos como o podcast faz."""
    erros = []
    for modelo, formato in TTS_MODELOS:
        restante = prazo - time.monotonic()
        if restante < 5:
            break
        try:
            return _chamar_modelo([(LOCUTORA, trecho)], {LOCUTORA: VOZ_GEMINI},
                                  modelo, formato, int(restante))
        except TTSError as e:
            erros.append(str(e))
            print(f"[tutor_voz] modelo={modelo} erro={e!r}")
    raise TTSError("Gemini sem voz agora. " + " | ".join(erros))


def _gemini(texto: str) -> bytes:
    if not settings.GEMINI_API_KEY:
        raise TTSError("Voz da Gemini não configurada")
    partes = trechos(texto)
    prazo = time.monotonic() + PRAZO_GEMINI_S
    with ThreadPoolExecutor(max_workers=min(TRECHOS_AO_MESMO_TEMPO, len(partes))) as ex:
        gravados = list(ex.map(lambda t: _trecho_gemini(t, prazo), partes))
    taxas = {taxa for _, taxa in gravados}
    if len(taxas) != 1:
        # Trechos caíram em modelos com taxas diferentes: emendar tocaria
        # um deles na velocidade errada. Melhor a reserva.
        raise TTSError(f"Trechos com taxas diferentes: {sorted(taxas)}")
    taxa = taxas.pop()
    pcm = silencio(PAUSA_ENTRE_TRECHOS_S, taxa).join(p for p, _ in gravados)
    return audio_storage.codificar_mp3(pcm, taxa)


def _openai(texto: str) -> bytes:
    if not settings.OPENAI_API_KEY:
        raise TTSError("Voz da OpenAI não configurada")
    try:
        resp = httpx.post(
            OPENAI_TTS_URL,
            json={"model": OPENAI_TTS_MODELO, "voice": VOZ, "input": texto,
                  "instructions": INSTRUCOES, "response_format": "mp3"},
            headers={"Authorization": f"Bearer {settings.OPENAI_API_KEY}"},
            timeout=PRAZO_OPENAI_S,
        )
    except httpx.RequestError as e:
        raise TTSError(f"Falha ao conectar no TTS da OpenAI: {e}") from e
    if resp.status_code >= 400:
        raise TTSError(f"OpenAI TTS recusou ({resp.status_code}): {resp.text[:200]}")
    return resp.content


def _gerar(texto: str) -> bytes:
    """Gemini (Kore) primeiro; se ela falhar, a explicação INTEIRA vai pra
    OpenAI (nova) -- nunca mistura as duas vozes no mesmo áudio."""
    try:
        return _gemini(texto)
    except TTSError as e:
        print(f"[tutor_voz] gemini falhou, indo pra reserva: {e!r}")
        try:
            return _openai(texto)
        except TTSError as e2:
            sentry_sdk.capture_message(f"tutor_voz: sem voz -- {e} | {e2}", level="error")
            raise TTSError(f"Sem voz agora. {e} | {e2}") from e2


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
