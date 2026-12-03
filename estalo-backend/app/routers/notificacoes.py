"""
Sino de avisos do cabeçalho (desde 02/12/2026).

GET /notificacoes devolve as duas coisas que o sino mostra:

  - `revisoes`: SITUAÇÃO do momento -- {total, criticos} pra revisar hoje,
    somando todos os decks. Calculada na hora, com a MESMA regra do Card
    Herói da tela inicial (criticos + hoje de /study/decks/stats), pra o
    sino e o cartão nunca discordarem.
  - `itens`: ACONTECIMENTOS guardados (ver models/notificacao.py), mais
    novos primeiro.

POST /notificacoes/lidas marca tudo como lido -- o app chama ao abrir o
sino.

Avisos com mais de RETER_DIAS são apagados na leitura: ninguém volta num
"podcast pronto" de dois meses atrás, e a tabela não cresce pra sempre.
"""
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, status
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.dependencies import get_current_user_id, get_user_timezone
from app.models import Card, Deck, Notificacao, Review
from app.routers.study import _agora_utc, _data_no_fuso, _hoje_no_fuso

router = APIRouter(prefix="/notificacoes", tags=["notificacoes"])

RETER_DIAS = 30
MAXIMO_ITENS = 30


def avisar(db: Session, user_id: int, deck_id: int, tipo: str, mensagem: str | None = None) -> None:
    """Cria um acontecimento pro sino. Não faz commit: entra na mesma
    transação de quem avisa, pra o aviso não existir sem o fato."""
    if tipo == "audio_pronto":
        # Um "não deu pra gravar" deste deck deixa de ser verdade quando a
        # gravação finalmente termina -- tirar, senão o sino mostra os dois.
        db.query(Notificacao).filter(
            Notificacao.user_id == user_id,
            Notificacao.deck_id == deck_id,
            Notificacao.tipo == "audio_falhou",
        ).delete(synchronize_session=False)
    db.add(Notificacao(user_id=user_id, deck_id=deck_id, tipo=tipo, mensagem=mensagem))


def _revisoes(user_id: int, tz: ZoneInfo, db: Session) -> dict:
    hoje = _hoje_no_fuso(tz)
    # Só interessa o que vence até o fim de hoje no fuso de quem estuda.
    fim_de_hoje = datetime.combine(hoje + timedelta(days=1), time(), tzinfo=tz)
    limite_utc = fim_de_hoje.astimezone(timezone.utc).replace(tzinfo=None)
    vencimentos = (
        db.query(Review.due_date)
        .join(Card, Card.id == Review.card_id)
        .join(Deck, Deck.id == Card.deck_id)
        .filter(Review.user_id == user_id, Deck.owner_id == user_id, Review.due_date < limite_utc)
        .all()
    )
    criticos = hoje_ = 0
    for (due,) in vencimentos:
        dia = _data_no_fuso(due, tz)
        if dia < hoje:
            criticos += 1
        elif dia == hoje:
            hoje_ += 1
    return {"total": criticos + hoje_, "criticos": criticos}


@router.get("")
def listar(
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
    tz: ZoneInfo = Depends(get_user_timezone),
):
    db.query(Notificacao).filter(
        Notificacao.user_id == user_id,
        Notificacao.criada_em < _agora_utc() - timedelta(days=RETER_DIAS),
    ).delete(synchronize_session=False)
    db.commit()

    linhas = (
        db.query(Notificacao, Deck.title)
        .join(Deck, Deck.id == Notificacao.deck_id)
        .filter(Notificacao.user_id == user_id)
        .order_by(Notificacao.criada_em.desc(), Notificacao.id.desc())
        .limit(MAXIMO_ITENS)
        .all()
    )
    return {
        "revisoes": _revisoes(user_id, tz, db),
        "itens": [
            {
                "id": n.id,
                "tipo": n.tipo,
                "deck_id": n.deck_id,
                "deck_titulo": titulo,
                "mensagem": n.mensagem,
                # Naive-UTC no banco; o "Z" deixa o navegador converter certo.
                "criada_em": n.criada_em.isoformat() + "Z",
                "lida": n.lida_em is not None,
            }
            for n, titulo in linhas
        ],
    }


@router.post("/lidas", status_code=status.HTTP_204_NO_CONTENT)
def marcar_lidas(
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
):
    db.query(Notificacao).filter(
        Notificacao.user_id == user_id, Notificacao.lida_em.is_(None)
    ).update({Notificacao.lida_em: _agora_utc()}, synchronize_session=False)
    db.commit()
