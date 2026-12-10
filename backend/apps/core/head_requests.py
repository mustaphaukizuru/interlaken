"""
core/head_requests.py — a HEAD request gets the headers of the GET, and no body.

Django runs the view of a HEAD request as if it were a GET and leaves the
body in the response: dropping it is the server's job. Gunicorn does drop it,
and says so on every such request::

    WSGI app sent body bytes on a no-body response (method=HEAD status=200);
    dropping per RFC 9110.

Uptime checks and link previews ask for pages with HEAD, so that warning sat
in the log a few times a day (seen 2026-12-10) for no reason. This removes the
body here and keeps ``Content-Length`` as the GET would have sent it, which is
what RFC 9110 asks for.
"""


class HeadWithoutBodyMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        if request.method != "HEAD":
            return response
        if getattr(response, "streaming", False):
            # A file or a generated download: nothing is read. The file itself
            # is closed with the response, as after a GET.
            response.streaming_content = []
            return response
        if "Content-Length" not in response and not response.has_header("Transfer-Encoding"):
            response["Content-Length"] = str(len(response.content))
        length = response.get("Content-Length")
        response.content = b""
        if length is not None:
            response["Content-Length"] = length
        return response
