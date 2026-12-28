"""
"fi", "fl", "ff" que o PDF desenha como um sinal só (ligadura).

Copiado, ele chega de dois jeitos: como o sinal Unicode de verdade (ﬁ),
que é só abrir, ou como um código sem significado, que a tela mostra como
um quadradinho ("▯rst"). No segundo a letra se perdeu: quem diz qual era é
a palavra em volta. Visto em 2026-12-27 numa página de livro.
"""
import re
import unicodedata

_DE_VERDADE = str.maketrans({"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st"})

# Pedaços de palavras inglesas comuns que têm uma ligadura. O
# pedaço precisa cobrir o lugar do sinal perdido ("work▯ow" -> "flow").
_PEDACOS = """
affair affect affili affinit affix affluen afford afloat artifi backoff baffl benefi benefic bluff
buffer buffet cliff coeffici coffee confide confiden config confin conflict cutoff defici defin
deflat diff differ diffic diffus dropoff effect effici effluen effort falloff fficac fiber fibre
fiction fiddl fidel fiduci fied field fier fies fift fifth fifty fight figur file fill film filter
final financ find fine fing finger finish finit fire firewall firing firm first fiscal fish fit five
fix fixtur flag flake flaky flame flash flask flat flavo flavou flaw fleet flesh flew flex flick
flies flight flink flip float flood floor flour flourish flow fluctu fluen fluid flush flutter flux
fly geoffrey graffiti handoff ifi ifia ific ifie inflat inflex inflict jeffrey kickoff layoff
magnifi modifia modific modifie muffl offen offer office offici official offline offload offs offset
payoff playoff profic profil profit reflect ruffl sacrific satisfia scaffold scuffl sheriff shuffl
spinoff staff stuff suffer suffice suffici suffix superfici takeoff tariff tiffany tradeoff traffic
turnoff waffl wifi
""".split()
_LIGADURAS = ("ffi", "ffl", "ff", "fi", "fl")


def _perdido(c: str) -> bool:
    if c in "\n\r\t":
        return False
    return c == "\ufffd" or unicodedata.category(c) in ("Cc", "Co", "Cn")


def _qual(antes: str, depois: str) -> str | None:
    """A ligadura que forma palavra conhecida; None na dúvida."""
    if antes.lower() == "o" and not depois:
        return "ff"   # "off": curta demais pra lista, casaria com qualquer coisa
    achadas = {}
    for lig in _LIGADURAS:
        palavra = (antes + lig + depois).lower()
        ini, fim = len(antes), len(antes) + len(lig)
        for p in _PEDACOS:
            i = palavra.find(p)
            while i >= 0:
                if i <= ini and i + len(p) >= fim:
                    achadas[lig] = max(achadas.get(lig, 0), len(p))
                i = palavra.find(p, i + 1)
    if not achadas:
        return None
    maior = max(achadas.values())
    melhores = [lig for lig, n in achadas.items() if n == maior]
    return melhores[0] if len(melhores) == 1 else None


def abrir(texto: str) -> str:
    texto = (texto or "").translate(_DE_VERDADE)
    sinais = {c for c in set(texto) if _perdido(c)}
    if not sinais:
        return texto
    for sinal in sinais:
        # Minúscula depois: marcador de lista ("▯ Item") não é ligadura.
        padrao = re.compile(rf"([A-Za-z]*){re.escape(sinal)}(?:(?=([a-z]+))|(?<=[a-z]{re.escape(sinal)}))")
        votos = {_qual(m.group(1), m.group(2) or "") for m in padrao.finditer(texto)} - {None}
        # O mesmo código costuma ser sempre a mesma ligadura: com as palavras
        # conhecidas de acordo, ele vale também pras que a lista não tem.
        unica = next(iter(votos)) if len(votos) == 1 else None

        def trocar(m: re.Match) -> str:
            lig = _qual(m.group(1), m.group(2) or "") or unica
            return m.group(1) + lig if lig else m.group(0)
        texto = padrao.sub(trocar, texto)
    return texto
