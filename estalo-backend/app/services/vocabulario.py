"""
Vocabulário de inglês: a IA preenche a palavra e o FSRS decide quando ela volta.

Duas metades independentes:

1. gerar_vocabulario -- você manda só as palavras, a IA devolve tradução,
   como se fala (escrito do jeito que um brasileiro lê), classe, frases de
   exemplo EN/PT, alerta de falso cognato e combinações comuns.

   analisar_pagina -- você cola uma página de livro e a IA escolhe ELA
   MESMA quais palavras faltam pra ler aquela página com fluidez (~98% das
   palavras conhecidas), já preenchidas, com a frase do livro como 1º exemplo.

2. agendar / prever -- o FSRS (biblioteca `fsrs`, a mesma regra que o Anki
   usa desde 2023). Funções puras sobre o dict guardado em Review.fsrs:
   não tocam no banco, quem salva é o router.

Por que FSRS só aqui: os decks de sempre continuam no SM-2 de 2 botões
(services/sm2.py). Trocar a regra de quem já estuda mudaria os vencimentos
de todo mundo de uma vez.
"""
import json
import re
from datetime import datetime, timedelta, timezone

from fsrs import Card as CartaoFSRS
from fsrs import Rating, Scheduler, State
from sqlalchemy.orm import Session

from app.services import ai, ligaduras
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


def aprendida(estado: dict | None) -> bool:
    """Já saiu dos passos de minutos e está nas revisões de dias. É o que a
    tela "Ler a página" sublinha como sabida."""
    return bool(estado) and estado.get("state") == State.Review.value


# ---------------------------------------------------------------------------
# IA: preencher as palavras
# ---------------------------------------------------------------------------

MAX_PALAVRAS = 30

_INSTRUCAO = """Você é professor de inglês para brasileiros de nível intermediário (B1-B2).
Para cada palavra ou expressão em inglês recebida, devolva um objeto JSON com:
- "palavra": a palavra como o aluno escreveu, corrigindo só erro de digitação óbvio
- "traducao": tradução curta em português (1 a 4 palavras; se tiver 2 sentidos comuns, separe com vírgula)
- "fala": como se pronuncia, escrito do jeito que um brasileiro leria, sílabas separadas por "·" e a sílaba tônica EM MAIÚSCULAS. Exemplos: pretend -> "pri·TÉND", deadline -> "DÉD·lain", actually -> "ÉK·tchu·a·li", figure out -> "FÍ·guer ÁUT", must -> "MÂST" (uma sílaba: toda em maiúsculas)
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


# Pronúncia escrita: só letras do português, "·" entre sílabas, espaço
# entre palavras, e cada sílaba inteira em maiúscula (tônica) ou inteira em
# minúscula. A IA às vezes foge disso ("in·vÉ·li", "SÁ·tōl"); melhor não
# mostrar nada do que ensinar uma pronúncia torta -- o áudio continua lá.
_FALA_LETRAS = re.compile(r"^[A-Za-zÁÉÍÓÚÂÊÔÃÕÀÇÜáéíóúâêôãõàçü'·\- ]+$")


def _fala_valida(fala: str) -> str:
    if not fala or not _FALA_LETRAS.match(fala):
        return ""
    # Palavra de uma sílaba não tem tônica a escolher, e a IA costuma
    # escrevê-la toda em minúscula ("mâst", "di"): sem isto a pronúncia
    # sumia justo nas palavras curtas (when, must, the).
    if "·" not in fala and fala == fala.lower():
        fala = fala.upper()
    silabas = [x for x in re.split(r"[· ]+", fala) if x]
    # Toda sílaba tem vogal ("DI·fren·S" não é pronúncia, é erro).
    if any(not re.search(r"[aeiouyáéíóúâêôãõàü]", x, re.I) for x in silabas):
        return ""
    letras = lambda x: "".join(ch for ch in x if ch.isalpha())
    if any(letras(x) not in (letras(x).upper(), letras(x).lower()) for x in silabas):
        return ""
    if not any(letras(x) and letras(x) == letras(x).upper() for x in silabas):
        return ""
    return fala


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
        "fala": _fala_valida(_texto(bruto.get("fala"), 80)),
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
        recurso="vocab_gerar",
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


# ---------------------------------------------------------------------------
# IA: escolher as palavras de uma página de livro
# ---------------------------------------------------------------------------

PAGINA_MIN_CARACTERES = 80
PAGINA_MAX_CARACTERES = 8000
MAX_PALAVRAS_PAGINA = 40
# Quantas palavras que a pessoa já estuda vão no pedido pra IA pular. Mais
# que isso só aumenta o pedido; o filtro de depois pega o resto.
_MAX_JA_ESTUDA_NO_PEDIDO = 400

_CAMPOS_PAGINA = """- "palavra"
- "na_pagina": lista com cada forma exata em que ela aparece no texto (ex: para "hit a wall": ["hits a wall"])
- "fala": como um brasileiro leria em voz alta, só com letras do português (sem símbolos fonéticos), sílabas separadas por "·", a sílaba tônica EM MAIÚSCULAS, palavras separadas por espaço. Ex: pretend -> "pri·TÉND", pile up -> "PÁIL ÁP", subtle -> "SÁ·tou", harmless -> "RÁRM·les", must -> "MÂST" (uma sílaba: toda em maiúsculas)
- "classe" (em português)
- "traducao": tradução curta em português NO SENTIDO EM QUE APARECE NA PÁGINA (1 a 4 palavras)
- "trecho": {"en", "pt"}: a frase da página onde ela aparece, copiada como está; se passar de 25 palavras, corte com "…" mantendo a parte com a palavra. Marque a palavra com **asteriscos duplos** no "en"
- "frases": exatamente 2 frases NOVAS, fora do livro, do dia a dia ou do trabalho, {"en","pt"}, palavra marcada com ** no "en"
- "alerta": falso cognato ou confusão comum para brasileiros, frase curta em português; senão null
- "combina": até 3 combinações comuns em inglês
Todo o texto em português: ortografia e concordância corretas, sem palavras em espanhol. Fora da marcação ** no "en", não use asteriscos nem MAIÚSCULAS para ênfase."""

_INSTRUCAO_PAGINA = """Você é professor de inglês para brasileiros de nível intermediário (B1-B2) que leem livros de tecnologia.
Objetivo: depois de memorizar as palavras que você escolher, o aluno deve conseguir ler ESTA página com fluidez, conhecendo cerca de 98% das palavras.
Por isso, escolha TODAS as palavras e expressões da página que um leitor B1-B2 provavelmente não conhece e que atrapalhariam a leitura, e só elas. A quantidade depende da página: uma página fácil pode ter 3 a 6, uma densa pode passar de 20. Não invente palavras só pra encher.
- inclua termos técnicos que também têm sentido no dia a dia, expressões fixas e phrasal verbs (ex: rule of thumb, roll out, hit a wall)
- ignore palavras básicas, nomes próprios e cognatos que um brasileiro entende de cara (ex: database, network, memory, invalidation, expiration)
- ignore as palavras que o aluno JÁ ESTUDA (lista recebida em "ja_estuda")
- devolva a palavra na forma de dicionário (verbo no infinitivo, substantivo no singular)
Para cada uma, um objeto JSON com:
""" + _CAMPOS_PAGINA + """
Responda SOMENTE com um array JSON, na ordem em que as palavras aparecem na página."""

_PALAVRA_RE = re.compile(r"[A-Za-z]+(?:['’][A-Za-z]+)*")


# Texto copiado de PDF vem com a hifenização da quebra de linha
# ("organi- zation"). Mesma regra do app ao colar (arrumarTextoDoPdf);
# aqui ela também conserta páginas salvas antes dessa limpeza existir.
# O "hífen" pode ser o comum, o tipográfico (U+2010/2011) ou o invisível
# (U+00AD), e o "espaço" qualquer espaço Unicode (o PDF manda NBSP) --
# visto em 2026-12-18: a primeira versão só pegava "-" + espaço comum e
# "organi- zation" continuou partido na tela.
_NAO_JUNTAR = {"and", "or", "nor", "to", "as", "vs"}
_QUEBRA_PDF = re.compile(r"([A-Za-z]{2,})(?:[-\u2010\u2011]\s+|\u00ad\s*)([a-z]+)")


def arrumar_texto_do_pdf(texto: str) -> str:
    # Primeiro o "fi" que virou um sinal só: a hifenização precisa das letras.
    texto = ligaduras.abrir(texto)

    def juntar(m: re.Match) -> str:
        return m.group(0) if m.group(2) in _NAO_JUNTAR else m.group(1) + m.group(2)
    return _QUEBRA_PDF.sub(juntar, texto)


_HIFEN_SEM_ESPACO = re.compile(r"\b([A-Za-z]{2,})-([a-z]{2,})\b")


def juntar_hifen_pela_pagina(frase: str, pagina: str) -> str:
    """A IA às vezes copia a quebra do PDF sem o espaço ("appli-cation").
    Sem espaço não dá pra separar de um composto de verdade ("one-month")
    olhando só a frase -- então quem decide é a página: junta só se a
    palavra inteira aparece nela e a hifenizada não."""
    palavras = {p.lower() for p in _PALAVRA_RE.findall(pagina or "")}
    hifenizadas = {h.lower() for h in re.findall(r"[A-Za-z]+-[A-Za-z]+", pagina or "")}

    def juntar(m: re.Match) -> str:
        inteira = m.group(1) + m.group(2)
        if inteira.lower() in palavras and m.group(0).lower() not in hifenizadas:
            return inteira
        return m.group(0)
    return _HIFEN_SEM_ESPACO.sub(juntar, frase or "")


def contar_palavras(texto: str) -> int:
    return len(_PALAVRA_RE.findall(texto or ""))


def _forma_re(forma: str) -> re.Pattern:
    partes = [re.escape(p) for p in forma.split()]
    return re.compile(r"(?<![A-Za-z])" + r"\s+".join(partes) + r"(?![A-Za-z])", re.I)


def ocorrencias(texto: str, formas: list[str]) -> int:
    """Quantas PALAVRAS da página as formas cobrem (expressão de 3 palavras
    que aparece 2 vezes = 6)."""
    return sum(len(_forma_re(f).findall(texto)) * len(f.split()) for f in set(formas) if f.strip())


def pct_conhecido(texto: str, formas_que_faltam: list[str], total: int | None = None) -> int:
    """Estimativa de quanto da página a pessoa já conhece: tudo menos as
    palavras que ainda faltam aprender. É termômetro, não medida exata --
    supõe que o resto do texto ela já sabe (foi o que a IA julgou)."""
    total = total or contar_palavras(texto)
    if not total:
        return 100
    falta = ocorrencias(texto, formas_que_faltam)
    return max(0, min(100, round(100 * (1 - falta / total))))


def _flexoes(palavra: str) -> list[str]:
    p = palavra.strip()
    return [p, p + "s", p + "es", p + "ed", p + "d", p + "ing"] if " " not in p else [p]


def ja_estuda_na_pagina(texto: str, conhecidas: list[str]) -> list[str]:
    """Das palavras que a pessoa já estuda, as que aparecem nesta página."""
    vistas, saida = set(), []
    for c in conhecidas:
        if c.lower() in vistas:
            continue
        if any(_forma_re(f).search(texto) for f in _flexoes(c)):
            vistas.add(c.lower())
            saida.append(c)
    return saida


def _marcar_trecho(en: str, formas: list[str]) -> str:
    if "**" in en:
        return en
    for f in formas:
        m = _forma_re(f).search(en)
        if m:
            return en[:m.start()] + "**" + m.group(0) + "**" + en[m.end():]
    return en


def forma_plausivel(forma: str, palavra: str) -> bool:
    """A IA já devolveu a frase inteira como "forma" de "actually" ("is
    actually made of up a dozen or more source code repositories"), e a
    leitura sublinhava a frase toda. Forma de verdade tem no máximo duas
    palavras a mais que a própria palavra ("roll out" -> "rolled it out")."""
    return 0 < len(forma.split()) <= len(palavra.split()) + 2


def _validar_item_pagina(bruto: dict, texto: str) -> dict | None:
    if not isinstance(bruto, dict):
        return None
    palavra = _texto(bruto.get("palavra"), 80)
    # Só vale a forma que está MESMO na página -- é ela que a tela de
    # leitura sublinha e que entra na porcentagem.
    formas = []
    for f in [*(bruto.get("na_pagina") or []), palavra]:
        f = " ".join(str(f or "").split())[:80]
        if (f and f.lower() not in {x.lower() for x in formas} and forma_plausivel(f, palavra)
                and _forma_re(f).search(texto)):
            formas.append(f)
    trecho = bruto.get("trecho") if isinstance(bruto.get("trecho"), dict) else None
    frases = list(bruto.get("frases") or [])
    if trecho and _texto(trecho.get("en"), 300) and _texto(trecho.get("pt"), 300):
        trecho = {"en": _marcar_trecho(_texto(trecho["en"], 300), formas),
                  "pt": _sem_asteriscos(_texto(trecho["pt"], 300))}
        frases = [trecho, *frases]
    else:
        trecho = None
    item = _validar_item({**bruto, "frases": frases})
    if item is None:
        return None
    item["trecho"] = trecho if trecho and item["frases"][0]["en"] == trecho["en"] else None
    item["na_pagina"] = formas[:10]
    return item


def analisar_pagina(texto: str, conhecidas: list[str], user_id: int, db: Session) -> dict:
    """A IA escolhe as palavras que faltam pra ler a página. As que a pessoa
    já estuda saem duas vezes: no pedido (a IA nem gasta tempo nelas) e
    num filtro depois (a IA às vezes ignora a lista)."""
    texto = texto.strip()
    pedido = {"ja_estuda": conhecidas[:_MAX_JA_ESTUDA_NO_PEDIDO], "pagina": texto}
    bruto = _chamar_ia(
        json.dumps(pedido, ensure_ascii=False), user_id, db, timeout=45,
        instrucao_sistema=_INSTRUCAO_PAGINA, desabilitar_thinking=True,
        recurso="vocab_pagina",
    )
    try:
        itens = json.loads(_limpar_json(bruto))
    except json.JSONDecodeError as e:
        raise IAError("A IA não devolveu um JSON válido") from e
    if not isinstance(itens, list):
        raise IAError("A IA não devolveu uma lista")

    ja = {c.lower() for c in conhecidas}
    vistas, validos = set(), []
    for bruto_item in itens:
        item = _validar_item_pagina(bruto_item, texto)
        if item is None:
            continue
        chave = item["palavra"].lower()
        if chave in ja or chave in vistas:
            continue
        vistas.add(chave)
        validos.append(item)
        if len(validos) >= MAX_PALAVRAS_PAGINA:
            break

    total = contar_palavras(texto)
    return {
        "itens": validos,
        "total_palavras": total,
        "conhece_pct": pct_conhecido(texto, [f for i in validos for f in i["na_pagina"]], total),
        "ja_estuda": ja_estuda_na_pagina(texto, conhecidas),
    }


# ---------------------------------------------------------------------------
# Tocar numa palavra que a IA deixou de fora, na tela "Ler a página"
# ---------------------------------------------------------------------------

_INSTRUCAO_TOCADA = """Você é professor de inglês para brasileiros de nível intermediário (B1-B2) que leem livros de tecnologia.
O aluno está lendo o trecho recebido em "trecho_da_pagina" e tocou numa palavra que não entendeu ("tocou").
Explique essa palavra NO SENTIDO EM QUE APARECE no trecho. Se ela fizer parte de uma expressão fixa, termo composto ou phrasal verb ali (ex: tocou "rather" em "rather than", tocou "coupled" em "tightly coupled"), explique a expressão inteira e devolva a expressão inteira em "palavra".
O texto é de tecnologia: quando a palavra tem um sentido técnico, use ele (ex: "worker" = processo que executa tarefas em segundo plano, não "trabalhador"; "deploy" = implantação).
Devolva a palavra na forma de dicionário (verbo no infinitivo, substantivo no singular).
Responda SOMENTE com UM objeto JSON com:
""" + _CAMPOS_PAGINA + """
- "depende_contexto": pense na palavra FORA deste trecho, em outros textos quaisquer (livros, conversas, notícias). Ela tem dois ou mais sentidos comuns bem diferentes em português? Então true (ex: worker = trabalhador ou processo; release = soltar, lançar ou versão; job = emprego ou tarefa; run, issue, branch, table, fix, cache). Só false se a tradução seria a mesma em praticamente qualquer texto (ex: bottleneck, myriad, notice, when). Na dúvida, true."""

MAX_TOCADA = 40
# Quem tocou está no meio da leitura, esperando: modelo leve (o mesmo do
# Tutor). Medido 2026-12-17 na página de teste: flash levava 8-16 s.
MODELO_TOCADA = "gemini-2.5-flash-lite"


def paragrafo_com(texto: str, forma: str) -> str | None:
    """O parágrafo da página onde a forma aparece primeiro -- é só ele que
    vai pra IA (mais rápido e mais barato que a página inteira)."""
    for par in re.split(r"\n\s*\n", texto):
        if _forma_re(forma).search(par):
            return par.strip()
    return None


def _e_a_palavra_tocada(dado: dict, tocada: str) -> bool:
    """A IA explicou a palavra tocada e não a vizinha? (O modelo leve já
    devolveu "codebase" pra quem tocou "original" em "original factors,
    codebase".) Vale se a IA listou a forma tocada entre as da página, ou
    se uma palavra da resposta começa igual (suggests -> suggest; rather ->
    rather than)."""
    alvo = [p.lower() for p in tocada.split()]
    formas = [f.lower() for f in dado.get("na_pagina") or []
              if isinstance(f, str) and forma_plausivel(f, str(dado.get("palavra") or ""))]
    if " ".join(alvo) in formas or any(" ".join(alvo) in f.split() for f in formas):
        return True
    palavras = str(dado.get("palavra") or "").lower().split()
    def parecidas(a: str, b: str) -> bool:
        n = min(4, len(a), len(b))
        return a[:n] == b[:n] and (n >= 4 or a == b)
    return all(any(parecidas(a, b) for b in palavras) for a in alvo)


def explicar_palavra_tocada(texto: str, tocada: str, user_id: int, db: Session) -> dict | None:
    """Card completo de uma palavra da página que a pessoa tocou na leitura,
    com a frase do livro como primeiro exemplo. None se a palavra não está
    na página. Pode lançar IAError."""
    paragrafo = paragrafo_com(texto, tocada)
    if paragrafo is None:
        return None
    for _ in range(2):   # se a IA explicar a palavra errada, pergunta de novo
        bruto = _chamar_ia(
            json.dumps({"tocou": tocada, "trecho_da_pagina": paragrafo}, ensure_ascii=False),
            user_id, db, timeout=25, instrucao_sistema=_INSTRUCAO_TOCADA, desabilitar_thinking=True,
            model=MODELO_TOCADA,
            recurso="vocab_toque",
        )
        try:
            dado = json.loads(_limpar_json(bruto))
        except json.JSONDecodeError as e:
            raise IAError("A IA não devolveu um JSON válido") from e
        if isinstance(dado, list) and dado:
            dado = dado[0]
        if not isinstance(dado, dict):
            raise IAError("A IA não devolveu a palavra")
        if _e_a_palavra_tocada(dado, tocada):
            break
    else:
        raise IAError(f"A IA explicou outra palavra em vez de {tocada!r}")
    # A forma tocada vale sempre: a IA às vezes só devolve a de dicionário
    # ("remove"), que não está escrita na página ("removes").
    dado = {**dado, "na_pagina": [*(dado.get("na_pagina") or []), tocada]}
    item = _validar_item_pagina(dado, texto)
    if item is None:
        raise IAError("A IA não devolveu a palavra")
    # Só pro dicionário global (ver services/dicionario.py); o router tira
    # antes de responder. Na dúvida, true: palavra mal marcada como de
    # sentido único seria servida errada a todo mundo.
    item["depende_contexto"] = dado.get("depende_contexto") is not False
    return item


# ---------------------------------------------------------------------------
# Escrever a palavra (fase 2): a pessoa vê a frase em português e a frase
# em inglês com um buraco no lugar da palavra, e digita o que falta.
# Resposta igual à esperada nem chega aqui: o app confere sozinho (igual,
# erro de digitação, forma de dicionário no lugar da flexionada). Só
# resposta DIFERENTE vem pra IA dizer se é sinônimo, quase ou erro.

# Medido 2026-12-19 com 13 respostas reais: o flash-lite (o do toque) e a
# OpenAI aceitaram "very coupled" como certo e disseram que eventually é
# "eventualmente"; o flash acertou quase tudo, em ~1 s sem thinking.
MODELO_ESCRITA = "gemini-2.5-flash"
VEREDITOS = ("certo", "quase", "errado")

_INSTRUCAO_ESCRITA = """Você corrige exercícios de inglês de brasileiros de nível intermediário (B1-B2).
A pessoa viu uma frase em inglês com uma lacuna (___) e a tradução da frase em português, e digitou o que falta.
Responda SÓ um JSON: {"veredito": "certo" | "quase" | "errado", "explicacao": "...", "aceita": "..."}
- "certo": a resposta serve na frase com o mesmo sentido. Sinônimo vale só se um professor aceitaria sem ressalva.
- "quase": sentido parecido mas não igual (really em vez de actually), forma errada (tempo verbal, plural, partícula faltando) ou palavra incompleta.
- "errado": outro sentido, palavra em português, falso cognato, ou não serve na frase.
- "explicacao": em português, no máximo 2 frases curtas, falando com a pessoa ("você"). Diga o que a palavra dela significa quando isso explica o erro. Se for certo com outra palavra, diga que serve e qual era a palavra estudada. Não repita a frase inteira.
- "aceita": só o que vai na lacuna, como fica na frase: a resposta dela (corrigida se "quase"); vazio se "errado"."""


# Ouvir (ditado): o app fala a frase em inglês e a pessoa digita na lacuna
# a palavra que ouviu. Aqui não existe sinônimo -- vale o que foi dito --
# então a palavra dita vai no pedido e a IA só explica a diferença de
# SOM. Medido 2026-12-20 com o flash: sem a última regra da explicação,
# ele disse que eventually é "eventualmente".
_INSTRUCAO_OUVIR = """Você corrige exercícios de inglês de brasileiros de nível intermediário (B1-B2).
A pessoa OUVIU uma frase em inglês (a frase escrita aparece com uma lacuna ___) e digitou a palavra que ouviu na lacuna.
Responda SÓ um JSON: {"veredito": "quase" | "errado", "explicacao": "..."}
- "quase": ouviu certo mas escreveu errado (palavra que soa parecido, letra trocada, partícula faltando, tempo verbal).
- "errado": ouviu outra palavra.
- "explicacao": em português, no máximo 2 frases curtas, falando com a pessoa ("você"). Foque no SOM: o que diferencia o que ela escreveu do que foi dito, e o que a palavra dela significa se for outra palavra. Não repita a frase inteira. Ao dar o sentido em português, use o sentido desta frase e nunca um falso cognato."""


def lacuna(frase_en: str, palavra: str = "") -> tuple[str, str, str] | None:
    """(antes, forma, depois) da frase com UMA palavra marcada em **. None
    se não der pra fazer o buraco: nenhuma marca, mais de uma, ou uma
    marca comprida demais (a IA às vezes marca a frase quase toda)."""
    partes = re.split(r"\*\*(.+?)\*\*", frase_en or "")
    if len(partes) != 3 or "**" in partes[0] + partes[2]:
        return None
    forma = " ".join(partes[1].split())
    if not forma or (palavra and not forma_plausivel(forma, palavra)):
        return None
    return partes[0], forma, partes[2]


def normalizar_resposta(texto: str) -> str:
    texto = str(texto or "").lower().replace("’", "'").replace("‘", "'")
    texto = re.sub(r"[.,!?;:\"]+", "", texto)
    return " ".join(texto.split())


def conferir_escrita(palavra: str, frase_en: str, frase_pt: str, resposta: str,
                     user_id: int, db: Session, modo: str = "escrever") -> dict:
    """{"veredito", "explicacao", "aceita"}. modo "ouvir" = ditado. ValueError
    se a frase não tem lacuna; pode lançar IAError."""
    partes = lacuna(frase_en, palavra)
    if partes is None:
        raise ValueError("Esta frase não tem lacuna")
    antes, forma, depois = partes
    if normalizar_resposta(resposta) == normalizar_resposta(forma):
        return {"veredito": "certo", "explicacao": "", "aceita": forma}
    dela = " ".join(str(resposta).split())[:80]
    frase = f"{_sem_asteriscos(antes)}___{_sem_asteriscos(depois)}"
    if modo == "ouvir":
        pedido = f'Palavra dita na lacuna: "{forma}"\nFrase: {frase}\nO que a pessoa digitou: "{dela}"'
        instrucao = _INSTRUCAO_OUVIR
    else:
        pedido = (
            f'Palavra estudada: "{palavra}"\n'
            f"Frase: {frase}\n"
            f"Tradução: {_sem_asteriscos(frase_pt)}\n"
            f'Resposta da pessoa: "{dela}"'
        )
        instrucao = _INSTRUCAO_ESCRITA
    bruto = _chamar_ia(pedido, user_id, db, timeout=20, instrucao_sistema=instrucao,
                       model=MODELO_ESCRITA, desabilitar_thinking=True, recurso="vocab_conferir")
    try:
        dado = json.loads(_limpar_json(bruto))
    except json.JSONDecodeError as e:
        raise IAError("A IA não devolveu um JSON válido") from e
    if isinstance(dado, list) and dado:
        dado = dado[0]
    veredito = dado.get("veredito") if isinstance(dado, dict) else None
    if veredito not in VEREDITOS:
        raise IAError("A IA não deu um veredito")
    explicacao = _sem_asteriscos(_texto(dado.get("explicacao"), 300))
    if modo == "ouvir":
        # No ditado, igual já voltou "certo" lá em cima: o que chega aqui
        # é diferente do que foi dito. Um "certo" da IA vira "quase", e a
        # explicação dela, que comemoraria, dá lugar a uma neutra.
        if veredito == "certo":
            veredito = "quase"
            explicacao = f"No áudio foi dito “{forma}”."
        return {"veredito": veredito, "explicacao": explicacao, "aceita": ""}
    aceita = "" if veredito == "errado" else _texto(dado.get("aceita"), 80)
    if veredito == "certo" and ai.provedor_usado.get() == "openai":
        # A reserva aceita quase tudo como sinônimo (ver MODELO_ESCRITA):
        # sem a Gemini, um "certo" vira "quase" e a explicação dela, que
        # comemoraria o acerto, dá lugar a uma neutra.
        veredito = "quase"
        explicacao = f"Pode até servir, mas a palavra estudada era “{forma}”."
    return {"veredito": veredito, "explicacao": explicacao, "aceita": aceita}
