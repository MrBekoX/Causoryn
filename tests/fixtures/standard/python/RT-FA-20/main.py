import functools

from fastapi import FastAPI

app = FastAPI()

def audited(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper

@app.get("/audited")
@audited
def audited_route():
    return {}
