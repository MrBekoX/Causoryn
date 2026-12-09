from starlette.applications import Starlette
from starlette.endpoints import HTTPEndpoint
from starlette.responses import PlainTextResponse
from starlette.routing import Route

class Users(HTTPEndpoint):
    async def get(self, request):
        return PlainTextResponse("list")

    async def post(self, request):
        return PlainTextResponse("create")

app = Starlette(routes=[Route("/users", Users)])
