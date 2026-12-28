"""
Endpoints de autenticação: cadastro, login, "quem sou eu", troca e
recuperação de senha, e confirmação de email.

Esses são os primeiros endpoints DE VERDADE do Estalo.
"""
from datetime import date, datetime, time, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import func, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core import fuso
from app.core.database import get_db
from app.core.security import create_access_token, hash_password, verify_password
from app.dependencies import eh_admin, get_current_user
from app.models import User
from app.schemas.token import Token
from app.schemas.user import (
    CodigoDaSenha,
    CodigoDeConfirmacao,
    CorrigirEmail,
    EsqueciSenha,
    PasswordChange,
    PreferenciasEstudo,
    QuotaOut,
    SenhaNovaComCodigo,
    UserCreate,
    UserOut,
)
from app.services import (
    cadastro_throttle,
    codigo_email,
    correio,
    email_confirmado,
    email_policy,
    login_throttle,
    password_policy,
    quota_service,
)

router = APIRouter(prefix="/auth", tags=["Autenticação"])

CODIGO_RECUSADO = "Código incorreto ou vencido. Confira o email mais recente."
EMAIL_REPETIDO = "Esse email já está cadastrado"
EMAIL_FORA = "Não conseguimos enviar o email agora. Tente de novo mais tarde."


def _identidade(user: User) -> UserOut:
    return UserOut(
        id=user.id,
        email=user.email,
        created_at=user.created_at,
        is_admin=eh_admin(user),
        cards_por_sessao=user.cards_por_sessao,
        pedir_confirmacao=email_confirmado.pedir(user),
        confirmar_ate=email_confirmado.prazo(user),
    )


@router.post("/register", response_model=UserOut, status_code=status.HTTP_201_CREATED)
def cadastrar(dados: UserCreate, request: Request, db: Session = Depends(get_db)):
    """Cria um novo usuário com a senha já criptografada."""
    if not cadastro_throttle.permitir(cadastro_throttle.origem_de(request), db):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, cadastro_throttle.MENSAGEM)

    email = _email_aceitavel(dados.email)

    # Não deixa cadastrar email repetido. Comparação sem caixa: senão
    # "Vini@x.com" e "vini@x.com" viram duas contas, e o login (que agora
    # também ignora caixa) encontraria uma das duas por sorteio.
    if db.query(User).filter(func.lower(User.email) == email).first():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=EMAIL_REPETIDO,
        )

    _exigir_senha_aceitavel(dados.password, email)

    novo = User(
        email=email,
        hashed_password=hash_password(dados.password),
    )
    db.add(novo)
    db.commit()
    db.refresh(novo)
    return _identidade(novo)


@router.post("/login", response_model=Token)
def login(
    form: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
):
    """
    Confere email + senha e devolve o crachá (token).

    OAuth2PasswordRequestForm espera os campos 'username' e 'password'.
    Aqui o 'username' é o email do usuário.

    Erros seguidos bloqueiam a conta por um tempo crescente (429 +
    Retry-After) -- ver services/login_throttle.py pro porquê e pra escada.
    """
    # Sem caixa e sem espaços nas pontas: quem se cadastrou como
    # "Vini@x.com" e digita "vini@x.com" tem que entrar. Antes não
    # entrava, e a pessoa não tinha como descobrir o porquê -- a senha
    # estava certa. Funciona também pras contas gravadas ANTES da
    # normalização, porque a comparação é que baixa a caixa dos dois lados.
    email = email_policy.normalizar(form.username)
    user = db.query(User).filter(func.lower(User.email) == email).first()

    # Conta bloqueada nem chega a conferir a senha -- inclusive porque
    # verify_password é bcrypt, caro de propósito: responder cedo tira do
    # atacante o trabalho de CPU que ele estava tentando nos impor.
    if user:
        espera = login_throttle.segundos_de_bloqueio(user)
        if espera > 0:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=login_throttle.mensagem_de_bloqueio(espera),
                headers={"Retry-After": str(espera)},
            )

    if not user or not verify_password(form.password, user.hashed_password):
        if user:
            espera = login_throttle.registrar_falha(user)
            db.commit()
            if espera > 0:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail=login_throttle.mensagem_de_bloqueio(espera),
                    headers={"Retry-After": str(espera)},
                )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Email ou senha incorretos",
        )

    # Acertou: zera a sequência de erros. Só grava se havia o que limpar,
    # pra um login comum não custar um UPDATE à toa.
    if user.failed_login_count or user.locked_until:
        login_throttle.registrar_sucesso(user)
        db.commit()

    token = create_access_token(subject=str(user.id), token_version=user.token_version)
    return Token(access_token=token)


@router.get("/me", response_model=UserOut)
def quem_sou_eu(user: User = Depends(get_current_user)):
    """Endpoint protegido: só responde se você mostrar um crachá válido."""
    return _identidade(user)


@router.patch("/me/preferencias", response_model=UserOut)
def atualizar_preferencias(
    dados: PreferenciasEstudo,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Preferências de estudo da conta.

    Hoje só o tamanho do lote da Revisão Geral. Mora na CONTA e não no
    aparelho de propósito: é preferência de estudo, não de tela -- quem
    ajusta no celular espera o mesmo número ao abrir no notebook. (A
    Revisão Geral é uma consulta ao servidor, então guardar isso local
    também não daria nenhum ganho offline.)

    A faixa aceita (5-50) é validada pelo schema; o teto existe porque a
    Revisão Geral monta a resposta inteira numa request e a auto-cura do
    quiz processa 20 cards por chamada de IA (ver models/user.py).

    Devolve o UserOut inteiro, e não só o campo: é o mesmo corpo do
    /auth/me, então a interface atualiza a identidade de uma vez só.
    """
    user.cards_por_sessao = dados.cards_por_sessao
    db.commit()
    db.refresh(user)
    return _identidade(user)


@router.get("/me/quota", response_model=QuotaOut)
def minha_cota(
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Quanto de IA esta conta já usou hoje.

    Até aqui, o usuário comum não tinha como saber: existia só
    /admin/users, que lista todo mundo e exige ser admin. Ele descobria o
    limite BATENDO nele -- um modal aparecia no meio de um Tutor.

    Passa por reset_quotas_if_needed de propósito: sem isso a tela
    mostraria o consumo de ontem até a primeira chamada de IA do dia. Só
    zera o contador quando virou o dia; não consome nada.
    """
    quota = quota_service.reset_quotas_if_needed(user.id, db)
    return QuotaOut(
        consumido=quota.daily_tokens_consumed,
        limite=quota.daily_limit,
        restante=max(0, quota.daily_limit - quota.daily_tokens_consumed),
        renova_em=_proxima_virada(),
    )


def _proxima_virada() -> datetime:
    """Próxima meia-noite de Brasília, quando a cota zera (ver FUSO_DA_COTA
    em core/fuso.py), devolvida em naive-UTC: a convenção de data do
    projeto. O frontend converte pro relógio de quem lê."""
    amanha = datetime.combine(fuso.hoje_da_cota() + timedelta(days=1), time.min, tzinfo=fuso.FUSO_DA_COTA)
    return amanha.astimezone(timezone.utc).replace(tzinfo=None)


def _email_aceitavel(digitado: str) -> str:
    """O email normalizado, ou 400 com a frase pronta."""
    email = email_policy.normalizar(digitado)
    try:
        email_policy.validar(email)
    except email_policy.EmailInvalido as invalido:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(invalido)) from invalido
    return email


def _exigir_senha_atual(user: User, senha: str, recusa: str, db: Session) -> None:
    """Confere a senha de quem já está logado, com o mesmo freio do login."""
    espera = login_throttle.segundos_de_bloqueio(user)
    if espera == 0:
        if verify_password(senha, user.hashed_password):
            return
        espera = login_throttle.registrar_falha(user)
        db.commit()
    if espera > 0:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=login_throttle.mensagem_de_bloqueio(espera),
            headers={"Retry-After": str(espera)},
        )
    raise HTTPException(status.HTTP_400_BAD_REQUEST, recusa)


def _exigir_senha_aceitavel(senha: str, email: str | None = None) -> None:
    """Aplica a regra de senha, traduzindo a recusa em 400 com frase pronta
    (ver services/password_policy.py sobre por que não é validação de
    schema do Pydantic)."""
    try:
        password_policy.validar(senha, email)
    except password_policy.SenhaFraca as fraca:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(fraca),
        ) from fraca


@router.post("/change-password", response_model=Token)
def trocar_senha(
    dados: PasswordChange,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Troca a senha de quem está logado.

    Antes disso não existia jeito NENHUM de trocar de senha -- quem tinha
    uma senha ruim (e o cadastro aceitava qualquer uma) estava preso a ela.

    Erros na senha atual contam no mesmo freio do login
    (services/login_throttle.py): o token já prova quem é, mas a senha
    atual é adivinhável do mesmo jeito, e um endpoint sem freio seria a
    porta dos fundos do que o /login fechou.
    """
    _exigir_senha_atual(user, dados.senha_atual, "A senha atual está incorreta", db)
    _exigir_senha_aceitavel(dados.senha_nova, user.email)

    if verify_password(dados.senha_nova, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A senha nova precisa ser diferente da atual",
        )

    user.hashed_password = hash_password(dados.senha_nova)
    # Trocar a senha com sucesso é retomada de controle da conta: limpa
    # qualquer sequência de erros pendente.
    login_throttle.registrar_sucesso(user)

    # Vira a geração dos crachás: todo token emitido antes desta linha
    # para de valer na hora (ver token_version em models/user.py). É o que
    # faz "troquei a senha" significar "quem estava dentro caiu" -- sem
    # isto, um aparelho perdido continuaria com a conta aberta por até 7
    # dias, e trocar a senha não adiantaria nada contra ele.
    user.token_version += 1
    db.commit()

    # Quem trocou a senha não pode ser vítima do próprio ato: devolve um
    # crachá novo, já na geração nova, pra a sessão ATUAL continuar. As
    # outras é que caem.
    return Token(access_token=create_access_token(
        subject=str(user.id), token_version=user.token_version,
    ))


# ------------------------------------------------------- esqueci minha senha

def _conta_do_email(email: str, db: Session) -> User | None:
    return db.query(User).filter(func.lower(User.email) == email_policy.normalizar(email)).first()


def _codigo_da_senha(dados: CodigoDaSenha, db: Session):
    """(conta, código conferido). Conta que não existe dá a mesma resposta
    de código errado."""
    user = _conta_do_email(dados.email, db)
    codigo = codigo_email.conferir(user, codigo_email.SENHA, dados.codigo, db) if user else None
    if codigo is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, CODIGO_RECUSADO)
    return user, codigo


@router.post("/esqueci", status_code=status.HTTP_204_NO_CONTENT)
def esqueci_a_senha(dados: EsqueciSenha, request: Request, db: Session = Depends(get_db)):
    """Manda o código. A resposta é a mesma exista ou não a conta, e
    também quando um limite de envio segurou."""
    if not correio.disponivel():
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, EMAIL_FORA)
    user = _conta_do_email(dados.email, db)
    if user:
        try:
            codigo_email.mandar(user, codigo_email.SENHA, cadastro_throttle.origem_de(request), db)
        except correio.CorreioError:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, EMAIL_FORA) from None


@router.post("/esqueci/conferir", status_code=status.HTTP_204_NO_CONTENT)
def conferir_codigo_da_senha(dados: CodigoDaSenha, db: Session = Depends(get_db)):
    """Só pra tela avisar do código errado antes de pedir a senha nova."""
    _codigo_da_senha(dados, db)


@router.post("/esqueci/trocar", response_model=Token)
def criar_senha_com_codigo(dados: SenhaNovaComCodigo, db: Session = Depends(get_db)):
    user, codigo = _codigo_da_senha(dados, db)
    _exigir_senha_aceitavel(dados.senha_nova, user.email)
    if not codigo_email.usar(codigo, db):
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, CODIGO_RECUSADO)

    user.hashed_password = hash_password(dados.senha_nova)
    login_throttle.registrar_sucesso(user)  # quem recuperou não espera o bloqueio
    user.token_version += 1                 # e quem estava dentro cai, como em trocar_senha
    email_confirmado.confirmar(user, db)    # recebeu o código: o email é dela
    db.commit()
    cracha = Token(access_token=create_access_token(subject=str(user.id), token_version=user.token_version))
    email = user.email
    db.commit()
    try:
        correio.avisar_senha_trocada(email)
    except correio.CorreioError as e:  # a troca já valeu; o aviso é extra
        print(f"[email] aviso de senha trocada falhou erro={e}")
    return cracha


# ------------------------------------------------------- confirmar o email

@router.post("/confirmar-email/enviar", status_code=status.HTTP_204_NO_CONTENT)
def enviar_confirmacao(
    request: Request, novo: bool = False,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    """Sem `novo`, só envia se não houver um código ainda valendo: abrir a
    tela não pode aposentar o código que a pessoa acabou de receber."""
    if user.email_confirmado_em or (not novo and codigo_email.tem_codigo_vivo(user, codigo_email.CONFIRMAR, db)):
        return
    try:
        enviou = codigo_email.mandar(user, codigo_email.CONFIRMAR, cadastro_throttle.origem_de(request), db)
    except correio.CorreioError:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, EMAIL_FORA) from None
    if not enviou:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "Já mandamos códigos demais. Use o mais recente ou tente de novo mais tarde.")


@router.post("/confirmar-email", response_model=UserOut)
def confirmar_email(
    dados: CodigoDeConfirmacao, db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    if user.email_confirmado_em is None:
        codigo = codigo_email.conferir(user, codigo_email.CONFIRMAR, dados.codigo, db)
        if codigo is None or not codigo_email.usar(codigo, db):
            db.rollback()
            raise HTTPException(status.HTTP_400_BAD_REQUEST, CODIGO_RECUSADO)
        email_confirmado.confirmar(user, db)
        db.commit()
        db.refresh(user)
    return _identidade(user)


@router.post("/corrigir-email", response_model=UserOut)
def corrigir_email(
    dados: CorrigirEmail, request: Request,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    """Quem errou o email no cadastro nunca recebe o código. Só vale
    enquanto o email não foi confirmado. O código novo o app pede em
    seguida: se o envio falhar, a correção já está guardada."""
    if user.email_confirmado_em is not None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Seu email já foi confirmado.")
    _exigir_senha_atual(user, dados.senha, "Senha incorreta.", db)
    email = _email_aceitavel(dados.email)
    if email == user.email.lower():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Esse já é o email da sua conta.")
    # A resposta conta se um email tem conta, como no cadastro: mesmo freio.
    if not cadastro_throttle.permitir(cadastro_throttle.origem_de(request), db):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                            "Muitas tentativas vindas deste lugar. Tente de novo mais tarde.")
    if _conta_do_email(email, db):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, EMAIL_REPETIDO)

    try:
        mudou = db.execute(
            update(User).where(User.id == user.id, User.email_confirmado_em.is_(None))
            .values(email=email).execution_options(synchronize_session=False)
        ).rowcount
    except IntegrityError:      # outra conta pegou o email neste instante
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, EMAIL_REPETIDO) from None
    if not mudou:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Seu email já foi confirmado.")
    codigo_email.aposentar(user, db)
    login_throttle.registrar_sucesso(user)
    db.commit()
    db.refresh(user)
    return _identidade(user)
