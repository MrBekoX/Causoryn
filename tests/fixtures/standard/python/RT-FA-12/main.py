from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter()

@app.get("/live")
def live():
    return {}

@router.get("/forgotten")
def forgotten():
    return {}
