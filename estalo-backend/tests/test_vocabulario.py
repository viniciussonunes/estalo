"""Vocabulário de inglês: IA preenche, FSRS agenda, decks antigos intactos."""
import json
from datetime import datetime, timedelta

import pytest

from app.models import Card, Deck, Review
from app.routers import study, vocabulario
from app.services import vocabulario as servico
from tests.test_gravacao_no_servidor import _autenticar

INICIO = datetime(2026, 12, 16, 15, 0, 0)  # 12h em São Paulo


def _item(palavra, traducao="tradução", n_frases=3):
    return {
        "palavra": palavra, "traducao": traducao, "fala": "pri·TÉND", "classe": "verbo",
        "frases": [{"en": f"Frase {i} com **{palavra}**.", "pt": f"Frase {i}."} for i in range(n_frases)],
        "alerta": None, "combina": [],
    }


@pytest.fixture()
def relogio(monkeypatch):
    """Relógio controlável, o mesmo nas duas pontas (escolher e responder)."""
    estado = {"agora": INICIO}
    monkeypatch.setattr(study, "_agora_utc", lambda: estado["agora"])
    monkeypatch.setattr(vocabulario, "_agora_utc", lambda: estado["agora"])

    def avancar(**kw):
        estado["agora"] += timedelta(**kw)
    estado["avancar"] = avancar
    return estado


@pytest.fixture()
def auth(client):
    return _autenticar(client, "vocab@estalo.dev")


def _criar(client, auth, palavras=("pretend", "deadline", "actually"), novas_por_dia=10):
    r = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Inglês — Trabalho", "novas_por_dia": novas_por_dia,
        "itens": [_item(p) for p in palavras],
    })
    assert r.status_code == 201, r.text
    return r.json()


def _proximo(client, auth, deck_id):
    r = client.get(f"/vocabulario/decks/{deck_id}/proximo", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _responder(client, auth, card_id, botao):
    r = client.post(f"/study/cards/{card_id}/answer", headers=auth, json={"difficulty": botao})
    assert r.status_code == 200, r.text
    return r.json()


# ---------------------------------------------------------------- IA

def test_ia_completa_e_descarta_o_que_veio_quebrado(client, auth, monkeypatch):
    resposta = [_item("pretend", "fingir"), {"palavra": "deadline"}, _item("actually", n_frases=0)]
    pedidos = []

    def falsa(prompt, *a, **kw):
        pedidos.append(json.loads(prompt))
        return "```json\n" + json.dumps(resposta) + "\n```"
    monkeypatch.setattr(servico, "_chamar_ia", falsa)

    r = client.post("/vocabulario/gerar", headers=auth,
                    json={"palavras": ["pretend", " Pretend ", "deadline", "", "actually"]})
    assert r.status_code == 200, r.text
    itens = r.json()["itens"]
    assert [i["palavra"] for i in itens] == ["pretend"]   # sem tradução / sem frase = fora
    assert itens[0]["traducao"] == "fingir"
    assert pedidos == [["pretend", "deadline", "actually"]]  # repetida e vazia nem vão pra IA


def test_mais_de_30_palavras_e_recusado_sem_gastar_ia(client, auth, monkeypatch):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    r = client.post("/vocabulario/gerar", headers=auth, json={"palavras": [f"w{i}" for i in range(31)]})
    assert r.status_code == 422


def test_ia_fora_do_ar_vira_503(client, auth, monkeypatch):
    def quebra(*a, **k):
        raise servico.IAError("caiu")
    monkeypatch.setattr(servico, "_chamar_ia", quebra)
    r = client.post("/vocabulario/gerar", headers=auth, json={"palavras": ["pretend"]})
    assert r.status_code == 503


# ---------------------------------------------------------------- deck

def test_cria_deck_de_vocabulario_sem_repetir_palavra(client, auth, db_session):
    deck = _criar(client, auth, palavras=("pretend", "Pretend", "deadline"))
    assert deck["formato"] == "vocabulario" and deck["total_cards"] == 2
    cards = db_session.query(Card).filter(Card.deck_id == deck["id"]).order_by(Card.id).all()
    assert [(c.front, c.vocab["fala"]) for c in cards] == [("pretend", "pri·TÉND"), ("deadline", "pri·TÉND")]
    lista = client.get("/decks", headers=auth).json()
    assert lista[0]["formato"] == "vocabulario"


def test_deck_comum_continua_padrao_e_fora_do_vocabulario(client, auth):
    deck = client.post("/decks", json={"title": "Farmaco"}, headers=auth).json()
    assert deck["formato"] == "padrao"
    r = client.get(f"/vocabulario/decks/{deck['id']}/proximo", headers=auth)
    assert r.status_code == 400


def test_deck_de_outra_pessoa_nao_aparece(client, auth):
    deck = _criar(client, auth)
    outro = _autenticar(client, "outra@estalo.dev")
    assert client.get(f"/vocabulario/decks/{deck['id']}/proximo", headers=outro).status_code == 404


# ---------------------------------------------------------------- agenda

def test_palavra_nova_mostra_os_4_tempos_e_passa_pelos_minutos(client, auth, relogio, db_session):
    deck = _criar(client, auth, palavras=("pretend",))
    p = _proximo(client, auth, deck["id"])
    assert p["card"]["palavra"] == "pretend" and p["card"]["nova"] is True
    assert p["contadores"] == {"novas": 1, "aprendendo": 0, "revisar": 0}
    prev = p["previsao"]
    assert prev["1"] == 60 and prev["3"] == 600 and prev["4"] >= 86400
    assert prev["1"] < prev["2"] < prev["3"] < prev["4"]

    card_id = p["card"]["card_id"]
    r = _responder(client, auth, card_id, 3)          # Bom -> 10 min
    assert r["repetitions"] == 0                       # passo de minutos não conta como acerto
    review = db_session.query(Review).filter_by(card_id=card_id).one()
    assert review.due_date == INICIO + timedelta(minutes=10)

    # Nada vencido: a mesma palavra volta adiantada (até 20 min), não encerra.
    p = _proximo(client, auth, deck["id"])
    assert p["card"]["card_id"] == card_id and p["card"]["nova"] is False
    assert p["contadores"] == {"novas": 0, "aprendendo": 1, "revisar": 0}

    relogio["avancar"](minutes=10)
    r = _responder(client, auth, card_id, 3)          # Bom de novo -> sai dos minutos
    assert r["repetitions"] == 1 and r["status"] == "validando"
    assert r["interval"] >= 1
    assert _proximo(client, auth, deck["id"])["concluido"] is True


def test_errei_volta_em_1_minuto_e_facil_pula_os_passos(client, auth, relogio, db_session):
    deck = _criar(client, auth, palavras=("pretend", "deadline"))
    p1 = _proximo(client, auth, deck["id"])["card"]["card_id"]
    _responder(client, auth, p1, 1)
    assert db_session.query(Review).filter_by(card_id=p1).one().due_date == INICIO + timedelta(minutes=1)

    p2 = _proximo(client, auth, deck["id"])["card"]["card_id"]
    assert p2 != p1                                     # a errada ainda não venceu: vem a nova
    r = _responder(client, auth, p2, 4)
    assert r["repetitions"] == 1 and r["interval"] >= 1

    relogio["avancar"](minutes=1)
    assert _proximo(client, auth, deck["id"])["card"]["card_id"] == p1


def test_limite_de_novas_por_dia(client, auth, relogio):
    deck = _criar(client, auth, palavras=("a1", "b2", "c3"), novas_por_dia=2)
    assert _proximo(client, auth, deck["id"])["contadores"]["novas"] == 2
    for _ in range(2):
        cid = _proximo(client, auth, deck["id"])["card"]["card_id"]
        _responder(client, auth, cid, 4)               # Fácil: vai pra daqui a dias
    p = _proximo(client, auth, deck["id"])
    assert p["concluido"] is True and p["motivo"] == "sem_cards"
    assert p["contadores"]["novas"] == 0               # a terceira fica pra amanhã

    relogio["avancar"](days=1)
    p = _proximo(client, auth, deck["id"])
    assert p["card"]["palavra"] == "c3" and p["contadores"]["novas"] == 1


def test_frase_muda_a_cada_revisao(client, auth, relogio):
    deck = _criar(client, auth, palavras=("pretend",))
    frases = []
    for _ in range(3):
        p = _proximo(client, auth, deck["id"])
        frases.append(p["card"]["frase"]["en"])
        _responder(client, auth, p["card"]["card_id"], 1)
        relogio["avancar"](minutes=1)
    assert len(set(frases)) == 3


def test_resposta_de_tela_antiga_em_deck_de_vocabulario_usa_fsrs(client, auth, db_session):
    """Aprender, Revisão Geral e a fila offline mandam quality 0-5."""
    deck = _criar(client, auth, palavras=("pretend",))
    cid = _proximo(client, auth, deck["id"])["card"]["card_id"]
    r = client.post(f"/study/cards/{cid}/answer", headers=auth,
                    json={"quality": 4, "ignorar_elegibilidade": True})
    assert r.status_code == 200
    review = db_session.query(Review).filter_by(card_id=cid).one()
    assert review.fsrs is not None and review.fsrs["state"] == 1   # aprendendo


def test_deck_comum_continua_no_sm2(client, auth, db_session):
    deck = client.post("/decks", json={"title": "Farmaco"}, headers=auth).json()
    card = client.post(f"/decks/{deck['id']}/cards", json={"front": "P", "back": "R"}, headers=auth).json()
    r = client.post(f"/study/cards/{card['id']}/answer", headers=auth, json={"quality": 4})
    assert r.status_code == 200 and r.json()["repetitions"] == 1
    review = db_session.query(Review).filter_by(card_id=card["id"]).one()
    assert review.fsrs is None and review.interval == 1


def test_resposta_repetida_nao_conta_duas_vezes(client, auth, db_session):
    deck = _criar(client, auth, palavras=("pretend",))
    cid = _proximo(client, auth, deck["id"])["card"]["card_id"]
    cab = {**auth, "X-Request-ID": "mesma-resposta"}
    for _ in range(2):
        assert client.post(f"/study/cards/{cid}/answer", headers=cab, json={"difficulty": 3}).status_code == 200
    review = db_session.query(Review).filter_by(card_id=cid).one()
    assert review.fsrs["step"] == 1                    # andou um passo só


def test_apagar_deck_leva_as_palavras(client, auth, db_session):
    deck = _criar(client, auth)
    assert client.delete(f"/decks/{deck['id']}", headers=auth).status_code == 204
    assert db_session.query(Card).count() == 0 and db_session.query(Deck).count() == 0


def test_adicionar_palavras_num_deck_que_ja_existe(client, auth, db_session):
    deck = _criar(client, auth, palavras=("pretend",))
    r = client.post(f"/vocabulario/decks/{deck['id']}/palavras", headers=auth,
                    json={"itens": [_item("PRETEND"), _item("deadline")]})
    assert r.status_code == 200 and r.json() == {"adicionadas": 1, "repetidas": 1}
    assert db_session.query(Card).filter(Card.deck_id == deck["id"]).count() == 2
    comum = client.post("/decks", json={"title": "Farmaco"}, headers=auth).json()
    r = client.post(f"/vocabulario/decks/{comum['id']}/palavras", headers=auth, json={"itens": [_item("x")]})
    assert r.status_code == 400


def test_asterisco_so_sobrevive_na_frase_em_ingles(client, auth, monkeypatch):
    item = _item("pretend")
    item["alerta"] = "Falso cognato: não é 'pretender' (isso é *intend*)."
    item["frases"][0]["pt"] = "Ela fingiu que estava tudo **bem**."
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: json.dumps([item]))
    r = client.post("/vocabulario/gerar", headers=auth, json={"palavras": ["pretend"]}).json()["itens"][0]
    assert r["alerta"] == "Falso cognato: não é 'pretender' (isso é intend)."
    assert r["frases"][0]["pt"] == "Ela fingiu que estava tudo bem."
    assert "**pretend**" in r["frases"][0]["en"]


# ---------------------------------------------------------------- palavra tocada

def _adicionar(client, auth, deck_id, *palavras, **extra):
    r = client.post(f"/vocabulario/decks/{deck_id}/palavras", headers=auth,
                    json={"itens": [_item(p) for p in palavras], **extra})
    assert r.status_code == 200, r.text


def test_palavra_tocada_entra_hoje_mesmo_com_o_limite_gasto(client, auth, relogio):
    deck = _criar(client, auth, palavras=("a1", "b2"), novas_por_dia=1)["id"]
    _responder(client, auth, _proximo(client, auth, deck)["card"]["card_id"], 4)
    assert _proximo(client, auth, deck)["concluido"] is True       # limite do dia gasto

    _adicionar(client, auth, deck, "requirements", hoje=True)
    p = _proximo(client, auth, deck)
    assert p["card"]["palavra"] == "requirements" and p["card"]["nova"] is True
    assert p["contadores"]["novas"] == 1
    _responder(client, auth, p["card"]["card_id"], 4)
    assert _proximo(client, auth, deck)["concluido"] is True


def test_palavra_tocada_passa_na_frente_e_nao_gasta_o_limite(client, auth, relogio):
    deck = _criar(client, auth, palavras=("a1", "b2", "c3"), novas_por_dia=1)["id"]
    _responder(client, auth, _proximo(client, auth, deck)["card"]["card_id"], 4)
    relogio["avancar"](days=60)                                    # a1 vence de novo
    _adicionar(client, auth, deck, "requirements", hoje=True)
    p = _proximo(client, auth, deck)
    assert p["card"]["palavra"] == "requirements"                  # antes da revisão e de b2
    _responder(client, auth, p["card"]["card_id"], 4)
    p = _proximo(client, auth, deck)
    assert p["card"]["palavra"] == "a1"
    assert p["contadores"] == {"novas": 1, "aprendendo": 0, "revisar": 1}   # b2 mantém a vaga


def test_lista_adicionada_de_uma_vez_respeita_o_limite(client, auth, relogio):
    deck = _criar(client, auth, palavras=("a1",), novas_por_dia=1)["id"]
    _adicionar(client, auth, deck, "b2", "c3")
    assert _proximo(client, auth, deck)["contadores"]["novas"] == 1
