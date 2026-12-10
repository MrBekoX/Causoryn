from fastapi import FastAPI

app = FastAPI()

@app.get(path="/kw")
def kw():
    return {}
