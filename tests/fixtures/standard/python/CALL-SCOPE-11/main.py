def step():
    return "module"

def other():
    return "closure"

def outer():
    step = other
    def inner():
        return step()
    return inner()

def drive():
    outer()
