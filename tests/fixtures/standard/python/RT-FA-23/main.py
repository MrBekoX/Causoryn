from fastapi import APIRouter, FastAPI

class Api:
    def __init__(self):
        self.router = APIRouter()

api = Api()

@api.router.get("/attr")
def attr_route():
    return {}

app = FastAPI()
app.include_router(api.router)
