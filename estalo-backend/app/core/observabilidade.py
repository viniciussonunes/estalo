"""
O que o Sentry pode e o que NÃO pode levar daqui.

O padrão do SDK anexa a cada erro o corpo da request e as variáveis locais
de cada função da pilha. O filtro dele conhece "password", mas não os nossos
nomes ("senha", "senha_atual"). Pra investigar um erro, a pilha, a rota e o
tipo da exceção bastam; o conteúdo que a pessoa digitou não sai do servidor.
"""
from sentry_sdk.integrations.fastapi import FastApiIntegration
from sentry_sdk.integrations.starlette import StarletteIntegration
from sentry_sdk.scrubber import DEFAULT_DENYLIST, EventScrubber

# Segunda camada: se um dia alguém religar as variáveis ou o corpo.
NOMES_SENSIVEIS = [
    "senha", "senha_atual", "senha_nova", "senha_bytes", "hashed_password", "hash_guardado",
    "token", "access_token", "authorization", "corpo", "body", "form", "dados", "codigo", "digitos", "visivel",
]


def opcoes_do_sentry(dsn: str, ambiente: str) -> dict:
    return dict(
        dsn=dsn,
        environment=ambiente,
        integrations=[StarletteIntegration(), FastApiIntegration()],
        traces_sample_rate=0.1,
        send_default_pii=False,
        max_request_body_size="never",
        include_local_variables=False,
        event_scrubber=EventScrubber(denylist=DEFAULT_DENYLIST + NOMES_SENSIVEIS, recursive=True),
    )
