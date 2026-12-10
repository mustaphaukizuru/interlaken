"""HEAD requests: the GET's headers, no body (apps/core/head_requests.py)."""

import pytest
from django.http import FileResponse, HttpResponse, StreamingHttpResponse
from django.test import RequestFactory

from apps.core.head_requests import HeadWithoutBodyMiddleware


def _run(method, response):
    request = getattr(RequestFactory(), method)("/")
    return HeadWithoutBodyMiddleware(lambda _request: response)(request)


def test_a_head_request_keeps_the_length_and_drops_the_body():
    response = _run("head", HttpResponse("<html>hola</html>"))
    assert response.content == b""
    assert response["Content-Length"] == "17"
    assert response.status_code == 200


def test_a_length_the_view_set_is_kept():
    original = HttpResponse("abc")
    original["Content-Length"] = "3"
    response = _run("head", original)
    assert response.content == b"" and response["Content-Length"] == "3"


def test_a_get_is_untouched():
    response = _run("get", HttpResponse("<html>hola</html>"))
    assert response.content == b"<html>hola</html>"


@pytest.mark.django_db  # closing a response ends the request, which touches the connection
def test_a_stream_is_not_read_and_is_closed_with_the_response():
    read = []
    closed = []

    class Chunks:
        def __iter__(self):
            read.append(1)
            yield b"x" * 10

        def close(self):
            closed.append(1)

    response = _run("head", StreamingHttpResponse(Chunks()))
    assert b"".join(response.streaming_content) == b""
    response.close()
    assert read == [] and closed == [1]


@pytest.mark.django_db  # closing a response ends the request, which touches the connection
def test_a_file_download_is_not_read_and_is_closed_with_the_response(tmp_path):
    path = tmp_path / "a.txt"
    path.write_bytes(b"0123456789")
    handle = path.open("rb")
    response = _run("head", FileResponse(handle))
    assert b"".join(response.streaming_content) == b""
    assert response["Content-Length"] == "10"
    response.close()
    assert handle.closed


@pytest.mark.django_db
def test_the_site_answers_head_like_get_without_a_body(client):
    get = client.get("/healthz")
    head = client.head("/healthz")
    assert head.status_code == get.status_code == 200
    assert head.content == b""
    assert head["Content-Type"] == get["Content-Type"]
