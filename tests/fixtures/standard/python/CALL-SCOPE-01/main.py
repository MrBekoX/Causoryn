def callback():
    return "module"

def invoke(callback):
    return callback()

def custom():
    return "argument"

def drive():
    invoke(custom)
