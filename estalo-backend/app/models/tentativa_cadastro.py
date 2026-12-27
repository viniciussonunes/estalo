"""
Tentativas de cadastro recentes, por origem -- o freio de contas em série.

Não guarda o IP: só um código derivado dele com a chave do servidor (ver
services/cadastro_throttle.py), e cada linha some em um dia.
"""
from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class TentativaCadastro(Base):
    __tablename__ = "tentativas_cadastro"
    __table_args__ = (Index("ix_tentativas_cadastro_origem_em", "origem", "em"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    origem: Mapped[str] = mapped_column(String(64), nullable=False)
    em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
