from fastapi import FastAPI

app = FastAPI()

@app.get("/items")
def list_items():
    return []

@app.post("/items")
def create_item():
    return {}

@app.put("/items/{item_id}")
def replace_item(item_id: int):
    return {}

@app.patch("/items/{item_id}")
def patch_item(item_id: int):
    return {}

@app.delete("/items/{item_id}")
def delete_item(item_id: int):
    return {}

@app.head("/ping")
def ping_head():
    return None

@app.options("/ping")
def ping_options():
    return None

@app.trace("/ping")
def ping_trace():
    return None
