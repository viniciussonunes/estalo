"""Medição de uso de IA por pessoa e recurso (services/uso.py, GET /admin/uso)."""
from datetime import date, timedelta
from unittest.mock import patch

import pytest

from app.core.config import settings
from app.models import User
from app.models.uso_ia import UsoIA
from app.models.user_quota import UserQuota
from app.services import ai, quota_service, tts, uso
from app.services import tutor_voz as servico_voz
from tests.test_gravacao_no_servidor import _autenticar

TAXA = 24000
UM_SEGUNDO = b"\x00\x40" * TAXA


class _RespostaGemini:
    status_code = 200

    def __init__(self, entrada, saida, pensamento=0):
        self._dados = {
            "candidates": [{"content": {"parts": [{"text": "resposta"}]}}],
            "usageMetadata": {"promptTokenCount": entrada, "candidatesTokenCount": saida,
                              "thoughtsTokenCount": pensamento},
        }

    def raise_for_status(self):
        pass

    def json(self):
        return self._dados


@pytest.fixture()
def pessoa(db_session):
    u = User(email="mede@estalo.dev", hashed_password="x")
    db_session.add(u)
    db_session.commit()
    return u


@pytest.fixture()
def gemini(monkeypatch):
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "g")
    monkeypatch.setattr(settings, "IA_PROVIDER", "gemini")


def _linhas(db):
    return db.query(UsoIA).order_by(UsoIA.recurso, UsoIA.modelo).all()


def test_texto_soma_os_tokens_que_a_gemini_informou(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(1000, 200, pensamento=300))
    ai._chamar_ia("oi", pessoa.id, db_session, model="gemini-2.5-flash", recurso="tutor_texto")
    ai._chamar_ia("oi", pessoa.id, db_session, model="gemini-2.5-flash", recurso="tutor_texto")
    (linha,) = _linhas(db_session)
    assert (linha.recurso, linha.provedor, linha.modelo) == ("tutor_texto", "gemini", "gemini-2.5-flash")
    assert (linha.chamadas, linha.tokens_entrada, linha.tokens_saida) == (2, 2000, 1000)
    # 2000 x 0,30 + 1000 x 2,50 por milhão
    assert linha.custo_usd == pytest.approx((2000 * 0.30 + 1000 * 2.50) / 1e6)


def test_recurso_e_modelo_diferentes_ficam_em_linhas_separadas(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(10, 5))
    ai._chamar_ia("a", pessoa.id, db_session, model="gemini-2.5-flash-lite", recurso="vocab_toque")
    ai._chamar_ia("b", pessoa.id, db_session, model="gemini-2.5-flash", recurso="vocab_conferir")
    ai._chamar_ia("c", pessoa.id, db_session, recurso="inventado")
    assert [(l.recurso, l.modelo) for l in _linhas(db_session)] == [
        ("outro", settings.GEMINI_MODEL), ("vocab_conferir", "gemini-2.5-flash"),
        ("vocab_toque", "gemini-2.5-flash-lite")]


def test_quando_a_reserva_responde_mede_a_openai(db_session, pessoa, gemini, monkeypatch):
    def gemini_fora(*a, **k):
        raise ai.IAError("Gemini indisponível (status 429)")
    monkeypatch.setattr(ai, "_chamar_gemini_raw", gemini_fora)
    monkeypatch.setattr(ai, "_provedor_configurado", lambda p: True)

    def openai(*a, **k):
        uso.ultimo_consumo.set({"modelo": "gpt-4o-mini", "entrada": 581, "saida": 175})
        return "resposta"
    monkeypatch.setattr(ai, "_chamar_openai_raw", openai)
    ai._chamar_ia("oi", pessoa.id, db_session, recurso="vocab_toque")
    (linha,) = _linhas(db_session)
    assert (linha.provedor, linha.modelo, linha.tokens_entrada, linha.tokens_saida) == ("openai", "gpt-4o-mini", 581, 175)


def test_falha_da_ia_nao_mede_nada(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai, "_despachar", lambda *a, **k: (_ for _ in ()).throw(ai.IAError("fora")))
    monkeypatch.setattr(ai, "_provedor_configurado", lambda p: False)
    with pytest.raises(ai.IAError):
        ai._chamar_ia("oi", pessoa.id, db_session, recurso="tutor_texto")
    assert _linhas(db_session) == []


def test_medir_nunca_derruba_nem_desfaz_a_request(db_session, pessoa):
    # Tabela que ainda não existe em produção (migração não rodou): a
    # medição falha calada, e o que a request já tinha feito continua.
    pessoa.email = "mudou@estalo.dev"
    with patch.object(db_session, "query", side_effect=RuntimeError("no such table: uso_ia")):
        uso.registrar(db_session, pessoa.id, "tutor_texto", "gemini", "gemini-2.5-flash", entrada=10)
    db_session.commit()
    assert db_session.get(User, pessoa.id).email == "mudou@estalo.dev"


def test_voz_do_podcast_mede_segundos_de_audio(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(tts, "_chamar_modelo", lambda falas, vozes, modelo, formato, timeout: (UM_SEGUNDO * 2, TAXA))
    tts.sintetizar([("Rafael", "Oi, tudo bem?"), ("Beatriz", "Tudo!")], pessoa.id, db_session)
    (linha,) = _linhas(db_session)
    assert (linha.recurso, linha.provedor, linha.modelo) == ("podcast_voz", "gemini", tts.TTS_MODELOS[0][0])
    assert linha.segundos_audio == pytest.approx(2.0)
    assert linha.custo_usd == pytest.approx(linha.tokens_entrada * 0.50 / 1e6 + 2 * 25 * 18.0 / 1e6)


def test_voz_do_tutor_mede_so_a_primeira_vez(client, db_session, gemini, monkeypatch):
    auth = _autenticar(client, "voz-medida@estalo.dev")
    guardados = {}
    monkeypatch.setattr(servico_voz, "_guardado", lambda caminho: guardados.get(caminho))
    monkeypatch.setattr(servico_voz.audio_storage, "guardar", lambda caminho, mp3: guardados.__setitem__(caminho, mp3))
    monkeypatch.setattr(servico_voz.audio_storage, "codificar_mp3", lambda pcm, taxa: b"MP3")
    monkeypatch.setattr(servico_voz, "_chamar_modelo",
                        lambda falas, vozes, modelo, formato, timeout: (UM_SEGUNDO * 3, TAXA))
    for _ in range(2):
        assert client.post("/tutor/voz", headers=auth, json={"texto": "Uma explicação."}).status_code == 200
    (linha,) = _linhas(db_session)
    assert (linha.recurso, linha.chamadas, linha.segundos_audio) == ("tutor_voz", 1, pytest.approx(3.0))


def test_admin_ve_o_uso_por_recurso_modelo_e_pessoa(client, db_session, monkeypatch):
    auth_admin = _autenticar(client, "dono@estalo.dev")
    _autenticar(client, "aluna@estalo.dev")
    aluna = db_session.query(User).filter_by(email="aluna@estalo.dev").one()
    dono = db_session.query(User).filter_by(email="dono@estalo.dev").one()
    uso.registrar(db_session, aluna.id, "podcast_voz", "gemini", "gemini-3.8-flash-tts", segundos_audio=600)
    uso.registrar(db_session, aluna.id, "tutor_texto", "gemini", "gemini-2.5-flash-lite", entrada=600, saida=450)
    uso.registrar(db_session, dono.id, "tutor_texto", "gemini", "gemini-2.5-flash-lite", entrada=600, saida=450)

    with patch.object(settings, "ADMIN_EMAILS", "dono@estalo.dev"):
        r = client.get("/admin/uso", headers=auth_admin)
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["pessoas_ativas"] == 2 and d["chamadas"] == 3
    custo_voz = 600 * 25 * 18.0 / 1e6
    custo_texto = (600 * 0.10 + 450 * 0.40) / 1e6
    assert d["custo_total_usd"] == pytest.approx(custo_voz + 2 * custo_texto, abs=1e-6)
    assert d["custo_medio_por_pessoa_usd"] == pytest.approx((custo_voz + 2 * custo_texto) / 2, abs=1e-6)
    assert [(x["chave"], x["nome"], x["chamadas"]) for x in d["por_recurso"]] == [
        ("podcast_voz", "Podcast: voz", 1), ("tutor_texto", "Tutor: explicação", 2)]
    assert [x["nome"] for x in d["por_pessoa"]] == ["aluna@estalo.dev", "dono@estalo.dev"]
    assert d["por_modelo"][0]["chave"] == "gemini-3.8-flash-tts"


def test_uso_e_so_pra_admin(client):
    auth = _autenticar(client, "curiosa@estalo.dev")
    with patch.object(settings, "ADMIN_EMAILS", "outra@estalo.dev"):
        assert client.get("/admin/uso", headers=auth).status_code == 403


def test_o_dia_e_o_da_cota_e_nao_o_do_aparelho(db_session, pessoa):
    from app.core import fuso
    # Um fuso está 25 h à frente do outro: nunca caem no mesmo dia.
    for nome in ("Pacific/Kiritimati", "Pacific/Pago_Pago"):
        fuso.definir(nome)
        try:
            uso.registrar(db_session, pessoa.id, "tutor_texto", "gemini", "gemini-2.5-flash", entrada=10)
        finally:
            fuso.definir(None)
    (linha,) = _linhas(db_session)
    assert (linha.dia, linha.chamadas) == (fuso.hoje_da_cota(), 2)


HOJE = date(2026, 12, 28)


@pytest.fixture()
def painel(client, db_session, monkeypatch):
    """Devolve (pedir, gravar) com o dia parado em 28/12/2026."""
    auth = _autenticar(client, "dono@estalo.dev")
    monkeypatch.setattr(settings, "ADMIN_EMAILS", "dono@estalo.dev")
    monkeypatch.setattr(uso.fuso, "hoje_da_cota", lambda: HOJE)

    def gravar(user_id, dia, custo, recurso="tutor_texto"):
        db_session.add(UsoIA(user_id=user_id, dia=dia, recurso=recurso, provedor="gemini", modelo="m",
                             chamadas=1, tokens_entrada=0, tokens_saida=0, segundos_audio=0, custo_usd=custo))
        db_session.commit()

    def pedir(**params):
        r = client.get("/admin/uso", params=params, headers=auth)
        assert r.status_code == 200, r.text
        return r.json()
    return pedir, gravar


def test_painel_sem_nenhuma_medicao(painel):
    d = painel[0]()
    assert (d["medindo_desde"], d["por_dia"], d["previsao_do_mes_usd"], d["custo_total_usd"]) == (None, [], None, 0)


def test_periodos_nao_misturam_meses(painel, pessoa):
    pedir, gravar = painel
    for dia, custo in ((date(2026, 11, 1), 1), (date(2026, 11, 30), 2), (date(2026, 12, 1), 4),
                       (date(2026, 12, 21), 8), (date(2026, 12, 22), 16), (HOJE, 32)):
        gravar(pessoa.id, dia, custo)
    assert pedir(periodo="7dias")["custo_total_usd"] == 48
    mes = pedir(periodo="mes")
    assert (mes["custo_total_usd"], len(mes["por_dia"])) == (60, 28)
    assert mes["previsao_do_mes_usd"] == pytest.approx(60 / 28 * 31)
    passado = pedir(periodo="mes_passado")
    assert (passado["de"], passado["ate"], passado["custo_total_usd"]) == ("2026-11-01", "2026-11-30", 3)
    assert len(passado["por_dia"]) == 30 and passado["previsao_do_mes_usd"] is None


def test_dias_antes_da_medicao_ficam_fora(painel, pessoa):
    pedir, gravar = painel
    gravar(pessoa.id, date(2026, 12, 27), 1)
    d = pedir()
    assert [(x["dia"], x["custo_usd"]) for x in d["por_dia"]] == [("2026-12-27", 1), ("2026-12-28", 0)]
    assert d["previsao_do_mes_usd"] is None   # dois dias é pouco pra prever
    assert pedir(periodo="mes_passado")["por_dia"] == []


def test_filtro_por_pessoa_e_recursos_juntados(painel, pessoa, db_session):
    pedir, gravar = painel
    dono = db_session.query(User).filter_by(email="dono@estalo.dev").one()
    gravar(pessoa.id, HOJE, 1, "vocab_toque")
    gravar(pessoa.id, HOJE, 2, "vocab_gerar")
    gravar(dono.id, HOJE, 9, "podcast_voz")
    d = pedir(pessoa=pessoa.id)
    assert (d["pessoa"], d["custo_total_usd"], d["custo_de_todos_usd"]) == ("mede@estalo.dev", 3, 12)
    assert [(g["nome"], g["custo_usd"], g["chamadas"]) for g in d["por_grupo"]] == [("Inglês", 3, 2)]
    assert d["por_dia"][-1]["custo_usd"] == 3
    assert [p["nome"] for p in d["por_pessoa"]] == ["dono@estalo.dev", "mede@estalo.dev"]


def test_todo_recurso_tem_grupo():
    assert {r for r in uso.RECURSOS if uso.grupo_de(r) == "Outro"} == {"outro"}


# ------------------------------------------------- cota pelo consumo real

def _consumido(db, pessoa):
    db.expire_all()
    return db.get(UserQuota, pessoa.id).daily_tokens_consumed


def test_a_cota_conta_a_resposta_da_ia(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(1000, 200, pensamento=300))
    ai._chamar_ia("oi", pessoa.id, db_session)
    assert _consumido(db_session, pessoa) == 1500


def test_estimativa_alta_demais_e_devolvida(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(10, 5))
    ai._chamar_ia("x" * 4000, pessoa.id, db_session)   # estimativa: 1000
    assert _consumido(db_session, pessoa) == 15


def test_provedor_que_nao_informa_fica_com_a_estimativa(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(0, 0))
    ai._chamar_ia("x" * 4000, pessoa.id, db_session)
    assert _consumido(db_session, pessoa) == 1000


def test_resposta_que_passa_do_limite_chega_e_a_proxima_e_recusada(db_session, pessoa, gemini, monkeypatch):
    db_session.add(UserQuota(user_id=pessoa.id, daily_limit=100, last_reset_date=quota_service.fuso.hoje_da_cota()))
    db_session.commit()
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(10, 500))
    assert ai._chamar_ia("oi", pessoa.id, db_session) == "resposta"
    with pytest.raises(ai.QuotaExceededError):
        ai._chamar_ia("oi", pessoa.id, db_session)


def test_acerto_de_ontem_nao_mexe_no_dia_novo_nem_fica_negativo(db_session, pessoa):
    hoje = quota_service.fuso.hoje_da_cota()
    q = UserQuota(user_id=pessoa.id, daily_tokens_consumed=50, last_reset_date=hoje)
    db_session.add(q)
    db_session.commit()
    quota_service.acertar_consumo(pessoa.id, 1000, 10, db_session)
    assert _consumido(db_session, pessoa) == 0
    q.last_reset_date = hoje - timedelta(days=1)
    db_session.commit()
    quota_service.acertar_consumo(pessoa.id, 10, 1000, db_session)
    assert _consumido(db_session, pessoa) == 0


def test_acerto_que_falha_nao_perde_a_resposta(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(10, 500))
    monkeypatch.setattr(quota_service, "case", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("banco")))
    assert ai._chamar_ia("oi", pessoa.id, db_session) == "resposta"


def test_aviso_de_80_por_cento_sai_quando_e_a_resposta_que_cruza(db_session, pessoa, gemini, monkeypatch):
    monkeypatch.setattr(settings, "TETO_DIARIO_TOKENS", 1000)
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: _RespostaGemini(10, 850))
    with patch.object(quota_service.sentry_sdk, "capture_message") as aviso:
        ai._chamar_ia("oi", pessoa.id, db_session)
    assert aviso.call_count == 1 and "80%" in aviso.call_args.args[0]
