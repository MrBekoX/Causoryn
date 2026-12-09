def helper():
    return 1

def work():
    f = lambda: helper()
    return f()

def drive():
    work()
