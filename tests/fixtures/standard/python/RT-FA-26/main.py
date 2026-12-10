from fastapi import APIRouter, FastAPI

routers = {"main": APIRouter()}

@routers["main"].get("/sub")
def sub_route():
    return {}

app = FastAPI()
app.include_router(routers["main"])
