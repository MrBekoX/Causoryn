from starlette.applications import Starlette
from starlette.responses import PlainTextResponse

async def ping(request):
    return PlainTextResponse("pong")

app = Starlette()
app.add_route("/ping", ping, methods=["GET"])
