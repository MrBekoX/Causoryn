from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter(prefix="/items")

@router.get("/{item_id}")
def item(item_id: int):
    return {}

app.include_router(router, prefix="/api")
