from fastapi import APIRouter, FastAPI

app = FastAPI()
parent = APIRouter(prefix="/parent")
child = APIRouter(prefix="/child")

@child.get("/leaf")
def leaf():
    return {}

parent.include_router(child)
app.include_router(parent, prefix="/v1")
