from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter(prefix="/api")

@router.get("/users")
def users():
    return []

app.include_router(router)
