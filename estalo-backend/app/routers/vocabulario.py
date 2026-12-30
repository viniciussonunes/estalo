"""
Vocabulário de inglês -- criar o deck com a IA e escolher a próxima palavra.

A RESPOSTA não mora aqui: vai pelo mesmo POST /study/cards/{id}/answer de
sempre, que reconhece o deck de vocabulário e usa o FSRS (ver
_responder_vocabulario em study.py). Assim a fila offline, o histórico, o
heatmap e a sequência de dias valem pra vocabulário sem código novo.
"""
from datetime import datetime, timezone
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.erros_ia import erro_http_de_ia
from app.dependencies import get_current_user_id, get_user_timezone
from app.models import Card, Deck, Review
from app.models.card import calcular_content_hash
from app.models.review_history import ReviewHistory
from app.routers.decks import _validar_pasta
from app.routers.study import _agora_utc, _data_no_fuso
from app.schemas.card import CardOut
from app.schemas.deck import DeckOut
from app.services import dicionario, ligaduras
from app.services.ai import IAError
from app.services.vocabulario import (
    MAX_PALAVRAS, MAX_TOCADA, PAGINA_MAX_CARACTERES, PAGINA_MIN_CARACTERES, analisar_pagina,
    aprendida, arrumar_texto_do_pdf, conferir_escrita, contar_palavras, em_aprendizado,
    explicar_palavra_tocada, lacuna,
    gerar_vocabulario, juntar_hifen_pela_pagina,
    forma_plausivel, limpar_palavras, ocorrencias, paragrafo_com,
    pct_conhecido, prever,
)

router = APIRouter(prefix="/vocabulario", tags=["Vocabulário"])

# Sem nada vencido, a palavra que está nos passos de minutos pode vir até
# 20 min antes da hora -- mesmo "learn ahead" do Anki. Sem isso a sessão
# terminaria com "volte em 8 minutos" no meio do aprendizado.
ADIANTAR_APRENDIZADO_S = 20 * 60


class Frase(BaseModel):
    en: str = Field(min_length=1, max_length=300)
    pt: str = Field(min_length=1, max_length=300)


class ItemVocab(BaseModel):
    palavra: str = Field(min_length=1, max_length=80)
    traducao: str = Field(min_length=1, max_length=120)
    fala: str = Field("", max_length=80)
    classe: str = Field("", max_length=40)
    frases: list[Frase] = Field(min_length=1, max_length=5)
    alerta: str | None = Field(None, max_length=200)
    combina: list[str] = Field(default_factory=list, max_length=3)
    # Só nas palavras tiradas de uma página de livro: a frase da página (que
    # também é frases[0]) e as formas exatas em que a palavra aparece nela.
    trecho: Frase | None = None
    na_pagina: list[str] = Field(default_factory=list, max_length=10)
    # Veio do dicionário global: a frase do texto (en, palavra em **) ainda
    # sem tradução. O POST /palavras traduz na hora de salvar.
    trecho_pendente: str | None = Field(None, max_length=400)


class ItemTocado(ItemVocab):
    # "dicionario" | "ia" | "contexto" (muda de sentido, foi à IA com a
    # frase) | "outro_sentido" (a pessoa pediu outro sentido).
    origem: str = "ia"


class GerarPedido(BaseModel):
    palavras: list[str] = Field(min_length=1, max_length=200)


class GerarResposta(BaseModel):
    itens: list[ItemVocab]


class CriarDeckPedido(BaseModel):
    titulo: str = Field(min_length=1, max_length=120)
    folder_id: int | None = None
    novas_por_dia: int = Field(10, ge=1, le=50)
    itens: list[ItemVocab] = Field(min_length=1, max_length=200)
    # Deck feito de uma página de livro: o texto fica guardado pra "Ler a página".
    pagina_texto: str | None = Field(None, max_length=PAGINA_MAX_CARACTERES)


class PaginaPedido(BaseModel):
    # Sem max_length aqui de propósito: texto longo demais vira 422 com uma
    # mensagem que a pessoa entende (ver analisar), não o erro genérico.
    texto: str


class PaginaResposta(BaseModel):
    itens: list[ItemVocab]
    total_palavras: int
    conhece_pct: int
    # Palavras desta página que a pessoa já estuda em outro deck (ficaram de fora).
    ja_estuda: list[str]


class CardVocab(BaseModel):
    card_id: int
    palavra: str
    traducao: str
    fala: str
    classe: str
    frase: Frase
    alerta: str | None
    combina: list[str]
    nova: bool
    # A frase mostrada é a da página do livro (não uma das inventadas pela IA).
    do_livro: bool = False
    # "ler" = palavra em inglês, a pessoa diz se sabe. "escrever" = frase em
    # português + a frase em inglês com a palavra (marcada em **) de buraco,
    # a pessoa digita. "ouvir" = o app fala a frase em inglês e a pessoa
    # digita no buraco a palavra que ouviu (sem a frase em português; sem
    # voz no aparelho, o app mostra como "escrever"). Escrever e ouvir: só
    # palavra já aprendida, revisão sim, revisão não.
    modo: str = "ler"


class ConferirPedido(BaseModel):
    card_id: int
    frase_en: str = Field(min_length=1, max_length=400)
    frase_pt: str = Field("", max_length=400)
    resposta: str = Field(min_length=1, max_length=80)
    # "ouvir" = ditado: a IA compara com a palavra que foi dita.
    modo: Literal["escrever", "ouvir"] = "escrever"


class Conferencia(BaseModel):
    veredito: str   # "certo" | "quase" | "errado"
    explicacao: str
    # A resposta como fica na frase (corrigida se "quase"); "" se "errado".
    aceita: str


class Contadores(BaseModel):
    novas: int
    aprendendo: int
    revisar: int


class Proximo(BaseModel):
    concluido: bool
    # "sem_cards" = nada pra hoje; "aguardando" = só faltam palavras dos
    # passos de minutos, que voltam em volta_em_s segundos.
    motivo: str | None = None
    volta_em_s: int | None = None
    card: CardVocab | None = None
    # Segundos até a palavra voltar, por botão: {"1": 60, "2": 330, ...}
    previsao: dict[str, int] | None = None
    contadores: Contadores
    # Só em deck feito de uma página: o nome da pasta (o livro) e quanto da
    # página a pessoa já conhece agora -- a tela final convida a ler.
    pagina: "PaginaResumo | None" = None


class PaginaResumo(BaseModel):
    livro: str | None
    conhece_pct: int


Proximo.model_rebuild()


def _deck_vocab(deck_id: int, user_id: int, db: Session) -> Deck:
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.owner_id == user_id).first()
    if deck is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Deck não encontrado")
    if deck.formato != "vocabulario":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Este deck não é de vocabulário")
    return deck


@router.post("/gerar", response_model=GerarResposta)
def gerar(
    pedido: GerarPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    palavras = limpar_palavras(pedido.palavras)
    if not palavras:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Escreva pelo menos uma palavra")
    if len(palavras) > MAX_PALAVRAS:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            f"No máximo {MAX_PALAVRAS} palavras por vez",
        )
    try:
        itens = gerar_vocabulario(palavras, user_id, db)
    except IAError as e:
        raise erro_http_de_ia(e, "gerar_vocabulario")
    return GerarResposta(itens=itens)


def _palavras_que_estuda(user_id: int, db: Session) -> list[str]:
    """Todas as palavras dos decks de vocabulário da pessoa, das mais
    recentes pras mais antigas (as recentes vão primeiro no pedido pra IA)."""
    linhas = (
        db.query(Card.front)
        .join(Deck, Deck.id == Card.deck_id)
        .filter(Deck.owner_id == user_id, Deck.formato == "vocabulario")
        .order_by(Card.id.desc())
        .all()
    )
    vistas, saida = set(), []
    for (front,) in linhas:
        if front and front.lower() not in vistas:
            vistas.add(front.lower())
            saida.append(front)
    return saida


@router.post("/pagina", response_model=PaginaResposta)
def analisar(
    pedido: PaginaPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    texto = arrumar_texto_do_pdf(pedido.texto).strip()
    if len(texto) < PAGINA_MIN_CARACTERES:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            "Cole o texto da página (pelo menos algumas frases)")
    if len(texto) > PAGINA_MAX_CARACTERES:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            "Texto longo demais: cole uma página por vez")
    try:
        resultado = analisar_pagina(texto, _palavras_que_estuda(user_id, db), user_id, db)
    except IAError as e:
        raise erro_http_de_ia(e, "analisar_pagina")
    return PaginaResposta(**resultado)


@router.post("/decks", response_model=DeckOut, status_code=status.HTTP_201_CREATED)
def criar_deck(
    pedido: CriarDeckPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    _validar_pasta(pedido.folder_id, user_id, db)
    deck = Deck(
        title=pedido.titulo.strip(),
        folder_id=pedido.folder_id,
        owner_id=user_id,
        formato="vocabulario",
        novas_por_dia=pedido.novas_por_dia,
    )
    texto = arrumar_texto_do_pdf(pedido.pagina_texto or "").strip()
    if texto:
        deck.pagina_texto = texto
        deck.pagina_palavras = contar_palavras(texto)
    db.add(deck)
    db.flush()
    total = _salvar_palavras(deck, pedido.itens, set(), db)
    db.commit()
    db.refresh(deck)
    return DeckOut(
        id=deck.id, title=deck.title, description=deck.description,
        folder_id=deck.folder_id, formato=deck.formato, created_at=deck.created_at,
        total_cards=total, tem_pagina=deck.pagina_palavras is not None,
    )


class AdicionarPedido(BaseModel):
    itens: list[ItemVocab] = Field(min_length=1, max_length=200)
    # A pessoa tocou na palavra e quis aprender: estuda hoje (ver proximo).
    # A lista colada de uma vez não manda isto, senão furaria o limite.
    hoje: bool = False


class AdicionarResposta(BaseModel):
    adicionadas: int
    repetidas: int


def _salvar_palavras(deck: Deck, itens: list[ItemVocab], ja_tem: set[str], db: Session,
                     hoje: bool = False) -> int:
    """Grava as palavras que o deck ainda não tem (sem diferenciar
    maiúsculas). Devolve quantas entraram."""
    novas = 0
    for item in itens:
        chave = item.palavra.strip().lower()
        if chave in ja_tem:
            continue
        ja_tem.add(chave)
        db.add(Card(
            front=item.palavra.strip(),
            back=item.traducao.strip(),
            source="ai",
            deck_id=deck.id,
            vocab=item.model_dump(exclude={"trecho_pendente"}) | ({"escolhida": True} if hoje else {}),
            content_hash=calcular_content_hash(item.palavra, item.traducao),
        ))
        novas += 1
    return novas


@router.post("/decks/{deck_id}/palavras", response_model=AdicionarResposta)
def adicionar_palavras(
    deck_id: int,
    pedido: AdicionarPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    deck = _deck_vocab(deck_id, user_id, db)
    ja_tem = {f.lower() for (f,) in db.query(Card.front).filter(Card.deck_id == deck.id)}
    itens = _traduzir_pendentes(deck, pedido.itens, ja_tem, user_id, db)
    adicionadas = _salvar_palavras(deck, itens, ja_tem, db, pedido.hoje)
    db.commit()
    return AdicionarResposta(adicionadas=adicionadas, repetidas=len(pedido.itens) - adicionadas)


def _traduzir_pendentes(deck: Deck, itens: list[ItemVocab], ja_tem: set[str], user_id: int,
                        db: Session) -> list[ItemVocab]:
    """Palavra que veio do dicionário chega com a frase do texto sem
    tradução: traduz agora, numa chamada só. Se a IA falhar, salva sem a
    frase do livro (as frases de exemplo continuam) -- adicionar não falha."""
    pendentes = [i for i in itens if i.trecho_pendente and i.palavra.strip().lower() not in ja_tem]
    if not pendentes:
        return itens
    try:
        traducoes = dicionario.traduzir_trechos([i.trecho_pendente for i in pendentes], user_id, db)
    except IAError as e:
        print(f"[dicionario] trecho sem tradução, salvo sem ele: {e!r}")
        return itens
    for item, pt in zip(pendentes, traducoes):
        frase = Frase(en=item.trecho_pendente[:300], pt=pt)
        item.frases = [frase, *item.frases][:5]
        # Sem livro, a frase é só o primeiro exemplo (ver explicar).
        item.trecho = frase if deck.pagina_palavras is not None else None
        item.trecho_pendente = None
    return itens


def _desde(iso: str | None) -> datetime | None:
    if not iso:
        return None
    try:
        dt = datetime.fromisoformat(iso)
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt


def _linhas(deck_id: int, user_id: int, db: Session):
    return (
        db.query(Card, Review)
        .outerjoin(Review, (Review.card_id == Card.id) & (Review.user_id == user_id))
        .filter(Card.deck_id == deck_id)
        .order_by(Card.id)
        .all()
    )


def _texto_da_pagina(deck: Deck) -> str | None:
    return None if deck.pagina_palavras is None else arrumar_texto_do_pdf(deck.pagina_texto)


class FrasePronta(BaseModel):
    en: str
    pt: str
    do_livro: bool
    # Dá pra tirar a palavra e fazer o buraco (cards de escrever e ouvir).
    lacuna: bool


def _frases_prontas(card: Card, pagina: str | None) -> list[FrasePronta]:
    vocab = card.vocab or {}
    palavra = vocab.get("palavra") or card.front
    do_livro = (vocab.get("trecho") or {}).get("en")
    prontas = []
    for f in vocab.get("frases") or [{"en": card.front, "pt": card.back}]:
        cru = f.get("en") or ""
        # Card salvo com o sinal quebrado do PDF na frase do livro.
        en = ligaduras.abrir(cru)
        if pagina is not None and "-" in en:
            en = juntar_hifen_pela_pagina(en, pagina)
        prontas.append(FrasePronta(
            en=en, pt=f.get("pt") or "",
            do_livro=bool(do_livro) and cru == do_livro,
            lacuna=lacuna(cru, palavra) is not None,
        ))
    return prontas


class PalavraDaSessao(BaseModel):
    # O card como a lista do deck mostra: o app guarda os dois juntos.
    card: CardOut
    palavra: str
    traducao: str
    fala: str
    classe: str
    frases: list[FrasePronta]
    alerta: str | None
    combina: list[str]
    escolhida: bool
    estudada: bool
    fsrs: dict | None
    vence: datetime | None   # UTC sem fuso, como no banco
    vezes: int               # quantas vezes já foi respondida
    formas: list[str]
    # Quantas palavras da página cada forma cobre (só deck de página).
    na_pagina: dict[str, int]


class PaginaDaSessao(BaseModel):
    livro: str | None
    texto: str
    total: int


class Sessao(BaseModel):
    titulo: str
    novas_por_dia: int
    palavras: list[PalavraDaSessao]
    pagina: PaginaDaSessao | None


@router.get("/decks/{deck_id}/sessao", response_model=Sessao)
def sessao(
    deck_id: int,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
    tz: ZoneInfo = Depends(get_user_timezone),
):
    """Tudo que o app precisa pra escolher as palavras e agendar sozinho, sem
    perguntar a cada resposta (e sem internet).

    O app repete lá a escolha de `proximo` e o FSRS (src/ingles.js e
    src/fsrs.js). Mudou aqui, muda lá: tests/test_vocabulario_sessao.py
    guarda o gabarito que os testes do app conferem.
    """
    deck = _deck_vocab(deck_id, user_id, db)
    pagina = _texto_da_pagina(deck)
    vezes = dict(
        db.query(ReviewHistory.card_id, func.count(ReviewHistory.id))
        .join(Card, Card.id == ReviewHistory.card_id)
        .filter(ReviewHistory.user_id == user_id, Card.deck_id == deck_id)
        .group_by(ReviewHistory.card_id)
        .all()
    )
    palavras = []
    for card, review in _linhas(deck_id, user_id, db):
        vocab = card.vocab or {}
        formas = _formas(card)
        palavras.append(PalavraDaSessao(
            card=CardOut(
                id=card.id, front=card.front, back=card.back, deck_id=card.deck_id,
                source=card.source, created_at=card.created_at,
                options=card.options, explanation=card.explanation,
                repetitions=review.repetitions if review else 0,
                vence_em=_data_no_fuso(review.due_date, tz) if review else None,
            ),
            palavra=vocab.get("palavra") or card.front,
            traducao=vocab.get("traducao") or card.back,
            fala=vocab.get("fala") or "",
            classe=vocab.get("classe") or "",
            frases=_frases_prontas(card, pagina),
            alerta=vocab.get("alerta"),
            combina=vocab.get("combina") or [],
            escolhida=bool(vocab.get("escolhida")),
            estudada=review is not None,
            fsrs=review.fsrs if review else None,
            vence=review.due_date if review else None,
            vezes=vezes.get(card.id, 0),
            formas=formas,
            na_pagina={} if pagina is None else {f: ocorrencias(pagina, [f]) for f in formas},
        ))
    return Sessao(
        titulo=deck.title,
        novas_por_dia=deck.novas_por_dia,
        palavras=palavras,
        pagina=None if pagina is None else PaginaDaSessao(
            livro=deck.folder.name if deck.folder else None, texto=pagina,
            total=deck.pagina_palavras or contar_palavras(pagina),
        ),
    )


@router.get("/decks/{deck_id}/proximo", response_model=Proximo)
def proximo(
    deck_id: int,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
    tz: ZoneInfo = Depends(get_user_timezone),
):
    deck = _deck_vocab(deck_id, user_id, db)
    agora = _agora_utc()
    # "Hoje" derivado do MESMO relógio que decide o que venceu -- os dois
    # nunca discordam (e os testes conseguem avançar o dia).
    hoje = _data_no_fuso(agora, tz)
    inicio_local = datetime(hoje.year, hoje.month, hoje.day, tzinfo=tz)
    inicio_do_dia = inicio_local.astimezone(timezone.utc).replace(tzinfo=None)

    linhas = _linhas(deck_id, user_id, db)

    # "escolhida" = tocada e adicionada pela pessoa. Passa na frente e não
    # gasta o limite de novas do dia, que é o ritmo das palavras do deck.
    escolhidas, novas, aprendendo, revisar = [], [], [], []
    novas_hoje = 0
    for card, review in linhas:
        escolhida = bool((card.vocab or {}).get("escolhida"))
        if review is None:
            (escolhidas if escolhida else novas).append((card, None))
            continue
        introduzida = _desde((review.fsrs or {}).get("introduzido_em"))
        if introduzida and introduzida >= inicio_do_dia and not escolhida:
            novas_hoje += 1
        if em_aprendizado(review.fsrs):
            aprendendo.append((card, review))
        elif _data_no_fuso(review.due_date, tz) <= hoje:
            revisar.append((card, review))

    vagas = max(0, deck.novas_por_dia - novas_hoje)
    novas = novas[:vagas]
    aprendendo.sort(key=lambda cr: cr[1].due_date)
    revisar.sort(key=lambda cr: cr[1].due_date)
    contadores = Contadores(novas=len(escolhidas) + len(novas), aprendendo=len(aprendendo), revisar=len(revisar))
    pagina = _resumo_pagina(deck, linhas)

    # Ordem: passo de minutos que já venceu > palavra que a pessoa acabou
    # de escolher > revisão do dia > palavra nova
    # > passo de minutos que vence logo (até 20 min).
    escolhido = None
    if aprendendo and aprendendo[0][1].due_date <= agora:
        escolhido = aprendendo[0]
    elif escolhidas:
        escolhido = escolhidas[0]
    elif revisar:
        escolhido = revisar[0]
    elif novas:
        escolhido = novas[0]
    elif aprendendo and (aprendendo[0][1].due_date - agora).total_seconds() <= ADIANTAR_APRENDIZADO_S:
        escolhido = aprendendo[0]

    if escolhido is None:
        if aprendendo:
            falta = round((aprendendo[0][1].due_date - agora).total_seconds())
            return Proximo(concluido=True, motivo="aguardando", volta_em_s=max(0, falta),
                           contadores=contadores, pagina=pagina)
        return Proximo(concluido=True, motivo="sem_cards", contadores=contadores, pagina=pagina)

    card, review = escolhido
    vocab = card.vocab or {}
    frases = _frases_prontas(card, _texto_da_pagina(deck))
    # Frase diferente a cada revisão: gira pelas frases conforme o número
    # de vezes que a palavra já foi respondida.
    vezes = (
        db.query(func.count(ReviewHistory.id))
        .filter(ReviewHistory.user_id == user_id, ReviewHistory.card_id == card.id)
        .scalar()
    ) or 0
    frase = frases[vezes % len(frases)]
    palavra = vocab.get("palavra") or card.front
    modo = "ler"
    if review is not None and aprendida(review.fsrs) and vezes % 2 == 1:
        # Revisão sim, revisão não, a pessoa produz a palavra: escrevendo
        # (lê a frase em português) e ouvindo (o app fala a frase em
        # inglês), alternados. Cada um gira pelas frases por conta própria
        # (vezes // 4), e ouvir começa uma frase à frente: senão, com 2
        # frases, cairiam sempre na mesma.
        produzir = "escrever" if (vezes // 2) % 2 == 0 else "ouvir"
        inicio = vezes // 4 + (produzir == "ouvir")
        for k in range(len(frases)):
            candidata = frases[(inicio + k) % len(frases)]
            if candidata.lacuna:
                frase, modo = candidata, produzir
                break

    return Proximo(
        concluido=False,
        card=CardVocab(
            card_id=card.id,
            palavra=palavra,
            traducao=vocab.get("traducao") or card.back,
            fala=vocab.get("fala") or "",
            classe=vocab.get("classe") or "",
            frase=Frase(en=frase.en, pt=frase.pt),
            alerta=vocab.get("alerta"),
            combina=vocab.get("combina") or [],
            nova=review is None,
            do_livro=frase.do_livro,
            modo=modo,
        ),
        previsao={str(k): v for k, v in prever(review.fsrs if review else None, agora).items()},
        contadores=contadores,
        pagina=pagina,
    )


def _formas(card: Card) -> list[str]:
    vocab = card.vocab or {}
    palavra = vocab.get("palavra") or card.front
    # Filtra também o que já foi salvo antes da regra (ver forma_plausivel).
    return [f for f in vocab.get("na_pagina") or [] if forma_plausivel(f, palavra)] or [palavra]


def _resumo_pagina(deck: Deck, linhas) -> PaginaResumo | None:
    if deck.pagina_palavras is None:
        return None
    faltam = [f for card, review in linhas
              if not aprendida(review.fsrs if review else None) for f in _formas(card)]
    return PaginaResumo(
        livro=deck.folder.name if deck.folder else None,
        conhece_pct=pct_conhecido(arrumar_texto_do_pdf(deck.pagina_texto), faltam, deck.pagina_palavras),
    )


class PalavraNaPagina(BaseModel):
    palavra: str
    traducao: str
    fala: str
    formas: list[str]
    estado: str  # "aprendida" | "aprendendo" | "nova"


class Leitura(BaseModel):
    titulo: str
    livro: str | None
    texto: str
    conhece_pct: int
    aprendidas: int
    palavras: list[PalavraNaPagina]


@router.get("/decks/{deck_id}/leitura", response_model=Leitura)
def leitura(
    deck_id: int,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    deck = _deck_vocab(deck_id, user_id, db)
    if deck.pagina_palavras is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Este deck não tem página de livro")
    linhas = _linhas(deck_id, user_id, db)
    palavras = []
    for card, review in linhas:
        vocab = card.vocab or {}
        estado = review.fsrs if review else None
        palavras.append(PalavraNaPagina(
            palavra=vocab.get("palavra") or card.front,
            traducao=vocab.get("traducao") or card.back,
            fala=vocab.get("fala") or "",
            formas=_formas(card),
            estado="aprendida" if aprendida(estado) else ("nova" if review is None else "aprendendo"),
        ))
    resumo = _resumo_pagina(deck, linhas)
    return Leitura(
        titulo=deck.title,
        livro=resumo.livro,
        texto=arrumar_texto_do_pdf(deck.pagina_texto),
        conhece_pct=resumo.conhece_pct,
        aprendidas=sum(p.estado == "aprendida" for p in palavras),
        palavras=palavras,
    )


class TocadaPedido(BaseModel):
    palavra: str = Field(min_length=1, max_length=MAX_TOCADA)
    # A frase do card na revisão. Com ela, é a frase (e não a página) que
    # dá o sentido -- e o deck de palavras digitadas, que não tem página,
    # também ganha o toque.
    frase: str | None = Field(None, max_length=400)
    # "Não é esse sentido aqui": pula o dicionário e marca a palavra como
    # dependente de contexto pra todo mundo.
    outro_sentido: bool = False


@router.post("/decks/{deck_id}/explicar", response_model=ItemTocado)
def explicar(
    deck_id: int,
    pedido: TocadaPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """Explica uma palavra que a pessoa tocou na leitura ou na revisão.
    Primeiro o dicionário global (services/dicionario.py), senão a IA -- e
    a resposta da IA vai pro dicionário. Não grava nada no deck: se ela
    quiser, o app manda o item pro POST /decks/{id}/palavras de sempre."""
    deck = _deck_vocab(deck_id, user_id, db)
    frase = " ".join((pedido.frase or "").replace("**", "").split())
    if deck.pagina_palavras is None and not frase:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Este deck não tem página de livro")
    texto = frase or arrumar_texto_do_pdf(deck.pagina_texto)
    palavra = " ".join(pedido.palavra.split())
    paragrafo = paragrafo_com(texto, palavra)
    if paragrafo is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Essa palavra não está no texto")
    ja_muda = False
    if pedido.outro_sentido:
        dicionario.marcar_outro_sentido(db, paragrafo, palavra)
    else:
        linha, ja_muda = dicionario.buscar(db, paragrafo, palavra)
        if linha is not None:
            return dicionario.item_de(linha, paragrafo, palavra)
    try:
        item = explicar_palavra_tocada(texto, palavra, user_id, db)
    except IAError as e:
        db.commit()   # o "outro sentido" já marcado vale mesmo se a IA falhar
        raise erro_http_de_ia(e, "explicar_palavra")
    if item is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Essa palavra não está no texto")
    contexto = (item.pop("depende_contexto", True) or pedido.outro_sentido or ja_muda
                or dicionario.sempre_contexto([item["palavra"], palavra]))
    dicionario.guardar(db, item, contexto, palavra, paragrafo)
    db.commit()
    item["origem"] = "outro_sentido" if pedido.outro_sentido else ("contexto" if contexto else "ia")
    if deck.pagina_palavras is None:
        # Sem livro, a frase vira só o primeiro exemplo: marcada como
        # trecho, a revisão mostraria "📖" de um livro que não existe.
        item["trecho"] = None
    return item


@router.post("/decks/{deck_id}/conferir", response_model=Conferencia)
def conferir(
    deck_id: int,
    pedido: ConferirPedido,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """Corrige o que a pessoa digitou no card de escrever ou de ouvir. O app só chama
    quando a resposta não bate com a esperada (nem por erro de digitação):
    aí a IA diz se é sinônimo, quase ou erro. Não grava nada -- a nota vai
    pelo POST /study/cards/{id}/answer de sempre."""
    _deck_vocab(deck_id, user_id, db)
    card = db.query(Card).filter(Card.id == pedido.card_id, Card.deck_id == deck_id).first()
    if card is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Palavra não encontrada")
    palavra = (card.vocab or {}).get("palavra") or card.front
    try:
        resultado = conferir_escrita(palavra, pedido.frase_en, pedido.frase_pt, pedido.resposta, user_id, db,
                                     modo=pedido.modo)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except IAError as e:
        raise erro_http_de_ia(e, "conferir_escrita")
    return resultado
