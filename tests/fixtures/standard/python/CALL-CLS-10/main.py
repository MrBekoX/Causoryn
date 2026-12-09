class Config:
    def __init__(self):
        self.v = 1

class Holder:
    default = Config()

    def make(self):
        return Config()

def drive():
    Holder().make()
