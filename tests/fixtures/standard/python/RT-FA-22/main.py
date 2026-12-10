from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter(prefix="/things")

@router.get("")
def things():
    return []

app.include_router(router)
