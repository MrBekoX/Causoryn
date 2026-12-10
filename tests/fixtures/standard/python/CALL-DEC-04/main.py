import functools

@functools.lru_cache(maxsize=None)
def task(n):
    return n

def run():
    task(1)
