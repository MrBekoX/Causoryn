from fastapi import FastAPI

app = FastAPI()
HEALTH = "/health"

@app.get(HEALTH)
def health():
    return {}

@app.get(f"{HEALTH}/deep")
def deep():
    return {}
