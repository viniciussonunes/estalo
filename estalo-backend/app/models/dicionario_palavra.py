"""
DicionarioPalavra — o que a IA já explicou de uma palavra, pra qualquer
pessoa, deck ou livro reaproveitar sem chamar a IA de novo (desde
18/12/2026).

Uma linha por FORMA escrita ("noticed", "notice", "tightly coupled") e
sentido: a busca é pela forma que a pessoa tocou. Guarda só o que é da
palavra -- tradução, pronúncia, classe, frases INVENTADAS pela IA, alerta,
combinações. Nunca o trecho do livro (é conteúdo de quem colou a página).

`depende_contexto`: a palavra muda de sentido conforme o texto (worker,
release, job...). Essas nunca saem do dicionário: o toque vai sempre à IA
com a frase. A IA marca na primeira vez, e um "Não é esse sentido aqui"
marca também -- um sentido errado não continua sendo servido a ninguém.

`versao`: a versão das instruções que gerou a linha. Quando o prompt do
toque mudar de um jeito que importe, sobe VERSAO_DICIONARIO e as linhas
antigas deixam de ser usadas.
"""
from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class DicionarioPalavra(Base):
    __tablename__ = "dicionario_palavras"
    __table_args__ = (Index("ix_dicionario_palavras_forma", "forma"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    forma: Mapped[str] = mapped_column(String(80), nullable=False)        # minúsculas
    palavra: Mapped[str] = mapped_column(String(80), nullable=False)
    traducao: Mapped[str] = mapped_column(String(120), nullable=False)
    fala: Mapped[str] = mapped_column(String(80), nullable=False, default="")
    classe: Mapped[str] = mapped_column(String(40), nullable=False, default="")
    frases: Mapped[list] = mapped_column(JSON, nullable=False)
    alerta: Mapped[str | None] = mapped_column(String(200), nullable=True)
    combina: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    depende_contexto: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    versao: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
