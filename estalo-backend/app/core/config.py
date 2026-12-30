from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Banco — SQLite local por padrão; PostgreSQL em produção via DATABASE_URL
    DATABASE_URL: str = "sqlite:///./estalo.db"

    # Connection string alternativa, apontando pro endpoint *pooled* (PgBouncer)
    # do Neon (host com "-pooler"). Se setada, tem prioridade sobre DATABASE_URL —
    # ver app/core/database.py. Deixe vazia pra manter o comportamento atual.
    # Confirmado em 2026-07-03 que a DATABASE_URL provisionada pela integração
    # Neon×Vercel já é pooled por padrão — essa variável fica como porta de
    # emergência (custo zero) caso isso mude ou seja preciso trocar de host.
    DATABASE_URL_POOL: str = ""

    # JWT
    SECRET_KEY: str = "troque-isso-em-producao"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 10080  # 7 dias

    # Pastas
    MAX_FOLDER_DEPTH: int = 4

    # Gemini
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-2.5-flash"

    # Provedor de IA usado pelo Tutor Inteligente Evolutivo (ver
    # app/services/error_explanation_service.py) -- "gemini" (padrão) ou
    # "openai". Trocar é só mudar essa variável; a lógica de negócio
    # (explicar_erro/refinar_explicacao) não sabe nem precisa saber qual
    # dos dois está por trás.
    IA_PROVIDER: str = "gemini"

    # Pode ficar vazia sem travar nada. Quando preenchida, a OpenAI também
    # serve de RESERVA com IA_PROVIDER=gemini: se o Gemini falhar numa
    # chamada, ela assume na hora (e vice-versa) -- ver _chamar_ia em
    # app/services/ai.py.
    OPENAI_API_KEY: str = ""

    # Teto de tokens de IA por dia somando TODAS as contas (freio de gasto,
    # ver services/quota_service.py). 1 milhão = 20 contas na cota cheia; no
    # pior caso, tudo em voz paga, ~US$ 18 por dia. Aumente conforme o
    # número de pessoas crescer. 0 desliga o teto.
    TETO_DIARIO_TOKENS: int = 1_000_000

    # Preparar o começo da voz do tutor assim que o texto aparece, antes de a
    # pessoa tocar em ouvir. Tira a espera, mas paga também a voz de quem não
    # ouve. False = a voz só é gerada no toque.
    TUTOR_VOZ_ANTECIPADA: bool = True

    # Dólar fixo usado só pra mostrar o gasto de IA em reais no painel.
    DOLAR_EM_REAIS: float = 5.50

    # Email — conta Gmail + senha de app (ver services/
    # correio.py). Vazios = nada é enviado e o app não pede confirmação.
    GMAIL_ENDERECO: str = ""
    GMAIL_SENHA_APP: str = ""
    # AAAA-MM-DD: a partir de quando a IA exige email confirmado (ver
    # services/email_confirmado.py). Vazia = não exige.
    CONFIRMACAO_DESDE: str = ""

    # CORS — URL do frontend em produção (Vercel).
    # Localmente a origem http://localhost:5173 é sempre permitida.
    FRONTEND_URL: str = ""

    # Admin — emails com acesso a /admin/* (gestão de cotas), separados por
    # vírgula. Vazio por padrão = ninguém entra (não existe "admin de
    # fábrica"). Decisão consciente: nada no pedido original especificava
    # QUEM pode acessar /admin, e "protegido por autenticação" sozinho
    # deixaria qualquer usuário cadastrado ver e alterar a cota de todo
    # mundo -- ver comentário em app/dependencies.py/require_admin.
    ADMIN_EMAILS: str = ""

    # Observabilidade — Sentry (ver app/main.py). Vazio por padrão = SDK
    # desabilitado, mesmo padrão do frontend (src/sentry.js): dá pra rodar
    # local/CI sem precisar de conta no Sentry nem de mockar nada.
    SENTRY_DSN: str = ""


settings = Settings()
