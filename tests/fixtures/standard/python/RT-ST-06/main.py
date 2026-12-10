from fastapi import FastAPI
from starlette.responses import PlainTextResponse

app = FastAPI()

@app.get("/decorated")
def decorated():
    return {}

async def raw(request):
    return PlainTextResponse("raw")

app.add_route("/raw", raw, methods=["GET"])
