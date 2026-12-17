from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.dependencies import get_current_user_id
from app.models import Card, Deck, Folder, Review
from app.schemas.deck import DeckCreate, DeckMove, DeckOut, DeckUpdate

router = APIRouter(prefix="/decks", tags=["Decks"])


def _buscar_deck_do_usuario(deck_id: int, user_id: int, db: Session) -> Deck:
    deck = (
        db.query(Deck)
        .filter(Deck.id == deck_id, Deck.owner_id == user_id)
        .first()
    )
    if deck is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Deck não encontrado")
    return deck


def _validar_pasta(folder_id: int | None, user_id: int, db: Session) -> None:
    if folder_id is None:
        return
    existe = (
        db.query(Folder)
        .filter(Folder.id == folder_id, Folder.owner_id == user_id)
        .first()
    )
    if existe is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Pasta não encontrada")


def _memorization_pct(deck_id: int, user_id: int, db: Session) -> tuple[int, float]:
    """Retorna (total_cards, memorization_pct 0-100) pra UM deck, com 2
    queries fixas (cards, depois reviews via IN) em vez de 1 query por card.

    Fases por card:
      - sem Review ou repetitions == 0  → Fase 1 / Novo      (0 %)
      - repetitions == 1                → Fase 2 / Validando  (50 %)
      - repetitions >= 2               → Fase 3 / Dominado   (100 %)
    """
    cards = db.query(Card).filter(Card.deck_id == deck_id).all()
    total = len(cards)
    if total == 0:
        return 0, 0.0

    card_ids = [c.id for c in cards]
    reviews_por_card = {
        r.card_id: r
        for r in db.query(Review)
        .filter(Review.user_id == user_id, Review.card_id.in_(card_ids))
        .all()
    }

    soma = 0.0
    for card_id in card_ids:
        review = reviews_por_card.get(card_id)
        reps = review.repetitions if review else 0
        if reps == 1:
            soma += 50.0
        elif reps >= 2:
            soma += 100.0

    return total, round(soma / total, 1)


def _memorization_stats_bulk(
    deck_ids: list[int], user_id: int, db: Session
) -> dict[int, tuple[int, float]]:
    """Versão em lote de _memorization_pct: calcula (total_cards, pct) pra
    vários decks de uma vez, com UMA query (Card outer join Review) em vez
    de uma query por card — é o que faz listar_decks não ser N+1.
    """
    if not deck_ids:
        return {}

    linhas = (
        db.query(Card.deck_id, Review.repetitions)
        .outerjoin(Review, (Review.card_id == Card.id) & (Review.user_id == user_id))
        .filter(Card.deck_id.in_(deck_ids))
        .all()
    )

    contagem: dict[int, int] = {}
    soma: dict[int, float] = {}
    for deck_id, repetitions in linhas:
        contagem[deck_id] = contagem.get(deck_id, 0) + 1
        pontos = 50.0 if repetitions == 1 else 100.0 if (repetitions or 0) >= 2 else 0.0
        soma[deck_id] = soma.get(deck_id, 0.0) + pontos

    return {
        deck_id: (total, round(soma[deck_id] / total, 1))
        for deck_id, total in contagem.items()
    }


@router.post("", response_model=DeckOut, status_code=status.HTTP_201_CREATED)
def criar_deck(
    dados: DeckCreate,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    _validar_pasta(dados.folder_id, user_id, db)
    deck = Deck(
        title=dados.title,
        description=dados.description,
        folder_id=dados.folder_id,
        owner_id=user_id,
    )
    db.add(deck)
    db.commit()
    db.refresh(deck)
    return DeckOut(
        id=deck.id,
        title=deck.title,
        description=deck.description,
        folder_id=deck.folder_id,
        formato=deck.formato, tem_pagina=deck.pagina_palavras is not None,
        created_at=deck.created_at,
    )


@router.get("", response_model=list[DeckOut])
def listar_decks(
    folder_id: int | None = None,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    q = db.query(Deck).filter(Deck.owner_id == user_id)
    if folder_id is not None:
        q = q.filter(Deck.folder_id == folder_id)
    decks = q.all()  # query 1

    stats = _memorization_stats_bulk([d.id for d in decks], user_id, db)  # query 2

    resultado = []
    for deck in decks:
        total, pct = stats.get(deck.id, (0, 0.0))
        resultado.append(DeckOut(
            id=deck.id,
            title=deck.title,
            description=deck.description,
            folder_id=deck.folder_id,
            formato=deck.formato, tem_pagina=deck.pagina_palavras is not None,
            created_at=deck.created_at,
            total_cards=total,
            memorization_pct=pct,
        ))
    return resultado


@router.get("/{deck_id}", response_model=DeckOut)
def ver_deck(
    deck_id: int,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    deck = _buscar_deck_do_usuario(deck_id, user_id, db)
    total, pct = _memorization_pct(deck.id, user_id, db)
    return DeckOut(
        id=deck.id,
        title=deck.title,
        description=deck.description,
        folder_id=deck.folder_id,
        formato=deck.formato, tem_pagina=deck.pagina_palavras is not None,
        created_at=deck.created_at,
        total_cards=total,
        memorization_pct=pct,
    )


@router.patch("/{deck_id}", response_model=DeckOut)
def atualizar_deck(
    deck_id: int,
    dados: DeckUpdate,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    deck = _buscar_deck_do_usuario(deck_id, user_id, db)
    if dados.folder_id is not None:
        _validar_pasta(dados.folder_id, user_id, db)
    if dados.title is not None:
        deck.title = dados.title
    if dados.description is not None:
        deck.description = dados.description
    if dados.folder_id is not None:
        deck.folder_id = dados.folder_id
    db.commit()
    db.refresh(deck)
    total, pct = _memorization_pct(deck.id, user_id, db)
    return DeckOut(
        id=deck.id,
        title=deck.title,
        description=deck.description,
        folder_id=deck.folder_id,
        formato=deck.formato, tem_pagina=deck.pagina_palavras is not None,
        created_at=deck.created_at,
        total_cards=total,
        memorization_pct=pct,
    )


@router.patch("/{deck_id}/move", response_model=DeckOut)
def mover_deck(
    deck_id: int,
    dados: DeckMove,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    """Move o deck pra outra pasta (ou pra raiz, com folder_id=null)."""
    deck = _buscar_deck_do_usuario(deck_id, user_id, db)
    _validar_pasta(dados.folder_id, user_id, db)
    deck.folder_id = dados.folder_id
    db.commit()
    db.refresh(deck)
    total, pct = _memorization_pct(deck.id, user_id, db)
    return DeckOut(
        id=deck.id,
        title=deck.title,
        description=deck.description,
        folder_id=deck.folder_id,
        formato=deck.formato, tem_pagina=deck.pagina_palavras is not None,
        created_at=deck.created_at,
        total_cards=total,
        memorization_pct=pct,
    )


@router.delete("/{deck_id}", status_code=status.HTTP_204_NO_CONTENT)
def excluir_deck(
    deck_id: int,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    deck = _buscar_deck_do_usuario(deck_id, user_id, db)
    db.delete(deck)
    db.commit()
