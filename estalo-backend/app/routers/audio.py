"""
Tela "Ouvir" — gera e serve o áudio de um deck (dois locutores).

--- Desde 28/11/2026: o servidor conduz, quando pode ---
POST /gravar põe a gravação numa fila (QStash) e o servidor faz um
passo por chamada, sozinho -- a pessoa pode apagar a tela. Ver o fim
deste arquivo. O laço conduzido pelo app (abaixo) continua existindo
como reserva: sem fila configurada (dev, testes) ou com ela recusando, o
app grava como antes, e é também o caminho do app antigo em cache.

--- Por que o cliente conduzia o loop ---
Um episódio de 5 minutos não cabe numa função serverless: o maxDuration
é 60s e a locução roda a ~3,3x o tempo real. Então o trabalho sai
picado, e quem conduz a fila é o NAVEGADOR -- um POST por bloco. Mesma
escolha do importador de Anki (process-batch), pelo mesmo motivo: nada
roda em segundo plano num ambiente onde a função morre junto com a
resposta. Se a pessoa fechar a aba, para; ao voltar, o roteiro ainda
está aqui e ela continua do bloco que faltava.

--- Por que o áudio volta como bytes crus, não JSON ---
PCM custa 48 KB por segundo. Um bloco de 50s são 2,4 MB; em base64
dentro de um JSON viraria 3,2 MB, e o limite de corpo de resposta de uma
função serverless na Vercel é ~4,5 MB. Mandar binário puro economiza o
terço que o base64 desperdiça -- e é o terço que decide se cabe.

Comprimir pra MP3 fica a cargo do navegador: não existe ffmpeg no
runtime Python da Vercel, e empacotar um binário de dezenas de MB na
função pra economizar banda que o cliente já tem seria caro do lado
errado.
"""
import json
import secrets
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.erros_ia import erro_http_de_ia
from app.dependencies import get_current_user_id
from app.models import Card, Deck, DeckAudio, GravacaoAudio
from app.models.deck_audio import calcular_hash_do_deck
from app.routers.notificacoes import avisar
from app.services import fila
from app.services.ai import IAError, QuotaExceededError
from app.services.roteiro_audio import VOZES, gerar_roteiro, tamanho_do_bloco
from app.services import audio_storage
from app.services import tts
from app.services.tts import TAXA_PADRAO, TTSError, sintetizar_bloco

router = APIRouter(prefix="/decks/{deck_id}/audio", tags=["Áudio"])


def _deck_do_usuario(deck_id: int, user_id: int, db: Session) -> Deck:
    deck = db.query(Deck).filter(Deck.id == deck_id, Deck.owner_id == user_id).first()
    if deck is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Deck não encontrado")
    return deck


def _cards_do_deck(deck_id: int, db: Session) -> list[Card]:
    return db.query(Card).filter(Card.deck_id == deck_id).order_by(Card.id).all()


def _pares_do_deck(deck_id: int, db: Session) -> list[tuple[str, str]]:
    """Frente e verso -- o que entra no retrato do deck (content_hash).

    As alternativas e a explicação ficam de fora do retrato de propósito:
    elas são regeradas pela auto-cura do quiz sem ninguém editar nada, e
    isso não pode acender "este áudio está atrasado" num deck que, pra
    quem estuda, não mudou.
    """
    return [(c.front, c.back) for c in _cards_do_deck(deck_id, db)]


def _gravacao_de(gravacao: GravacaoAudio | None, tem_roteiro: bool = True) -> dict | None:
    """Gravação em curso no servidor, do jeito que a tela precisa."""
    if gravacao is None:
        return None
    if gravacao.status == "gravando" and _parada(gravacao):
        return {"status": "erro", "erro": MENSAGEM_PAROU, "etapa": None}
    # "roteiro" enquanto a conversa ainda vai ser (re)escrita: num "Gravar
    # de novo", os blocos do roteiro VELHO continuam no servidor até lá, e
    # a tela não pode tomá-los pelo áudio novo pronto.
    etapa = "roteiro" if (gravacao.refazer or not tem_roteiro) else "audio"
    return {"status": gravacao.status, "erro": gravacao.erro,
            "etapa": etapa if gravacao.status == "gravando" else None}


def _parada(gravacao: GravacaoAudio) -> bool:
    """Diz "gravando", mas nenhum passo deu sinal de vida há tempo demais.

    Cada passo atualiza `atualizado_em`, inclusive quando se reagenda pra
    esperar o Google -- e a maior espera é ATRASOS_S[-1]. Passou muito
    disso, a corrente quebrou (a fila desistiu de um passo que derrubava a
    função, por exemplo). Sem esta checagem a tela mostraria "Gravando…"
    pra sempre.
    """
    return (datetime.utcnow() - gravacao.atualizado_em).total_seconds() > PARADA_APOS_S


def _resumo(audio: DeckAudio, hash_atual: str, gravacao: GravacaoAudio | None = None) -> dict:
    """O que a tela precisa saber sem baixar áudio nenhum."""
    blocos = audio.roteiro
    return {
        "gravacao": _gravacao_de(gravacao),
        "existe": True,
        "criado_em": audio.created_at.isoformat() if audio.created_at else None,
        "desatualizado": audio.content_hash != hash_atual,
        "total_blocos": len(blocos),
        # Fase 3: quantos blocos o servidor tem guardados. Igual ao total =
        # o áudio inteiro está no servidor, e qualquer aparelho baixa sem
        # gastar cota (a tela faz isso sozinha, sem perguntar).
        "blocos_no_servidor": sum(1 for b in (audio.blocos_mp3 or []) if b),
        "capitulos": _capitulos(blocos),
    }


_SUFIXO_FASE_1 = " (continuação)"


def _capitulos(blocos: list[dict]) -> list[dict]:
    """Blocos de gravação agrupados em capítulos pra quem ouve.

    Um bloco longo é cortado em pedaços pra caber numa gravação, mas o
    pedaço não é assunto novo: vira parte do capítulo anterior, não uma
    linha "(continuação)" na lista. A tela busca áudio por `total_blocos`
    e usa esta lista só pra mostrar e posicionar, então agrupar aqui não
    muda nada na gravação.

    `indice` é o primeiro bloco do capítulo. Roteiros da fase 1 marcavam
    o pedaço no título ("X (continuação)") em vez de `continua`; os dois
    jeitos são entendidos.
    """
    capitulos: list[dict] = []
    for i, b in enumerate(blocos):
        # Com a pausa contada: a tela posiciona os capítulos na barra
        # pela proporção de caracteres, e 3s de silêncio são tempo.
        tamanho = tamanho_do_bloco(b["falas"])
        continua = b.get("continua") or b["titulo"].endswith(_SUFIXO_FASE_1)
        if continua and capitulos:
            capitulos[-1]["caracteres"] += tamanho
        else:
            capitulos.append({"indice": i, "titulo": b["titulo"].removesuffix(_SUFIXO_FASE_1),
                              "caracteres": tamanho})
    return capitulos


def _escrever_roteiro(deck: Deck, audio: DeckAudio | None, user_id: int, db: Session) -> DeckAudio:
    """Escreve (ou reescreve) o roteiro com a IA e salva. Lança IAError.

    Compartilhado pelo app (POST /roteiro) e pela gravação no servidor
    (o primeiro passo da fila).
    """
    cards_do_deck = _cards_do_deck(deck.id, db)
    pares = [(c.front, c.back) for c in cards_do_deck]
    if not pares:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Este deck ainda não tem cards.")
    hash_atual = calcular_hash_do_deck(pares)

    cards = [
        {"front": c.front, "back": c.back,
         "distractors": c.options or [], "explanation": c.explanation or ""}
        for c in cards_do_deck
    ]
    blocos = gerar_roteiro(deck.title, cards, user_id, db)

    urls_velhas: list[str] = []
    if audio is None:
        audio = DeckAudio(deck_id=deck.id, roteiro=blocos, content_hash=hash_atual)
        db.add(audio)
    else:
        # Os blocos do roteiro antigo não servem pro novo: saem do banco
        # agora e do Blob depois do commit. created_at é a VERSÃO do
        # roteiro (o app compara com o que guardou e o caminho no Blob
        # inclui) -- antes o refazer não a mudava, e um aparelho podia
        # reaproveitar blocos da conversa velha.
        urls_velhas = audio_storage.urls_de(audio.blocos_mp3)
        audio.roteiro = blocos
        audio.content_hash = hash_atual
        audio.blocos_mp3 = None
        audio.created_at = datetime.utcnow()
    db.commit()
    db.refresh(audio)
    audio_storage.apagar(urls_velhas)  # só depois do commit: se falhar, o banco não perdeu nada
    return audio


def _blocos_alinhados(audio: DeckAudio) -> list:
    blocos = list(audio.blocos_mp3 or [])
    return blocos + [None] * (len(audio.roteiro) - len(blocos))


# Reserva da voz (OpenAI), desde 2026-12-18. Ela é paga e a Gemini não:
# o teto impede que o podcast gaste o crédito que mantém o resto da IA de
# pé. 20 min por pessoa em 24h = ~2 episódios de 10 min (~US$ 0,30).
TETO_RESERVA_S = 20 * 60
# Se a Gemini não respondeu no primeiro bloco, sobra este tempo pra OpenAI
# gravar o mesmo bloco na mesma função (ela grava as falas em paralelo,
# ~4s medidos).
ORCAMENTO_GEMINI_ANTES_DA_RESERVA_S = 32


def _provedor_do_episodio(audio: DeckAudio) -> str | None:
    """De quem é a voz deste episódio: a do primeiro bloco guardado. Blocos
    de antes da reserva não dizem e são da Gemini."""
    for b in audio.blocos_mp3 or []:
        if b:
            return b.get("voz", tts.PROVEDOR_GEMINI)
    return None


def _segundos_na_reserva(user_id: int, db: Session) -> float:
    desde = (datetime.utcnow() - timedelta(hours=24)).isoformat()
    audios = db.query(DeckAudio).join(Deck, Deck.id == DeckAudio.deck_id).filter(Deck.owner_id == user_id).all()
    return sum(
        b["amostras"] / (b.get("taxa") or TAXA_PADRAO)
        for a in audios for b in (a.blocos_mp3 or [])
        if b and b.get("voz") == tts.PROVEDOR_OPENAI and (b.get("em") or "") >= desde
    )


def _cabe_na_reserva(user_id: int, segundos: float, db: Session) -> bool:
    """`segundos` na velocidade da Gemini; a OpenAI fala mais devagar."""
    previstos = segundos * tts.FATOR_DURACAO_OPENAI
    return tts.openai_disponivel() and _segundos_na_reserva(user_id, db) + previstos <= TETO_RESERVA_S


def _segundos_do_bloco(falas: list[dict]) -> float:
    return tts.estimar_segundos([(f["quem"], f["texto"]) for f in falas])


def _sintetizar_no_provedor(audio: DeckAudio, indice: int, user_id: int, db: Session) -> tuple[bytes, int, str]:
    """Grava o bloco com a voz do episódio. Episódio sem bloco ainda: tenta
    a Gemini e, se ela falhar, o episódio nasce na OpenAI."""
    falas = audio.roteiro[indice]["falas"]
    provedor = _provedor_do_episodio(audio)
    if provedor == tts.PROVEDOR_OPENAI:
        if not _cabe_na_reserva(user_id, _segundos_do_bloco(falas), db):
            raise TTSError("Teto diário da voz reserva atingido")
        pcm, taxa = sintetizar_bloco(falas, user_id=user_id, db=db, vozes=VOZES, provedor=tts.PROVEDOR_OPENAI)
        return pcm, taxa, tts.PROVEDOR_OPENAI
    if provedor == tts.PROVEDOR_GEMINI:
        pcm, taxa = sintetizar_bloco(falas, user_id=user_id, db=db, vozes=VOZES)
        return pcm, taxa, tts.PROVEDOR_GEMINI
    try:
        pcm, taxa = sintetizar_bloco(falas, user_id=user_id, db=db, vozes=VOZES,
                                     timeout=ORCAMENTO_GEMINI_ANTES_DA_RESERVA_S)
        return pcm, taxa, tts.PROVEDOR_GEMINI
    except QuotaExceededError:
        raise
    except TTSError as e:
        if not _cabe_na_reserva(user_id, sum(_segundos_do_bloco(b["falas"]) for b in audio.roteiro), db):
            raise
        print(f"[tts_reserva] deck={audio.deck_id} bloco={indice} gemini={e!r}")
        pcm, taxa = sintetizar_bloco(falas, user_id=user_id, db=db, vozes=VOZES,
                                     timeout=tts.ORCAMENTO_BLOCO_S - ORCAMENTO_GEMINI_ANTES_DA_RESERVA_S,
                                     provedor=tts.PROVEDOR_OPENAI)
        return pcm, taxa, tts.PROVEDOR_OPENAI


def _gravar_bloco(audio: DeckAudio, indice: int, user_id: int, db: Session) -> tuple[bytes, bytes, int, int, bool]:
    """Sintetiza um bloco, comprime e tenta guardar no Blob. Lança IAError.

    Devolve (pcm, mp3, taxa, amostras, guardou). O PCM só serve ao app da
    fase 1, que ainda pede o formato antigo.
    """
    pcm, taxa, provedor = _sintetizar_no_provedor(audio, indice, user_id, db)
    taxa = taxa or TAXA_PADRAO
    amostras = len(pcm) // 2
    mp3 = audio_storage.codificar_mp3(pcm, taxa)

    url = audio_storage.guardar(audio_storage.caminho_do_bloco(user_id, audio.deck_id, audio, indice), mp3)
    if url:
        blocos = _blocos_alinhados(audio)
        blocos[indice] = {"url": url, "amostras": amostras, "taxa": taxa, "bytes": len(mp3),
                          "voz": provedor, "em": datetime.utcnow().isoformat()}
        # Lista NOVA, não a mesma mutada: o SQLAlchemy só percebe que uma
        # coluna JSON mudou quando ela recebe outro objeto.
        audio.blocos_mp3 = blocos
        db.commit()
    return pcm, mp3, taxa, amostras, bool(url)


def _regravar_na_reserva(audio: DeckAudio | None, user_id: int, db: Session) -> bool:
    """A Gemini parou no meio de um episódio dela e não voltou. Em vez de
    desistir, o episódio inteiro recomeça na OpenAI -- inteiro, porque
    metade com uma voz e metade com outra soaria como outras pessoas. A
    versão (created_at) muda pra nenhum aparelho emendar blocos velhos."""
    if audio is None or _provedor_do_episodio(audio) != tts.PROVEDOR_GEMINI:
        return False
    if not _cabe_na_reserva(user_id, sum(_segundos_do_bloco(b["falas"]) for b in audio.roteiro), db):
        return False
    urls = audio_storage.urls_de(audio.blocos_mp3)
    audio.blocos_mp3 = [None] * len(audio.roteiro)
    audio.created_at = datetime.utcnow()
    db.commit()
    audio_storage.apagar(urls)
    return True


def _cancelar_gravacao(deck_id: int, db: Session) -> None:
    gravacao = db.get(GravacaoAudio, deck_id)
    if gravacao is not None:
        db.delete(gravacao)
        db.commit()


@router.get("")
def ver_audio(deck_id: int, user_id: int = Depends(get_current_user_id), db: Session = Depends(get_db)):
    """Estado do áudio deste deck. Nunca 404 — "não existe" é resposta."""
    _deck_do_usuario(deck_id, user_id, db)
    return _estado(deck_id, db)


def _estado(deck_id: int, db: Session) -> dict:
    audio = db.query(DeckAudio).filter(DeckAudio.deck_id == deck_id).first()
    gravacao = db.get(GravacaoAudio, deck_id)
    if audio is None:
        # Sem roteiro ainda, mas talvez escrevendo-o agora, no servidor.
        return {"existe": False, "gravacao": _gravacao_de(gravacao, tem_roteiro=False)}
    return _resumo(audio, calcular_hash_do_deck(_pares_do_deck(deck_id, db)), gravacao)


@router.post("/roteiro", status_code=status.HTTP_201_CREATED)
def criar_roteiro(
    deck_id: int,
    refazer: bool = False,
    user_id: int = Depends(get_current_user_id),
    db: Session = Depends(get_db),
):
    """Escreve (ou reescreve) o diálogo. Só texto — o áudio vem depois.

    Sem `refazer`, um roteiro que já existe é devolvido como está, mesmo
    desatualizado: regerar sozinho gastaria a cota de IA da pessoa sem
    ela pedir. Quem decide é a tela, que mostra o aviso de atrasado e
    oferece o botão.
    """
    deck = _deck_do_usuario(deck_id, user_id, db)
    audio = db.query(DeckAudio).filter(DeckAudio.deck_id == deck_id).first()
    if audio is not None and not refazer:
        return _resumo(audio, calcular_hash_do_deck(_pares_do_deck(deck_id, db)))
    if refazer:
        # Gravar de novo pelo app substitui qualquer gravação em curso no
        # servidor: os passos dela chegam com o token velho e são ignorados.
        _cancelar_gravacao(deck_id, db)
    try:
        audio = _escrever_roteiro(deck, audio, user_id, db)
    except IAError as e:
        raise erro_http_de_ia(e, "roteiro_audio")
    return _resumo(audio, audio.content_hash)


@router.post("/bloco/{indice}")
def gravar_bloco(
    deck_id: int,
    indice: int,
    formato: str = Query("pcm", pattern="^(pcm|mp3)$"),
    user_id: int = Depends(get_current_user_id),
    db: Session = Depends(get_db),
):
    """Entrega UM bloco do áudio -- do Blob, se já está lá; senão, grava.

    Com `formato=mp3` (o app a partir da fase 3), devolve MP3 e guarda o
    bloco no Blob. Se ele JÁ está guardado, devolve o guardado sem gravar
    nada: é assim que o segundo aparelho baixa o áudio sem gastar cota, e
    é o mesmo caminho da gravação -- o app não precisa saber a diferença.

    Sem `formato` (o app da fase 1, ainda em cache em algum aparelho),
    devolve PCM cru como sempre: esse app trata a resposta como PCM, e um
    MP3 tocaria como chiado. Ele não reaproveita o Blob (não teria como
    decodificar o MP3), mas o bloco gravado pra ele é guardado mesmo
    assim, pro próximo aparelho.

    Cabeçalhos: X-Taxa-Amostragem (taxa) e X-Amostras (duração em
    amostras, que o MP3 não diz sem decodificar).
    """
    _deck_do_usuario(deck_id, user_id, db)
    audio = db.query(DeckAudio).filter(DeckAudio.deck_id == deck_id).first()
    if audio is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Este deck ainda não tem roteiro.")
    if not 0 <= indice < len(audio.roteiro):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Bloco não existe neste roteiro.")

    guardado = _blocos_alinhados(audio)[indice]

    if formato == "mp3" and guardado:
        mp3 = audio_storage.ler(guardado["url"])
        if mp3 is not None:
            return _resposta_mp3(mp3, guardado["taxa"], guardado["amostras"], origem="servidor")
        # Não leu (Blob fora, arquivo sumido): grava de novo em vez de
        # deixar a pessoa sem áudio. Custa cota, mas é o caso raro.

    try:
        pcm, mp3, taxa, amostras, _ = _gravar_bloco(audio, indice, user_id, db)
    except IAError as e:
        raise erro_http_de_ia(e, f"tts_bloco_{indice}")

    if formato == "mp3":
        return _resposta_mp3(mp3, taxa, amostras, origem="gravado")
    if len(pcm) > tts.BYTES_MAX_RESPOSTA:
        # Só a voz reserva passa disto (fala mais devagar). O app da fase 1
        # receberia o PCM cortado e tocaria chiado; o bloco já ficou
        # guardado, e o app atual baixa em MP3.
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                            "Atualize o app para ouvir este áudio.")
    return Response(
        content=pcm,
        media_type="application/octet-stream",
        headers={"X-Taxa-Amostragem": str(taxa), "X-Amostras": str(amostras)},
    )


def _resposta_mp3(mp3: bytes, taxa: int, amostras: int, origem: str) -> Response:
    return Response(
        content=mp3,
        media_type="audio/mpeg",
        headers={
            "X-Taxa-Amostragem": str(taxa),
            "X-Amostras": str(amostras),
            # "servidor" = veio do Blob, não gastou cota; "gravado" = nasceu agora
            "X-Origem": origem,
        },
    )


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
def apagar_audio(deck_id: int, user_id: int = Depends(get_current_user_id), db: Session = Depends(get_db)):
    """Esquece o roteiro e o áudio guardado no servidor.

    Os arquivos do Blob saem depois do commit, pelo evento de sessão em
    audio_storage -- o mesmo que cobre a exclusão do deck e da pasta. O
    MP3 no aparelho é apagado pelo próprio app.
    """
    _deck_do_usuario(deck_id, user_id, db)
    _cancelar_gravacao(deck_id, db)
    audio = db.query(DeckAudio).filter(DeckAudio.deck_id == deck_id).first()
    if audio is not None:
        db.delete(audio)
        db.commit()


# =====================================================================
# Gravação no servidor (desde 28/11/2026)
# =====================================================================
#
# O app pede "grave" uma vez e pode sair: o servidor faz um passo por
# chamada da fila (escrever o roteiro, ou gravar UM bloco), guarda no
# Blob, e agenda o próximo. A tela, quando aberta, só acompanha pelo
# GET -- e, quando o áudio inteiro está no servidor, baixa sozinha (a
# mesma descida da fase 3).
#
# O passo não carrega "o que fazer": ele olha o estado e decide (falta
# roteiro? qual o primeiro bloco que falta?). Assim um passo repetido, ou
# fora de ordem, nunca grava o que já existe.

# Espera antes de tentar de novo quando o Google recusa (o 429 por
# minuto do plano gratuito era a causa do erro no celular em 27/11).
# Crescente, e com fim: depois da última, a gravação para com uma frase,
# em vez de insistir pra sempre. Soma ~23 min.
ATRASOS_S = [20, 40, 60, 120, 240, 300, 300, 300]
# Sem sinal de vida por mais que a maior espera + uma função inteira: parou.
PARADA_APOS_S = ATRASOS_S[-1] + 300

MENSAGEM_DESISTIU = (
    "O Google não está deixando gravar agora. Tente de novo mais tarde — "
    "o que já foi gravado fica salvo."
)
MENSAGEM_PAROU = "A gravação parou no meio. Toque em Gravar para continuar de onde parou."


@router.post("/gravar")
def gravar_no_servidor(
    deck_id: int,
    refazer: bool = False,
    user_id: int = Depends(get_current_user_id),
    db: Session = Depends(get_db),
):
    """Começa (ou retoma) a gravação NO SERVIDOR e responde na hora.

    `em_segundo_plano: false` quer dizer "aqui não dá" (sem fila
    configurada, ou ela recusou): o app grava do jeito antigo, conduzindo
    bloco a bloco. Nunca é erro pra quem estuda.
    """
    deck = _deck_do_usuario(deck_id, user_id, db)
    if not _cards_do_deck(deck_id, db):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Este deck ainda não tem cards.")
    # Sem o Blob, o servidor gravaria blocos sem ter onde guardar.
    if not (fila.disponivel() and audio_storage.blob_disponivel()):
        return {"em_segundo_plano": False, **_estado(deck_id, db)}

    gravacao = db.get(GravacaoAudio, deck_id)
    em_curso = gravacao is not None and gravacao.status == "gravando" and not _parada(gravacao)
    if em_curso and not refazer:
        # Dois toques, ou a tela reaberta: a gravação já está andando.
        return {"em_segundo_plano": True, **_estado(deck.id, db)}

    agora = datetime.utcnow()
    if gravacao is None:
        gravacao = GravacaoAudio(deck_id=deck_id, user_id=user_id)
        db.add(gravacao)
    gravacao.token = secrets.token_hex(16)
    gravacao.status = "gravando"
    gravacao.erro = None
    gravacao.refazer = refazer
    gravacao.iniciado_em = agora
    gravacao.atualizado_em = agora
    db.commit()

    if not fila.publicar(_mensagem(gravacao, seq=0, tentativa=0), dedup=f"{gravacao.token}-0"):
        db.delete(gravacao)
        db.commit()
        return {"em_segundo_plano": False, **_estado(deck_id, db)}
    return {"em_segundo_plano": True, **_estado(deck_id, db)}


def _mensagem(gravacao: GravacaoAudio, seq: int, tentativa: int) -> dict:
    return {"deck_id": gravacao.deck_id, "token": gravacao.token, "seq": seq, "tentativa": tentativa}


router_interno = APIRouter(prefix="/interno/audio", include_in_schema=False)


@router_interno.post("/passo")
async def passo_da_gravacao(request: Request, db: Session = Depends(get_db)):
    """Um passo da gravação, chamado pela fila (nunca pelo app).

    Responde 200 em tudo que foi tratado -- inclusive "esperar o Google" e
    "desistir": a decisão de tentar de novo é nossa (ver ATRASOS_S), não
    do retry da fila.
    """
    corpo = (await request.body()).decode("utf-8")
    if not fila.assinatura_valida(request.headers.get("Upstash-Signature"), corpo):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Assinatura inválida.")
    from starlette.concurrency import run_in_threadpool
    resultado = await run_in_threadpool(executar_passo, json.loads(corpo), db)
    return {"resultado": resultado}


class _NaoGuardou(Exception):
    """O bloco nasceu, mas o Blob recusou guardar."""


def executar_passo(msg: dict, db: Session) -> str:
    """Faz o próximo passo da gravação. Devolve o que fez (pro log e testes)."""
    gravacao = db.get(GravacaoAudio, msg.get("deck_id"))
    if gravacao is None or gravacao.token != msg.get("token") or gravacao.status != "gravando":
        return "ignorado"  # cancelada, substituída, ou já parada

    deck = db.get(Deck, gravacao.deck_id)
    audio = db.query(DeckAudio).filter(DeckAudio.deck_id == gravacao.deck_id).first()
    tentativa = int(msg.get("tentativa", 0))
    seq = int(msg.get("seq", 0))

    try:
        if gravacao.refazer or audio is None:
            audio = _escrever_roteiro(deck, audio, gravacao.user_id, db)
            gravacao.refazer = False
            feito = "roteiro"
        else:
            indice = next((i for i, b in enumerate(_blocos_alinhados(audio)) if not b), None)
            if indice is None:
                return _concluir(gravacao, db)
            *_, guardou = _gravar_bloco(audio, indice, gravacao.user_id, db)
            if not guardou:
                raise _NaoGuardou()
            feito = f"bloco_{indice}"
    except QuotaExceededError as e:
        return _falhar(gravacao, str(e), db)
    except HTTPException as e:  # o deck ficou sem cards no meio
        return _falhar(gravacao, e.detail, db)
    except (IAError, _NaoGuardou) as e:
        print(f"[gravacao] deck={gravacao.deck_id} tentativa={tentativa} erro={e!r}")
        if tentativa >= len(ATRASOS_S):
            if not isinstance(e, _NaoGuardou) and _regravar_na_reserva(audio, gravacao.user_id, db):
                print(f"[gravacao] deck={gravacao.deck_id} regravando na voz reserva")
                return _agendar(gravacao, seq + 1, 0, 0, db, "reserva")
            return _falhar(gravacao, MENSAGEM_DESISTIU, db)
        return _agendar(gravacao, seq + 1, tentativa + 1, ATRASOS_S[tentativa], db, "esperando")

    if all(_blocos_alinhados(audio)):
        return _concluir(gravacao, db)
    return _agendar(gravacao, seq + 1, 0, 0, db, feito)


def _agendar(gravacao: GravacaoAudio, seq: int, tentativa: int, atraso_s: int, db: Session, feito: str) -> str:
    gravacao.atualizado_em = datetime.utcnow()
    db.commit()
    ok = fila.publicar(_mensagem(gravacao, seq, tentativa), atraso_s=atraso_s, dedup=f"{gravacao.token}-{seq}")
    if not ok:
        return _falhar(gravacao, MENSAGEM_PAROU, db)
    return feito


def _falhar(gravacao: GravacaoAudio, mensagem: str, db: Session) -> str:
    gravacao.status = "erro"
    gravacao.erro = mensagem
    gravacao.atualizado_em = datetime.utcnow()
    # Quem pediu pode ter saído do app achando que ia voltar e ouvir.
    avisar(db, gravacao.user_id, gravacao.deck_id, "audio_falhou", mensagem)
    db.commit()
    return "erro"


def _concluir(gravacao: GravacaoAudio, db: Session) -> str:
    avisar(db, gravacao.user_id, gravacao.deck_id, "audio_pronto")
    db.delete(gravacao)
    db.commit()
    return "pronto"
