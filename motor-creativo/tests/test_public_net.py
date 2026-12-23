"""La importación de marca nunca llega a la red interna, ni directo ni por una redirección."""

import http.server
import threading

import httpx
import pytest

from vidios import brand_dna, public_net


@pytest.mark.parametrize("ip", ["127.0.0.1", "10.0.0.5", "172.18.0.2", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1",
                                "::1", "fe80::1%eth0", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::a00:5", "2002:7f00:1::", "224.0.0.1", "nada"])
def test_direcciones_internas_no_pasan(ip):
    assert not public_net.is_public_ip(ip)


@pytest.mark.parametrize("ip", ["93.184.215.14", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"])
def test_direcciones_de_internet_si_pasan(ip):
    assert public_net.is_public_ip(ip)


@pytest.fixture()
def interno():
    """Un servicio de la red interna que no debe recibir nada."""
    seen: list[str] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"<html>secreto</html>")

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_port, seen
    server.shutdown()
    server.server_close()


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "2130706433", "0x7f.1"])
def test_leer_una_pagina_interna_falla_sin_conectarse(interno, monkeypatch, host):
    port, seen = interno
    monkeypatch.setattr(brand_dna, "TRANSPORT", None)
    with pytest.raises(RuntimeError, match="No pude abrir"):
        brand_dna.fetch_site(f"http://{host}:{port}/")
    assert seen == []


def test_una_redireccion_a_la_red_interna_no_se_sigue(monkeypatch):
    monkeypatch.setattr(public_net, "resolve", lambda host, port: {"tienda.mx": ["93.184.215.14"], "motor": ["172.18.0.4"]}[host])
    seen: list[tuple[str, str]] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append((r.url.host, r.headers["host"]))
        return httpx.Response(302, headers={"location": "http://motor:8080/marca"})

    with httpx.Client(transport=public_net.PublicTransport(httpx.MockTransport(handler)), follow_redirects=True) as client:
        with pytest.raises(httpx.ConnectError, match="no es una dirección de internet"):
            client.get("https://tienda.mx/")
    assert seen == [("93.184.215.14", "tienda.mx")]


def test_basta_una_direccion_interna_para_rechazar_el_nombre(monkeypatch):
    monkeypatch.setattr(public_net, "resolve", lambda host, port: ["93.184.215.14", "10.0.0.1"])
    with httpx.Client(transport=public_net.PublicTransport(httpx.MockTransport(lambda r: httpx.Response(200)))) as client:
        with pytest.raises(httpx.ConnectError):
            client.get("https://mixta.mx/")


def test_se_conecta_a_la_ip_revisada_y_pide_el_sitio_por_su_nombre(monkeypatch):
    monkeypatch.setattr(public_net, "resolve", lambda host, port: ["93.184.215.14"])
    seen: list[httpx.Request] = []

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return httpx.Response(200, text="hola")

    with httpx.Client(transport=public_net.PublicTransport(httpx.MockTransport(handler)), follow_redirects=True) as client:
        r = client.get("https://tienda.mx/inicio?a=1")
    assert r.text == "hola" and str(r.url) == "https://tienda.mx/inicio?a=1"
    assert (seen[0].url.host, seen[0].url.raw_path, seen[0].headers["host"], seen[0].extensions["sni_hostname"]) == ("93.184.215.14", b"/inicio?a=1", "tienda.mx", "tienda.mx")
