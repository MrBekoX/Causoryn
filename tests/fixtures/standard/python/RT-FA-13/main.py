from fastapi import FastAPI

app = FastAPI()

@app.get("/a")
@app.get("/b")
def both():
    return {}
