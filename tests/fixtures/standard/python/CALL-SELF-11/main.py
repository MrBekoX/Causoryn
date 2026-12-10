import sys

class Service:
    def step(self):
        return "generic"

    if sys.platform.startswith("linux"):
        def step(self):
            return "linux"

    def go(self):
        return self.step()

def drive():
    Service().go()
