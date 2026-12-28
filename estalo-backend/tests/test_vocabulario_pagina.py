"""Vocabulário a partir de uma página de livro: a IA escolhe, o Estalo pula
o que a pessoa já estuda, e a tela "Ler a página" mostra quanto ela já sabe."""
import json

import pytest

from app.models import Card, Folder
from app.services import vocabulario as servico
from tests.test_vocabulario import _criar, _proximo, _responder, auth, relogio  # noqa: F401

PAGINA = (
    "Every team eventually hits a wall: the database becomes the bottleneck. "
    "Requests pile up, and someone suggests adding a cache. He pretended it was fine. "
    "The first pitfall is stale data. Stale data is harmless for a catalog, "
    "but not for a bank balance. Before you roll out a cache, think about it."
)


def _item_pagina(palavra, formas, trecho_en, traducao="tradução", fala="BÓ·tol·nek"):
    return {
        "palavra": palavra, "na_pagina": formas, "fala": fala, "classe": "substantivo",
        "traducao": traducao,
        "trecho": {"en": trecho_en, "pt": "Trecho em português."},
        "frases": [{"en": f"New **{palavra}** here.", "pt": "Frase nova."},
                   {"en": f"Another **{palavra}**.", "pt": "Outra."}],
        "alerta": None, "combina": [],
    }


RESPOSTA_IA = [
    _item_pagina("hit a wall", ["hits a wall", "hit a wall"], "Every team eventually hits a wall: the database…"),
    _item_pagina("bottleneck", ["bottleneck", "bottlenecks"], "…the database becomes the **bottleneck**."),
    _item_pagina("pretend", ["pretended"], "He **pretended** it was fine."),   # já estuda
    _item_pagina("stale", ["stale", "Stale"], "The first pitfall is **stale** data.", fala="in·vÉ·li"),
    _item_pagina("roll out", ["roll out"], "Before you **roll out** a cache, think about it."),
    {"palavra": "quebrada"},                                                     # sem tradução
]


@pytest.fixture()
def ia(monkeypatch):
    pedidos = []

    def falsa(prompt, *a, **kw):
        pedidos.append(json.loads(prompt))
        return json.dumps(RESPOSTA_IA)
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    return pedidos


def _analisar(client, auth, texto=PAGINA):
    r = client.post("/vocabulario/pagina", headers=auth, json={"texto": texto})
    assert r.status_code == 200, r.text
    return r.json()


def _criar_da_pagina(client, auth, itens, folder_id=None):
    r = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Cap. 3 · pág. 42", "folder_id": folder_id, "itens": itens, "pagina_texto": PAGINA,
    })
    assert r.status_code == 201, r.text
    return r.json()


# ---------------------------------------------------------------- escolher

def test_ia_escolhe_e_o_estalo_pula_o_que_ja_se_estuda(client, auth, ia):
    _criar(client, auth, palavras=("pretend", "deadline"))
    res = _analisar(client, auth)

    assert [i["palavra"] for i in res["itens"]] == ["hit a wall", "bottleneck", "stale", "roll out"]
    # A lista do que a pessoa já estuda foi junto no pedido...
    assert set(ia[0]["ja_estuda"]) == {"pretend", "deadline"} and ia[0]["pagina"] == PAGINA
    # ...e só aparece como "ficou de fora" o que está NESTA página.
    assert res["ja_estuda"] == ["pretend"]


def test_frase_do_livro_vem_primeiro_e_marcada(client, auth, ia):
    itens = {i["palavra"]: i for i in _analisar(client, auth)["itens"]}
    wall = itens["hit a wall"]
    # A IA esqueceu de marcar: o Estalo marca a forma que está no trecho.
    assert wall["trecho"]["en"] == "Every team eventually **hits a wall**: the database…"
    assert wall["frases"][0] == wall["trecho"] and len(wall["frases"]) == 3
    # Só ficam as formas que estão mesmo na página.
    assert wall["na_pagina"] == ["hits a wall"]
    assert itens["bottleneck"]["na_pagina"] == ["bottleneck"]


def test_pronuncia_torta_some_em_vez_de_ensinar_errado(client, auth, ia):
    itens = {i["palavra"]: i for i in _analisar(client, auth)["itens"]}
    assert itens["stale"]["fala"] == ""
    assert itens["bottleneck"]["fala"] == "BÓ·tol·nek"


def test_porcentagem_conta_as_palavras_que_faltam(client, auth, ia):
    res = _analisar(client, auth)
    total = res["total_palavras"]
    # hits a wall (3) + bottleneck (1) + pretended (1) + stale x2 + roll out (2) = 9
    assert res["conhece_pct"] == round(100 * (1 - 9 / total))


@pytest.mark.parametrize("texto", ["curto demais", "x" * (servico.PAGINA_MAX_CARACTERES + 1)])
def test_texto_fora_do_tamanho_nem_chama_a_ia(client, auth, monkeypatch, texto):
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    r = client.post("/vocabulario/pagina", headers=auth, json={"texto": texto})
    assert r.status_code == 422


def test_ia_fora_do_ar_na_pagina_vira_503(client, auth, monkeypatch):
    def quebra(*a, **k):
        raise servico.IAError("caiu")
    monkeypatch.setattr(servico, "_chamar_ia", quebra)
    assert client.post("/vocabulario/pagina", headers=auth, json={"texto": PAGINA}).status_code == 503


# ---------------------------------------------------------------- deck e revisão

def test_deck_da_pagina_guarda_o_texto(client, auth, ia, db_session):
    itens = _analisar(client, auth)["itens"]
    deck = _criar_da_pagina(client, auth, itens)
    assert deck["tem_pagina"] is True
    comum = _criar(client, auth, palavras=("deadline",))
    assert comum["tem_pagina"] is False
    lista = {d["id"]: d for d in client.get("/decks", headers=auth).json()}
    assert lista[deck["id"]]["tem_pagina"] is True and lista[comum["id"]]["tem_pagina"] is False
    card = db_session.query(Card).filter(Card.deck_id == deck["id"]).order_by(Card.id).first()
    assert card.vocab["trecho"]["en"].startswith("Every team")


def test_revisao_mostra_a_frase_do_livro_e_depois_gira(client, auth, ia, relogio, db_session):
    pasta = Folder(name="Caching na prática", owner_id=1)
    db_session.add(pasta)
    db_session.commit()
    itens = _analisar(client, auth)["itens"]
    deck = _criar_da_pagina(client, auth, itens, folder_id=pasta.id)

    p = _proximo(client, auth, deck["id"])
    assert p["card"]["palavra"] == "hit a wall"
    assert p["card"]["do_livro"] is True
    assert p["pagina"]["livro"] == "Caching na prática"

    _responder(client, auth, p["card"]["card_id"], 1)   # errei: volta em 1 min
    relogio["avancar"](minutes=2)
    de_novo = _proximo(client, auth, deck["id"])
    assert de_novo["card"]["card_id"] == p["card"]["card_id"]
    assert de_novo["card"]["do_livro"] is False          # agora uma frase da IA


def test_deck_de_palavras_digitadas_nao_tem_pagina(client, auth):
    deck = _criar(client, auth)
    assert _proximo(client, auth, deck["id"])["pagina"] is None
    assert client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).status_code == 404


# ---------------------------------------------------------------- ler a página

def test_ler_a_pagina_acompanha_o_que_foi_aprendido(client, auth, ia, relogio):
    analise = _analisar(client, auth)
    itens = analise["itens"]
    deck = _criar_da_pagina(client, auth, itens)

    antes = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()
    assert antes["texto"] == PAGINA and antes["aprendidas"] == 0
    assert {p["estado"] for p in antes["palavras"]} == {"nova"}
    assert antes["conhece_pct"] == analise["conhece_pct"]
    # Analisar a mesma página de novo: agora tudo já é "já estuda".
    assert _analisar(client, auth)["itens"] == []

    # "Fácil" numa palavra nova pula os minutos: já sai aprendida.
    stale = next(c for c in itens if c["palavra"] == "stale")
    while (p := _proximo(client, auth, deck["id"]))["card"]["palavra"] != "stale":
        _responder(client, auth, p["card"]["card_id"], 3)   # bom: fica aprendendo
    _responder(client, auth, p["card"]["card_id"], 4)

    depois = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()
    estados = {p["palavra"]: p["estado"] for p in depois["palavras"]}
    assert estados["stale"] == "aprendida"
    assert estados["hit a wall"] == "aprendendo"
    assert depois["aprendidas"] == 1
    # stale aparece 2 vezes: a página ficou 2 palavras mais conhecida.
    total = antes["conhece_pct"]
    assert depois["conhece_pct"] > total
    assert next(p for p in depois["palavras"] if p["palavra"] == "stale")["formas"] == stale["na_pagina"]
    # A tela final da sessão usa o mesmo número.
    assert _proximo(client, auth, deck["id"])["pagina"]["conhece_pct"] == depois["conhece_pct"]


def test_leitura_de_deck_de_outra_pessoa_e_404(client, auth, ia):
    from tests.test_gravacao_no_servidor import _autenticar
    deck = _criar_da_pagina(client, auth, _analisar(client, auth)["itens"])
    outro = _autenticar(client, "outra@estalo.dev")
    assert client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=outro).status_code == 404


# ---------------------------------------------------------------- regras puras

@pytest.mark.parametrize("fala,ok", [
    ("pri·TÉND", True), ("PÁIL ÁP", True), ("RÚL ov THAM", True), ("ÉK·tchu·a·li", True),
    ("in·vÉ·li·DÉI·shon", False),   # sílaba metade maiúscula
    ("SÁ·tōl", False),              # letra que não é do português
    ("RÁ·ðer ðan", False),          # idem (ð), visto na IA de verdade
    ("DI·fren·S", False),           # sílaba sem vogal
    ("tu·do mi·NÚS·cu·lo", True),
    ("de·vel·op", False),           # várias sílabas, nenhuma tônica
    ("/prɪˈtɛnd/", False),          # IPA
])
def test_regra_da_pronuncia_escrita(fala, ok):
    assert (servico._fala_valida(fala) == fala) is ok


@pytest.mark.parametrize("fala,esperado", [
    ("mâst", "MÂST"), ("di", "DI"), ("uén", "UÉN"), ("pail ap", "PAIL AP"),   # visto na IA de verdade (when, must, the)
    ("MÂST", "MÂST"),
])
def test_palavra_de_uma_silaba_em_minusculo_vira_tonica(fala, esperado):
    assert servico._fala_valida(fala) == esperado


def test_ja_estuda_reconhece_flexoes_simples():
    texto = "She pretended to work. Deadlines matter. We figured it out."
    assert servico.ja_estuda_na_pagina(texto, ["pretend", "deadline", "figure out", "actually"]) == [
        "pretend", "deadline",
    ]


# ---------------------------------------------------------------- tocar numa palavra de fora

def _deck_com_pagina(client, auth, ia):
    itens = [i for i in _analisar(client, auth)["itens"] if i["palavra"] == "bottleneck"]
    return _criar_da_pagina(client, auth, itens)


@pytest.fixture()
def ia_tocada(monkeypatch):
    """Depois de criar o deck, a IA passa a responder o toque numa palavra."""
    pedidos, resposta = [], {}

    def falsa(prompt, *a, **kw):
        pedidos.append({"prompt": json.loads(prompt), "instrucao": kw.get("instrucao_sistema")})
        return json.dumps(resposta["valor"])
    return pedidos, resposta, falsa


def test_tocar_explica_e_adicionar_entra_no_deck_e_na_leitura(client, auth, ia, monkeypatch, ia_tocada):
    deck = _deck_com_pagina(client, auth, ia)
    antes = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()

    pedidos, resposta, falsa = ia_tocada
    resposta["valor"] = _item_pagina("pitfall", ["pitfall"], "The first pitfall is stale data.", traducao="armadilha")
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "pitfall"})
    assert r.status_code == 200, r.text
    item = r.json()
    assert pedidos[0]["prompt"] == {"tocou": "pitfall", "trecho_da_pagina": PAGINA}
    assert "tocou" in pedidos[0]["instrucao"]
    assert item["traducao"] == "armadilha" and item["na_pagina"] == ["pitfall"]
    assert item["trecho"]["en"] == "The first **pitfall** is stale data." == item["frases"][0]["en"]
    # Explicar não grava nada.
    assert client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json() == antes

    r = client.post(f"/vocabulario/decks/{deck['id']}/palavras", headers=auth, json={"itens": [item]})
    assert r.json() == {"adicionadas": 1, "repetidas": 0}
    depois = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()
    nova = next(p for p in depois["palavras"] if p["palavra"] == "pitfall")
    assert nova["estado"] == "nova" and nova["formas"] == ["pitfall"]
    assert depois["conhece_pct"] < antes["conhece_pct"]


def test_palavra_tocada_flexionada_vale_mesmo_se_a_ia_der_so_o_infinitivo(client, auth, ia, monkeypatch, ia_tocada):
    deck = _deck_com_pagina(client, auth, ia)
    _, resposta, falsa = ia_tocada
    # A IA devolve em lista e sem a forma da página: o Estalo aceita.
    resposta["valor"] = [_item_pagina("suggest", [], "Someone **suggests** adding a cache.")]
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    item = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth,
                       json={"palavra": " suggests "}).json()
    assert item["palavra"] == "suggest" and item["na_pagina"] == ["suggests"]


def test_tocar_palavra_que_nao_esta_na_pagina_nem_chama_a_ia(client, auth, ia, monkeypatch):
    deck = _deck_com_pagina(client, auth, ia)
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "kubernetes"})
    assert r.status_code == 422


def test_tocar_com_a_ia_fora_do_ar_vira_503(client, auth, ia, monkeypatch):
    deck = _deck_com_pagina(client, auth, ia)

    def quebra(*a, **k):
        raise servico.IAError("caiu")
    monkeypatch.setattr(servico, "_chamar_ia", quebra)
    assert client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth,
                       json={"palavra": "pitfall"}).status_code == 503


def test_tocar_em_deck_sem_pagina_ou_de_outra_pessoa_e_404(client, auth, ia):
    from tests.test_gravacao_no_servidor import _autenticar
    comum = _criar(client, auth, palavras=("deadline",))
    assert client.post(f"/vocabulario/decks/{comum['id']}/explicar", headers=auth,
                       json={"palavra": "deadline"}).status_code == 404
    deck = _deck_com_pagina(client, auth, ia)
    outro = _autenticar(client, "outra@estalo.dev")
    assert client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=outro,
                       json={"palavra": "pitfall"}).status_code == 404


def test_so_o_paragrafo_da_palavra_vai_pra_ia():
    texto = "First paragraph about caching.\n\nThe second one has a pitfall.\n\nThird."
    assert servico.paragrafo_com(texto, "pitfall") == "The second one has a pitfall."
    assert servico.paragrafo_com(texto, "Pitfall") == "The second one has a pitfall."
    assert servico.paragrafo_com(texto, "pit") is None


@pytest.mark.parametrize("bruto, arrumado", [
    ("the organi- zation of code", "the organization of code"),
    ("is consid-\nered a minor", "is considered a minor"),
    ("read- and write-heavy", "read- and write-heavy"),   # elipse de verdade
    ("Cloud-native apps", "Cloud-native apps"),            # hífen de verdade
])
def test_arrumar_texto_do_pdf(bruto, arrumado):
    assert servico.arrumar_texto_do_pdf(bruto) == arrumado


def test_pagina_salva_com_hifen_do_pdf_aparece_arrumada(client, auth, ia, monkeypatch, ia_tocada, db_session):
    # Páginas coladas antes da limpeza ficaram com "organi- zation" no banco.
    deck = _deck_com_pagina(client, auth, ia)
    from app.models import Deck
    d = db_session.get(Deck, deck["id"])
    d.pagina_texto = PAGINA + " The organi- zation of code is often consid- ered minor."
    db_session.commit()

    texto = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()["texto"]
    assert "organization" in texto and "considered" in texto and "organi-" not in texto

    pedidos, resposta, falsa = ia_tocada
    resposta["valor"] = _item_pagina("organization", ["organization"], "The organization of code.")
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "organization"})
    assert r.status_code == 200, r.text
    assert "organization" in pedidos[0]["prompt"]["trecho_da_pagina"]


@pytest.mark.parametrize("tocada, palavra, formas, ok", [
    ("original", "original", ["original"], True),
    ("original", "codebase", ["codebase"], False),   # a vizinha: visto em produção
    ("suggests", "suggest", [], True),
    ("rather", "rather than", ["rather than"], True),
    ("went", "go", ["went"], True),
    ("went", "go", [], False),
])
def test_confere_se_a_ia_explicou_a_palavra_tocada(tocada, palavra, formas, ok):
    assert servico._e_a_palavra_tocada({"palavra": palavra, "na_pagina": formas}, tocada) is ok


def test_ia_explica_a_vizinha_pergunta_de_novo_e_depois_desiste(client, auth, ia, monkeypatch):
    deck = _deck_com_pagina(client, auth, ia)
    respostas = [_item_pagina("bottleneck", ["bottleneck"], "…the database becomes the **bottleneck**."),
                 _item_pagina("pitfall", ["pitfall"], "The first pitfall is stale data.")]
    chamadas = []

    def falsa(*a, **k):
        chamadas.append(1)
        return json.dumps(respostas[min(len(chamadas), 2) - 1])
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "pitfall"})
    assert r.status_code == 200 and r.json()["palavra"] == "pitfall" and len(chamadas) == 2

    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: json.dumps(respostas[0]))
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "pitfall"})
    assert r.status_code == 503


@pytest.mark.parametrize("bruto", [
    "the organi-\u00a0zation of",      # NBSP depois do hífen
    "the organi\u2010 zation of",      # hífen tipográfico
    "the organi\u00adzation of",       # hífen invisível, sem espaço
    "the organi\u00ad zation of",
])
def test_arrumar_texto_do_pdf_aceita_as_variantes_de_hifen_e_espaco(bruto):
    assert servico.arrumar_texto_do_pdf(bruto) == "the organization of"


@pytest.mark.parametrize("frase, esperado", [
    ("a main appli-cation and", "a main application and"),
    ("a one-month lead time", "a one-month lead time"),       # composto de verdade
    ("a re-deploy here", "a re-deploy here"),                  # "redeploy" não está na página
])
def test_juntar_hifen_pela_pagina(frase, esperado):
    pagina = "There is a main application and a one-month lead time. Also a one-month plan."
    assert servico.juntar_hifen_pela_pagina(frase, pagina) == esperado


def test_revisao_mostra_a_frase_do_livro_sem_o_hifen_do_pdf(client, auth, ia, db_session):
    deck = _deck_com_pagina(client, auth, ia)
    # Card salvo com a quebra do PDF copiada pela IA, sem espaço.
    card = db_session.query(Card).filter(Card.deck_id == deck["id"]).order_by(Card.id).first()
    trecho = {**card.vocab["trecho"], "en": card.vocab["trecho"]["en"].replace("database", "data-base")}
    card.vocab = {**card.vocab, "trecho": trecho, "frases": [trecho, *card.vocab["frases"][1:]]}
    db_session.commit()
    mostrado = client.get(f"/vocabulario/decks/{deck['id']}/proximo", headers=auth).json()["card"]
    assert "the database" in mostrado["frase"]["en"] and mostrado["do_livro"] is True


def test_tocar_na_frase_da_revisao_usa_a_frase(client, auth, ia, monkeypatch, ia_tocada):
    deck = _deck_com_pagina(client, auth, ia)
    pedidos, resposta, falsa = ia_tocada
    resposta["valor"] = _item_pagina("tightly coupled", ["tightly coupled"], "A tightly coupled worker.")
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    frase = "A tightly coupled worker that **collaborates**."
    r = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth,
                    json={"palavra": "coupled", "frase": frase})
    assert r.status_code == 200, r.text
    assert pedidos[0]["prompt"] == {"tocou": "coupled", "trecho_da_pagina": "A tightly coupled worker that collaborates."}
    assert r.json()["palavra"] == "tightly coupled"
    assert "sentido técnico" in pedidos[0]["instrucao"]


def test_tocar_em_deck_sem_livro_funciona_com_a_frase_e_nao_vira_trecho(client, auth, monkeypatch, ia_tocada):
    comum = _criar(client, auth, palavras=("deadline",))
    pedidos, resposta, falsa = ia_tocada
    resposta["valor"] = _item_pagina("tight", ["tight"], "The deadline is **tight**.")
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    r = client.post(f"/vocabulario/decks/{comum['id']}/explicar", headers=auth,
                    json={"palavra": "tight", "frase": "The **deadline** is tight."})
    assert r.status_code == 200, r.text
    assert r.json()["trecho"] is None
    # Palavra fora da frase: nem chama a IA.
    monkeypatch.setattr(servico, "_chamar_ia", lambda *a, **k: pytest.fail("não devia chamar a IA"))
    assert client.post(f"/vocabulario/decks/{comum['id']}/explicar", headers=auth,
                       json={"palavra": "kubernetes", "frase": "The deadline is tight."}).status_code == 422


# ---------------------------------------------------------------- forma que é uma frase inteira

FRASE_LONGA = "is actually made of up a dozen or more source code repositories"


@pytest.mark.parametrize("forma,palavra,ok", [
    ("actually", "actually", True), ("hits a wall", "hit a wall", True), ("rolled it out", "roll out", True),
    ("broke", "break", True), (FRASE_LONGA, "actually", False), ("", "actually", False),
])
def test_forma_plausivel(forma, palavra, ok):
    assert servico.forma_plausivel(forma, palavra) is ok


def test_ia_que_devolve_a_frase_como_forma_nao_sublinha_a_frase(client, auth, ia, monkeypatch, ia_tocada):
    texto = f"Your application {FRASE_LONGA}. This makes it hard."
    r = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Pág", "folder_id": None, "pagina_texto": texto,
        "itens": [_item_pagina("bottleneck", ["bottleneck"], "…the **bottleneck**.")],
    })
    deck = r.json()
    pedidos, resposta, falsa = ia_tocada
    resposta["valor"] = _item_pagina("actually", [FRASE_LONGA], f"Your application {FRASE_LONGA}.", traducao="na verdade")
    monkeypatch.setattr(servico, "_chamar_ia", falsa)
    item = client.post(f"/vocabulario/decks/{deck['id']}/explicar", headers=auth, json={"palavra": "actually"}).json()
    assert item["na_pagina"] == ["actually"]


def test_forma_longa_ja_salva_e_filtrada_na_leitura(client, auth, ia, db_session):
    texto = f"Your application {FRASE_LONGA}. This makes it hard."
    deck = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Pág", "folder_id": None, "pagina_texto": texto,
        "itens": [_item_pagina("actually", ["actually"], f"Your application {FRASE_LONGA}.")],
    }).json()
    card = db_session.query(Card).filter(Card.deck_id == deck["id"]).one()
    card.vocab = {**card.vocab, "na_pagina": [FRASE_LONGA]}   # salvo antes da regra
    db_session.commit()
    leitura = client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()
    assert next(p for p in leitura["palavras"] if p["palavra"] == "actually")["formas"] == ["actually"]


def test_vizinha_com_forma_de_frase_nao_engana_a_conferencia():
    # A IA explicou "repositories" mas pôs a frase inteira (com "actually") nas formas.
    dado = {"palavra": "repository", "na_pagina": [FRASE_LONGA]}
    assert not servico._e_a_palavra_tocada(dado, "actually")


# "fi" que o PDF copia como um sinal só (print do usuário, 2026-12-27).
@pytest.mark.parametrize("bruto, arrumado", [
    ("mobile \ue001rst is. API \ue001rst means", "mobile first is. API first means"),
    ("a work\ufffdow, no e\ufffdort, the of\ufffdce", "a workflow, no effort, the office"),   # mesmo código, letras diferentes
    ("ﬁnd the ﬂow", "find the flow"),
    ("cuto\x02 is o\x02", "cutoff is off"),
    ("\ue001rst \ue001zzle", "first fizzle"),               # a conhecida ensina a desconhecida
    ("\uf0b7 item \uf0b7Item", "\uf0b7 item \uf0b7Item"),   # marcador de lista
    ("a \ue001zzle", "a \ue001zzle"),                       # sem pista, não inventa
    ("signi\ue001- cant", "significant"),
    ("linha\n\toutra", "linha\n\toutra"),
])
def test_arrumar_ligadura_perdida_do_pdf(bruto, arrumado):
    assert servico.arrumar_texto_do_pdf(bruto) == arrumado


def test_pagina_e_card_ja_salvos_com_o_sinal_quebrado_aparecem_certos(client, auth, ia, db_session):
    deck = _deck_com_pagina(client, auth, ia)
    from app.models import Deck
    db_session.get(Deck, deck["id"]).pagina_texto = PAGINA + " These days mobile \ue001rst is popular."
    card = db_session.query(Card).filter(Card.deck_id == deck["id"]).order_by(Card.id).first()
    trecho = {**card.vocab["trecho"], "en": card.vocab["trecho"]["en"] + " The \ue001rst one."}
    card.vocab = {**card.vocab, "trecho": trecho, "frases": [trecho, *card.vocab["frases"][1:]]}
    db_session.commit()
    assert "mobile first is" in client.get(f"/vocabulario/decks/{deck['id']}/leitura", headers=auth).json()["texto"]
    mostrado = client.get(f"/vocabulario/decks/{deck['id']}/proximo", headers=auth).json()["card"]
    assert mostrado["frase"]["en"].endswith("The first one.")
