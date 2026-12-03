"""
Notificacao — um ACONTECIMENTO pro sino do cabeçalho (desde 02/12/2026).

Só o que aconteceu enquanto a pessoa não estava olhando e que ela estava
esperando ou precisa resolver. Hoje são dois tipos, os dois do Ouvir
gravado no servidor:

  - "audio_pronto":  a conversa de um deck terminou de gravar;
  - "audio_falhou":  a gravação parou, com a frase do motivo em `mensagem`.

As revisões do dia NÃO moram aqui: são situação, não acontecimento --
calculadas na hora em routers/notificacoes.py. Guardadas, mentiriam
depois que a pessoa revisasse.

O título do deck não é copiado: vem do deck na leitura (renomear o deck
renomeia o aviso), e apagar o deck apaga os avisos dele.
"""
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class Notificacao(Base):
    __tablename__ = "notificacoes"
    __table_args__ = (Index("ix_notificacoes_user_criada", "user_id", "criada_em"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    tipo: Mapped[str] = mapped_column(String(32), nullable=False)
    deck_id: Mapped[int] = mapped_column(ForeignKey("decks.id", ondelete="CASCADE"), nullable=False)
    mensagem: Mapped[str | None] = mapped_column(Text, nullable=True)
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    lida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
