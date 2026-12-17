"""
Deck — um conjunto de cards (o "set" do Quizlet).

Um deck mora dentro de uma pasta (ou solto, ligado direto ao usuário).
Ex: dentro de "Autenticação" você tem o deck "Métodos de MFA".
"""
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text, text
from sqlalchemy.orm import Mapped, deferred, mapped_column, relationship

from app.core.database import Base


class Deck(Base):
    __tablename__ = "decks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    title: Mapped[str] = mapped_column(String, nullable=False)
    description: Mapped[str | None] = mapped_column(String, nullable=True)

    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id"), nullable=False, index=True)

    # Deck pode estar dentro de uma pasta OU solto (folder_id = None).
    folder_id: Mapped[int | None] = mapped_column(
        ForeignKey("folders.id"), nullable=True
    )

    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    # "padrao" = deck de sempre (SM-2, Errei/Acertei). "vocabulario" = deck
    # de palavras em inglês: regra FSRS, 4 botões, passos em minutos e
    # limite de palavras novas por dia (ver services/vocabulario.py). A
    # regra é do DECK, não do modo de estudo: cada card tem um só
    # vencimento, venha a resposta de qual tela vier.
    formato: Mapped[str] = mapped_column(
        String(16), nullable=False, default="padrao", server_default=text("'padrao'")
    )
    # Só vale pra vocabulário: quantas palavras nunca vistas entram por dia.
    novas_por_dia: Mapped[int] = mapped_column(
        Integer, nullable=False, default=10, server_default=text("10")
    )
    # Deck feito a partir de uma página de livro ("Colar uma página"): o
    # texto fica guardado pra tela "Ler a página". deferred -- só carrega
    # quando alguém lê o atributo; listar decks não puxa o texto. O total
    # de palavras é o sinal barato de que o deck TEM página (e o
    # denominador da porcentagem que a pessoa já conhece).
    pagina_texto: Mapped[str | None] = deferred(mapped_column(Text, nullable=True))
    pagina_palavras: Mapped[int | None] = mapped_column(Integer, nullable=True)

    owner: Mapped["User"] = relationship(back_populates="decks")
    folder: Mapped["Folder | None"] = relationship(back_populates="decks")
    cards: Mapped[list["Card"]] = relationship(
        back_populates="deck", cascade="all, delete-orphan"
    )
    # O áudio do Ouvir morre com o deck -- e com a pasta, que apaga os decks
    # pela mesma cascata do ORM. Antes só a FK (ON DELETE CASCADE) cuidava
    # disso, e ela não vale no SQLite (dev e testes): o roteiro ficava
    # órfão. Pelo ORM, o DeckAudio passa pela sessão ao ser apagado, e é
    # aí que os arquivos do Blob são apagados junto (ver audio_storage).
    audio: Mapped["DeckAudio | None"] = relationship(
        cascade="all, delete-orphan", uselist=False
    )
    # Gravação em andamento no servidor (ver gravacao_audio.py). Sai com o
    # deck pelo mesmo motivo do áudio: a FK não cascateia no SQLite.
    gravacao: Mapped["GravacaoAudio | None"] = relationship(
        cascade="all, delete-orphan", uselist=False
    )
    # Avisos do sino sobre este deck (ver notificacao.py): somem com ele.
    notificacoes: Mapped[list["Notificacao"]] = relationship(
        cascade="all, delete-orphan"
    )
