"""Freio de cadastro em série e o que nunca pode sair pro Sentry."""
import json
import uuid
from datetime import timedelta

import pytest
import sentry_sdk
from fastapi.testclient import TestClient

from app.core.observabilidade import opcoes_do_sentry
from app.main import app
from app.models import User
from app.models.tentativa_cadastro import TentativaCadastro
from app.routers import auth
from app.services import cadastro_throttle


def _cadastrar(client, i, ip="203.0.113.7", **extra):
    return client.post("/auth/register", json={"email": f"p{i}@estalo.dev", "password": "uma-senha-boa-9"},
                       headers={"x-vercel-forwarded-for": ip, **extra})


def test_cadastro_em_serie_do_mesmo_lugar_para(client, db_session):
    codigos = [_cadastrar(client, i).status_code for i in range(cadastro_throttle.MAX_POR_HORA + 2)]
    assert codigos == [201] * cadastro_throttle.MAX_POR_HORA + [429, 429]
    assert db_session.query(User).count() == cadastro_throttle.MAX_POR_HORA


def test_outro_lugar_continua_podendo(client):
    for i in range(cadastro_throttle.MAX_POR_HORA + 1):
        _cadastrar(client, i)
    assert _cadastrar(client, 99, ip="198.51.100.4").status_code == 201


def test_trocar_o_outro_cabecalho_nao_engana(client):
    codigos = [_cadastrar(client, i, **{"x-real-ip": f"10.0.0.{i}"}).status_code
               for i in range(cadastro_throttle.MAX_POR_HORA + 1)]
    assert codigos[-1] == 429


def test_email_repetido_tambem_conta(client):
    codigos = [_cadastrar(client, 1).status_code for _ in range(cadastro_throttle.MAX_POR_HORA + 1)]
    assert codigos[1] == 400 and codigos[-1] == 429


def test_libera_depois_de_uma_hora_e_apaga_depois_de_um_dia(client, db_session, monkeypatch):
    for i in range(cadastro_throttle.MAX_POR_HORA + 1):
        _cadastrar(client, i)
    agora = cadastro_throttle._agora()
    monkeypatch.setattr(cadastro_throttle, "_agora", lambda: agora + timedelta(minutes=61))
    assert _cadastrar(client, 50).status_code == 201
    monkeypatch.setattr(cadastro_throttle, "_agora", lambda: agora + timedelta(hours=26))
    assert _cadastrar(client, 51).status_code == 201
    assert db_session.query(TentativaCadastro).count() == 1


def test_nao_guarda_o_ip(client, db_session):
    _cadastrar(client, 1)
    assert "203.0.113.7" not in db_session.query(TentativaCadastro).one().origem


def test_sem_a_tabela_o_cadastro_continua(client, db_session):
    TentativaCadastro.__table__.drop(db_session.get_bind())
    assert _cadastrar(client, 1).status_code == 201


# ------------------------------------------------------------------- Sentry

@pytest.fixture()
def eventos():
    """O SDK de verdade, com a nossa configuração; nada sai da máquina."""
    capturados = []
    opcoes = opcoes_do_sentry("https://chave@localhost/1", "teste")
    sentry_sdk.init(**{**opcoes, "traces_sample_rate": 0},
                    before_send=lambda e, h: (capturados.append(e), None)[1])
    yield capturados
    sentry_sdk.init(dsn="")


def test_erro_no_cadastro_ou_na_troca_de_senha_nao_leva_segredo(client, eventos, monkeypatch):
    # Sorteadas: o evento traz linhas do código-fonte, e uma senha escrita
    # aqui apareceria nele sem ter vazado de lugar nenhum.
    atual, nova, outra = (uuid.uuid4().hex for _ in range(3))
    c = TestClient(app, raise_server_exceptions=False)
    c.post("/auth/register", json={"email": "a@estalo.dev", "password": atual})
    cracha = c.post("/auth/login", data={"username": "a@estalo.dev", "password": atual}).json()["access_token"]

    def quebra(*a, **k):
        raise RuntimeError("banco caiu")
    monkeypatch.setattr(auth, "hash_password", quebra)
    r1 = c.post("/auth/change-password", json={"senha_atual": atual, "senha_nova": nova},
                headers={"Authorization": f"Bearer {cracha}"})
    r2 = c.post("/auth/register", json={"email": "z@estalo.dev", "password": outra})

    assert (r1.status_code, r2.status_code) == (500, 500)
    assert len(eventos) == 2                       # o erro continua chegando
    texto = json.dumps(eventos, default=str)
    assert "banco caiu" in texto
    assert not [s for s in (atual, nova, outra, cracha) if s in texto]
