from fastapi import FastAPI

app = FastAPI()

@app.api_route("/tuple", methods=("POST", "PUT"))
def by_tuple():
    return {}

@app.api_route("/set", methods={"DELETE"})
def by_set():
    return {}
