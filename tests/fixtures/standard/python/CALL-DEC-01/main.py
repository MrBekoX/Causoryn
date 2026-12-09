REGISTRY = []

def register(fn):
    REGISTRY.append(fn)
    return fn

@register
def task():
    return 1

def run():
    task()
