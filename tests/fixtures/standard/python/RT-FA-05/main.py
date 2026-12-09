from fastapi import FastAPI

app = FastAPI()
WRITE = ["POST", "PUT"]

@app.api_route("/write", methods=WRITE)
def write():
    return {}
