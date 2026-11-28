"""
Ouvir: gravação conduzida pelo SERVIDOR (fila QStash), desde 28/11/2026.

Antes, quem pedia bloco por bloco era o celular -- apagar a tela parava
a gravação. O que estes testes seguram:

  - **Sem fila, nada muda.** Sem QStash (dev, testes, ou a fila
    recusando), POST /gravar responde em_segundo_plano=false e o app grava
    do jeito antigo. Nunca é erro pra quem estuda.
  - **A corrente anda sozinha até o fim.** Roteiro, cada bloco, e a
    gravação sai da tabela quando o áudio inteiro está no Blob.
  - **O 429 do Google é espera, não falha.** O passo se reagenda com
    atraso crescente e, esgotadas as esperas, para com uma frase.
  - **Cota do Estalo estourada para na hora** (insistir não adianta até
    a meia-noite).
  - **Passo velho não grava por cima.** Cancelar, refazer ou excluir o
    deck tornam os passos já agendados inofensivos.
  - **Só a fila chama o passo** (assinatura), e uma gravação que parou de
    dar sinal de vida não fica dizendo "Gravando…" pra sempre.

A fila e o Blob são simulados: a suíte não fala com a rede.
"""
import json
from contextlib import ExitStack
from datetime import datetime, timedelta
from unittest.mock import patch

import pytest

from app.models import GravacaoAudio
from app.routers import audio as rota
from app.services import audio_storage, fila
from app.services.ai import QuotaExceededError
from app.services.tts import TTSError

ROTEIRO = [
    {"titulo": "Abertura", "falas": [{"quem": "Rafael", "texto": "Oi?"}, {"quem": "Beatriz", "texto": "Olá."}]},
    {"titulo": "Fim", "falas": [{"quem": "Rafael", "texto": "E aí?"}, {"quem": "Beatriz", "texto": "Fim."}]},
]
PCM = b"\x10\x00\x20\x00" * 6000


def _autenticar(client, email):
    client.post("/auth/register", json={"email": email, "password": "senha-de-teste-2026"})
    login = client.post("/auth/login", data={"username": email, "password": "senha-de-teste-2026"})
    return {"Authorization": f"Bearer {login.json()['access_token']}"}


def _deck(client, auth):
    deck = client.post("/decks", json={"title": "Farmacologia"}, headers=auth).json()
    client.post(f"/decks/{deck['id']}/cards", json={"front": "P", "back": "R"}, headers=auth)
    return deck


@pytest.fixture()
def servidor():
    """Fila e Blob "configurados": cada publicação vai pra uma lista, e o
    Blob guarda tudo com uma URL previsível. IA e TTS também simulados."""
    publicados: list[dict] = []

    def publicar(corpo, atraso_s=0, dedup=None):
        publicados.append({"corpo": corpo, "atraso_s": atraso_s, "dedup": dedup})
        return True

    with ExitStack() as pilha:
        pilha.enter_context(patch.object(fila, "disponivel", return_value=True))
        pilha.enter_context(patch.object(fila, "publicar", side_effect=publicar))
        pilha.enter_context(patch.object(fila, "assinatura_valida", return_value=True))
        pilha.enter_context(patch.object(audio_storage, "blob_disponivel", return_value=True))
        pilha.enter_context(patch.object(audio_storage, "guardar",
                                         side_effect=lambda caminho, mp3: f"https://blob.test/{caminho}"))
        pilha.enter_context(patch.object(audio_storage, "apagar"))
        roteiro = pilha.enter_context(patch("app.routers.audio.gerar_roteiro", return_value=ROTEIRO))
        tts = pilha.enter_context(patch("app.routers.audio.sintetizar_bloco", return_value=(PCM, 24000)))
        yield {"publicados": publicados, "roteiro": roteiro, "tts": tts}


def _rodar_ultimo(client, servidor):
    """A fila entregando o último passo publicado."""
    corpo = servidor["publicados"][-1]["corpo"]
    r = client.post("/interno/audio/passo", content=json.dumps(corpo), headers={"Upstash-Signature": "x"})
    assert r.status_code == 200
    return r.json()["resultado"]


# ------------------------------------------------------------- começar

def test_sem_fila_o_app_grava_como_antes(client):
    auth = _autenticar(client, "s_semfila@estalo.dev")
    deck = _deck(client, auth)
    with patch.object(fila, "publicar") as publicar:
        r = client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert r.status_code == 200
    assert r.json()["em_segundo_plano"] is False
    publicar.assert_not_called()


def test_sem_blob_tambem_fica_com_o_app(client, servidor):
    auth = _autenticar(client, "s_semblob@estalo.dev")
    deck = _deck(client, auth)
    with patch.object(audio_storage, "blob_disponivel", return_value=False):
        r = client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert r.json()["em_segundo_plano"] is False
    assert servidor["publicados"] == []


def test_fila_recusando_devolve_pro_app(client, servidor, db_session):
    auth = _autenticar(client, "s_recusa@estalo.dev")
    deck = _deck(client, auth)
    with patch.object(fila, "publicar", return_value=False):
        r = client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert r.json()["em_segundo_plano"] is False
    assert db_session.get(GravacaoAudio, deck["id"]) is None  # não fica "gravando" fantasma


def test_gravar_responde_na_hora_e_agenda_o_primeiro_passo(client, servidor):
    auth = _autenticar(client, "s_comeca@estalo.dev")
    deck = _deck(client, auth)
    r = client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)

    assert r.json()["em_segundo_plano"] is True
    assert r.json()["gravacao"] == {"status": "gravando", "erro": None, "etapa": "roteiro"}
    assert len(servidor["publicados"]) == 1
    servidor["roteiro"].assert_not_called()  # nada de IA dentro do pedido do app
    estado = client.get(f"/decks/{deck['id']}/audio", headers=auth).json()
    assert estado["gravacao"]["status"] == "gravando"


def test_dois_toques_nao_comecam_duas_gravacoes(client, servidor):
    auth = _autenticar(client, "s_doistoques@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert len(servidor["publicados"]) == 1


def test_deck_sem_cards_e_400(client, servidor):
    auth = _autenticar(client, "s_vazio@estalo.dev")
    deck = client.post("/decks", json={"title": "Vazio"}, headers=auth).json()
    assert client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth).status_code == 400


# ------------------------------------------------------------- a corrente

def test_a_corrente_anda_sozinha_ate_o_fim(client, servidor, db_session):
    auth = _autenticar(client, "s_fim@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)

    assert _rodar_ultimo(client, servidor) == "roteiro"
    assert _rodar_ultimo(client, servidor) == "bloco_0"
    assert _rodar_ultimo(client, servidor) == "pronto"   # o último bloco conclui

    estado = client.get(f"/decks/{deck['id']}/audio", headers=auth).json()
    assert estado["blocos_no_servidor"] == estado["total_blocos"] == 2
    assert estado["gravacao"] is None
    assert servidor["tts"].call_count == 2
    # Cada passo agendou o seguinte sem espera, com id de deduplicação próprio.
    assert [p["atraso_s"] for p in servidor["publicados"]] == [0, 0, 0]
    assert len({p["dedup"] for p in servidor["publicados"]}) == 3


def test_retomar_pula_o_que_ja_esta_no_servidor(client, servidor):
    """Gravação interrompida (erro, parada): gravar de novo continua do
    bloco que faltava, sem reescrever o roteiro nem regravar o que existe."""
    auth = _autenticar(client, "s_retoma@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    _rodar_ultimo(client, servidor)  # bloco 0

    with patch.object(rota, "_parada", return_value=True):
        client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert _rodar_ultimo(client, servidor) == "pronto"
    assert servidor["roteiro"].call_count == 1
    assert servidor["tts"].call_count == 2


# ------------------------------------------------------------- 429 e cota

def test_429_do_google_reagenda_com_espera_crescente(client, servidor, db_session):
    auth = _autenticar(client, "s_429@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    servidor["tts"].side_effect = TTSError("Nenhum modelo de TTS respondeu (429)")
    assert _rodar_ultimo(client, servidor) == "esperando"
    assert _rodar_ultimo(client, servidor) == "esperando"
    atrasos = [p["atraso_s"] for p in servidor["publicados"][-2:]]
    assert atrasos == rota.ATRASOS_S[:2]
    assert servidor["publicados"][-1]["corpo"]["tentativa"] == 2

    # O Google volta: a tentativa zera e a corrente segue.
    servidor["tts"].side_effect = None
    assert _rodar_ultimo(client, servidor) == "bloco_0"
    assert servidor["publicados"][-1]["corpo"]["tentativa"] == 0


def test_429_sem_fim_para_com_uma_frase(client, servidor):
    auth = _autenticar(client, "s_desiste@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    servidor["tts"].side_effect = TTSError("429")
    for _ in rota.ATRASOS_S:
        assert _rodar_ultimo(client, servidor) == "esperando"
    publicados_antes = len(servidor["publicados"])
    assert _rodar_ultimo(client, servidor) == "erro"
    assert len(servidor["publicados"]) == publicados_antes  # parou de agendar

    gravacao = client.get(f"/decks/{deck['id']}/audio", headers=auth).json()["gravacao"]
    assert gravacao == {"status": "erro", "erro": rota.MENSAGEM_DESISTIU, "etapa": None}


def test_cota_do_estalo_estourada_para_na_hora(client, servidor):
    auth = _autenticar(client, "s_cota@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    servidor["tts"].side_effect = QuotaExceededError("Limite diário de uso da IA atingido.")
    publicados_antes = len(servidor["publicados"])
    assert _rodar_ultimo(client, servidor) == "erro"
    assert len(servidor["publicados"]) == publicados_antes
    gravacao = client.get(f"/decks/{deck['id']}/audio", headers=auth).json()["gravacao"]
    assert gravacao["erro"] == "Limite diário de uso da IA atingido."


def test_blob_recusando_tambem_espera(client, servidor):
    auth = _autenticar(client, "s_blobfora@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    with patch.object(audio_storage, "guardar", return_value=None):
        assert _rodar_ultimo(client, servidor) == "esperando"


# ------------------------------------------------------------- passos velhos

def test_remover_o_audio_cancela_a_gravacao(client, servidor, db_session):
    auth = _autenticar(client, "s_cancela@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    client.delete(f"/decks/{deck['id']}/audio", headers=auth)
    assert _rodar_ultimo(client, servidor) == "ignorado"
    servidor["tts"].assert_not_called()


def test_refazer_torna_os_passos_velhos_inofensivos(client, servidor):
    auth = _autenticar(client, "s_refaz@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    passo_velho = servidor["publicados"][-1]["corpo"]

    client.post(f"/decks/{deck['id']}/audio/gravar?refazer=true", headers=auth)
    assert len(servidor["publicados"]) == 2
    r = client.post("/interno/audio/passo", content=json.dumps(passo_velho), headers={"Upstash-Signature": "x"})
    assert r.json()["resultado"] == "ignorado"


def test_refazer_reescreve_o_roteiro(client, servidor):
    auth = _autenticar(client, "s_reescreve@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    for _ in range(3):
        _rodar_ultimo(client, servidor)
    r = client.post(f"/decks/{deck['id']}/audio/gravar?refazer=true", headers=auth)
    # Os blocos velhos ainda estão lá: a tela precisa saber que não é o áudio novo.
    assert r.json()["blocos_no_servidor"] == 2
    assert r.json()["gravacao"]["etapa"] == "roteiro"
    assert _rodar_ultimo(client, servidor) == "roteiro"
    assert client.get(f"/decks/{deck['id']}/audio", headers=auth).json()["gravacao"]["etapa"] == "audio"
    assert servidor["roteiro"].call_count == 2
    assert client.get(f"/decks/{deck['id']}/audio", headers=auth).json()["blocos_no_servidor"] == 0


def test_excluir_o_deck_leva_a_gravacao(client, servidor, db_session):
    auth = _autenticar(client, "s_deck@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    client.delete(f"/decks/{deck['id']}", headers=auth)
    db_session.expire_all()
    assert db_session.get(GravacaoAudio, deck["id"]) is None
    assert _rodar_ultimo(client, servidor) == "ignorado"


# ------------------------------------------------------------- guarda

def test_passo_sem_assinatura_valida_e_401(client):
    r = client.post("/interno/audio/passo", content=json.dumps({"deck_id": 1, "token": "x"}),
                    headers={"Upstash-Signature": "falsa"})
    assert r.status_code == 401


def test_passo_nao_aparece_na_documentacao_publica(client):
    assert "/interno/audio/passo" not in client.get("/openapi.json").json()["paths"]


def test_gravacao_sem_sinal_de_vida_vira_erro(client, servidor, db_session):
    """A corrente quebrou (a fila desistiu de um passo): a tela não pode
    ficar em "Gravando…" pra sempre."""
    auth = _autenticar(client, "s_parada@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    gravacao = db_session.get(GravacaoAudio, deck["id"])
    gravacao.atualizado_em = datetime.utcnow() - timedelta(seconds=rota.PARADA_APOS_S + 1)
    db_session.commit()

    estado = client.get(f"/decks/{deck['id']}/audio", headers=auth).json()
    assert estado["gravacao"] == {"status": "erro", "erro": rota.MENSAGEM_PAROU, "etapa": None}
    # E tocar em Gravar recomeça, em vez de responder "já está gravando".
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    assert len(servidor["publicados"]) == 2


def test_assinatura_de_verdade(monkeypatch):
    """A verificação real da QStash (JWT assinado com a chave)."""
    import base64
    import hashlib
    import time

    import jwt

    monkeypatch.setenv("QSTASH_CURRENT_SIGNING_KEY", "chave-atual")
    monkeypatch.setenv("QSTASH_NEXT_SIGNING_KEY", "chave-proxima")
    corpo = '{"deck_id": 1}'
    hash_corpo = base64.urlsafe_b64encode(hashlib.sha256(corpo.encode()).digest()).decode().rstrip("=")
    agora = int(time.time())
    claims = {"iss": "Upstash", "sub": "https://estalo-api.vercel.app/interno/audio/passo",
              "exp": agora + 300, "nbf": agora, "iat": agora, "jti": "1", "body": hash_corpo}

    assert fila.assinatura_valida(jwt.encode(claims, "chave-atual", algorithm="HS256"), corpo)
    assert fila.assinatura_valida(jwt.encode(claims, "chave-proxima", algorithm="HS256"), corpo)
    assert not fila.assinatura_valida(jwt.encode(claims, "chave-errada", algorithm="HS256"), corpo)
    assert not fila.assinatura_valida(jwt.encode(claims, "chave-atual", algorithm="HS256"), corpo + " ")
    assert not fila.assinatura_valida(None, corpo)
