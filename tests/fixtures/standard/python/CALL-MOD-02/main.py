def f():
    return "first"

def g():
    return f()

def f():
    return "second"

def drive():
    g()
