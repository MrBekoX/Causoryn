def retry(times):
    def deco(fn):
        def wrapper(*args, **kwargs):
            for _ in range(times):
                return fn(*args, **kwargs)
        return wrapper
    return deco

@retry(3)
def fetch():
    return 1

def run():
    fetch()
