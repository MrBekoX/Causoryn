def default_value():
    return 1

def deco(fn):
    return fn

def outer():
    @deco
    def inner(x=default_value()):
        return x
    return inner()

def drive():
    outer()
