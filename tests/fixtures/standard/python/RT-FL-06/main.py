from flask import Flask

app = Flask(__name__)

@app.get("/g")
def g():
    return "ok"

@app.post("/p")
def p():
    return "ok"

@app.put("/u")
def u():
    return "ok"

@app.delete("/d")
def d():
    return "ok"

@app.patch("/a")
def a():
    return "ok"
