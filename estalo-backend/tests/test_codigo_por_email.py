"""Recuperar a senha e confirmar o email. O envio é simulado; o resto é de verdade."""
import re
import smtplib
from datetime import datetime, timedelta

import pytest

from app.core import fuso
from app.core.config import settings
from app.models import User
from app.models.codigo_email import CodigoEmail
from app.services import codigo_email, correio, email_confirmado, quota_service

SENHA = "uma-senha-boa-9"
NOVA = "outra-senha-boa-7"
EMAIL = "ana@estalo.dev"


@pytest.fixture()
def caixa(monkeypatch):
    """Liga o envio e guarda o que sairia."""
    monkeypatch.setattr(settings, "GMAIL_ENDERECO", "estalo@gmail.com")
    monkeypatch.setattr(settings, "GMAIL_SENHA_APP", "abcd efgh")
    enviados = []
    monkeypatch.setattr(correio, "_entregar", enviados.append)
    return enviados


@pytest.fixture()
def ana(client):
    client.post("/auth/register", json={"email": EMAIL, "password": SENHA})
    r = client.post("/auth/login", data={"username": EMAIL, "password": SENHA})
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.fixture()
def passa(monkeypatch):
    agora = codigo_email._agora
    adiantado = [timedelta()]
    monkeypatch.setattr(codigo_email, "_agora", lambda: agora() + adiantado[0])

    def _passa(**t):
        adiantado[0] += timedelta(**t)
    return _passa


def _codigo(msg):
    return re.search(r"\d{3} \d{3}", msg["Subject"]).group()


def _esqueci(client, email=EMAIL):
    return client.post("/auth/esqueci", json={"email": email})


def _conferir(client, codigo, email=EMAIL):
    return client.post("/auth/esqueci/conferir", json={"email": email, "codigo": codigo}).status_code


def _trocar(client, codigo, senha=NOVA):
    return client.post("/auth/esqueci/trocar", json={"email": EMAIL, "codigo": codigo, "senha_nova": senha})


def _outro(codigo):
    return "111 111" if codigo != "111 111" else "222 222"


# ------------------------------------------------------------ esqueci a senha

def test_do_esquecimento_ate_entrar_de_novo(client, caixa, ana, db_session):
    assert _esqueci(client, " Ana@Estalo.dev ").status_code == 204
    msg = caixa[0]
    assert msg["To"] == EMAIL
    codigo = _codigo(msg)
    assert codigo in msg.get_body(("plain",)).get_content() and codigo in msg.get_body(("html",)).get_content()

    assert _conferir(client, codigo) == 204
    r = _trocar(client, codigo)
    assert r.status_code == 200
    cracha = {"Authorization": f"Bearer {r.json()['access_token']}"}
    assert client.get("/auth/me", headers=cracha).status_code == 200
    assert client.get("/auth/me", headers=ana).status_code == 401      # outro aparelho caiu
    assert client.post("/auth/login", data={"username": EMAIL, "password": SENHA}).status_code == 401
    assert client.post("/auth/login", data={"username": EMAIL, "password": NOVA}).status_code == 200
    assert "foi trocada" in caixa[1]["Subject"]
    assert db_session.query(User).one().email_confirmado_em is not None

    assert _trocar(client, codigo, "terceira-senha-5").status_code == 400   # só uma vez


def test_conta_que_nao_existe_responde_igual_e_nao_envia(client, caixa, ana):
    assert _esqueci(client, "ninguem@estalo.dev").status_code == 204
    assert caixa == []
    assert _conferir(client, "123456", "ninguem@estalo.dev") == 400


def test_cinco_erros_matam_o_codigo(client, caixa, ana):
    _esqueci(client)
    certo = _codigo(caixa[0])
    assert [_conferir(client, _outro(certo)) for _ in range(codigo_email.MAX_ERROS)] == [400] * codigo_email.MAX_ERROS
    assert _conferir(client, certo) == 400


def test_acertar_nao_gasta_tentativa(client, caixa, ana):
    _esqueci(client)
    certo = _codigo(caixa[0])
    assert {_conferir(client, certo) for _ in range(codigo_email.MAX_ERROS + 2)} == {204}


def test_vence_em_15_minutos(client, caixa, ana, passa):
    _esqueci(client)
    passa(minutes=codigo_email.VALIDADE_MIN, seconds=1)
    assert _conferir(client, _codigo(caixa[0])) == 400


def test_pedir_outro_aposenta_o_anterior(client, caixa, ana, passa):
    _esqueci(client)
    passa(seconds=codigo_email.ESPERA_S + 1)
    _esqueci(client)
    velho, novo = map(_codigo, caixa)
    if velho != novo:
        assert _conferir(client, velho) == 400
    assert _conferir(client, novo) == 204


def test_pedir_sem_parar_nao_enche_a_caixa(client, caixa, ana, passa):
    _esqueci(client)
    assert _esqueci(client).status_code == 204
    assert len(caixa) == 1                       # menos de 30 s depois
    assert _conferir(client, _codigo(caixa[0])) == 204   # e o primeiro continua valendo
    for _ in range(codigo_email.MAX_POR_DIA + 3):
        passa(minutes=5)
        _esqueci(client)
    assert len(caixa) == codigo_email.MAX_POR_DIA
    passa(hours=25)
    _esqueci(client)
    assert len(caixa) == codigo_email.MAX_POR_DIA + 1


def test_mesma_origem_e_teto_do_dia_param_o_envio(client, caixa, ana, db_session, monkeypatch):
    monkeypatch.setattr(codigo_email, "MAX_POR_ORIGEM_HORA", 0)
    _esqueci(client)
    monkeypatch.setattr(codigo_email, "MAX_POR_ORIGEM_HORA", 20)
    monkeypatch.setattr(codigo_email, "MAX_GERAL_DIA", 0)
    _esqueci(client)
    assert caixa == []


def test_senha_fraca_nao_queima_o_codigo(client, caixa, ana):
    _esqueci(client)
    codigo = _codigo(caixa[0])
    assert _trocar(client, codigo, "curta").status_code == 400
    assert _trocar(client, codigo).status_code == 200


def test_recuperar_solta_o_bloqueio_do_login(client, caixa, ana):
    for _ in range(6):
        r = client.post("/auth/login", data={"username": EMAIL, "password": "errada"})
    assert r.status_code == 429
    _esqueci(client)
    _trocar(client, _codigo(caixa[0]))
    assert client.post("/auth/login", data={"username": EMAIL, "password": NOVA}).status_code == 200


def test_codigo_de_confirmar_nao_troca_senha(client, caixa, ana):
    client.post("/auth/confirmar-email/enviar", headers=ana)
    assert _trocar(client, _codigo(caixa[0])).status_code == 400


def test_o_codigo_nao_fica_no_banco(client, caixa, ana, db_session):
    _esqueci(client)
    linha = db_session.query(CodigoEmail).one()
    assert _codigo(caixa[0]).replace(" ", "") not in linha.resumo


def test_envio_que_falha_avisa_e_deixa_tentar_logo(client, caixa, ana, db_session, monkeypatch, capsys):
    def recusa(m):
        raise smtplib.SMTPRecipientsRefused({EMAIL: (550, b"nao")})
    monkeypatch.setattr(correio, "_entregar", recusa)
    assert _esqueci(client).status_code == 503
    assert EMAIL not in capsys.readouterr().out
    assert db_session.query(CodigoEmail).count() == 0


def test_sem_gmail_configurado(client, ana):
    assert _esqueci(client).status_code == 503
    eu = client.get("/auth/me", headers=ana).json()
    assert (eu["pedir_confirmacao"], eu["confirmar_ate"]) == (False, None)


# ------------------------------------------------------------ confirmar o email

def test_confirmar_o_email(client, caixa, ana):
    assert client.get("/auth/me", headers=ana).json()["pedir_confirmacao"] is True
    assert client.post("/auth/confirmar-email/enviar", headers=ana).status_code == 204
    assert client.post("/auth/confirmar-email/enviar", headers=ana).status_code == 204
    assert len(caixa) == 1                       # reabrir a tela não manda outro
    assert client.post("/auth/confirmar-email/enviar?novo=true", headers=ana).status_code == 400
    codigo = _codigo(caixa[0])
    errado = client.post("/auth/confirmar-email", json={"codigo": _outro(codigo)}, headers=ana)
    assert errado.status_code == 400
    r = client.post("/auth/confirmar-email", json={"codigo": codigo}, headers=ana)
    assert r.status_code == 200 and r.json()["pedir_confirmacao"] is False


def test_confirmar_exige_estar_na_conta(client, caixa):
    assert client.post("/auth/confirmar-email", json={"codigo": "123456"}).status_code == 401


def _ia(client, ana):
    """Pede cards à IA, como o app faz."""
    deck = client.post("/decks", json={"title": "d"}, headers=ana).json()["id"]
    return client.post(f"/decks/{deck}/cards/generate", json={"text": "a célula é a menor parte viva", "quantity": 3}, headers=ana)


def test_conta_nova_estuda_mas_a_ia_espera(client, caixa, ana, db_session, monkeypatch):
    user = db_session.query(User).one()
    assert quota_service.check_and_consume_tokens(user.id, 1, db_session)      # desligada: passa
    monkeypatch.setattr(settings, "CONFIRMACAO_DESDE", "2020-01-01")
    with pytest.raises(email_confirmado.EmailNaoConfirmadoError):
        quota_service.check_and_consume_tokens(user.id, 1, db_session)
    assert client.get("/decks", headers=ana).status_code == 200
    user.email_confirmado_em = codigo_email._agora()
    db_session.commit()
    assert quota_service.check_and_consume_tokens(user.id, 1, db_session)


def test_conta_antiga_ganha_prazo(client, caixa, ana, db_session, monkeypatch):
    user = db_session.query(User).one()
    hoje = fuso.hoje_da_cota()
    user.created_at -= timedelta(days=100)
    db_session.commit()
    monkeypatch.setattr(settings, "CONFIRMACAO_DESDE", hoje.isoformat())
    prazo = hoje + timedelta(days=email_confirmado.DIAS_PARA_ANTIGOS)
    assert client.get("/auth/me", headers=ana).json()["confirmar_ate"] == prazo.isoformat()
    assert quota_service.check_and_consume_tokens(user.id, 1, db_session)
    monkeypatch.setattr(fuso, "hoje_da_cota", lambda: prazo)
    with pytest.raises(email_confirmado.EmailNaoConfirmadoError):
        quota_service.check_and_consume_tokens(user.id, 1, db_session)


def test_sem_envio_ninguem_perde_a_ia(client, ana, db_session, monkeypatch):
    monkeypatch.setattr(settings, "CONFIRMACAO_DESDE", "2020-01-01")
    assert quota_service.check_and_consume_tokens(db_session.query(User).one().id, 1, db_session)


def test_o_app_recebe_403_com_a_frase_e_nao_limite_diario(client, caixa, ana, monkeypatch):
    monkeypatch.setattr(settings, "CONFIRMACAO_DESDE", "2020-01-01")
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "chave-fake")
    r = _ia(client, ana)
    assert (r.status_code, r.json()["detail"]) == (403, email_confirmado.MENSAGEM)


def test_senha_de_app_colada_com_quebra_de_linha(monkeypatch):
    monkeypatch.setattr(settings, "GMAIL_SENHA_APP", " abcd efgh\u00a0ijkl\nmnop\n")
    assert correio._senha() == "abcdefghijklmnop"


def test_conta_criada_a_noite_conta_no_dia_de_brasilia(client, caixa, ana, db_session, monkeypatch):
    user = db_session.query(User).one()
    user.created_at = datetime(2026, 12, 28, 0, 30)      # 21h30 do dia 27 em Brasília
    monkeypatch.setattr(settings, "CONFIRMACAO_DESDE", "2026-12-27")
    assert email_confirmado.prazo(user).isoformat() == "2026-12-27"


# ------------------------------------------------------------ corrigir o email

CERTO = "ana@gmail.com"


def _corrigir(client, ana, email=CERTO, senha=SENHA):
    return client.post("/auth/corrigir-email", json={"email": email, "senha": senha}, headers=ana)


def test_corrigir_o_email_ate_confirmar(client, caixa, ana):
    client.post("/auth/confirmar-email/enviar", headers=ana)
    r = _corrigir(client, ana, " Ana@Gmail.com ")
    assert r.status_code == 200
    assert (r.json()["email"], r.json()["pedir_confirmacao"]) == (CERTO, True)

    velho = _codigo(caixa[0])                    # chegou no endereço errado
    assert client.post("/auth/confirmar-email", json={"codigo": velho}, headers=ana).status_code == 400
    # O código novo sai na hora, sem os 30 s de espera.
    assert client.post("/auth/confirmar-email/enviar", headers=ana).status_code == 204
    assert [m["To"] for m in caixa] == [EMAIL, CERTO]
    r = client.post("/auth/confirmar-email", json={"codigo": _codigo(caixa[1])}, headers=ana)
    assert r.status_code == 200 and r.json()["pedir_confirmacao"] is False

    assert client.post("/auth/login", data={"username": CERTO, "password": SENHA}).status_code == 200
    assert client.post("/auth/login", data={"username": EMAIL, "password": SENHA}).status_code == 401
    assert _corrigir(client, ana, "outro@gmail.com").status_code == 400      # confirmado não muda


def test_codigo_do_email_antigo_nao_vale_nem_sem_aposentar(client, caixa, ana, monkeypatch):
    """O envio pode cruzar com a correção: o resumo do código guarda o email."""
    monkeypatch.setattr(codigo_email, "aposentar", lambda user, db: None)
    client.post("/auth/confirmar-email/enviar", headers=ana)
    _corrigir(client, ana)
    r = client.post("/auth/confirmar-email", json={"codigo": _codigo(caixa[0])}, headers=ana)
    assert r.status_code == 400


def test_confirmar_nao_marca_email_trocado_no_meio(client, ana, db_session):
    user = db_session.query(User).one()
    antigo = User(id=user.id, email="outro@estalo.dev")
    email_confirmado.confirmar(antigo, db_session)
    db_session.commit()
    db_session.refresh(user)
    assert user.email_confirmado_em is None


@pytest.mark.parametrize("email, senha, frase", [
    (CERTO, "errada", "Senha incorreta."),
    ("ana@gmail", SENHA, "Esse email não parece válido. Confira se está completo."),
    ("ANA@estalo.dev", SENHA, "Esse já é o email da sua conta."),
    ("Bia@estalo.dev", SENHA, "Esse email já está cadastrado"),
])
def test_correcao_recusada_nao_muda_nada(client, caixa, ana, email, senha, frase):
    client.post("/auth/register", json={"email": "bia@estalo.dev", "password": SENHA})
    r = _corrigir(client, ana, email, senha)
    assert (r.status_code, r.json()["detail"]) == (400, frase)
    assert client.get("/auth/me", headers=ana).json()["email"] == EMAIL


def test_errar_a_senha_na_correcao_bloqueia_como_no_login(client, caixa, ana):
    assert [_corrigir(client, ana, senha="errada").status_code for _ in range(5)] == [400] * 4 + [429]
    assert _corrigir(client, ana).status_code == 429


def test_corrigir_sem_parar_nao_descobre_quem_tem_conta(client, caixa, ana):
    respostas = [_corrigir(client, ana, f"ana{i}@gmail.com").status_code for i in range(12)]
    assert respostas[0] == 200 and respostas[-1] == 429


def test_corrigir_exige_estar_na_conta(client):
    assert client.post("/auth/corrigir-email", json={"email": CERTO, "senha": SENHA}).status_code == 401
