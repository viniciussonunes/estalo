"""
Ouvir: voz reserva pela OpenAI (desde 2026-12-18).

A Gemini do Estalo está no plano gratuito e o limite diário de voz acaba.
O que estes testes seguram:

  - **Um episódio nunca mistura vozes.** Quem grava o primeiro bloco grava
    o episódio inteiro.
  - **A Gemini caindo no começo:** o episódio nasce na OpenAI.
  - **A Gemini caindo no meio:** primeiro espera, como sempre; esgotadas as
    esperas, regrava o episódio INTEIRO na OpenAI em vez de desistir.
  - **Teto:** 20 min de voz reserva por pessoa em 24h; acima disso, volta
    ao comportamento antigo.

Nada fala com a rede: a voz da OpenAI e a fila são simuladas.
"""
from datetime import datetime, timedelta

import pytest

from app.core.config import settings
from app.models import DeckAudio
from app.routers import audio as rota
from app.services import audio_storage, tts
from app.services.tts import TTSError
from tests.test_gravacao_no_servidor import PCM, ROTEIRO, _autenticar, _deck, _rodar_ultimo, servidor  # noqa: F401


@pytest.fixture()
def com_openai(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "sk-teste")


def _provedores(servidor):
    return [c.kwargs.get("provedor", tts.PROVEDOR_GEMINI) for c in servidor["tts"].call_args_list]


def _gemini_fora(servidor):
    def falsa(*a, provedor=tts.PROVEDOR_GEMINI, **k):
        if provedor == tts.PROVEDOR_GEMINI:
            raise TTSError("429")
        return PCM, 24000
    servidor["tts"].side_effect = falsa


def _blocos(db_session, deck_id):
    db_session.expire_all()
    return db_session.query(DeckAudio).filter(DeckAudio.deck_id == deck_id).one()


# ------------------------------------------------------------- unidade

def test_bloco_openai_emenda_as_falas_com_as_vozes_escolhidas(monkeypatch, com_openai):
    pedidos = []

    def fala(texto, voz, timeout):
        pedidos.append((texto, voz))
        return b"\x01\x00" * 100
    monkeypatch.setattr(tts, "_fala_openai", fala)
    falas = [{"quem": "Rafael", "texto": "Pergunta?"},
             {"quem": "Beatriz", "texto": "E você?", "pausa": True},
             {"quem": "Beatriz", "texto": "Resposta."}]
    pcm, taxa = tts._bloco_openai(falas, {"Rafael": tts.VOZ_HOMEM, "Beatriz": tts.VOZ_MULHER}, 20)
    assert taxa == tts.TAXA_PADRAO
    assert sorted(pedidos) == sorted([("Pergunta?", "echo"), ("E você?", "nova"), ("Resposta.", "nova")])
    esperado = (3 * 200 + len(tts.silencio(tts.INTERVALO_ENTRE_FALAS_S, taxa))
                + len(tts.silencio(tts.PAUSA_PARA_PENSAR_S, taxa)))
    assert len(pcm) == esperado and len(pcm) % 2 == 0


def test_fala_da_openai_tira_o_byte_desalinhado(monkeypatch, com_openai):
    class Resp:
        status_code = 200
        content = b"\x01\x00\x02"
    monkeypatch.setattr(tts.httpx, "post", lambda *a, **k: Resp())
    assert tts._fala_openai("oi", "echo", 5) == b"\x01\x00"


def test_sem_chave_da_openai_nao_ha_reserva(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")
    with pytest.raises(TTSError):
        tts._bloco_openai([{"quem": "Rafael", "texto": "Oi"}], {"Rafael": tts.VOZ_HOMEM}, 10)


# ------------------------------------------------------------- servidor

def test_gemini_fora_no_comeco_o_episodio_nasce_na_openai(client, servidor, com_openai, db_session):
    auth = _autenticar(client, "r_comeco@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    _gemini_fora(servidor)
    assert _rodar_ultimo(client, servidor) == "bloco_0"
    assert _rodar_ultimo(client, servidor) == "pronto"
    # O 2º bloco foi direto pra OpenAI: nada de Gemini no meio do episódio.
    assert _provedores(servidor) == ["gemini", "openai", "openai"]
    assert [b["voz"] for b in _blocos(db_session, deck["id"]).blocos_mp3] == ["openai", "openai"]


def test_episodio_da_gemini_continua_na_gemini(client, servidor, com_openai, db_session):
    auth = _autenticar(client, "r_gemini@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    assert _rodar_ultimo(client, servidor) == "bloco_0"

    # A Gemini cai no 2º bloco: espera (não troca de voz no meio)...
    _gemini_fora(servidor)
    assert _rodar_ultimo(client, servidor) == "esperando"
    assert "openai" not in _provedores(servidor)
    # ...e volta: o episódio termina inteiro na Gemini.
    servidor["tts"].side_effect = None
    assert _rodar_ultimo(client, servidor) == "pronto"
    assert [b["voz"] for b in _blocos(db_session, deck["id"]).blocos_mp3] == ["gemini", "gemini"]


def test_gemini_nao_volta_o_episodio_inteiro_e_regravado_na_openai(client, servidor, com_openai, db_session):
    auth = _autenticar(client, "r_meio@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    assert _rodar_ultimo(client, servidor) == "bloco_0"
    audio = _blocos(db_session, deck["id"])
    versao, url_velha = audio.created_at, audio.blocos_mp3[0]["url"]

    _gemini_fora(servidor)
    for _ in rota.ATRASOS_S:
        assert _rodar_ultimo(client, servidor) == "esperando"
    assert _rodar_ultimo(client, servidor) == "reserva"
    audio = _blocos(db_session, deck["id"])
    assert audio.blocos_mp3 == [None, None] and audio.created_at != versao
    audio_storage.apagar.assert_called_with([url_velha])

    assert _rodar_ultimo(client, servidor) == "bloco_0"
    assert _rodar_ultimo(client, servidor) == "pronto"
    assert [b["voz"] for b in _blocos(db_session, deck["id"]).blocos_mp3] == ["openai", "openai"]
    assert client.get(f"/decks/{deck['id']}/audio", headers=auth).json()["gravacao"] is None


def test_acima_do_teto_a_reserva_nao_entra(client, servidor, com_openai, db_session, monkeypatch):
    auth = _autenticar(client, "r_teto@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro

    monkeypatch.setattr(rota, "_segundos_na_reserva", lambda uid, db: rota.TETO_RESERVA_S)
    _gemini_fora(servidor)
    assert _rodar_ultimo(client, servidor) == "esperando"
    assert "openai" not in _provedores(servidor)


def test_teto_conta_so_a_voz_reserva_das_ultimas_24h(client, servidor, com_openai, db_session):
    auth = _autenticar(client, "r_conta@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    audio = _blocos(db_session, deck["id"])
    agora, ontem = datetime.utcnow(), datetime.utcnow() - timedelta(hours=25)
    audio.blocos_mp3 = [
        {"url": "u1", "amostras": 24000 * 60, "taxa": 24000, "bytes": 1, "voz": "openai", "em": agora.isoformat()},
        {"url": "u2", "amostras": 24000 * 600, "taxa": 24000, "bytes": 1, "voz": "openai", "em": ontem.isoformat()},
    ]
    db_session.commit()
    user_id = db_session.query(rota.Deck).get(deck["id"]).owner_id
    assert rota._segundos_na_reserva(user_id, db_session) == pytest.approx(60)


def test_bloco_longo_da_reserva_so_recusa_o_app_que_recebe_pcm_cru(client, servidor, com_openai):
    auth = _autenticar(client, "r_pcm@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/roteiro", headers=auth)
    grande = b"\x00\x00" * (tts.BYTES_MAX_RESPOSTA // 2 + 1000)
    servidor["tts"].return_value = (grande, 24000)

    assert client.post(f"/decks/{deck['id']}/audio/bloco/0", headers=auth).status_code == 503
    r = client.post(f"/decks/{deck['id']}/audio/bloco/1?formato=mp3", headers=auth)
    assert r.status_code == 200 and r.headers["content-type"] == "audio/mpeg"
