def fast_step(self):
    return "fast"

class Service:
    def step(self):
        return "slow"

    step = fast_step

    def go(self):
        return self.step()

def drive():
    Service().go()
