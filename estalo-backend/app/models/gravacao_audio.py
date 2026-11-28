"""
GravacaoAudio — uma gravação do Ouvir em andamento NO SERVIDOR.

Até 28/11/2026 quem conduzia a gravação era o celular: um POST por bloco.
Apagar a tela congelava a página e a fila parava. Agora o servidor grava
sozinho, um passo por vez, empurrado por uma fila externa (QStash -- ver
services/fila.py), e o app só acompanha.

Uma linha por deck, e só enquanto há o que fazer: termina, a linha sai.
Quem diz quanto falta é o próprio DeckAudio (blocos_mp3); esta tabela só
guarda o que ele não sabe -- que existe uma gravação em curso, se ela
travou e por quê.

`token` identifica ESTA gravação. Cada passo da fila carrega o token com
que nasceu; um passo de uma gravação cancelada ou substituída ("Gravar de
novo", remover o áudio) chega com o token velho e é ignorado em vez de
gravar por cima da nova.
"""
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class GravacaoAudio(Base):
    __tablename__ = "gravacao_audio"

    deck_id: Mapped[int] = mapped_column(
        ForeignKey("decks.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), nullable=False)
    token: Mapped[str] = mapped_column(String(32), nullable=False)

    # "gravando" | "erro". Terminar não é estado: a linha é apagada.
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="gravando")
    # Frase pra quem estuda (nunca o detalhe técnico, que vai pro log).
    erro: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Reescrever o roteiro no primeiro passo ("Gravar de novo").
    refazer: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    iniciado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
