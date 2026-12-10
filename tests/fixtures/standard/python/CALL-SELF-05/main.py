def custom_step():
    return "custom"

class Service:
    def __init__(self, step=None):
        if step is not None:
            self.step = step

    def step(self):
        return "default"

    def go(self):
        return self.step()

def drive():
    Service(custom_step).go()
