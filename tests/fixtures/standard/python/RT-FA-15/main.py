from fastapi import FastAPI

app = FastAPI()
sub = FastAPI()

@sub.get("/status")
def status():
    return {}

app.mount("/sub", sub)
