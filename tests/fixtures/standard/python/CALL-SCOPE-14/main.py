def step():
    return "module"

def other():
    return "other"

def outer():
    step = None
    def install():
        nonlocal step
        step = other
    install()
    return step()

def drive():
    outer()
