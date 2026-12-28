"""
Dicionário global das palavras tocadas (desde 18/12/2026).

Quando alguém toca numa palavra que não sabe, a IA explica. A parte que é
da PALAVRA (tradução, pronúncia, classe, frases inventadas, alerta) fica
guardada pra qualquer pessoa, deck ou livro; o próximo toque na mesma
palavra sai daqui, na hora e sem chamar a IA. Ver o modelo
DicionarioPalavra pra o que é guardado e por quê.

Cuidados (combinados com o usuário sobre o protótipo):
  - palavra que muda de sentido conforme o texto nunca sai daqui;
  - expressão ("tightly coupled") vence a palavra solta quando está na frase;
  - nome próprio não é guardado (viria do texto de alguém);
  - o trecho do livro nunca é guardado: quem toca recebe a frase do PRÓPRIO
    texto em `trecho_pendente`, traduzida só se a pessoa adicionar ao deck.

Tudo aqui falha em silêncio: se o dicionário der erro (tabela ainda não
criada em produção, por exemplo), o toque segue pelo caminho de sempre, a IA.
"""
import json
import re

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.dicionario_palavra import DicionarioPalavra
from app.services.ai import IAError, _chamar_ia, _limpar_json
from app.services.vocabulario import MODELO_TOCADA, _forma_re, _marcar_trecho

# Sobe quando o prompt do toque mudar de um jeito que deixe as respostas
# antigas piores: as linhas de versão anterior deixam de ser servidas.
VERSAO_DICIONARIO = 1
_MAX_PALAVRAS_TRECHO = 30

# Palavras que têm um sentido técnico E um do dia a dia bem diferentes.
# Rede de segurança: medido em 2026-12-18, a OpenAI (reserva) marcou
# "worker" como de sentido único e "bottleneck" como de vários -- a marca
# da IA sozinha não basta. Estas vão sempre à IA, diga ela o que disser.
SEMPRE_CONTEXTO = frozenset("""
worker job task release run issue branch table fix build ship commit merge pull push tag field record
key value class object instance state store model view port host client server service node thread pipe
pipeline stack heap queue map hash token scope frame layer driver handler hook flag patch spike sprint story
ticket board shell kernel image container volume pool cluster bucket instance lock lead drive fork mirror
root seed sink source spin stage stub suite trace trunk check cast bind block bug cell chain charge clone
close cover crash cut deal deck dump engine entry event feature fire grant hit hold item kill launch leak
line link load log mark match mode mount note order page panel party pass path pick pitch plan plug point
post press print profile project prompt race raise range rate reach read rest return ring roll rule save
scale screen script set shape share shift sign slot space split spot stamp step stream string strip switch
tap target term test ticket tie time track trade train trigger trust turn type unit update watch wire yield
""".split())


def _base(palavra: str) -> set[str]:
    w = palavra.lower()
    saida = {w}
    for fim, troca in (("ies", "y"), ("es", ""), ("s", ""), ("ed", ""), ("ed", "e"), ("ing", ""), ("ing", "e"), ("er", ""), ("ers", "")):
        if w.endswith(fim) and len(w) - len(fim) >= 3:
            saida.add(w[: len(w) - len(fim)] + troca)
    return saida


def sempre_contexto(formas) -> bool:
    return any(_base(f) & SEMPRE_CONTEXTO for f in formas if " " not in f)


def _so_texto(texto: str) -> str:
    return " ".join((texto or "").split())


def frase_com(texto: str, forma: str) -> str | None:
    """A frase do texto onde a forma aparece, com ela marcada em **."""
    for frase in re.split(r"(?<=[.!?…])\s+", _so_texto(texto)):
        m = _forma_re(forma).search(frase)
        if not m:
            continue
        palavras = frase.split()
        if len(palavras) > _MAX_PALAVRAS_TRECHO:
            antes = len(frase[:m.start()].split())
            ini = max(0, antes - _MAX_PALAVRAS_TRECHO // 2)
            fim = ini + _MAX_PALAVRAS_TRECHO
            frase = ("… " if ini else "") + " ".join(palavras[ini:fim]) + (" …" if fim < len(palavras) else "")
        return _marcar_trecho(frase, [forma])[:400]
    return None


def parece_nome_proprio(texto: str, tocada: str) -> bool:
    """Maiúscula no meio da frase e nunca em minúscula no texto: "Kevin",
    "Heroku". Não vai pro dicionário de todo mundo."""
    if not tocada[:1].isupper():
        return False
    if re.search(r"(?<![A-Za-z])" + re.escape(tocada.lower()) + r"(?![A-Za-z])", texto):
        return False
    for m in re.finditer(r"(?<![A-Za-z])" + re.escape(tocada) + r"(?![A-Za-z])", texto):
        antes = texto[:m.start()].rstrip()
        if antes and antes[-1] not in ".!?…:\"“(":
            return True
    return False


def _linhas_para(db: Session, texto: str, tocada: str) -> list[DicionarioPalavra]:
    """O que o dicionário serviria pra esta palavra neste texto: a expressão
    mais longa que contém a palavra e está no texto, senão a palavra solta."""
    w = " ".join(tocada.lower().split())
    exps = (
        db.query(DicionarioPalavra)
        .filter(DicionarioPalavra.versao == VERSAO_DICIONARIO,
                DicionarioPalavra.forma.contains(" "),
                DicionarioPalavra.forma.contains(w, autoescape=True))
        .order_by(DicionarioPalavra.id)
        .all()
    )
    exps = [e for e in exps if f" {w} " in f" {e.forma} " and e.forma != w and _forma_re(e.forma).search(texto)]
    if exps:
        maior = max(len(e.forma) for e in exps)
        return [e for e in exps if len(e.forma) == maior]
    return (
        db.query(DicionarioPalavra)
        .filter(DicionarioPalavra.versao == VERSAO_DICIONARIO, DicionarioPalavra.forma == w)
        .order_by(DicionarioPalavra.id)
        .all()
    )


def buscar(db: Session, texto: str, tocada: str) -> tuple[DicionarioPalavra | None, bool]:
    """(entrada pronta pra servir ou None, se a palavra já é conhecida por
    mudar de sentido -- aí vai à IA e continua marcada assim)."""
    try:
        with db.begin_nested():
            linhas = _linhas_para(db, texto, tocada)
    except SQLAlchemyError as e:
        print(f"[dicionario] busca indisponível: {e!r}")
        return None, False
    if any(l.depende_contexto for l in linhas):
        return None, True
    return (linhas[0] if linhas else None), False


def item_de(linha: DicionarioPalavra, texto: str, tocada: str) -> dict:
    """O item que o app recebe, igual ao da IA, com a frase do próprio texto
    esperando tradução em `trecho_pendente`."""
    m = _forma_re(linha.forma).search(texto)
    forma = m.group(0) if m else tocada
    return {
        "palavra": linha.palavra,
        "traducao": linha.traducao,
        "fala": linha.fala,
        "classe": linha.classe,
        "frases": linha.frases,
        "alerta": linha.alerta,
        "combina": linha.combina or [],
        "trecho": None,
        "na_pagina": [forma],
        "trecho_pendente": frase_com(texto, forma),
        "origem": "dicionario",
    }


def guardar(db: Session, item: dict, depende_contexto: bool, tocada: str, texto: str) -> None:
    """Guarda a parte da palavra de uma resposta da IA, uma linha por forma."""
    if parece_nome_proprio(texto, tocada):
        return
    trecho = item.get("trecho")
    frases = [f for f in item.get("frases") or [] if not trecho or f.get("en") != trecho.get("en")]
    if not frases:
        return
    palavra = item["palavra"]
    expressao = " " in palavra.strip()
    formas = {palavra.lower(), *(f.lower() for f in item.get("na_pagina") or [])}
    # Expressão guarda só formas de expressão: "coupled" sozinho não pode
    # passar a responder "fortemente acoplado".
    formas = sorted(f for f in formas if f and (" " in f) == expressao)
    depende_contexto = depende_contexto or sempre_contexto([palavra, *formas])
    try:
        with db.begin_nested():
            for forma in formas:
                existe = (
                    db.query(DicionarioPalavra.id)
                    .filter(DicionarioPalavra.versao == VERSAO_DICIONARIO,
                            DicionarioPalavra.forma == forma,
                            DicionarioPalavra.traducao == item["traducao"])
                    .first()
                )
                if existe:
                    continue
                db.add(DicionarioPalavra(
                    forma=forma[:80], palavra=palavra, traducao=item["traducao"], fala=item.get("fala") or "",
                    classe=item.get("classe") or "", frases=frases[:4], alerta=item.get("alerta"),
                    combina=item.get("combina") or [], depende_contexto=depende_contexto,
                    versao=VERSAO_DICIONARIO,
                ))
            if depende_contexto:
                _marcar_contexto(db, formas)
    except SQLAlchemyError as e:
        print(f"[dicionario] não guardou {palavra!r}: {e!r}")


def _marcar_contexto(db: Session, formas: list[str]) -> None:
    (db.query(DicionarioPalavra)
     .filter(DicionarioPalavra.forma.in_(formas))
     .update({DicionarioPalavra.depende_contexto: True}, synchronize_session=False))


def marcar_outro_sentido(db: Session, texto: str, tocada: str) -> None:
    """"Não é esse sentido aqui": a palavra (e a expressão que o dicionário
    serviu) passa a ir sempre à IA, pra todo mundo."""
    try:
        with db.begin_nested():
            formas = {l.forma for l in _linhas_para(db, texto, tocada)} | {" ".join(tocada.lower().split())}
            _marcar_contexto(db, sorted(formas))
    except SQLAlchemyError as e:
        print(f"[dicionario] não marcou {tocada!r}: {e!r}")


_INSTRUCAO_TRADUZIR = """Traduza cada frase de um livro de tecnologia do inglês para o português do Brasil: natural, fiel ao sentido, como numa boa tradução publicada. Mantenha os termos técnicos que se usam em inglês no Brasil (deploy, cache, commit).
Recebe um array JSON de frases. Responda SOMENTE com um array JSON de strings, uma tradução por frase, na mesma ordem. Sem asteriscos."""


def traduzir_trechos(frases: list[str], user_id: int, db: Session) -> list[str]:
    """Uma chamada só pra todas as frases. Pode lançar IAError."""
    limpas = [f.replace("**", "") for f in frases]
    bruto = _chamar_ia(
        json.dumps(limpas, ensure_ascii=False), user_id, db, timeout=25,
        instrucao_sistema=_INSTRUCAO_TRADUZIR, desabilitar_thinking=True, model=MODELO_TOCADA,
        recurso="dicionario_traducao",
    )
    try:
        saida = json.loads(_limpar_json(bruto))
    except json.JSONDecodeError as e:
        raise IAError("A IA não devolveu um JSON válido") from e
    if not isinstance(saida, list) or len(saida) != len(frases):
        raise IAError("A IA não traduziu todas as frases")
    saida = [" ".join(str(s or "").replace("*", "").split())[:300] for s in saida]
    if not all(saida):
        raise IAError("A IA devolveu tradução vazia")
    return saida
