"""Dicionário global das palavras tocadas: o que a IA já explicou volta na
hora, pra qualquer pessoa, sem chamar a IA de novo (ver
services/dicionario.py)."""
import json

import pytest

from app.models import Card, DicionarioPalavra
from app.services import dicionario
from app.services import vocabulario as servico
from tests.test_vocabulario import _criar, auth  # noqa: F401
from tests.test_vocabulario_pagina import PAGINA, _criar_da_pagina, _item_pagina, ia  # noqa: F401


def _resposta(palavra, formas, trecho_en, traducao, contexto=False):
    return {**_item_pagina(palavra, formas, trecho_en, traducao=traducao), "depende_contexto": contexto}


@pytest.fixture()
def toque(monkeypatch):
    """A IA do toque: conta as chamadas e responde o que o teste mandar."""
    estado = {"chamadas": 0, "valor": None}

    def falsa(prompt, *a, **kw):
        estado["chamadas"] += 1
        return json.dumps(estado["valor"])
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    return estado


def _deck(client, auth, texto=PAGINA):
    r = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Pág", "folder_id": None, "pagina_texto": texto,
        "itens": [_item_pagina("bottleneck", ["bottleneck"], "…the database becomes the **bottleneck**.")],
    })
    assert r.status_code == 201, r.text
    return r.json()


def _tocar(client, auth, deck, palavra, **extra):
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": palavra, **extra})
    assert r.status_code == 200, r.text
    return r.json()


def _outra_conta(client):
    from tests.test_gravacao_no_servidor import _autenticar
    return _autenticar(client, "outra@estalo.dev")


def test_segundo_toque_em_qualquer_conta_sai_do_dicionario(client, auth, toque):
    deck = _deck(client, auth)
    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "armadilha")
    primeiro = _tocar(client, auth, deck, "pitfall")
    assert primeiro["origem"] == "ia" and toque["chamadas"] == 1

    # Outra pessoa, outro deck: sem IA, mesma tradução, frase do texto DELA.
    outra = _outra_conta(client)
    texto = "Avoid this pitfall when you design the schema. It costs a lot later."
    deck2 = _deck(client, outra, texto=texto)
    item = _tocar(client, outra, deck2, "pitfall")
    assert toque["chamadas"] == 1
    assert item["origem"] == "dicionario"
    assert item["traducao"] == "armadilha" and item["fala"] == primeiro["fala"]
    assert item["trecho"] is None
    assert item["trecho_pendente"] == "Avoid this **pitfall** when you design the schema."
    # As frases inventadas pela IA vêm; o trecho do livro da 1ª pessoa, nunca.
    assert all("stale data" not in f["en"] for f in item["frases"]) and item["frases"]


def test_palavra_que_muda_de_sentido_vai_sempre_a_ia(client, auth, toque):
    deck = _deck(client, auth)
    toque["valor"] = _resposta("cache", ["cache"], "…adding a **cache**.", "cache", contexto=True)
    assert _tocar(client, auth, deck, "cache")["origem"] == "contexto"
    assert _tocar(client, auth, deck, "cache")["origem"] == "contexto"
    assert toque["chamadas"] == 2


def test_sem_a_marca_da_ia_conta_como_muda_de_sentido(client, auth, toque):
    deck = _deck(client, auth)
    item = _item_pagina("pitfall", ["pitfall"], "The first pitfall is stale data.", traducao="armadilha")
    toque["valor"] = item   # IA não disse depende_contexto
    _tocar(client, auth, deck, "pitfall")
    _tocar(client, auth, deck, "pitfall")
    assert toque["chamadas"] == 2


def test_nao_e_esse_sentido_pede_a_ia_e_ninguem_mais_recebe_o_antigo(client, auth, toque):
    deck = _deck(client, auth)
    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "armadilha")
    _tocar(client, auth, deck, "pitfall")
    assert _tocar(client, auth, deck, "pitfall")["origem"] == "dicionario"

    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "cilada")
    novo = _tocar(client, auth, deck, "pitfall", outro_sentido=True)
    assert novo["origem"] == "outro_sentido" and novo["traducao"] == "cilada"
    assert toque["chamadas"] == 2
    # Daí em diante a palavra vai sempre à IA, pra todo mundo.
    outra = _outra_conta(client)
    assert _tocar(client, outra, _deck(client, outra), "pitfall")["origem"] == "contexto"
    assert toque["chamadas"] == 3


def test_expressao_na_frase_vence_a_palavra_solta(client, auth, toque, db_session):
    texto = "The billing module was tightly coupled to the user module. Each part is coupled loosely."
    deck = _deck(client, auth, texto=texto)
    toque["valor"] = _resposta("tightly coupled", ["tightly coupled"], "The billing module was tightly coupled…",
                               "fortemente acoplado")
    _tocar(client, auth, deck, "tightly")
    # "coupled" sozinho NÃO virou entrada da expressão.
    formas = {l.forma for l in db_session.query(DicionarioPalavra)}
    assert formas == {"tightly coupled"}
    item = _tocar(client, auth, deck, "coupled")
    assert item["origem"] == "dicionario" and item["palavra"] == "tightly coupled"
    assert item["na_pagina"] == ["tightly coupled"]
    assert toque["chamadas"] == 1


def test_expressao_fora_da_frase_nao_responde_pela_palavra(client, auth, toque):
    deck = _deck(client, auth, texto="The billing module was tightly coupled to the user module.")
    toque["valor"] = _resposta("tightly coupled", ["tightly coupled"], "…", "fortemente acoplado")
    _tocar(client, auth, deck, "coupled")
    outra = _outra_conta(client)
    deck2 = _deck(client, outra, texto="These two modules are coupled by a queue.")
    toque["valor"] = _resposta("couple", ["coupled"], "…", "ligado")
    item = _tocar(client, outra, deck2, "coupled")
    assert item["origem"] == "ia" and item["traducao"] == "ligado"


def test_flexao_tocada_e_forma_de_dicionario_servem_as_duas(client, auth, toque):
    deck = _deck(client, auth, texto="The team noticed the bug. Did you notice it too?")
    toque["valor"] = _resposta("notice", ["noticed"], "The team noticed the bug.", "perceber")
    _tocar(client, auth, deck, "noticed")
    assert _tocar(client, auth, deck, "notice")["origem"] == "dicionario"
    assert toque["chamadas"] == 1


def test_nome_proprio_nao_vai_pro_dicionario(client, auth, toque, db_session):
    deck = _deck(client, auth, texto="Yesterday Kevin deployed the service to production.")
    toque["valor"] = _resposta("Kevin", ["Kevin"], "Yesterday Kevin deployed…", "Kevin (nome)")
    _tocar(client, auth, deck, "Kevin")
    assert db_session.query(DicionarioPalavra).count() == 0


def test_versao_antiga_do_dicionario_nao_e_servida(client, auth, toque, monkeypatch):
    deck = _deck(client, auth)
    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "armadilha")
    _tocar(client, auth, deck, "pitfall")
    monkeypatch.setattr(dicionario, "VERSAO_DICIONARIO", 2)
    assert _tocar(client, auth, deck, "pitfall")["origem"] == "ia"


def test_dicionario_quebrado_cai_na_ia_sem_erro(client, auth, toque, monkeypatch):
    from sqlalchemy.exc import OperationalError

    def quebra(*a, **k):
        raise OperationalError("SELECT", {}, Exception("no such table: dicionario_palavras"))
    monkeypatch.setattr(dicionario, "_linhas_para", quebra)
    deck = _deck(client, auth)
    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "armadilha")
    assert _tocar(client, auth, deck, "pitfall")["origem"] == "ia"


# ---------------------------------------------------------------- adicionar o que veio do dicionário

def _do_dicionario(client, auth, toque):
    deck = _deck(client, auth)
    toque["valor"] = _resposta("pitfall", ["pitfall"], "The first pitfall is stale data.", "armadilha")
    _tocar(client, auth, deck, "pitfall")
    item = _tocar(client, auth, deck, "pitfall")
    assert item["origem"] == "dicionario"
    return deck, item


def test_adicionar_do_dicionario_traduz_a_frase_do_livro(client, auth, toque, monkeypatch, db_session):
    deck, item = _do_dicionario(client, auth, toque)
    pedidos = []
    monkeypatch.setattr(dicionario, "_chamar_ia",
                        lambda p, *a, **k: pedidos.append(json.loads(p)) or json.dumps(["A primeira armadilha são dados velhos."]))
    r = client.post(f"/vocabulario/decks/{deck['id']}/palavras", headers=auth, json={"itens": [item]})
    assert r.json() == {"adicionadas": 1, "repetidas": 0}
    assert pedidos == [["The first pitfall is stale data."]]   # sem os ** da marcação
    card = db_session.query(Card).filter(Card.deck_id == deck["id"], Card.front == "pitfall").one()
    assert card.vocab["trecho"] == {"en": "The first **pitfall** is stale data.",
                                    "pt": "A primeira armadilha são dados velhos."}
    assert card.vocab["frases"][0] == card.vocab["trecho"]
    assert "trecho_pendente" not in card.vocab and "origem" not in card.vocab


def test_adicionar_do_dicionario_com_a_ia_fora_salva_sem_a_frase_do_livro(client, auth, toque, monkeypatch, db_session):
    from app.services.ai import IAError
    deck, item = _do_dicionario(client, auth, toque)

    def quebra(*a, **k):
        raise IAError("fora")
    monkeypatch.setattr(dicionario, "_chamar_ia", quebra)
    r = client.post(f"/vocabulario/decks/{deck['id']}/palavras", headers=auth, json={"itens": [item]})
    assert r.json() == {"adicionadas": 1, "repetidas": 0}
    card = db_session.query(Card).filter(Card.deck_id == deck["id"], Card.front == "pitfall").one()
    assert card.vocab["trecho"] is None and card.vocab["frases"]


def test_adicionar_do_dicionario_em_deck_sem_livro_vira_so_exemplo(client, auth, toque, monkeypatch, db_session):
    _do_dicionario(client, auth, toque)
    comum = _criar(client, auth, palavras=("deadline",))
    item = _tocar(client, auth, comum, "pitfall", frase="Watch out for this **pitfall** today.")
    assert item["origem"] == "dicionario" and item["trecho"] is None
    monkeypatch.setattr(dicionario, "_chamar_ia", lambda *a, **k: json.dumps(["Cuidado com essa armadilha hoje."]))
    client.post(f"/vocabulario/decks/{comum['id']}/palavras", headers=auth, json={"itens": [item]})
    card = db_session.query(Card).filter(Card.deck_id == comum["id"], Card.front == "pitfall").one()
    assert card.vocab["trecho"] is None
    assert card.vocab["frases"][0]["pt"] == "Cuidado com essa armadilha hoje."


@pytest.mark.parametrize("texto,forma,esperado", [
    ("One. The first pitfall is stale data. Two.", "pitfall", "The first **pitfall** is stale data."),
    ("a " * 50 + "pitfall " + "b " * 50 + ".", "pitfall", None),
])
def test_frase_com(texto, forma, esperado):
    frase = dicionario.frase_com(texto, forma)
    if esperado:
        assert frase == esperado
    else:
        assert "**pitfall**" in frase and frase.startswith("… ") and frase.endswith(" …")
        assert len(frase.split()) <= 33


def test_palavra_da_lista_de_varios_sentidos_vai_a_ia_mesmo_se_a_ia_disser_que_nao(client, auth, toque):
    # Medido: a OpenAI marcou "worker" como de sentido único.
    deck = _deck(client, auth, texto="We moved slow jobs to a background worker.")
    toque["valor"] = _resposta("worker", ["worker"], "…a background **worker**.", "processo", contexto=False)
    assert _tocar(client, auth, deck, "worker")["origem"] == "contexto"
    toque["valor"] = _resposta("job", ["jobs"], "…slow **jobs**…", "tarefa", contexto=False)
    assert _tocar(client, auth, deck, "jobs")["origem"] == "contexto"
    toque["valor"] = _resposta("worker", ["worker"], "…a background **worker**.", "processo", contexto=False)
    assert _tocar(client, auth, deck, "worker")["origem"] == "contexto"
    assert toque["chamadas"] == 3


@pytest.mark.parametrize("formas,esperado", [
    (["workers"], True), (["jobs"], True), (["released"], True), (["pages"], True),
    (["bottleneck"], False), (["user"], False), (["boring"], False), (["tightly coupled"], False),
])
def test_sempre_contexto(formas, esperado):
    assert dicionario.sempre_contexto(formas) is esperado
