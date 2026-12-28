"""
UsoIA — quanto cada pessoa gastou de IA, por dia, recurso e modelo.

Existe pra trocar as SUPOSIÇÕES da planilha de custo (docs/custos) por
números medidos antes de o Estalo virar pago (pedido do usuário em
2026-12-26). Uma linha por (pessoa, dia, recurso, provedor, modelo), com
somas -- não um evento por chamada: com 10 mil pessoas seriam milhões de
linhas por mês sem ninguém precisar desse detalhe.

Os tokens são os que o PROVEDOR informou (não a estimativa da cota), e a
voz é medida em segundos de áudio gerado. `custo_usd` é o preço de tabela
do plano pago no momento da gravação (ver services/uso.py): enquanto a
Gemini estiver no plano gratuito, o gasto real é menor.
"""
from datetime import date

from sqlalchemy import Date, Float, ForeignKey, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class UsoIA(Base):
    __tablename__ = "uso_ia"
    __table_args__ = (
        UniqueConstraint("user_id", "dia", "recurso", "provedor", "modelo", name="uq_uso_ia_linha"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), nullable=False, index=True)
    # Dia de Brasília, pelo relógio do servidor, como a cota (hoje_da_cota).
    dia: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    recurso: Mapped[str] = mapped_column(String(40), nullable=False)
    provedor: Mapped[str] = mapped_column(String(20), nullable=False)
    modelo: Mapped[str] = mapped_column(String(60), nullable=False)
    chamadas: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    tokens_entrada: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Inclui os tokens de raciocínio (thinking), que a Gemini cobra como saída.
    tokens_saida: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    segundos_audio: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    custo_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
