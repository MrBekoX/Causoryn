def helper():
    return "module"

class A:
    def helper(self):
        return "method"

    def go(self):
        return helper()

def drive():
    A().go()
