"""Voz do tutor: a explicação em MP3 na voz "nova", guardada pelo texto."""
import pytest

from app.services import tutor_voz as servico
from app.services.tts import TTSError
from tests.test_gravacao_no_servidor import _autenticar


@pytest.fixture()
def auth(client):
    return _autenticar(client, "tutor-voz@estalo.dev")


@pytest.fixture()
def blob(monkeypatch):
    """Blob de mentira em memória; conta quantas vezes a OpenAI foi chamada."""
    guardados, chamadas = {}, []
    monkeypatch.setattr(servico, "_guardado", lambda caminho: guardados.get(caminho))
    monkeypatch.setattr(servico.audio_storage, "guardar", lambda caminho, mp3: guardados.__setitem__(caminho, mp3))

    def gerar(texto):
        chamadas.append(texto)
        return b"ID3-mp3-de-" + texto.encode()
    monkeypatch.setattr(servico, "_gerar", gerar)
    return {"guardados": guardados, "chamadas": chamadas}


def _voz(client, auth, texto):
    return client.post("/tutor/voz", headers=auth, json={"texto": texto})


def test_gera_uma_vez_e_depois_le_do_guardado(client, auth, blob):
    r = _voz(client, auth, "Intune gerencia dispositivos.\nÚltimo parágrafo.")
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "audio/mpeg"
    assert r.content.startswith(b"ID3")
    # Mesmo texto com espaços e linhas em branco diferentes: mesmo arquivo.
    r2 = _voz(client, auth, "  Intune  gerencia dispositivos.\n\n\nÚltimo parágrafo. ")
    assert r2.content == r.content
    assert blob["chamadas"] == ["Intune gerencia dispositivos.\nÚltimo parágrafo."]
    assert all(c.startswith("tutor-voz/v1-nova/") for c in blob["guardados"])


def test_texto_diferente_e_arquivo_diferente(client, auth, blob):
    _voz(client, auth, "Primeira explicação.")
    _voz(client, auth, "Segunda explicação.")
    assert len(blob["chamadas"]) == 2 and len(blob["guardados"]) == 2


def test_sem_cota_nao_chama_a_openai(client, auth, blob, monkeypatch):
    monkeypatch.setattr(servico, "check_and_consume_tokens", lambda *a: False)
    r = _voz(client, auth, "Explicação nova.")
    assert r.status_code == 429
    assert blob["chamadas"] == []


def test_guardado_nao_gasta_cota(client, auth, blob, monkeypatch):
    _voz(client, auth, "Explicação.")
    monkeypatch.setattr(servico, "check_and_consume_tokens", lambda *a: pytest.fail("não devia cobrar"))
    assert _voz(client, auth, "Explicação.").status_code == 200


def test_openai_fora_vira_503(client, auth, blob, monkeypatch):
    def falha(texto):
        raise TTSError("OpenAI TTS recusou (500)")
    monkeypatch.setattr(servico, "_gerar", falha)
    r = _voz(client, auth, "Explicação.")
    assert r.status_code == 503
    assert blob["guardados"] == {}


def test_texto_so_de_espacos_e_recusado(client, auth, blob):
    assert _voz(client, auth, "   \n  ").status_code == 422
    assert blob["chamadas"] == []


def test_precisa_de_login(client, blob):
    assert client.post("/tutor/voz", json={"texto": "x"}).status_code == 401


def test_texto_enorme_e_cortado_no_limite(client, auth, blob):
    _voz(client, auth, "a" * 7000)
    assert len(blob["chamadas"][0]) == servico.LIMITE_CHARS
