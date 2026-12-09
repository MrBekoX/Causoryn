def timed(fn):
    def wrapper(*a, **k):
        return fn(*a, **k)
    return wrapper

def process():
    return 1

process = timed(process)

def pipeline():
    return process()

def drive():
    pipeline()
