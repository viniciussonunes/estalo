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
    guardados, chamadas, vozes = {}, [], []
    monkeypatch.setattr(servico, "_guardado", lambda caminho: guardados.get(caminho))
    monkeypatch.setattr(servico.audio_storage, "guardar", lambda caminho, mp3: guardados.__setitem__(caminho, mp3))

    def gerar(texto, voz=None, reserva=True):
        chamadas.append(texto)
        vozes.append(voz)
        p = [i * 1.5 for i in range(len(texto.split("\n")))]
        marcas = {"p": p, "f": p + [9.0]}
        return servico.com_marcas(b"mp3-de-" + texto.encode(), marcas), marcas
    monkeypatch.setattr(servico, "_gerar", gerar)
    return {"guardados": guardados, "chamadas": chamadas, "vozes": vozes}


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
    assert all(c.startswith("tutor-voz/v4/") for c in blob["guardados"])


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
    def falha(texto, voz=None):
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


def test_marcas_vem_no_cabecalho_ao_gerar_e_ao_ler_do_guardado(client, auth, blob):
    texto = "Primeiro.\nSegundo.\nTerceiro."
    r = _voz(client, auth, texto)
    assert r.headers["x-marcas"] == "0,1.5,3"
    assert r.headers["x-frases"] == "0,1.5,3,9"
    r2 = _voz(client, auth, texto)
    assert len(blob["chamadas"]) == 1
    assert r2.headers["x-marcas"] == "0,1.5,3"
    assert r2.headers["x-frases"] == "0,1.5,3,9"


def test_marcas_ficam_dentro_do_mp3():
    marcas = {"p": [0.0, 6.12, 15.92], "f": [0.0, 3.1, 6.12, 15.92]}
    mp3 = servico.com_marcas(b"\xff\xfbquadros", marcas)
    assert mp3.startswith(b"ID3") and mp3.endswith(b"\xff\xfbquadros")
    assert servico.marcas_do(mp3) == marcas
    # Arquivo da v3 (só parágrafos, numa lista) ainda é lido.
    assert servico.marcas_do(servico.com_marcas(b"x", [0.0, 2.0])) == {"p": [0.0, 2.0], "f": None}
    assert servico.marcas_do(b"\xff\xfbsem-id3") is None


# --- Gemini primeiro, OpenAI de reserva (igual ao podcast) -----------------

TAXA = 24000
FALA = b"\x00\x40" * int(TAXA * 0.5)     # meio segundo de "voz" alta
CALADO = b"\x00\x00" * int(TAXA * 0.4)   # pausa de 0,4 s


@pytest.fixture()
def provedores(monkeypatch):
    """Gemini e OpenAI de mentira: registram o que gravaram."""
    from app.core.config import settings
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "g")
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "o")
    estado = {"gemini": [], "openai": [], "gemini_falha": set(), "taxas": {}, "audio": {}}

    def chamar(falas, vozes, modelo, formato, timeout):
        (quem, texto), = falas
        assert vozes == {quem: "Kore"}
        estado["gemini"].append((modelo, texto))
        if modelo in estado["gemini_falha"]:
            raise TTSError(f"{modelo} indisponível (status 429)")
        return estado["audio"].get(texto, FALA), estado["taxas"].get(texto, TAXA)
    monkeypatch.setattr(servico, "_chamar_modelo", chamar)

    def openai(texto):
        estado["openai"].append(texto)
        return FALA, TAXA
    monkeypatch.setattr(servico, "_trecho_openai", openai)
    monkeypatch.setattr(servico.audio_storage, "codificar_mp3", lambda pcm, taxa: b"MP3" + pcm)
    return estado


def _so_audio(mp3):
    return mp3[mp3.index(b"MP3") + 3:]


def test_gemini_grava_com_a_kore_e_nao_chama_a_openai(provedores):
    mp3, marcas = servico._gerar("Intune gerencia dispositivos.")
    assert _so_audio(mp3) == FALA
    assert marcas == {"p": [0.0], "f": [0.0], "v": "gemini"} and servico.marcas_do(mp3) == marcas
    assert [t for _, t in provedores["gemini"]] == ["Intune gerencia dispositivos."]
    assert provedores["openai"] == []


def test_modelo_novo_cai_e_o_proximo_da_gemini_assume(provedores):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].add(TTS_MODELOS[0][0])
    servico._gerar("Explicação.")
    assert [m for m, _ in provedores["gemini"]] == [TTS_MODELOS[0][0], TTS_MODELOS[1][0]]
    assert provedores["openai"] == []


def test_gemini_toda_fora_a_explicacao_inteira_vai_pra_nova(provedores):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    texto = "Primeiro parágrafo.\nSegundo parágrafo."
    mp3, marcas = servico._gerar(texto)
    assert provedores["openai"] == [texto]
    assert _so_audio(mp3) == FALA and len(marcas["p"]) == 2


def test_trechos_com_taxas_diferentes_vao_pra_reserva(provedores, monkeypatch):
    monkeypatch.setattr(servico, "CHARS_POR_TRECHO", 20)
    provedores["taxas"]["Segundo parágrafo."] = 48000
    servico._gerar("Primeiro parágrafo.\nSegundo parágrafo.")
    assert provedores["openai"] == ["Primeiro parágrafo.", "Segundo parágrafo."]


def test_explicacao_longa_e_picada_entre_paragrafos_e_emendada(provedores, monkeypatch):
    monkeypatch.setattr(servico, "CHARS_POR_TRECHO", 40)
    texto = "Um parágrafo curto.\nOutro curto.\nUm parágrafo bem maior. Tem duas frases longas aqui."
    assert servico.trechos(texto) == [
        "Um parágrafo curto.\nOutro curto.",
        "Um parágrafo bem maior.",
        "Tem duas frases longas aqui.",
    ]
    mp3, marcas = servico._gerar(texto)
    assert len(provedores["gemini"]) == 3
    pausa = servico.silencio(servico.PAUSA_ENTRE_TRECHOS_S, TAXA)
    assert _so_audio(mp3) == FALA + pausa + FALA + pausa + FALA
    # 3 parágrafos: o 3º começa no início exato do 2º trecho; o 3º trecho é
    # continuação dele (não ganha marca).
    assert len(marcas["p"]) == 3
    assert marcas["p"][2] == round(0.5 + servico.PAUSA_ENTRE_TRECHOS_S, 2)
    # Frases: a 2ª frase do 3º parágrafo é o 3º trecho, que começa exato.
    assert len(marcas["f"]) == 4
    assert marcas["f"][3] == round(2 * (0.5 + servico.PAUSA_ENTRE_TRECHOS_S), 2)


def test_marca_dentro_do_trecho_vai_pro_fim_da_pausa(provedores):
    # Dois parágrafos num trecho só; a estimativa pelo texto cai no meio da
    # fala, mas a pausa real está um pouco depois: a marca vai pra lá.
    texto = "Curto.\nUm segundo parágrafo."
    provedores["audio"][texto] = FALA + FALA + CALADO + FALA
    _, marcas = servico._gerar(texto)
    volta = (2 * len(FALA) + len(CALADO)) / 2 / TAXA       # 1,4 s
    assert marcas["p"] == [0.0, round(volta - servico.FOLGA_ANTES_S, 2)]
    assert marcas["f"] == marcas["p"]


def test_depois_da_virgula_a_marca_vai_pra_pausa_mais_proxima(provedores):
    # A estimativa (53% do texto) cai entre uma pausa longa (fim em 0,9 s) e
    # uma curta (fim em 1,3 s). Depois de vírgula fica a mais PRÓXIMA (a
    # curta); fim de frase ficaria com a mais longa.
    fala = lambda s: b"\x00\x40" * int(TAXA * s)
    calado = lambda s: b"\x00\x00" * int(TAXA * s)
    texto = "Primeiro pedaço, segundo pedaço."
    provedores["audio"][texto] = fala(0.5) + calado(0.4) + fala(0.3) + calado(0.1) + fala(0.8)
    _, marcas = servico._gerar(texto)
    assert marcas["p"] == [0.0]
    assert marcas["f"] == [0.0, round(1.3 - servico.FOLGA_ANTES_S, 2)]


def test_pedacos_de_fala_quebram_em_frase_e_virgula():
    g = servico._agrupar(servico._pedacos(["Um, dois: três. Quatro; cinco!", "Seis 1,5 sete."]))
    partes = [(pos, par, comeca, virgula) for pos, par, comeca, virgula in servico._frases(g[0])]
    texto = "\n".join(t for _, t, _ in g[0])
    assert [texto[pos:pos + 4] for pos, *_ in partes] == ["Um, ", "dois", "três", "Quat", "cinc", "Seis"]
    assert [v for *_, v in partes] == [False, True, True, False, True, False]
    assert [c for _, _, c, _ in partes] == [True, False, False, False, False, True]


def test_sem_pausa_por_perto_fica_a_estimativa():
    silencio_q = [False] * 500
    assert servico.ajustar_a_pausa(silencio_q, 3.0) == 3.0


def test_sem_nenhuma_voz_levanta_erro(provedores, monkeypatch):
    from app.services.tts import TTS_MODELOS
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    def falha(texto):
        raise TTSError("OpenAI TTS recusou (500)")
    monkeypatch.setattr(servico, "_trecho_openai", falha)
    with pytest.raises(TTSError):
        servico._gerar("Explicação.")


# --- Em partes: o começo antes do toque (2026-12-30) -----------------------

def _pedir(client, auth, **corpo):
    return client.post("/tutor/voz", headers=auth, json=corpo)


def _recursos(db):
    from app.models.uso_ia import UsoIA
    return sorted(l.recurso for l in db.query(UsoIA).all())


def test_antecipada_grava_e_o_toque_depois_nao_paga_de_novo(client, auth, blob):
    assert _pedir(client, auth, texto="Começo.", antecipada=True).status_code == 200
    assert _voz(client, auth, "Começo.").status_code == 200
    assert blob["chamadas"] == ["Começo."]


def test_antecipar_desligado_nao_gera_mas_entrega_o_que_ja_existe(client, auth, blob, monkeypatch):
    from app.core.config import settings
    monkeypatch.setattr(settings, "TUTOR_VOZ_ANTECIPADA", False)
    r = _pedir(client, auth, texto="Começo.", antecipada=True)
    assert r.status_code == 204 and r.content == b""
    assert blob["chamadas"] == []
    assert _voz(client, auth, "Começo.").status_code == 200           # no toque, gera
    assert _pedir(client, auth, texto="Começo.", antecipada=True).status_code == 200   # guardado: de graça
    assert blob["chamadas"] == ["Começo."]


def test_a_medicao_separa_o_que_foi_antecipado(client, auth, provedores, monkeypatch, db_session):
    monkeypatch.setattr(servico, "_guardado", lambda c: None)
    monkeypatch.setattr(servico.audio_storage, "guardar", lambda c, m: None)
    _pedir(client, auth, texto="Começo.", antecipada=True)
    assert _recursos(db_session) == ["tutor_voz_antecipada"]
    _pedir(client, auth, texto="Resto.")
    assert _recursos(db_session) == ["tutor_voz", "tutor_voz_antecipada"]


def test_diz_quem_gravou_e_continua_na_mesma_voz(client, auth, provedores, monkeypatch):
    from app.services.tts import TTS_MODELOS
    guardados = {}
    monkeypatch.setattr(servico, "_guardado", guardados.get)
    monkeypatch.setattr(servico.audio_storage, "guardar", guardados.__setitem__)
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    r = _pedir(client, auth, texto="Começo.")
    assert r.headers["x-voz"] == "openai"
    assert _pedir(client, auth, texto="Começo.").headers["x-voz"] == "openai"   # lido do guardado
    # A Gemini voltou, mas o começo saiu na nova: o resto continua nela.
    provedores["gemini_falha"].clear()
    provedores["gemini"].clear()
    assert _pedir(client, auth, texto="Resto.", voz="openai").headers["x-voz"] == "openai"
    assert provedores["gemini"] == [] and provedores["openai"] == ["Começo.", "Resto."]
    assert _pedir(client, auth, texto="Outro.", voz="gemini").headers["x-voz"] == "gemini"


def test_voz_desconhecida_e_recusada(client, auth, blob):
    assert _pedir(client, auth, texto="x", voz="outra").status_code == 422


def test_antecipar_nao_usa_a_reserva_paga_e_devolve_a_cota(client, auth, provedores, monkeypatch, db_session):
    from app.models.user_quota import UserQuota
    from app.services.tts import TTS_MODELOS
    guardados = {}
    monkeypatch.setattr(servico, "_guardado", guardados.get)
    monkeypatch.setattr(servico.audio_storage, "guardar", guardados.__setitem__)
    provedores["gemini_falha"].update(m for m, _ in TTS_MODELOS)
    assert _pedir(client, auth, texto="Começo da explicação. " * 8, antecipada=True).status_code == 204
    assert provedores["openai"] == [] and guardados == {} and _recursos(db_session) == []
    db_session.expire_all()
    assert db_session.query(UserQuota).one().daily_tokens_consumed <= 1
    # Tocou: aí sim a reserva entra.
    assert _pedir(client, auth, texto="Começo da explicação. " * 8).status_code == 200
    assert len(provedores["openai"]) == 1


def test_prazo_da_gemini_acompanha_o_tamanho():
    assert servico._prazo_gemini(["a" * 240]) == pytest.approx(18)
    assert servico._prazo_gemini(["a" * 648, "b"]) == servico.PRAZO_GEMINI_S
