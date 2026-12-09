import functools

def repeat(fn):
    @functools.wraps(fn)
    def wrapper(*a, **k):
        return fn(*a, **k)
    return wrapper

@repeat
def test_x():
    pass
