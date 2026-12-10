def handler():
    return "default"

def fast_handler():
    return "fast"

handler = fast_handler

def dispatch():
    return handler()

def drive():
    dispatch()
