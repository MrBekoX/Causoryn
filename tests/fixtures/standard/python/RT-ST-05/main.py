from starlette.applications import Starlette
from starlette.responses import PlainTextResponse

app = Starlette()

@app.route("/legacy")
async def legacy(request):
    return PlainTextResponse("legacy")

@app.route("/legacy-post", methods=["POST"])
async def legacy_post(request):
    return PlainTextResponse("legacy")
