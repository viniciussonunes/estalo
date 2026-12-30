"""
Medição de uso de IA por pessoa e por recurso (ver models/uso_ia.py).

Quem chama a IA informa o RECURSO (ex.: "tutor_texto", "podcast_voz") e,
depois que o provedor respondeu, `registrar()` soma tokens, segundos de
áudio e custo estimado na linha do dia.

Medir nunca pode atrapalhar quem estuda: qualquer falha aqui (tabela que
ainda não existe em produção, banco ocupado) vira um aviso no log e no
Sentry, e a resposta da IA segue normalmente. A gravação acontece num
SAVEPOINT da própria sessão da request, então um erro aqui não desfaz o
que a request já tinha feito.
"""
from contextvars import ContextVar

import sentry_sdk
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core import fuso
from app.models.uso_ia import UsoIA

# Recursos conhecidos (o painel agrupa por eles). Nome curto, estável:
# vira chave no banco.
RECURSOS = {
    "cards_pdf": "Gerar cards de texto/PDF",
    "quiz": "Gerar alternativas do quiz",
    "explicacoes_cards": "Explicações dos cards (Revelar)",
    "tutor_texto": "Tutor: explicação",
    "tutor_conceito": "Tutor: conceito breve",
    "tutor_feedback": "Tutor: análise de feedback",
    "por_que_errei": "Por que errei?",
    "tutor_voz": "Tutor: voz",
    "tutor_voz_antecipada": "Tutor: começo da voz, antes do toque",
    "podcast_roteiro": "Podcast: roteiro",
    "podcast_voz": "Podcast: voz",
    "vocab_gerar": "Vocabulário: gerar cards",
    "vocab_pagina": "Vocabulário: analisar página",
    "vocab_toque": "Vocabulário: toque na palavra",
    "vocab_conferir": "Vocabulário: conferir escrita",
    "dicionario_traducao": "Dicionário: traduzir frases",
    "outro": "Outro",
}

# Como o painel junta os recursos. O resto vira "Outro".
_GRUPOS = {
    "Criar cards": ("cards_pdf",),
    "Quiz e explicações": ("quiz", "explicacoes_cards"),
    "Tutor: texto": ("tutor_texto", "tutor_conceito", "tutor_feedback", "por_que_errei"),
    "Tutor: voz": ("tutor_voz",),
    "Tutor: voz antecipada": ("tutor_voz_antecipada",),
    "Podcast: roteiro": ("podcast_roteiro",),
    "Podcast: voz": ("podcast_voz",),
    "Inglês": ("vocab_gerar", "vocab_pagina", "vocab_toque", "vocab_conferir", "dicionario_traducao"),
}
_GRUPO_DE = {r: grupo for grupo, recursos in _GRUPOS.items() for r in recursos}


def grupo_de(recurso: str) -> str:
    return _GRUPO_DE.get(recurso, "Outro")


# Preço de TABELA do plano pago, em US$ por 1 milhão de tokens:
# (entrada de texto, saída de texto, saída de áudio). Consultado em
# 26/12/2026 (fontes em docs/custos). A voz da Gemini usa o preço que vale
# a partir de 01/01/2027. Modelo fora da lista: custo 0 e um aviso no log.
PRECOS = {
    "gemini-2.5-flash": (0.30, 2.50, 0.0),
    "gemini-2.5-flash-lite": (0.10, 0.40, 0.0),
    "gemini-1.5-flash": (0.075, 0.30, 0.0),
    "gpt-4o-mini": (0.15, 0.60, 0.0),
    "gemini-3.8-flash-tts": (0.50, 0.0, 18.0),
    "gemini-2.5-flash-preview-tts": (0.50, 0.0, 10.0),
    "gemini-2.5-pro-preview-tts": (1.00, 0.0, 20.0),
    "gpt-4o-mini-tts": (0.60, 0.0, 12.0),
}
TOKENS_AUDIO_POR_SEGUNDO = 25   # regra do Google; bate com o medido no podcast

# Quem respondeu a última chamada de texto, com os tokens que o provedor
# informou. A chamada HTTP e o _chamar_ia rodam no mesmo contexto, então
# não precisa mudar o que as funções "raw" devolvem.
ultimo_consumo: ContextVar[dict | None] = ContextVar("ultimo_consumo", default=None)


def inteiro(valor) -> int:
    """Contagem de tokens vinda do provedor, ou 0 se vier faltando ou em
    formato estranho: ler o consumo nunca pode quebrar a resposta da IA."""
    try:
        return max(0, int(valor or 0))
    except (TypeError, ValueError):
        return 0


def custo_estimado(modelo: str, entrada: int = 0, saida: int = 0, segundos_audio: float = 0.0) -> float:
    preco = PRECOS.get(modelo)
    if preco is None:
        print(f"[uso] modelo sem preço na tabela: {modelo}")
        return 0.0
    p_in, p_out, p_audio = preco
    tokens_audio = segundos_audio * TOKENS_AUDIO_POR_SEGUNDO
    return (entrada * p_in + saida * p_out + tokens_audio * p_audio) / 1_000_000


def registrar(
    db: Session,
    user_id: int | None,
    recurso: str,
    provedor: str,
    modelo: str,
    entrada: int = 0,
    saida: int = 0,
    segundos_audio: float = 0.0,
) -> None:
    """Soma uma chamada na linha do dia. Nunca lança exceção."""
    if not user_id or db is None:
        return
    if recurso not in RECURSOS:
        recurso = "outro"
    try:
        custo = custo_estimado(modelo, entrada, saida, segundos_audio)
        chave = dict(user_id=user_id, dia=fuso.hoje_da_cota(), recurso=recurso,
                     provedor=provedor, modelo=modelo)
        somas = {
            UsoIA.chamadas: UsoIA.chamadas + 1,
            UsoIA.tokens_entrada: UsoIA.tokens_entrada + int(entrada),
            UsoIA.tokens_saida: UsoIA.tokens_saida + int(saida),
            UsoIA.segundos_audio: UsoIA.segundos_audio + float(segundos_audio),
            UsoIA.custo_usd: UsoIA.custo_usd + custo,
        }
        for _ in range(2):
            try:
                with db.begin_nested():
                    # Soma direto no banco (col = col + x): duas requests ao
                    # mesmo tempo não perdem uma à outra.
                    atualizadas = db.query(UsoIA).filter_by(**chave).update(somas, synchronize_session=False)
                    if not atualizadas:
                        db.add(UsoIA(**chave, chamadas=1, tokens_entrada=int(entrada), tokens_saida=int(saida),
                                     segundos_audio=float(segundos_audio), custo_usd=custo))
                db.commit()
                return
            except IntegrityError:
                continue   # outra request criou a linha no meio: soma nela
    except Exception as e:   # noqa: BLE001 -- medir nunca derruba a request
        print(f"[uso] não registrou {recurso}/{modelo} de {user_id}: {e!r}")
        sentry_sdk.capture_exception(e)
