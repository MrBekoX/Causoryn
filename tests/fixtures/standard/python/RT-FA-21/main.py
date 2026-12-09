from fastapi import FastAPI

app = FastAPI()

@app.get("/slash/")
def slash():
    return {}

@app.get("/noslash")
def noslash():
    return {}
