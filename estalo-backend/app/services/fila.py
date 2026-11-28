"""
Fila de trabalho em segundo plano (Upstash QStash).

--- Por que uma fila externa ---
Na Vercel a função morre junto com a resposta e vive no máximo 60s
(vercel.json). Gravar um episódio leva minutos. Até 28/11/2026 era o
celular que conduzia, um pedido por bloco -- e apagar a tela congelava a
página e parava tudo. A QStash guarda o "próximo passo" e chama o
servidor de volta, quantas vezes for preciso, com ou sem atraso. Cada
chamada faz UM passo (escrever o roteiro ou gravar um bloco), cabe nos
60s, e agenda o seguinte.

--- Por que o atraso é nosso, e não o "retry" da QStash ---
O 429 do Google (limite por minuto) não é falha: é "volte daqui a pouco".
Em vez de responder erro e deixar a QStash tentar no ritmo dela, o passo
responde 200 e se reagenda com atraso crescente (ver ATRASOS_S em
routers/audio.py). Fica explícito quantas vezes e por quanto tempo
insistimos -- e quando desistir, com uma frase pra quem estuda. O retry
da QStash sobra pro inesperado (a função caiu no meio).

--- Sem credencial, sem fila ---
Em dev e nos testes as variáveis não existem: `disponivel()` diz não e o
app conduz a gravação como antes. Na Vercel elas vêm da integração da
Upstash (QSTASH_TOKEN e as duas chaves de assinatura).
"""
import os

import sentry_sdk

# Endereço público do backend -- a QStash precisa de uma URL de verdade
# pra chamar de volta. Não dá pra tirar do request: atrás do proxy da
# Vercel ele chega como http, e o domínio de produção é o alias, não o
# endereço do deploy.
URL_PADRAO = "https://estalo-api.vercel.app"
CAMINHO_PASSO = "/interno/audio/passo"

# Tentativas da própria QStash quando a função quebra (500, timeout).
# Pouco de propósito: o passo é refeito do zero, e um bloco que trava a
# função três vezes não vai passar na quarta.
RETRIES_QSTASH = 2


def disponivel() -> bool:
    return bool(os.getenv("QSTASH_TOKEN"))


def url_do_passo() -> str:
    return os.getenv("API_URL_PUBLICA", URL_PADRAO).rstrip("/") + CAMINHO_PASSO


def publicar(corpo: dict, atraso_s: int = 0, dedup: str | None = None) -> bool:
    """Agenda um passo. Devolve False se a fila recusou (aí quem chamou
    decide: no início da gravação vira erro na tela; no meio, a gravação
    fica marcada como travada)."""
    if not disponivel():
        return False
    try:
        from qstash import QStash
        cliente = QStash(os.environ["QSTASH_TOKEN"], base_url=os.getenv("QSTASH_URL") or None)
        cliente.message.publish_json(
            url=url_do_passo(),
            body=corpo,
            delay=f"{atraso_s}s" if atraso_s else None,
            retries=RETRIES_QSTASH,
            # O mesmo passo publicado duas vezes (dois toques rápidos em
            # "Gerar", uma retentativa da QStash que republica) vira um só.
            deduplication_id=dedup,
        )
        return True
    except Exception as e:
        sentry_sdk.capture_exception(e)
        print(f"[fila] não publicou {corpo}: {e!r}")
        return False


def assinatura_valida(assinatura: str | None, corpo: str) -> bool:
    """O pedido veio mesmo da QStash? Sem isto, qualquer um que soubesse o
    endereço faria o servidor gastar a cota de IA de outra pessoa."""
    atual = os.getenv("QSTASH_CURRENT_SIGNING_KEY")
    proxima = os.getenv("QSTASH_NEXT_SIGNING_KEY")
    if not (assinatura and atual and proxima):
        return False
    try:
        from qstash import Receiver
        # Sem `url`: atrás do proxy da Vercel o endereço que o FastAPI vê
        # não é o que a QStash assinou (esquema e host mudam). A chave de
        # assinatura e o hash do corpo bastam pra provar a origem.
        Receiver(atual, proxima).verify(signature=assinatura, body=corpo, clock_tolerance=10)
        return True
    except Exception as e:
        print(f"[fila] assinatura recusada: {e!r}")
        return False
