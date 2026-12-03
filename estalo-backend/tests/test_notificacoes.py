"""
Sino de avisos (desde 02/12/2026).

O que estes testes seguram:

  - **O sino nasce dos fatos.** A gravação no servidor que termina vira
    "audio_pronto"; a que desiste vira "audio_falhou" com a frase do motivo.
    Cancelar não avisa nada (foi a própria pessoa).
  - **Pronto apaga o "não deu" antigo** do mesmo deck -- senão o sino
    mostra os dois e um deles é mentira.
  - **Revisões são situação, contadas com a regra do Card Herói**
    (criticos + hoje no fuso de quem estuda), e só dos decks da pessoa.
  - **Lido é por pessoa, e cada um só vê os seus.**
  - **Aviso velho some** e apagar o deck leva os avisos dele.
"""
from datetime import datetime, timedelta

from app.models import Card, Notificacao, Review
from app.routers import audio as rota
from app.routers import notificacoes
from app.services.tts import TTSError
from tests.test_gravacao_no_servidor import _autenticar, _deck, _rodar_ultimo, servidor  # noqa: F401

FUSO = {"X-User-Timezone": "America/Sao_Paulo"}


def _sino(client, auth):
    r = client.get("/notificacoes", headers={**auth, **FUSO})
    assert r.status_code == 200
    return r.json()


def _gravar_ate_o_fim(client, servidor, auth, deck):
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    while (res := _rodar_ultimo(client, servidor)) not in ("pronto", "erro"):
        pass
    return res


def test_sem_login_nao_abre(client):
    assert client.get("/notificacoes").status_code == 401


def test_conta_nova_tem_sino_vazio(client):
    auth = _autenticar(client, "n_vazio@estalo.dev")
    assert _sino(client, auth) == {"revisoes": {"total": 0, "criticos": 0}, "itens": []}


def test_gravacao_que_termina_avisa_que_esta_pronta(client, servidor):
    auth = _autenticar(client, "n_pronto@estalo.dev")
    deck = _deck(client, auth)
    assert _gravar_ate_o_fim(client, servidor, auth, deck) == "pronto"

    [item] = _sino(client, auth)["itens"]
    assert item["tipo"] == "audio_pronto"
    assert item["deck_id"] == deck["id"]
    assert item["deck_titulo"] == "Farmacologia"
    assert item["lida"] is False
    assert item["criada_em"].endswith("Z")


def test_gravacao_que_desiste_avisa_com_o_motivo(client, servidor):
    auth = _autenticar(client, "n_falhou@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)  # roteiro
    servidor["tts"].side_effect = TTSError("429")
    for _ in range(len(rota.ATRASOS_S) + 1):
        res = _rodar_ultimo(client, servidor)
    assert res == "erro"

    [item] = _sino(client, auth)["itens"]
    assert item["tipo"] == "audio_falhou"
    assert item["mensagem"] == rota.MENSAGEM_DESISTIU


def test_pronto_apaga_o_nao_deu_do_mesmo_deck(client, servidor):
    auth = _autenticar(client, "n_supera@estalo.dev")
    deck = _deck(client, auth)
    outro = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)
    servidor["tts"].side_effect = TTSError("429")
    for _ in range(len(rota.ATRASOS_S) + 1):
        _rodar_ultimo(client, servidor)
    # O outro deck também falha -- o aviso dele tem que sobreviver.
    client.post(f"/decks/{outro['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)
    for _ in range(len(rota.ATRASOS_S) + 1):
        _rodar_ultimo(client, servidor)

    servidor["tts"].side_effect = None
    assert _gravar_ate_o_fim(client, servidor, auth, deck) == "pronto"

    itens = _sino(client, auth)["itens"]
    assert {(i["deck_id"], i["tipo"]) for i in itens} == {
        (deck["id"], "audio_pronto"), (outro["id"], "audio_falhou"),
    }


def test_cancelar_nao_avisa(client, servidor):
    auth = _autenticar(client, "n_cancela@estalo.dev")
    deck = _deck(client, auth)
    client.post(f"/decks/{deck['id']}/audio/gravar", headers=auth)
    _rodar_ultimo(client, servidor)
    client.delete(f"/decks/{deck['id']}/audio", headers=auth)
    assert _rodar_ultimo(client, servidor) == "ignorado"
    assert _sino(client, auth)["itens"] == []


def test_abrir_o_sino_marca_como_lido_so_os_meus(client, servidor):
    eu = _autenticar(client, "n_eu@estalo.dev")
    outra = _autenticar(client, "n_outra@estalo.dev")
    _gravar_ate_o_fim(client, servidor, eu, _deck(client, eu))
    _gravar_ate_o_fim(client, servidor, outra, _deck(client, outra))

    assert client.post("/notificacoes/lidas", headers=eu).status_code == 204
    assert [i["lida"] for i in _sino(client, eu)["itens"]] == [True]
    # A outra pessoa continua com o dela novo -- e não vê o meu.
    itens_dela = _sino(client, outra)["itens"]
    assert [i["lida"] for i in itens_dela] == [False]
    assert len(itens_dela) == 1


def test_mais_novo_primeiro(client, servidor):
    auth = _autenticar(client, "n_ordem@estalo.dev")
    a, b = _deck(client, auth), _deck(client, auth)
    _gravar_ate_o_fim(client, servidor, auth, a)
    _gravar_ate_o_fim(client, servidor, auth, b)
    assert [i["deck_id"] for i in _sino(client, auth)["itens"]] == [b["id"], a["id"]]


def test_aviso_velho_some(client, servidor, db_session):
    auth = _autenticar(client, "n_velho@estalo.dev")
    deck = _deck(client, auth)
    _gravar_ate_o_fim(client, servidor, auth, deck)
    aviso = db_session.query(Notificacao).one()
    aviso.criada_em = datetime.utcnow() - timedelta(days=notificacoes.RETER_DIAS + 1)
    db_session.commit()

    assert _sino(client, auth)["itens"] == []
    assert db_session.query(Notificacao).count() == 0


def test_apagar_o_deck_leva_os_avisos(client, servidor, db_session):
    auth = _autenticar(client, "n_deck@estalo.dev")
    deck = _deck(client, auth)
    _gravar_ate_o_fim(client, servidor, auth, deck)
    client.delete(f"/decks/{deck['id']}", headers=auth)
    assert _sino(client, auth)["itens"] == []
    assert db_session.query(Notificacao).count() == 0


# ------------------------------------------------------------- revisões

def _revisao(db, user_id, card_id, due):
    db.add(Review(user_id=user_id, card_id=card_id, repetitions=2, due_date=due))


def test_revisoes_contam_como_o_card_heroi(client, db_session):
    auth = _autenticar(client, "n_rev@estalo.dev")
    deck = client.post("/decks", json={"title": "Rev"}, headers=auth).json()
    ids = [client.post(f"/decks/{deck['id']}/cards", json={"front": f"P{i}", "back": "R"}, headers=auth).json()["id"]
           for i in range(5)]
    user_id = db_session.get(Card, ids[0]).deck.owner_id
    agora = datetime.utcnow()
    _revisao(db_session, user_id, ids[0], agora - timedelta(days=3))   # crítico
    _revisao(db_session, user_id, ids[1], agora - timedelta(days=1, hours=1))  # crítico
    _revisao(db_session, user_id, ids[2], agora)                         # hoje
    _revisao(db_session, user_id, ids[3], agora + timedelta(days=4))   # futuro
    # ids[4] sem review: card novo não é revisão
    db_session.commit()

    sino = _sino(client, auth)["revisoes"]
    stats = client.get(f"/study/decks/stats?ids={deck['id']}", headers={**auth, **FUSO}).json()[str(deck["id"])]
    assert sino == {"total": stats["criticos"] + stats["hoje"], "criticos": stats["criticos"]}
    assert sino == {"total": 3, "criticos": 2}


def test_revisoes_de_outra_pessoa_nao_entram(client, db_session):
    eu = _autenticar(client, "n_rev_eu@estalo.dev")
    outra = _autenticar(client, "n_rev_outra@estalo.dev")
    deck = client.post("/decks", json={"title": "Dela"}, headers=outra).json()
    card = client.post(f"/decks/{deck['id']}/cards", json={"front": "P", "back": "R"}, headers=outra).json()
    dona = db_session.get(Card, card["id"]).deck.owner_id
    _revisao(db_session, dona, card["id"], datetime.utcnow() - timedelta(days=2))
    db_session.commit()

    assert _sino(client, eu)["revisoes"] == {"total": 0, "criticos": 0}
    assert _sino(client, outra)["revisoes"] == {"total": 1, "criticos": 1}
