import os

import sentry_sdk
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sentry_sdk.integrations.fastapi import FastApiIntegration
from sentry_sdk.integrations.starlette import StarletteIntegration
from sqlalchemy import inspect, text

from app.core.config import settings
from app.core import fuso
from app.core.database import Base, engine
from app import models  # noqa: F401
from app.models.card import calcular_content_hash
from app.routers import admin, audio, auth, folders, decks, cards, study, import_anki, notificacoes, tutor_voz, vocabulario

# Precisa vir ANTES de tudo (inclusive de _migrar()/create_all() logo
# abaixo) -- assim uma falha na migração no cold start também é capturada,
# não só exceções dentro de requests. Diferente do SDK JS (frontend, ver
# src/sentry.js), o SDK Python não tem uma opção `enabled` -- ele já vira
# no-op sozinho com dsn="" (nada é validado/enviado), então é seguro
# chamar init() incondicionalmente mesmo sem conta no Sentry (dev/CI).
#
# environment usa VERCEL_ENV (injetada automaticamente pela própria
# Vercel: "production" | "preview" | "development") -- não precisa de
# variável própria pra isso, e não existe localmente (cai pro default).
#
# send_default_pii=False é explícito de propósito: não queremos que o SDK
# infira e envie dados de usuário (email, IP) sozinho pros eventos.
sentry_sdk.init(
    dsn=settings.SENTRY_DSN,
    environment=os.getenv("VERCEL_ENV", "development"),
    integrations=[StarletteIntegration(), FastApiIntegration()],
    traces_sample_rate=0.1,
    send_default_pii=False,
)


def _migrar():
    """Adiciona colunas/índices novos em tabelas existentes (sem Alembic).

    Base.metadata.create_all() só cria tabelas que ainda não existem — em
    bancos já populados (Neon em produção, ou o SQLite local de quem já
    rodou o projeto antes), as tabelas já estão lá e create_all() não mexe
    nelas. Por isso os índices também entram aqui, não só nos models.

    Tudo dentro do MESMO `with engine.begin() as conn:` — é o que garante a
    atomicidade: se qualquer passo (ALTER, backfill, CREATE INDEX) falhar,
    a transação inteira volta atrás, incluindo os passos anteriores desta
    mesma chamada. SQLite e Postgres suportam DDL transacional, então isso
    vale tanto pra ALTER TABLE/CREATE TABLE quanto pros UPDATEs do backfill.
    """
    with engine.begin() as conn:
        # inspect(conn) -- NÃO inspect(engine) -- de propósito: ligado à
        # MESMA conexão que já está em transação aberta (ver comentário
        # sobre BEGIN IMMEDIATE em database.py). inspect(engine) faria
        # Inspector.get_columns() pedir uma conexão PRÓPRIA do pool — com
        # BEGIN IMMEDIATE, essa segunda conexão trava esperando a primeira
        # (que está parada esperando ELA terminar), autodeadlock. Achado
        # testando o fix do busy_timeout/BEGIN IMMEDIATE contra concorrência
        # real.
        inspector = inspect(conn)
        colunas_cards = {c["name"] for c in inspector.get_columns("cards")}
        if "options" not in colunas_cards:
            conn.execute(text("ALTER TABLE cards ADD COLUMN options TEXT"))
        if "explanation" not in colunas_cards:
            conn.execute(text("ALTER TABLE cards ADD COLUMN explanation TEXT"))
        if "content_hash" not in colunas_cards:
            conn.execute(text("ALTER TABLE cards ADD COLUMN content_hash VARCHAR(64)"))
        if "tutor_explanation" not in colunas_cards:
            conn.execute(text("ALTER TABLE cards ADD COLUMN tutor_explanation TEXT"))

        if "vocab" not in colunas_cards:
            conn.execute(text("ALTER TABLE cards ADD COLUMN vocab JSON"))

        # Vocabulário de inglês: formato do deck e estado FSRS do card.
        # DEFAULT 'padrao' faz todo deck que já existe continuar exatamente
        # como era (SM-2, Errei/Acertei).
        colunas_decks = {c["name"] for c in inspector.get_columns("decks")}
        if "formato" not in colunas_decks:
            conn.execute(text(
                "ALTER TABLE decks ADD COLUMN formato VARCHAR(16) NOT NULL DEFAULT 'padrao'"
            ))
        if "novas_por_dia" not in colunas_decks:
            conn.execute(text(
                "ALTER TABLE decks ADD COLUMN novas_por_dia INTEGER NOT NULL DEFAULT 10"
            ))
        if "pagina_texto" not in colunas_decks:
            conn.execute(text("ALTER TABLE decks ADD COLUMN pagina_texto TEXT"))
        if "pagina_palavras" not in colunas_decks:
            conn.execute(text("ALTER TABLE decks ADD COLUMN pagina_palavras INTEGER"))
        colunas_reviews = {c["name"] for c in inspector.get_columns("reviews")}
        if "fsrs" not in colunas_reviews:
            conn.execute(text("ALTER TABLE reviews ADD COLUMN fsrs JSON"))

        colunas_pastas = {c["name"] for c in inspector.get_columns("folders")}
        if "color" not in colunas_pastas:
            conn.execute(text("ALTER TABLE folders ADD COLUMN color TEXT"))

        # Freio de força bruta no login (ver services/login_throttle.py).
        # DEFAULT 0 no ALTER é o que preenche as linhas que já existem --
        # sem ele, todo usuário atual ficaria com failed_login_count NULL e
        # o contador começaria quebrado pra quem já tem conta.
        colunas_usuarios = {c["name"] for c in inspector.get_columns("users")}
        if "failed_login_count" not in colunas_usuarios:
            conn.execute(text(
                "ALTER TABLE users ADD COLUMN failed_login_count INTEGER NOT NULL DEFAULT 0"
            ))
        if "locked_until" not in colunas_usuarios:
            conn.execute(text("ALTER TABLE users ADD COLUMN locked_until TIMESTAMP"))
        # DEFAULT 1 (não 0) de propósito: é o valor que um token emitido
        # ANTES desta mudança assume quando o campo `ver` está ausente.
        # Com 0, todo mundo seria deslogado no deploy.
        if "token_version" not in colunas_usuarios:
            conn.execute(text(
                "ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1"
            ))
        # DEFAULT 15 = o tamanho de lote que a Revisão Geral sempre teve
        # fixo no código: quem já usava o app não percebe mudança nenhuma.
        if "cards_por_sessao" not in colunas_usuarios:
            conn.execute(text(
                "ALTER TABLE users ADD COLUMN cards_por_sessao INTEGER NOT NULL DEFAULT 15"
            ))

        # Ouvir, fase 3: onde cada bloco de áudio está no Vercel Blob.
        # Nullable sem default: roteiro antigo = nenhum bloco no servidor,
        # que é exatamente a verdade sobre eles (o áudio só existia no
        # aparelho de quem gravou).
        if inspector.has_table("deck_audio"):
            colunas_audio = {c["name"] for c in inspector.get_columns("deck_audio")}
            if "blocos_mp3" not in colunas_audio:
                conn.execute(text("ALTER TABLE deck_audio ADD COLUMN blocos_mp3 JSON"))

        # Backfill do content_hash pra cards que ainda não têm — SHA-256
        # não é nativo nem em SQLite nem em Postgres sem extensão, então
        # roda em Python (calcular_content_hash), não em SQL puro.
        linhas = conn.execute(
            text("SELECT id, front, back FROM cards WHERE content_hash IS NULL")
        ).fetchall()
        for linha in linhas:
            conn.execute(
                text("UPDATE cards SET content_hash = :hash WHERE id = :id"),
                {"hash": calcular_content_hash(linha.front, linha.back), "id": linha.id},
            )

        # Índices — nomes iguais aos que o SQLAlchemy geraria sozinho num
        # banco novo (ix_<tabela>_<coluna>), pra ficar consistente entre
        # create_all() (banco novo) e essa migração manual (banco existente).
        # IF NOT EXISTS funciona em Postgres e em SQLite (>=3.8), então é
        # seguro rodar em toda inicialização.
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_cards_deck_id ON cards (deck_id)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_decks_owner_id ON decks (owner_id)"
        ))
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_review_history_user_avaliado "
            "ON review_history (user_id, avaliado_em)"
        ))
        # Não-único de propósito — ver comentário em models/card.py sobre
        # por que duplicata é definida por deck, não por uma constraint
        # global (evita quebrar a migração se já existir duplicata hoje, e
        # evita vazar entre usuários/decks diferentes).
        conn.execute(text(
            "CREATE INDEX IF NOT EXISTS ix_cards_deck_content_hash "
            "ON cards (deck_id, content_hash)"
        ))


# create_all()/_migrar() fazem várias idas ao banco (checar tabelas, colunas
# e índices existentes) — na Vercel isso corria em TODO cold start, não só
# na primeira vez, e cada cold start pagava essa latência antes de responder
# a primeira request.
#
# Em dev local (a Vercel injeta a env var VERCEL=1 em produção; localmente
# ela não existe) continua rodando sempre, sem fricção — é rápido no SQLite
# e garante que o banco local sempre existe/está atualizado.
#
# Em produção só roda se RUN_MIGRATIONS=1 estiver setado explicitamente:
# depois de mudar o schema (nova coluna, novo índice), seta essa variável
# na Vercel e faz um deploy pra aplicar. create_all()/_migrar() são
# idempotentes (IF NOT EXISTS em tudo), então não tem risco em deixar
# setada por engano — só o custo de latência que este guard evita no dia a
# dia.
if os.getenv("RUN_MIGRATIONS") == "1" or not os.getenv("VERCEL"):
    Base.metadata.create_all(bind=engine)
    _migrar()

app = FastAPI(title="Estalo API", version="0.8.0")


class FusoMiddleware:
    """Lê X-User-Timezone uma vez por request e deixa disponível pra
    qualquer camada (ver app/core/fuso.py).

    Existe porque a cota diária de IA é debitada lá no fundo, dentro de
    services/ai.py, longe de qualquer dependência de request -- e ela
    precisa saber quando vira o dia PARA O USUÁRIO, não pro servidor.

    É middleware ASGI puro, e NÃO o açúcar `@app.middleware("http")`: o
    açúcar usa BaseHTTPMiddleware, que roda o resto da aplicação numa
    TASK SEPARADA -- contextvar definido nele não chega ao endpoint.
    Descoberto testando: a cota continuava virando às 21h no Brasil mesmo
    com o middleware no lugar. Aqui a definição acontece na mesma task.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            cabecalhos = dict(scope.get("headers") or [])
            valor = cabecalhos.get(b"x-user-timezone")
            fuso.definir(valor.decode("latin-1") if valor else None)
        await self.app(scope, receive, send)


app.add_middleware(FusoMiddleware)

# CORS dinâmico: sempre permite localhost em dev; adiciona a URL da Vercel em prod.
_origens = ["http://localhost:5173", "http://localhost:3000"]
if settings.FRONTEND_URL:
    _origens.append(settings.FRONTEND_URL.rstrip("/"))

# expose_headers: sem isto o navegador LÊ a resposta mas esconde do
# JavaScript qualquer cabeçalho que não esteja na lista segura do CORS --
# `resp.headers.get("X-Taxa-Amostragem")` devolve null, calado. O áudio de
# Ouvir vinha com a taxa de amostragem nesse cabeçalho e o cliente caía
# sempre no padrão de 24 kHz; funcionava só porque o Gemini devolve 24 kHz
# hoje. Um modelo de 48 kHz na lista de failover faria o MP3 ser codificado
# como 24 kHz e tocar na metade da velocidade, sem erro nenhum.
#
# A suíte de e2e não pega isso: as respostas que o Playwright fabrica com
# route.fulfill não passam pela checagem de CORS do navegador, então lá o
# cabeçalho sempre chega. Quem pega é o teste de backend
# (test_audio_endpoint.py) e um curl com -H "Origin:".
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origens,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Taxa-Amostragem", "X-Amostras", "X-Origem", "X-Marcas", "X-Frases"],
)

app.include_router(auth.router)
app.include_router(folders.router)
app.include_router(decks.router)
app.include_router(cards.router)
app.include_router(study.router)
app.include_router(audio.router)
app.include_router(audio.router_interno)
app.include_router(notificacoes.router)
app.include_router(vocabulario.router)
app.include_router(tutor_voz.router)
app.include_router(import_anki.router)
app.include_router(admin.router)


@app.get("/")
def health():
    return {"status": "ok", "app": "Estalo", "version": "0.8.0"}
