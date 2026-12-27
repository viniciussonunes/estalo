"""
Envio de email. O ÚNICO lugar que sabe por onde o email sai.

Hoje é uma conta Gmail comum, com senha de app (custo zero). Pra
trocar de serviço, basta reescrever `_entregar`: quem chama só conhece
`enviar` e `disponivel`.
"""
import re
import smtplib
from email.message import EmailMessage
from email.utils import formataddr
from html import escape

from app.core.config import settings

PRAZO_S = 10


class CorreioError(Exception):
    """Não saiu. A mensagem nunca leva o endereço nem o conteúdo."""


def disponivel() -> bool:
    return bool(settings.GMAIL_ENDERECO and settings.GMAIL_SENHA_APP)


def enviar(para: str, assunto: str, texto: str, html: str) -> None:
    if not disponivel():
        raise CorreioError("envio de email não configurado")
    m = EmailMessage()
    m["From"] = formataddr(("Estalo", settings.GMAIL_ENDERECO.strip()))
    m["To"] = para
    m["Subject"] = assunto
    m["Auto-Submitted"] = "auto-generated"
    m.set_content(texto)
    m.add_alternative(html, subtype="html")
    try:
        _entregar(m)
    except (OSError, smtplib.SMTPException) as e:
        # Só o tipo: a recusa do servidor costuma repetir o endereço.
        # O formato ajuda a achar senha colada errada sem mostrar a senha.
        formato = "" if re.fullmatch("[a-z]{16}", _senha()) else ", senha de app fora do formato"
        raise CorreioError(type(e).__name__ + formato) from None


def _senha() -> str:
    """O Google mostra a senha de app em grupos separados por espaço, e
    copiar no celular às vezes traz junto quebra de linha."""
    return "".join(settings.GMAIL_SENHA_APP.split())


def _entregar(m: EmailMessage) -> None:
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=PRAZO_S) as s:
        s.login(settings.GMAIL_ENDERECO.strip(), _senha())
        s.send_message(m)


# ---------------------------------------------------------------- mensagens

def _pagina(*partes: str) -> str:
    return (
        '<!doctype html><html lang="pt-BR"><body style="margin:0;padding:24px 16px;background:#f7f6fb;'
        'font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#17161f">'
        '<div style="max-width:440px;margin:auto;background:#fff;border:1px solid #e5e3ee;border-radius:12px;padding:28px 24px">'
        '<p style="margin:0 0 20px;font:600 26px Georgia,serif">Estalo</p>' + "".join(partes) + "</div></body></html>"
    )


def _p(texto: str, fraco: bool = False) -> str:
    estilo = "margin:0 0 14px" + (";font-size:13px;color:#56535f" if fraco else "")
    return f'<p style="{estilo}">{escape(texto)}</p>'


NUNCA_PEDE = "O Estalo nunca pede este código por mensagem ou telefone."


def enviar_codigo(para: str, codigo: str, motivo: str, minutos: int) -> None:
    visivel = f"{codigo[:3]} {codigo[3:]}"
    if motivo == "senha":
        abre = "Você pediu para criar uma senha nova. Digite este código no app:"
        fecha = f"Não foi você? Pode ignorar: sua senha continua a mesma. {NUNCA_PEDE}"
    else:
        abre = "Falta pouco. Digite este código no app para confirmar seu email:"
        fecha = f"Não criou conta no Estalo? Pode ignorar este email. {NUNCA_PEDE}"
    vale = f"Ele vale por {minutos} minutos e só funciona uma vez."
    numero = (
        '<p style="margin:0 0 14px;padding:18px 8px;background:#ede9ff;border-radius:12px;text-align:center;'
        f'font-size:34px;font-weight:bold;letter-spacing:4px">{visivel}</p>'
    )
    enviar(para, f"{visivel} é o seu código do Estalo",
           f"{abre}\n\n{visivel}\n\n{vale}\n\n{fecha}\n",
           _pagina(_p(abre), numero, _p(vale), _p(fecha, fraco=True)))


def avisar_senha_trocada(para: str) -> None:
    partes = [
        "A senha da sua conta acabou de ser trocada, e os outros aparelhos foram desconectados.",
        "Foi você? Então não precisa fazer nada.",
        "Não foi você? Abra o Estalo, toque em “Esqueci minha senha” e crie outra agora. "
        "Troque também a senha do seu email.",
    ]
    enviar(para, "Sua senha do Estalo foi trocada", "\n\n".join(partes) + "\n", _pagina(*map(_p, partes)))
