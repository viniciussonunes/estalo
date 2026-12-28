"""
Junta todos os modelos num lugar só, pra o SQLAlchemy enxergar todos
quando for criar as tabelas.
"""
from app.models.card import Card
from app.models.deck import Deck
from app.models.deck_audio import DeckAudio
from app.models.dicionario_palavra import DicionarioPalavra
from app.models.explanation_cache import ExplanationCache
from app.models.explanation_log import ExplanationLog
from app.models.folder import Folder
from app.models.gravacao_audio import GravacaoAudio
from app.models.import_staging import ImportStagingCard
from app.models.notificacao import Notificacao
from app.models.review import Review
from app.models.review_history import ReviewHistory
from app.models.study_session import StudySession
from app.models.user import User
from app.models.user_quota import UserQuota
from app.models.uso_ia import UsoIA

__all__ = [
    "DicionarioPalavra",
    "User", "Folder", "Deck", "Card", "Review", "ReviewHistory",
    "StudySession", "ImportStagingCard", "UserQuota",
    "ExplanationCache", "ExplanationLog", "DeckAudio", "GravacaoAudio",
    "Notificacao", "UsoIA",
]
