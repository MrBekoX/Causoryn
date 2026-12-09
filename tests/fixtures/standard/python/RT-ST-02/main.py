from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Mount, Route

async def users(request):
    return PlainTextResponse("users")

app = Starlette(routes=[
    Mount("/api", routes=[Route("/users", users)]),
])
