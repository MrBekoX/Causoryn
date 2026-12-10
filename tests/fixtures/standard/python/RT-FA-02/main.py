from fastapi import FastAPI

app = FastAPI()

@app.get("/items/{item_id}")
async def read_item(item_id: int):
    return {}

@app.get("/files/{file_path:path}")
async def read_file(file_path: str):
    return {}
