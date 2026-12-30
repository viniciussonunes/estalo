"""
Voz do tutor: a explicação do tutor lida em voz alta, do mesmo jeito que
o podcast grava a Beatriz: voz Kore da Gemini primeiro (o Estalo roda no
plano gratuito dela) e, se a Gemini recusar ou cair, a voz "nova" da
OpenAI, que o usuário escolheu como par da Kore ouvindo amostras
(2026-12-22, docs/prototipos-tutor-voz). A voz do aparelho, que veio
antes, soava robótica no Android dele.

O áudio é guardado no Blob privado pelo HASH do texto: a mesma explicação
(o tutor guarda a dele por card) só é gerada uma vez, e reouvir não gasta
cota nem chama provedor nenhum. Como no podcast, quem gravou primeiro fica:
uma explicação gravada pela reserva continua na "nova". Não precisa de
tabela: o caminho do arquivo é a chave.

--- Onde cada parágrafo começa (marcas) ---
O app deixa tocar num parágrafo e ouvir só ele (2026-12-23), então precisa
saber em que segundo cada parágrafo começa. Gravar um parágrafo por
chamada daria a marca exata, mas multiplica os pedidos no plano gratuito
da Gemini. Em vez disso: a explicação vai em poucos trechos (cortados
entre parágrafos -- o início de cada trecho é exato), e dentro de um
trecho a marca é estimada pelo tamanho do texto e AJUSTADA à pausa mais
longa por perto. Medido em áudio real da Kore: toda troca de parágrafo
tem uma pausa de 0,35-0,65 s a menos de 0,5 s da estimativa.

As marcas viajam no cabeçalho X-Marcas e ficam guardadas DENTRO do MP3
(um quadro ID3 TXXX), então o arquivo guardado continua sendo um só.

--- Em partes (2026-12-30) ---
O app divide a explicação em partes (vozDoTutor.js) e pede uma por vez: a
primeira, curta, já quando o texto aparece (`antecipada`), e cada uma das
outras enquanto a anterior toca. Assim ouvir começa sem espera. Pra voz não
trocar no meio, a marca "v" diz quem gravou e o app a devolve no pedido
seguinte: a Gemini caiu no começo, o resto vai direto pra reserva.

Sem nenhum provedor, sem cota ou com os dois fora, o app cai na voz do
aparelho.
"""
import array
import hashlib
import json
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import sentry_sdk
from sqlalchemy.orm import Session

from app.core.config import settings
from app.services import audio_storage, uso
from app.services.ai import QuotaExceededError
from app.services.quota_service import acertar_consumo, check_and_consume_tokens
from app.services.tts import (
    CHARS_POR_SEGUNDO, OPENAI_TTS_MODELO, OPENAI_TTS_URL, PROVEDOR_GEMINI, PROVEDOR_OPENAI, TAXA_PADRAO,
    TOKENS_AUDIO_POR_SEGUNDO,
    TTS_MODELOS, VOZ_MULHER, VOZES_OPENAI, TTSError, _chamar_modelo, silencio,
)

LOCUTORA = "Beatriz"
VOZ_GEMINI = VOZ_MULHER                 # Kore, a Beatriz do podcast
VOZ = VOZES_OPENAI[VOZ_MULHER]          # "nova", o par dela na OpenAI
INSTRUCOES = (
    "Fale em português do Brasil, com sotaque brasileiro natural. Você é um professor explicando "
    "um conceito para um aluno, com tom claro, próximo e acolhedor, em ritmo natural de conversa, "
    "sem pressa e sem arrastar. Pronuncie termos técnicos em inglês como um profissional brasileiro da área."
)
# Mudou a voz, a instrução ou o formato? Sobe a versão: os áudios antigos
# deixam de ser achados e cada explicação é gerada de novo.
# v1 = só a OpenAI; v2 = Gemini primeiro; v3 = marcas dos parágrafos;
# v4 = marcas das frases também (destaque palavra por palavra).
VERSAO = 4
# Explicação do tutor tem ~500-1500 caracteres. O teto segura a conta
# (e o tempo de geração dentro dos 60 s da função) se vier algo enorme.
LIMITE_CHARS = 4000
# Trecho de uma chamada: ~45 s de fala (na Gemini, a ~3,3x, ~14 s pra gerar).
CHARS_POR_TRECHO = int(45 * CHARS_POR_SEGUNDO)
TRECHOS_AO_MESMO_TEMPO = 3
PAUSA_ENTRE_TRECHOS_S = 0.35
# Tempo da função é 60 s: a Gemini tem até PRAZO_GEMINI_S, e o que sobra
# fica pra reserva (a OpenAI grava uma explicação em ~5-15 s).
PRAZO_GEMINI_S = 35
PRAZO_OPENAI_S = 20


def _prazo_gemini(textos: list[str]) -> float:
    """Trecho curto, prazo curto: medido, 300 caracteres saem em ~7 s. Com 35 s
    fixos, a Gemini no limite por minuto (429 num modelo, outro pendurado)
    calava a explicação por meio minuto antes de a reserva entrar."""
    return min(PRAZO_GEMINI_S, 8 + max(map(len, textos)) / 24)


# Ajuste da marca à pausa: procura até JANELA_S pra cada lado da estimativa
# uma pausa de pelo menos PAUSA_MIN_S, em quadros de QUADRO_S. "Silêncio" é
# relativo ao volume da própria gravação (a Kore respira entre frases, e o
# fundo dela não é zero). A marca fica um tico antes de a fala voltar.
JANELA_S = 1.5
QUADRO_S = 0.02
PAUSA_MIN_S = 0.12
# Depois de vírgula a respiração é mais curta (medido: 80-100 ms na Kore).
PAUSA_MIN_VIRGULA_S = 0.08
SILENCIO_RELATIVO = 0.15
FOLGA_ANTES_S = 0.08

ID3_DESCRICAO = b"estalo-marcas"


def _caminho(texto: str) -> str:
    chave = hashlib.sha256(texto.encode("utf-8")).hexdigest()
    return f"tutor-voz/v{VERSAO}/{chave}.mp3"


def _guardado(caminho: str) -> bytes | None:
    if not audio_storage.blob_disponivel():
        return None
    try:
        from vercel.blob.sync import BlobNotFoundError, get_blob
    except ImportError:
        return None
    try:
        g = get_blob(caminho, access="private")
        corpo = g.body if isinstance(g.body, (bytes, bytearray)) else g.body.read()
        return bytes(corpo)
    except BlobNotFoundError:
        return None                        # primeira vez desta explicação: normal
    except Exception as e:                 # Blob fora: gera de novo, não derruba
        sentry_sdk.capture_exception(e)
        print(f"[tutor_voz] não leu {caminho}: {e!r}")
        return None


# ---------------------------------------------------------------- trechos

def _pedacos(paragrafos: list[str]) -> list[tuple[int, str, bool]]:
    """(parágrafo, texto, começa_o_parágrafo). Parágrafo maior que um
    trecho é quebrado entre frases."""
    saida = []
    for i, p in enumerate(paragrafos):
        frases = [p] if len(p) <= CHARS_POR_TRECHO else re.split(r"(?<=[.!?…])\s+", p)
        saida += [(i, f, j == 0) for j, f in enumerate(frases) if f.strip()]
    return saida


def _agrupar(pedacos: list[tuple[int, str, bool]]) -> list[list[tuple[int, str, bool]]]:
    grupos: list[list] = []
    for pedaco in pedacos:
        if grupos and len("\n".join(t for _, t, _ in grupos[-1] + [pedaco])) <= CHARS_POR_TRECHO:
            grupos[-1].append(pedaco)
        else:
            grupos.append([pedaco])
    return grupos


def trechos(texto: str) -> list[str]:
    """O texto de cada chamada de voz (parágrafos inteiros sempre que der)."""
    return ["\n".join(t for _, t, _ in g) for g in _agrupar(_pedacos(texto.split("\n")))]


# ----------------------------------------------------------------- marcas

def _quadros_silenciosos(pcm: bytes, taxa: int) -> list[bool]:
    a = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    q = max(1, int(taxa * QUADRO_S))
    rms = [math.sqrt(sum(x * x for x in a[i:i + q]) / q) for i in range(0, len(a) - q + 1, q)]
    if not rms:
        return []
    mediana = sorted(rms)[len(rms) // 2]
    limite = max(300.0, SILENCIO_RELATIVO * mediana)
    return [r < limite for r in rms]


def ajustar_a_pausa(silencio_q: list[bool], estimado_s: float, janela_s: float = JANELA_S,
                    mais_perto: bool = False, depois_de: float = -1.0) -> float:
    """Leva a marca estimada pro fim da pausa mais longa por perto (empate:
    a mais próxima) -- ou, com mais_perto, da pausa mais próxima. Sem pausa
    na janela, fica a estimativa.

    Fim de frase e troca de parágrafo: a pausa é a mais longa das redondezas.
    Depois de vírgula, não: duas vírgulas seguidas ("conformidade: por
    exemplo,") têm pausas parecidas e a mais longa pode ser a da outra.

    `depois_de`: a marca anterior; pausa que termina antes dela não serve."""
    ini = max(0, int((estimado_s - janela_s) / QUADRO_S))
    fim = min(len(silencio_q), int((estimado_s + janela_s) / QUADRO_S) + 1)
    # Janela começando no meio de uma pausa: a pausa conta inteira.
    while 0 < ini < len(silencio_q) and silencio_q[ini] and silencio_q[ini - 1]:
        ini -= 1
    minimo = PAUSA_MIN_VIRGULA_S if mais_perto else PAUSA_MIN_S
    melhor = None
    i = ini
    while i < fim:
        if silencio_q[i]:
            j = i
            while j < len(silencio_q) and silencio_q[j]:
                j += 1
            dur = (j - i) * QUADRO_S
            volta = j * QUADRO_S
            if dur >= minimo and abs(volta - estimado_s) <= janela_s and volta - FOLGA_ANTES_S > depois_de + 0.05:
                chave = (-abs(volta - estimado_s),) if mais_perto else (round(dur, 3), -abs(volta - estimado_s))
                if melhor is None or chave > melhor[0]:
                    melhor = (chave, volta)
            i = j
        else:
            i += 1
    if melhor is None:
        return estimado_s
    return max(0.0, melhor[1] - FOLGA_ANTES_S)


# Onde a voz respira: fim de frase e também vírgula, ponto e vírgula e
# dois-pontos. Cada pedaço desses ganha a sua marca, ajustada à pausa real;
# medido na Kore, só pelo tamanho do texto a palavra depois da vírgula
# errava até 0,7 s.
FIM_DE_FRASE = re.compile(r"(?<=[.!?…,;:])\s+")


def _frases(g) -> list[tuple[int, int, bool, bool]]:
    """Os pedaços de fala de um trecho: (posição no texto do trecho,
    parágrafo, começa_o_parágrafo, vem_depois_de_vírgula). O app quebra do
    mesmo jeito: depois de . ! ? … , ; ou : seguido de espaço."""
    saida, pos = [], 0
    for par, t, comeca in g:
        partes = FIM_DE_FRASE.split(t)
        de = 0
        for k, frase in enumerate(partes):
            onde = t.index(frase, de)
            de = onde + len(frase)
            if frase.strip():
                virgula = k > 0 and partes[k - 1].rstrip()[-1:] in ",;:"
                saida.append((pos + onde, par, comeca and k == 0, virgula))
        pos += len(t) + 1
    return saida


def _montar(grupos, gravados: list[tuple[bytes, int]], n_paragrafos: int) -> tuple[bytes, int, list[float], list[float]]:
    """Emenda os trechos e calcula onde cada parágrafo e cada frase começa,
    em segundos.

    O início de cada trecho é exato. Dentro dele, cada frase é estimada pelo
    tamanho do texto e ajustada à pausa da respiração por perto. A janela de
    busca é menor que a distância até a frase vizinha, pra uma frase curta
    não pular pra pausa da outra; e as marcas nunca andam pra trás.
    """
    taxas = {taxa for _, taxa in gravados}
    if len(taxas) != 1:
        # Trechos com taxas diferentes: emendar tocaria um deles na
        # velocidade errada.
        raise TTSError(f"Trechos com taxas diferentes: {sorted(taxas)}")
    taxa = taxas.pop()
    pausa = silencio(PAUSA_ENTRE_TRECHOS_S, taxa)
    marcas = [0.0] * n_paragrafos
    frases: list[float] = []
    pcm = b""
    for g, (parte, _) in zip(grupos, gravados):
        if pcm:
            pcm += pausa
        inicio = len(pcm) / 2 / taxa
        dur = len(parte) / 2 / taxa
        total = max(1, len("\n".join(t for _, t, _ in g)))
        lista = _frases(g)
        silencio_q = _quadros_silenciosos(parte, taxa) if len(lista) > 1 else []
        anterior, pos_anterior = 0.0, 0
        for k, (pos, par, comeca, virgula) in enumerate(lista):
            if k == 0:
                t = 0.0
            else:
                # Estima a partir da marca anterior JÁ ajustada, no ritmo
                # do que falta: o erro de um pedaço não passa pro próximo.
                ritmo = (dur - anterior) / max(1, total - pos_anterior)
                estimado = anterior + (pos - pos_anterior) * ritmo
                # A janela não alcança a pausa do PRÓXIMO pedaço; pra trás,
                # quem segura é a marca anterior (depois_de).
                janela = JANELA_S
                if k + 1 < len(lista):
                    janela = min(JANELA_S, (0.6 if virgula else 0.45) * (lista[k + 1][0] - pos) * ritmo)
                t = max(anterior + 0.05, ajustar_a_pausa(silencio_q, estimado, janela,
                                                         mais_perto=virgula, depois_de=anterior))
            anterior, pos_anterior = t, pos
            frases.append(round(inicio + t, 2))
            if comeca:
                marcas[par] = round(inicio + t, 2)
        pcm += parte
    return pcm, taxa, marcas, frases


# --------------------------------------------------------- ID3 com marcas

def _syncsafe(n: int) -> bytes:
    return bytes([(n >> 21) & 0x7F, (n >> 14) & 0x7F, (n >> 7) & 0x7F, n & 0x7F])


def com_marcas(mp3: bytes, marcas: dict) -> bytes:
    """Põe as marcas ({"p": parágrafos, "f": frases, "v": voz}) num quadro ID3v2.3
    TXXX na frente do MP3. Tocadores pulam o ID3; quem lê é marcas_do()."""
    valor = json.dumps(marcas, separators=(",", ":")).encode("ascii")
    corpo = b"\x00" + ID3_DESCRICAO + b"\x00" + valor
    quadro = b"TXXX" + len(corpo).to_bytes(4, "big") + b"\x00\x00" + corpo
    return b"ID3\x03\x00\x00" + _syncsafe(len(quadro)) + quadro + mp3


def marcas_do(mp3: bytes) -> dict | None:
    if len(mp3) < 10 or mp3[:3] != b"ID3":
        return None
    tam = (mp3[6] << 21) | (mp3[7] << 14) | (mp3[8] << 7) | mp3[9]
    pos, fim = 10, min(len(mp3), 10 + tam)
    while pos + 10 <= fim:
        nome, t = mp3[pos:pos + 4], int.from_bytes(mp3[pos + 4:pos + 8], "big")
        corpo = mp3[pos + 10:pos + 10 + t]
        if nome == b"TXXX" and corpo[1:].startswith(ID3_DESCRICAO + b"\x00"):
            try:
                dados = json.loads(corpo[2 + len(ID3_DESCRICAO):])
                if isinstance(dados, list):          # v3: só os parágrafos
                    return {"p": [float(x) for x in dados], "f": None}
                lidas = {"p": [float(x) for x in dados["p"]],
                         "f": [float(x) for x in dados["f"]] if dados.get("f") else None}
                if dados.get("v") in (PROVEDOR_GEMINI, PROVEDOR_OPENAI):
                    lidas["v"] = dados["v"]
                return lidas
            except (ValueError, TypeError, KeyError):
                return None
        if t <= 0:
            break
        pos += 10 + t
    return None


# ------------------------------------------------------------- provedores

def _trecho_gemini(trecho: str, prazo: float, usados: list | None = None) -> tuple[bytes, int]:
    """Um trecho pela Gemini, percorrendo os modelos como o podcast faz.
    `usados` recebe o modelo que respondeu (pra medição de uso)."""
    erros = []
    for modelo, formato in TTS_MODELOS:
        restante = prazo - time.monotonic()
        if restante < 5:
            break
        try:
            gravado = _chamar_modelo([(LOCUTORA, trecho)], {LOCUTORA: VOZ_GEMINI},
                                     modelo, formato, int(restante))
            if usados is not None:
                usados.append(modelo)
            return gravado
        except TTSError as e:
            erros.append(str(e))
            print(f"[tutor_voz] modelo={modelo} erro={e!r}")
    raise TTSError("Gemini sem voz agora. " + " | ".join(erros))


def _trecho_openai(trecho: str) -> tuple[bytes, int]:
    try:
        resp = httpx.post(
            OPENAI_TTS_URL,
            json={"model": OPENAI_TTS_MODELO, "voice": VOZ, "input": trecho,
                  "instructions": INSTRUCOES, "response_format": "pcm"},
            headers={"Authorization": f"Bearer {settings.OPENAI_API_KEY}"},
            timeout=PRAZO_OPENAI_S,
        )
    except httpx.RequestError as e:
        raise TTSError(f"Falha ao conectar no TTS da OpenAI: {e}") from e
    if resp.status_code >= 400:
        raise TTSError(f"OpenAI TTS recusou ({resp.status_code}): {resp.text[:200]}")
    pcm = resp.content
    return pcm[: len(pcm) - len(pcm) % 2], TAXA_PADRAO   # PCM da OpenAI: 24 kHz, 16 bits


def _gravar(textos: list[str], um_trecho) -> list[tuple[bytes, int]]:
    with ThreadPoolExecutor(max_workers=min(TRECHOS_AO_MESMO_TEMPO, len(textos))) as ex:
        return list(ex.map(um_trecho, textos))


def _gerar(texto: str, voz: str | None = None, reserva: bool = True) -> tuple[bytes, dict]:
    """(MP3 com as marcas dentro, marcas). Gemini (Kore) primeiro; se ela
    falhar, o texto INTEIRO vai pra OpenAI (nova) -- nunca mistura as duas
    vozes no mesmo áudio. `voz="openai"`: a parte anterior saiu na nova,
    esta nem tenta a Kore. `reserva=False`: só a Gemini."""
    paragrafos = texto.split("\n")
    grupos = _agrupar(_pedacos(paragrafos))
    textos = ["\n".join(t for _, t, _ in g) for g in grupos]
    try:
        if voz == PROVEDOR_OPENAI and settings.OPENAI_API_KEY:
            raise TTSError("Continuando na voz da reserva")
        if not settings.GEMINI_API_KEY:
            raise TTSError("Voz da Gemini não configurada")
        prazo = time.monotonic() + _prazo_gemini(textos)
        usados: list[str] = []
        pcm, taxa, marcas, frases = _montar(grupos, _gravar(textos, lambda t: _trecho_gemini(t, prazo, usados)),
                                            len(paragrafos))
        # Trechos podem cair em modelos diferentes; mede pelo mais usado.
        consumo = (PROVEDOR_GEMINI, max(set(usados), key=usados.count) if usados else TTS_MODELOS[0][0])
    except TTSError as e:
        if not reserva:
            raise
        print(f"[tutor_voz] gemini falhou, indo pra reserva: {e!r}")
        try:
            if not settings.OPENAI_API_KEY:
                raise TTSError("Voz da OpenAI não configurada")
            pcm, taxa, marcas, frases = _montar(grupos, _gravar(textos, _trecho_openai), len(paragrafos))
            consumo = (PROVEDOR_OPENAI, OPENAI_TTS_MODELO)
        except TTSError as e2:
            sentry_sdk.capture_message(f"tutor_voz: sem voz -- {e} | {e2}", level="error")
            raise TTSError(f"Sem voz agora. {e} | {e2}") from e2
    tudo = {"p": marcas, "f": frases, "v": consumo[0]}
    # Quem gravou e quanto, pra voz_do_tutor somar na medição de uso.
    uso.ultimo_consumo.set({"provedor": consumo[0], "modelo": consumo[1],
                            "entrada": len(texto) // 4, "segundos": len(pcm) / 2 / taxa})
    return com_marcas(audio_storage.codificar_mp3(pcm, taxa), tudo), tudo


def normalizar(texto: str) -> str:
    """Mesmo texto, mesmo arquivo: espaços e linhas em branco não contam."""
    blocos = [" ".join(b.split()) for b in str(texto or "").split("\n")]
    return "\n".join(b for b in blocos if b)


def voz_do_tutor(texto: str, user_id: int, db: Session, antecipada: bool = False,
                 voz: str | None = None) -> tuple[bytes, dict | None] | None:
    """(MP3, {"p": onde cada parágrafo começa, "f": onde cada frase começa,
    "v": quem gravou}, em segundos). None = pedido antecipado que
    não vale a pena: a antecipação está desligada, ou a Gemini falhou (a
    reserva é paga, e quem ainda não tocou talvez nem ouça). Pode lançar TTSError ou QuotaExceededError."""
    texto = normalizar(texto)[:LIMITE_CHARS]
    if not texto:
        raise ValueError("Texto vazio")
    caminho = _caminho(texto)
    guardado = _guardado(caminho)
    if guardado:
        return guardado, marcas_do(guardado)
    if antecipada and not settings.TUTOR_VOZ_ANTECIPADA:
        return None
    # Debita antes de gerar, igual ao podcast; só a primeira vez paga.
    tokens = int(len(texto) / CHARS_POR_SEGUNDO * TOKENS_AUDIO_POR_SEGUNDO) + 1
    if not check_and_consume_tokens(user_id, tokens, db):
        raise QuotaExceededError("Limite diário de uso da IA atingido. Tente novamente amanhã.")
    uso.ultimo_consumo.set(None)
    if antecipada:
        try:
            mp3, marcas = _gerar(texto, reserva=False)
        except TTSError as e:
            print(f"[tutor_voz] não antecipou: {e!r}")
            acertar_consumo(user_id, tokens, 1, db)     # não usou: devolve a cota
            return None
    else:
        mp3, marcas = _gerar(texto, voz)
    consumo = uso.ultimo_consumo.get()
    if consumo and "segundos" in consumo:
        uso.registrar(db, user_id, "tutor_voz_antecipada" if antecipada else "tutor_voz", consumo["provedor"], consumo["modelo"],
                      entrada=consumo["entrada"], segundos_audio=consumo["segundos"])
    audio_storage.guardar(caminho, mp3)
    return mp3, marcas
