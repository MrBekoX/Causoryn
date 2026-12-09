class Service:
    def step(self):
        return "first"

    def step(self):
        return "second"

    def go(self):
        return self.step()

def drive():
    Service().go()
