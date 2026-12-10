from fastapi import FastAPI

app = FastAPI()

def health():
    return {}

app.add_api_route("/health", health, methods=["GET"])
