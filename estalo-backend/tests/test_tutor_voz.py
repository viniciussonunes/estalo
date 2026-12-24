"""Voz do tutor: Kore da Gemini primeiro, "nova" da OpenAI de reserva, guardada pelo texto."""
import pytest

from app.services import tutor_voz as servico
from app.services.tts import TTSError
from tests.test_gravacao_no_servidor import _autenticar


@pytest.fixture()
def auth(client):
    return _autenticar(client, "tutor-voz@estalo.dev")


@pytest.fixture()
def blob(monkeypatch):
    """Blob de mentira em memória; conta quantas vezes a voz foi gerada."""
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
    assert all(c.startswith("tutor-voz/v2/") for c in blob["guardados"])


def test_texto_diferente_e_arquivo_diferente(client, auth, blob):
    _voz(client, auth, "Primeira explicação.")
    _voz(client, auth, "Segunda explicação.")
    assert len(blob["chamadas"]) == 2 and len(blob["guardados"]) == 2


def test_sem_cota_nao_gera_voz(client, auth, blob, monkeypatch):
    monkeypatch.setattr(servico, "check_and_consume_tokens", lambda *a: False)
    r = _voz(client, auth, "Explicação nova.")
    assert r.status_code == 429
    assert blob["chamadas"] == []


def test_guardado_nao_gasta_cota(client, auth, blob, monkeypatch):
    _voz(client, auth, "Explicação.")
    monkeypatch.setattr(servico, "check_and_consume_tokens", lambda *a: pytest.fail("não devia cobrar"))
    assert _voz(client, auth, "Explicação.").status_code == 200


def test_sem_voz_vira_503(client, auth, blob, monkeypatch):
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


# --- Gemini primeiro, OpenAI de reserva (igual ao podcast) -----------------

@pytest.fixture()
def provedores(monkeypatch):
    """Gemini e OpenAI de mentira: registram o que gravaram."""
    from app.core.config import settings
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "g")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "o")
    estado = {"gemini": [], "openai": [], "gemini_falha": set(), "taxas": {}}

    def chamar(falas, vozes, modelo, formato, timeout):
        (quem, texto), = falas
        assert vozes == {quem: "Kore"}
        estado["gemini"].append((modelo, texto))
        if modelo in estado["gemini_falha"]:
            raise TTSError(f"{modelo} indisponível (status 429)")
        return b"\x01\x00" * 10, estado["taxas"].get(texto, 24000)
    monkeypatch.setattr(servico, "_chamar_modelo", chamar)

    def openai(texto):
        estado["openai"].append(texto)
        return b"ID3-nova"
    monkeypatch.setattr(servico, "_openai", openai)
    monkeypatch.setattr(servico.audio_storage, "codificar_mp3", lambda pcm, taxa: b"ID3-kore-" + pcm)
    return estado


def test_gemini_grava_com_a_kore_e_nao_chama_a_openai(provedores):
    mp3 = servico._gerar("Intune gerencia dispositivos.")
    assert mp3.startswith(b"ID3-kore-")
    assert [t for _, t in provedores["gemini"]] == ["Intune gerencia dispositivos."]
    assert provedores["openai"] == []


def test_modelo_novo_cai_e_o_proximo_da_gemini_assume(provedores):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].add(TTS_MODELOS[0][0])
    assert servico._gerar("Explicação.").startswith(b"ID3-kore-")
    assert [m for m, _ in provedores["gemini"]] == [TTS_MODELOS[0][0], TTS_MODELOS[1][0]]
    assert provedores["openai"] == []


def test_gemini_toda_fora_a_explicacao_inteira_vai_pra_nova(provedores):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    texto = "Primeiro parágrafo.\nSegundo parágrafo."
    assert servico._gerar(texto) == b"ID3-nova"
    assert provedores["openai"] == [texto]


def test_trechos_com_taxas_diferentes_vao_pra_reserva(provedores, monkeypatch):
    monkeypatch.setattr(servico, "CHARS_POR_TRECHO", 20)
    provedores["taxas"]["Segundo parágrafo."] = 48000
    assert servico._gerar("Primeiro parágrafo.\nSegundo parágrafo.") == b"ID3-nova"


def test_explicacao_longa_e_picada_entre_paragrafos_e_emendada(provedores, monkeypatch):
    monkeypatch.setattr(servico, "CHARS_POR_TRECHO", 40)
    texto = "Um parágrafo curto.\nOutro curto.\nUm parágrafo bem maior. Tem duas frases longas aqui."
    assert servico.trechos(texto) == [
        "Um parágrafo curto.\nOutro curto.",
        "Um parágrafo bem maior.",
        "Tem duas frases longas aqui.",
    ]
    mp3 = servico._gerar(texto)
    assert len(provedores["gemini"]) == 3
    # três trechos de 20 bytes + duas pausas entre eles
    pausa = len(servico.silencio(servico.PAUSA_ENTRE_TRECHOS_S, 24000))
    assert len(mp3) == len(b"ID3-kore-") + 3 * 20 + 2 * pausa


def test_sem_nenhuma_voz_levanta_erro(provedores, monkeypatch):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    def falha(texto):
        raise TTSError("OpenAI TTS recusou (500)")
    monkeypatch.setattr(servico, "_openai", falha)
    with pytest.raises(TTSError):
        servico._gerar("Explicação.")
