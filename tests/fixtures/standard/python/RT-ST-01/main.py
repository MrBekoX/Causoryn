from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route

async def homepage(request):
    return PlainTextResponse("hi")

async def submit(request):
    return PlainTextResponse("ok")

app = Starlette(routes=[
    Route("/", homepage),
    Route("/submit", submit, methods=["POST"]),
])
