"""Offers a text promises without a figure ("a meses sin intereses", "sin enganche", "a mitad de precio") or that change
what a real price means ("$4,999 al mes"). Figures are checked elsewhere (ad_copy, studio, video_scripts); this covers the
rest, for everything the AI writes: ads, scripts and the letters of designs and carousels.

Each family is (how it is promised, what the business must say to allow it). Riverrun checks social posts with the same
families in chatbot-platform/src/social/offer-checks.ts. Both are tested with tests/ofertas.json: change one, change both.
"""

from __future__ import annotations

import re
import unicodedata

DISCOUNT = (r"descuentos?|rebajas?|rebajad[oa]s?|cupon(?:es)?|liquidacion(?:es)?(?! del? (?:saldo|adeudo"
            r"|deuda|pago|cuenta|nomina))|(?:en|de|gran|por) remate|remates? de|ofertas?(?! (?:educativa"
            r"|academica|gastronomica|cultural|laboral|turistica|de (?:trabajo|empleo|servicios)))"
            r"|promocion(?:es)?|promos?|discounts?|coupons?|clearance|on sale|special offers?"
            r"|llevat?e? \d y pag[a-z]+ \d")
SALE_DAYS = (r"(?:el|del|al|en|este|por|oferta|promo) buen fin(?! de)|black friday|cyber monday|hot sale")
REAL_DISCOUNT = (rf"{DISCOUNT}|{SALE_DAYS}|mitad del? precio|half (?:off|price)|\d+ ?(?:%|por ciento) (?:off"
                 r"|menos)|\b[2-9] ?x ?[1-8]\b")
ANY_OFFER = (rf"{REAL_DISCOUNT}|gratis|de regalo|sin costo|\bfree\b")
MONEY = (r"(?:\$ ?\d[\d.,]*(?: ?(?:mil|k))?(?: ?(?:mxn|usd|pesos|dolares))?|\d[\d.,]*(?: mil)? ?(?:mxn"
         r"|usd|pesos|dolares|dollars))")
PER_TIME = (r"(?:al|por|cada|a la|per|a|/) ?(?:mes|semana|quincena|month|week)|mensual(?:es)?"
            r"|quincenal(?:es)?|semanal(?:es)?|monthly|weekly")
NUM_WORD = (r"(?:un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince"
            r"|dieci[a-z]+|veinte|veinti[a-z]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa"
            r"|cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos"
            r"|ochocientos|novecientos|mil|millon|millones|y)")
WORD_PRICE = (rf"(?!desde mil novecientos)(?:solo|solamente|apenas|desde|cuesta|vale) (?:{NUM_WORD} )*(?:mil"
              rf"|cien|[a-z]*cientos|quinientos|millon(?:es)?)(?: {NUM_WORD})*(?! (?:personas|clientes|familias"
              r"|metros|gracias|formas|maneras|razones|veces|usos|palabras))")
WORD_MONEY = (rf"{NUM_WORD}(?: {NUM_WORD}){{0,8}} (?:de )?(?:pesos|dolares|dollars)")

FAMILIES = [
    (r"(?:meses |pagos )?sin intereses|\bmsi\b|cero intereses|interest.free|no interest"
     r"|0 ?% (?:de )?interes(?:es)?",
     r"sin intereses|\bmsi\b|cero intereses|interest.free|no interest|0 ?% (?:de )?interes"),
    (r"mensualidad(?:es)?|(?:a|en) plazos|pagos (?:chicos|chiquitos|fijos|semanales|quincenales"
     rf"|mensuales)|\d+ (?:pagos|meses|quincenas|semanas) de {MONEY}|{MONEY},? ?(?:{PER_TIME})"
     rf"|abonos? de {MONEY}|(?:difier[a-z]+|diferid[oa]s?|diferir[a-z]*) (?:[a-z]+ ){{0,3}}(?:a"
     r"|en) \d+ (?:meses|pagos)|(?:monthly|weekly) payments?|installments?",
     r"mensual|quincenal|semanal|al mes|por mes|a plazos|en plazos|meses sin|\bmsi\b|pagos (?:chicos"
     r"|fijos)|\d+ (?:pagos|meses|quincenas|semanas) de|abonos?|difier|diferi|financia|/ ?mes|(?:per"
     r"|a|/) ?month|monthly|weekly|installment"),
    (rf"(?:sin|cero|0)(?: [a-z]+){{0,4}} (?:enganche|anticipo|pago inicial)|(?:enganche"
     r"|anticipo) (?:de )?(?:\$ ?0|0|cero)(?![\d.,]*\d)|(?:no|zero) (?:money down|down ?payment)",
     rf"(?:sin|cero|0)(?: [a-z]+){{0,4}} (?:enganche|anticipo|pago inicial)|(?:enganche"
     r"|anticipo) (?:de )?(?:\$ ?0|0|cero)(?![\d.,]*\d)|(?:no|zero) (?:money down|down ?payment)"),
    (r"enganches?|anticipos?|down ?payments?",
     r"enganches?|anticipos?|down ?payments?"),
    (r"financiamientos?|financiacion|(?:te|lo|la|los|las) financiamos|(?:a|tu) credito"
     r"|credito (?:inmediato|facil|rapido|aprobado|preaprobado|disponible|directo)|financing",
     r"financia|(?<!tarjeta de )(?<!tarjetas de )credito(?! (?:o|y|e) debito)|financing"),
    (r"mitad del? precio|half (?:off|price)",
     r"mitad del? precio|half (?:off|price)|50 ?(?:%|por ciento)|\b2 ?x ?1\b"),
    (r"descuentos?|rebajas?|rebajad[oa]s?|cupon(?:es)?|liquidacion(?:es)?(?! del? (?:saldo|adeudo"
     rf"|deuda|pago|cuenta|nomina))|(?:en|de|gran|por) remate|remates? de|{SALE_DAYS}|discounts?"
     r"|coupons?|clearance|on sale",
     rf"{REAL_DISCOUNT}"),
    (rf"{DISCOUNT}",
     rf"{ANY_OFFER}"),
    (r"precios? (?:especial(?:es)?|de (?:remate|locura|introduccion|lanzamiento|preventa|liquidacion"
     r"|regalo|promocion)|increibles?|rebajados?|bajos?|(?:mas|muy) bajos?)|(?:mejor(?:es)?"
     r"|menor) precios?|(?:el|la|los|las|lo) mas (?:barat|economic)[oa]s?|cheapest|(?:lowest|best"
     r"|special|low) prices?",
     r"precios? (?:especial|de (?:remate|introduccion|lanzamiento|preventa|liquidacion|promocion)"
     r"|(?:mas |muy )?bajos?)|(?:mejor(?:es)?|menor) precio|mas (?:barat|economic)|preventa|cheapest"
     rf"|(?:lowest|best|special|low) price|{REAL_DISCOUNT}"),
    (r"ahorr(?:a|as|e|en|ar|o|os) (?:mucho )?(?:dinero|hasta(?! \d+ ?(?:horas|minutos|dias|semanas"
     rf"|litros|kwh))|en (?:tu|cada|su|esta) (?:proxima )?(?:compra|pedido|mensualidad)|{MONEY}"
     r"|\d+ ?(?:%|por ciento))|pag(?:a|as|ue|ar) menos|cuesta menos(?! (?:trabajo|tiempo|esfuerzo))"
     r"|sav(?:e|ing) (?:big|money|up to|\$|\d)|pay less",
     rf"ahorr|pag\w+ menos|cuesta menos|\bsav(?:e|ing)|pay less|{REAL_DISCOUNT}"),
    (r"(?:por )?tiempo limitado|(?:solo|unicamente) (?:por )?hoy|ultimos dias"
     r"|hasta agotar existencias|limited time|today only|last days",
     r"tiempo limitado|solo (?:por )?hoy|ultimos dias|agotar existencias|vigencia|valid[oa] (?:hasta"
     rf"|del|al|solo)|limited time|today only|valid until|{ANY_OFFER}"),
]

# "No manejamos descuentos", "sin promociones": neither a promise nor something that backs one.
NEGATED = re.compile(r"(?<![a-z])(?:(?:no|nunca|tampoco|jamas) (?:[a-z]+ )?(?:tenemos|tengo|tiene|hay|habra|manejamos"
                     r"|maneja|ofrecemos|ofrece|damos|da|aceptamos|acepta|hacemos|aplicamos|aplican?|incluye"
                     r"|contamos con|existen?|es|son|pedimos|pide|vendemos|menciones|mencionar|prometas|prometer"
                     r"|inventes|inventar|ofrezcas|digas|uses|have|offer|accept|do|mention"
                     rf"|promise) (?:[a-z]+ ){{0,2}}|(?:ni|sin|no|without) (?:(?:el|la|los|las|un|una|ningun|ninguna"
                     r"|any) )?)$")


def _edges(body: str) -> re.Pattern:
    return re.compile(rf"(?<![a-z0-9])(?:{body})(?![a-z0-9])")


# The last two are prices in words ("por solo cuatro mil", "mil quinientos pesos"): fine only if the business writes the same.
RULES = [*((_edges(says), re.compile(backed)) for says, backed in FAMILIES), (_edges(WORD_PRICE), None),
         (_edges(WORD_MONEY), None)]


def _plain(text: str) -> str:
    flat = unicodedata.normalize("NFKD", " ".join(str(text or "").lower().split()))
    return "".join(c for c in flat if not unicodedata.combining(c))


def _sentences(text: str) -> list[str]:
    """Sentences without accents. A question answered with "no" does not say the business has it."""
    parts = [p for p in (_plain(s) for s in re.split(r"(?<=[.!?…])\s+|\n+", str(text or ""))) if p]
    return [s for i, s in enumerate(parts)
            if not (s.endswith("?") and re.match(r'[¡"«]?no\b', parts[i + 1] if i + 1 < len(parts) else ""))]


def _affirmed(sentences: list[str], pattern: re.Pattern):
    for s in sentences:
        for m in pattern.finditer(s):
            if not NEGATED.search(s[max(0, m.start() - 80):m.start()]):
                yield m.group(0).strip()


def unbacked_offers(text: str, known: str) -> list[str]:
    """What the text promises and the business (`known` = everything it says) does not, in the words that say it."""
    said, given = _sentences(text), _sentences(known)
    out: list[str] = []
    for says, backed in RULES:
        found = list(_affirmed(said, says))
        if not found or (backed and next(_affirmed(given, backed), None) is not None):
            continue
        out += [f for f in found if backed or not any(f in k for k in given)]
    return list(dict.fromkeys(out))
