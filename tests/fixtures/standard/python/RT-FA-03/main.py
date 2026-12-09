from fastapi import FastAPI

app = FastAPI()

@app.api_route("/multi", methods=["GET", "POST"])
def multi():
    return {}

@app.api_route("/default")
def default_method():
    return {}
