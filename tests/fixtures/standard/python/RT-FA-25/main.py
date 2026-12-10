from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter()

@app.get("/same")
def get_same():
    return {}

@router.post("/same")
def post_same():
    return {}

app.include_router(router)
