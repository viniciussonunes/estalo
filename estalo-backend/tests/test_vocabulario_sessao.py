"""GET /vocabulario/decks/{id}/sessao: tudo que o app precisa pra revisar sozinho.

O app repete no aparelho a escolha da próxima palavra e o FSRS. O gabarito
(tests/fixtures/ingles_gabarito.json) é uma longa temporada de estudo jogada
neste servidor; estalo-frontend/e2e/ingles-gabarito.spec.js joga a mesma no
app e compara passo a passo. Mudou a regra de propósito? Regrave com
    REGRAVAR_GABARITO=1 pytest tests/test_vocabulario_sessao.py
e ajuste o app até o teste dele passar.
"""
import json
import os
import random
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app.models import Card
from app.routers import study, vocabulario
from tests.test_gravacao_no_servidor import _autenticar

GABARITO = Path(__file__).parent / "fixtures" / "ingles_gabarito.json"
FUSO = "America/Sao_Paulo"
INICIO = datetime(2026, 12, 16, 15, 0, 0)

PAGINA = (
    "The bottleneck is rarely the code. A bottleneck slows every application, and the "
    "application pays the price. Teams that ship often roll back quickly; they roll back "
    "without fear. Latency matters, throughput matters, and downtime hurts everyone."
)


@pytest.fixture()
def relogio(monkeypatch):
    estado = {"agora": INICIO}
    monkeypatch.setattr(study, "_agora_utc", lambda: estado["agora"])
    monkeypatch.setattr(vocabulario, "_agora_utc", lambda: estado["agora"])
    return estado


@pytest.fixture()
def auth(client):
    return {**_autenticar(client, "sessao@estalo.dev"), "X-User-Timezone": FUSO}


def _item(palavra, n_frases, trecho=None, formas=()):
    frases = [{"en": f"Example {i} with **{palavra}** here.", "pt": f"Exemplo {i}."} for i in range(n_frases)]
    if n_frases > 2:
        frases[1]["en"] = f"No mark for {palavra}."  # sem lacuna: só serve pra ler
    item = {
        "palavra": palavra, "traducao": f"tradução de {palavra}", "fala": "FA·la", "classe": "verbo",
        "frases": frases, "alerta": None, "combina": [],
    }
    if trecho:
        item["trecho"] = {"en": trecho, "pt": "Do livro."}
        item["frases"] = [item["trecho"], *frases][:5]
        item["na_pagina"] = list(formas)
    return item


def _criar(client, auth):
    itens = [
        _item("bottleneck", 3, "The **bottleneck** is rarely the code.", ["bottleneck"]),
        _item("application", 2, "slows every **appli-cation**", ["application"]),
        _item("roll back", 4, "Teams that ship often **roll back** quickly", ["roll back"]),
        _item("latency", 1, "**Latency** matters", ["Latency"]),
        _item("throughput", 3), _item("downtime", 5), _item("outage", 1), _item("rollout", 2),
    ]
    r = client.post("/vocabulario/decks", headers=auth, json={
        "titulo": "Cap. 3", "novas_por_dia": 3, "itens": itens, "pagina_texto": PAGINA,
    })
    assert r.status_code == 201, r.text
    deck_id = r.json()["id"]
    r = client.post(f"/vocabulario/decks/{deck_id}/palavras", headers=auth,
                    json={"itens": [_item("downtime budget", 2), _item("backlog", 3)], "hoje": True})
    assert r.status_code in (200, 201), r.text
    return deck_id


def _ler(client, auth, deck_id, o_que):
    r = client.get(f"/vocabulario/decks/{deck_id}/{o_que}", headers=auth)
    assert r.status_code == 200, r.text
    return r.json()


def _arrumar(dado, ids):
    """Tira o que muda de uma rodada pra outra (ids, criação, última casa decimal)."""
    if isinstance(dado, dict):
        saida = {}
        for k, v in dado.items():
            if k in ("created_at", "deck_id"):
                continue
            saida[k] = ids[v] if k in ("id", "card_id") and v in ids else _arrumar(v, ids)
        return saida
    if isinstance(dado, list):
        return [_arrumar(v, ids) for v in dado]
    return round(dado, 6) if isinstance(dado, float) else dado


def _jogar(client, auth, relogio):
    """Meses de estudo: acertos, erros, dias seguidos e sumiços."""
    sorte = random.Random(2026)
    deck_id = _criar(client, auth)
    inicial = _ler(client, auth, deck_id, "sessao")
    ids = {p["card"]["id"]: i + 1 for i, p in enumerate(inicial["palavras"])}
    passos = []
    for n in range(240):
        agora = relogio["agora"]
        proximo = _ler(client, auth, deck_id, "proximo")
        passo = {"agora": agora.isoformat(), "proximo": proximo}
        if proximo["concluido"]:
            espera = timedelta(days=sorte.choice([1, 1, 1, 2, 5, 30]), hours=sorte.randint(-11, 11))
        else:
            botao = sorte.choices([1, 2, 3, 4], weights=[2, 1, 6, 1])[0]
            passo["botao"] = botao
            r = client.post(f"/study/cards/{proximo['card']['card_id']}/answer", headers=auth,
                            json={"quality": {1: 1, 2: 3, 3: 4, 4: 5}[botao]})
            assert r.status_code == 200, r.text
            espera = timedelta(seconds=sorte.randint(3, 90), milliseconds=sorte.randint(0, 999))
        if n % 40 == 39:
            passo["leitura"] = _ler(client, auth, deck_id, "leitura")
        passos.append(passo)
        relogio["agora"] = agora + espera
    return _arrumar({
        "inicial": inicial, "passos": passos, "final": _ler(client, auth, deck_id, "sessao"),
    }, ids)


def test_gabarito_do_app_continua_valendo(client, auth, relogio):
    jogado = _jogar(client, auth, relogio)
    if os.environ.get("REGRAVAR_GABARITO"):
        GABARITO.write_text(json.dumps(jogado, ensure_ascii=False, separators=(",", ":")) + "\n")
    # A temporada precisa passar por tudo, senão o gabarito não prova nada.
    cards = [p["proximo"]["card"] for p in jogado["passos"] if p["proximo"]["card"]]
    assert {c["modo"] for c in cards} == {"ler", "escrever", "ouvir"}
    # ("aguardando" não acontece com passos de até 10 min: vêm adiantados.)
    assert {p["proximo"]["motivo"] for p in jogado["passos"]} == {None, "sem_cards"}
    assert any(c["do_livro"] for c in cards) and any("application**" in c["frase"]["en"] for c in cards)
    assert jogado == json.loads(GABARITO.read_text())


def test_sessao_traz_os_cards_iguais_aos_da_lista_do_deck(client, auth, relogio):
    deck_id = _criar(client, auth)
    primeiro = _ler(client, auth, deck_id, "proximo")["card"]["card_id"]
    client.post(f"/study/cards/{primeiro}/answer", headers=auth, json={"quality": 4})
    s = _ler(client, auth, deck_id, "sessao")
    lista = client.get(f"/decks/{deck_id}/cards", headers=auth).json()
    por_id = lambda c: c["id"]
    assert sorted((p["card"] for p in s["palavras"]), key=por_id) == sorted(lista, key=por_id)
    estudadas = [p for p in s["palavras"] if p["estudada"]]
    assert [p["card"]["id"] for p in estudadas] == [primeiro]
    assert estudadas[0]["vezes"] == 1 and estudadas[0]["fsrs"]["introduzido_em"]


def test_sessao_e_so_do_dono_e_so_de_deck_de_ingles(client, auth):
    deck_id = _criar(client, auth)
    outra = _autenticar(client, "outra-sessao@estalo.dev")
    assert client.get(f"/vocabulario/decks/{deck_id}/sessao", headers=outra).status_code == 404
    assert client.get(f"/vocabulario/decks/{deck_id}/sessao").status_code == 401
    comum = client.post("/decks", headers=auth, json={"title": "Comum"}).json()
    esperado = client.get(f"/vocabulario/decks/{comum['id']}/proximo", headers=auth).status_code
    assert client.get(f"/vocabulario/decks/{comum['id']}/sessao", headers=auth).status_code == esperado != 200


def test_palavra_sem_dados_da_ia_nao_derruba_a_sessao(client, auth, db_session):
    deck_id = _criar(client, auth)
    frente = "x" * 700
    db_session.add(Card(deck_id=deck_id, front=frente, back="verso", source="manual"))
    db_session.commit()
    ultima = _ler(client, auth, deck_id, "sessao")["palavras"][-1]
    assert ultima["palavra"] == frente and ultima["frases"][0]["lacuna"] is False
