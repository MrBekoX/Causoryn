from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter()

@router.get("/ping")
def ping():
    return {}

app.include_router(router, prefix="/v1")
app.include_router(router, prefix="/v2")
