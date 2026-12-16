"""
Vocabulário de inglês: a IA preenche a palavra e o FSRS decide quando ela volta.

Duas metades independentes:

1. gerar_vocabulario -- você manda só as palavras, a IA devolve tradução,
   como se fala (escrito do jeito que um brasileiro lê), classe, frases de
   exemplo EN/PT, alerta de falso cognato e combinações comuns.

2. agendar / prever -- o FSRS (biblioteca `fsrs`, a mesma regra que o Anki
   usa desde 2023). Funções puras sobre o dict guardado em Review.fsrs:
   não tocam no banco, quem salva é o router.

Por que FSRS só aqui: os decks de sempre continuam no SM-2 de 2 botões
(services/sm2.py). Trocar a regra de quem já estuda mudaria os vencimentos
de todo mundo de uma vez.
"""
import json
from datetime import datetime, timedelta, timezone

from fsrs import Card as CartaoFSRS
from fsrs import Rating, Scheduler, State
from sqlalchemy.orm import Session

from app.services.ai import IAError, _chamar_ia, _limpar_json

# ---------------------------------------------------------------------------
# Regra de memorização
# ---------------------------------------------------------------------------

# Passos de aprendizado iguais aos do Anki: palavra nova volta em 1 min e
# 10 min na mesma sessão; errou uma que já sabia, volta em 10 min.
# Sem "fuzz" (o sorteio de ±alguns dias que o Anki usa pra espalhar
# revisões): o tempo que o botão MOSTRA tem que ser o tempo que acontece.
_AGENDA = Scheduler(
    desired_retention=0.9,
    learning_steps=(timedelta(minutes=1), timedelta(minutes=10)),
    relearning_steps=(timedelta(minutes=10),),
    enable_fuzzing=False,
)

# Em decks de vocabulário a resposta chega como difficulty 1-4
# (Errei/Difícil/Bom/Fácil) -- mas também pode chegar como quality 0-5,
# vinda de telas antigas (Aprender, Revisão Geral, fila offline). Mesma
# fronteira do SM-2: abaixo de 3 é "errou".
def nota_para_rating(quality: int) -> int:
    if quality <= 2:
        return 1
    return {3: 2, 4: 3}.get(quality, 4)


def _utc(dt: datetime) -> datetime:
    """Naive (convenção do banco) -> aware UTC (o que o fsrs exige)."""
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def _naive(dt: datetime) -> datetime:
    return dt.astimezone(timezone.utc).replace(tzinfo=None)


def _cartao(estado: dict | None) -> CartaoFSRS:
    if not estado:
        return CartaoFSRS(card_id=0)
    dados = {k: v for k, v in estado.items() if k in
             ("card_id", "state", "step", "stability", "difficulty", "due", "last_review")}
    dados.setdefault("card_id", 0)
    return CartaoFSRS.from_dict(dados)


def agendar(estado: dict | None, rating: int, agora: datetime) -> tuple[dict, datetime]:
    """Aplica a resposta. Devolve (novo estado, próximo vencimento naive UTC).

    Mantém "introduzido_em" (quando a palavra foi vista pela primeira vez),
    que o FSRS não guarda mas o limite de novas por dia precisa.
    """
    cartao = _cartao(estado)
    novo, _ = _AGENDA.review_card(cartao, Rating(rating), review_datetime=_utc(agora))
    saida = novo.to_dict()
    saida["introduzido_em"] = (estado or {}).get("introduzido_em") or _naive(_utc(agora)).isoformat()
    return saida, _naive(novo.due)


def prever(estado: dict | None, agora: datetime) -> dict[int, int]:
    """Em quantos SEGUNDOS a palavra volta, pra cada um dos 4 botões."""
    cartao = _cartao(estado)
    momento = _utc(agora)
    previsao = {}
    for r in Rating:
        novo, _ = _AGENDA.review_card(cartao, r, review_datetime=momento)
        previsao[int(r)] = max(0, round((novo.due - momento).total_seconds()))
    return previsao


def em_aprendizado(estado: dict | None) -> bool:
    """Palavra nos passos curtos (minutos): aprendendo ou reaprendendo."""
    return bool(estado) and estado.get("state") in (State.Learning.value, State.Relearning.value)


# ---------------------------------------------------------------------------
# IA: preencher as palavras
# ---------------------------------------------------------------------------

MAX_PALAVRAS = 30

_INSTRUCAO = """Você é professor de inglês para brasileiros de nível intermediário (B1-B2).
Para cada palavra ou expressão em inglês recebida, devolva um objeto JSON com:
- "palavra": a palavra como o aluno escreveu, corrigindo só erro de digitação óbvio
- "traducao": tradução curta em português (1 a 4 palavras; se tiver 2 sentidos comuns, separe com vírgula)
- "fala": como se pronuncia, escrito do jeito que um brasileiro leria, sílabas separadas por "·" e a sílaba tônica EM MAIÚSCULAS. Exemplos: pretend -> "pri·TÉND", deadline -> "DÉD·lain", actually -> "ÉK·tchu·a·li", figure out -> "FÍ·guer ÁUT"
- "classe": classe gramatical em português (verbo, substantivo, adjetivo, advérbio, phrasal verb, expressão...)
- "frases": exatamente 3 frases de exemplo, naturais e do dia a dia ou do trabalho, nível intermediário, cada uma como {"en": "...", "pt": "..."}. Na frase "en", marque a palavra (na forma em que aparece) com **asteriscos duplos**
- "alerta": se for falso cognato ou confusão comum para brasileiros, uma frase curta em português explicando (ex: "Falso cognato: não é 'pretender' (isso é intend)."); senão null
- "combina": até 3 combinações comuns em inglês (ex: "pretend to be"), ou lista vazia
Português correto e natural (concordância verbal certa). Fora da marcação com ** na frase "en", não use asteriscos nem palavras em MAIÚSCULAS para dar ênfase.
Responda SOMENTE com um array JSON, na mesma ordem das palavras recebidas, sem texto antes ou depois."""


def _texto(v, limite: int) -> str:
    return str(v or "").strip()[:limite]


def _sem_asteriscos(texto: str) -> str:
    """Só a frase em inglês usa **palavra** (é o destaque da tela); em
    qualquer outro campo um asterisco apareceria literal pro aluno."""
    return texto.replace("*", "")


def _validar_item(bruto: dict) -> dict | None:
    if not isinstance(bruto, dict):
        return None
    palavra = _texto(bruto.get("palavra"), 80)
    traducao = _texto(bruto.get("traducao"), 120)
    if not palavra or not traducao:
        return None
    frases = []
    for f in bruto.get("frases") or []:
        if isinstance(f, dict) and _texto(f.get("en"), 300) and _texto(f.get("pt"), 300):
            frases.append({"en": _texto(f["en"], 300), "pt": _sem_asteriscos(_texto(f["pt"], 300))})
    if not frases:
        return None
    alerta = bruto.get("alerta")
    combina = [_texto(c, 60) for c in (bruto.get("combina") or []) if _texto(c, 60)][:3]
    return {
        "palavra": palavra,
        "traducao": _sem_asteriscos(traducao),
        "fala": _texto(bruto.get("fala"), 80),
        "classe": _texto(bruto.get("classe"), 40),
        "frases": frases[:5],
        "alerta": _sem_asteriscos(_texto(alerta, 200)) or None,
        "combina": combina,
    }


def limpar_palavras(palavras: list[str]) -> list[str]:
    """Tira vazias e repetidas (sem diferenciar maiúsculas), mantém a ordem."""
    vistas, saida = set(), []
    for p in palavras:
        p = " ".join(str(p).split())
        if p and p.lower() not in vistas:
            vistas.add(p.lower())
            saida.append(p)
    return saida


def gerar_vocabulario(palavras: list[str], user_id: int, db: Session) -> list[dict]:
    palavras = limpar_palavras(palavras)[:MAX_PALAVRAS]
    if not palavras:
        raise IAError("Nenhuma palavra pra completar")
    bruto = _chamar_ia(
        json.dumps(palavras, ensure_ascii=False), user_id, db, timeout=30,
        instrucao_sistema=_INSTRUCAO, desabilitar_thinking=True,
    )
    try:
        itens = json.loads(_limpar_json(bruto))
    except json.JSONDecodeError as e:
        raise IAError("A IA não devolveu um JSON válido") from e
    if not isinstance(itens, list):
        raise IAError("A IA não devolveu uma lista")
    validos = [v for v in (_validar_item(i) for i in itens) if v]
    if not validos:
        raise IAError("A IA não completou nenhuma palavra")
    return validos
