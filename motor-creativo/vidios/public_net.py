"""Abrir páginas de internet sin llegar nunca a la red interna.

La dirección la escribe el cliente (su página web) y la siguen redirecciones y enlaces que escribe cualquiera. Cada
petición, incluida cada redirección, resuelve el nombre, revisa TODAS sus direcciones y se conecta a la que revisó: así
un nombre que cambia de IP entre la revisión y la conexión tampoco pasa.
"""

from __future__ import annotations

import ipaddress
import socket

import httpx

NAT64 = ipaddress.ip_network("64:ff9b::/96")


def is_public_ip(value: str) -> bool:
    """True solo para direcciones de internet (no privadas, locales, de enlace, reservadas ni disfrazadas en IPv6)."""
    try:
        ip = ipaddress.ip_address(value.split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        inner = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None)
        if inner is None and ip in NAT64:
            inner = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        if inner is not None:
            return is_public_ip(str(inner))
    return ip.is_global and not ip.is_multicast


def resolve(host: str, port: int) -> list[str]:
    return list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)))


class PublicTransport(httpx.BaseTransport):
    """Transporte que solo se conecta a direcciones públicas ya revisadas."""

    def __init__(self, inner: httpx.BaseTransport | None = None) -> None:
        # Sin conexiones guardadas: dos sitios en la misma IP (un CDN) no deben compartir la de otro nombre.
        self._inner = inner or httpx.HTTPTransport(limits=httpx.Limits(max_keepalive_connections=0))

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host
        port = request.url.port or (443 if request.url.scheme == "https" else 80)
        try:
            ips = resolve(host, port)
        except (OSError, UnicodeError) as exc:
            raise httpx.ConnectError(f"No se encontró {host}", request=request) from exc
        if not ips or not all(is_public_ip(ip) for ip in ips):
            raise httpx.ConnectError(f"{host} no es una dirección de internet", request=request)
        # Se conecta a la IP revisada; el certificado y el sitio se siguen pidiendo por su nombre.
        extensions = {**request.extensions, "sni_hostname": request.url.raw_host.decode("ascii")}
        last: httpx.HTTPError | None = None
        for ip in ips:
            wire = httpx.Request(request.method, request.url.copy_with(host=ip), headers=request.headers,
                                 stream=request.stream, extensions=extensions)
            try:
                return self._inner.handle_request(wire)
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                last = exc
        assert last is not None
        raise last

    def close(self) -> None:
        self._inner.close()
