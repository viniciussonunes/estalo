"""
Códigos de 6 números mandados por email (senha nova e confirmação).

O código em si não é guardado, só o resumo dele com a chave do servidor
(ver services/codigo_email.py). As linhas somem em um dia; até lá servem
também pra contar quantos emails já saíram.
"""
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class CodigoEmail(Base):
    __tablename__ = "codigos_email"
    __table_args__ = (Index("ix_codigos_email_user_motivo", "user_id", "motivo"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    motivo: Mapped[str] = mapped_column(String(16), nullable=False)  # "senha" | "confirmar"
    resumo: Mapped[str] = mapped_column(String(64), nullable=False)
    origem: Mapped[str] = mapped_column(String(64), nullable=False)
    em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    tentativas: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    usado_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
