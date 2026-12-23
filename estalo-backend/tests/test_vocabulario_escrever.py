"""Fase 2 do vocabulário: escrever a palavra na lacuna da frase."""
import json
from datetime import timedelta

import pytest

from app.models import Card, Review
from app.services import ai
from app.services import vocabulario as servico
from app.services.ai import IAError, QuotaExceededError
from tests.test_gravacao_no_servidor import _autenticar
from tests.test_vocabulario import _criar, _proximo, _responder, auth, relogio  # noqa: F401


def _aprender(client, auth, deck_id):
    """Palavra nova -> Fácil: sai dos passos de minutos direto pras revisões
    de dias. Devolve o card_id."""
    cid = _proximo(client, auth, deck_id)["card"]["card_id"]
    _responder(client, auth, cid, 4)
    return cid


@pytest.fixture()
def vencer(relogio, db_session):
    """Deixa a palavra vencida agora, seja qual for o intervalo do FSRS."""
    def _v(cid):
        relogio["avancar"](days=1)
        review = db_session.query(Review).filter_by(card_id=cid).one()
        review.due_date = relogio["agora"] - timedelta(minutes=1)
        db_session.commit()
    return _v


# ------------------------------------------------------------ quando aparece
def test_palavra_nova_e_em_aprendizado_sempre_e_ler(client, auth, relogio):
    deck = _criar(client, auth, palavras=("pretend",))
    p = _proximo(client, auth, deck["id"])
    assert p["card"]["modo"] == "ler"
    _responder(client, auth, p["card"]["card_id"], 3)          # Bom -> passo de 10 min
    relogio["avancar"](minutes=10)
    assert _proximo(client, auth, deck["id"])["card"]["modo"] == "ler"


def test_aprendida_alterna_ler_escrever_e_ouvir_e_cada_um_muda_de_frase(client, auth, vencer):
    deck = _criar(client, auth, palavras=("pretend",))
    cid = _aprender(client, auth, deck["id"])                  # 1 resposta
    vistos = []
    for _ in range(8):
        vencer(cid)
        card = _proximo(client, auth, deck["id"])["card"]
        assert card["card_id"] == cid
        vistos.append((card["modo"], card["frase"]["en"]))
        _responder(client, auth, cid, 3)
    assert [m for m, _ in vistos] == ["escrever", "ler", "ouvir", "ler"] * 2
    for modo in ("escrever", "ouvir"):
        frases = [f for m, f in vistos if m == modo]
        assert len(set(frases)) == 2                           # não cai sempre na mesma frase
        assert all("**pretend**" in f for f in frases)         # o app faz o buraco na marca
    # Na mesma volta, ouvir não repete a frase que acabou de escrever.
    assert vistos[0][1] != vistos[2][1]


def test_errou_escrevendo_volta_a_ler(client, auth, relogio, vencer):
    deck = _criar(client, auth, palavras=("pretend",))
    cid = _aprender(client, auth, deck["id"])
    vencer(cid)
    assert _proximo(client, auth, deck["id"])["card"]["modo"] == "escrever"
    _responder(client, auth, cid, 1)                           # Errei -> reaprendendo
    relogio["avancar"](minutes=10)
    assert _proximo(client, auth, deck["id"])["card"]["modo"] == "ler"


def test_frase_sem_marca_usa_outra_ou_fica_em_ler(client, auth, vencer, db_session):
    deck = _criar(client, auth, palavras=("pretend",))
    cid = _aprender(client, auth, deck["id"])
    card = db_session.get(Card, cid)
    frases = card.vocab["frases"]
    # Só a última frase tem a marca: a escrita pula pra ela.
    card.vocab = {**card.vocab, "frases": [{**f, "en": f["en"].replace("**", "")} for f in frases[:-1]] + frases[-1:]}
    db_session.commit()
    vencer(cid)
    c = _proximo(client, auth, deck["id"])["card"]
    assert c["modo"] == "escrever" and c["frase"]["en"] == frases[-1]["en"]

    _responder(client, auth, cid, 3)
    vencer(cid)
    _responder(client, auth, cid, 3)                           # pula uma "ler"
    card.vocab = {**card.vocab, "frases": [{**f, "en": f["en"].replace("**", "")} for f in frases]}
    db_session.commit()
    vencer(cid)
    assert _proximo(client, auth, deck["id"])["card"]["modo"] == "ler"


def test_lacuna():
    assert servico.lacuna("I **pretend** to work.", "pretend") == ("I ", "pretend", " to work.")
    assert servico.lacuna("They **rolled  out** it.", "roll out")[1] == "rolled out"
    assert servico.lacuna("Sem marca nenhuma.", "x") is None
    assert servico.lacuna("**a** e **b**", "a") is None
    # A IA às vezes marca a frase quase toda: isso não vira lacuna.
    assert servico.lacuna("It **is actually made of up a dozen repos**.", "actually") is None


def test_normalizar_resposta():
    assert servico.normalizar_resposta("  Rolled   OUT. ") == "rolled out"
    assert servico.normalizar_resposta("don’t") == "don't"


# ------------------------------------------------------------ conferir
FRASE = {"frase_en": "The system is **actually** made of a dozen repositories.",
         "frase_pt": "Na verdade, o sistema é feito de uma dúzia de repositórios."}


def _conferir(client, auth, deck_id, card_id, resposta, **extra):
    return client.post(f"/vocabulario/decks/{deck_id}/conferir", headers=auth,
                       json={"card_id": card_id, "resposta": resposta, **FRASE, **extra})


def _deck_actually(client, auth):
    deck = _criar(client, auth, palavras=("actually",))
    return deck["id"], _proximo(client, auth, deck["id"])["card"]["card_id"]


def test_resposta_igual_nao_gasta_ia(client, auth, monkeypatch):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, " Actually. ")
    assert r.status_code == 200, r.text
    assert r.json() == {"veredito": "certo", "explicacao": "", "aceita": "actually"}


def test_resposta_diferente_vai_a_ia_com_a_lacuna(client, auth, monkeypatch):
    pedidos = []

    def falsa(prompt, *a, **k):
        pedidos.append((prompt, k))
        return '```json\n{"veredito": "quase", "explicacao": "Você usou **really**, que é realmente.", "aceita": "actually"}\n```'
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, "really")
    assert r.status_code == 200, r.text
    assert r.json() == {"veredito": "quase", "explicacao": "Você usou really, que é realmente.", "aceita": "actually"}
    prompt, k = pedidos[0]
    assert "The system is ___ made of" in prompt and "**" not in prompt
    assert '"really"' in prompt and "Na verdade" in prompt
    assert k["model"] == servico.MODELO_ESCRITA and k["desabilitar_thinking"] is True


def test_errado_nao_devolve_resposta_aceita(client, auth, monkeypatch):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: json.dumps(
        {"veredito": "errado", "explicacao": "Currently é atualmente.", "aceita": "currently"}))
    deck_id, cid = _deck_actually(client, auth)
    assert _conferir(client, auth, deck_id, cid, "currently").json()["aceita"] == ""


def test_certo_da_openai_vira_quase(client, auth, monkeypatch):
    def reserva(*a, **k):
        ai.provedor_usado.set("openai")
        return json.dumps({"veredito": "certo", "explicacao": "Você acertou!", "aceita": "really"})
    monkeypatch.setattr(servico, "_chamar_ia", reserva)
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, "really").json()
    assert r["veredito"] == "quase" and "acertou" not in r["explicacao"]
    assert "actually" in r["explicacao"]


def test_certo_da_gemini_continua_certo(client, auth, monkeypatch):
    def gemini(*a, **k):
        ai.provedor_usado.set("gemini")
        return json.dumps({"veredito": "certo", "explicacao": "In fact serve.", "aceita": "in fact"})
    monkeypatch.setattr(servico, "_chamar_ia", gemini)
    deck_id, cid = _deck_actually(client, auth)
    assert _conferir(client, auth, deck_id, cid, "in fact").json()["veredito"] == "certo"


@pytest.mark.parametrize("bruto", ['{"veredito": "talvez"}', "não é json", "[]"])
def test_resposta_estranha_da_ia_vira_503(client, auth, monkeypatch, bruto):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: bruto)
    deck_id, cid = _deck_actually(client, auth)
    assert _conferir(client, auth, deck_id, cid, "really").status_code == 503


def test_ia_fora_e_cota_estourada(client, auth, monkeypatch):
    deck_id, cid = _deck_actually(client, auth)

    def fora(*a, **k):
        raise IAError("caiu")
    monkeypatch.setattr(servico, "_chamar_ia", fora)
    assert _conferir(client, auth, deck_id, cid, "really").status_code == 503

    def cota(*a, **k):
        raise QuotaExceededError("Limite diário")
    monkeypatch.setattr(servico, "_chamar_ia", cota)
    assert _conferir(client, auth, deck_id, cid, "really").status_code == 429


def test_conferir_recusa_card_de_fora_e_frase_sem_lacuna(client, auth, monkeypatch):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    deck_id, cid = _deck_actually(client, auth)
    outro = _criar(client, auth, palavras=("pretend",))
    outro_cid = _proximo(client, auth, outro["id"])["card"]["card_id"]
    assert _conferir(client, auth, deck_id, outro_cid, "x").status_code == 404

    estranho = _autenticar(client, "outra@estalo.dev")
    assert _conferir(client, estranho, deck_id, cid, "x").status_code == 404

    r = _conferir(client, auth, deck_id, cid, "x", frase_en="Sem lacuna nenhuma.")
    assert r.status_code == 422


# ------------------------------------------------------------ ouvir (ditado)
def test_ouvir_manda_a_palavra_dita_e_nao_a_traducao(client, auth, monkeypatch):
    pedidos = []

    def falsa(prompt, *a, **k):
        pedidos.append((prompt, k))
        return '{"veredito": "quase", "explicacao": "Faltou o **ly** no final."}'
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, "actual", modo="ouvir")
    assert r.status_code == 200, r.text
    assert r.json() == {"veredito": "quase", "explicacao": "Faltou o ly no final.", "aceita": ""}
    prompt, k = pedidos[0]
    assert '"actually"' in prompt and "The system is ___ made of" in prompt
    assert "Na verdade" not in prompt                          # no ditado não tem tradução
    assert k["instrucao_sistema"] == servico._INSTRUCAO_OUVIR


def test_ouvir_igual_nao_gasta_ia(client, auth, monkeypatch):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, "Actually", modo="ouvir")
    assert r.json()["veredito"] == "certo"


def test_ouvir_certo_da_ia_vira_quase(client, auth, monkeypatch):
    """Diferente do que foi dito nunca é certo num ditado, nem se a IA achar."""
    monkeypatch.setattr(servico, "_chamar_ia",
                        lambda *a, **k: '{"veredito": "certo", "explicacao": "Perfeito!"}')
    deck_id, cid = _deck_actually(client, auth)
    r = _conferir(client, auth, deck_id, cid, "in fact", modo="ouvir")
    assert r.json() == {"veredito": "quase", "explicacao": "No áudio foi dito “actually”.", "aceita": ""}


def test_modo_desconhecido_e_recusado(client, auth):
    deck_id, cid = _deck_actually(client, auth)
    assert _conferir(client, auth, deck_id, cid, "x", modo="cantar").status_code == 422
