class Config:
    @staticmethod
    def load():
        return "module"

class Other:
    @staticmethod
    def load():
        return "argument"

def build(Config):
    return Config.load()

def drive():
    build(Other)
