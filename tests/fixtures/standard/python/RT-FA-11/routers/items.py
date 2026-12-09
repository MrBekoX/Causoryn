from fastapi import APIRouter

router = APIRouter(prefix="/items", tags=["items"])

@router.get("/")
async def read_items():
    return []

@router.get("/{item_id}")
async def read_item(item_id: str):
    return {}
