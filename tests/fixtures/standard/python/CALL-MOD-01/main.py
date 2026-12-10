def helper():
    return 1

def work():
    return helper()

class Box:
    def __init__(self):
        self.v = work()

def drive():
    Box()
