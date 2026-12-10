from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter()

@router.get("/users")
def users():
    return []

app.include_router(router, prefix="/v1")
