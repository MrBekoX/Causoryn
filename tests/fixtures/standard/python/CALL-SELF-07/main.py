class Service:
    def step(self):
        return 1

    def go(self):
        def inner():
            return self.step()
        return inner()

def drive():
    Service().go()
